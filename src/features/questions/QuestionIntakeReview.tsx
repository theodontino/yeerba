"use client";
import {intakeTasks} from "@/lib/question-bank/intake-tasks";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { IntakeWorkBar } from "./IntakeWorkBar";
import { ArrowLeft, Check, ExternalLink, FileQuestion, TriangleAlert } from "lucide-react";
import { IntakePanel, IntakeEditor, CropEditor } from "./IntakePanel";
import type { IntakeSheet } from "@/lib/contracts/question-intake";
import { requestJson } from "@/lib/api-client";
import { intakeContentIssue } from "@/lib/question-bank/intake-analysis";
import type { MaterialReview, SharedTaskTarget } from "@/lib/contracts/material-review";
import { locateTask,taskOffset } from "@/lib/question-bank/candidate-link";
import type { PickedPaperQuestion } from "./IndependentPaperPanel";
import styles from "./QuestionArea.module.css";

type Candidate = {
  questionNo: string;
  rawLabel: string;
  stemText: string;
  sharedStemText?: string | null;
  options: string[];
  answerText: string | null;
  analysisText: string | null;
  answerPages?: [number, number];
  answerTop?: number;
  pageStart: number;
  pageEnd: number;
  hasCrossPage: boolean;
  diagramRefs: string[];
  visualCount?: number;
  requiresManualCrop?: boolean;
  hasLeakMarkers?: boolean;
  regions: Array<{ page?: number; x: number; y: number; w: number; h: number }>;
};
type ReviewData = {
  material: { id: string; title: string; fileAssetId: string | null; pageCount: number; sourceKind: string };
  questions: Candidate[];
  pages: Array<{ pageNumber: number; width: number; height: number }>;
  pageRasterAssetIds: string[];
  manualRegionReason: string | null;
  capturedQuestionNos: string[];
  captured: Array<PickedPaperQuestion & { no: string }>;
  intake: IntakeSheet;
  pdf: boolean;
  docx: boolean;
  layoutPending?: boolean;
  agentCanSearch?: boolean;
  revision: string;
  review?: MaterialReview;
  companions: { id: string; title: string }[];
  answerRasters: string[];
};

const asset = (id: string) => `/api/question-assets/${encodeURIComponent(id)}/content`;
const fail = (error: unknown) => (error instanceof Error ? error.message : "操作未完成");

type FreshItem = {no:string;stem:string;answer:string|null;options:number;issue?:string;first:number;last:number};

function ReparsePreview({url, questions}:{url:string;questions: Candidate[]}) {
  const [preview,setPreview]=useState<FreshItem[]>();
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  const flagged=questions.filter(q=>intakeContentIssue(q));
  if(!questions.length)return null;
  async function open() {
    if(preview){setPreview(undefined);return;}
    setPending(true);
    setError("");
    try{setPreview(await requestJson<FreshItem[]>(url+"?preview=structure"));}
    catch(e){setError(fail(e));}
    finally{setPending(false);}
  }
  return <section className={styles.reparse} aria-label="重拆对照">
    <div className={styles.materialLine}>
      <strong>{flagged.length?"有 "+flagged.length+" 道题需核对拆分或答案位置":"核对原件中的题面、公式与答案"}</strong>
      <button className={styles.button} type="button" disabled={pending} onClick={open}>
        {pending?"正在读取原件…":preview?"收起预览":"预览重新拆题"}
      </button>
    </div>
    {error && <p role="alert">{error}</p>}
    {preview && <>
      <p>原有 {questions.length} 道 · 重新拆出 {preview.length} 道。仅预览原件中的文字，未重新调用 Qwen，跨页题序可能不同。原有内容和标注保持不变。</p>
      {preview.map((q,i)=><details key={i}>
        <summary>{q.no} · 第 {q.first}{q.last!==q.first?`–${q.last}`:""} 页
          {q.options>0?` · ${q.options} 个选项`:""} · {q.issue || (q.answer?"有答案候选":"未定位答案")}</summary>
        <div className={styles.intakeWordText}><strong>题面</strong><pre>{q.stem}</pre>
          {q.answer && <><strong>答案候选</strong><pre>{q.answer}</pre></>}
        </div>
      </details>)}
    </>}
  </section>;
}
const json = { "Content-Type": "application/json" };
function candidateNotes(question: Candidate, data: ReviewData) {
  const notes: string[] = [];
  if (!question.stemText.trim()) notes.push("题干未识别");
  if (!question.answerText?.trim()) notes.push("答案待补");
  if ((question.answerText?.length ?? 0) > 80) notes.push("核对答案与解析分界");
  if (question.hasCrossPage) notes.push("题面跨页");
  if (question.diagramRefs.length || question.visualCount) notes.push("图表需核对");
  if (question.requiresManualCrop) notes.push("需人工裁剪");
  if (question.hasLeakMarkers) notes.push("原件可能含学生信息");
  if (data.docx) return notes;
  for (let page = question.pageStart; page <= question.pageEnd; page++)
    if (!data.pageRasterAssetIds[page - 1]) {
      notes.push(`第 ${page} 页缺页图`);
      break;
    }
  return notes;
}

