import {apiFailureCode,apiFailureMessage,type ApiFailurePayload} from "./feedback-plan-view";

type Download =
  | {action:"export";mode:"complete"|"approved_only";allowRepeat:boolean;itemIds?:string[]}
  | {action:"export_wecom_drafts"};

// Local export only. Neither branch transmits a message or marks one sent.
export async function downloadFeedbackExport(planId:string,request:Download,onRepeat?:()=>void) {
  const response=await fetch(`/api/report/feedback-plans/${encodeURIComponent(planId)}`,{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request),
  });
  const wecom=request.action==="export_wecom_drafts";
  if(!response.ok){
    const payload=await response.json().catch(()=>null) as ApiFailurePayload|null;
    if(apiFailureCode(payload)==="repeat_export")onRepeat?.();
    throw new Error(apiFailureMessage(payload,wecom?"企微草稿包导出失败":"反馈计划导出失败"));
  }
  const blob=await response.blob();
  const type=wecom?"application/json":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if(!blob.type.includes(type)||blob.size<(wecom?128:512))throw new Error(wecom?"请检查企微草稿包格式":"请检查下载的 Excel 文件格式");
  const anchor=document.createElement("a");
  anchor.href=URL.createObjectURL(blob);
  anchor.download=wecom?`wecom-drafts_${planId}.json`:`feedback-plan_${planId}.xlsx`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(()=>URL.revokeObjectURL(anchor.href),60_000);
}
