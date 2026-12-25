import { z } from "zod";
import { PaperSelectionSchema as selectionSchema } from "@/lib/contracts/paper-catalog";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { canonicalSha256 } from "@/services/evaluation/canonical-hash";
import { assessPaper } from "./paper-review";
import { unsafeStudentText } from "@/lib/question-bank/student-answer-markers";
import type { PaperReview } from "@/lib/contracts/paper-catalog";
import { renderBankDocument } from "./bank-word";
import { ServiceError } from "./service-error";

const id=z.string().trim().min(1).max(200);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const saveSchema=z.strictObject({
  basketKey:id,expectedRevision:z.int().nonnegative(),requestKey:id,title:id,
  selection:selectionSchema,items:z.array(z.strictObject({questionId:id,versionId:id,expectedVersionHash:hash.optional()})).max(100),
});
const publishSchema=z.strictObject({
  paperKey:id,expectedRevision:z.int().nonnegative(),requestKey:id,title:id,basketRevisionId:id,expectedContentHash:hash,reviewHash:hash.optional(),
});
type DB=PrismaClient|Prisma.TransactionClient;
type Actor={role:"teacher"|"agent";actorId:string};
const OWNER="local_teacher";
function assertTeacher(actor:Actor){if(actor.role!=="teacher"||actor.actorId!==OWNER)throw new ServiceError("仅可信教师可保存正式组卷资产",403);}
const serialize=(v:unknown)=>JSON.parse(JSON.stringify(v));
const versionHash=(v:unknown)=>canonicalSha256(serialize(v));
const includeBasket={items:{orderBy:{position:"asc" as const},include:{version:true,question:{select:{currentVersionId:true,subject:true,level:true}}}}} satisfies Prisma.QuestionBasketRevisionInclude;
type LoadedBasket=Prisma.QuestionBasketRevisionGetPayload<{include:typeof includeBasket}>;
function basketDigest(basket:Pick<LoadedBasket,"title"|"selectionJson"|"ownerKey">&{items:Array<Pick<LoadedBasket["items"][number],"position"|"questionId"|"versionId"|"versionHash"|"sourceRefsJson">>}){
  return canonicalSha256({title:basket.title,selection:JSON.parse(basket.selectionJson),ownerKey:basket.ownerKey,
    items:basket.items.map(i=>({position:i.position,questionId:i.questionId,versionId:i.versionId,versionHash:i.versionHash,
      sourceRefs:JSON.parse(i.sourceRefsJson)}))});
}
async function loadBasket(db:DB,id:string){
  const basket=await db.questionBasketRevision.findFirst({where:{id,ownerKey:OWNER},include:includeBasket});
  if(!basket)throw new ServiceError("题篮版本不存在",404);
  if(basketDigest(basket)!==basket.contentHash || basket.items.some((i,index)=>i.position!==index+1||
      i.version.questionId!==i.questionId||versionHash(i.version)!==i.versionHash))
    throw new ServiceError("固定题目版本或题篮内容已变化，不能静默替换",409);
  return basket;
}
// Store the review alongside the fixed selection, covered by the existing basket digest.
// The public save schema deliberately does not accept client-supplied check results.
function savedSelection(basket:LoadedBasket) {
  const {paperReview,...selection} = JSON.parse(basket.selectionJson);
  return { selection:selectionSchema.parse(selection), review:paperReview as PaperReview | undefined };
}
function viewBasket(basket:LoadedBasket){
  return {id:basket.id,basketKey:basket.basketKey,revision:basket.revision,title:basket.title,
    ...savedSelection(basket),contentHash:basket.contentHash,createdAt:basket.createdAt,
    items:basket.items.map(i=>({questionId:i.questionId,versionId:i.versionId,versionHash:i.versionHash,position:i.position,
      sourceRefs:JSON.parse(i.sourceRefsJson),stem:i.version.stemText,shared:i.version.sharedStemText,
      versionNumber:i.version.versionNumber,stale:i.question.currentVersionId!==i.versionId}))};
}
export async function previewIndependentPaper(db:DB,raw:unknown) {
  const p=saveSchema.pick({selection:true,items:true}).parse(raw);
  return assessPaper(db,p.items,p.selection,undefined,true);
}

