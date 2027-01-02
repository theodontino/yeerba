import {requestJson} from "@/lib/api-client";
import type {FeedbackTaskClassDraft} from "./feedback-task-state";
import type {FeedbackGroupIntakeUploadResponse,FeedbackIntakeRunClient} from "./feedback-task-types";
import type {feedbackGroupIntakeScope} from "./feedback-task-scope";

type Group = ReturnType<typeof feedbackGroupIntakeScope>;
type Single = Pick<FeedbackTaskClassDraft,"sessionCode"|"runId">;

function groupBody(groupLessonId:string,scope:Group){
  return {groupLessonId,sessionCodes:scope.sessionCodes,...(Object.keys(scope.runIds).length?{runIds:scope.runIds}:{})};
}
function singleBody({sessionCode,runId}:Single){
  return {sessionCode,...(runId?{runId}:{})};
}
function scan<T>(kind:"group-scan"|"scan",scope:object,existing:boolean) {
  return requestJson<T>("/api/feedback/intake/"+kind,{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({...scope,...(existing?{useExistingFacts:true}:{})}),
  });
}
export function scanGroup(groupLessonId:string,scope:Group,existing:boolean){
  return scan<FeedbackGroupIntakeUploadResponse>("group-scan",groupBody(groupLessonId,scope),existing);
}
export function scanSingle(entry:Single,existing:boolean){
  return scan<{run:FeedbackIntakeRunClient}>("scan",singleBody(entry),existing);
}

async function upload<T>(kind:"group-upload"|"upload",files:File[],scope:object) {
  const body=new FormData();
  body.set("displayNames",JSON.stringify(files.map(file=>file.webkitRelativePath||file.name)));
  for(const file of files)body.append("files",file);
  for(const [key,value] of Object.entries(scope))body.set(key,typeof value==="string"?value:JSON.stringify(value));
  const response=await fetch("/api/feedback/intake/"+kind,{method:"POST",body});
  const result=await response.json().catch(()=>null) as T&{error?:string}|null;
  if(!response.ok || !result)throw new Error(result?.error||"导入材料失败");
  return result;
}
export async function uploadGroup(files:File[],groupLessonId:string,scope:Group){
  const data=await upload<FeedbackGroupIntakeUploadResponse>("group-upload",files,groupBody(groupLessonId,scope));
  if(!data.runs||!data.classes)throw new Error("导入共同课材料失败");
  return data;
}
export async function uploadSingle(files:File[],entry:Single){
  const data=await upload<{run:FeedbackIntakeRunClient}>("upload",files,singleBody(entry));
  if(!data.run)throw new Error("导入材料失败");
  return data;
}
