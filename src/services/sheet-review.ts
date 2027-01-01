import {createHash} from "node:crypto";
import {z} from "zod";
import type {Prisma,PrismaClient} from "@/generated/prisma/client";
import {lessonReview,type LessonReview,type ReviewInfo,type GradeOp,type SheetDesk} from "@/lib/contracts/grading";
import {readStudentMedia,saveSheetMedia} from "./student-media-storage";
import {ServiceError} from "./service-error";

type DB=PrismaClient|Prisma.TransactionClient;
type Batch={id:string;revision:number;code:string;session:{code:string;id:string;recordings?:{id:string;status:string;revision:number}[]}|null};
export const storedReview=lessonReview.extend({batchId:z.string(),batchRevision:z.int(),pdf:z.string().regex(/^[a-f0-9]{64}$/).optional()});
const key=(batch:Batch)=>"grading-"+(batch.session?.code??batch.id)+"-"+batch.code;
const pdfUrl=(id:string,rev:number)=>"/api/questions/grading?batchId="+encodeURIComponent(id)+"&report="+rev;
function decode(raw:string,batchId:string){
  try{
    const p=storedReview.safeParse(JSON.parse(raw).sheetReview);
    if(p.success&&p.data.batchId===batchId)return p.data;
  }catch{ /* A legacy handoff contains no structured grading summary. */ }
}
export async function currentReviewRevision(db:DB,b:Batch){
  const latest=await db.agentCheckpoint.findFirst({where:{jobId:key(b)},select:{revision:true},orderBy:{revision:"desc"}});
  return latest?.revision??0;
}
export async function readReview(db:DB,b:Batch):Promise<ReviewInfo|undefined>{
  const jobId=key(b);
  const current=await db.agentCheckpoint.findFirst({where:{jobId},orderBy:{revision:"desc"}});
  const data=current&&decode(current.snapshot,b.id);
  if(!data||!current)return;
  const {summary,next,guidance}=data;
  return {summary,next,guidance,jobId,revision:current.revision,stale:b.revision!==data.batchRevision,
    pdfPath:data.pdf?pdfUrl(b.id,current.revision):undefined};
}
// Never accept a path, a locator or PDF bytes in tool JSON. PDFs share the private sheet media backup.
export async function teacherReport(db:DB,id:string,revision:number){
  const b=await db.sheetBatch.findFirst({where:{id,class:{deletedAt:null,semester:{deletedAt:null}}},include:{session:true}});
  const row=b&&await db.agentCheckpoint.findFirst({where:{jobId:key(b),revision}});
  const hash=row&&decode(row.snapshot,id)?.pdf;
  if(!hash)throw new ServiceError("该版复盘没有报告附件",404);
  const file=await readStudentMedia("student-media/answer-sheets/"+hash+".pdf");
  if(createHash("sha256").update(file).digest("hex")!==hash)throw new ServiceError("报告文件有变，请核对",409);
  return file;
}
export async function saveReview(db:PrismaClient,b:Batch,desk:SheetDesk,p:GradeOp,pdf?:Buffer){
  const recap=p.recap;
  if(!recap||p.expectedRevision!==b.revision||p.reviewRevision===undefined||!desk.automatic||!desk.progress.confirmed)
    throw new ServiceError("请读取已入库课堂批次及复盘版本，再交回本次小结",409);
  if(recap.guidance.some(h=>!desk.layout.flat().some(box=>box.no===h.no)))
    throw new ServiceError("只给本次实际使用的题记录提示",400);
  if(pdf&&(!pdf.length||pdf.length>32*1024*1024||pdf.subarray(0,5).toString()!=="%PDF-"||!pdf.subarray(-2048).includes("%%EOF")))
    throw new ServiceError("请选择完整的教师报告 PDF（32 MB 以内）",400);
  const hash=pdf?(await saveSheetMedia(pdf,"pdf")).hash:undefined;
  const jobId=key(b),revision=p.reviewRevision+1;
  const sheetReview={...recap,batchId:b.id,batchRevision:b.revision,pdf:hash};
  const requestKey=createHash("sha256").update(JSON.stringify([revision,sheetReview])).digest("hex");
  const done=desk.students.filter(s=>s.state==="confirmed");
  const count=done.reduce((sum,s)=>sum+s.marks.filter(m=>m.score!==null).length,0);
  const {presentMissing,absent,unknownMissing}=desk.progress;
  const results=[{kind:"external",ref:b.code+" · "+done.length+" 份入库 · "+count+" 项计分 · 到课未交 "+presentMissing+" · 未到无卡 "+absent+" · 考勤待核 "+unknownMissing,version:"批次 "+b.revision,status:"completed"}];
  for(const r of b.session?.recordings??[])if(["transcribed","review_pending","completed"].includes(r.status))
    results.push({kind:"recording",ref:r.id,version:String(r.revision),status:"completed"});
  const snapshot={goal:desk.className+" · "+desk.title+" · 批改复盘",panels:["products","observations","next"],
    studentIds:[],sessionIds:b.session?[b.session.id]:[],planIds:[],results,questions:[],next:recap.next,sheetReview};
  await db.$transaction(async tx=>{
    if(!await tx.sheetBatch.findFirst({where:{id:b.id,revision:b.revision,shared:true,class:{deletedAt:null,semester:{deletedAt:null}}}}))
      throw new ServiceError("批次或共享状态已变，请刷新",409);
    const prior=await tx.agentCheckpoint.findFirst({where:{jobId},orderBy:{revision:"desc"}});
    if(prior?.requestKey===requestKey)return;
    if((prior?.revision??0)!==revision-1)throw new ServiceError("复盘已有新版本，先读回再更新",409);
    await tx.agentCheckpoint.create({data:{jobId,revision,requestKey,snapshot:JSON.stringify(snapshot)}});
  });
  return {jobId,revision,url:"/tasks?jobId="+encodeURIComponent(jobId),pdfPath:hash?pdfUrl(b.id,revision):undefined};
}

