import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { isBmpMimeType } from "@/lib/question-bank/image-mime";
import type { PaperReview, PaperSelection } from "@/lib/contracts/paper-catalog";
import { appearanceImages, imageRoles, optionLines } from "@/lib/question-bank/paper-images";
import { exposedSolution, promptConcerns } from "@/lib/question-bank/prompt-safety";
import { canonicalSha256 } from "./evaluation/canonical-hash";
import { resolveSafeAssetPath } from "./question-asset-storage";
import { hasExcludedTag, verifyPinnedLessonActivities } from "./pinned-questions";

type DB = PrismaClient | Prisma.TransactionClient;
type Checked = Awaited<ReturnType<typeof verifyPinnedLessonActivities>>;
type Pin = {questionId:string;versionId:string};
export const isSubject=(subject:string,scope:string)=>subject===scope||
  (subject==="化学" && scope==="chemistry")||(subject==="chemistry" && scope==="化学");
const norm = (s:string)=>s.trim().normalize("NFKC").toLowerCase();
// A locator is not a bound figure. Read just the author-declared visual flags
// for the requested source versions, without loading full OCR pages per question.
export async function visualVersions(db: DB, materialIds: string[]) {
  if (!materialIds.length) return new Set<string>();
  const rows = await db.$queryRaw<Array<{ versionId: string }>>`
    SELECT json_extract(q.value,'$.versionRef') AS versionId
    FROM SourceMaterial m, json_each(CASE WHEN json_valid(m.pagesJson) THEN m.pagesJson ELSE '{}' END, '$.questions') q
    WHERE m.id IN (SELECT value FROM json_each(${JSON.stringify([...new Set(materialIds)])}))
      AND q.type='object' AND json_extract(q.value,'$.visualCount') > 0
      AND json_type(q.value,'$.versionRef')='text'`;
  return new Set(rows.map(r => r.versionId));
}

