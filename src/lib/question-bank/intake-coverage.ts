import type {IntakeCoverage} from "../contracts/question-intake";
import type {StoredMaterialPagesMeta} from "@/services/material-meta";
import {namedAsks} from "./prompt-outline";
import { promptConcerns } from "./prompt-safety";
import {intakeContentIssue} from "./intake-analysis";
// A structural screen only. Matching counters do not establish faithful transcription.
export function intakeCoverage(m:StoredMaterialPagesMeta):IntakeCoverage{
 const a=m.intake?.agentPaper;
 const unread=m.pages.flatMap((_,j)=>a&&(!a.read.includes(j+1)||a.catalog&&!a.catalog["p"+(j+1)])?[j+1]:[]);
 const found=new Set(m.questions.map(q=>q.questionNo));
 const missing=(a?.expected??[]).filter(n=>!found.has(n));
 const warnings=new Map<string,Set<string>>();
 const warn=(n:string,reason:string)=>{
   const notes=warnings.get(n)??new Set<string>();notes.add(reason);warnings.set(n,notes);
 };
 const seen=new Map<string,string>();
 let described=0;
 for(const q of m.questions){
   const no=q.questionNo;
   const key=[q.sharedStemText,q.stemText,...q.options].join("").normalize("NFKC").replace(/\s/g,"").replace(/△/g,"Δ").replace(/[。，,]/g,"");
   if([q.sharedStemText,q.stemText,...q.options].some(t=>t?.includes("\ufffd")))warn(no,"原文有未识别字符，核对原件");
   if(q.sharedStemText?.includes("[待补前问 "))warn(no,"依赖的前问还没交回");
   if(!q.stemText.trim())warn(no,"缺题干");
   if(q.wordLines && /\[(?:FORMULA|缺图)\]/.test([q.sharedStemText,q.stemText,...q.options].join("")))warn(no,"原文公式或嵌图待核");
   if(q.hasLeakMarkers)warn(no,"题面混入批注或答案");
   if(q.requiresManualCrop)warn(no,"裁图待复核");
   if(q.visualCount&&!q.diagramRefs.length)warn(no,"原卷第 "+q.pageStart+" 页有图示，尚未绑定局部图");
   if(namedAsks(q).some(t=>t.incomplete))warn(no,"小问材料依赖待核，保留整题");
   if(/\[(?:缺图|题干待核)\]/.test(key))warn(no,"题面有待补内容，请对照原件");
   const concerns=promptConcerns([q.sharedStemText,q.stemText].join("\n"),q.options);
   if(concerns.warnings.includes("check_notation"))warn(no,"原文有截断或未识别的记号，请对照原件");
   if(concerns.warnings.includes("option_layout"))warn(no,"选项标号可能并排或重复，请核对排版");
   if(concerns.warnings.includes("check_question_boundaries"))warn(no,"多处题号或说明，核对题目起止");
   if(concerns.warnings.includes("repeated_text"))warn(no,"原文存在多次连续重复，请核对原页");
   const brief=m.intake?.briefs?.[no];if(brief?.text)described++;
   if(brief?.issue)warn(no,brief.issue);
   const issue=intakeContentIssue(q);if(issue)warn(no,issue);
   if(key.length>=20){
     const old=seen.get(key);
     if(old){warn(no,"与第 "+old+" 题同文，核查漏题");warn(old,"与第 "+no+" 题同文，核查边界")}
     else seen.set(key,no);
   }
   const pages=new Set(q.regions.map(r=>r.page??q.pageStart));
   if(a&&!pages.size&&!q.wordLines)warn(no,"无原题定位");
   if(a?.catalog)for(const [p,v] of Object.entries(a.catalog)){
    if(p.startsWith("p")&&v.questions.includes(no)&&!v.answers.includes(no)&&!pages.has(Number(p.slice(1))))
      warn(no,"目录关联第 "+p.slice(1)+" 页，裁图未覆盖");
   }
 }
 return {...(a?.unlisted?.length?{unlisted:a.unlisted}:{}),expected:a?.expected.length??found.size,captured:m.questions.length,unread,missing,described,
   repairs:[...warnings].map(([no,reasons])=>({no,reason:[...reasons].join("；")})),
   ready:[...found].filter(no=>!warnings.has(no)&&!!m.intake?.briefs?.[no]?.text).length};
}
