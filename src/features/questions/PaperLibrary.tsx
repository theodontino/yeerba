"use client";
import ExamResearch from "./ExamResearch";
import {useTray,TrayTools} from "./LiveBasket";
import {TagReview} from "./TagReview";
import {BankPlanning} from "./BankPlanning";
import {TeachingDocuments} from "@/features/teaching/TeachingDocuments";

import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, FilePlus2, FileText, ListChecks, Pencil, Plus, Search, ShoppingBasket, Upload, X } from "lucide-react";
import { requestJson } from "@/lib/api-client";
import { initialPaperCatalogFilter, PaperCatalogFilterSchema, type CatalogItemStatus, type PaperCatalogFilter, type PaperCatalogSummary } from "@/lib/contracts/paper-catalog";
import type { PrerequisiteVerificationTier, SemanticIRResult } from "@/lib/question-bank/semantic-ir";
import IndependentPaperPanel, { type PickedPaperQuestion } from "./IndependentPaperPanel";
import PaperEditor from "./PaperEditor";
import PaperCatalogControls, { KnowledgeTree, catalogReasons, leafTag, sourceScopeLabel } from "./PaperCatalogControls";
import PaperCatalogOverview, { PaperCatalogMetrics } from "./PaperCatalogOverview";
import QuestionAreaHeader, { type QuestionAreaView } from "./QuestionAreaHeader";
import { questionAssetUrl as asset, PromptContent, QuestionAssetImage, QuestionContent, TextBlock } from "./QuestionContent";
import { QuestionVerification } from "./QuestionVerification";
import { QuestionEvidenceDrawer } from "./QuestionEvidenceDrawer";
import WcgPaperPicker from "./WcgPaperPicker";
import QuestionIntakeReview from "./QuestionIntakeReview";
import { linkedTask } from "@/lib/question-bank/candidate-link";
import {IntakeBatchReceipt} from "./IntakeBatchReceipt";
import {NetworkFilters,EditLinks,toggleTerm} from "./QuestionNetwork";
import type {Term} from "@/lib/contracts/question-network";
import styles from "./QuestionArea.module.css";

type Annotation = { id: string; dimension: string; tag: string; description: string | null; evidence: string | null; source: string };
type Item = {
  id: string;
  title?: string;
  sourceKind?:string; origin?:string; materialId?:string; reviewState?:string;
  pdf?:boolean; processed?:boolean; candidates?:number; saved?:number;
  paired?:string|null;sharedWithAgent?:boolean;agentCanSearch?:boolean;pendingSelection?:boolean;captured?:number;
  no?: string;
  version?: string;
  versionNumber?: number;
  revision?: number;
  raw?: string;
  shared?: string | null;
  stem?: string;
  options?: string[];
  answer?: string | null;
  analysis?: string | null;
  fileAssetId?: string | null;
  pageCount?: number | null;
  pageStart?: number | null;
  pageEnd?: number | null;
  images?: { id: string }[];
  issues?: string[];
  annotations?: Annotation[];
  catalog?: CatalogItemStatus;
  semantic?: Pick<SemanticIRResult, "blocks" | "contentGaps">;
  display?: import("@/lib/question-bank/paper-images").BoundContent;
  verificationTier?: PrerequisiteVerificationTier;
};
type Result = { counts: number[]; total: number; items: Item[]; summary?: PaperCatalogSummary };
type RequestState = { key: string; result: Result; error?: undefined } | { key: string; result?: undefined; error: string };
type LibraryView = Exclude<QuestionAreaView, "matrix">;
type MaintenanceView = "pending" | "materials";
const api = "/api/questions/library";
const pageSize = 30;
const issueLabels: Record<string, string> = {
  FORMULA_PLACEHOLDER: "公式缺失", MISSING_ANSWER: "缺答案", IMAGE_REFS_MISMATCH: "图文不一致",
  IMAGE_RAW_ONLY_REF: "原文另有配图", SPLIT_NOT_DONE: "拆题未完成", ANSWER_MISSING_UNKNOWN_DOC: "来源待确认", ANALYSIS_MISSING_UNKNOWN_DOC: "缺解析",
};
const tierLabels: Record<PrerequisiteVerificationTier, string> = { unverified: "先备待核实", ai_checked: "AI 已检查先备", teacher_verified: "教师已核实先备" };

function libraryLocation(params: URLSearchParams) {
  let initialScope = initialPaperCatalogFilter;
  try {
    const value = params.get("filters");
    const scope = PaperCatalogFilterSchema.safeParse(value ? JSON.parse(value) : {
      capabilityTags: params.getAll("capability").filter(Boolean),
      searchText: params.get("q") ?? "",
    });
    if (scope.success) initialScope = scope.data;
  } catch {
    // A malformed bookmarked filter falls back to the default catalog view.
  }
  const rawView = params.get("view");
  const view: LibraryView = rawView === "assets" || rawView === "maintenance" || rawView === "exams" ? rawView : "browse";
  const matrixQuery = params.get("matrix");
  const offset = Number(params.get("offset"));
  return {
    initialScope,
    view,
    material: params.get("material"),
    check: linkedTask(params),
    materials:params.get("tab")==="materials"||!!params.get("material"),
    materialSearch:params.get("materialSearch")??"",
    requestedBasket: params.get("basketRevisionId") ?? "",
    requestedPaper: params.get("paperRevisionId") ?? "",
    matrixHref: matrixQuery ? `/questions?${new URLSearchParams(matrixQuery)}` : "/questions",
    offset: Number.isSafeInteger(offset) && offset > 0 && offset % pageSize === 0 ? offset : 0,
  };
}

