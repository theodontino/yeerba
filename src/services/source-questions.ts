import {readOutline} from "@/lib/question-bank/prompt-outline";
import {applyGroups} from "@/lib/question-bank/question-groups";
import {randomUUID} from "node:crypto";
import type {Prisma,PrismaClient} from "@/generated/prisma/client";
import {prisma} from "@/lib/prisma";
import type {ParsedQuestionCandidate as Candidate} from "@/lib/question-bank/paper-parser";
import {appearanceImages,sourceImages} from "@/lib/question-bank/paper-images";
import {parseStoredMaterialMeta,type StoredMaterialPagesMeta as Meta} from "./material-meta";
import {ServiceError} from "./service-error";

type DB=Prisma.TransactionClient|PrismaClient;
type Ref=Candidate & {versionRef?:string};
type Body={id:string;outlineJson?:string|null;stemText:string;sharedStemText:string|null;optionsJson:string;answerText:string|null;analysisText:string|null};
const stale=()=>new ServiceError("题目或原件已更新，请重新读取。未覆盖原稿。",409);
export const recorded={question:{reviewState:"recorded"}};

// Material metadata holds only the ordered locators, OCR evidence and the
// version read by the editor. All five editable fields come from one version.
export function fillBodies(meta:Meta,versions:Map<string,Body>){
  for(const q of meta.questions as Ref[]){
    if(!q.versionRef)continue;
    const v=versions.get(q.versionRef);
    if(!v)throw stale();
    q.stemText=v.stemText;q.sharedStemText=v.sharedStemText;q.options=JSON.parse(v.optionsJson);
    q.answerText=v.answerText;q.analysisText=v.analysisText;
    if(v.outlineJson)q.outline=readOutline(v.outlineJson);
    delete q.versionRef;
  }
  return meta;
}
export async function readMaterialMeta(json:string,db:DB=prisma){
  const meta=parseStoredMaterialMeta(json);
  const ids=(meta.questions as Ref[]).flatMap(q=>q.versionRef?[q.versionRef]:[]);
  if(!ids.length)return meta;
  const versions=await db.questionVersion.findMany({where:{id:{in:ids}},
    select:{id:true,outlineJson:true,stemText:true,sharedStemText:true,optionsJson:true,answerText:true,analysisText:true}});
  return fillBodies(meta,new Map(versions.map(v=>[v.id,v])));
}
function body(q:Candidate){
  return {outlineJson:q.outline?JSON.stringify(q.outline):null,stemText:q.stemText,sharedStemText:q.sharedStemText??null,optionsJson:JSON.stringify(q.options),
    answerText:q.answerText??null,analysisText:q.analysisText??null,analysisStatus:q.analysisStatus};
}
function linked(q:Candidate,versionRef:string) {
  return {...q,outline:undefined,sharedStemText:null,stemText:null,options:null,answerText:null,analysisText:null,versionRef};
}

