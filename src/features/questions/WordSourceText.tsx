"use client";

import {useEffect, useRef, useState} from "react";
import {requestJson} from "@/lib/api-client";
import {TextBlock} from "./QuestionContent";
import styles from "./QuestionArea.module.css";

import {copyWordLines, type WordSource as WordText} from "@/lib/question-bank/word-source";

export function WordSourceText({url, revision, line}: {url:string; revision:string; line?:number}) {
  const [source,show]=useState<WordText>();
  const [error,report]=useState("");
  const first=useRef<HTMLElement>(null);
  const [start,from]=useState(line ?? 1);
  const [end,to]=useState(line ?? 1);
  useEffect(()=>{
    const controller=new AbortController();
    requestJson<WordText>(url+"?view=word&revision="+encodeURIComponent(revision),{signal:controller.signal})
      .then(data=>{if (!controller.signal.aborted)show(data)})
      .catch(reason=>{
        if (!controller.signal.aborted) report(reason instanceof Error?reason.message:"读取原段落失败");
      });
    return ()=>controller.abort();
  },[url,revision]);
  useEffect(()=>{
    if(source) first.current?.scrollIntoView({block:"nearest"});
  },[source,line]);
  if(error)return <p role="alert">{error}</p>;
  if(!source)return <p role="status">正在重新读取 Word 原件…</p>;
  const refs=source.images.map(i=>i.ref), allowed=source.images.map(i=>i.id);
  const valid=Number.isInteger(start)&&Number.isInteger(end)&&start>=1&&end>=start&&end<=source.lines.length;
  const raw=valid ? copyWordLines(source,start,end).join("\n") : "";
  return <div className={styles.intakeWordText}>
    <p>原件共 {source.lines.length} 段。段号与 PDF 页码分开。公式、表格与悬浮图请对照原件，已保存的题面保持原样。</p>
    {source.unsupported>0 && <p className={styles.gold}>有 {source.unsupported} 处嵌入对象需要打开原件核对。</p>}
    <details className={styles.wordExtract}>
      <summary>提取可复制的原文和图号</summary>
      <label>从第 <input type="number" min="1" max={source.lines.length} value={start||""}
        onChange={e=>from(Number(e.target.value))}/> 段</label>
      <label>到第 <input type="number" min="1" max={source.lines.length} value={end||""}
        onChange={e=>to(Number(e.target.value))}/> 段</label>
      {valid ? <>
        <textarea aria-label="选中段落的原文" readOnly rows={5} value={raw} onFocus={e=>e.target.select()}/>
        <small>点入后复制，按需要分别放回题干、选项或解析。只保留与此原件匹配的图号。</small>
      </> : <p role="status">请按先后顺序填写原文段号。</p>}
    </details>
    {source.lines.map((text,i)=>text.trim() ? <section key={i} ref={i+1===line?first:undefined} className={styles.wordLine}>
      <small>第 {i+1} 段</small>
      <TextBlock text={text} refs={refs} allowed={allowed}/>
    </section>:null)}
  </div>;
}
