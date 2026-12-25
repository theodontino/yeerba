"use client";

import {useEffect,useRef,useState} from "react";
import {ArrowLeft,Download,RefreshCw,ScanLine} from "lucide-react";
import {AgentHandoff} from "@/features/system/AgentHandoff";
import {downloadFile,requestJson} from "@/lib/api-client";
import type {SheetDesk,Setup,PageView,TeacherSheetOp,Mark} from "@/lib/contracts/grading";
import css from "./SheetPanel.module.css";

const api="/api/questions/grading";
const statusText={ready:"可确认",review:"待处理",missing:"未交",confirmed:"已确认"};
const img=(id:string,page:string)=>api+"?batchId="+encodeURIComponent(id)+"&pageId="+encodeURIComponent(page);
type Save=(p:TeacherSheetOp)=>Promise<void>;
function FixPage({desk,row,save,busy,change}:{desk:SheetDesk;row:PageView;save:Save;busy:boolean;change:()=>void}){
  const [token,setToken]=useState(row.token??"");
  const [page,setPage]=useState(row.page??1);
  const [marks,setMarks]=useState<Mark[]>(row.marks);
  const [studentId,setStudent]=useState("");
  const [name,setName]=useState(row.name??""),[number,setNumber]=useState(row.number??"");
  const [zoom,setZoom]=useState(false);
  const card=desk.roster.find(c=>c.token===token);
  const boxes=desk.layout[page-1];
  const base={batchId:desk.id,expectedRevision:desk.revision};
  const data=boxes.map(b=>marks.find(m=>m.no===b.no)??{no:b.no,answer:"",score:null,reason:"",uncertain:true,assistance:"unknown"} as Mark);
  function update(no:number,fields:Partial<Mark>){
    change();
    setMarks(data.map(m=>m.no===no?{...m,...fields,parts:undefined}:m));
  }
  return <div className={css.review}>
    <div className={css.scan}>
      <button aria-label="放大或还原扫描件" onClick={()=>setZoom(!zoom)} style={{width:zoom?"170%":"100%"}}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={img(desk.id,row.id)} alt={"扫描件第 "+row.filePage+" 页"}/>
      </button>
    </div>
    <section className={css.detail}>
      <div className={css.row}><b>{row.confirmed?"已确认":row.ignored?"已排除":"核对答题卡"}</b>
        <small>{row.edited?"教师改过":row.agent?"助教已交回":"本机识别"} · 第 {row.filePage} 个扫描页</small>
        {!row.confirmed&&<button disabled={busy} onClick={()=>save({...base,action:"ignore",pageId:row.id,ignore:!row.ignored})}>{row.ignored?"恢复本页":"排除本页"}</button>}
      </div>
      {row.issue&&<p className={css.warn}>{row.issue}</p>}
      {!row.ignored&&<>
        <div className={css.row}><label>卡号<select value={token} disabled={busy||row.confirmed} onChange={e=>{change();setToken(e.target.value)}}>
          <option value="">请认领</option>{desk.roster.map(c=><option key={c.token} value={c.token}>{c.name} · {c.token.slice(0,6)}</option>)}
        </select></label>
        <label>页码<select disabled={busy||row.confirmed} value={page} onChange={e=>{change();setPage(+e.target.value);setMarks([])}}>
          {desk.layout.map((_,i)=><option value={i+1} key={i}>{i+1}</option>)}
        </select></label></div>
        {card?.spare&&!card.studentId&&row.token===card.token&&<div className={css.claim}>
          <b>备用卡 · 核对手填信息</b>
          <p>同班已有学生请直接关联。新建档案会按填写的学号加入本班。</p>
          <div className={css.row}><select aria-label="关联在册学生" value={studentId} onChange={e=>setStudent(e.target.value)}>
            <option value="">选择在册学生</option>{desk.students.map(s=><option key={s.studentId} value={s.studentId}>{s.name} · {s.number}</option>)}
          </select><button disabled={busy||!studentId} onClick={()=>save({...base,action:"bind",token,studentId})}>关联此人</button></div>
          <div className={css.row}><input placeholder="姓名" aria-label="新生姓名" value={name} onChange={e=>setName(e.target.value)}/>
            <input placeholder="学号" aria-label="新生学号" value={number} onChange={e=>setNumber(e.target.value)}/>
            <button disabled={busy||!name.trim()||!number.trim()} onClick={()=>{if(window.confirm("确认把 "+name+"（"+number+"）登记到本班并认领此卡？"))void save({...base,action:"bind",token,register:{name,number}})}}>新建并关联</button>
          </div>
        </div>}
        {data.map(m=>{
          const q=desk.key[m.no-1];
          return <div className={css.mark} key={m.no}>
            <div className={css.row}><strong>第 {m.no} 题</strong>
              <small>{!row.edited&&row.local.includes(m.no)?"本机判分":m.uncertain?"待复核":""}</small>
              <label><input aria-label={"第 "+m.no+" 题得分"} type="number" step=".5" min="0" max={q.points} value={m.score??""} readOnly={row.confirmed}
                onChange={e=>update(m.no,{score:e.target.value===""?null:+e.target.value,uncertain:false})}/> / {q.points} 分</label></div>
            <details><summary>题目与参考答案</summary><div>{q.stem}</div><b>{q.answer||"原题无答案，请核实"}</b></details>
            <textarea aria-label={"第 "+m.no+" 题原答"} placeholder="保留原答，未作答填写空白" value={m.answer} readOnly={row.confirmed} onChange={e=>update(m.no,{answer:e.target.value})}/>
            <input aria-label={"第 "+m.no+" 题依据"} placeholder="给分依据" value={m.reason} readOnly={row.confirmed} onChange={e=>update(m.no,{reason:e.target.value})}/>
            {!row.confirmed&&<select aria-label={"第 "+m.no+" 题提示情况"} value={m.assistance} onChange={e=>update(m.no,{assistance:e.target.value as Mark["assistance"]})}>
              <option value="unknown">提示情况未知</option><option value="independent">独立作答</option><option value="prompted">接受过提示</option>
            </select>}
          </div>
        })}
        {!row.confirmed&&<button className={css.primary} disabled={busy||!token||data.some(m=>m.score===null)||row.issue.includes("卷号与本批不符")||row.issue.startsWith("已确认学生")}
          onClick={()=>save({...base,action:"edit",pageId:row.id,token,page,grading:{marks:data.map(m=>({...m,uncertain:false})),issue:""}})}>
          已逐题核对，保存本页</button>}
      </>}
    </section>
  </div>;
}

