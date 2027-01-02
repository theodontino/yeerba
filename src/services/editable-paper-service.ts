import {changeTray,readTray,materializePick,unavailablePositions,pickRevision} from "./live-basket";
import {readPin} from "./picked-candidates";
import {trayAction,type Tray,type PickRow} from "@/lib/contracts/live-basket";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {Prisma,PrismaClient} from "@/generated/prisma/client";
import {pickItem,paperDraftOp,paperBody,savePaperDraft,approvePaperDraft,paperItem,
  type DraftView,type DraftBody,type DraftItem,type PaperDraftOp} from "@/lib/contracts/editable-paper";
import {composePaper,digest} from "./paper-composition";
import {ServiceError} from "./service-error";
import {imageRefs} from "@/lib/question-bank/paper-images";
import {printPaper} from "./paper-print";

// A distinct namespace keeps legacy whole-question baskets readable without migration.
// The source pins protect the originals. The full paper is an immutable basket snapshot.
export const EDITOR_OWNER="local_teacher:editable";
const ownerKey=EDITOR_OWNER;
// A classroom print locks one revision, without asserting teacher approval or publishing the draft.
export const CLASSROOM_ACTOR="agent:classroom";
type DB=PrismaClient|Prisma.TransactionClient;
type Author=DraftView["author"];
type Snapshot={initial?:Pick<Tray,"revision"|"items"|"recommended">;shared:boolean;author:Author;body:DraftBody;changed:string[];sourceDigest:string;issues:DraftView["issues"]};
const conflict=(message:string):never=>{throw new ServiceError(message,409)};
const fail=(message:string):never=>{throw new ServiceError(message,400)};
const pathFor=(id:string)=>"/questions/library?draft="+encodeURIComponent(id);
const pinFields={questionId:true,versionId:true,versionHash:true,position:true,sourceRefsJson:true} as const;
const pins={select:pinFields,orderBy:{position:"asc" as const}};
const basketKeyOf=(id:string)=>"editable-"+id;
const hashOf=(key:string,revision:number,selectionJson:string,items:unknown)=>digest({key,revision,selectionJson,items});
const latest=(db:DB,id:string)=>db.questionBasketRevision.findFirst({
  where:{ownerKey,basketKey:basketKeyOf(id)},orderBy:{revision:"desc"},include:{items:pins},
});
type Row=NonNullable<Awaited<ReturnType<typeof latest>>>;
function snap(row:Row):Snapshot {
  if(hashOf(row.basketKey,row.revision,row.selectionJson,row.items)!==row.contentHash)conflict("当前组卷快照校验失败，请打开其他修订");
  return JSON.parse(row.selectionJson);
}
function visible(row:Row|null,actor:Author):Row{
  if(!row||(actor==="agent"&&!snap(row).shared))throw new ServiceError("未找到可访问的组卷草稿",404);
  return row;
}
const summary=(row:Row,s:Snapshot,paperId:string|null)=>{
  const draftId=row.basketKey.slice("editable-".length);
  return {draftId,revision:row.revision,title:row.title,shared:s.shared,author:s.author,count:s.body.items.length,
    ...(!paperId&&s.body.items.some(i=>i.provisionalPoints)?{provisionalPoints:true}:{}),
    points:s.body.items.reduce((v,i)=>v+i.points,0),updatedAt:row.createdAt.toISOString(),paperId,url:pathFor(draftId)};
};
// Use immutable published content, even when the teacher has edited a later draft.
export async function gradingPaper(db:DB,paperId:string){
  const paper=await db.paperSetRevision.findFirst({where:{id:paperId,ownerKey},include:{basketRevision:{include:{items:pins}}}});
  if(!paper)throw new ServiceError("请先确认试卷",404);
  const row=paper.basketRevision;
  if(row.contentHash!==paper.basketContentHash||(paper.approvedBy!==CLASSROOM_ACTOR && paper.paperKey!==row.basketKey))conflict("定稿版本已变化");
  if(paper.approvedBy===CLASSROOM_ACTOR && paper.paperKey!=="classroom:"+row.id)conflict("课堂卡题目版本不匹配");
  return {body:snap(row).body,revision:row.revision,draftId:row.basketKey.slice("editable-".length)};
}

