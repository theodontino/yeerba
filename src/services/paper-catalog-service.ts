import {selectionByQuestion} from "./shared-candidate-search";
import {network} from "./question-network";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { PaperCatalogFilterSchema,type CatalogItemStatus,type PaperCatalogSummary,type TagCount } from "@/lib/contracts/paper-catalog";
import { assessPaper, isSubject, visualVersions } from "./paper-review";
import { verifyPinnedLessonActivities } from "./pinned-questions";
import { libraryList } from "./bank-library";

const norm=(s:string)=>s.normalize("NFKC").trim().toLowerCase();
const byTag=(a:TagCount,b:TagCount)=>a.tag.localeCompare(b.tag,"zh-CN");
const visibleResponses:Prisma.StudentQuestionResponseWhereInput={AND:[
  {OR:[{classId:null},{class:{deletedAt:null,semester:{deletedAt:null}}}]},
  {OR:[{sessionId:null},{session:{semester:{deletedAt:null},OR:[{classId:null},{class:{deletedAt:null}}]}}]},
]};
const liveUsage:Prisma.QuestionUsageRecordWhereInput={OR:[{sessionId:null},{session:{
  semester:{deletedAt:null},OR:[{classId:null},{class:{deletedAt:null}}]}}]};
type A={dimension:string;tag:string;source:string;questionVersionId:string|null};
function accumulate(map:Map<string,TagCount>,annotations:A[],dimension:string){
  const tags=new Map<string,boolean>();
  for(const a of annotations.filter(a=>a.dimension===dimension))
    tags.set(a.tag,(tags.get(a.tag)??false)||a.source==="teacher");
  for(const [tag,teacher] of tags){
    const c=map.get(tag)??{tag,count:0,teacherCount:0};
    c.count++;if(teacher)c.teacherCount++;map.set(tag,c);
  }
  return tags;
}
async function collectPaperCatalog(raw:unknown){
  const scope=PaperCatalogFilterSchema.parse(raw);
  // Rank common results as the Agent does. Keep teacher-only sources and literal lookups accessible.
  const sharedIds=new Set<string>();
  const found=scope.searchText ? await selectionByQuestion(scope.searchText,undefined,sharedIds) : undefined;
  const rank=scope.network?new Map((await network(scope.network,0,0,scope.subject,true)).ids.map((id,i)=>[id,i])):null;
  const now=new Date(),since=new Date(+now-30*86400000);
  const [questions,submittedResponses,actualUsage,pending,paperKeys,paperRevisions,materials]=await Promise.all([
    prisma.question.findMany({where:{reviewState:{not:"withdrawn"}},orderBy:[{updatedAt:"desc"},{id:"asc"}],select:{id:true,subject:true,level:true,currentVersionId:true,createdAt:true,
      appearances:{select:{materialId:true,questionNo:true,sectionTitle:true,material:{select:{title:true,usageScope:true}}}}}}),
    prisma.studentQuestionResponse.count({where:{...visibleResponses,submissionStatus:"submitted"}}),
    prisma.questionUsageRecord.count({where:liveUsage}),
    prisma.question.count({where:{reviewState:"unreviewed"}}),
    prisma.paperSetRevision.groupBy({by:["paperKey"],where:{ownerKey:{in:["local_teacher","local_teacher:editable"]}}}),
    prisma.paperSetRevision.count({where:{ownerKey:{in:["local_teacher","local_teacher:editable"]}}}),
    prisma.sourceMaterial.findMany({select:{id:true,title:true,usageScope:true},orderBy:[{title:"asc"},{id:"asc"}]}),
  ]);
  const summary:PaperCatalogSummary={nominal:questions.length,scopeMatched:0,verified:0,usable:0,reviewable:0,annotated:0,teacherAnnotated:0,pending,
    analysisComplete:0,newLast30Days:questions.filter(q=>q.createdAt>=since).length,papers:paperKeys.length,paperRevisions,
    submittedResponses,actualUsage,asOf:now.toISOString(),knowledge:[],capability:[],coverage:[],materials,levels:[...new Set(questions.map(q=>q.level))].sort()};
  const knowledge=new Map<string,TagCount>(),capability=new Map<string,TagCount>();
  const coverage=new Map<string,PaperCatalogSummary["coverage"][number]>();
  const matching:Array<{id:string;status:CatalogItemStatus}>=[];
  const facets:Record<string,Set<string>>={questionType:new Set(),difficulty:new Set(),schoolYear:new Set(),examKind:new Set(),area:new Set(),curriculum:new Set()};
  // Reuse the same pinned-version gate used to publish a paper. Batch reads
  // rather than per-question DB calls; never load student answer text here.
  // A research drilldown should never materialize version bodies outside the selected IDs.
  const candidates=rank?questions.filter(q=>rank.has(q.id)):questions;
  const visual=await visualVersions(prisma,candidates.flatMap(q=>q.appearances.map(a=>a.materialId)));
  for(let i=0;i<candidates.length;i+=100){
    const batch=candidates.slice(i,i+100);
    const pins=batch.flatMap(q=>q.currentVersionId?[{questionId:q.id,versionId:q.currentVersionId}]:[]);
    const checked=await verifyPinnedLessonActivities(pins,{verificationMode:"teacher_only",excludedKnowledgeTags:[]},prisma);
    const imports=new Map((await prisma.questionSourceAppearance.findMany({where:{origin:{in:["import","sheet"]},questionId:{in:pins.map(p=>p.questionId)}},
      select:{questionId:true,originalJson:true}})).map(r=>[r.questionId,JSON.parse(r.originalJson)]));
    const reviews = new Map((await assessPaper(prisma,pins,scope,checked,false,visual)).items.map(row=>[row.questionId,row]));
    for(const q of batch){
      const key=q.id+":"+q.currentVersionId;
      const v=checked.versionMap.get(key);
      const anns=(v?.question.annotations??[]).filter(a=>!a.questionVersionId||a.questionVersionId===q.currentVersionId);
      const semantic=anns.filter(a=>!["prerequisite_check","image_semantics"].includes(a.dimension));
      if(semantic.length)summary.annotated++;
      if(semantic.some(a=>a.source==="teacher"))summary.teacherAnnotated++;
      if(v?.analysisStatus==="complete"&&v.analysisText?.trim())summary.analysisComplete++;
      const prereqs=checked.verifiedPrerequisitesByKey.get(key)??[];
      const verified=Boolean(v)&&checked.verifiedPrerequisitesByKey.has(key);
      if(verified)summary.verified++;
      const kTags=accumulate(knowledge,anns,"knowledge_point"),cTags=accumulate(capability,anns,"capability");
      for(const [k,kt] of kTags)for(const [c,ct] of cTags){
        const id=JSON.stringify([k,c]);const row=coverage.get(id)??{knowledge:k,capability:c,count:0,teacherCount:0};
        row.count++;if(kt&&ct)row.teacherCount++;coverage.set(id,row);
      }
      const matchesTag=(dimension:string,tags:string[])=>tags.every(tag=>anns.some(a=>a.dimension===dimension&&norm(a.tag)===norm(tag)));
      const raw=imports.get(q.id);
      const from=[...q.appearances.flatMap(a=>[a.material.title,a.sectionTitle]),v?.stemText.slice(0,90),raw?.section_title].filter(Boolean).join(" ");
      const named=(...dims:string[])=>anns.filter(a=>dims.includes(a.dimension)).map(a=>a.tag);
      const values:Record<string,string[]>={
        questionType:[...named("question_type","response_format"),raw?.q_type].filter((s):s is string=>typeof s==="string"&&!!s&&s.length<100),
        difficulty:named("difficulty"),
        schoolYear:from.match(/(?:20)?\d{2}\s*[-—]\s*(?:20)?\d{2}(?!\d)|20\d\d年/g)??[],
        examKind:from.match(/期中|期末|月考|高考|合格性考试|开学考|单元测试|模拟|统考|竞赛|阶段测试/g)??[],
        area:from.match(/江苏|浙江|上海|安徽|广东|北京|山东|苏州|无锡|南京|盐城|徐州|泰州|常州|扬州|南通|镇江|连云港|宿迁|淮安|园区/g)??[],
        curriculum:from.match(/高[一二三][上下]?|初[一二三][上下]?/g)??[],
      };
      for(const [name,tags] of Object.entries(values))for(const t of tags)facets[name].add(t);
      if(Object.entries(values).some(([name,tags])=>{const pick=scope[name as keyof typeof scope];return typeof pick==="string"&&!tags.includes(pick)}))continue;
      if(scope.collectionTag&&!anns.some(a=>a.tag===scope.collectionTag))continue;
      const selectedKnowledge=scope.knowledgeMatch==="any"&&scope.focusTags.length
        ?scope.focusTags.some(t=>matchesTag("knowledge_point",[t])):matchesTag("knowledge_point",scope.focusTags);
      const text=[v?.sharedStemText,v?.stemText,v?.optionsJson,v?.answerText,v?.analysisText,
        ...anns.flatMap(a=>[a.tag,a.description]),...q.appearances.flatMap(a=>[a.material.title,a.questionNo,a.sectionTitle])];
      if(rank&&!rank.has(q.id)||!isSubject(q.subject,scope.subject)||scope.level&&q.level!==scope.level||
        scope.materialIds&&!q.appearances.some(a=>scope.materialIds!.includes(a.materialId))||
        !selectedKnowledge||!matchesTag("capability",scope.capabilityTags)||
        scope.searchText && scope.searchText!==q.id && (sharedIds.has(q.id) ? !found?.has(q.id) : !text.some(t=>t&&norm(t).includes(norm(scope.searchText)))))continue;
      summary.scopeMatched++;
      const review=reviews.get(q.id);
      const reasons=review?[...review.blockers,...review.warnings]:["version_missing"];
      const reviewable=!!review && !review.blockers.length;
      if(reviewable)summary.reviewable=(summary.reviewable??0)+1;
      const usable=reviewable&&reasons.length===0;
      if(usable)summary.usable++;
      if(!scope.usableOnly||usable)matching.push({id:q.id,status:{verified,usable,reviewable,reasons,promptImages:review?.images??[],answerImages:review?.answerImages??[],prerequisites:prereqs,submitted:0,graded:0,
        independentCorrect:0,promptedCorrect:0,actualUsage:0,sourceScopes:[...new Set(q.appearances.map(a=>a.material.usageScope))],level:q.level}});
    }
  }
  summary.facets=Object.fromEntries(Object.entries(facets).map(([name,values])=>[name,[...values].sort((a,b)=>a.localeCompare(b,"zh-CN"))]));
  summary.knowledge=[...knowledge.values()].sort(byTag);
  summary.capability=[...capability.values()].sort(byTag);
  summary.coverage=[...coverage.values()].sort((a,b)=>b.count-a.count||a.knowledge.localeCompare(b.knowledge,"zh-CN")||a.capability.localeCompare(b.capability,"zh-CN"));
  if(rank)matching.sort((a,b)=>rank.get(a.id)!-rank.get(b.id)!);
  if(found && !rank)matching.sort((a,b)=>(found.get(a.id)?.rank??Infinity)-(found.get(b.id)?.rank??Infinity));
  return {summary,scope,matching};
}

