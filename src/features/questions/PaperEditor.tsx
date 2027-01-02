"use client";

import {useEffect,useRef,useState} from "react";
import {BookOpen,ChevronLeft,ChevronRight,Copy,FilePlus2,Files,History,Plus,Redo2,Save,Search,ShoppingBasket,Undo2,X} from "lucide-react";
import {type PickRow,type Tray} from "@/lib/contracts/live-basket";
import {requestJson} from "@/lib/api-client";
import {paperCode,pickItem,itemRefs,paperItem,paperBody,paperAnswerLabel,type DraftItem,type DraftBody,type DraftView,type DraftSummary} from "@/lib/contracts/editable-paper";
import type {PickedPaperQuestion} from "./IndependentPaperPanel";
import {ItemMenu,PaperBlock,PaperItemEditor} from "./PaperItemEditor";
import src from "./WorkbookSource.module.css";
import css from "./PaperEditor.module.css";
import {SheetPanel} from "./SheetPanel";
import { PromptContent, TextBlock } from "./QuestionContent";
import { exposedSolution,privateItemText } from "@/lib/question-bank/prompt-safety";
import { promptText } from "@/lib/question-bank/prompt-layout";

const api="/api/questions/paper-assets";
const uid=()=>crypto.randomUUID();
const post=<T,>(action:string,payload:unknown,secret?:string)=>requestJson<T>(api,{method:"POST",headers:{
  "Content-Type":"application/json",...(secret?{"X-ST-Teacher-Confirmation":secret}:{})},body:JSON.stringify({action,payload})});
type Paper=DraftView&{latestRevision?:number};
type CatalogRow={display?:import("@/lib/question-bank/paper-images").BoundContent;selection?:PickRow;id:string;version:string;stem:string;shared?:string;answer?:string;analysis?:string;title?:string;no?:string;options?:string[];
  annotations?:{dimension:string;tag:string}[];catalog?:{submitted:number;graded:number;independentCorrect:number;actualUsage:number;promptImages:string[]}};