function QuestionCard({ basket,onTag,onSimilar,refresh,item, pickedVersion, onToggle, onEvidence, onEdit, onConfirmTag, onVerified, busy }: {
  basket:PickedPaperQuestion[];onTag:(t:Term)=>void;onSimilar:()=>void;refresh:()=>void;
  item: Item;
  pickedVersion: string | undefined;
  onToggle: () => void;
  onEvidence: () => void;
  onEdit: () => void;
  onConfirmTag: (id: string, secret: string) => void;
  onVerified: () => void;
  busy: boolean;
}) {
  const status = item.catalog;
  const annotations = item.annotations ?? [];
  const printConcerns = status?.reasons.filter(code=>[
    "missing_diagram_asset","unsafe_student_text","empty_option","option_layout",
    "check_question_boundaries","check_notation","check_answer_source","source_visual","repeated_text","unreadable_diagram",
    "unresolved_formula","unsafe_asset",
  ].includes(code)) ?? [];
  const pageLabel = item.pdf && item.pageStart ? "第 "+item.pageStart+
    (item.pageEnd && item.pageEnd!==item.pageStart ? "–"+item.pageEnd : "")+" 页" : "原件";
  const ordinaryTags = annotations.filter((row) => !["image_semantics","prerequisite_check"].includes(row.dimension));
  const confirmable = ordinaryTags.filter(tag => tag.source === "ai");
  const credential = useRef<HTMLInputElement>(null);
  const stemBlocks = item.semantic?.blocks.filter((block) => block.kind === "image_ref" ? (status?.promptImages?.includes(block.assetId) ?? true) : ["shared_stem", "stem", "options"].includes(block.sourcePart));
  const promptGaps = (item.semantic?.contentGaps ?? []).filter(gap => {
    if (!status || !["unverified_critical_diagram","missing_diagram_asset","unreadable_diagram","missing_display_derivative"].includes(gap)) return true;
    if (gap === "missing_display_derivative") return stemBlocks?.some(b=>b.kind==="image_ref" && b.displayDerivativeStatus==="missing");
    return status.reasons.includes(gap);
  });
  const answerBlocks = item.semantic?.blocks.filter((block) => block.kind === "image_ref" ? status?.answerImages?.includes(block.assetId) : ["answer", "analysis"].includes(block.sourcePart));
  return <article className={styles.question} data-question-id={item.id} data-version-id={item.version}>
    <header className={styles.questionTop}>
      <div className={styles.questionSource} title={item.title ?? "手动录入"}>
        <FileText size={13} aria-hidden="true" /><span>{item.title ?? "手动录入"}{item.no ? ` · 第 ${item.no} 题` : ""}</span>
        {item.versionNumber !== undefined && <span className={styles.tag}>v{item.versionNumber}</span>}
      </div>
      {item.reviewState==="unreviewed"&&<span className={styles.tag}>使用时核验</span>}
      {status && <span className={styles.state} data-tone={status.usable ? "ready" : "pending"} title={status.reasons.map((reason) => catalogReasons[reason] ?? reason).join(" · ") || "当前教学范围可用"}>
        {status.usable && <CircleCheck size={12} aria-hidden="true" />}{status.usable ? "范围可用" : status.reviewable ? printConcerns.length ? "需核原页" : "可组卷 · 出卷时核对" : "需先修正"}
      </span>}
    </header>
    <div className={styles.questionBody}>
      <div className={styles.paperText}>
        {stemBlocks?.length ? <QuestionContent catalog options={item.display?.options} ir={{ blocks: stemBlocks, contentGaps: promptGaps }} />
          : <p>{item.version ? "当前版本缺少可显示题面" : "暂无题面版本"}</p>}
      </div>
      {printConcerns.length > 0 && <div className={styles.gold} role="note">
        {printConcerns.map(code=>catalogReasons[code]).join(" · ")}
        {item.fileAssetId && <a href={asset(item.fileAssetId,item.materialId??item.id)+(item.pdf && item.pageStart ? "#page="+item.pageStart : "")}
          className={styles.quiet} target="_blank" rel="noreferrer">核对{pageLabel} ↗</a>}
        {item.reviewState==="unreviewed" && item.origin==="sheet" && item.materialId &&
          <button className={styles.quiet} type="button" onClick={onEdit}>对照原题修订</button>}
      </div>}
      {ordinaryTags.length > 0 && <div className={`${styles.tagList} ${styles.bodyTags}`}>
        {ordinaryTags.map((tag) => <button type="button" onClick={()=>onTag(tag)} className={styles.tag} key={tag.id} data-type={tag.dimension} title={`${tag.tag} · ${tag.source === "teacher" ? "教师确认" : tag.source === "ai" ? "AI 候选" : "课堂标注"}`}>
          {tag.source === "teacher" && <Check size={10} aria-hidden="true" />}{leafTag(tag.tag)}
        </button>)}

      </div>}
    </div>
    <div className={styles.questionDrawer}>
      <details>
        <summary className={styles.quiet}><ChevronRight size={13} aria-hidden="true" />答案、解析与教学信息</summary>
        <div className={styles.paperText}>
          {answerBlocks?.length ? <QuestionContent catalog ir={{ blocks: answerBlocks, contentGaps: [] }} /> : <p className={styles.muted}>答案及解析待补</p>}
          {answerBlocks?.length && !item.analysis?.trim() ? <p className={styles.muted}>解析待补</p> : null}
        </div>
        {status && <dl className={styles.factGrid}>
          <dt>先备与图意</dt><dd>{item.verificationTier ? tierLabels[item.verificationTier] : "待核实"}{status.level ? ` · ${status.level}` : ""}</dd>
          {status.reasons.length > 0 && <><dt>组卷待办</dt><dd className={styles.gold}>{status.reasons.map((reason) => catalogReasons[reason] ?? reason).join("、")}</dd></>}
          <dt>已核实先备</dt><dd>{status.prerequisites.join("、") || "暂无标签"}</dd>
          <dt>来源许可</dt><dd>{status.sourceScopes.map(sourceScopeLabel).join("、") || "未登记"}</dd>
          <dt>实际使用</dt><dd>{status.actualUsage} 次 · {status.submitted} 次提交 · {status.graded} 次已评分</dd>
          <dt>已评分作答</dt><dd>独立正确 {status.independentCorrect}/{status.graded} · 提示后正确 {status.promptedCorrect}/{status.graded}</dd>
        </dl>}
        {confirmable.length > 0 && <label>标注确认凭据<input className={styles.field} type="password" required minLength={12} autoComplete="off" ref={credential} placeholder="仅用于下一次确认标注" /></label>}
        {annotations.length > 0 && <div className={styles.tagList}>{annotations.map((tag) => <span className={styles.tag} key={tag.id} data-type={tag.dimension} title={[tag.description, tag.evidence].filter(Boolean).join(" · ")}>
          {tag.tag} · {tag.source === "teacher" ? "教师确认" : tag.source === "ai" ? "AI 候选" : "课堂标注"}
          {confirmable.includes(tag) && <button type="button" className={styles.iconButton} aria-label={`确认标注 ${tag.tag}`} disabled={busy} onClick={() => {
            const input = credential.current;
            if (!input?.reportValidity()) return;
            onConfirmTag(tag.id, input.value);
            input.value = "";
          }}><Check size={12} aria-hidden="true" /></button>}
        </span>)}</div>}
        <div className={styles.buttonRow}>
          {item.fileAssetId && <a className={styles.quiet} href={asset(item.fileAssetId,item.materialId??item.id)} target="_blank" rel="noreferrer">查看原件</a>}
          <button type="button" className={styles.quiet} onClick={onEdit}><Pencil size={13} aria-hidden="true" />修订题目</button>
        </div>
      </details>
      {item.version && item.semantic && <QuestionVerification questionId={item.id} versionId={item.version}
        annotations={annotations} blocks={item.semantic.blocks} refresh={onVerified} />}
    </div>
    {item.version&&<EditLinks basket={basket} id={item.id} version={item.version} refresh={refresh}/>}
    <footer className={styles.questionFoot}>
      <button type="button" className={styles.quiet} onClick={onSimilar}>找相似题</button>
      <button type="button" className={styles.quiet} onClick={onEvidence}><ListChecks size={14} aria-hidden="true" />版本与作答证据</button>
      <button type="button" className={pickedVersion ? styles.button : styles.primary} disabled={busy||(!item.version && !pickedVersion)} aria-pressed={Boolean(pickedVersion)} onClick={onToggle}>
        {pickedVersion ? <Check size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}{pickedVersion && pickedVersion !== item.version ? "已选固定版本" : pickedVersion ? "已加入题篮" : "加入题篮"}
      </button>
    </footer>
  </article>;
}

