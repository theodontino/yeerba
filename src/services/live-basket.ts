import type { Prisma,PrismaClient } from "@/generated/prisma/client";
import type {DraftView} from "@/lib/contracts/editable-paper";
import {trayAction,samePick,type Tray,type PickRow,type PickRequest} from "@/lib/contracts/live-basket";
import {canonicalSha256} from "./evaluation/canonical-hash";
import {inspectSharedTask,pendingTarget} from "./shared-candidate-search";
import {intakeTasks} from "@/lib/question-bank/intake-tasks";
import {optionLines,imageRefs,imageRoles} from "@/lib/question-bank/paper-images";
import {pinCandidate,readPin,excerptText} from "./picked-candidates";
import {ServiceError} from "./service-error";
import {canReadBank} from "./bank-search-entries";
import {permittedIntakeText} from "@/lib/question-bank/intake-privacy";
import {unsafeStudentText} from "@/lib/question-bank/student-answer-markers";
type DB=Prisma.TransactionClient|PrismaClient;
const ownerKey="local_teacher:tray",basketKey="tray:active";
const empty=():Tray=>({items:[],recommended:[],revision:0,title:"化学专项练习",shared:false});
const fail=(message:string,code=409):never=>{throw new ServiceError(message,code)};
type Actor="teacher"|"agent";
const hash=(v:unknown)=>canonicalSha256(JSON.parse(JSON.stringify(v)));
async function load(db:DB,revision?:number):Promise<Tray>{
  const r=await db.questionBasketRevision.findFirst({where:{ownerKey,basketKey,revision},orderBy:{revision:"desc"}});
  if(!r)return empty();
  if(r.contentHash!==hash([r.revision,r.selectionJson]))return fail("试题篮修订不完整");
  return JSON.parse(r.selectionJson);
}
function requireShared(b:Tray) {
  if(!b.shared && (b.items.length||b.recommended.length)) fail("请老师在试题篮里开启助教接续",403);
}

