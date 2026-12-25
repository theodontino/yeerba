"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, ArrowDown, ArrowUp, ChevronRight, Download, FileCheck2, History, Save, ShoppingBasket, Trash2, X } from "lucide-react";
import { QuestionAssetImage } from "./QuestionContent";
import { catalogReasons, sourceScopeLabel } from "./PaperCatalogControls";
import styles from "./QuestionArea.module.css";
import { requestJson } from "@/lib/api-client";
import type { PaperCatalogFilter,PaperSelection,PaperReview } from "@/lib/contracts/paper-catalog";
export type PickedPaperQuestion={questionId:string;versionId:string;stem:string;versionHash?:string;stale?:boolean;versionNumber?:number;scopeWarnings?:string[]};
type Selection=PaperSelection;
type Basket={review?:PaperReview;id:string;basketKey:string;revision:number;title:string;selection:Selection;contentHash:string;
  items:Array<PickedPaperQuestion&{versionHash:string;position:number;versionNumber:number;
    sourceRefs:Array<{materialId:string;questionNo:string;material:{title:string;usageScope:string}}>} >};
type BasketRow={id:string;basketKey:string;revision:number;title:string;contentHash:string;_count:{items:number}};
type Paper={id:string;paperKey:string;revision:number;title:string;basketRevisionId:string;basketContentHash:string};
type List={baskets:BasketRow[];papers:Paper[]};
type Edition="student"|"teacher";
type ExportChoice={mode:Edition;format:"pdf"|"docx"};
const editions=["student","teacher"] as const;
const editionLabel=(mode:Edition)=>mode==="student"?"学生版":"教师版";
const api="/api/questions/paper-assets";
const split=(v:string)=>[...new Set(v.split(/[,，、\n]/).map(s=>s.trim()).filter(Boolean))].slice(0, 50);
const blank=():Selection=>({searchText:"",subject:"chemistry",focusTags:[],capabilityTags:[],excludedKnowledgeTags:[],lessonMode:"sync"});
const pairs=(items:PickedPaperQuestion[])=>items.map(i=>[i.questionId,i.versionId]);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function currentSelection(s:Selection):Selection {
  return {searchText:s.searchText,subject:s.subject,focusTags:s.focusTags,capabilityTags:s.capabilityTags,
    excludedKnowledgeTags:s.excludedKnowledgeTags,...(s.coveredPrerequisites!==undefined?{coveredPrerequisites:s.coveredPrerequisites}:{}),
    ...(s.materialIds!==undefined?{materialIds:s.materialIds}:{}),...(s.level!==undefined?{level:s.level}:{}),lessonMode:s.lessonMode};
}
function referenceRevision(key: "basketRevisionId" | "paperRevisionId", id: string) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set(key, id);
  else url.searchParams.delete(key);
  if (url.href !== window.location.href) window.history.replaceState(null, "", url);
}