// Assess just the selected versions. The lesson-plan verifier remains strict.
// The catalog uses the same policy, but does not open every image on disk.
export async function assessPaper(
  db:DB, pins:Pin[], scope:PaperSelection, checked?:Checked, inspectFiles=false, visual?:ReadonlySet<string>,
):Promise<PaperReview>{
  const selection=checked??await verifyPinnedLessonActivities(pins,{verificationMode:"teacher_only",excludedKnowledgeTags:[]},db);
  const versions=selection.versionMap;
  const imports=await db.questionSourceAppearance.findMany({orderBy:[{createdAt:"asc"},{id:"asc"}],where:{questionId:{in:pins.map(p=>p.questionId)}},
    select:{questionId:true,imagesJson:true,originalJson:inspectFiles,materialId:true,origin:true,material:{select:{title:true}}}});
  const signalled = visual ?? await visualVersions(db, imports.filter(i=>i.origin==="sheet").map(i=>i.materialId));
  const mappings = Map.groupBy(imports, i => i.questionId);
  const ids=[...new Set([...versions.values()].flatMap(v=>[...(v.originalImageAssetId?[v.originalImageAssetId]:[]),...JSON.parse(v.diagramAssetIdsJson) as string[]]))];
  const assets=new Map((ids.length?await db.questionAsset.findMany({where:{id:{in:ids}},select:{
    id:true,assetKind:true,mimeType:true,sha256:true,relativeLocator:true,
  }}):[]).map(a=>[a.id,a]));
  const broken=new Set<string>();
  if(inspectFiles) for(const a of assets.values()){
    try{
      const buf=await readFile(resolveSafeAssetPath(a.relativeLocator));
      if(!buf.length||createHash("sha256").update(buf).digest("hex")!==a.sha256)broken.add(a.id);
      else if(a.mimeType.startsWith("image/")&&!isBmpMimeType(a.mimeType))await sharp(buf).metadata();
    }catch{broken.add(a.id);}
  }
  const blockers:string[]=[];
  const basis:unknown[]=[];
  const coverage=new Set<string>();
  const items=pins.map(({questionId,versionId},i)=>{
    const key=questionId+":"+versionId;
    const v=versions.get(key);
    const row={position:i+1,questionId,versionId,blockers:[] as string[],warnings:[] as string[],images:[] as string[],answerImages:[] as string[]};
    if(!v){row.blockers.push("version_missing");return row;}
    const anns=v.question.annotations.filter(a=>a.isActive&&(!a.questionVersionId||a.questionVersionId===versionId));
    const sources=mappings.get(questionId)??[];
    const entry=sources.find(s=>s.origin==="import") ?? sources[0];
    const source={title:entry?.material.title, type:JSON.parse(entry?.originalJson || "{}").q_type || "练习"};
    const role=imageRoles(v,appearanceImages(sources));
    const hard=new Set<string>(), soft=new Set<string>();
    row.images=role.student;
    row.answerImages=role.teacher.filter(id=>{
      const a=assets.get(id);
      return a && !broken.has(id) && a.mimeType.startsWith("image/") && a.assetKind!=="response_crop";
    });
    if(v.sharedStemText?.includes("[待补前问 "))hard.add("missing_prompt");
    if(!isSubject(v.question.subject,scope.subject)||scope.level&&v.question.level!==scope.level) hard.add("subject_or_level");
    if(scope.materialIds?.length&&!v.question.appearances.some(a=>scope.materialIds!.includes(a.materialId))) hard.add("outside_material_scope");
    if(hasExcludedTag(anns,versionId,scope.excludedKnowledgeTags)) hard.add("excluded_knowledge_tag");
    const prereqs=anns.filter(a=>a.dimension==="prerequisite_knowledge").map(a=>a.tag);
    if(scope.coveredPrerequisites!==undefined && prereqs.some(t=>!scope.coveredPrerequisites!.map(norm).includes(norm(t))))hard.add("beyond_covered_prerequisites");
    if(scope.lessonMode==="sync"&&scope.coveredPrerequisites===undefined&&prereqs.length)soft.add("prerequisite_scope_unconfirmed");
    if(!anns.some(a=>a.dimension==="prerequisite_check"&&a.questionVersionId===versionId&&a.source==="teacher"&&["checked_none","checked_with_prerequisites"].includes(a.tag)))soft.add("missing_prerequisite_check");
    const issue=selection.slotConflicts.find(c=>c.questionId===questionId&&c.versionId===versionId)?.reason;
    if(issue&&["missing_prerequisite_knowledge","stale_version_check","prerequisite_check_conflict","missing_teacher_verification"].includes(issue))soft.add(issue);
    for(const [dimension,tags] of [["knowledge_point",scope.focusTags],["capability",scope.capabilityTags]] as const) {
      for(const tag of tags){
        const matches=anns.filter(a=>a.dimension===dimension&&norm(a.tag)===norm(tag));
        if(matches.length)coverage.add(dimension+":"+norm(tag));
        if(matches.length&&!matches.some(a=>a.source==="teacher"))soft.add("selected_tag_unverified");
      }
    }
    if(!v.answerText?.trim())soft.add("missing_answer");
    if(signalled.has(versionId)&&!role.student.length)soft.add("source_visual");
    if(/(?:参考答案|评分细则|评分标准)(?:终稿|定稿|版)?(?:\.\w+)?$/u.test(source?.title??""))
      soft.add("check_answer_source");
    if(!v.stemText.trim()&&!role.student.length)hard.add("empty_stem");
    const concerns=promptConcerns([v.sharedStemText,v.stemText].filter(Boolean).join("\n"),optionLines(v.optionsJson));
    for(const reason of concerns.blockers)hard.add(reason);
    for(const reason of concerns.warnings)soft.add(reason);
    if(exposedSolution(String(source?.type??"")))hard.add("unsafe_student_text");
    if(/\[(?:FORMULA|UNRECOVERABLE_FORMULA)\]/i.test(role.text))hard.add("unresolved_formula");
    if(role.conflict||role.unmatched.size||/\[(?:OCR待补|待识别)\]/.test(role.text)||
      (!role.student.length&&(role.originalRequired||/缺失图|图[片示]?缺失|缺少配图|如(?:下)?图所示|见下图/.test(role.text))))hard.add("missing_diagram_asset");
    for(const id of role.student){
      const asset=assets.get(id);
      if(!asset||broken.has(id)||!asset.mimeType.startsWith("image/"))hard.add("missing_diagram_asset");
      else if(!["diagram_crop","question_crop","display_derivative"].includes(asset.assetKind))hard.add("unsafe_asset");
      const notes=anns.filter(a=>a.questionVersionId===versionId&&a.dimension==="image_semantics"&&(
        a.targetPart===id||a.targetPart==="original_image"&&id===v.originalImageAssetId||
        (!a.targetPart&&idsOfVersion(v).length===1)));
      if(notes.some(a=>a.tag==="unreadable_diagram"))hard.add("unreadable_diagram");
      if(!notes.some(a=>a.source==="teacher"&&(a.tag==="decorative_diagram"||a.tag==="verified_diagram"&&a.description?.trim())))soft.add("unverified_critical_diagram");
    }
    if(role.missingAnswerRefs.length||row.answerImages.length!==role.teacher.length)soft.add("missing_answer_image");
    row.blockers=[...hard].sort();row.warnings=[...soft].sort();
    basis.push([versionId,source?.type??"练习",v.stemText,v.sharedStemText,v.optionsJson,v.answerText,v.analysisText,
      [...role.student,...row.answerImages].map(id=>[id,assets.get(id)?.sha256??null,role.refsById.get(id)])]);
    return row;
  });
  for(const [dimension,tags] of [["knowledge_point",scope.focusTags],["capability",scope.capabilityTags]] as const)
    for(const tag of tags)if(!coverage.has(dimension+":"+norm(tag)))blockers.push("未覆盖选定条件「"+tag+"」");
  const contentDigest=canonicalSha256(basis);
  return {items,blockers,contentDigest,digest:canonicalSha256({scope,items,blockers,contentDigest})};
}

function idsOfVersion(v:{originalImageAssetId:string|null;diagramAssetIdsJson:string}){
  return [...new Set([v.originalImageAssetId,...JSON.parse(v.diagramAssetIdsJson)].filter(Boolean))];
}
