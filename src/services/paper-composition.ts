import {candidateKey} from "@/lib/contracts/live-basket";
import {readPin} from "./picked-candidates";
import {randomUUID,createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {resolveSafeAssetPath} from "./question-asset-storage";
import type {Prisma,PrismaClient} from "@/generated/prisma/client";
import {paperBody,itemRefs,type DraftItem,type DraftBody,type DraftView,type DraftIssue} from "@/lib/contracts/editable-paper";
import {imageRoles,imageRefs,optionLines} from "@/lib/question-bank/paper-images";
import {unsafeStudentText} from "@/lib/question-bank/student-answer-markers";
import {canonicalSha256} from "./evaluation/canonical-hash";
import {verifyPinnedLessonActivities} from "./lesson-plan-service";
import {assessPaper} from "./paper-review";
import {ServiceError} from "./service-error";

type DB=PrismaClient|Prisma.TransactionClient;
export const digest=(value:unknown)=>canonicalSha256(JSON.parse(JSON.stringify(value)));
const problem=(message:string):never=>{throw new ServiceError(message,400)};
const fieldText=(q:DraftItem)=>[q.stem,q.options,q.answer,q.analysis];
const normal=(s:string)=>s.replace(/\s+/g,"");
const missingFigure=/(?:如图所示|见下图|见右图|根据下图|如下图|图[片示]?缺失|\[缺图\]|\[(?:IMAGE|原图|SEE_IMAGE|待识别|OCR待补)\])/i;
const factLabels=["subject_or_level","outside_material_scope","excluded_knowledge_tag","beyond_covered_prerequisites"];

function webItem(entry:{id:string;originalJson:string;imagesJson:string}){
  const raw=JSON.parse(entry.originalJson);
  if(!raw.web||!entry.id.startsWith("web-"))throw new ServiceError("请使用已导入的本机网页题集",409);
  const ids=new Map<string,string>((JSON.parse(entry.imagesJson) as {id:string;ref:string}[]).map(r=>[r.ref,r.id]));
  const fix=(t:string)=>t.replace(/〔(图\d+)〕|!\[[^\]]*\]\((图\d+)\)/g,(_,a,b)=>ids.has(a??b)?"![]("+ids.get(a??b)+")":"[缺图]");
  const row={webRef:entry.id,stem:fix(raw.stem??""),options:optionLines(raw.options_json??"[]").map(fix),
    answer:fix(raw.answer??""),analysis:fix(raw.analysis??""),kind:"original",title:raw.q_type||"",
    columns:raw.columns??1,lines:Math.min(20,raw.lines??1)};
  const allowed=new Set(ids.values());
  const images=imageRefs([row.stem,...row.options].join("\n")).filter(id=>allowed.has(id));
  const answerImages=imageRefs(row.answer+"\n"+row.analysis).filter(id=>allowed.has(id)&&!images.includes(id));
  const source={version:1,locations:[raw.archiveTitle+" · "+raw.q_num],images,answerImages,
    stem:row.stem,options:row.options,answer:row.answer,analysis:row.analysis};
  return {row,source};
}
export async function composeArchive(db:DB,materialId:string){
  const rows=await db.bankIntake.findMany({where:{materialId,id:{startsWith:"web-"}},orderBy:{fingerprint:"asc"},take:101});
  if(!rows.length||rows.length>100)throw new ServiceError("请从已导入的 1 至 100 题网页题集开始",400);
  return composePaper(db,{title:"网页选题 · 化学练习",items:rows.map(r=>webItem(r).row)});
}