async function verifyBasket(db:DB,basket:LoadedBasket,title:string,confirmation?:{reviewHash?:string}) {
  if(!basket.items.length)throw new ServiceError("空题篮不能成为正式试卷",400);
  if(unsafeStudentText(title))throw new ServiceError("试卷标题疑含答案或私人批注",409);
  const {selection,review}=savedSelection(basket);
  const current=await assessPaper(db,basket.items,selection,undefined,true);
  const problems=[...current.blockers,...current.items.flatMap(i=>i.blockers.map(code=>"第 "+i.position+" 题 "+code))];
  if(problems.length)throw new ServiceError("请先处理 "+problems.join("、"),409);
  // Once published, a later tag check should not revoke the teacher's decision on this paper.
  if(!confirmation && review){
    if(review.contentDigest!==current.contentDigest)throw new ServiceError("本卷图文已变化，请重新核对后出卷",409);
    return current;
  }
  if(confirmation && ((review && review.digest!==current.digest) ||
    (confirmation.reviewHash && confirmation.reviewHash!==current.digest)))
    throw new ServiceError("本卷的选题条件或检查结果已经变化，请重新核对并保存题篮",409);
  if(current.items.some(i=>i.warnings.length)) {
    if(!review || review.digest!==current.digest || (confirmation && confirmation.reviewHash!==current.digest))
      throw new ServiceError("这份题篮有待核对事项，请查看并确认本次出卷，题库标注不会改变",409);
  }
  return current;
}
export async function saveIndependentBasket(db:PrismaClient,raw:unknown,actor:Actor) {
  assertTeacher(actor);const p=saveSchema.parse(raw);
  if(new Set(p.items.map(i=>i.questionId)).size!==p.items.length)throw new ServiceError("题篮中同一题目不得重复",400);
  const requestHash=canonicalSha256(p);
  return db.$transaction(async tx=>{
    const replay=await tx.questionBasketRevision.findUnique({where:{requestKey:p.requestKey}});
    if(replay){if(replay.ownerKey!==OWNER||replay.requestHash!==requestHash)throw new ServiceError("请求键已绑定其他题篮内容",409);
      return viewBasket(await loadBasket(tx,replay.id));}
    const prior=await tx.questionBasketRevision.findFirst({where:{basketKey:p.basketKey},orderBy:{revision:"desc"}});
    if(prior&&prior.ownerKey!==OWNER)throw new ServiceError("题篮超出授权范围",403);
    if((prior?.revision??0)!==p.expectedRevision)throw new ServiceError("题篮修订已变化，请重新读取",409);
    const versions=await tx.questionVersion.findMany({where:{id:{in:p.items.map(i=>i.versionId)}}});
    const questions=await tx.question.findMany({where:{id:{in:p.items.map(i=>i.questionId)}},select:{id:true,subject:true,
      appearances:{orderBy:{id:"asc"},select:{id:true,materialId:true,questionNo:true,locatorFingerprint:true,pageStart:true,pageEnd:true,
        material:{select:{title:true,usageScope:true,sha256:true}}}}}});
    const items=p.items.map((i,index)=>{
      const v=versions.find(v=>v.id===i.versionId&&v.questionId===i.questionId);
      const q=questions.find(q=>q.id===i.questionId);
      if(!v||!q||q.subject!==p.selection.subject)throw new ServiceError("题目、学科或固定版本不匹配",409);
      const digest=versionHash(v);
      if(i.expectedVersionHash&&i.expectedVersionHash!==digest)throw new ServiceError("原固定版本内容已变化，请重新核对",409);
      return {position:index+1,questionId:q.id,versionId:v.id,versionHash:digest,sourceRefsJson:JSON.stringify(q.appearances)};
    });
    const paperReview=await assessPaper(tx,p.items,p.selection,undefined,true);
    const selectionJson=JSON.stringify({...p.selection,paperReview});
    const contentHash=basketDigest({title:p.title,selectionJson,ownerKey:OWNER,items});
    const row=await tx.questionBasketRevision.create({data:{basketKey:p.basketKey,revision:p.expectedRevision+1,
      title:p.title,selectionJson,ownerKey:OWNER,contentHash,requestKey:p.requestKey,requestHash,
      items:{create:items}}});
    return viewBasket(await loadBasket(tx,row.id));
  },{timeout:30000});
}
export async function publishIndependentPaper(db:PrismaClient,raw:unknown,actor:Actor) {
  assertTeacher(actor);const p=publishSchema.parse(raw);const requestHash=canonicalSha256(p);
  return db.$transaction(async tx=>{
    const replay=await tx.paperSetRevision.findUnique({where:{requestKey:p.requestKey}});
    if(replay){if(replay.ownerKey!==OWNER||replay.requestHash!==requestHash)throw new ServiceError("请求键已绑定其他正式试卷",409);return replay;}
    const prior=await tx.paperSetRevision.findFirst({where:{paperKey:p.paperKey},orderBy:{revision:"desc"}});
    if(prior&&prior.ownerKey!==OWNER)throw new ServiceError("试卷超出授权范围",403);
    if((prior?.revision??0)!==p.expectedRevision)throw new ServiceError("正式试卷修订已变化",409);
    const basket=await loadBasket(tx,p.basketRevisionId);
    if(basket.contentHash!==p.expectedContentHash)throw new ServiceError("教师确认的题篮版本或内容不一致",409);
    await verifyBasket(tx,basket,p.title,p);
    return tx.paperSetRevision.create({data:{paperKey:p.paperKey,revision:p.expectedRevision+1,requestKey:p.requestKey,requestHash,
      title:p.title,basketRevisionId:basket.id,basketContentHash:basket.contentHash,ownerKey:OWNER,approvedBy:actor.actorId,approvedAt:new Date()}});
  },{timeout:30000});
}
export async function listIndependentPapers(db:DB) {
  const [baskets,papers]=await Promise.all([
    db.questionBasketRevision.findMany({where:{ownerKey:OWNER},orderBy:[{createdAt:"desc"},{revision:"desc"}],take:200,
      select:{id:true,basketKey:true,revision:true,title:true,createdAt:true,contentHash:true,_count:{select:{items:true}}}}),
    db.paperSetRevision.findMany({where:{ownerKey:OWNER},orderBy:[{approvedAt:"desc"},{revision:"desc"}],take:200,
      select:{id:true,paperKey:true,revision:true,title:true,basketRevisionId:true,basketContentHash:true,approvedAt:true}}),
  ]);
  return {baskets,papers};
}
export async function readIndependentBasket(db:DB,revisionId:string) {
  return viewBasket(await loadBasket(db,revisionId));
}
export async function readIndependentPaper(db:DB,revisionId:string) {
  const paper=await db.paperSetRevision.findFirst({where:{id:revisionId,ownerKey:OWNER}});
  if(!paper)throw new ServiceError("正式试卷版本不存在",404);
  const basket=await loadBasket(db,paper.basketRevisionId);
  if(basket.contentHash!==paper.basketContentHash)throw new ServiceError("正式试卷冻结内容失效",409);
  return {paper,basket:viewBasket(basket)};
}
export async function exportIndependentPaper(raw:unknown,actor:Actor,format:"docx"|"pdf"="docx") {
  assertTeacher(actor);
  const p=z.strictObject({paperRevisionId:id,expectedContentHash:hash,mode:z.enum(["teacher","student"])}).parse(raw);
  const paper=await prisma.paperSetRevision.findFirst({where:{id:p.paperRevisionId,ownerKey:OWNER}});
  if(!paper||paper.basketContentHash!==p.expectedContentHash)throw new ServiceError("请重新核对所选正式试卷版本",409);
  const basket=await loadBasket(prisma,paper.basketRevisionId);
  if(basket.contentHash!==paper.basketContentHash)throw new ServiceError("正式试卷冻结内容失效",409);
  const review=await verifyBasket(prisma,basket,paper.title);
  const document=await renderBankDocument({mode:p.mode,paperTitle:paper.title,targets:basket.items.map(i=>({questionId:i.questionId,versionId:i.versionId}))},format,review);
  const rechecked=await loadBasket(prisma,paper.basketRevisionId);
  if(rechecked.contentHash!==paper.basketContentHash)throw new ServiceError("导出期间冻结内容发生变化",409);
  await verifyBasket(prisma,rechecked,paper.title);
  return document;
}
