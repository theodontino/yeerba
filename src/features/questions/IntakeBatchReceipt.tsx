"use client";
import {useEffect,useState} from "react";
import {requestJson} from "@/lib/api-client";
import styles from "./QuestionArea.module.css";

type Item={id:string;number:number;title:string;files:number;total:number;held:number;partial:number;done:number;labels:number;finished:boolean;kind?:string;answers?:number;reading?:boolean;pagesRead?:number;notice?:string};
type Receipt={finished:boolean;errors:number;items:Item[]};

export function IntakeBatchReceipt({open}:{open:(id:string)=>void}){
  const [data,set]=useState<Receipt|null>(null);
  const [failed,fail]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function refresh(){
      try{
        const batch=await requestJson<Receipt|null>("/api/questions/materials?batch=active",{signal:controller.signal});
        if(controller.signal.aborted)return;
        set(batch);fail(false);
        if(!batch||batch.finished)return;
      }catch{
        if(controller.signal.aborted)return;
        fail(true);
      }
      timer=setTimeout(refresh,12000);
    }
    void refresh();
    return ()=>{controller.abort();clearTimeout(timer)};
  },[]);
  if(!data?.items.length)return null;
  const sum=(k:"total"|"files"|"held"|"done"|"partial"|"labels")=>data.items.reduce((n,r)=>n+r[k],0);
  const total=sum("total"), count=total-sum("held");
  return <section className={styles.intakeWork} aria-label="本机批次">
    <div className={styles.materialLine}>
      <strong>本机批次 · {sum("files")} 份材料</strong>
      <progress value={sum("done")} max={Math.max(count,1)} aria-label="批次预标注进度" />
      <span>已预标注 {sum("done")} / {count} 题 · {sum("labels")} 条待审建议</span>
      <span>{failed?"进度更新中断":data.finished?"本轮结束":"自动更新中"}</span>
    </div>
    <p>拆出 {total} 个候选 · 跳过 {sum("held")} 个 · 仍有疑问 {sum("partial")} 个 · 需定位 {data.items.filter(x=>!x.reading&&!x.total&&x.kind!=="reference").length} 份{data.errors?" · 异常 "+data.errors+" 份":""}</p>
    <details open><summary>查看原卷和建议</summary><div className={styles.receiptRows}>
      {data.items.map(r=><button type="button" key={r.id} onClick={()=>open(r.id)}>
        <span>{r.number}. {r.title}</span>
        <span>{r.files>1?"含配套卷 · ":""}{r.notice || (r.reading&&!r.total ? "千问读卷 · 已读 "+r.pagesRead+" 页" : r.kind==="reference"&&!r.total?"参考资料 · 查看原件":r.total?
          (r.kind?"按原页整理 · 已定位答案 "+r.answers+" / "+r.total+" · ":"")+r.done+" / "+(r.total-r.held)+" 题已标注":"待核原页")}</span>
      </button>)}
    </div></details>
  </section>;
}