export function SheetPanel({paperId,title,back}:{paperId:string;title:string;back:()=>void}){
  const [setup,configure]=useState<Setup>(),[desk,show]=useState<SheetDesk>();
  const [classId,group]=useState(""),[sessionId,session]=useState(""),[spares,count]=useState(2);
  const [pageId,inspect]=useState(""),[error,report]=useState(""),[notice,say]=useState("");
  const [busy,block]=useState(false),[dirty,changed]=useState(false),[filter,setFilter]=useState("all");
  const secret=useRef<HTMLInputElement>(null),upload=useRef<HTMLInputElement>(null);
  const key=useRef("");
  const currentClass=setup?.classes.find(c=>c.id===classId);
  useEffect(()=>{
    const ctrl=new AbortController();
    requestJson<Setup>(api+"?paperId="+encodeURIComponent(paperId),{signal:ctrl.signal}).then(v=>{
      configure(v);group(v.classes[0]?.id??"");
      if(v.batches.length)return requestJson<SheetDesk>(api+"?batchId="+v.batches[0].id,{signal:ctrl.signal}).then(show);
    }).catch(e=>{if(!ctrl.signal.aborted)report(e.message)});
    return ()=>ctrl.abort();
  },[paperId]);
  function leave(){return !dirty||window.confirm("本页改分尚未保存，放弃这些更改？")}
  async function run(job:()=>Promise<void>){
    if(busy)return;
    block(true);report("");say("");
    try{await job()}catch(e){report(e instanceof Error?e.message:"操作失败，请刷新")}finally{block(false)}
  }
  async function load(id:string){
    const v=await requestJson<SheetDesk>(api+"?batchId="+encodeURIComponent(id));
    const meta=await requestJson<Setup>(api+"?paperId="+encodeURIComponent(paperId));
    configure(meta);show(v);changed(false);
  }
  const save:Save=async p=>{
    if(dirty&&p.action!=="edit"&&!leave())return;
    await run(async()=>{
      const v=await requestJson<{id:string}>(api,{method:"POST",headers:{"content-type":"application/json",
        ...((p.action==="bind"||p.action==="confirm"||("shared" in p&&p.shared))?{"x-st-teacher-confirmation":secret.current?.value??""}:{})},body:JSON.stringify(p)});
      if(p.action==="create"){key.current="";inspect("")}
      if(p.action==="confirm")inspect("");
      await load(v.id);
      say(({create:"已生成本批卡号，可下载打印。",edit:"本页已保存，核对完成后可整批确认。",ignore:"已更新本页。",bind:"已关联学生，保留原卡。",confirm:"成绩已确认。其余答卷未改动。",share:p.action==="share"&&p.shared?"本批已共享。":"已停止共享。"})[p.action]);
    });
  };
  async function intake(files:File[]){
    if(!desk||!files.length||!leave())return;
    await run(async()=>{
      let added=0,duplicates=0,errors=0;
      for(const file of files){
        const data=new FormData();data.append("file",file);data.append("batchId",desk.id);
        try{
          const out=await requestJson<{added:number;duplicates:number}>(api,{method:"POST",body:data});
          added+=out.added;duplicates+=out.duplicates;
        }catch(e){errors++;report(e instanceof Error?e.message:"文件读取失败")}
      }
      await load(desk.id);say("收到 "+added+" 页 · 重复 "+duplicates+" 页"+(errors?" · "+errors+" 份上传失败":""));
    });
  }
  const ready=desk?.students.filter(s=>s.state==="ready")??[];
  const active=desk?.pages.find(p=>p.id===pageId);
  const unknown=desk?.pages.filter(p=>!p.ignored&&!p.confirmed&&(p.issue.startsWith("已确认学生")||!desk.roster.find(c=>c.token===p.token)?.studentId))??[];
  const total=desk?.key.reduce((a,m)=>a+m.points,0)??0;
  const done=desk?.students.filter(s=>s.state==="confirmed")??[];
  const btn=(p:PageView)=> <button key={p.id} onClick={()=>{if(leave()){inspect(p.id);changed(false)}}}>
    {p.page?"第 "+p.page+" 页":"核对扫描件"}{p.issue?" · "+p.issue:""}</button>;
  return <div className={css.panel}>
    <header><button onClick={()=>{if(leave())back()}} disabled={busy}><ArrowLeft size={15}/>试卷</button>
      <strong>{title} · 答题卡与批改</strong>
      <input type="password" aria-label="批改教师凭据" autoComplete="off" placeholder="共享、建档或确认时填教师凭据" ref={secret}/>
    </header>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <div className={css.body}>
      <div className={css.list}>
        <details open={!desk}><summary>新建收卷批次</summary>
          <div className={css.row}>
            <label>班级<select value={classId} onChange={e=>{group(e.target.value);session("");key.current=""}}>{setup?.classes.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
            <label>课次<select value={sessionId} onChange={e=>{session(e.target.value);key.current=""}}><option value="">独立练习</option>{currentClass?.sessions.map(s=><option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
            <label>备用卡<input value={spares} type="number" min={0} max={40} onChange={e=>{count(+e.target.value);key.current=""}}/></label>
            <button className={css.primary} disabled={!classId||busy} onClick={()=>save({action:"create",paperId,classId,sessionId:sessionId||undefined,spares,requestKey:key.current||=crypto.randomUUID(),shared:false})}>生成全班答题卡</button>
          </div>
          <p>每人在每页都有专属码。备用卡一人一套，请填写姓名、学号，不要复印同一套分发。</p>
        </details>
        {desk&&<>
          <div className={css.row}>
            <select aria-label="收卷批次" disabled={busy} value={desk.id} onChange={e=>{const id=e.target.value;if(leave())void run(async()=>{inspect("");await load(id)})}}>
              {setup?.batches.map(b=><option key={b.id} value={b.id}>{b.className} · {b.code}</option>)}
            </select>
            <button disabled={busy} onClick={()=>{if(leave())void run(()=>load(desk.id))}}><RefreshCw size={14}/>刷新</button>
            <button className={css.primary} disabled={busy} onClick={()=>run(()=>downloadFile(api+"?batchId="+desk.id+"&pdf=1",title+"-"+desk.code+"-答题卡.pdf"))}><Download size={15}/>答题卡 PDF</button>
          </div>
          <details><summary>{desk.roster.length} 套 · 每套 {desk.layout.length} 页 · 按人补打</summary>
            <div className={css.row}>{desk.roster.map((r,i)=><button disabled={busy} key={r.token} onClick={()=>run(()=>downloadFile(api+"?batchId="+desk.id+"&pdf=1&from="+i+"&count=1",desk.code+"-"+r.token.slice(0,6)+".pdf"))}>{r.name} · {r.token.slice(0,6)}</button>)}</div>
          </details>
          <input ref={upload} type="file" multiple hidden accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" onChange={e=>{void intake(Array.from(e.target.files??[]));e.target.value=""}}/>
          <button className={css.drop} disabled={busy} onClick={()=>upload.current?.click()} onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();void intake(Array.from(e.dataTransfer.files))}}>
            <ScanLine size={24}/><strong>{busy?"处理中…":"拖入 iPhone 多页扫描 PDF 或照片"}</strong><small>保留四角和二维码。可分批提交，每份不超过 64 MB。</small>
          </button>
          <div className={css.row}><button disabled={busy} onClick={()=>save({action:"share",batchId:desk.id,expectedRevision:desk.revision,shared:!desk.shared})}>{desk.shared?"停止共享给助教":"交给助教批改"}</button>
            <small>{desk.shared?"已共享，助教交回后点刷新":"仅本机"}</small></div>
          {desk.shared&&<AgentHandoff label="复制批改任务" task={"请批改叶儿粑批次 "+desk.id+"（卷号 "+desk.code+"）。有随附的作答扫描件时只交到此批次。先读 grade_papers 的评分依据，逐页查看待判题框，交回建议。多涂、模糊和存疑项留给我。不要确认或覆盖手改。"}/>}
          <p>共享后，已接入的 Agent 可读评分依据、待判题框、备用卡手填栏和已确认结果。资料可能进入外部模型。</p>
          <div className={css.row}><b>收到 {desk.progress.receivedPages} 页</b><span>可确认 {desk.progress.ready} 人</span><span>已确认 {desk.progress.confirmed} 人</span>
            <button disabled={busy||!ready.length} className={css.primary} onClick={()=>save({action:"confirm",batchId:desk.id,expectedRevision:desk.revision,students:ready.map(s=>s.studentId)})}>整批确认 {ready.length} 人</button></div>
          <div className={css.row} aria-label="收卷核对">
            <span>未交 {desk.progress.missing} 人</span><span>缺页 {desk.progress.incomplete} 人</span>
            <span>重复页 {desk.progress.duplicates} 人</span><span>待认领 {desk.progress.unclaimedPages} 页</span>
          </div>
          {unknown.length>0&&<div className={css.warn}><strong>异常页与待认领</strong>{unknown.map(p=><div key={p.id}>{desk.roster.find(r=>r.token===p.token)?.name}　{p.name} {btn(p)}</div>)}</div>}
          <div className={css.row}>{["all","review","missing","ready","confirmed"].map(f=><button aria-pressed={filter===f} key={f} onClick={()=>setFilter(f)}>
            {f==="all"?"全部":statusText[f as keyof typeof statusText]} {desk.students.filter(s=>s.state===f||f==="all").length}</button>)}</div>
          {desk.students.filter(s=>filter==="all"||s.state===filter).map(s=><div className={css.student} key={s.studentId}>
            <div className={css.row}><b>{s.name}</b><small>{s.number}</small>
              <span>{statusText[s.state]}</span><strong>{s.score===null?"—":s.score+" / "+total}</strong></div>
            {!!s.reasons.length&&<small>{s.reasons.join(" · ")}</small>}
            <div className={css.row}>{s.pageIds.map(id=>btn(desk.pages.find(p=>p.id===id)!))}</div>
          </div>)}
          {desk.pages.some(p=>p.ignored)&&<details><summary>已排除的页面</summary>{desk.pages.filter(p=>p.ignored).map(btn)}</details>}
        </>}
      </div>
      {desk&&active?<FixPage key={active.id+":"+desk.revision} row={active} desk={desk} busy={busy} save={save} change={()=>changed(true)}/>:<div className={css.empty}>
        <ScanLine size={35}/><b>先认卷，再批改</b><p>扫描件按卷号、学生和页码归位。单选题在本机读卡，手写内容交给助教。缺页和疑点保留待核。</p>
        {!!done.length&&desk&&<section><b>已确认的逐题得分 · {done.length} 人</b>
          {desk.key.map(q=><div className={css.stat} key={q.no}>第 {q.no} 题 <strong>{(done.reduce((n,s)=>n+(s.marks.find(m=>m.no===q.no)?.score??0),0)/done.length).toFixed(1)} / {q.points}</strong></div>)}</section>}
      </div>}
    </div>
  </div>
}