export default function IndependentPaperPanel({ items, setItems, catalogScope, initialBasket, initialPaper, onClose }: {
  items: PickedPaperQuestion[];
  setItems: (items: PickedPaperQuestion[]) => void;
  catalogScope: PaperCatalogFilter;
  initialBasket: string;
  initialPaper: string;
  onClose: () => void;
}) {
  const [section, setSection] = useState<"basket" | "papers">(initialPaper ? "papers" : "basket");
  const [list,setList]=useState<List>({baskets:[],papers:[]});
  const [saved,setSaved]=useState<Basket|null>(null);
  const [draftEpoch,setDraftEpoch]=useState(0);
  const [title,setTitle]=useState("化学专项练习");
  const [selection,setSelection]=useState<Selection>(blank);
  const [selectedBasket,setSelectedBasket]=useState("");
  const [selectedPaper,setSelectedPaper]=useState("");
  const [paper,setPaper]=useState<{paper:Paper;basket:Basket}|null>(null);
  const [paperTitle,setPaperTitle]=useState("");
  const [revisePaper,setRevisePaper]=useState(false);
  const [reviewed,setReviewed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [confirmation, setConfirmation] = useState<"save" | "publish" | ExportChoice | null>(null);
  const credential=useRef<HTMLInputElement>(null);
  const basketKey=useRef("");
  const paperKey=useRef("");
  const dirty=!saved||saved.title!==title.trim()||!same(currentSelection(saved.selection),currentSelection(selection))||!same(pairs(items),pairs(saved.items));
  const [preview,setPreview]=useState<{key:string;review:PaperReview}|null>(null);
  const [downloads,setDownloads]=useState<{paperId:string;student?:string;teacher?:string}|null>(null);
  useEffect(()=>()=>{for(const mode of editions){const url=downloads?.[mode];if(url)URL.revokeObjectURL(url);}},[downloads]);
  const previewKey=JSON.stringify([title.trim(),currentSelection(selection),pairs(items)]);
  const review=preview?.key===previewKey?preview.review:dirty?undefined:saved?.review;
  const blocked=!!review && (review.blockers.length>0 || review.items.some(q=>q.blockers.length));
  const showCheck=!!review;
  const targets=()=>items.map(i=>({questionId:i.questionId,versionId:i.versionId,
    ...(i.versionHash?{expectedVersionHash:i.versionHash}:{})}));
  async function previewPaper(){
    const result=await requestJson<PaperReview>(api,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action:"preview_paper",payload:{items:targets(),selection:currentSelection(selection)}})});
    setPreview({key:previewKey,review:result});
    setReviewed(false);setConfirmation(null);setPaperTitle(title.trim());
  }
  async function refresh() {
    try { setList(await requestJson<List>(api)); }
    catch { /* The acknowledged revision remains available even if the list refresh fails. */ }
  }
  const applyBasket = useCallback((b: Basket) => {
    setPreview(null);setDraftEpoch(n=>n+1);setSaved(b);basketKey.current=b.basketKey;setTitle(b.title);setSelection(currentSelection(b.selection));setItems(b.items);
    setReviewed(false);setSelectedBasket(b.id);setPaperTitle(b.title);
    setConfirmation(null);
    referenceRevision("basketRevisionId", b.id);
  }, [setItems]);
  const [restorePending, setRestorePending] = useState(Boolean(initialBasket || initialPaper));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void requestJson<List>(api, { signal }).then((result) => {
      if (!signal.aborted) setList(result);
    }).catch((error: unknown) => {
      if (!signal.aborted) setMessage(error instanceof Error ? error.message : "读取试卷资产失败");
    });
    async function restore() {
      try {
        if (initialBasket) {
          const basket = await requestJson<Basket>(`${api}?basketRevisionId=${encodeURIComponent(initialBasket)}`, { signal });
          if (!signal.aborted) applyBasket(basket);
        }
        if (initialPaper) {
          const result = await requestJson<{ paper: Paper; basket: Basket }>(`${api}?paperRevisionId=${encodeURIComponent(initialPaper)}`, { signal });
          if (!signal.aborted) { setPaper(result); setSelectedPaper(result.paper.id); }
        }
      } catch (error) {
        if (!signal.aborted) setMessage(error instanceof Error ? error.message : "读取已保存修订失败");
      } finally {
        if (!signal.aborted) setRestorePending(false);
      }
    }
    if (initialBasket || initialPaper) void restore();
    return () => controller.abort();
  }, [applyBasket, initialBasket, initialPaper]);
  const updateSelection=(change:Partial<Selection>)=>{setSelection(s=>({...s,...change}));setReviewed(false);};
  function newBasket(){
    setPreview(null);setDraftEpoch(n=>n+1);setSaved(null);basketKey.current="";setTitle("化学专项练习");setSelection(blank());setItems([]);setSelectedBasket("");
    setReviewed(false);setPaperTitle("");setMessage("已开始新题篮");
    referenceRevision("basketRevisionId", "");
    setConfirmation(null);
  }
  async function perform(fn:()=>Promise<void>){
    if(busy)return;setBusy(true);setMessage("");
    try{await fn();}catch(err){setMessage(err instanceof Error?err.message:"操作未完成");}finally{setBusy(false);}
  }
  function headers(){
    const secret=credential.current?.value??"";
    if(credential.current)credential.current.value="";
    if(secret.length<12)throw new Error("请输入教师本人确认凭据（至少12字符）");
    return {"Content-Type":"application/json","X-ST-Teacher-Confirmation":secret};
  }
  async function post<T>(action:string,payload:Record<string,unknown>,auth:HeadersInit){
    return requestJson<T>(api,{method:"POST",headers:auth,body:JSON.stringify({action,payload})});
  }
  async function save(auth=headers()){
    if(!basketKey.current)basketKey.current=crypto.randomUUID();
    const result=await post<Basket>("save_basket",{basketKey:basketKey.current,expectedRevision:saved?.revision??0,requestKey:crypto.randomUUID(),
      title:title.trim(),selection:currentSelection(selection),items:targets()},auth);
    applyBasket(result);setMessage("题篮修订已保存");void refresh();
    return result;
  }
  async function publish(){
    if(!showCheck||!reviewed||blocked)throw new Error("请先核对本次选题和需处理的项目");
    if(revisePaper&&!paper)throw new Error("请选择需要生成新修订的正式试卷");
    const auth=headers();
    const basket=dirty||!saved||saved.review?.digest!==review?.digest?await save(auth):saved;
    if(!paperKey.current)paperKey.current=crypto.randomUUID();
    const p=await post<Paper>("publish_paper",{paperKey:revisePaper?paper!.paper.paperKey:paperKey.current,
      expectedRevision:revisePaper?paper!.paper.revision:0,requestKey:crypto.randomUUID(),title:paperTitle.trim()||basket.title,
      basketRevisionId:basket.id,expectedContentHash:basket.contentHash,reviewHash:review?.digest},auth);
    setPaper({paper:p,basket});setSelectedPaper(p.id);setSection("papers");
    referenceRevision("paperRevisionId", p.id);
    setMessage("正式试卷已冻结，正在排版 PDF。");void refresh();
    const results=await Promise.allSettled(editions.map(mode=>renderFile(p,{mode,format:"pdf"},auth)));
    const urls:Partial<Record<Edition,string>>={};
    const errors:string[]=[];
    results.forEach((result,index)=>{
      const mode=editions[index]!;
      if(result.status==="fulfilled")urls[mode]=URL.createObjectURL(result.value);
      else errors.push(editionLabel(mode)+"生成失败，"+(result.reason?.message??"可重试"));
    });
    setDownloads({paperId:p.id,...urls});
    setMessage(errors.length?"正式试卷已冻结。"+errors.join("。"):"正式试卷已冻结，两版 PDF 均可保存。");
  }
  async function downloadDraft(mode:"student"|"teacher"){
    const res=await fetch("/api/questions/library/word",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({ids:items.map(i=>i.questionId),mode})});
    if(!res.ok){const error=await res.json().catch(()=>({}));throw new Error(error.error??"临时导出失败");}
    const a=document.createElement("a");a.href=URL.createObjectURL(await res.blob());
    a.download="临时当前版本-"+(mode==="student"?"学生版":"教师版")+".docx";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
    setMessage("临时导出使用题库当前版本，不属于冻结试卷；正式试卷请使用下方固定版本导出。");
  }
  async function renderFile(target:Paper,{mode,format}:ExportChoice,auth:HeadersInit){
    const res=await fetch(api,{method:"POST",headers:auth,body:JSON.stringify({action:format==="pdf"?"export_pdf":"export_paper",
      payload:{paperRevisionId:target.id,expectedContentHash:target.basketContentHash,mode}})});
    if(!res.ok){const error=await res.json().catch(()=>({}));throw new Error(error.error??"试卷导出未通过核验");}
    if(format==="pdf"&&!res.headers.get("content-type")?.startsWith("application/pdf"))throw new Error("未收到 PDF，请核对服务版本");
    return res.blob();
  }
  async function download(choice:ExportChoice){
    if(!paper)throw new Error("请先打开正式试卷");
    const url=URL.createObjectURL(await renderFile(paper.paper,choice,headers()));
    const a=document.createElement("a");a.href=url;
    a.download=paper.paper.title+"-r"+paper.paper.revision+"-"+editionLabel(choice.mode)+"."+choice.format;a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);
    setMessage("已生成"+editionLabel(choice.mode)+(choice.format==="pdf"?" PDF":" Word")+"，未登记实际使用。");
  }
  function move(index: number, direction: -1 | 1) {
    const next = [...items];
    const target = index + direction;
    [next[index], next[target]] = [next[target]!, next[index]!];
    setItems(next);
    setReviewed(false);
  }

  const working = busy || restorePending;
  const confirmationLabel = confirmation === "save" ? "保存题篮修订" : confirmation === "publish" ? "冻结正式试卷" :
    confirmation ? "导出"+editionLabel(confirmation.mode)+(confirmation.format==="pdf"?" PDF":" Word") : "";
  const confirmForm = confirmation && <form className={styles.filterSettings} onSubmit={(event) => {
    event.preventDefault();
    void perform(async () => {
      if (confirmation === "save") await save();
      else if (confirmation === "publish") await publish();
      else await download(confirmation);
      setConfirmation(null);
    });
  }}>
    <label>教师确认凭据<input className={styles.field} ref={credential} type="password" placeholder="仅用于本次操作" autoComplete="off" minLength={12} required /></label>
    <div className={styles.buttonRow}>
      <button type="button" className={styles.quiet} disabled={working} onClick={() => setConfirmation(null)}>取消</button>
      <button type="submit" className={styles.primary} disabled={working}>{confirmationLabel}</button>
    </div>
  </form>;
  return <section className={styles.basket} id="independent-paper-basket">
    <div className={styles.basketHeading}>
      <h2><ShoppingBasket size={16} aria-hidden="true" />组卷题篮</h2>
      <span><span className={styles.tag} aria-label={`${items.length} 道已选题`}>{items.length}</span><button type="button" className={styles.iconButton} onClick={onClose} aria-label="收起题篮"><X size={14} aria-hidden="true" /></button></span>
    </div>
    <nav className={styles.basketNav} aria-label="组卷功能">
      <button type="button" aria-pressed={section === "basket"} onClick={() => { setSection("basket"); setConfirmation(null); }}>当前题篮</button>
      <button type="button" aria-pressed={section === "papers"} onClick={() => { setSection("papers"); setConfirmation(null); }}>正式试卷</button>
    </nav>
    {section === "basket" ? <div className={styles.basketBody}>
      <div className={styles.basketStatus}>
        <strong>当前题序</strong><span className={styles.tag}>{saved ? `修订 ${saved.revision}${dirty ? " · 已修改" : ""}` : "未保存"}</span>
      </div>
      {items.length === 0 ? <div className={styles.empty}><ShoppingBasket size={25} strokeWidth={1.4} aria-hidden="true" /><strong>题篮暂空</strong><p>在题目下方点「加入题篮」</p></div> : <ol className={styles.basketItems}>
        {items.map((item, index) => <li key={item.questionId} className={styles.basketItem}>
          <span className={styles.ordinal}>{String(index + 1).padStart(2, "0")}</span>
          <div>
            <p className={styles.basketStem} title={item.stem}>{item.stem || "题干需核对"}</p>
            <p className={styles.basketMeta} title={item.versionId}>{item.versionNumber ? `固定版本 v${item.versionNumber}` : "固定题目版本"}</p>
            {item.stale && <p className={styles.gold}>题库已有新版</p>}
            {item.scopeWarnings?.length ? <p className={styles.gold} title={item.scopeWarnings.join(" · ")}>{item.scopeWarnings[0]}{item.scopeWarnings.length > 1 ? ` 等 ${item.scopeWarnings.length} 项` : ""}</p> : null}
            {saved?.items.find((row) => row.questionId === item.questionId && row.versionId === item.versionId)?.sourceRefs.map((reference) => <p className={styles.basketMeta} key={`${reference.materialId}:${reference.questionNo}`}>{reference.material.title} · {reference.questionNo} · {sourceScopeLabel(reference.material.usageScope)}</p>)}
            <div className={styles.basketItemActions}>
              <button type="button" className={styles.iconButton} disabled={index === 0 || working} aria-label={`上移第${index + 1}题`} onClick={() => move(index, -1)}><ArrowUp size={13} aria-hidden="true" /></button>
              <button type="button" className={styles.iconButton} disabled={index === items.length - 1 || working} aria-label={`下移第${index + 1}题`} onClick={() => move(index, 1)}><ArrowDown size={13} aria-hidden="true" /></button>
              <button type="button" className={styles.iconButton} disabled={working} aria-label={`移除第${index + 1}题`} onClick={() => { setItems(items.filter((row) => row.questionId !== item.questionId)); setReviewed(false); }}><Trash2 size={13} aria-hidden="true" /></button>
            </div>
          </div>
        </li>)}
      </ol>}
      <details>
        <summary className={styles.quiet}><History size={14} aria-hidden="true" />已保存题篮</summary>
        <div className={styles.buttonRow}>
          <select aria-label="已保存题篮" className={styles.field} value={selectedBasket} onChange={(event) => setSelectedBasket(event.target.value)}>
            <option value="">选择题篮修订</option>{list.baskets.map((basket) => <option key={basket.id} value={basket.id}>{basket.title} · r{basket.revision} · {basket._count.items} 题</option>)}
          </select>
          <button type="button" className={styles.button} disabled={working || !selectedBasket} onClick={() => void perform(async () => { applyBasket(await requestJson<Basket>(`${api}?basketRevisionId=${encodeURIComponent(selectedBasket)}`)); })}>打开题篮</button>
          <button type="button" className={styles.quiet} disabled={working} onClick={newBasket}>新建空题篮</button>
        </div>
      </details>
      {(items.length > 0 || saved) && <>
        <label>题篮名称<input className={styles.field} value={title} maxLength={200} onChange={(event) => { setTitle(event.target.value); setReviewed(false); }} /></label>
        <details>
          <summary className={styles.quiet}><ChevronRight size={13} aria-hidden="true" />选题条件与先备范围</summary>
          <div className={styles.filterSettings}>
            <button type="button" className={styles.button} onClick={() => { setSelection(currentSelection(catalogScope)); setDraftEpoch((value) => value + 1); setReviewed(false); }}>采用当前检索与教学条件</button>
            <label>检索说明<input className={styles.field} maxLength={200} value={selection.searchText} onChange={(event) => updateSelection({ searchText: event.target.value })} /></label>
            <label>知识点覆盖<input className={styles.field} placeholder="逗号分隔" defaultValue={selection.focusTags.join("，")} key={`${draftEpoch}:focus`} onBlur={(event) => updateSelection({ focusTags: split(event.target.value) })} /></label>
            <label>能力标签覆盖<input className={styles.field} placeholder="逗号分隔" defaultValue={selection.capabilityTags.join("，")} key={`${draftEpoch}:capability`} onBlur={(event) => updateSelection({ capabilityTags: split(event.target.value) })} /></label>
            <label>禁选知识标签<input className={styles.field} placeholder="逗号分隔" defaultValue={selection.excludedKnowledgeTags.join("，")} key={`${draftEpoch}:excluded`} onBlur={(event) => updateSelection({ excludedKnowledgeTags: split(event.target.value) })} /></label>
            {selection.level && <p>等级 {selection.level} <button type="button" className={styles.quiet} onClick={() => updateSelection({ level: undefined })}>取消限制</button></p>}
            {selection.materialIds?.length ? <p>来源限 {selection.materialIds.length} 份材料 <button type="button" className={styles.quiet} onClick={() => updateSelection({ materialIds: undefined })}>取消限制</button></p> : null}
            <label>教学用途<select className={styles.field} value={selection.lessonMode} onChange={(event) => updateSelection({ lessonMode: event.target.value === "preview" ? "preview" : "sync" })}><option value="sync">同步巩固</option><option value="preview">预习探索</option></select></label>
            <label className={styles.check}><input type="checkbox" checked={selection.coveredPrerequisites !== undefined} onChange={(event) => updateSelection({ coveredPrerequisites: event.target.checked ? [] : undefined })} />已核对适用先备范围</label>
            {selection.coveredPrerequisites !== undefined && <label>已学先备标签<input className={styles.field} placeholder="逗号分隔" defaultValue={selection.coveredPrerequisites.join("，")} key={`${draftEpoch}:prerequisites`} onBlur={(event) => updateSelection({ coveredPrerequisites: split(event.target.value) })} /></label>}
          </div>
        </details>
        <div className={styles.buttonRow}>
          <button type="button" className={styles.primary} disabled={working || !title.trim() || !items.length}
            onClick={()=>void perform(previewPaper)}>核对并出卷</button>
          <button type="button" className={styles.quiet} disabled={working || !title.trim() || !dirty}
            onClick={()=>setConfirmation("save")}><Save size={14} />保存题篮修订</button>
        </div>
        {showCheck && items.length > 0 && <>
          {review && <section className={styles.paperCheck} aria-label="本卷核对">
            <strong>{blocked ? "先处理不能出卷的题" : "确认只对本卷生效"}</strong>
            <p>题库的先备、标签和图意不会被自动改写。</p>
            {review.blockers.map(t=><p role="alert" key={t}>{t}</p>)}
            {review.items.filter(i=>i.blockers.length||i.warnings.length||i.answerImages.length).map(i=>
              <div key={i.versionId} className={styles.paperCheckItem}>
                <b>第 {i.position} 题</b>
                {i.blockers.length>0 && <p role="alert">{i.blockers.map(t=>catalogReasons[t]??t).join("、")}</p>}
                {i.warnings.length>0 && <p className={styles.gold}>{i.warnings.map(t=>catalogReasons[t]??t).join("、")}</p>}
                {i.answerImages.length>0 && <small>已分离 {i.answerImages.length} 张仅供教师查看的图片</small>}
                {i.images.map((img,j)=><QuestionAssetImage key={img} id={img} alt={`第 ${i.position} 题学生版配图 ${j+1}`} />)}
              </div>)}
          </section>}
          <label>正式试卷名称<input className={styles.field} value={paperTitle} maxLength={200} onChange={(event) => { setPaperTitle(event.target.value); setReviewed(false); }} /></label>
          {paper && <label className={styles.check}><input type="checkbox" checked={revisePaper} onChange={(event) => { setRevisePaper(event.target.checked); setReviewed(false); }} />修订已打开试卷</label>}
          {review?.items.some(i=>i.warnings.length) && <small>确认后采用本卷待核项。缺答案处在教师版标明待补。</small>}
          <label className={styles.check}><input type="checkbox" disabled={blocked} checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} />已核对题序、固定版本与选题条件</label>
          <button type="button" className={styles.primary} disabled={working || blocked || !reviewed} onClick={() => setConfirmation("publish")}><FileCheck2 size={14} aria-hidden="true" />冻结为正式试卷</button>
        </>}
        {(confirmation === "save" || (confirmation === "publish" && showCheck && reviewed && !blocked)) && confirmForm}
        {items.length > 0 && <details><summary className={styles.quiet}><ChevronRight size={13} aria-hidden="true" />临时导出当前题面</summary>
          <p className={styles.basketMeta}>临时 Word 取用题库当前题面。正式交付可冻结固定版本并导出。</p>
          <div className={styles.buttonRow}><button type="button" className={styles.button} disabled={working} onClick={() => void perform(() => downloadDraft("student"))}>临时学生版</button><button type="button" className={styles.button} disabled={working} onClick={() => void perform(() => downloadDraft("teacher"))}>临时教师版</button></div>
        </details>}
      </>}
    </div> : <div className={styles.basketBody}>
      <label>固定试卷修订<select aria-label="已保存正式试卷" className={styles.field} value={selectedPaper} onChange={(event) => setSelectedPaper(event.target.value)}>
        <option value="">选择正式试卷</option>{list.papers.map((row) => <option key={row.id} value={row.id}>{row.title} · r{row.revision}</option>)}
      </select></label>
      <button type="button" className={styles.button} disabled={working || !selectedPaper} onClick={() => void perform(async () => {
        const result = await requestJson<{ paper: Paper; basket: Basket }>(`${api}?paperRevisionId=${encodeURIComponent(selectedPaper)}`);
        setPaper(result); setRevisePaper(false); setReviewed(false); referenceRevision("paperRevisionId", result.paper.id);
      })}><Archive size={14} aria-hidden="true" />打开正式试卷</button>
      {!paper && list.papers.length === 0 && <p className={styles.basketMeta}>冻结后的试卷会保存在这里，可按修订打开。</p>}
      {paper && <>
        <div className={styles.basketStatus}><strong>{paper.paper.title}</strong><span className={styles.state} data-tone="ready">r{paper.paper.revision} · {paper.basket.items.length} 题</span></div>
        <ol className={styles.basketItems}>{paper.basket.items.map((item, index) => <li className={styles.basketItem} key={item.questionId}><span className={styles.ordinal}>{index + 1}</span><div><p className={styles.basketStem} title={item.stem}>{item.stem}</p><p className={styles.basketMeta}>固定版本 v{item.versionNumber}</p></div></li>)}</ol>
        <div className={styles.buttonRow}>
          {editions.map(mode=>{
            const label=editionLabel(mode);
            const url=downloads?.paperId===paper.paper.id?downloads[mode]:undefined;
            const style=mode==="student"?styles.primary:styles.button;
            return url ? <a key={mode} className={style} href={url}
              download={paper.paper.title+"-r"+paper.paper.revision+"-"+label+".pdf"}><Download size={13}/>{label} PDF</a> :
              <button key={mode} type="button" className={style} disabled={working} onClick={()=>setConfirmation({mode,format:"pdf"})}><Download size={13}/>{label} PDF</button>;
          })}
        </div>
        <details><summary className={styles.quiet}>其他格式</summary>
          <div className={styles.buttonRow}>{editions.map(mode=>
            <button key={mode} type="button" className={styles.button} disabled={working}
              onClick={()=>setConfirmation({mode,format:"docx"})}>{editionLabel(mode)} Word</button>
          )}</div>
        </details>
        {confirmation && typeof confirmation==="object" && confirmForm}
        <button type="button" className={styles.quiet} disabled={working} onClick={() => { applyBasket(paper.basket); setRevisePaper(true); setReviewed(false); setSection("basket"); }}>按此固定题篮继续修订</button>
      </>}
    </div>}
    {!!message && <p role="status" className={styles.basketMessage}>{message}</p>}
  </section>;
}