export default function PaperLibrary({ initialQuery }: { initialQuery: string }) {
  const [composer,compose]=useState(()=>new URLSearchParams(initialQuery).get("draft")??"");
  const [starting] = useState(() => libraryLocation(new URLSearchParams(initialQuery)));
  const [view, setView] = useState<LibraryView>(starting.view);
  const [examQuery, setExamQuery] = useState(initialQuery);
  const [maintenanceView, setMaintenanceView] = useState<MaintenanceView>(starting.materials?"materials":"pending");
  const [maintenanceSearch, setMaintenanceSearch] = useState(starting.materialSearch);
  const [focusQuestion,setFocusQuestion]=useState<{id:string;no?:string}>();
  const [reviewMaterialId, setReviewMaterialId] = useState<string | null>(starting.material);
  const reviewDirty=useRef(false);
  const stopBatch=useRef(false);
  const [batch,setBatch]=useState("");
  useEffect(()=>()=>{stopBatch.current=true},[]);
  const [offset, setOffset] = useState(starting.offset);
  const [maintenanceOffset, setMaintenanceOffset] = useState(0);
  const [scope, setScope] = useState<PaperCatalogFilter>(starting.initialScope);
  const [summary, setSummary] = useState<PaperCatalogSummary>();
  const [response, setResponse] = useState<RequestState>();
  const [tick, setTick] = useState(0);
  const store=useTray();
  // Document links and bulk tagging apply to whole, recorded versions only.
  const basket=store.tray.items.filter(p=>!p.candidateRef&&!p.part);
  const whole=new Map(store.tray.items.filter(p=>!p.part).map(p=>[p.questionId,p]));
  async function addWhole(questions:{questionId:string;versionId:string}[]){
    const picks=questions.filter(p=>!whole.has(p.questionId)).map(({questionId,versionId})=>({questionId,versionId}));
    if(!picks.length){setMessage("这些整题已经在试题篮中。");return}
    const added=await store.change({action:"add",picks});
    if(added)setMessage("新增 "+(added.basket.items.length-store.tray.items.length)+" 道，试题篮共 "+added.basket.items.length+" 道。");
    return added;
  }
  function toggle(item:Item){
    const row=whole.get(item.id);
    if(row)void store.change({action:"arrange",order:store.tray.items.filter(i=>i.key!==row.key).map(i=>i.key)});
    else if(item.version)void addWhole([{questionId:item.id,versionId:item.version}]);
  }
  const [showTray,setShowTray]=useState(()=>new URLSearchParams(initialQuery).has("tray"));
  function openTray(){setShowTray(true)}
  function generated(id:string){setShowTray(false);compose(id)}
  const [basketDisplay, setBasketDisplay] = useState<"open" | "closed">(starting.requestedBasket || starting.requestedPaper ? "open" : "closed");
  const [editing, setEditing] = useState<Item>();
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const editHeading = useRef<HTMLHeadingElement>(null);
  const maintenance = view === "maintenance";
  const currentOffset = maintenance ? maintenanceOffset : offset;
  const params = new URLSearchParams({ view: maintenance ? maintenanceView : "ready", offset: String(currentOffset) });
  if (maintenance) params.set("q", maintenanceSearch);
  else { params.set("catalog", "1"); params.set("scope", JSON.stringify(view==="assets"?{...scope,network:undefined}:scope)); }
  const fetchUrl = `${api}?${params}`;
  const key = `${tick}:${fetchUrl}`;
  const data = response?.key === key ? response.result : undefined;
  const error = response?.key === key ? response.error : undefined;
  const catalogSummary = data?.summary ?? summary;

  useEffect(() => {
    if (view === "exams") return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void requestJson<Result>(fetchUrl, { signal: controller.signal }).then((result) => {
        if (controller.signal.aborted) return;
        setResponse({ key, result });
        if (result.summary) setSummary(result.summary);
      }).catch((failure: unknown) => {
        if (!controller.signal.aborted) setResponse({ key, error: failure instanceof Error ? failure.message : "读取题库失败" });
      });
    }, 160);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [fetchUrl, key, view]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (starting.check?.materialId !== reviewMaterialId || !maintenance)
      for(const k of ["checkNo","checkRef","checkPart","checkVersion"])url.searchParams.delete(k);
    if (view === "browse") url.searchParams.delete("view");
    else url.searchParams.set("view", view);
    if (JSON.stringify(scope) === JSON.stringify(initialPaperCatalogFilter)) url.searchParams.delete("filters");
    else url.searchParams.set("filters", JSON.stringify(scope));
    url.searchParams.delete("capability");
    url.searchParams.delete("q");
    if (offset) url.searchParams.set("offset", String(offset));
    else url.searchParams.delete("offset");
    for(const [k,v] of [["tab",maintenance&&maintenanceView==="materials"?"materials":""],["material",maintenance&&reviewMaterialId||""],["materialSearch",maintenance?maintenanceSearch:""]]){
      if(v)url.searchParams.set(k,v);else url.searchParams.delete(k);
    }
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }, [offset, scope, view, maintenance, maintenanceView, reviewMaterialId, maintenanceSearch, starting.check]);

  useEffect(() => { if (editing) editHeading.current?.focus(); }, [editing]);

  function editQuestion(item:Item){
    if(item.reviewState==="unreviewed" && item.origin==="sheet" && item.materialId){
      setFocusQuestion({id:item.materialId,no:item.no});
      setView("maintenance");setMaintenanceView("materials");setReviewMaterialId(item.materialId);return;
    }
    setEditing(item);
  }
  function refresh() { setTick((value) => value + 1); }
  function leaveReview(){
    if(busy || (reviewDirty.current&&!window.confirm("放弃尚未保存的修改？")))return false;
    reviewDirty.current=false;return true;
  }
  function changeView(next: LibraryView) { if(!leaveReview())return;if(next === "exams")setExamQuery(window.location.search);setView(next); setEditing(undefined); setReviewMaterialId(null); setMessage(""); }
  function changeScope(next: PaperCatalogFilter) { setScope(next); setOffset(0); }

  async function perform(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try { await action(); }
    catch (failure) { setMessage(failure instanceof Error ? failure.message : "操作未完成"); }
    finally { setBusy(false); }
  }

  async function save(form: FormData) {
    if (!editing) return;
    await perform(async () => {
      const action = form.get("action");
      await requestJson(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        action, id: editing.id, revision: editing.revision, version: editing.version,
        stem: form.get("stem"), answer: form.get("answer"), analysis: form.get("analysis"),
        options: String(form.get("options")).split("\n").filter((line) => line.trim()),
      }) });
      setEditing(undefined);
      setMessage(action === "save" ? "已保存新版本，使用时核验" : "已保存到题库");
      refresh();
    });
  }

  const unprocessed=data?.items.filter(i=>i.pdf&&!i.processed&&!i.candidates&&!i.captured)??[];
  async function runBatch<T extends {name:string}>(items:T[],task:(item:T)=>Promise<void>){
    stopBatch.current=false;
    let done=0;
    const failed:string[]=[];
    try{
      for(const item of items){
        if(stopBatch.current)break;
        setBatch("本批第 "+(done+failed.length+1)+" / "+items.length+" 份 · "+item.name);
        try{await task(item);done++}
        catch(e){failed.push(item.name+"（"+(e instanceof Error?e.message:"未完成")+"）")}
      }
      setMessage(["本批已处理 "+done+" 份，未处理 "+(items.length-done-failed.length)+" 份",...failed].join(" · "));
    }finally{setBatch("");refresh()}
  }
  function preparePage(){
    void perform(async()=>runBatch(unprocessed.map(i=>({name:i.title??"PDF",id:i.id})),async item=>{
      const path="/api/questions/materials/"+encodeURIComponent(item.id);
      const row=await requestJson<{revision:string;pages:unknown[];questions:unknown[];capturedQuestionNos:string[]}>(path);
      if(row.questions.length||row.pages.length||row.capturedQuestionNos.length)return;
      await requestJson<{revision:string}>(path, {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({action:"prepare", revision:row.revision}),
      });
    }));
  }
  async function upload(files:File[]){
    if(!files.length||!leaveReview())return;
    await perform(async()=>{
      const results:{id:string;title?:string;duplicate:boolean}[]=[];
      async function send(file:File){
        const body=new FormData();
        body.append("file",file);
        const result=await requestJson<{archive?:boolean;deduplicated?:boolean;added?:number;total?:number;material?:{id:string;title?:string}}>("/api/questions/materials",{method:"POST",body});
        if(result.archive){
          if(files.length===1){
            setView("maintenance");setMaintenanceView("pending");setMaintenanceOffset(0);
            setMaintenanceSearch(result.material?.title??"");setReviewMaterialId(null);
            setMessage("网页共 "+result.total+" 题，新收 "+result.added+" 题。仅摘录题目，答案、图像与公式仍需核对。");
            if(result.material?.id&&result.total&&result.total<=100)compose("web:"+result.material.id);
          }
        }else if(result.material)results.push({...result.material,duplicate:!!result.deduplicated});
      }
      if(files.length===1){await send(files[0]);refresh()}
      else await runBatch(files,send);
      if (!results.length) return;
      await processImported(results, files.length);
    });
  }
  async function processImported(results: {id:string;title?:string;duplicate:boolean}[], count:number) {
      const first = results.length === 1 ? results[0] : undefined;
      const added = results.filter(x=>!x.duplicate).length;
      setMessage(prev=>[count>1?prev:"","材料已保存 · 新增 "+added+" 份，已有 "+(results.length-added)+" 份保留原进度。打开材料可委托助教录卷。"].filter(Boolean).join(" · "));
      setView("maintenance");setMaintenanceView("materials");setMaintenanceOffset(0);
      setMaintenanceSearch(first?.title??"");setReviewMaterialId(first?.id??null);

  }

  async function confirmAnnotation(questionId: string, annotationId: string, secret: string) {
    await perform(async () => {
      await requestJson(`/api/questions/${encodeURIComponent(questionId)}/annotations`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-st-teacher-confirmation": secret }, body: JSON.stringify({ action: "confirm", annotationId }),
      });
      setMessage("标注已确认为教师版本");
      refresh();
    });
  }

  const paging = data && data.total > pageSize && <div className={styles.pagination} aria-label="题库分页">
    <button type="button" className={styles.iconButton} aria-label="上一页" disabled={!currentOffset} onClick={() => (maintenance ? setMaintenanceOffset : setOffset)(currentOffset - pageSize)}><ChevronLeft size={16} aria-hidden="true" /></button>
    <span>{currentOffset / pageSize + 1} / {Math.ceil(data.total / pageSize)}</span>
    <button type="button" className={styles.iconButton} aria-label="下一页" disabled={currentOffset + pageSize >= data.total} onClick={() => (maintenance ? setMaintenanceOffset : setOffset)(currentOffset + pageSize)}><ChevronRight size={16} aria-hidden="true" /></button>
  </div>;
  const loading = !data && !error && <div className={styles.empty} role="status">正在读取{maintenance ? "材料" : "题目"}…</div>;
  const failed = error && <div className={styles.empty} role="alert"><strong>{error}</strong><button className={styles.button} type="button" onClick={refresh}>重新读取</button></div>;

  return <div className={styles.area}>
    {composer&&<PaperEditor entry={composer} basket={store.tray.items} onClose={()=>{compose("");refresh();void store.refresh()}}/>}
    <div className={styles.trayAccess}><TrayTools store={store} show={showTray} generate={generated} start={openTray} closed={()=>setShowTray(false)}/></div>
    <QuestionAreaHeader view={view} matrixHref={starting.matrixHref} onViewChange={changeView} actions={maintenance ? <>
        <div role="group" aria-label="试卷录入方式" className={styles.intakeReader}>
          <span title="先保留原件，可在材料中委托外部助教整理">原件归档与助教录卷</span>
        </div>
      <label className={styles.button}><Upload size={14} aria-hidden="true" />导入试卷、讲义或网页<input className="sr-only" type="file" multiple accept=".webarchive,.docx,.pdf,.png,.jpg,.jpeg,.webp" disabled={busy} onChange={(event) => {
        void upload(Array.from(event.target.files??[]));
        event.target.value = "";
      }} /></label>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => {if(leaveReview()){setEditing({ id: "" });setReviewMaterialId(null)}}}><FilePlus2 size={14} aria-hidden="true" />录入题目</button>
    </> : <>
      <button type="button" className={styles.button} onClick={()=>compose("list")}>我的题集</button>
      <button type="button" className={styles.primary} onClick={()=>store.tray.items.length?openTray():compose("new")}>{store.tray.items.length?"生成可编辑试卷":"开始组卷"}</button>
      <button type="button" className={styles.button} aria-expanded={basketDisplay==="open"} aria-controls={basketDisplay==="open"?"independent-paper-basket":undefined} onClick={() => {
        if (view !== "browse" || editing) { changeView("browse"); setBasketDisplay("open"); }
        else setBasketDisplay((value) => value === "open" ? "closed" : "open");
      }}><ShoppingBasket size={15} aria-hidden="true" />固定卷存档</button>
    </>} />
    {batch&&<div className={styles.materialLine} role="status">{batch}<button type="button" className={styles.button} onClick={()=>{stopBatch.current=true}}>处理完这份暂停</button></div>}
    {message && <p role="status" className={styles.notice}>{message}</p>}
    {!editing && view==="browse" && <TeachingDocuments basket={basket} initialQuery={initialQuery} />}
    {!editing && view === "exams" && <ExamResearch initialQuery={examQuery} onDirty={dirty=>{reviewDirty.current=dirty}} tray={store.tray.items} trayBusy={store.busy} onPick={async (row,excerpt)=>{
      const pick=row.target ? {target:row.target,excerpt} : {questionId:row.questionId,versionId:row.versionId};
      const result=await store.change({action:"add",picks:[pick]});
      return result ? result.basket.items.length>store.tray.items.length ? (excerpt ? "已摘取小问加入试题篮。" : "整题已加入试题篮。") : "试题篮中已有对应题目，原有选择已保留。" : "加入失败，请查看试题篮提示。";
    }} />}
    {!editing && !maintenance && view !== "exams" && <PaperCatalogMetrics summary={catalogSummary} refreshing={!data} />}
    {editing && <form className={styles.editor} action={save}>
      <div className={styles.assetHeading}><h2 ref={editHeading} tabIndex={-1}>{editing.title || (editing.id ? "修订题目" : "手动录入题目")}{editing.no ? ` · 第 ${editing.no} 题` : ""}</h2><button type="button" className={styles.iconButton} aria-label="关闭题目编辑" onClick={() => setEditing(undefined)}><X size={16} aria-hidden="true" /></button></div>
      {editing.fileAssetId && <a className={styles.quiet} href={asset(editing.fileAssetId,editing.materialId??editing.id)} target="_blank" rel="noreferrer">查看原件</a>}
      {editing.raw && <details><summary>展开原始题文</summary><pre className="whitespace-pre-wrap">{editing.raw}</pre></details>}
      {editing.images?.map((image) => <QuestionAssetImage key={image.id} id={image.id} alt="题目配图" />)}
      {(["stem", "options", "answer", "analysis"] as const).map((name, index) => <label key={name}>
        {["题干", "选项（每行一个）", "答案", "解析"][index]}<textarea className={styles.field} name={name} rows={index === 0 ? 6 : 3} defaultValue={name === "options" ? editing.options?.join("\n") : editing[name] ?? ""} />
      </label>)}
      <div className={styles.buttonRow}>
        <button type="button" className={styles.button} onClick={() => setEditing(undefined)} disabled={busy}>取消</button>
        {editing.revision !== undefined && <button type="submit" className={styles.button} name="action" value="save" disabled={busy}>保存草稿</button>}
        <button type="submit" className={styles.primary} name="action" value={!editing.id ? "new" : editing.revision!==undefined ? "publish" : "revise"} disabled={busy}>{editing.revision !== undefined ? "保存并标记已核对" : "保存题目"}</button>
      </div>
    </form>}
    {!editing && view === "assets" && (error ? failed : <PaperCatalogOverview summary={catalogSummary} onSelect={(knowledge, capability) => {
      changeScope({ ...initialPaperCatalogFilter, focusTags: [knowledge], capabilityTags: [capability] });
      changeView("browse");
    }} />)}
    <div hidden={view !== "browse" || Boolean(editing)}>
      <div className={styles.workspace} data-basket={basketDisplay}>
        <KnowledgeTree summary={catalogSummary} scope={scope} onChange={changeScope} />
        <section className={styles.list} aria-label="选题结果">
          <PaperCatalogControls summary={catalogSummary} scope={scope} onChange={changeScope} />
          <TagReview refresh={refresh}/>
          <BankPlanning items={basket} refresh={refresh}/>
          <NetworkFilters filter={scope.network??{}} epoch={tick} refresh={refresh} apply={network=>changeScope({...scope,network:Object.keys(network).length?network:undefined})}/>
          <div className={styles.resultBar}><h2>选题结果</h2>
            {!!data?.items.length&&<button type="button" disabled={store.busy} className={styles.button}
              onClick={()=>void addWhole(data.items.flatMap(item=>item.version?[{questionId:item.id,versionId:item.version}]:[]))}>加入本页全部题目</button>}
            <p>{data ? `${data.total.toLocaleString("zh-CN")} 道题` : ""}</p></div>
          {!maintenance && <>{loading}{failed}
            {data && data.items.length === 0 && <div className={`${styles.question} ${styles.empty}`}><BookOpen size={23} aria-hidden="true" /><strong>{offset ? "这一页已无题目" : "当前范围没有题目"}</strong><p>{offset ? "返回第一页查看筛选结果" : "试试调整搜索或教学筛选"}</p>{offset > 0 && <button className={styles.button} type="button" onClick={() => setOffset(0)}>返回第一页</button>}</div>}
            {data?.items.map((item) => <QuestionCard basket={basket} refresh={refresh} onSimilar={()=>changeScope({...scope,network:{...scope.network,similarTo:item.id}})}
              onVerified={() => { setMessage("本版先备与图意已核实"); refresh(); }}
              onTag={t=>{const network=toggleTerm(scope.network??{},t);if((network.terms?.length??0)<=12)changeScope({...scope,network})}} key={`${item.id}:${item.version ?? ""}`} item={item} busy={busy||store.busy} pickedVersion={whole.get(item.id)?.versionId}
              onToggle={()=>toggle(item)} onEvidence={() => setEvidenceId(item.id)} onEdit={() => editQuestion(item)} onConfirmTag={(id, secret) => { void confirmAnnotation(item.id, id, secret); }} />)}
            {paging}
          </>}
        </section>
        {basketDisplay==="open"&&<aside className={styles.basketColumn} aria-label="固定原题卷">
          <IndependentPaperPanel items={basket.length===store.tray.items.length?basket:[]} mixed={basket.length!==store.tray.items.length} catalogScope={scope} initialBasket={starting.requestedBasket} initialPaper={starting.requestedPaper} onClose={() => setBasketDisplay("closed")} />
        </aside>}
      </div>
    </div>
    {!editing && maintenance && (reviewMaterialId ? <QuestionIntakeReview onTray={async target=>{
       const result=await store.change({action:"add",picks:[{target}]});
       if(result)openTray();
     }} initialNo={focusQuestion?.id===reviewMaterialId?focusQuestion.no:undefined} initialTask={starting.check?.materialId===reviewMaterialId?starting.check:undefined} onBrowse={()=>{if(!leaveReview())return;changeScope({...initialPaperCatalogFilter,materialIds:[reviewMaterialId]});changeView("browse")}} key={reviewMaterialId} materialId={reviewMaterialId} onDirty={dirty=>{reviewDirty.current=dirty}} onClose={() => {setReviewMaterialId(null);setMessage("")}} onCaptured={refresh}
        onPick={items=>{
          if(!leaveReview())return;
          void addWhole(items).then(result=>{if(result){changeView("browse");openTray()}});
        }}/> : <section className={styles.maintenance} aria-label="题库维护">
      <div className={styles.maintenanceTabs}>
        {(["pending", "materials"] as const).map((id) => <button key={id} type="button" className={styles.button} aria-pressed={maintenanceView === id} onClick={() => { setMaintenanceView(id); setMaintenanceSearch(""); setMaintenanceOffset(0); }}>
          {id === "pending" ? "待核对" : "来源材料"}{(data ?? response?.result)?.counts[id === "pending" ? 1 : 2] !== undefined && <span className={styles.tag}>{(data ?? response?.result)?.counts[id === "pending" ? 1 : 2]}</span>}
        </button>)}
      </div>
      <WcgPaperPicker finish={(results,notice)=>{
        setMessage(notice);
        void perform(() => processImported(results.map(r=>({...r.material,duplicate:r.deduplicated})),results.length));
      }}/>
      <label className={styles.search}><Search size={15} aria-hidden="true" /><input type="search" aria-label={maintenanceView === "pending" ? "搜索待修复题" : "搜索材料"} maxLength={200} value={maintenanceSearch} placeholder={maintenanceView === "pending" ? "搜索原文、草稿或缺口" : "搜索材料名称、选用小问或变式"} onChange={(event) => { setMaintenanceOffset(0); setMaintenanceSearch(event.target.value); }} /></label>
      {loading}{failed}
      {maintenanceView==="materials"&&<IntakeBatchReceipt open={setReviewMaterialId}/>}
      {maintenanceView==="materials"&&unprocessed.length>0&&<div className={styles.materialLine}>
        <button type="button" className={styles.button} disabled={busy} onClick={preparePage}>准备本页 PDF 原页（{unprocessed.length}）</button>
        <span>逐份保存在本机，离开后可继续。已有候选、已收题及需人工定位的材料会跳过。</span>
      </div>}
      {data?.items.length === 0 && <div className={styles.empty}>当前没有{maintenanceView === "pending" ? "待修复题目" : "来源材料"}</div>}
      {data?.items.map((item) => <article key={item.id} className={styles.question}>
        <header className={styles.questionTop}><div className={styles.questionSource}><FileText size={15} aria-hidden="true" /><span>{item.title || "未命名材料"}{item.no ? ` · 第 ${item.no} 题` : ""}</span></div>
          {maintenanceView === "materials" && <span className={styles.tag}>{item.sourceKind==="docx" ? "Word 原件" : item.pageCount ? `${item.pageCount} 页` : "页数未知"}</span>}
        </header>
        {maintenanceView==="materials"&&item.pdf&&<div className={styles.materialLine}>
           <strong>{item.candidates?item.candidates+" 道候选":item.processed?"需要人工定位":"原件已归档"}</strong>
           {item.paired&&<span>已配对解析</span>}
           {!!item.saved&&<span>{item.saved} 题已保存修改</span>}
           {!!item.captured&&<span>{item.captured} 题已收题</span>}
           {item.pendingSelection&&<strong>有助教选题待核对</strong>}
           <span>{item.sharedWithAgent?"已共享选题":item.agentCanSearch?"助教可查题":"仅本机"}</span>
        </div>}
        {maintenanceView === "pending" && <div className={styles.questionBody}>
          {item.issues?.length ? <p className={styles.gold}>{item.issues.map((issue) => issueLabels[issue] ?? issue).join(" · ")}</p> : null}
          <div className={styles.paperText}>
            <PromptContent stem={[item.display?.shared, item.display?.stem ?? item.stem].filter(Boolean).join("\n")}
              options={item.display?.options ?? item.options ?? []} scan={item.display?.scan} allowed={item.display?.images} />
          </div>
          <details><summary className={styles.quiet}><ChevronDown size={13} aria-hidden="true" />答案与解析</summary>
            <TextBlock text={item.display?.answer || "答案待补"} allowed={item.display?.answerImages} />
            <TextBlock text={item.display?.analysis || "解析待补"} allowed={item.display?.answerImages} />
          </details>
        </div>}
        <footer className={styles.questionFoot}>
          {maintenanceView==="materials"&&item.sourceKind==="webarchive"&&<button className={styles.primary} onClick={()=>compose("web:"+item.id)}>编辑为试卷</button>}
          {item.fileAssetId ? <a className={styles.quiet} href={asset(item.fileAssetId,item.materialId??item.id)} target="_blank" rel="noreferrer">查看原件</a> : <span />}
          {maintenanceView === "materials" && item.sourceKind==="webarchive" ? <button className={styles.button} onClick={()=>{setMaintenanceView("pending");setMaintenanceOffset(0);setMaintenanceSearch(item.title??"")}}>核对网页摘录</button> : maintenanceView === "materials" ? <button type="button" className={styles.primary} disabled={busy} onClick={() => setReviewMaterialId(item.id)}>核对收题候选</button> : <button type="button" className={styles.primary} onClick={() => editQuestion(item)}><Pencil size={13} aria-hidden="true" />修复题目</button>}
        </footer>
      </article>)}
      {paging}
    </section>)}
    {evidenceId && <QuestionEvidenceDrawer questionId={evidenceId} focusedResponseId={null} focusedStudentId={null} sessions={[]} activeSelectionRef={null} onClose={() => setEvidenceId(null)} />}
  </div>;
}