// Compare-and-swap the source receipt and the changed question versions in the
// same transaction. A lost race, bad link or failed edit rolls back both.
export async function saveMaterialQuestions(row:{id:string;pagesJson:string},meta:Meta,
    createdBy:"agent"|"teacher",guard:Prisma.SourceMaterialWhereInput={}){
  const old=await readMaterialMeta(row.pagesJson);
  applyGroups(meta.questions,meta.groups??[],old.groups);
  const refs=new Map((parseStoredMaterialMeta(row.pagesJson).questions as Ref[]).map(q=>[q.questionNo,q.versionRef]));
  const before=new Map(old.questions.map(q=>[q.questionNo,q]));
  return prisma.$transaction(async tx=>{
    const where={...guard,id:row.id,pagesJson:row.pagesJson};
    const material=await tx.sourceMaterial.findFirst({where,select:{usageScope:true,_count:{select:{paperIntakeBatches:true}}}});
    if(!material)throw stale();
    if(material._count.paperIntakeBatches || material.usageScope!=="private_teaching")throw new ServiceError("仅可整理教学原卷",403);
    const origins=await tx.questionSourceAppearance.findMany({where:{materialId:row.id},
      select:{id:true,origin:true,questionId:true,questionNo:true,position:true,imagesJson:true,question:{select:{currentVersionId:true,reviewState:true}}}});
    const entries=new Map(origins.filter(a=>a.origin==="sheet").map(a=>[a.questionNo,a]));
    const captured=new Set(origins.filter(a=>a.origin==="bank").map(a=>a.questionNo));
    const stored=[],seen=new Set<string>();
    for(const [index,q] of meta.questions.entries()){
      const no=q.questionNo, prior=before.get(no), a=entries.get(no);
      if(seen.has(no))throw new ServiceError("卷内标识重复，请保留印刷号并区分条目。",409);
      seen.add(no);
      if(!a && captured.has(no))throw stale();
      const ref=refs.get(no);
      if((ref&&!a)||a?.question.reviewState==="withdrawn")throw stale();
      if(a?.question.reviewState==="recorded" && ref){
        if(!prior||JSON.stringify(body(prior))!==JSON.stringify(body(q)))throw stale();
        stored.push(linked(q,ref));continue;
      }
      if(a && a.question.currentVersionId!==ref)throw stale();
      const position=index+1;
      if(a && ref && prior && a.position===position&&JSON.stringify(q)===JSON.stringify(prior)){
        stored.push(linked(q,ref));continue;
      }
      const images=sourceImages(meta.embeddedImageAssetMap,q);
      // Previously printed versions must still resolve the old crop after a correction.
      // Authorizations and the version's own diagramAssetIdsJson are checked on every read.
      const previousImages = a ? appearanceImages([a]) : [];
      const history = previousImages.filter(old=>!images.some(i=>i.ref===old.ref && i.id===old.id));
      const loc={position,...(q.printedPoints!=null&&q.printedPoints>0?{maxScore:q.printedPoints}:{}),sectionTitle:q.sectionTitle,pageStart:q.pageStart,pageEnd:q.pageEnd,
        hasCrossPage:q.hasCrossPage,hasSharedStem:q.hasSharedStem,regionsJson:JSON.stringify(q.regions),imagesJson:JSON.stringify([...images,...history])};
      const id=a?.questionId??randomUUID();
      if(!a){
        await tx.question.create({data:{id,reviewState:"unreviewed",analysisStatus:q.analysisStatus}});
        await tx.questionSourceAppearance.create({data:{materialId:row.id,questionId:id,origin:"sheet",
          locatorFingerprint:"sheet:"+no,questionNo:no,...loc}});
      }else await tx.questionSourceAppearance.update({where:{id:a.id},data:loc});
      let version=ref;
      if(!version || !prior || JSON.stringify([body(prior),prior.diagramRefs])!==JSON.stringify([body(q),q.diagramRefs])){
        const number=ref?(await tx.questionVersion.findUniqueOrThrow({where:{id:ref},select:{versionNumber:true}})).versionNumber+1:1;
        const v=await tx.questionVersion.create({data:{questionId:id,versionNumber:number,
          changeKind:number===1?"initial_capture":"content_revision",createdBy,...body(q),
          diagramAssetIdsJson:JSON.stringify([...new Set(images.map(i=>i.id))])}});
        version=v.id;
        const saved=await tx.question.updateMany({where:{id,currentVersionId:ref??null},
          data:{currentVersionId:version,analysisStatus:q.analysisStatus}});
        if(!saved.count)throw stale();
      }
      stored.push(linked(q,version));
    }
    const removed=[...entries.values()].filter(a=>!seen.has(a.questionNo) && a.question.reviewState==="unreviewed");
    if(removed.length)await tx.question.updateMany({where:{id:{in:removed.map(a=>a.questionId)}},data:{reviewState:"withdrawn"}});
    const raw=JSON.parse(row.pagesJson);
    const evidence=Array.isArray(raw)?{}:raw;
    for(const key of Object.keys(old))delete evidence[key];
    const pagesJson=JSON.stringify({...evidence,...meta,questions:stored});
    if(!(await tx.sourceMaterial.updateMany({where,data:{pagesJson}})).count)throw stale();
    return pagesJson;
  },{timeout:30000});
}