// The dashboard needs the same current-version checks without loading a page of question bodies.
export async function readPaperCatalogSummary(){
  return (await collectPaperCatalog({})).summary;
}
export async function readPaperCatalog(raw:unknown,offset:number){
  const {summary,scope,matching}=await collectPaperCatalog(raw);
  const skip=Number.isSafeInteger(offset)&&offset>=0?offset:0;
  const page=matching.slice(skip,skip+30),ids=page.map(x=>x.id);
  const [list,responses,usage]=await Promise.all([
    libraryList("ready","",0,ids),
    prisma.studentQuestionResponse.groupBy({by:["questionId","classification","outcome"],where:{...visibleResponses,
      questionId:{in:ids},submissionStatus:"submitted"},_count:{_all:true}}),
    prisma.questionUsageRecord.groupBy({by:["questionId"],where:{...liveUsage,questionId:{in:ids}},_count:{_all:true}}),
  ]);
  const status=new Map(page.map(p=>[p.id,p.status]));
  for(const r of responses){
    const s=status.get(r.questionId)!;s.submitted+=r._count._all;
    if(r.outcome!=="ungraded"){s.graded+=r._count._all;
      if(r.classification==="independent_correct")s.independentCorrect+=r._count._all;
      if(r.classification==="prompted_correct")s.promptedCorrect+=r._count._all;}
  }
  for(const u of usage)status.get(u.questionId)!.actualUsage=u._count._all;
  return {...list,total:matching.length,summary,scope,items:list.items.sort((a,b)=>ids.indexOf(a.id)-ids.indexOf(b.id)).map(item=>({...item,catalog:status.get(item.id)}))};
}
