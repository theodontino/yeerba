"use client";

import {useEffect,useState} from "react";
import {requestJson} from "@/lib/api-client";
import {Button,StatusBanner} from "@/components/ui";

const path="/api/settings/llm/fallback";
export function useBuiltinFallback(){
  const [enabled,set]=useState(false);
  useEffect(()=>{
    let cancelled=false;
    function load(){
      void requestJson<{enabled:boolean}>(path,{cache:"no-store"}).then(data=>{
        if(!cancelled)set(data.enabled)
      }).catch(()=>{if(!cancelled)set(false)});
    }
    load();
    window.addEventListener("focus",load);
    window.addEventListener("yeerba-mode",load);
    return ()=>{cancelled=true;window.removeEventListener("focus",load);window.removeEventListener("yeerba-mode",load)};
  },[]);
  return enabled;
}

export function FallbackControl(){
  const enabled=useBuiltinFallback();
  const [error,report]=useState("");
  async function change(){
    if(!enabled&&!window.confirm("临时启用旧版模型调用？之后手动使用旧入口时，课堂资料可能发送给下方配置的模型。服务重启后恢复助教模式。"))return;
    try{
      await requestJson(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled:!enabled,acknowledged:true})});
      report("");window.dispatchEvent(new Event("yeerba-mode"));
    }catch(e){report(e instanceof Error?e.message:"切换失败")}
  }
  return <StatusBanner tone={enabled?"warning":"info"}>
    <strong>{enabled?"已临时启用备用模型":"默认交给外部助教"}</strong>
    <p>课堂、反馈和教学分析由助教处理。下方连接仅保留用于兼容旧流程，服务重启后恢复默认。本机 Qwen 录卷、OCR 与语音转写独立运行。</p>
    <Button variant="secondary" onClick={()=>void change()}>{enabled?"停用备用模型":"临时启用备用模型"}</Button>
    {error&&<span role="alert">{error}</span>}
  </StatusBanner>;
}

export function AgentHandoff({task,label="复制助教任务"}:{task:string;label?:string}){
  const [state,set]=useState<"idle"|"copy"|"manual">("idle");
  return <span><Button variant="secondary" uiSize="sm" onClick={async()=>{
    try{await navigator.clipboard.writeText(task);set("copy")}catch{set("manual")}
  }}>{label}</Button> {state==="copy"&&<small role="status">已复制，请交给已连接的助教。</small>}
  {state==="manual"&&<textarea readOnly value={task} onFocus={e=>e.target.select()}/>}</span>
}