// One source can supply several questions, one question can draw on multiple versions.
// The relational basket rows pin each source once. Sequence and identity belong to the paper.
export async function composePaper(db:DB,raw:unknown,previous?:DraftBody){
  const parsed=paperBody.parse(raw);
  const body:DraftBody={...parsed,items:parsed.items.map(i=>({...i,itemId:i.itemId??randomUUID()}))};
  if(new Set(body.items.map(i=>i.itemId)).size!==body.items.length)problem("同一卷内题目标识重复，请给新增题分配新标识");
  if(JSON.stringify(body).length>1_500_000)problem("卷面过长，请删减重复材料");
  const refs=body.items.flatMap(i=>i.sources);
  const pins=[...new Map(refs.map(s=>[s.questionId,{questionId:s.questionId,versionId:s.versionId}])).values()];
  if(pins.length>200||refs.some(s=>!pins.some(p=>p.questionId===s.questionId&&p.versionId===s.versionId)))
    problem("同一原题在一份卷中请使用同一版本，最多 200 个来源");
  const checked=await verifyPinnedLessonActivities(pins,{verificationMode:"teacher_only",excludedKnowledgeTags:[]},db);
  const report=await assessPaper(db,pins,body.selection,checked,true);
  const imports=await db.bankIntake.findMany({where:{questionId:{in:pins.map(s=>s.questionId)}},select:{questionId:true,imagesJson:true}});
  const versions=await db.questionVersion.findMany({where:{id:{in:pins.map(p=>p.versionId)}},
    include:{question:{select:{appearances:{orderBy:{id:"asc"},select:{id:true,questionNo:true,materialId:true,material:{select:{title:true,usageScope:true}}}}}}}});
  const sources:DraftView["sources"]=Object.create(null);
  const candidateSources=new Map<string,Awaited<ReturnType<typeof readPin>>>();
  for(const id of new Set(body.items.flatMap(i=>i.candidateRef?[i.candidateRef]:[]))){
    const pinned=await readPin(db,id);
    candidateSources.set(id,pinned);
    sources[candidateKey(id)]={...pinned.source,difficulty:pinned.difficulty?pinned.difficulty+"（建议）":undefined};
  }
  const webIds=[...new Set(body.items.flatMap(i=>i.webRef?[i.webRef]:[]))];
  const web=webIds.length?await db.bankIntake.findMany({where:{id:{in:webIds}},orderBy:{id:"asc"}}):[];
  if(web.length!==webIds.length)throw new ServiceError("关联网页题目已不可用",409);
  const webAssets=new Set<string>();
  for(const entry of web){
    const {source}=webItem(entry);
    sources[entry.id]=source;
    for(const id of [...source.images,...source.answerImages])webAssets.add(id);
  }
  const webHashes:string[]=[];
  for(const a of webAssets.size?await db.questionAsset.findMany({where:{id:{in:[...webAssets]}},orderBy:{id:"asc"}}):[]){
    if(!["diagram_crop","question_crop"].includes(a.assetKind)||!a.mimeType.startsWith("image/"))problem("网页原图未通过题图检查");
    const data=await readFile(resolveSafeAssetPath(a.relativeLocator));
    if(createHash("sha256").update(data).digest("hex")!==a.sha256)problem("网页原图已变化");
    webHashes.push(a.sha256);
  }
  if(webHashes.length!==webAssets.size)problem("缺少网页题图");
  const checks=new Map(report.items.map(v=>[v.versionId,v]));
  const rows=pins.map(({questionId,versionId},index)=>{
    const item=versions.find(a=>a.id===versionId && a.questionId===questionId);
    const check=checks.get(versionId);
    if(!item||!check)throw new ServiceError("无法匹配题目和来源版本，请刷新题库后重试",409);
    const {question,...v}=item;
    const map=imageRoles(v,JSON.parse(imports.find(i=>i.questionId===questionId)?.imagesJson||"[]"));
    const aliases=new Map<string,string>();
    for(const [id,keys] of map.refsById)for(const key of keys)aliases.set(key,id);
    const fix=(s:string)=>s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,(all,alt,key)=>aliases.has(key)?"!["+alt+"]("+aliases.get(key)+")":all);
    const options=optionLines(v.optionsJson).map(fix);
    let stem=fix([v.sharedStemText,v.stemText].filter(Boolean).join("\n"));
    const embedded=imageRefs([stem,...options].join("\n"));
    for(const id of check.images)if(!embedded.includes(id)){
      const image="![]("+id+")";
      const placed=stem.replace(/\[(?:IMAGE|原图|SEE_IMAGE)\]/i,image);
      stem=placed===stem?[stem,image].filter(Boolean).join("\n"):placed;
    }
    const labels=checked.versionMap.get(questionId+":"+versionId)?.question.annotations??[];
    const difficulty=[...new Set(labels.filter(a=>a.dimension==="difficulty"&&!a.targetPart&&
      (!a.questionVersionId||a.questionVersionId===versionId)).map(a=>a.tag+(a.source==="ai"?"（AI 建议）":"")))].join("、");
    sources[versionId]={version:v.versionNumber,difficulty:difficulty||undefined,locations:question.appearances.map(a=>a.material.title+" · "+a.questionNo),
      stem,options,answer:fix(v.answerText??""),analysis:fix(v.analysisText??""),images:check.images,answerImages:check.answerImages};
    return {questionId,versionId,versionHash:digest(v),position:index+1,sourceRefsJson:JSON.stringify(question.appearances)};
  });
  const issues:DraftIssue[]=[];
  const seen=new Set<string>();
  const hardHeader=unsafeStudentText([body.title,body.instructions].join("\n"))||imageRefs(body.title+body.instructions).length;
  for(const i of body.items){
    const warnings=new Set<string>(),blockers=new Set<string>();
    const candidate=i.candidateRef?candidateSources.get(i.candidateRef):undefined;
    if(i.kind==="candidate"&&!candidate)problem("请从常驻试题篮选取候选");
    if(candidate){
      if(i.webRef||i.kind==="bank"||i.kind==="original")problem("候选不能冒充已收录题或原创题");
      if(i.kind==="candidate"&&i.sources.length)problem("多题合并请标记为改编");
      if(i.kind==="candidate"){
        const s=candidate.source;
        const fixed=s.images.length&&!imageRefs([s.stem,...s.options].join("\n")).length?{stem:s.images.map(k=>"![]("+k+")").join("\n"),options:[],answer:s.answer,analysis:s.analysis}:s;
        if(digest(fieldText(i))!==digest(fieldText({...i,...fixed})))i.kind="adapted";
      }
      warnings.add(candidate.warning);
      if(candidate.required&&!imageRefs([i.stem,...i.options].join("\n")).length&&
        (i.kind==="candidate"||i.stem===candidate.source.stem))blockers.add("请核对并补齐来源题图");
      if(body.selection.materialIds?.length&&!body.selection.materialIds.includes(candidate.target.materialId))blockers.add("不在限定的原卷范围内");
    }
    if(i.kind==="original" ? i.sources.length!==0 : !i.sources.length&&!candidate)problem("原创题不挂原题。摘问、改编和原题请保留来源及版本");
    if(i.kind==="excerpt"&&(i.sources.some(s=>!s.part)||candidate&&!i.candidatePart))problem("摘问请标明来自原题的哪一问");
    if(i.kind==="bank"){
      if(i.sources.length!==1||i.sources[0].part)problem("原题只指向一个完整版本，拆问请用摘问");
      const v=sources[i.sources[0].versionId];
      const original={...i,stem:v.stem,options:v.options,answer:v.answer,analysis:v.analysis};
      if(!i.stem&&!i.options.length&&!i.answer&&!i.analysis)Object.assign(i,original);
      else if(digest(fieldText(i))!==digest(fieldText(original)))i.kind="adapted";
    }
    const prompt=[i.section,i.title,i.stem,...i.options].join("\n");
    const promptIds=imageRefs(prompt),solutionIds=imageRefs([i.answer,i.analysis,i.note,i.topNote].join("\n"));
    const attached=itemRefs(i).flatMap(s=>sources[s.versionId].images);
    const solutions=itemRefs(i).flatMap(s=>sources[s.versionId].answerImages);
    if(i.webRef)warnings.add("请核对网页公式和题图");
    if(prompt.includes("[缺图]"))blockers.add("题图缺失，请补图或改写");
    if(hardHeader||unsafeStudentText(prompt))blockers.add("题面、标题或说明疑含答案或私人批注");
    if(!i.stem.trim())blockers.add("缺少题干");
    if(/\[(?:FORMULA|UNRECOVERABLE_FORMULA)\]/i.test(prompt))blockers.add("题面公式尚未恢复");
    if(!promptIds.length&&missingFigure.test(prompt))blockers.add("题面提到图片，请补图或改写");
    if(promptIds.some(id=>!attached.includes(id))||solutionIds.some(id=>![...attached,...solutions].includes(id)))
      blockers.add("配图未对应本题来源，或把解析图放进了学生题面");
    if(!i.answer.trim())warnings.add("答案待补");
    if(!i.points)warnings.add("本题未计分");
    if(i.partPoints.length && i.partPoints.reduce((s,p)=>s+p,0)!==i.points)blockers.add("小问分值合计与本题分值不符");
    const key=normal(i.stem+i.options.join("|"));
    if(key&&seen.has(key))warnings.add("本卷还有相同题面");
    seen.add(key);
    const old=previous?.items.find(v=>v.itemId===i.itemId);
    if(old&&old.stem!==i.stem&&old.answer===i.answer)warnings.add("题干有改动，核对答案");
    for(const s of i.sources){
      const check=checks.get(s.versionId)!;
      for(const c of check.blockers) {
        if(factLabels.includes(c))blockers.add("与指定选题范围或排除条件冲突");
        else if(i.kind==="bank"||promptIds.some(id=>check.images.includes(id)))blockers.add("原题图文需要修复，请检查来源");
        else warnings.add("已改写，核对缺失的原题图文是否仍然必需");
      }
      if(check.warnings.some(w=>w.includes("prerequisite")))warnings.add("先备待核");
      if(check.warnings.includes("unverified_critical_diagram")&&promptIds.length)warnings.add("核对入选配图");
      if(check.warnings.includes("missing_answer_image")&&i.kind==="bank")warnings.add("核对答案图");
      if(check.warnings.includes("selected_tag_unverified"))warnings.add("选定标签待核");
    }
    if(!candidate&&!i.sources.length&&body.selection.materialIds?.length)blockers.add("原创题不在限定的原卷范围内");
    if(!i.sources.length&&body.selection.excludedKnowledgeTags.length)warnings.add("核对原创题的禁选范围");
    if(!issues.length)for(const message of report.blockers)blockers.add(message);
    issues.push({itemId:i.itemId,blockers:[...blockers],warnings:[...warnings]});
  }
  const previousDigest=web.length?digest([report.contentDigest,web.map(r=>sources[r.id]),webHashes]):report.contentDigest;
  const sourceDigest=candidateSources.size?digest([previousDigest,...candidateSources.keys()]):previousDigest;
  return {body,issues,rows,sources,sourceDigest};
}