async function display(db:DB,row:Row):Promise<DraftView>{
  const s=snap(row);
  const current=await composePaper(db,s.body);
  if(digest(current.rows)!==digest(row.items)||current.sourceDigest!==s.sourceDigest)
    conflict("来源版本、图片或出处有变动，请重新核对");
  const paper=await db.paperSetRevision.findFirst({where:{ownerKey,approvedBy:{not:CLASSROOM_ACTOR},basketRevisionId:row.id}});
  const issues=current.issues.map((i,index)=>({...i,warnings:[...new Set([...i.warnings,...s.issues[index].warnings])]}));
  const classroom=await db.paperSetRevision.findFirst({where:{ownerKey,approvedBy:CLASSROOM_ACTOR,basketRevisionId:row.id},select:{id:true}});
  return {...summary(row,s,paper?.id??null),classroomPaperId:classroom?.id,initial:s.initial,body:s.body,changed:s.changed,issues,
    sources:current.sources,digest:digest([row.contentHash,issues])};
}
export async function listDrafts(db:DB,actor:Author,search="",offset=0,limit=50) {
  const keys=await db.questionBasketRevision.groupBy({by:["basketKey"],where:{ownerKey},_max:{revision:true}});
  const rows:Row[]=[];
  for(let i=0;i<keys.length;i+=100)rows.push(...await db.questionBasketRevision.findMany({
    where:{ownerKey,OR:keys.slice(i,i+100).map(a=>({basketKey:a.basketKey,revision:a._max.revision!}))},
    include:{items:pins},
  }));
  const matches=rows.sort((a,b)=>+b.createdAt-+a.createdAt).filter(row=>{
    const s=snap(row);
    return (actor==="teacher"||s.shared)&&[row.title,s.body.instructions,...s.body.items.flatMap(i=>[i.title,i.stem])]
      .some(x=>x.toLowerCase().includes(search.trim().toLowerCase()));
  });
  const page=matches.slice(offset,offset+limit);
  const published=await db.paperSetRevision.findMany({where:{ownerKey,approvedBy:{not:CLASSROOM_ACTOR},basketRevisionId:{in:page.map(r=>r.id)}}});
  return {total:matches.length,items:page.map(r=>summary(r,snap(r),published.find(p=>p.basketRevisionId===r.id)?.id??null))};
}
export async function readDraft(db:DB,id:string,actor:Author,revision?:number){
  const last=visible(await latest(db,id),actor);
  const row=revision===undefined?last:visible(await db.questionBasketRevision.findFirst({
    where:{ownerKey,basketKey:last.basketKey,revision},include:{items:pins},
  }),actor);
  if(actor==="agent")await checkDraftAccess(db,snap(row).body);
  return {...await display(db,row),latestRevision:last.revision};
}
// A shared draft does not make an unshared question public. A pending
// version needs its own live permission check, including after a hand-off.
async function checkDraftAccess(db:DB,body:z.infer<typeof paperBody>){
  const direct=new Set<string>();
  for(const item of body.items){
    const pin=item.candidateRef?await readPin(db,item.candidateRef,"agent"):null;
    for(const s of item.sources)if(pin?.questionId!==s.questionId||pin.versionId!==s.versionId)direct.add(s.questionId);
  }
  if(direct.size&&await db.question.count({where:{id:{in:[...direct]},reviewState:{not:"recorded"}}}))
    throw new ServiceError("请从检索结果的 target 推荐待核题，避免使用已撤回的原件",403);
}
function changeItems(body:DraftBody,p:PaperDraftOp){
  const items=body.items.slice();
  for(const c of p.changes??[]){
    const index=items.findIndex(i=>i.itemId===c.itemId);
    if(c.action!=="insert"&&index<0)conflict("找不到指定卷内题目，请重新读取草稿");
    if(c.action==="remove"){items.splice(index,1);continue}
    if(c.action==="move"||c.action==="insert"){
      const row=c.action==="move"?items.splice(index,1)[0]:{...paperItem.parse(c.item),itemId:randomUUID(),provisionalPoints:c.item?.points===undefined?true:undefined};
      if(c.action==="move"&&c.afterId===undefined)fail("移动请指定 afterId，null 为卷首");
      const at=c.afterId===undefined?items.length-1:c.afterId===null?-1:items.findIndex(i=>i.itemId===c.afterId);
      if(c.afterId&&at<0)conflict("插入位置已变化，请重新读取草稿");
      items.splice(at+1,0,row);
    }else{
      if(!c.item||!Object.keys(c.item).length)fail("请传入需要改动的字段");
      const old=items[index];
      const next=c.action==="replace"
        ?{title:old.title,section:old.section,points:old.points,lines:old.lines,columns:old.columns,pageBreak:old.pageBreak,...c.item}
        :{...old,...c.item};
      items[index]={...paperItem.parse(next),itemId:old.itemId,
        provisionalPoints:c.item?.points===undefined?old.provisionalPoints:undefined};
    }
  }
  return paperBody.parse({...body,title:p.title??body.title,instructions:p.instructions??body.instructions,minutes:p.minutes??body.minutes,items});
}
type Save=z.infer<typeof savePaperDraft>;
async function write(db:PrismaClient,p:Save|PaperDraftOp,actor:Author){
  return db.$transaction(tx=>writeInTx(tx,p,actor),{timeout:30000});
}
async function writeInTx(tx:Prisma.TransactionClient,p:Save|PaperDraftOp,actor:Author,initial?:Tray){
  const agent="operation" in p;
  if(!p.requestKey)fail("写入草稿需提供 requestKey，重试沿用同一个值");
  const requestKey="paper:"+actor+":"+p.requestKey;
  const requestHash=digest(p);
    const replay=await tx.questionBasketRevision.findUnique({where:{requestKey},include:{items:pins}});
    if(replay){
      if(replay.ownerKey!==ownerKey||replay.requestHash!==requestHash)conflict("这个请求已用于不同的组卷内容");
      const id=replay.basketKey.slice("editable-".length);
      visible(await latest(tx,id),actor);
      if(agent)await checkDraftAccess(tx,snap(visible(replay,actor)).body);
      return display(tx,visible(replay,actor));
    }
    const old=p.draftId?visible(await latest(tx,p.draftId),actor):null;
    if((p.expectedRevision??0)!==(old?.revision??0))conflict("老师或另一位助教已保存新稿，请重新读取后只改指定题");
    const prev=old?snap(old):null;
    const body=agent?(prev?changeItems(prev.body,p):paperBody.parse({title:p.title,minutes:p.minutes,
      instructions:p.instructions,selection:p.selection,items:p.items?.map(i=>i.points===undefined?{...i,provisionalPoints:true}:i)})):p.body;
    if(agent)await checkDraftAccess(tx,body);
    for(const i of body.items)if(i.candidateRef){
      if(agent&&!prev?.body.items.some(v=>v.candidateRef===i.candidateRef))throw new ServiceError("请先通过试题篮推荐候选",403);
      if(!agent)await readPin(tx,i.candidateRef,"publish");
    }
    const composed=await composePaper(tx,body,prev?.body);
    const before=new Map(prev?.body.items.map(i=>[i.itemId,i]));
    const changed=composed.body.items.filter((i,index)=>digest(before.get(i.itemId)??null)!==digest(i)||
      prev?.body.items[index]?.itemId!==i.itemId).map(i=>i.itemId);
    const stored:Snapshot={initial:initial?{revision:initial.revision,items:initial.items,recommended:initial.recommended}:prev?.initial,author:actor,shared:agent?true:p.shared,body:composed.body,changed,sourceDigest:composed.sourceDigest,issues:composed.issues};
    const selectionJson=JSON.stringify(stored),basketKey=old?.basketKey??basketKeyOf(randomUUID()),revision=(old?.revision??0)+1;
    const row=await tx.questionBasketRevision.create({data:{ownerKey,basketKey,revision,requestKey,requestHash,title:body.title,selectionJson,
      contentHash:hashOf(basketKey,revision,selectionJson,composed.rows),items:{create:composed.rows}},include:{items:pins}});
    return display(tx,row);
}
export async function teacherBasket(db:PrismaClient,raw:unknown){
  const p=trayAction.parse(raw);
  let restored:PickRow[]|undefined;
  if(p.action==="fromDraft"){
    const d=await readDraft(db,p.draftId??"","teacher");
    restored=[];
    for(const i of d.body.items){
      if(i.kind==="bank"&&i.sources[0])restored.push(await materializePick(db,i.sources[0],"teacher"));
      else if(i.candidateRef){
        const pin=await readPin(db,i.candidateRef,"publish");
        restored.push({key:JSON.stringify([pin.questionId,pin.part]),
          questionId:pin.questionId??"candidate-"+i.candidateRef,versionId:pin.versionId??i.candidateRef,candidateRef:i.candidateRef,author:"teacher",
          target:pin.target,part:pin.part,reason:"",title:pin.description,type:pin.type,topic:pin.topic,difficulty:pin.difficulty,
          warning:pin.warning,href:pin.href,location:pin.location,...pin.source});
      }
    }
    if(!restored.length)fail("该卷没有可恢复的原题，可直接另存一份");
  }
  return changeTray(db,p,"teacher",(tx,b)=>writeInTx(tx,{expectedRevision:0,shared:b.shared,requestKey:"tray-"+p.requestKey,
    body:paperBody.parse({title:b.title,items:b.items.map(pickItem)})},"teacher",b),restored);

}
// Inserting a pending item from the catalog needs the same version and
// source checks as picking it from the tray, without changing the tray.
export async function prepareTeacherDraft(db:PrismaClient,raw:unknown){
  const body=paperBody.parse(raw);
  const refs=body.items.filter(i=>i.kind==="bank"&&i.sources.length===1&&!i.sources[0].part&&
    !i.stem&&!i.options.length&&!i.answer&&!i.analysis&&!i.candidateRef);
  if(refs.length){
    const pending=new Set((await db.question.findMany({
      where:{id:{in:refs.map(i=>i.sources[0].questionId)},reviewState:{not:"recorded"}},select:{id:true}
    })).map(q=>q.id));
    for(const item of refs)if(pending.has(item.sources[0].questionId)){
      const {questionId,versionId}=item.sources[0];
      const picked=pickItem(await materializePick(db,{questionId,versionId},"teacher"));
      Object.assign(item,{kind:picked.kind,sources:picked.sources,candidateRef:picked.candidateRef,
        stem:picked.stem,options:picked.options,answer:picked.answer,analysis:picked.analysis});
    }
  }
  return composePaper(db,body);
}

