import type { Prisma,PrismaClient } from "@/generated/prisma/client";
import {paperItem,type DraftView} from "@/lib/contracts/editable-paper";
import {trayAction,type Tray,type PickRow,type PickRequest} from "@/lib/contracts/live-basket";
import {canonicalSha256} from "./evaluation/canonical-hash";
import {inspectSharedTask} from "./shared-candidate-search";
import {intakeTasks} from "@/lib/question-bank/intake-tasks";
import {optionLines,imageRefs,imageRoles} from "@/lib/question-bank/paper-images";
import {pinCandidate,readPin,excerptText} from "./picked-candidates";
import {ServiceError} from "./service-error";
import {canReadBank} from "./bank-search-entries";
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
async function ensureVisible(db:DB,b:Tray){
  if(!b.shared&&b.items.length)fail("请老师在试题篮里开启助教接续",403);
  if(b.shared)for(const ref of new Set(b.items.flatMap(i=>i.candidateRef?[i.candidateRef]:[])))
    await readPin(db,ref,"agent");
}
export async function readTray(db:DB,actor:Actor){
  const b=await load(db);
  if(actor==="teacher")return b;
  if(!b.shared&&b.items.length)return {revision:b.revision,private:true,total:b.items.length};
  await ensureVisible(db,b);
  return {revision:b.revision,title:b.title,total:b.items.length,
    items:b.items.map(({key,reason,location,part,warning,stem})=>({key,reason,location,part,warning,quote:stem.slice(0,140)}))};
}
export async function materializePick(db:PrismaClient,p:PickRequest,author:Actor):Promise<PickRow>{
  const reason=p.reason??"";
  if(p.target&&(p.questionId||p.versionId))fail("原题引用与候选定位只能选一种",400);
  if(unsafeStudentText(reason))fail("推荐理由请勿填写学生信息",400);
  if(p.target&&p.target.origin!=="bank"){
    const {pin,id}=await pinCandidate(db,p.target,!!p.excerpt);
    const {target,warning,href,part,type,topic,difficulty,source,location}=pin;
    const key=JSON.stringify([target.materialId,target.recordId??target.no,part]);
    return {key,questionId:"candidate-"+id,versionId:id,candidateRef:id,
      author,target,part,reason,title:pin.description,type,topic,difficulty,location,warning,href,
      stem:source.stem,options:source.options,answer:source.answer,analysis:source.analysis,images:source.images};
  }
  const hit=p.target?await inspectSharedTask(p.target,db):undefined;
  const questionId=hit&&"questionId" in hit?hit.questionId:p.questionId;
  const versionId=hit&&"versionId" in hit?hit.versionId:p.versionId;
  if(!questionId||!versionId||author==="agent"&&!canReadBank())return fail("需要可访问的原题与固定版本",403);
  const v=await db.questionVersion.findFirst({where:{id:versionId,questionId},
    include:{question:{include:{appearances:{take:1,include:{material:{select:{title:true}}}},annotations:{where:{isActive:true},take:60}}}}});
  if(!v)return fail("题目版本已不可用");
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
    const data=await db.bankIntake.findUnique({where:{questionId},select:{imagesJson:true}});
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
    warning:part?"摘问需核对背景与答案":answer?"":"答案待补",images};
}
export function pickItem(p:PickRow){
  if(p.candidateRef){
    const picture=imageRefs([p.stem,...p.options].join("\n")).length?"":p.images.map(id=>"![]("+id+")").join("\n");
    return paperItem.parse({kind:p.part?"excerpt":"candidate",candidateRef:p.candidateRef,
      candidatePart:p.part||undefined,stem:picture&&!p.part?picture:p.stem,options:picture&&!p.part?[]:p.options,
      title:p.type,answer:p.answer,analysis:p.analysis,note:p.reason});
  }
  return paperItem.parse({kind:p.part?"excerpt":"bank",sources:[{questionId:p.questionId,versionId:p.versionId,part:p.part||undefined}],
    ...(p.part?{stem:p.stem,options:p.options,answer:""}:{}),title:p.type,note:p.reason});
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
 if(actor==="agent")await ensureVisible(db,before);
 const added:PickRow[]=[];
 if(p.action==="add"||p.action==="arrange"){
   for(const it of p.picks??[]) added.push(await materializePick(db,it,actor));
 }
 return db.$transaction(async tx=>{
   const again=await replay(tx);if(again)return again;
   const b=await load(tx);
   if(b.revision!==p.expectedRevision)fail("试题篮已更新，保留了另一处的修改");
   if(actor==="agent")await ensureVisible(tx,b);
   let {items,recommended,shared}=b;
   let title=p.title??b.title,generated:string|undefined;
   if(p.action==="fromDraft"&&fromDraft)added.push(...fromDraft);
   if(p.action==="reset"){items=[];recommended=[];shared=false;title=empty().title}
   if(p.action==="restore"){
     let prev=b.revision;
     while(prev&&!(await load(tx,prev)).items.length)prev--;
     if(!prev||b.items.length)return fail("只能在空篮恢复上次清单");
     ({items,shared,title,recommended}=await load(tx,prev));
   }
   if(p.action==="share")shared=!!p.shared;
   if(p.action==="generate"){
     if(!items.length||!create)return fail("请先选题");
     const result=await create(tx,{...b,title});generated=result.draftId;
     if(p.clear!==false){items=[];shared=false;recommended=[];title=empty().title}
   }
   if(p.action==="add"&&!added.length)return fail("没有选题",400);
   if(actor==="agent"&&!items.length)shared=true;
   const map=new Map(items.map(x=>[x.key,x]));
   for(const it of added)if(!map.has(it.key))map.set(it.key,it);
   if(p.action==="arrange"){
     const keys=p.order;if(!keys||new Set(keys).size!==keys.length)return fail("请提供有序且不重复的题目",400);
     items=keys.map(id=>map.get(id)??fail("题目已变化，请刷新后重新选择"));
   }else if(added.length)items=[...map.values()];
   if(items.length>100)return fail("试题篮最多 100 道，请先生成题集",400);
   if(actor==="agent")recommended=[...new Map([...recommended,...added].map(x=>[x.key,x])).values()].slice(0,100);
   if(!items.length){recommended=[];shared=false}
   const next:Tray={title,revision:b.revision+1,items,recommended,shared,generated,canRestore:!items.length&&b.items.length>0};
   const selectionJson=JSON.stringify(next);
   await tx.questionBasketRevision.create({data:{ownerKey,basketKey,title,requestKey,requestHash,revision:next.revision,
     selectionJson,contentHash:hash([next.revision,selectionJson])}});
   return {basket:await readTray(tx,actor),draftId:generated,revision:next.revision,reused:false};
 },{timeout:30000});
}