type Drawer="题库"|"相似题"|"题源与作答"|"试题篮"|"我的题集"|"出卷"|"换题"|"插入";
type Sources=DraftView["sources"];
function reviewLabel(item:DraftItem,sources:Sources){
  const refs=itemRefs(item);
  const levels=refs.map(r=>sources[r.versionId]?.difficulty||"未标注");
  return (levels.length?"题源难度 "+levels.join(" / "):"难度未标注")+" · "+paperAnswerLabel(item,sources);
}
type Mode="student"|"teacher";
const editions=["student","teacher"] as const;
const modeLabel=(m:Mode)=>m==="student"?"学生版":"教师版";
function empty():DraftBody{
  return {...paperBody.parse({title:"化学专项练习",items:[{kind:"original"}]}),items:[]};
}
function replaceURL(id?:string){
  const u=new URL(location.href);
  if(id)u.searchParams.set("draft",id);else u.searchParams.delete("draft");
  window.history.replaceState(null,"",u);
}
function bySource(q:PickedPaperQuestion){
  if("key" in q)return pickItem(q as PickRow);
  return {kind:"bank",sources:[{questionId:q.questionId,versionId:q.versionId}]};
}
const total=(v:DraftBody)=>v.items.reduce((s,i)=>s+i.points,0);
function SourcePicker({tab,current,basket,add,openDraft,openCopy}:{tab:Drawer;current?:DraftItem;basket:PickRow[];
  add:(refs:PickedPaperQuestion[],action:"add"|"insert"|"replace"|"combine")=>void;openDraft:(id:string)=>void;openCopy:(id:string)=>void}){
  const [keyword,search]=useState("");
  const [offset,page]=useState(0);
  const [res,set]=useState<{items:CatalogRow[];total:number;summary?:{facets?:{questionType?:string[]}}}>();
  const [drafts,list]=useState<{items:DraftSummary[];total:number}>();
  const [error,report]=useState("");
  const source=current?.sources[0]?.questionId;
  const [similar,focus]=useState(tab==="相似题"&&!!source);
  const [kind,filter]=useState("");
  useEffect(()=>{
    const c=new AbortController();
    const timer=setTimeout(async()=>{
      try{
        report("");
        if(tab==="我的题集")list(await requestJson(api+"?drafts=1&offset="+offset+"&search="+encodeURIComponent(keyword),{signal:c.signal}));
        else if(tab!=="试题篮"){
          const network={...(tab==="题源与作答"&&source?{questionId:source}:{}),...(similar&&source?{similarTo:source}:{})};
          set(await requestJson("/api/questions/library?catalog=1&offset="+offset+"&scope="+encodeURIComponent(JSON.stringify({
            searchText:keyword,network:Object.keys(network).length?network:undefined,...(kind?{questionType:kind}:{})
          })),{signal:c.signal}));
        }
      }catch(e){if(!c.signal.aborted)report(e instanceof Error?e.message:"读取失败")}
    },100);
    return ()=>{clearTimeout(timer);c.abort()};
  },[keyword,source,similar,tab,offset,kind]);
  const next=tab==="我的题集"?50:30;
  const count=(tab==="我的题集"?drafts:res)?.total??0;
  const rows:CatalogRow[]=tab==="试题篮"?basket.map(v=>({id:v.questionId,version:v.versionId,stem:v.stem,
    selection:v,options:v.options,answer:v.answer,analysis:v.analysis,title:v.location})):res?.items??[];
  const pin=(q:CatalogRow)=>q.selection??{questionId:q.id,versionId:q.version,stem:q.stem};
  return <div className="question-list">
    {!["试题篮","题源与作答"].includes(tab)&&<div className={css.row}>
      <label className={css.search}><Search size={14}/><input aria-label="检索卷题" value={keyword} placeholder={tab==="我的题集"?"查找卷名或题干":"题干、知识点、来源"} onChange={e=>{page(0);search(e.target.value);set(undefined);list(undefined)}}/></label>
      {tab!=="我的题集"&&<select aria-label="侧栏题型" value={kind} onChange={e=>{filter(e.target.value);page(0)}}><option value="">全部题型</option>{res?.summary?.facets?.questionType?.map(k=><option key={k}>{k}</option>)}</select>}
      {tab==="相似题"&&<label><input type="checkbox" disabled={!source} checked={similar} onChange={e=>{focus(e.target.checked);page(0)}}/> 相似题</label>}
    </div>}
    {error&&<p role="alert">{error}</p>}
    {tab==="我的题集"?drafts?.items.map(d=><div className={css.recent} key={d.draftId}>
      <button onClick={()=>openDraft(d.draftId)}>{d.title}</button>
      <small>r{d.revision} · {d.count} 题 · {d.provisionalPoints?"暂定 ":""}{d.points} 分 · {d.author==="agent"?"助教":"教师"} · {d.paperId?"已定稿":"草稿"}</small>
      <button onClick={()=>openCopy(d.draftId)}>另存一份</button>
      <button onClick={async()=>{
        try{
         const b=await requestJson<Tray>(api+"?tray=1");
         const r=await post<{basket:Tray}>("tray",{action:"fromDraft",draftId:d.draftId,expectedRevision:b.revision,requestKey:uid()});
         window.dispatchEvent(new Event("focus"));window.alert("已加入试题篮，共 "+r.basket.items.length+" 题");
        }catch(e){window.alert((e as Error).message)}
      }}>原题放回篮中</button>
    </div>):<>
    {rows.length>0&&tab!=="题源与作答"&&<button onClick={()=>add(rows.map(pin),"add")}>加入本页全部题目（{rows.length}）</button>}
    {rows.map(q=><section key={q.selection?.key??q.id}>
      <div className="question-header">
        <span>{q.title||"题库原题"} {q.no&&"· "+q.no}</span>
        {q.annotations?.filter(a=>a.dimension==="difficulty").slice(0,1).map(a=><small className="question-difficulty" key={a.tag}>{a.tag}</small>)}
      </div>
      <div className="question-content">
        <PromptContent stem={[q.display?.shared??q.shared,q.display?.stem??q.stem].filter(Boolean).join("\n")}
          options={q.display?.options??q.options??[]} scan={q.display?.scan??q.selection?.scan}
          allowed={q.selection?.images??q.catalog?.promptImages}/>
        {q.catalog&&<small>实际使用 {q.catalog.actualUsage} 次 · 已交 {q.catalog.submitted} · 独立正确 {q.catalog.independentCorrect}/{q.catalog.graded}（已评分）</small>}
        <details><summary>答案解析</summary>
          <TextBlock text={q.display?.answer||q.answer||"待补"} allowed={[...(q.display?.images??q.selection?.images??[]),...(q.display?.answerImages??q.selection?.answerImages??[])]}/>
          <TextBlock text={q.display?.analysis||q.analysis||""} allowed={[...(q.display?.images??q.selection?.images??[]),...(q.display?.answerImages??q.selection?.answerImages??[])]}/>
        </details>
        <div className="question-footer">
          <button onClick={()=>add([pin(q)],"add")}><Plus size={13}/>加入</button>
          {current&&<><button onClick={()=>add([pin(q)],"replace")}>替换当前题</button><button onClick={()=>add([pin(q)],"insert")}>插入下方</button>
          <button onClick={()=>add([pin(q)],"combine")}>并为小问</button></>}
        </div>
      </div>
    </section>)}
    </>}
    {!error&&(tab==="试题篮"||drafts||res)&&!(tab==="我的题集"?drafts?.items.length:rows.length)&&<p className={css.tip}>{similar?"没有同标签题，可取消相似题限制后按题干搜索。":"这里暂时没有匹配项"}</p>}
    {tab!=="试题篮"&&count>next&&<div className={css.row}><button disabled={!offset} onClick={()=>page(offset-next)}>上一页</button><small>{offset+1} / {count}</small><button disabled={offset+next>=count} onClick={()=>page(offset+next)}>下一页</button></div>}
  </div>
}