export async function saveTeacherDraft(db:PrismaClient,raw:unknown){
  return write(db,savePaperDraft.parse(raw),"teacher");
}
export async function agentPaperWorkflow(db:PrismaClient,raw:unknown){
  const p=paperDraftOp.parse(raw);
  if(p.action==="basket")return {basket:await readTray(db,"agent")};
  if(p.action==="recommend"){
    if(!p.picks?.length||!p.requestKey||p.expectedRevision===undefined)fail("先读 basket，再传 picks、expectedRevision 与 requestKey");
    const {basket,reused}=await changeTray(db,{action:"add",picks:p.picks,requestKey:p.requestKey,title:p.title,expectedRevision:p.expectedRevision},"agent");
    return {basket,reused,url:"/questions/library?tray=1",published:false};
  }
  return agentPaperDraft(db,p);
}
export async function agentPaperDraft(db:PrismaClient,raw:unknown){
  const p=paperDraftOp.parse(raw);
  if(p.action==="basket"||p.action==="recommend")throw new ServiceError("请从常驻题篮入口操作",400);
  if(p.action==="list")return listDrafts(db,"agent",p.search,p.offset,p.limit);
  if(p.action==="read"){
    if(!p.draftId)throw new ServiceError("read 需要 draftId",400);
    const {sources,initial,...paper}=await readDraft(db,p.draftId,"agent",p.revision);
    const positions = new Map(initial?.recommended.map((item,i)=>[pickRevision(item),i+1]));
    const selectedAtCreation = initial?.items.map(item=>positions.get(pickRevision(item))??null);
    // Return only the teacher's explicit choices. Never expose a removed prompt via selection history.
    const noted=initial?.recommended.filter(r=>r.decisionNote)??[];
    const revoked=await unavailablePositions(db,noted,"agent");
    const selectionNotes=noted.flatMap((r,i)=>revoked.includes(i+1)?[]:[
      {initialPosition:positions.get(pickRevision(r)),kept:initial!.items.some(v=>pickRevision(v)===pickRevision(r)),note:r.decisionNote}
    ]);
    const cards=await db.sheetBatch.findMany({
      where:{shared:true,class:{deletedAt:null,semester:{deletedAt:null}},
        paper:{ownerKey,approvedBy:CLASSROOM_ACTOR,basketRevision:{basketKey:basketKeyOf(p.draftId)}}},
      select:{id:true,classId:true,sessionId:true,paperId:true,paper:{select:{basketRevision:{select:{revision:true}}}},
        class:{select:{code:true,name:true}},_count:{select:{pages:true}}},
      orderBy:{createdAt:"desc"},
    });
    const classroomCards=cards.map(b=>({batchId:b.id,classId:b.classId,className:b.class.name||b.class.code,sessionId:b.sessionId,
      revision:b.paper.basketRevision.revision,sameRevision:b.paperId===paper.classroomPaperId,scans:b._count.pages,
      pdfPath:"/api/questions/grading?batchId="+encodeURIComponent(b.id)+"&pdf=1"}));
    return {...paper,classroomCards,printGuide:"备课时逐班核对课次和讲义版本。同版同班同课直接复用；缺卡用 grade_papers issue。旧版已印先核对，不替换原卡。",recommendedCount:initial?.recommended.length,selectedAtCreation,selectionNotes,sources:Object.fromEntries(Object.entries(sources).map(([id,s])=>[id,{version:s.version,locations:s.locations}]))};
  }
  if(p.action==="create"&&(!p.title||!p.items?.length||p.draftId||p.expectedRevision||p.changes))fail("create 需要 title、items 和 requestKey");
  if(p.action==="patch"&&(!p.draftId||!p.expectedRevision||p.items||p.selection||p.revision||!(p.changes?.length||p.title||p.minutes||p.instructions!==undefined)))fail("patch 需指定 draftId、expectedRevision 和 changes，不能整体覆盖或改变选题约束");
  try{
    const saved=await write(db,p,"agent");
    return {draftId:saved.draftId,revision:saved.revision,title:saved.body.title,action:"draft_saved",url:saved.url,
      items:saved.body.items.map((_,i)=>({position:i+1,...saved.issues[i]})),changed:saved.changed,
      totalPoints:saved.body.items.reduce((s,i)=>s+i.points,0),published:false};
  }catch(e){if(e instanceof z.ZodError)throw new ServiceError("检查草稿的标题、题目来源、分值或题面字段",400);throw e}
}
export const collectedQuestionId=(draftId:string,i:DraftItem)=>
  "paper-"+digest(i.kind==="candidate"&&i.candidateRef?["candidate",i.candidateRef]:
    [draftId,i.itemId,i.kind,i.sources,i.stem,i.options,i.answer,i.analysis,...(i.candidateRef?[i.candidateRef]:[])]);
