"use client";

import {useEffect,useState} from "react";
import {requestJson} from "@/lib/api-client";
import styles from "./QuestionArea.module.css";

type Props = {
  url:string; materialId:string; revision:string; companion?:string;
  canDelegate:boolean; active:boolean; locked:boolean; refresh:()=>void;
};

export function IntakeHandoff({url,materialId,revision,companion,canDelegate,active,locked,refresh}:Props) {
  const [link,setLink]=useState<{revision:string;task:string;until:number}>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  useEffect(()=>{
    if(!link)return;
    const clear=setTimeout(()=>setLink(undefined),link.revision===revision?Math.max(0,link.until-Date.now()):0);
    return ()=>clearTimeout(clear);
  },[link,revision]);
  async function change(action:"offer"|"pauseWork",secret?:string){
    setBusy(true);setMessage("");
    try{
      const result=await requestJson<{ticket:string;until:number}>(url,{
        method:"POST",headers:{"Content-Type":"application/json","x-st-material-source":"local",
          ...(secret?{"x-st-teacher-confirmation":secret}:{})},body:JSON.stringify({action,revision})});
      if(action==="offer"){
        const args={action:"desk",materialId,ticket:result.ticket,tool:"help"};
        setLink({revision,until:result.until,task:"请用 student_track_intake 接手这一份原卷。首次调用使用 "+JSON.stringify(args)+
          "。先看原页和已有进度，自主整理；保留原题和图，核对学生题面，把待补位置留在题旁。后续调用不再带 ticket。"});
      }else{
        setLink(undefined);setMessage("本次交接已收回，保留原件与已交成果。");
      }
      refresh();
    }catch(e){setMessage(e instanceof Error?e.message:"未完成交接");}
    finally{setBusy(false);}
  }
  if(!canDelegate&&!active&&!message)return null;
  return <div>
    {active&&<div className={styles.materialLine}><span>本卷已有录入委托</span>
      <button type="button" className={styles.button} disabled={busy} onClick={()=>void change("pauseWork")}>收回任务</button>
    </div>}
    {canDelegate&&!active&&(!link||link.revision!==revision)&&<details>
      <summary>委托外部助教录卷</summary>
      <p>仅交出本卷原页{companion?"及解析卷《"+companion+"》":""}，允许读取和整理本卷候选。请确认原件不含学生信息。委托只供一个助教连接领取，最长 12 小时，随时可收回。</p>
      <form className={styles.materialLine} onSubmit={e=>{
        e.preventDefault();
        const secret=String(new FormData(e.currentTarget).get("confirmation")??"");
        e.currentTarget.reset();void change("offer",secret);
      }}>
        <input name="confirmation" type="password" autoComplete="off" required aria-label="录卷教师口令" placeholder="教师口令"/>
        <button className={styles.button} disabled={busy||locked}>生成单卷委托</button>
      </form>
    </details>}
    {link&&link.revision===revision&&link.until>Date.now()&&<div>
      <p>请在 15 分钟内交给指定助教，限领一次。请勿公开这段文字。</p>
      <textarea readOnly aria-label="本卷委托内容" value={link.task} rows={3} onFocus={e=>e.currentTarget.select()}/>
      <button type="button" className={styles.button} onClick={()=>void navigator.clipboard.writeText(link.task)
        .then(()=>setMessage("已复制，粘贴到指定助教对话即可。")).catch(()=>setMessage("请选中委托内容复制。"))}>复制录卷委托</button>
    </div>}
    {message&&<p role="status">{message}</p>}
  </div>;
}
