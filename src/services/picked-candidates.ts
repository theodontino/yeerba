import {readMaterialMeta} from "./source-questions";
import type { Prisma,PrismaClient } from "@/generated/prisma/client";
import { canonicalSha256 as hash } from "./evaluation/canonical-hash";
import {ServiceError} from "./service-error";
import {canReadBank} from "./bank-search-entries";
import {inspectSharedTask,reviewKey} from "./shared-candidate-search";
import {cropRegion} from "./question-asset-storage";
import type {SharedTaskTarget} from "@/lib/contracts/material-review";
import type {DraftView} from "@/lib/contracts/editable-paper";
import {answerSections,partsOf} from "@/lib/question-bank/intake-analysis";
import {intakeTasks} from "@/lib/question-bank/intake-tasks";
import {unsafeStudentText} from "@/lib/question-bank/student-answer-markers";
import {imageRefs} from "@/lib/question-bank/paper-images";
type DB=PrismaClient|Prisma.TransactionClient;
type Pin={
  questionId?:string; versionId?:string;
  target:SharedTaskTarget; originalHash:string; part:string; href:string; location:string;
  warning:string; required:boolean; description:string; type:string; topic:string; difficulty:string;
  source:DraftView["sources"][string];
};
const ownerKey="local_teacher:source-pin";
const refused=()=>new ServiceError("来源已撤回或修订，请回到原题核对",409);
const clean=(v:unknown)=>hash(JSON.parse(JSON.stringify(v)));
export async function pinCandidate(db:PrismaClient,target:SharedTaskTarget,excerpt:boolean){
  if(target.origin==="bank")throw refused();
  const inspected=await inspectSharedTask(target,db);
  const material=await db.sourceMaterial.findUniqueOrThrow({where:{id:target.materialId}});
  const meta=await readMaterialMeta(material.pagesJson,db);
  const q=target.origin?undefined:meta.questions.find(x=>x.questionNo===target.no);
  if(!target.origin&&(!q||reviewKey(material.pagesJson)!==target.revision))throw refused();
  const orig=inspected.original;
  const part=excerpt?target.part:"";
  if(excerpt&&!part)throw new ServiceError("此处没有独立小问，请选整题",400);
  const tags=meta.intake?.suggestions?.[target.no]?.labels??[];
  const label=(dimension:string)=>tags.find(l=>l.dimension===dimension)?.tag??"";
  const warning:string[]=["来源为待核候选"];
  if(inspected.contentIssue)warning.push(inspected.contentIssue);
  const solution=q&&meta.intake?.solutions?.[target.no];
  if(solution?.draft&&solution.questionHash===reviewKey(JSON.stringify(q))&&
    (!part||!solution.held?.some(h=>h.ref===target.ref)))warning.push("本机有 AI 试解，待核对");
  const images:string[]=[];
  const required=Boolean(q?.visualCount||inspected.needsVisualReview&&/图|装置|曲线/.test(orig.stem));
  // Only derived question crops may enter a paper. Never substitute a full page or an answer page.
  if(q&&required&&!imageRefs([orig.sharedStem,orig.stem,...orig.options].join("\n")).length&&!q.hasLeakMarkers&&!q.requiresManualCrop&&!unsafeStudentText(orig.stem)&&
    !q.regions.some(r=>{const page=r.page??q.pageStart;
      return (!meta.review?.companion && q.answerPages?.includes(page))||meta.intake?.agentPaper?.catalog?.["p"+page]?.answers.length;})){
    try{
      for(const r of q.regions){
        const ix=(r.page??q.pageStart)-1;
        const pg=meta.pages[ix];
        if(!pg||!meta.pageRasterAssetIds[ix]||pg.textLines.some(l=>l.y>=r.y&&l.y<r.y+r.h&&unsafeStudentText(l.text)))throw refused();
        const masks=pg.textLines.flatMap(l=>l.overprints?.map(o=>o.rect)??[]);
        const asset=await cropRegion(meta.pageRasterAssetIds[ix],r,"question_crop",masks);
        images.push(asset.id);
      }
    }catch{images.length=0}
  }

  let stem=[orig.sharedStem,orig.stem].filter(Boolean).join("\n");
  if(!part && orig.sharedStem && images.length && !imageRefs(stem).length){
    // A question crop need not contain the shared prompt on the preceding page.
    stem=[orig.sharedStem,...images.map(id=>"![]("+id+")")].join("\n");
  }
  let options=orig.options,answer=orig.answer??"",analysis=orig.analysis??"";
  if(part){
    const tasks=intakeTasks({stemText:orig.stem,options:orig.options},true);
    const located=tasks.find(x=>x.ref===target.ref && x.part===part);
    if(!located)throw refused();
    stem=excerptText(orig.sharedStem,orig.stem,orig.options,part,located.text);
    options=[];answer=inspected.task.answer??"";analysis="";
    warning.push("摘问需核对共用材料、已知条件及答案");
  }
  if(!answer)warning.push("答案待补");
  const where=q?.wordLines?"Word 第 "+q.wordLines.join("–")+" 段":
    q?"第"+q.pageStart+(q.pageEnd>q.pageStart?"–"+q.pageEnd:"")+"页":"";
  const location=[inspected.title,/^第/.test(target.no)?target.no:"第"+target.no+"题",where].filter(Boolean).join(" · ");
  // The source owns the reference map. Never treat a filename or an arbitrary ID in text as an asset.
  const answerImages:string[]=[];
  if(imageRefs([stem,...options,answer,analysis].join("\n")).length){
    const imported=target.origin==="inbox"?await db.questionSourceAppearance.findFirst({
      where:{importId:target.recordId,materialId:target.materialId,question:{reviewState:"unreviewed"}},select:{imagesJson:true}
    }):null;
    const refs=new Map<string,string>();
    if(imported){
      for(const r of JSON.parse(imported.imagesJson) as {ref:string;id:string}[])refs.set(r.ref,r.id);
    }else if(q){
      for(const ref of q.diagramRefs??[]){
        const key=meta.embeddedImageAssetMap[ref];
        if(typeof key==="string")refs.set(ref,key);
      }
      for(const ref of imageRefs([orig.sharedStem,orig.stem,...orig.options].join("\n"))){
        const key=meta.embeddedImageAssetMap[ref];
        if(typeof key==="string")refs.set(ref,key);
      }
    }
    const allowed=new Set((await db.questionAsset.findMany({where:{
      id:{in:[...new Set(refs.values())]},assetKind:{in:["diagram_crop","question_crop"]},mimeType:{startsWith:"image/"}
    },select:{id:true}})).map(r=>r.id));
    const bind=(s:string,teacher=false)=>s.replace(/!\[[^\]]*\]\(([^)\s]+)\)/g,(_,ref:string)=>{
      const key=images.includes(ref)?ref:refs.get(ref);
      if(!key||(!images.includes(key)&&!allowed.has(key))){
        warning.push(teacher?"解析图待核":"原图待核，可先选题");
        return teacher?"[解析图待核]":"[缺图]";
      }
      if(!images.includes(key)&&!answerImages.includes(key))(teacher?answerImages:images).push(key);
      return "![]("+key+")";
    });
    stem=bind(stem);options=options.map(s=>bind(s));answer=bind(answer,true);analysis=bind(analysis,true);
  }
  if(required)warning.push(images.length?"请对照配图与原页":"请核对摘问是否需要原图");
  if(!inspected.questionId||!inspected.versionId)throw refused();
  const version=await db.questionVersion.findUniqueOrThrow({where:{id:inspected.versionId,questionId:inspected.questionId},
    select:{versionNumber:true}});
  const pin:Pin={questionId:inspected.questionId,versionId:inspected.versionId,target,originalHash:q?clean(q):target.revision,part,href:inspected.teacherPath,location,
    description:meta.intake?.briefs?.[target.no]?.text??"",type:label("question_type")||(options.length?"选择题":"解答题"),
    topic:label("knowledge_point")||inspected.task.kind||"",difficulty:label("difficulty"),required,warning:warning.join(" · "),
    source:{version:version.versionNumber,locations:[location],stem,options,answer,analysis,images,answerImages}};
  const json=JSON.stringify(pin);const id=reviewKey(json);
  const row=await db.questionBasketRevision.upsert({where:{requestKey:"pin:"+id},update:{},create:{
    ownerKey,basketKey:"pin:"+id,revision:1,requestHash:id,contentHash:id,title:location,selectionJson:json,requestKey:"pin:"+id}});
  if(row.contentHash!==id||row.ownerKey!==ownerKey||row.selectionJson!==json)throw refused();
  return {pin,id};
}
export async function readPin(db:DB,id:string,check:"paper"|"agent"|"publish"="paper"){
  const row=await db.questionBasketRevision.findUnique({where:{requestKey:"pin:"+id},select:{ownerKey:true,selectionJson:true}});
  if(!row||row.ownerKey!==ownerKey||reviewKey(row.selectionJson)!==id)throw refused();
  const pin=JSON.parse(row.selectionJson)as Pin;
  if(check!=="paper"){
    const t=pin.target;
    const link=await db.questionSourceAppearance.findFirst({where:t.origin==="inbox"?
      {materialId:t.materialId,importId:t.recordId}:{materialId:t.materialId,origin:"sheet",questionNo:t.no},
      select:{questionId:true,question:{select:{currentVersionId:true,reviewState:true}}}});
    if(!link||link.question.reviewState==="withdrawn"||!link.question.currentVersionId||
      (pin.questionId&&pin.questionId!==link.questionId))throw refused();
    if(link.question.reviewState==="recorded"){
      if(check==="agent"&&!canReadBank())throw refused();
      return pin;
    }
    if(pin.versionId&&pin.versionId!==link.question.currentVersionId)throw refused();
    pin.questionId=link.questionId;
    pin.versionId=link.question.currentVersionId;
    if(t.origin==="inbox"){await inspectSharedTask(t,db);return pin}
    const m=await db.sourceMaterial.findUnique({where:{id:t.materialId},select:{usageScope:true,pagesJson:true,_count:{select:{paperIntakeBatches:true}}}});
    if(!m||m.usageScope!=="private_teaching"||m._count.paperIntakeBatches)throw refused();
    const meta=await readMaterialMeta(m.pagesJson,db),q=meta.questions.find(x=>x.questionNo===t.no);
    if(!q||q.hasLeakMarkers||meta.intake?.notes?.[t.no]?.excluded)throw refused();
    if(clean(q)!==pin.originalHash){
      // A native text read loses everything after NUL. Accept an old pin
      // only if both the raw evidence and its display version still agree.
      const evidence=await db.questionSourceAppearance.findFirst({where:{materialId:t.materialId,origin:"sheet",questionNo:t.no,
        issues:{contains:"GLYPH_CHECK"}},select:{originalJson:true}});
      if(!evidence || clean(JSON.parse(evidence.originalJson))!==pin.originalHash ||
        clean(JSON.parse(evidence.originalJson.replaceAll("\\u0000","�")))!==clean(q))throw refused();
    }
    if(check==="agent"){
      // A pin freezes content, not authorization. Reuse the live, per-question scope.
      pin.target={...t,revision:reviewKey(m.pagesJson)};
      await inspectSharedTask(pin.target,db);
    }
  }
  return pin;
}