async function collectItem(db:DB,draftId:string,i:DraftItem,subject:string,author:Author="teacher"){
  const id=collectedQuestionId(draftId,i);
  if(await db.question.findUnique({where:{id}}))return id;
  const pin=i.candidateRef?await readPin(db,i.candidateRef,"publish"):undefined;
  if(i.kind==="candidate" && pin?.questionId && !pin.part){
    const q=await db.question.findUniqueOrThrow({where:{id:pin.questionId}});
    if(author==="teacher" && q.reviewState!=="recorded"){
      if(q.currentVersionId!==pin.versionId)conflict("原题已变更，请重新选题");
      await db.question.update({where:{id:q.id,reviewState:"unreviewed",currentVersionId:pin.versionId},data:{reviewState:"recorded"}});
    }
    return q.id;
  }
  const versionId=id+"-1",status=i.answer.trim()?"complete":"pending_supplement";
  const diagrams=[...new Set(imageRefs([i.stem,...i.options,i.answer,i.analysis].join("\n")))];
  await db.question.create({data:{id,currentVersionId:versionId,subject,analysisStatus:status,
    parentQuestionId:i.sources[0]?.questionId??pin?.questionId??null,
    versions:{create:{id:versionId,versionNumber:1,stemText:i.stem,optionsJson:JSON.stringify(i.options),
      diagramAssetIdsJson:JSON.stringify(diagrams),answerText:i.answer||null,analysisText:i.analysis||null,analysisStatus:status,
      changeKind:i.sources.length?"adaptation":"initial_capture",createdBy:author,
      changeNote:JSON.stringify({kind:i.kind,sources:i.sources,candidateRef:i.candidateRef,candidatePart:i.candidatePart,draftId,itemId:i.itemId})}}}});
  return id;
}
export async function classroomRevision(db:DB,draftId:string,revision:number){
  const row=visible(await latest(db,draftId),"agent");
  if(row.revision!==revision) conflict("讲义已更新，请重新读取再发卡");
  const {body}=snap(row);
  await checkDraftAccess(db,body);
  const view=await display(db,row);
  const blockers=view.issues.flatMap(i=>i.blockers);
  if(blockers.length) conflict(blockers.join("、"));
  const key="classroom:"+row.id;
  return db.paperSetRevision.upsert({where:{requestKey:key},update:{},create:{
    paperKey:key,revision:1,requestKey:key,requestHash:row.contentHash,title:row.title,
    ownerKey,basketRevisionId:row.id,basketContentHash:row.contentHash,approvedBy:CLASSROOM_ACTOR,
  }});
}