// A withdrawn source invalidates its own projection, never the other picks.
// Only the teacher can replace/remove a stale pick. Publishing still validates every pin.
export async function readTray(db:DB,actor:Actor){
  const b=await load(db);
  if(actor==="agent" && !b.shared && (b.items.length||b.recommended.length))
    return {revision:b.revision,private:true,total:b.items.length,items:undefined};
  const unavailable=await unavailablePositions(db,b.items,actor);
  return projectTray(b,actor,unavailable);
}
export async function unavailablePositions(db:DB,items:PickRow[],actor:Actor){
  const unavailable:number[]=[];
  const formal=items.filter(i=>!i.candidateRef);
  const readable=actor==="agent"&&!canReadBank()||!formal.length ? [] :
    await db.questionVersion.findMany({
      where:{question:{reviewState:actor==="agent"?"recorded":{not:"withdrawn"}},OR:formal.map(i=>({id:i.versionId,questionId:i.questionId}))},select:{id:true}
    });
  const versions=new Set(readable.map(v=>v.id));
  for (const [i,item] of items.entries()) {
    if(!item.candidateRef) {
      if(!versions.has(item.versionId)) unavailable.push(i+1);
      continue;
    }
    try {
      const pin=await readPin(db,item.candidateRef,actor==="agent"?"agent":"publish");
      if(actor==="agent")item.target=pin.target;
    } catch (e) {
      if (!(e instanceof ServiceError) || ![403,404,409].includes(e.status)) throw e;
      unavailable.push(i+1);
    }
  }
  return unavailable;
}
export const pickRevision=(row:Pick<PickRow,"key"|"versionId">)=>JSON.stringify([row.key,row.versionId]);
function projectTray(b:Tray,actor:Actor,unavailable:number[]) {
  if(actor==="teacher") {
    if(unavailable.length) b.items=b.items.map((item,i)=>unavailable.includes(i+1)
      ? {...item,warning:"来源有变化，生成前请核对并重新选入或移出。"+item.warning} : item);
    return b;
  }
  const order=new Map(b.recommended.map((item,i)=>[pickRevision(item),i+1]));
  return {
    revision:b.revision,title:b.title,total:b.items.length,recommendedCount:b.recommended.length,
    unavailablePositions:unavailable,
    ...(unavailable.length?{notice:"部分来源已变更或撤回，仅返回其位置。原篮未改动，请老师核对后再生成。"}:{}),
    items:b.items.flatMap(({key,reason,location,part,warning,stem,target,questionId,versionId,candidateRef},i)=>
      unavailable.includes(i+1)?[]:[{key,position:i+1,initialPosition:order.get(pickRevision({key,versionId})),
        reason,location,part,warning,quote:stem.slice(0,140),target,
        ...(!candidateRef||!questionId.startsWith("candidate-")?{questionId,versionId}:{})}])
  };
}
export async function materializePick(db:PrismaClient,p:PickRequest,author:Actor):Promise<PickRow>{
  const reason=p.reason??"";
  if(p.target&&(p.questionId||p.versionId))fail("原题引用与候选定位只能选一种",400);
  if(unsafeStudentText(reason))fail("推荐理由请勿填写学生信息",400);
  if(!p.target&&p.questionId&&p.versionId&&!p.excerpt){
    const target=await pendingTarget(db,p.questionId,p.versionId);
    if(target)p={...p,target};
  }
  if(p.target&&p.target.origin!=="bank"){
    const {pin,id}=await pinCandidate(db,p.target,!!p.excerpt);
    if(p.questionId&&(pin.questionId!==p.questionId||pin.versionId!==p.versionId))return fail("原题已更新，请重新选入");
    const {target,warning,href,part,type,topic,difficulty,source,location}=pin;
    const key=JSON.stringify([pin.questionId,part]);
    return {key,questionId:pin.questionId!,versionId:pin.versionId!,candidateRef:id,
      author,target,part,reason,title:pin.description,type,topic,difficulty,location,warning,href,
      stem:source.stem,options:source.options,answer:source.answer,analysis:source.analysis,images:source.images};
  }
  const hit=p.target?await inspectSharedTask(p.target,db):undefined;
  const questionId=hit&&"questionId" in hit?hit.questionId:p.questionId;
  const versionId=hit&&"versionId" in hit?hit.versionId:p.versionId;
  if(!questionId||!versionId||author==="agent"&&!canReadBank())return fail("需要可访问的原题与固定版本",403);
  const v=await db.questionVersion.findFirst({where:{id:versionId,questionId},
    include:{question:{include:{appearances:{take:1,include:{material:{select:{title:true}}}},annotations:{where:{isActive:true},take:60}}}}});
  if(!v||v.question.reviewState==="withdrawn"||v.question.reviewState==="unreviewed"&&v.question.currentVersionId!==versionId)return fail("题目版本已不可用，请刷新选题结果");
  if(v.question.reviewState!=="recorded"&&author==="agent")return fail("待核题请直接交回检索结果的 target",403);
  const a=v.question.appearances[0];
  const label=(key:string)=>v.question.annotations.find(l=>(!l.questionVersionId||l.questionVersionId===v.id)&&l.dimension===key)?.tag??"";
  const options=optionLines(v.optionsJson), part=p.excerpt?p.target?.part??"":"";
  if(p.excerpt&&!part)fail("请先指定要摘取的小问",400);
  const task=intakeTasks({stemText:v.stemText,options},true);
  const chosen=part?task.find(t=>t.ref===p.target?.ref&&t.part===part):null;
  if(part&&!chosen)fail("此题的小问已变化");
  let stem=part&&chosen?excerptText(v.sharedStemText,v.stemText,options,part,chosen.text):
    [v.sharedStemText,v.stemText].filter(Boolean).join("\n");
  const answer=v.answerText??"";
  const images:string[]=[];
  if(imageRefs([stem,...options].join("\n")).length){
    const data=await db.questionSourceAppearance.findFirst({where:{questionId,origin:{in:["import","sheet"]}},select:{imagesJson:true}});
    const roles=imageRoles(v,JSON.parse(data?.imagesJson||"[]"));
    const aliases=new Map<string,string>();
    if(!roles.conflict)for(const [id,keys] of roles.refsById){
      if(roles.student.includes(id))for(const k of keys)aliases.set(k,id);
    }
    const fix=(s:string)=>s.replace(/!\[[^\]]*\]\(([^)\s]+)\)/g,(_,ref:string)=>{
      const key=aliases.get(ref);
      if(!key)return "[缺图]";
      if(!images.includes(key))images.push(key);
      return "![]("+key+")";
    });
    stem=fix(stem);
    if(!part)options.splice(0,options.length,...options.map(fix));
  }
  return {key:JSON.stringify([questionId,part]),questionId,versionId,author,reason,part,target:p.target,
    title:"",type:label("question_type")||(options.length?"选择题":"解答题"),topic:label("knowledge_point"),difficulty:label("difficulty"),
    href:"/questions/library?"+new URLSearchParams({filters:JSON.stringify({subject:"chemistry",searchText:questionId})}),
    location:a?a.material.title+" · 第"+a.questionNo+"题":"题库原题",stem,options:part?[]:options,answer:part?hit?.task.answer??"":answer,analysis:part?"":v.analysisText??"",
    warning:[v.question.reviewState==="unreviewed"?"来源为待核题":"",part?"摘问需核对背景与答案":answer?"":"答案待补"].filter(Boolean).join(" · "),images};
}
type Create=(tx:Prisma.TransactionClient,b:Tray)=>Promise<DraftView>;
export async function changeTray(db:PrismaClient,raw:unknown,actor:Actor,create?:Create,fromDraft?:PickRow[]){
 const p=trayAction.parse(raw);
 if(actor==="agent"&&p.action!=="add")return fail("助教只能追加推荐，不能删除或替老师生成",403);
 const requestKey="tray:"+actor+":"+p.requestKey, requestHash=hash(p);
 const replay=async(tx:DB)=>{
   const r=await tx.questionBasketRevision.findUnique({where:{requestKey}});
   if(!r)return;
   if(r.ownerKey!==ownerKey||r.requestHash!==requestHash)return fail("同一操作请使用相同的内容");
   const then=await load(tx,r.revision),now=await load(tx);
   return {basket:await readTray(tx,actor),draftId:then.generated,revision:now.revision,reused:true};
 };
 const duplicate=await replay(db);if(duplicate)return duplicate;
 const before=await load(db);
 if(before.revision!==p.expectedRevision)fail("试题篮已有变化，请刷新后重试");
 if(actor==="agent")requireShared(before);
 const added:PickRow[]=[];
 if(p.action==="add"||p.action==="arrange"){
   for(const it of p.picks??[]) added.push(await materializePick(db,it,actor));
 }
 return db.$transaction(async tx=>{
   const again=await replay(tx);if(again)return again;
   const b=await load(tx);
   if(b.revision!==p.expectedRevision)fail("试题篮已更新，保留了另一处的修改");
   if(actor==="agent")requireShared(b);
   let {items,recommended,shared}=b;
   let title=actor==="agent"&&(items.length||recommended.length)?b.title:p.title??b.title,generated:string|undefined;
   if(p.action==="fromDraft"&&fromDraft)added.push(...fromDraft);
   if(p.action==="reset"){items=[];recommended=[];shared=false;title=empty().title}
   if(p.action==="restore"){
     let prev=b.revision;
     while(prev&&!(await load(tx,prev)).items.length)prev--;
     if(!prev||b.items.length)return fail("只能在空篮恢复上次清单");
     ({items,shared,title,recommended}=await load(tx,prev));
   }
   if(p.action==="share")shared=!!p.shared;
   if(p.action==="decision"){
     if(!p.decision)return fail("请指定一条推荐和取舍理由",400);
     const {key,note}=p.decision;
     if(!recommended.some(r=>r.key===key))return fail("推荐已变化，请刷新试题篮");
     if(note && (unsafeStudentText(note)||!permittedIntakeText(note)))return fail("取舍理由请勿填写学生信息或答案",400);
     const record=(r:PickRow)=>r.key===key?{...r,decisionNote:note||undefined}:r;
     recommended=recommended.map(record);
   }
   if(p.action==="generate"){
     if(!items.length||!create)return fail("请先选题");
     const result=await create(tx,{...b,title});generated=result.draftId;
     if(p.clear!==false){items=[];shared=false;recommended=[];title=empty().title}
   }
   if(p.action==="add"&&!added.length)return fail("没有选题",400);
   if(actor==="agent"&&!items.length&&!recommended.length)shared=true;
   const map=new Map(items.map(x=>[x.key,x]));
   for(const it of added){
     if(p.action==="add"&&items.some(row=>samePick(row,it,it.part)))continue;
     if(!map.has(it.key))map.set(it.key,it);
   }
   if(p.action==="arrange"){
     const keys=p.order;if(!keys||new Set(keys).size!==keys.length)return fail("请提供有序且不重复的题目",400);
     items=keys.map(id=>map.get(id)??fail("题目已变化，请刷新后重新选择"));
   }else if(added.length)items=[...map.values()];
   if(items.length>100)return fail("试题篮最多 100 道，请先生成题集",400);
   if(actor==="agent"){
     const first=new Map(recommended.map(x=>[x.key,x]));
     for(const it of added){
       const row=items.find(row=>samePick(row,it,it.part));
       if(row&&row.key===it.key&&!first.has(it.key))first.set(it.key,it);
     }
     recommended=[...first.values()].slice(0,100);
   }
   const next:Tray={title,revision:b.revision+1,items,recommended,shared,generated,canRestore:!items.length&&(b.items.length>0||b.canRestore)};
   const selectionJson=JSON.stringify(next);
   await tx.questionBasketRevision.create({data:{ownerKey,basketKey,title,requestKey,requestHash,revision:next.revision,
     selectionJson,contentHash:hash([next.revision,selectionJson])}});
   return {basket:await readTray(tx,actor),draftId:generated,revision:next.revision,reused:false};
 },{timeout:30000});
}