export default function PaperEditor({entry,basket,onClose}:{entry:string;basket:PickRow[];onClose:()=>void}){
  const modal=useRef<HTMLDialogElement>(null),code=useRef<HTMLInputElement>(null);
  const [grading,setGrading]=useState(false);
  const [saved,setSaved]=useState<Paper>();
  const [body,setBody]=useState<DraftBody>(empty);
  const [sources,setSources]=useState<Sources>({});
  const [shared,share]=useState(false);
  const [tab,panel]=useState<Drawer|undefined>(entry==="list"?"我的题集":undefined);
  const [active,activate]=useState("");
  const [edit,openEditor]=useState<{item:DraftItem;adapt:boolean;fresh?:boolean}>();
  const [student,showStudent]=useState(false);
  const [busy,lock]=useState(false);
  const [error,report]=useState(""),[notice,notify]=useState("");
  const [undo,prior]=useState<DraftBody[]>([]),[redo,forward]=useState<DraftBody[]>([]);
  const [collect,choose]=useState<string[]>([]);
  const [ok,ack]=useState(false);
  const [urls,files]=useState<Partial<Record<Mode,string>>>({});
  const [settings,setup]=useState(["list","basket","new"].includes(entry)||entry.startsWith("web:"));
  const current=body.items.find(i=>i.itemId===active);
  const dirty=!!edit||(saved?JSON.stringify(saved.body)!==JSON.stringify(body)||shared!==saved.shared:!!body.items.length);
  const historic=!!saved?.latestRevision&&saved.latestRevision!==saved.revision;
  const issues=!dirty&&saved?.issues||[];

  useEffect(()=>()=>{for(const u of Object.values(urls))if(u)URL.revokeObjectURL(u)},[urls]);
  useEffect(()=>{if(!dirty)return;const prevent=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=""};window.addEventListener("beforeunload",prevent);return()=>window.removeEventListener("beforeunload",prevent)},[dirty]);
  function go(id:string){
    activate(id);
    requestAnimationFrame(()=>modal.current?.querySelectorAll<HTMLElement>("[data-item-id]").forEach(node=>{if(node.dataset.itemId===id)node.scrollIntoView({block:"nearest"})}));
  }
  function apply(value:DraftBody,focus?:string){
    prior(history=>history.slice(-29).concat(body));forward([]);setBody(value);ack(false);report("");notify("");
    if(focus)go(focus);
  }
  async function perform(fn:()=>Promise<void>){
    if(busy)return;
    try{lock(true);report("");notify("");await fn()}catch(e){report(e instanceof Error?e.message:"操作失败，已保留当前内容")}finally{lock(false)}
  }
  function accept(p:Paper,copy=false){
    setSaved(copy?undefined:p);share(!copy&&p.shared);setSources(p.sources);choose(p.body.items.filter(i=>i.kind==="candidate"||i.kind==="excerpt"||i.kind==="adapted").map(i=>i.itemId));ack(false);openEditor(undefined);files({});
    setBody(copy?{...p.body,title:p.body.title+" · 副本"}:p.body);
    activate(p.body.items[0]?.itemId??"");prior([]);forward([]);panel(undefined);replaceURL(copy?undefined:p.draftId);
  }
  function read(id:string,revision?:number){return requestJson<Paper>(api+"?draft="+encodeURIComponent(id)+(revision?"&revision="+revision:""))}
  function open(id:string,copy=false,revision?:number){
    if(dirty&&!confirm("放弃当前未保存的修改？"))return;
    void perform(async()=>accept(await read(id,revision),copy));
  }
  async function prepare(picks:PickedPaperQuestion[]){
    return post<Pick<Paper,"body"|"sources">>("prepare_draft",{title:"化学专项练习",items:picks.map(bySource)});
  }
  useEffect(()=>{
    const dialog=modal.current!;
    dialog.showModal();
    let cancelled=false;
    const input=entry.startsWith("web:")?post<Pick<Paper,"body"|"sources">>("from_archive",{materialId:entry.slice(4)}):
      entry==="basket"&&basket.length?prepare(basket):!["list","new","basket"].includes(entry)?read(entry):undefined;
    if(input)input.then(r=>{
      if(cancelled)return;
      if("draftId" in r)accept(r as Paper);
      else{setBody(r.body);setSources(r.sources);activate(r.body.items[0]?.itemId??"")}
    }).catch(e=>{if(!cancelled)report(e.message)});
    return ()=>{cancelled=true;dialog.close()};
    // This instance is mounted for one entry only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  function close(){
    if(busy||dirty&&!confirm("退出并放弃本次未保存的修改？"))return;
    replaceURL();onClose();
  }
  function changeTab(t?:Drawer){
    if(edit){report("请先应用当前题目的修改，或取消编辑。");return}
    report("");panel(t);ack(false);choose([]);showStudent(false);
  }
  function save(){
    if(edit)return;
    void perform(async()=>{
      const result=await post<Paper>("save_draft",{draftId:saved?.draftId,expectedRevision:saved?.revision??0,requestKey:uid(),body,shared});
      const focus=active;accept(result);go(focus);notify("已保存 r"+result.revision+" · 可从题集继续");
    });
  }
  function add(picks:PickedPaperQuestion[],action:"add"|"replace"|"insert"|"combine"){
    void perform(async()=>{
      const refs=action==="add"?picks.filter(p=>!body.items.some(i=>{
        const selected="key" in p?p as PickRow:null;
        if(selected?.candidateRef&&selected.candidateRef===i.candidateRef)return true;
        return i.kind!=="adapted"&&i.sources[0]?.questionId===p.questionId&&
          (i.sources[0]?.part??"")===(selected?.part??"");
      })):picks;
      if(!refs.length)throw new Error("这些原题已在卷内，可选择改编或插入小问");
      const prepared=await prepare(refs);
      const rows=prepared.body.items,next=body.items.slice(),index=body.items.findIndex(i=>i.itemId===active);
      setSources(prev=>({...prev,...prepared.sources}));
      if(index<0||action==="add")next.push(...rows);
      else if(action==="insert")next.splice(index+1,0,...rows);
      else if(action==="replace"&&current)next[index]={...rows[0],itemId:active,points:current.points,provisionalPoints:current.provisionalPoints,section:current.section,pageBreak:current.pageBreak};
      else if(action==="combine"&&current){
        if(rows[0].candidateRef||current.candidateRef)throw new Error("候选题请先插入并核对来源，再改编");
        const other=rows[0], count=current.sources.length+1;
        const visible=(i:DraftItem)=>promptText(i.stem,i.options);
        const join=(a:string,b:string)=>[count===2?"（1）"+a:a,"（"+count+"）"+b].join("\n");
        next[index]={...current,kind:"adapted",sources:[...current.sources,...other.sources],stem:join(visible(current),visible(other)),options:[],
          answer:join(current.answer,other.answer),analysis:join(current.analysis,other.analysis),points:current.points+other.points,provisionalPoints:current.provisionalPoints||other.provisionalPoints,
          partPoints:[...(current.partPoints.length?current.partPoints:[current.points]),other.points]};
      }
      const focus=action==="add"||action==="insert"||index<0?rows[0].itemId:active;
      apply({...body,items:next},focus);panel(undefined);
    });
  }
  function performItem(i:DraftItem,index:number,a:string){
    if(edit||busy)return;
    activate(i.itemId);
    const next=body.items.slice();
    if(a==="编辑"||a==="改编"){
      openEditor({item:i,adapt:a==="改编"});panel(undefined);go(i.itemId);return;
    }
    if(a==="相似题"||a==="题源与作答"){changeTab(a);return}
    if(a==="替换"||a==="插入题目"){changeTab(a==="替换"?"换题":"插入");return}
    if(a==="复制"){const copy={...i,itemId:uid()};next.splice(index+1,0,copy);apply({...body,items:next},copy.itemId);return}
    if(a==="移除")next.splice(index,1);
    else{const dest=index+(a==="上移"?-1:1);[next[index],next[dest]]=[next[dest],next[index]]}
    apply({...body,items:next},a==="移除"?next[Math.min(next.length-1,index)]?.itemId:i.itemId);
  }
  function applyItem(row:DraftItem,insert:boolean){
    if(!edit)return;
    const next=body.items.slice(),index=next.findIndex(i=>i.itemId===edit.item.itemId);
    const chosen=insert?{...row,itemId:uid()}:row;
    if(edit.fresh)next.push(chosen);else next.splice(index+(insert?1:0),insert?0:1,chosen);
    openEditor(undefined);apply({...body,items:next},chosen.itemId);
  }
  const editor=edit&&<PaperItemEditor initial={edit.item} adapt={edit.adapt} sources={sources} onClose={()=>openEditor(undefined)} onApply={applyItem}/>;
  function proof(mode:Mode){
    if(!saved||dirty)return;
    void perform(async()=>{
      const response=await fetch(api,{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({action:"proof_draft",payload:{draftId:saved.draftId,revision:saved.revision,digest:saved.digest,mode}})});
      if(!response.ok)throw new Error((await response.json().catch(()=>null))?.error??"校样生成失败");
      const link=document.createElement("a");
      link.href=URL.createObjectURL(await response.blob());
      link.download=body.title+"-r"+saved.revision+"-"+modeLabel(mode)+"校样.pdf";
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),60_000);
      notify("已生成带校样标记的 PDF，保留当前草稿。");
    });
  }
  async function download(id:string,mode:Mode,secret:string){
    const response=await fetch(api,{method:"POST",headers:{"Content-Type":"application/json","X-ST-Teacher-Confirmation":secret},
      body:JSON.stringify({action:"export_draft_pdf",payload:{paperId:id,mode}})});
    if(!response.ok)throw new Error((await response.json().catch(()=>null))?.error??"生成 PDF 失败");
    return URL.createObjectURL(await response.blob());
  }
  function approve(){
    if(!saved||dirty||!code.current)return;
    const secret=code.current.value;code.current.value="";
    void perform(async()=>{
      const id=saved.paperId??(await post<{id:string}>("approve_draft",{draftId:saved.draftId,expectedRevision:saved.revision,digest:saved.digest,requestKey:uid(),collect},secret)).id;
      setSaved({...saved,paperId:id});notify("本版已定稿，正在生成两版 PDF");
      const links:Partial<Record<Mode,string>>={};const failures:string[]=[];
      await Promise.all(editions.map(async m=>{try{links[m]=await download(id,m,secret)}catch(e){failures.push(modeLabel(m)+(e instanceof Error?e.message:"生成失败"))}}));
      files(links);notify("本版已定稿。"+(failures.length?failures.join("，"):"两版 PDF 均可保存。"));
    });
  }
  const canPublish=!!saved&&!dirty&&!issues.some(i=>i.blockers.length);
  const hasProvisional=!saved?.paperId&&body.items.some(i=>i.provisionalPoints);
  const sheetPaperId=saved?.classroomPaperId??saved?.paperId;
  const changed=new Set(saved?.changed);
  const sidebar=<aside className={css.side} aria-label={tab}>
    <div className={css.editHead}><strong>{tab==="题库"?"试题库":tab}</strong><button aria-label="收起侧栏" onClick={()=>panel(undefined)}><X size={15}/></button></div>
    {tab==="出卷"?<>
      <h3>{body.items.length} 题 · {hasProvisional?"暂定 ":""}{total(body)} 分</h3>
      {hasProvisional&&<p className={css.tip}>部分题目没有独立配分，已标记暂定值。可直接改分或按当前分值出卷。</p>}
      {!saved?.paperId&&<p className={css.tip}>课堂收卷可直接委托助教发卡，无需定稿。仅勾选的摘问、改编和原创题随定稿收录，原题不变。</p>}
      {!saved?.paperId&&canPublish&&<div className={css.row}>
        {editions.map(mode=><button key={mode} disabled={busy} onClick={()=>proof(mode)}>{modeLabel(mode)}校样 PDF</button>)}
        <small>核对实际分页和配图，保留草稿。</small>
      </div>}
      {body.items.map((i,n)=>{
        const issue=issues[n];
        return <div key={i.itemId} className={css.review}>
          <button onClick={()=>go(i.itemId)}>第 {n+1} 题　{i.title} · {i.points} 分</button>
          {issue?.blockers.map(t=><p key={t} role="alert">{t}</p>)}
          {!!issue?.warnings.length&&<small>{issue.warnings.join(" · ")}</small>}
          {i.kind!=="bank"&&!saved?.paperId&&<label><input type="checkbox" checked={collect.includes(i.itemId)}
            onChange={e=>{ack(false);choose(e.target.checked?[...collect,i.itemId]:collect.filter(x=>x!==i.itemId))}}/> 随本卷收录到题库</label>}
        </div>
      })}
      {!canPublish?<p role="alert">请保存当前版本并处理标出的缺项。</p>:<>
        {!saved?.paperId&&<label><input type="checkbox" checked={ok} onChange={e=>ack(e.target.checked)}/> 已核对本卷图文、分值和收录范围</label>}
        {editions.map(mode=>urls[mode]&&<a key={mode} href={urls[mode]} download={body.title+"-r"+saved?.revision+"-"+modeLabel(mode)+".pdf"}>{modeLabel(mode)} PDF</a>)}
        <form onSubmit={e=>{e.preventDefault();approve()}}>
          <label>教师确认凭据<input type="password" ref={code} minLength={12} required autoComplete="off" placeholder="仅供本人本次确认"/></label>
          <button className={css.primary} disabled={busy||!saved?.paperId&&!ok}>{saved?.paperId?"重新生成 PDF":"确认出卷并生成 PDF"}</button>
        </form>
      </>}
    </>:tab&&<>
      {tab==="题源与作答"&&saved?.initial&&<details><summary>入篮与筛选记录</summary>
        <p>助教推荐 {saved.initial.recommended.length} 题 · 生成时 {saved.initial.items.length} 题</p>
        {saved.initial.recommended.map(x=><p key={x.key}>{saved.initial?.items.some(e=>e.key===x.key&&e.versionId===x.versionId)?"保留":"未选"} · {x.stem.slice(0,60)}
          {x.decisionNote&&<span className={css.source}>　教师取舍　{x.decisionNote}</span>}</p>)}
      </details>}
      {tab==="题源与作答"&&current&&itemRefs(current).map((r,n)=>{
        const src=sources[r.versionId];
        return src?<details open key={n}><summary>{src.locations[0]||"原题"} · v{src.version} {r.part}</summary>
          <PromptContent stem={src.stem} allowed={src.images} options={src.options} scan={src.scan}/>
          <b>原答案</b><TextBlock text={src.answer||"题源未附答案"} allowed={[...src.images,...src.answerImages]}/><b>原解析</b><TextBlock text={src.analysis} allowed={[...src.images,...src.answerImages]}/>
        </details>:null;
      })}
      {tab==="题源与作答"&&!current?.sources.length?<p>暂未关联题库作答。</p>:<SourcePicker key={tab+active} tab={tab} current={current} basket={basket}
        add={add} openDraft={id=>open(id)} openCopy={id=>open(id,true)}/>}
    </>}
  </aside>;
  const headerHeld = student && exposedSolution([body.title,body.instructions].join("\n"));
  const title = headerHeld ? "卷首疑有答案或个人信息，请返回教师版修订" : body.title;
  return <dialog ref={modal} className={css.modal+" "+src.layout} aria-label="编辑试卷" onCancel={e=>{e.preventDefault();if(!grading)close()}}>
    {grading&&saved&&sheetPaperId?<SheetPanel paperId={sheetPaperId} title={saved.body.title} back={()=>setGrading(false)}/>:<div className={css.frame}>
      <header className={css.header}><div className={css.row}>
        <button onClick={close}><ChevronLeft size={16}/>题库</button>
        <strong>{title}</strong><small>{dirty?"未保存":saved?"r"+saved.revision+(saved.paperId?" · 已定稿 · "+paperCode(saved.paperId):" · 草稿"):"新试卷"} {shared?"· 已共享":"· 本机"}</small>
      </div><div className={css.row}>
        {saved&&<label><History size={14}/><select aria-label="历史修订" disabled={busy} value={saved.revision} onChange={e=>open(saved.draftId,false,+e.target.value)}>
          {Array.from({length:saved.latestRevision??saved.revision},(_,n)=><option value={n+1} key={n}>r{n+1}</option>)}
        </select></label>}
        <button disabled={busy||!!edit} onClick={()=>{showStudent(!student);panel(undefined)}}>{student?"返回教师版":"学生版预览"}</button>
        <button disabled={busy||historic||!!edit||!body.items.length||!dirty} onClick={save}><Save size={15}/>保存草稿</button>
        {!student&&sheetPaperId&&!dirty&&<button className={css.primary} disabled={busy} onClick={()=>setGrading(true)}>{saved?.classroomPaperId?"课堂收卷与抽检":"答题卡与批改"}</button>}
        <button disabled={busy||!!edit||!body.items.length} className={css.primary} onClick={()=>changeTab("出卷")}>{saved?.paperId&&!dirty?"下载 PDF":"核对出卷"}<ChevronRight size={14}/></button>
      </div></header>
      {!student&&<nav className={css.toolbar}>
        <button disabled={!!edit||busy} onClick={()=>changeTab("我的题集")}><Files size={14}/>我的题集</button>
        <button disabled={!!edit||busy} onClick={()=>changeTab("题库")}><BookOpen size={14}/>试题库</button>
        <button disabled={!!edit||busy} onClick={()=>changeTab("试题篮")}><ShoppingBasket size={14}/>试题篮 {basket.length||""}</button>
        <button disabled={!!edit||busy} onClick={()=>{showStudent(false);panel(undefined);openEditor({item:{...paperItem.parse({kind:"original",provisionalPoints:true}),itemId:uid()},adapt:false,fresh:true})}}><FilePlus2 size={14}/>原创题</button>
        <button onClick={()=>setup(!settings)}>卷面设置</button>
        <button aria-label="撤销" disabled={!!edit||!undo.length||busy} onClick={()=>{prior(undo.slice(0,-1));forward([body,...redo]);setBody(undo[undo.length-1]);ack(false)}}><Undo2 size={15}/></button>
        <button aria-label="恢复" disabled={!!edit||!redo.length||busy} onClick={()=>{prior([...undo,body]);forward(redo.slice(1));setBody(redo[0]);ack(false)}}><Redo2 size={15}/></button>
        <small>{body.items.length} 题 · {hasProvisional?"暂定 ":""}{total(body)} 分 {body.minutes?" · "+body.minutes+" 分钟":""}</small>
        {saved&&!dirty&&<button disabled={busy} onClick={()=>open(saved.draftId,true,saved.revision)}><Copy size={14}/>另存一份</button>}
      </nav>}
      {!student&&(error||notice||busy)&&<div className={css.status} role={error?"alert":"status"}>{error||notice||"处理中…"}</div>}
      {!student&&settings&&<div className={css.settings}>
        <label>试卷标题<input value={body.title} onChange={e=>apply({...body,title:e.target.value})}/></label>
        <label>分钟<input type="number" min="1" max="600" value={body.minutes??""} onChange={e=>apply({...body,minutes:+e.target.value||undefined})}/></label>
        <label>卷首说明<input value={body.instructions} onChange={e=>apply({...body,instructions:e.target.value})}/></label>
        <label><input type="checkbox" checked={shared} onChange={e=>{share(e.target.checked);ack(false)}}/> 允许已接入的 Agent 读写本稿</label>
      </div>}
      <div className={css.workspace} data-tab={!!tab}>
        <aside className="editor-directory"><div className="slide-container">
          <strong>目录</strong>
          <div className="directory-content"><div className="directory-panel">
          {body.items.map((i,n)=><div key={i.itemId}>
            {(!student||!privateItemText(i))&&i.section&&body.items[n-1]?.section!==i.section&&<h4>{i.section}</h4>}
            <button className="panel-title" aria-current={active===i.itemId} onClick={()=>go(i.itemId)}>
              <span className="directory-question"><span className="text">{n+1}</span></span>
              <span>{student&&privateItemText(i)?"待修订":i.title||i.stem.slice(0,14)}</span>
            </button>
          </div>)}
          </div></div>
        </div></aside>
        <div className={"editor-page "+css.sheet} aria-label="卷面">
          <div className="editor-bg-container print-padding">
            <div className="title is-editable">{title}</div>
            <div className="editor-content">
              <div className={css.paperTop}>{student?"学生版　班级 ______　姓名 ______":"教师版　答案与解析"}<span>共 {body.items.length} 题　{hasProvisional?"暂定 ":""}{total(body)} 分</span></div>
              {body.instructions&&!headerHeld&&<TextBlock text={body.instructions}/>}
              {body.items.length===0&&!edit&&<div className={css.empty}>
                <BookOpen size={30}/><h3>从题集或题篮开始</h3>
                <p>打开助教交回的试卷，或从试题库挑选第一道题。</p>
                <div className={css.row}><button onClick={()=>changeTab("我的题集")}>我的题集</button><button className={css.primary} onClick={()=>changeTab("题库")}>选择试题</button></div>
              </div>}
              {body.items.map((i,n)=><div className={"question-wrapper-container "+css.question} key={i.itemId} data-item-id={i.itemId}
                data-number-index={n+1} data-question-id={i.sources[0]?.questionId} data-selected={active===i.itemId&&!student}
                onClick={()=>{if(!edit&&!busy)activate(i.itemId)}}>
                {i.pageBreak&&n>0&&<div className={css.divider}>分页</div>}
                {(!student||!privateItemText(i))&&i.section&&body.items[n-1]?.section!==i.section&&<h3>{i.section}</h3>}
                {!student&&active===i.itemId&&!edit&&<ItemMenu index={n} total={body.items.length} act={a=>performItem(i,n,a)}/>}
                {edit?.item.itemId===i.itemId?editor:<PaperBlock approved={!!saved?.paperId} item={i} previous={body.items[n-1]} position={n+1} student={student} sources={sources}/>}
                {!student&&edit?.item.itemId!==i.itemId&&<div className={css.source}>{reviewLabel(i,sources)}</div>}
                {!student&&!!saved&&changed.has(i.itemId)&&!dirty&&<small className={css.editStamp}>{saved.author==="agent"?"助教":"教师"}修订 · r{saved.revision}</small>}
                {!student&&issues[n]?.blockers.map(t=><p key={t} role="alert">{t}</p>)}
              </div>)}
              {edit?.fresh&&editor}
            </div>
          </div>
        </div>
        {tab&&sidebar}
      </div>
    </div>}
  </dialog>;
}