// Save each derived item under its own ID. Never promote the source or record its attempt on a parent.
export async function storeClassroomItems(db:DB,draftId:string,body:DraftBody){
  for(const item of body.items){
    if(item.kind==="bank"||item.kind==="candidate")continue;
    await collectItem(db,draftId,item,body.selection.subject,"agent");
  }
}

export async function approveDraft(db:PrismaClient,raw:unknown,actor:{role:string;actorId:string}){
  if(actor.role!=="teacher"||actor.actorId!=="local_teacher")throw new ServiceError("仅教师本人可以确认出卷与收录",403);
  const p=approvePaperDraft.parse(raw),requestKey="publish-composed:"+p.requestKey;
  return db.$transaction(async tx=>{
    const replay=await tx.paperSetRevision.findUnique({where:{requestKey}});
    if(replay){
      if(replay.ownerKey!==ownerKey||replay.requestHash!==digest(p))conflict("请求已用于另一份试卷");
      return replay;
    }
    const row=visible(await latest(tx,p.draftId),"teacher");
    if(row.revision!==p.expectedRevision)conflict("组卷草稿已更新，请先核对新稿");
    const view=await display(tx,row);
    if(view.digest!==p.digest)conflict("核对结果已更新，请重新检查");
    if(view.issues.some(i=>i.blockers.length))conflict("请先处理卷面中标出的缺项");
    if(view.paperId)conflict("本版已定稿，重新打开即可下载");
    for(const item of view.body.items)if(item.candidateRef)await readPin(tx,item.candidateRef,"publish");
    for(const id of new Set(p.collect)){
      const i=view.body.items.find(x=>x.itemId===id);
      if(!i||i.kind==="bank")throw new ServiceError("请选择本卷尚未收录的摘问、改编或原创",400);
      await collectItem(tx,p.draftId,i,view.body.selection.subject);
    }
    const prior=await tx.paperSetRevision.findFirst({where:{ownerKey,paperKey:row.basketKey},orderBy:{revision:"desc"}});
    return tx.paperSetRevision.create({data:{ownerKey,paperKey:row.basketKey,revision:(prior?.revision??0)+1,title:row.title,requestKey,
      requestHash:digest(p),basketRevisionId:row.id,basketContentHash:row.contentHash,approvedBy:actor.actorId,approvedAt:new Date()}});
  },{timeout:30000});
}
export async function exportComposedPaper(db:PrismaClient,raw:unknown,actor:{role:string;actorId:string}){
  if(actor.role!=="teacher"||actor.actorId!=="local_teacher")throw new ServiceError("请由教师本人导出",403);
  const p=z.strictObject({paperId:z.string().min(1),mode:z.enum(["student","teacher"])}).parse(raw);
  const paper=await db.paperSetRevision.findFirst({where:{id:p.paperId,ownerKey,approvedBy:{not:CLASSROOM_ACTOR}}});
  if(!paper)throw new ServiceError("找不到已定稿的试卷",404);
  const row=await db.questionBasketRevision.findFirst({where:{id:paper.basketRevisionId,ownerKey},include:{items:pins}});
  if(!row||row.contentHash!==paper.basketContentHash)throw new ServiceError("固定试卷已变化",409);
  const view=await display(db,row);
  if(view.issues.some(i=>i.blockers.length))conflict("题目或图片有缺口，请查看固定版本");
  return printPaper(view,p.mode);
}

// Same material and version checks as the editor. A proof carries a visible
// label on every page. This operation creates no paper, grade or approval.
export async function draftProof(db:PrismaClient,raw:unknown){
  const p=z.strictObject({draftId:z.string().min(1),revision:z.int().positive(),digest:z.string().min(1),
    mode:z.enum(["student","teacher"])}).parse(raw);
  const view=await readDraft(db,p.draftId,"teacher",p.revision);
  if(view.digest!==p.digest)conflict("草稿内容已更新，请重新打开");
  if(view.issues.some(i=>i.blockers.length))conflict("请先核对本卷标出的题面缺口");
  return printPaper({...view,paperId:null},p.mode,true);
}