export async function previousGrading(db:DB,sessionId:string,classId:string){
  const batches=await db.sheetBatch.findMany({where:{classId,sessionId,shared:true,results:{some:{}}},
    select:{id:true,code:true,revision:true,session:{select:{id:true,code:true}},results:{select:{marksJson:true}}},
    orderBy:{createdAt:"desc"},take:5});
  return Promise.all(batches.map(async b=>{
    const review=await readReview(db,b);
    const marks=b.results.flatMap(r=>JSON.parse(r.marksJson) as SheetDesk["students"][number]["marks"]);
    return {batchId:b.id,code:b.code,received:b.results.length,graded:marks.filter(m=>m.score!==null).length,
      unclear:marks.filter(m=>m.unscored==="unclear").length,blank:marks.filter(m=>m.unscored==="blank").length,
      review:review?.stale?{stale:true,note:"成绩或批次有变化，请读回最新结果"}:review,
      note:"班级提示不等于每人受助。按需用 grade_papers read 查本批或用逐题证据看原答。"};
  }));
}

// One indexed lookup for a scoped set of actual receipts. Return short labels, not a class report in every cell.
export async function matrixSheetHints(db:DB,rows:{id:string;idempotencyKey:string;studentId:string;sessionId:string|null;classId:string|null}[]){
  const hints=new Map<string,{no:number;classModes:LessonReview["guidance"][number]["mode"][]}>();
  const keys=rows.flatMap(r=>{
    const match=/^sheet:([^:]+):([1-9]\d*)$/.exec(r.idempotencyKey);
    return match?[{row:r,resultId:match[1],no:Number(match[2])}]:[];
  });
  if(!keys.length)return hints;
  const receipts=await db.sheetResult.findMany({where:{id:{in:[...new Set(keys.map(k=>k.resultId))]},batch:{shared:true,class:{deletedAt:null,semester:{deletedAt:null}}}},
    select:{id:true,studentId:true,batch:{select:{id:true,sessionId:true,classId:true,code:true,session:{select:{id:true,code:true}},revision:true}}}});
  const jobs=[...new Set(receipts.map(r=>key(r.batch)))];
  const reviews=await db.agentCheckpoint.findMany({where:{jobId:{in:jobs}},select:{jobId:true,snapshot:true},orderBy:{revision:"asc"}});
  const latest=new Map(reviews.map(v=>[v.jobId,v.snapshot]));
  const byId=new Map(receipts.map(r=>[r.id,r]));
  const rules=new Map(receipts.map(r=>[r.batch.id,latest.get(key(r.batch))]));
  const decoded=new Map([...rules].map(([id,raw])=>[id,raw?decode(raw,id):undefined]));
  for(const {row,resultId,no} of keys){
    const r=byId.get(resultId);
    if(!r||r.studentId!==row.studentId||r.batch.sessionId!==row.sessionId||r.batch.classId!==row.classId)continue;
    const review=decoded.get(r.batch.id);
    hints.set(row.id,{no,classModes:[...new Set(review?.guidance.filter(h=>h.no===no).map(h=>h.mode))]});
  }
  return hints;
}
