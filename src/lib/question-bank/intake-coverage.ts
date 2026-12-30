import type {StoredMaterialPagesMeta} from "@/services/question-capture-service";
import {intakeContentIssue} from "./intake-analysis";
export type Coverage={expected:number;captured:number;unread:number[];missing:string[];repairs:{no:string;reason:string}[];described:number;ready:number};
// A structural screen only. Matching counters do not establish faithful transcription.
export function intakeCoverage(m:StoredMaterialPagesMeta):Coverage{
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
 return {expected:a?.expected.length??found.size,captured:m.questions.length,unread,missing,described,
   repairs:[...warnings].map(([no,reasons])=>({no,reason:[...reasons].join("；")})),
   ready:[...found].filter(no=>!warnings.has(no)&&!!m.intake?.briefs?.[no]?.text).length};
}
