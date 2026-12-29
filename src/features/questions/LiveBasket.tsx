"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {ArrowDown,ArrowUp,BookOpen,ChevronRight,Layers,Plus,Search,ShoppingBasket,Trash2,X} from "lucide-react";
import type {PickRequest,PickRow,Tray,TrayAction} from "@/lib/contracts/live-basket";
import type {SharedTaskTarget} from "@/lib/contracts/material-review";
import {requestJson} from "@/lib/api-client";
import {imageRefs} from "@/lib/question-bank/paper-images";
import {QuestionAssetImage} from "./QuestionContent";
import {TextBlock} from "./PaperItemEditor";
import type {PickedPaperQuestion} from "./IndependentPaperPanel";
import css from "./LiveBasket.module.css";
const api="/api/questions/paper-assets";
const primary=(r:{questionId:string})=>JSON.stringify([r.questionId,""]);
type Mutation=Omit<TrayAction,"requestKey"|"expectedRevision">;
type Result={basket:Tray;draftId?:string};
type Hit={target:SharedTaskTarget;origin:string;title:string;quote:string;teacherPath?:string;matchReasons?:string[];review:string[];kind?:string;questionId?:string;versionId?:string;description?:string};
type Found={items:Hit[];matches:number;nextOffset:number|null;revision:string};
const initial:Tray={revision:0,items:[],recommended:[],shared:false,title:"化学专项练习"};
export function useTray(){
 const [tray,show]=useState(initial),[error,tell]=useState(""),[busy,setBusy]=useState(false);
 const state=useRef(initial),pending=useRef(false);
 const refresh=useCallback(async()=>{
   try{
    const x=await requestJson<Tray>(api+"?tray=1");
    if(!pending.current&&x.revision>=state.current.revision){state.current=x;show(x)}
   }catch(e){tell((e as Error).message)}
 },[]);
 useEffect(()=>{
   const reload=()=>void refresh();
   const t=setTimeout(reload,0);
   window.addEventListener("focus",reload);
   return()=>{clearTimeout(t);window.removeEventListener("focus",reload)};
 },[refresh]);
 const change=useCallback(async(action:Mutation)=>{
   if(pending.current){tell("正在保存前一步，请稍后重试");return}
   pending.current=true;setBusy(true);tell("");
   const payload={...action,expectedRevision:state.current.revision,requestKey:crypto.randomUUID()};
   try{
     if(action.action==="share")show({...state.current,shared:!!action.shared});
     const result=await requestJson<Result>(api,{method:"POST",headers:{"Content-Type":"application/json"},
       body:JSON.stringify({action:"tray",payload:payload})});
     state.current=result.basket;show(result.basket);return result;
   }catch(e){
     pending.current=false;await refresh();
     if(action.action==="generate"&&state.current.generated&&state.current.revision===payload.expectedRevision+1){
       // A lost response must not generate a second paper or open somebody else's.
       try{
         const replay=await requestJson<Result>(api,{method:"POST",headers:{"Content-Type":"application/json"},
           body:JSON.stringify({action:"tray",payload})});
         state.current=replay.basket;show(replay.basket);return replay;
       }catch{ /* Report the original error below. */ }
     }
     tell((e as Error).message);
   }
   finally{pending.current=false;setBusy(false)}
 },[refresh]);
 const picked:PickedPaperQuestion[]=tray.items.filter(p=>!p.candidateRef&&!p.part);
 const setPicked=useCallback((action:PickedPaperQuestion[]|((items:PickedPaperQuestion[])=>PickedPaperQuestion[]))=>{
   const tray=state.current;
   const picked=tray.items.filter(p=>!p.candidateRef&&!p.part);
   const rows=typeof action==="function"?action(picked):action;
   const keep=new Set(rows.map(x=>x.questionId)); const old=new Map(picked.map(p=>[p.questionId,p]));
   const picks=rows.filter(x=>!old.has(x.questionId)).map(({questionId,versionId})=>({questionId,versionId}));
   const mixed=tray.items.some(p=>p.candidateRef||p.part);
   const order=mixed?[...tray.items.filter(v=>v.candidateRef||v.part||keep.has(v.questionId)).map(v=>v.key),...picks.map(primary)]:rows.map(primary);
   if(!picks.length&&order.length===tray.items.length&&order.every((key,i)=>tray.items[i].key===key))return;
   void change({action:"arrange",order,picks});
 },[change]);
 return {tray,busy,error,refresh,change,picked,setPicked};
}
type Hook=ReturnType<typeof useTray>;
const keyFor=(p:PickRequest)=>JSON.stringify([p.target?.materialId,p.target?.recordId??p.target?.no,p.excerpt?p.target?.part:""]);
export function TrayTools({store,show,generate,start,closed}:{store:Hook;show:boolean;generate:(id:string)=>void;start:()=>void;closed:()=>void}){
 const {tray,busy,error,change}=store;
 const modal=useRef<HTMLDialogElement>(null);
 const [title,name]=useState(""),[clear,clears]=useState(true),[keyword,search]=useState("");
 const [found,results]=useState<Found>(),[finding,wait]=useState(false),[notice,msg]=useState(""),[offset,page]=useState(0);
 const [filter,filterBy]=useState(""),[selected,select]=useState<string[]>([]);
 const [history,compare]=useState(false);
 const rows=tray.items,order=rows.map(x=>x.key);
 const list=rows.filter(x=>!filter||[x.type,x.topic,x.difficulty].map(v=>v||"未标注").includes(filter));
 const chosen=selected.filter(k=>order.includes(k));
 const titleValue=title.trim()||tray.title;
 const move=(i:number,by:number)=>{
  const next=[...order];next.splice(i+by,0,next.splice(i,1)[0]);void change({action:"arrange",order:next});
 };
 async function add(picks:PickRequest[]){
   const res=await change({action:"add",picks});if(res)msg("新增 "+(res.basket.items.length-rows.length)+" 题，已跳过篮中重复项。");
 }
 async function find(skip=0,term=keyword){
   if(!term.trim())return;
   wait(true);msg("");
   try{
    const res=await requestJson<Found>(api+"?"+new URLSearchParams({find:term.trim(),offset:String(skip),...(skip&&found?{rev:found.revision}:{})}));
    results(res);page(skip)
   }catch(e){msg((e as Error).message)}finally{wait(false)}
 }
 async function build(){
  const res=await change({action:"generate",title:titleValue,clear});
  if(res?.draftId){modal.current?.close();name("");generate(res.draftId)}
 }
 function open(){start();void store.refresh();modal.current?.showModal()}
 useEffect(()=>{if(show&&!modal.current?.open)modal.current?.showModal()},[show]);
 function remove(keys:string[]){void change({action:"arrange",order:order.filter(k=>!keys.includes(k))});select([])}
 const pick=(h:Hit,excerpt=false)=>({target:h.target,excerpt});
 const already=(h:Hit)=>rows.some(r=>h.origin==="bank"?r.questionId===h.questionId&&!r.part:r.key===keyFor(pick(h)));
 const badge=(x:PickRow)=>x.candidateRef?"待核候选":"题库原题";
 return <>
  <button type="button" className={css.open} onClick={open}><ShoppingBasket size={16}/>试题篮 <b>{rows.length}</b></button>
  {error&&<span role="alert" className={css.warn}>{error}</span>}
  <dialog ref={modal} className={css.sheet} aria-label="常驻试题篮" onClose={()=>{
    closed();const u=new URL(location.href);if(u.searchParams.has("tray")){u.searchParams.delete("tray");window.history.replaceState(null,"",u)}
  }}>
   <div className={css.layout}>
    <header className={css.head}>
      <div><small>叶儿粑　/　选题与组卷</small><h2>试题篮 <span>{rows.length}</span></h2></div>
      <div className={css.row}>
       <label><input type="checkbox" checked={tray.shared} disabled={!rows.length||busy} onChange={e=>void change({action:"share",shared:e.target.checked})}/> 允许助教接续</label>
       <button onClick={()=>void store.refresh()}>刷新</button>
       <button aria-label="关闭试题篮" onClick={()=>modal.current?.close()}><X size={18}/></button>
      </div>
    </header>
    <div className={css.body}>
     <div className={css.main}>
      <div className={css.row}>
       <input className={css.search} value={keyword} placeholder="例如：陌生氧还 离子方程式 ?酸性 -电极" aria-label="检索全部题源" onChange={e=>{search(e.target.value);results(undefined);page(0)}} onKeyDown={e=>{if(e.key==="Enter")void find()}}/>
       <button className={css.cta} disabled={finding||!keyword.trim()} onClick={()=>void find()}><Search size={15}/>{finding?"检索中":"全库查题"}</button>
       {found&&<button onClick={()=>{results(undefined);msg("")}}>回到篮中</button>}
      </div>
      <small>空格表示同时满足，? 表示优先，- 表示排除，| 表示任选其一。可加“排序”或“选项”区分练习方式。</small>
      <div role="status" className={error?css.warn:css.note}>{error||notice}</div>
      {found?<><div className={css.row}><b>命中 {found.matches} 个设问</b>
       <button disabled={!offset||finding} onClick={()=>void find(Math.max(0,offset-20))}>上一页</button>
       <button disabled={found.nextOffset==null||finding} onClick={()=>void find(found.nextOffset??0)}>下一页</button>
       <button disabled={busy||!found.items.length} onClick={()=>void add([...new Map(found.items.map(t=>[t.questionId||keyFor(pick(t)),pick(t)])).values()])}>本页整题入篮</button></div>
       {found.items.map((q,i)=><article className={css.card} key={i}>
        <small>{q.origin==="bank"?"正式题":q.origin==="inbox"?"旧收件箱":"待核候选"} · {q.title} · 第 {q.target.no} 题 {q.target.part}</small>
        <TextBlock text={q.quote}/>{!!q.matchReasons?.length&&<small>{q.matchReasons.join("　")}</small>}{q.description&&<p>{q.description}</p>}
        <div className={css.row}><button disabled={busy||already(q)} onClick={()=>void add([pick(q)])}><Plus size={14}/>{already(q)?"已在篮中":"整题入篮"}</button>
         {q.teacherPath&&<a href={q.teacherPath} target="_blank" rel="noopener noreferrer">核对原题</a>}
         {q.target.part&&<button disabled={busy} onClick={()=>void add([pick(q,true)])}>摘取 {q.target.part}</button>}</div>
        <small className={css.warn}>{q.review.join(" · ")}</small>
       </article>)}</>:<>
       <div className={css.row}>
        <button onClick={()=>{filterBy("");compare(false)}}>全部 {rows.length}</button>
        <button disabled={!list.length} onClick={()=>select(list.map(x=>x.key))}>选中当前组</button>
        <button disabled={!chosen.length||busy} onClick={()=>remove(chosen)}>移出已选 {chosen.length||""}</button>
        {tray.recommended.length>0&&<button onClick={()=>compare(!history)}>查看最初推荐</button>}
        <button disabled={(!rows.length&&!tray.recommended.length)||busy} onClick={()=>{if(window.confirm("清空试题篮和本次推荐记录？可在空篮恢复上次清单。"))void change({action:"reset"})}}>全部清空</button>
       </div>
       {history&&<div className={css.card}>
        <small>只记录本次选择，随共享题集交给助教。可输入、口述或选一个短标签，也可以留空。</small>
        <datalist id="pick-note"><option value="适合热身"/><option value="保留作变式"/><option value="设问重复"/><option value="超出进度"/></datalist>
        {tray.recommended.map((x,i)=><form key={x.key} onSubmit={e=>{
          e.preventDefault();
          const note=String(new FormData(e.currentTarget).get("note")??"");
          void change({action:"decision",decision:{key:x.key,note}}).then(r=>{if(r)msg("已更新第 "+(i+1)+" 条推荐的取舍记录")});
        }}>
         <p>{i+1}. {x.stem.slice(0,48)}　{rows.some(r=>r.key===x.key&&r.versionId===x.versionId)?"保留":"未选"}</p>
         <div className={css.row}>
          <input key={x.decisionNote??""} className={css.search} aria-label={"第"+(i+1)+"条取舍理由"} name="note" list="pick-note" maxLength={180} placeholder="本次取舍理由（可选）" defaultValue={x.decisionNote}/>
          <button type="submit" disabled={busy}>保存理由</button>
         </div>
        </form>)}
       </div>}
       {!rows.length&&<div className={css.empty}><Layers size={35}/><h3>从题库或助教推荐开始选题</h3>
        <p>这里会保存你挑选的题，生成后可在「我的题集」中继续编辑。</p>
        {tray.canRestore&&<button onClick={()=>void change({action:"restore"})}>恢复上一篮</button>}</div>}
       {list.map(x=>{
        const i=order.indexOf(x.key);
        return <article key={x.key} className={css.card}>
         <div className={css.row}><label><input type="checkbox" checked={chosen.includes(x.key)} onChange={e=>select(e.target.checked?[...chosen,x.key]:chosen.filter(i=>i!==x.key))}/> <b>{i+1}. {x.type}</b></label>
          <small>{badge(x)} {x.part}</small><span className={css.space}/>
          <button disabled={!i||busy} onClick={()=>move(i,-1)} aria-label={"上移第"+(i+1)+"题"}><ArrowUp size={14}/></button>
          <button disabled={i===rows.length-1||busy} onClick={()=>move(i,1)} aria-label={"下移第"+(i+1)+"题"}><ArrowDown size={14}/></button>
          <button disabled={busy} onClick={()=>remove([x.key])} aria-label={"移出第"+(i+1)+"题"}><Trash2 size={14}/></button>
         </div>
         <TextBlock text={x.stem} allowed={x.images}/>
         {x.options.map((o,j)=><TextBlock text={o} key={j} allowed={x.images}/>)}
         {x.images.filter(id=>!imageRefs([x.stem,...x.options].join("\n")).includes(id)).map(id=><QuestionAssetImage key={id} id={id} alt="题图" unverified/>)}
         {x.reason&&<p className={css.why}>助教建议　{x.reason}</p>}
         {x.title&&<small>检索简述　{x.title}</small>}
         {x.warning&&<small className={css.warn}>{x.warning}</small>}
         <details><summary>答案与解析</summary><TextBlock text={x.answer||"答案暂缺"}/><TextBlock text={x.analysis}/></details>
         <div className={css.row}>
          <a href={x.href} target="_blank" rel="noreferrer"><BookOpen size={14}/> {x.location}</a>
          <button onClick={()=>{const term=x.topic||x.type;search(term);void find(0,term)}}>找相似题</button>
         </div>
        </article>
       })}
      </>}
     </div>
     <aside className={css.side}>
      <label>题集名称<input className={css.name} value={title} placeholder={tray.title} onChange={e=>name(e.target.value)} maxLength={200}/></label>
      {(["type","topic","difficulty"] as const).map((k,j)=><section key={k}><b>{["题型","知识点","难度"][j]}</b>
        <div className={css.tags}>{[...new Set(rows.map(r=>r[k]||"未标注"))].map(t=><button key={t} aria-pressed={filter===t} onClick={()=>{filterBy(filter===t?"":t);results(undefined)}}>{t} <b>{rows.filter(r=>(r[k]||"未标注")===t).length}</b></button>)}</div></section>)}
      <div className={css.bottom}>
       <label><input type="checkbox" checked={clear} onChange={e=>clears(e.target.checked)}/> 生成时清空试题篮</label>
       <button className={css.cta} disabled={!rows.length||busy} onClick={()=>void build()}>生成题集 · {rows.length} 题 <ChevronRight size={16}/></button>
       <small>生成后在「我的题集」中继续改题、出卷。</small>
      </div>
     </aside>
    </div>
   </div>
  </dialog>
 </>
}