// A parent can carry conditions without being an answerable question itself.
export function excerptText(shared:string|null|undefined,stem:string,options:string[],part:string,quote:string){
  const sections=answerSections({stemText:stem,options});
  const parent=part.replace(/[①-⑳]$/u,"");
  const condition=parent&&parent!==part?partsOf(stem).find(p=>p.part===parent)?.text:"";
  const pre=stem.indexOf(sections[0]?.text??"");
  const intro=pre>0?stem.slice(0,pre).trim()
    .replace(/[①-⑳]\s*$/u,"").replace(/[（(]\s*\d+\s*[）)]\s*$/u,"").trim():"";
  // A numbered list followed by "填序号" is shared input. An older task
  // reference can point at its last bullet. Preserve that source span only.
  let selected=sections.find(s=>s.part===part)?.text??quote;
  if(parent!==part && /填(?:写)?序号/.test(selected)){
    const group=sections.filter(s=>s.part.startsWith(parent)&&/^[①-⑳]$/u.test(s.part.slice(parent.length)));
    const at=group.findIndex(s=>s.part===part);
    if(at>0&&group.slice(0,at).every(s=>!/[？?＿_]|填(?:写)?序号/.test(s.text))){
      const first=group[0],start=stem.indexOf(first.text),end=stem.indexOf(selected,start);
      const mark=stem.lastIndexOf(first.part.slice(-1),start);
      if(mark>=0&&end>start)selected=stem.slice(mark,end+selected.length);
    }
  }
  return [shared,intro,condition&&!intro.includes(condition)?condition:"",selected]
    .filter(Boolean).join("\n");
}