export default function QuestionIntakeReview({
  reader,
  materialId,
  initialTask,
  onClose,
  onCaptured,
  onPick,
  onTray,
  onBrowse,
  onDirty,
}: {
  reader: "qwen" | "basic";
  materialId: string;
  initialTask?: SharedTaskTarget;
  onClose: () => void;
  onCaptured: () => void;
  onBrowse: () => void;
  onTray?:(target:SharedTaskTarget)=>void;
  onPick: (items: PickedPaperQuestion[]) => void;
  onDirty: (dirty: boolean) => void;
}) {
  const [data, setData] = useState<ReviewData>();
  const [selected, setSelected] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [textDirty, setDirty] = useState(false);
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const dirty = textDirty || fieldsDirty;
  const [zoomed, setZoomed] = useState(false);
  const [answers, setAnswers] = useState(false);

  const [reload, setReload] = useState(0);
  const refreshWork = useCallback(()=>setReload(i=>i+1),[]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [peer, setPeer] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const follow = useRef(initialTask);
  const [jump,setJump]=useState<{no:string;quote?:string;ref?:string}>();
  const focusTask = useCallback((no:string,quote?:string,ref?:string)=>{
    setSelected(no);
    setAnswers(false);
    setJump({no,quote,ref});
  },[]);
  useEffect(()=>{
    // Wait until React has mounted the actual editor for this question.
    if (!data || !jump || jump.no !== selected) return;
    setJump(undefined);
    layout.current?.scrollIntoView({block:"start"});
    viewer.current?.scrollTo(0,0);
    const stem=formRef.current?.elements.namedItem("stem");
    if(!jump.quote||!(stem instanceof HTMLTextAreaElement))return;
    const options=data.questions.find(q=>q.questionNo===selected)?.options??[];
    const i=jump.ref?taskOffset(stem.value,options,jump.ref,jump.quote):stem.value.indexOf(jump.quote);
    if(i<0)return;
    stem.focus({preventScroll:true});
    stem.setSelectionRange(i,i+jump.quote.length);
    stem.scrollTop=stem.scrollHeight*(i/stem.value.length);
  },[jump,selected,data]);
  const url = `/api/questions/materials/${encodeURIComponent(materialId)}`;
  function mark(value: boolean) {
    setDirty(value);
    if (!value) setFieldsDirty(false);
    onDirty(value);
  }
  function canLeave() {
    return !dirty || window.confirm("有修改尚未保存，放弃本题修改？");
  }
  useEffect(() => {
    const controller = new AbortController();
    void requestJson<ReviewData>(url, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setData(result);
        const all = result.questions.map((q) => q.questionNo);
        setSelected((old) =>
          all.includes(old)
            ? old
            : result.review?.lastEdited && all.includes(result.review.lastEdited)
              ? result.review.lastEdited
              : (all[0] ?? ""),
        );
        setChosen(result.review?.sequence ?? all);
        setPeer(result.companions.length === 1 ? result.companions[0].id : "");
        const target=follow.current;
        if(target){
          follow.current=undefined;
          const hit=locateTask(target,result.material.id,result.revision,result.questions);
          if(hit)focusTask(hit.no,hit.quote,target.ref);
          else setStatus("助教引用的版本或设问已变化，未自动定位。请从当前材料重新查找。");
        }
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setStatus(fail(e));
      });
    return () => controller.abort();
  }, [url, reload, focusTask]);
  const question = data?.questions.find((q) => q.questionNo === selected);
  const notes = data && question ? candidateNotes(question, data) : [];
  const row = data?.intake?.rows.find((r) => r.no === selected);
  const solution = row?.solution;
  const captured = !!data?.capturedQuestionNos.includes(selected);
  const original = data?.material.fileAssetId ? asset(data.material.fileAssetId) : "";
  const linked = data?.review?.companion;
  const pending = data?.review?.proposal;
  const checks = data?.review?.checks ?? [];
  const adopted = data?.review?.adopted?.find((i) => i.no === selected);
  const answerOriginal = linked ? asset(linked.fileAssetId) : original;
  const byNo = new Map(data?.questions.map((q) => [q.questionNo, q]));
  const savedOrder = data?.review?.sequence ?? [...byNo.keys()];
  const orderChanged = JSON.stringify(chosen) !== JSON.stringify(savedOrder);
  useEffect(() => {
    onDirty(dirty || orderChanged);
  }, [dirty, orderChanged, onDirty]);
  useEffect(() => {
    if (!dirty && !orderChanged) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, orderChanged]);
  const sorted = [...chosen, ...[...byNo.keys()].filter((no) => !chosen.includes(no))];
  const picks = chosen.flatMap((no) => data?.captured.filter((p) => p.no === no) ?? []);
  const pos = chosen.indexOf(selected);
  function move(step: number) {
    const next = [...chosen];
    if (pos < 0 || !next[pos + step]) return;
    [next[pos], next[pos + step]] = [next[pos + step], next[pos]];
    setChosen(next);
  }
  async function run(job: () => Promise<string>, refreshOnFailure = false) {
    if (busy || !data) return;
    setBusy(true);
    setStatus("");
    try {
      const note = await job();
      setStatus(note);
      mark(false);
      setReload((i) => i + 1);
      onCaptured();
    } catch (e) {
      setStatus(fail(e));
      if (refreshOnFailure) {
        setReload((i) => i + 1);
        onCaptured();
      }
    } finally {
      setBusy(false);
    }
  }
  function update(action: Record<string, unknown>, secret?: string) {
    return requestJson<{ count: number; revision: string }>(url, {
      method: "POST",
      headers: secret ? { ...json, "x-st-teacher-confirmation": secret } : json,
      body: JSON.stringify({ ...action, revision: data?.revision }),
    });
  }
  function prepare(answerId?: string) {
    void run(async () => {
      const result = await update({ action: "prepare", answerId, reader });
      if (reader === "qwen") {
        await requestJson(url, {
          method: "POST", headers: { ...json, "x-st-material-source": "local" },
          body: JSON.stringify({ action: "runLocal", revision: result.revision }),
        });
        return "已交本机千问按原页整理。";
      }
      return `已识别 ${result.count} 道候选${answerId ? "，已对照题干配对解析" : ""}。请核对公式和配图。`;
    }, true);
  }
  function reparse() {
    void run(async () => {
      const result = await requestJson<{ questionCount: number }>(url, { method: "POST" });
      return `已重新识别 ${result.questionCount} 个候选，请逐题核对`;
    });
  }
  function decide(adopt: boolean) {
    void run(async () => {
      await update({ action: "decide", adopt });
      if (adopt && pending) setSelected(pending.items[0].no);
      return adopt ? "已采用选题和顺序，原题与个人备注未改动。已停止共享。" : "已退回建议，可重新委托助教。";
    });
  }
  function share(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const secret = String(new FormData(e.currentTarget).get("secret") ?? "");
    const stop = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value")==="stop";
    e.currentTarget.reset();
    void run(async () => {
      const shared = !stop && !data?.review?.shared;
      await update({ action: "share", shared }, secret);
      return shared ? "已允许接入本库的助教读取本次选题，仍为待核候选。" : "已停止共享。";
    });
  }
  function editPayload() {
    const form = new FormData(formRef.current!);
    return {
      questionNo: selected,
      sharedStemText: String(form.get("sharedStem") ?? "").trim() || null,
      focus: String(form.get("focus") ?? ""),
      stemText: String(form.get("stem") ?? "").trim(),
      options: String(form.get("options") ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      answerText: String(form.get("answer") ?? "").trim() || null,
      analysisText: String(form.get("analysis") ?? "").trim() || null,
    };
  }
  function save() {
    const item = editPayload();
    void run(async () => {
      await update({ action: "edit", items: [item] });
      return `第 ${selected} 题修改已保存，尚未正式收题。${data?.review?.shared ? "本次修改已停止共享。" : ""}`;
    });
  }
  function saveIntake(action: Record<string, unknown>, message: string) {
    void run(async () => {
      await update(action);
      if (action.action === "locate" && typeof action.no === "string") setSelected(action.no);
      return message + (data?.review?.shared ? "已停止共享。" : "");
    });
  }
  const showAnswer = answers && question?.answerPages;
  const word = data?.docx;
  const [first, last] = showAnswer || [question?.pageStart ?? 1, question?.pageEnd ?? 1];
  const source = showAnswer ? "解析" : "原件";
  return (
    <section className={styles.intakeReview} aria-label="集中核对收题候选">
      <header className={styles.intakeHeader}>
        <button
          type="button"
          className={styles.quiet}
          disabled={busy}
          onClick={() => {
            if (canLeave() && (!orderChanged || window.confirm("放弃尚未保存的题序？"))) {
              mark(false);
              onClose();
            }
          }}
        >
          <ArrowLeft size={15} />
          返回来源材料
        </button>
        <div>
          <h2>{data?.material.title ?? "收题候选"}</h2>
          <p>
            {data
              ? `${data.questions.length} 道候选 · ${data.review?.saved?.length ?? 0} 道已保存修改 · ${data.capturedQuestionNos.length} 道已收题`
              : "正在读取候选…"}
          </p>
        </div>
        {data?.pdf &&
          !data.review && (!data.layoutPending || reader === "basic") &&
          !data.intake.rows.some((r) => r.hasEdits||r.suggested) &&
          !data.capturedQuestionNos.length && (
            <button
              type="button"
              className={styles.button}
              disabled={busy || dirty || orderChanged}
              onClick={() => (data.pages.length && reader === "basic" ? reparse() : prepare())}
            >
              {busy ? "处理中…" : reader === "qwen" ? "按原页交给千问" : data.pages.length ? "用基础识别重新拆题" : "处理原件"}
            </button>
          )}
        {!!data?.captured.length && (
          <button
            type="button"
            className={styles.primary}
            disabled={busy || dirty || orderChanged}
            onClick={onBrowse}
          >
            查看本卷已入库题
          </button>
        )}
      </header>
      {data?.pdf && linked && (
        <p className={styles.materialLine}>
          {data.layoutPending ? "待核对配套卷" : "已配对解析"}{" "}
          <a target="_blank" rel="noreferrer" href={answerOriginal}>
            {linked.title}
          </a>{" "}
          · 请对照原页核对上下标、箭头和配图
        </p>
      )}
      {data?.pdf &&
        !linked &&
        !!data.companions.length &&
        !data.review?.saved?.length &&
        !data.capturedQuestionNos.length && (
          <div className={styles.materialLine}>
            <label>
              配套解析{" "}
              <select aria-label="选择解析卷" value={peer} onChange={(e) => setPeer(e.target.value)}>
                <option value="">选择同名解析卷</option>
                {data.companions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </label>
            <button
              className={styles.primary}
              type="button"
              disabled={busy || dirty || orderChanged || !peer}
              onClick={() => prepare(peer)}
            >
              {reader==="qwen" ? "千问读卷并配答案" : "匹配解析并拆题"}
            </button>
          </div>
        )}
      {data?.questions.length && data.manualRegionReason ? (
        <p role="status">{data.manualRegionReason}</p>
      ) : null}
      {data?.material.id===materialId && (data.pdf||data.docx) &&
        <ReparsePreview key={"preview-"+materialId+data.revision} url={url} questions={data.questions}/>}
      {status && (
        <p role="status" className={styles.notice}>
          {status}
        </p>
      )}
      {data && data.questions.length === 0 && (
        <div className={styles.empty}>
          {original && (
            <a href={original} target="_blank" rel="noreferrer">
              查看原件
            </a>
          )}
          <p>
            {data.manualRegionReason || (data.pdf && !data.pages.length
              ? "原件已归档。处理后可逐题核对，也可按原卷题号建立待定位草稿。"
              : "未找到明确题目。原件已保留，可按原卷题号建立待定位草稿。")}
          </p>
        </div>
      )}
      {data&&(data.intake.rows.length>0||data.pages.length>0)&&<IntakeWorkBar url={url} revision={data.revision} locked={busy||dirty||orderChanged}
        shared={!!data.review?.shared} refresh={refreshWork} select={focusTask}/>}
      {checks.length>0&&<section className={styles.intakeWork} aria-label="待核意见">
        <strong>助教核对意见 · {checks.length} 处</strong>
        <div className={styles.materialLine}>
          {checks.map(({target,quote,outdated},i)=>
            <button key={i} className={styles.button} type="button" disabled={dirty||busy||orderChanged}
              onClick={()=>focusTask(target.no,outdated?undefined:quote,target.ref)}>
              第 {target.no} 题 {target.part} {outdated?"· 原题已改":""}
            </button>)}
        </div>
        <small>选中小问对照原页。意见单独保存，题面和答案保持原样。</small>
      </section>}
      {data && data.intake && data.questions.length > 0 && (
        <IntakePanel
          key={data.revision}
          sheet={data.intake}
          url={url}
          revision={data.revision}
          disabled={busy || dirty || orderChanged}
          select={(no) => {
            setSelected(no);
            setAnswers(false);
          }}
          save={saveIntake}
          run={run}
          stems={Object.fromEntries(data.questions.map((q) => [q.questionNo, q.stemText]))}
        />
      )}
      {data && !captured && (
        <CropEditor
          key={data.revision + selected}
          selected={selected}
          pages={data.pages}
          rasters={data.pageRasterAssetIds}
          save={saveIntake}
          others={data.questions.map((q) => q.questionNo)}
          locked={busy || dirty || orderChanged}
        />
      )}
      {data && data.questions.length > 0 && (
        <>
          <details
            open={Boolean(pending || data.review?.adopted || data.review?.shared || data.captured.length)}
          >
            <summary className={styles.quiet}>备课选题与助教共享 · 独立于本次入库勾选</summary>
            {pending && (
              <details className={styles.shareReview} open>
                <summary>助教选题建议 · 共 {pending.items.length} 道 · 待你核对</summary>
                {pending.outdated && <p>建议提交后，题面或顺序已修改。请退回后重新生成。</p>}
                <ol>
                  {pending.items.map((item) => (
                    <li key={item.no}>
                      <button
                        className={styles.quiet}
                        type="button"
                        disabled={dirty || busy}
                        onClick={() => {
                          setSelected(item.no);
                          setAnswers(false);
                        }}
                      >
                        原题 {item.no} · {item.focus}
                      </button>{" "}
                      {item.reason}
                    </li>
                  ))}
                </ol>
                <button
                  className={styles.button}
                  type="button"
                  disabled={busy || dirty || orderChanged}
                  onClick={() => decide(false)}
                >
                  退回建议
                </button>
                <button
                  className={styles.primary}
                  type="button"
                  disabled={busy || dirty || orderChanged || pending.outdated}
                  onClick={() => decide(true)}
                >
                  采用选题与顺序
                </button>
              </details>
            )}
            <div className={styles.materialLine}>
              {onTray&&question&&!captured&&<button type="button" className={styles.primary} disabled={dirty||busy} onClick={()=>{
                const t=intakeTasks(question,true)[0];
                onTray({materialId,revision:data.revision,no:question.questionNo,part:t?.part??"",ref:t?.ref??"T1"});
              }}>本题加入试题篮</button>}
              <strong>
                本次选用 {chosen.length} / {data.questions.length}
              </strong>
              <button
                type="button"
                className={styles.button}
                disabled={dirty || busy}
                onClick={() =>
                  setChosen(pos < 0 ? [...chosen, selected] : chosen.filter((n) => n !== selected))
                }
              >
                {pos < 0 ? "加入选题" : "暂不选这题"}
              </button>
              <button
                type="button"
                className={styles.button}
                disabled={dirty || busy || pos <= 0}
                onClick={() => move(-1)}
              >
                上移
              </button>
              <button
                type="button"
                className={styles.button}
                disabled={dirty || busy || pos < 0 || pos >= chosen.length - 1}
                onClick={() => move(1)}
              >
                下移
              </button>
              <button
                type="button"
                className={styles.primary}
                disabled={dirty || busy || !chosen.length || !orderChanged}
                onClick={() =>
                  void run(async () => {
                    await update({ action: "sequence", sequence: chosen });
                    return (
                      "已保存选题和顺序，原题号不变。" + (data.review?.shared ? "本次修改已停止共享。" : "")
                    );
                  })
                }
              >
                保存题序
              </button>
              {orderChanged && (
                <button type="button" className={styles.quiet} onClick={() => setChosen(savedOrder)}>
                  还原题序
                </button>
              )}
              {picks.length > 0 && (
                <button
                  type="button"
                  className={styles.button}
                  disabled={dirty || busy || orderChanged}
                  onClick={() => onPick(picks)}
                >
                  已收题加入题篮（{picks.length}）
                </button>
              )}
              {data.review?.shared && !pending && (
                <button
                  className={styles.quiet}
                  disabled={busy || dirty || orderChanged}
                  type="button"
                  onClick={() => {
                    setStatus("");
                    setReload((i) => i + 1);
                  }}
                >
                  查收助教建议
                </button>
              )}
              <details className={styles.shareReview}>
                <summary>{data.review?.shared ? "助教可读 · 管理共享" : data.agentCanSearch ? "助教可查题 · 管理共享" : "仅本机 · 共享给助教"}</summary>
                <p>
                  {data.agentCanSearch
                    ? "授权助教可按题检索候选文字、标签和原答案。共享选题后还可读取选用备注并交回建议，改题后只保留查题。停止共享将同时关闭本卷候选检索，已正式收录的题目仍可查。"
                    : "共享后，接入本库的助教可读取所选题的文字、选用备注、答案、解析、材料标题和页码。"}
                  内容可能进入外部模型。原件和页图不共享。
                </p>
                <form onSubmit={share}>
                  <input
                    name="secret"
                    type="password"
                    autoComplete="off"
                    placeholder="教师确认凭据"
                    aria-label="共享确认凭据"
                    required
                  />
                  <button type="submit" disabled={dirty || busy || orderChanged} className={styles.button}>
                    {data.review?.shared ? "停止共享" : "确认共享选题"}
                  </button>
                  {data.agentCanSearch && !data.review?.shared &&
                    <button type="submit" value="stop" disabled={dirty || busy || orderChanged} className={styles.quiet}>停止本卷候选检索</button>}
                </form>
              </details>
            </div>
          </details>
          <div className={styles.intakeLayout} ref={layout}>
            <nav className={styles.intakeList} aria-label="题目候选">
              {sorted.map((no) => {
                const item = byNo.get(no);
                if (!item) return null;
                const state = data.intake.rows.find((r) => r.no === no);
                const issues = candidateNotes(item, data);
                const taken = data.capturedQuestionNos.includes(no);
                return (
                  <button
                    key={no}
                    type="button"
                    aria-current={selected === no ? "true" : undefined}
                    disabled={busy}
                    onClick={() => {
                      if (selected === no || !canLeave()) return;
                      mark(false);
                      setSelected(no);
                      setStatus("");
                      setAnswers(false);
                      viewer.current?.scrollTo(0, 0);
                    }}
                  >
                    <span>
                      {taken ? (
                        <Check size={13} />
                      ) : issues.length ? (
                        <TriangleAlert size={13} />
                      ) : (
                        <FileQuestion size={13} />
                      )}
                      {no} {chosen.includes(no) ? "" : " · 暂不选"}
                    </span>
                    <small>
                      第 {item.pageStart}
                      {item.pageEnd > item.pageStart ? `–${item.pageEnd}` : ""} 页 ·{" "}
                      {taken
                        ? "已收题"
                        : data.review?.saved?.includes(no)
                          ? "已保存修改"
                          : state?.answerHolds?.length ? "有设问留空" : state?.solution ? "AI 解答待核" : issues[0] || "待核对"}
                    </small>
                    {state && (
                      <small className={state.gaps.length ? styles.gold : undefined}>
                        {state.note.excluded ? "已排除" :
                          state.gaps.find(gap => gap !== issues[0]) || (state.gaps.length ? "待核对" : "可核对入库")}
                      </small>
                    )}
                    {data.review?.focus?.[no] && <small>{data.review.focus[no]}</small>}
                  </button>
                );
              })}
            </nav>
            {question && (
              <div className={styles.intakeMain}>
                <div className={styles.intakeSourceBar}>
                  <strong>
                    {question.rawLabel} · {word ? (showAnswer ? "答案与解析" : "Word 题面文字") :
                      `${source}第 ${first}${last > first ? "–" + last : ""} 页`}
                  </strong>
                  <span>
                    {question.answerPages && (
                      <button
                        type="button"
                        className={styles.button}
                        aria-pressed={!!showAnswer}
                        onClick={() => {
                          setAnswers((v) => !v);
                          viewer.current?.scrollTo(0, 0);
                        }}
                      >
                        {showAnswer ? "返回题面" : word ? "看解析文字" : "看解析原页"}
                      </button>
                    )}
                    {!word && <button type="button" className={styles.quiet} onClick={() => setZoomed((v) => !v)}>
                      {zoomed ? "适合宽度" : "原尺寸放大"}
                    </button>}
                    {original && (
                      <a
                        href={word ? original : `${showAnswer ? answerOriginal : original}#page=${first}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {word ? "打开 Word 原件" : "打开原页"} <ExternalLink size={13} />
                      </a>
                    )}
                  </span>
                </div>
                <div className={styles.intakePageViewer} data-zoom={zoomed} aria-label="原页对照" ref={viewer}>
                  {word ? (
                    <div className={styles.intakeWordText}>
                      <small>提取文字供核对，配图和公式请对照 Word 原件。</small>
                      <pre>{(showAnswer ? [question.answerText, question.analysisText] :
                        [question.sharedStemText, question.stemText, ...question.options]).filter(Boolean).join("\n\n") || "暂无可核对的文字"}</pre>
                    </div>
                  ) : Array.from({ length: last - first + 1 }, (_, i) => first + i).map((page) => {
                    const raster = (showAnswer && linked ? data.answerRasters : data.pageRasterAssetIds)[
                      page - 1
                    ];
                    const size = data.pages.find((item) => item.pageNumber === page);
                    return (
                      <div key={selected + source + page + String(zoomed)} className={styles.intakePage}>
                        <span>
                          {source}第 {page} 页
                        </span>
                        {raster ? (
                          <div className={styles.intakePageCanvas}>
                            {/* Deliberately keep the original raster so overlay coordinates match. */}
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={asset(raster)}
                              onLoad={(e) => {
                                const panel = viewer.current;
                                if (page !== first || !panel) return;
                                const top = showAnswer
                                  ? question.answerTop
                                  : size && question.regions[0]?.y / size.height;
                                // Some existing page matches used source pixels instead of a fraction.
                                if (top) {
                                  const ratio = top > 1 ? top / e.currentTarget.naturalHeight : top;
                                  panel.scrollTop = Math.max(0, ratio * e.currentTarget.clientHeight - 20);
                                }
                              }}
                              alt={`${source}第 ${page} 页，供核对题目范围`}
                            />
                            {!showAnswer &&
                              size &&
                              question.regions
                                .filter((r) => (r.page ?? question.pageStart) === page)
                                .map((r, i) => (
                                  <span
                                    key={i}
                                    className={styles.intakeCropOutline}
                                    title="预计保存为题面图的范围"
                                    style={{
                                      left: `${(r.x / size.width) * 100}%`,
                                      top: `${(r.y / size.height) * 100}%`,
                                      width: `${(r.w / size.width) * 100}%`,
                                      height: `${(r.h / size.height) * 100}%`,
                                    }}
                                  />
                                ))}
                          </div>
                        ) : (
                          <p>本页图片待补。可通过上方链接查看 PDF 原件。</p>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div key={selected} ref={editor} className={styles.intakeReviewBody}>
                  {checks.map(({target,suggestion,quote,outdated},i)=>target.no===selected&&
                    <aside className={styles.checkNote} key={i}>
                      <strong>{target.part} · 助教建议核对{{stem:"题面",answer:"答案",diagram:"配图",tag:"标注"}[suggestion.field]}</strong>
                      {outdated&&<p className={styles.gold}>原题已修改，以下意见依据旧版本。</p>}
                      <small>{quote}</small>
                      <p>{suggestion.reason}</p>
                      <p>建议　{suggestion.proposedText}</p>
                      <button type="button" disabled={dirty||busy||orderChanged} className={styles.quiet}
                        onClick={()=>void run(async()=>{
                          await update({action:"closeCheck",index:i});
                          return "已关闭这条意见，原题未改动。";
                        })}>关闭意见，保留原文</button>
                    </aside>)}
                  {!captured && (
                    <div className={styles.editorNav}>
                      <button
                        type="button"
                        className={styles.quiet}
                        onClick={() => editor.current?.scrollTo({ top: 0 })}
                      >
                        题面与答案
                      </button>
                      <button
                        type="button"
                        className={styles.quiet}
                        onClick={() =>
                          editor.current?.querySelector("fieldset")?.scrollIntoView({ block: "nearest" })
                        }
                      >
                        入库标注（{row?.note.labels.length ?? 0}）
                      </button>
                      {solution ? <span className={styles.gold}>AI 解答待核</span> :
                        row?.gaps.length ? <span className={styles.gold}>{row.gaps[0]}</span> : null}
                    </div>
                  )}
                  {notes.length > 0 && (
                    <div className={styles.intakeWarnings}>
                      {notes.map((note) => (
                        <span key={note}>
                          <TriangleAlert size={12} />
                          {note}
                        </span>
                      ))}
                    </div>
                  )}
                  {adopted && (
                    <p>
                      已采用建议 · {adopted.focus} · {adopted.reason}
                    </p>
                  )}

                  {captured && <p>已收题。这里保留来源候选，正式题目请在题库中修订。</p>}
                  <form
                    key={data.revision + String(captured)}
                    ref={formRef}
                    onSubmit={(e) => e.preventDefault()}
                    onChange={(e) => {
                      if (!(e.target instanceof HTMLInputElement && e.target.name === "verified")) mark(true);
                    }}
                    className={styles.intakeForm}
                  >
                    <details
                      open={!!question.sharedStemText || row?.gaps.includes("共用题干待补")}
                      className={styles.sharedBox}
                    >
                      <summary>共用题干</summary>
                      <textarea
                        aria-label="共用题干"
                        name="sharedStem"
                        rows={3}
                        readOnly={captured || busy || orderChanged || fieldsDirty}
                        defaultValue={question.sharedStemText ?? ""}
                      />
                    </details>
                    <label>
                      题干
                      <textarea
                        name="stem"
                        rows={5}
                        readOnly={captured || busy || orderChanged || fieldsDirty}
                        defaultValue={question.stemText}
                        required
                      />
                    </label>
                    <label>
                      选项（每行一个）
                      <textarea
                        name="options"
                        rows={Math.max(2, question.options.length)}
                        readOnly={captured || busy || orderChanged || fieldsDirty}
                        defaultValue={question.options.join("\n")}
                      />
                    </label>
                    {!captured && !!row?.answerHolds?.length && (
                      <aside className={styles.checkNote}>
                        <strong>目前仍不可靠 · 以下设问留空</strong>
                        {row.answerHolds.map(h => <p key={h.ref}>{h.part || "本题"}　{h.reason}</p>)}
                        <small>仍可检索。使用时先核对原卷或配套解析。</small>
                      </aside>
                    )}
                    {!captured && row?.comparison && (
                      <details className={styles.checkNote}>
                        <summary>对照原卷答案与千问试解</summary>
                        <p>原卷　{question.answerText}</p>
                        <p>千问试解　{row.comparison.answer}</p>
                        <p style={{ whiteSpace: "pre-wrap" }}>{row.comparison.explanation}</p>
                        {row.comparison.caution && <p className={styles.gold}>{row.comparison.caution}</p>}
                      </details>
                    )}
                    {!captured && solution && (
                      <details className={styles.checkNote}>
                        <summary>本机 AI 参考解答 · 原卷缺答案，待核对</summary>
                        <p style={{ whiteSpace: "pre-wrap" }}>{solution.answer}</p>
                        <p style={{ whiteSpace: "pre-wrap" }}>{solution.explanation}</p>
                        {solution.caution && <p className={styles.gold}>请核对　{solution.caution}</p>}
                        {!row?.answerHolds?.length && <button
                          className={styles.quiet}
                          type="button"
                          disabled={busy || dirty || orderChanged}
                          onClick={() => {
                            const fields = formRef.current?.elements;
                            const answer = fields?.namedItem("answer");
                            const analysis = fields?.namedItem("analysis");
                            if (!(answer instanceof HTMLTextAreaElement) || !(analysis instanceof HTMLTextAreaElement) ||
                                answer.value.trim() || analysis.value.trim()) return;
                            answer.value = solution.answer;
                            analysis.value = solution.explanation;
                            mark(true);
                            answer.focus();
                          }}
                        >
                          填入空白编辑框，核对后再保存
                        </button>}
                      </details>
                    )}
                    <div className={styles.intakeFields}>
                      <label>
                        答案
                        <textarea
                          name="answer"
                          rows={4}
                          readOnly={captured || busy || orderChanged || fieldsDirty}
                          defaultValue={question.answerText ?? ""}
                        />
                      </label>
                      <label>
                        解析
                        <textarea
                          name="analysis"
                          rows={4}
                          readOnly={captured || busy || orderChanged || fieldsDirty}
                          defaultValue={question.analysisText ?? ""}
                        />
                      </label>
                    </div>
                    <label>
                      选用备注（仅在来源材料中搜索）
                      <input
                        name="focus"
                        placeholder="如第 2 小问 · 离子方程式 · 缺项"
                        maxLength={160}
                        readOnly={captured || busy || orderChanged || fieldsDirty}
                        defaultValue={data.review?.focus?.[selected] ?? ""}
                      />
                    </label>
                    {orderChanged && <p>请先保存或还原题序。</p>}
                    {!captured && (
                      <>
                        <button
                          type="button"
                          className={styles.button}
                          disabled={busy || !textDirty || orderChanged}
                          onClick={save}
                        >
                          保存本题修改
                        </button>
                      </>
                    )}
                  </form>
                  {row && (
                    <IntakeEditor
                      key={data.revision + selected}
                      row={row}
                      disabled={busy || textDirty || orderChanged}
                      others={data.questions.map((q) => q.questionNo).filter((n) => n !== selected)}
                      save={saveIntake}
                      changed={setFieldsDirty}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
