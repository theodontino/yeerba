"use client";
import {intakeTasks} from "@/lib/question-bank/intake-tasks";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { IntakeWorkBar } from "./IntakeWorkBar";
import { questionAssetUrl as asset, TextBlock } from "./QuestionContent";
import { QuestionSourceViewer } from "./QuestionSourceViewer";
import type { ParsedQuestionCandidate as Candidate } from "@/lib/question-bank/paper-parser";
import { ArrowLeft, Check, FileQuestion, TriangleAlert } from "lucide-react";
import { IntakePanel, IntakeEditor, CropEditor, type Box } from "./IntakePanel";
import { requestJson } from "@/lib/api-client";
import type { Figure, SharedTaskTarget } from "@/lib/contracts/material-review";
import { locateTask,taskOffset } from "@/lib/question-bank/candidate-link";
import type { PickedPaperQuestion, ReviewData } from "./types";
import styles from "./QuestionArea.module.css";

const fail = (error: unknown) => (error instanceof Error ? error.message : "操作未完成");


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
  materialId,
  initialTask,initialNo,
  onClose,
  onCaptured,
  onPick,
  onTray,
  onBrowse,
  onDirty,
}: {
  materialId: string;
  initialTask?: SharedTaskTarget;
  initialNo?:string;
  onClose: () => void;
  onCaptured: () => void;
  onBrowse: () => void;
  onTray?:(target:SharedTaskTarget)=>void;
  onPick: (items: PickedPaperQuestion[]) => void;
  onDirty: (dirty: boolean) => void;
}) {
  const [data, setData] = useState<ReviewData>();
  const [selected, setSelected] = useState(initialNo??"");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [textDirty, setDirty] = useState(false);
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const dirty = textDirty || fieldsDirty;
  const [reload, setReload] = useState(0);
  const refreshWork = useCallback(()=>setReload(i=>i+1),[]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [peer, setPeer] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const figures = useRef(new WeakMap<HTMLFormElement, Figure[]>());
  const follow = useRef(initialTask);
  const [jump,setJump]=useState<{no:string;quote?:string;ref?:string}>();
  const focusTask = useCallback((no:string,quote?:string,ref?:string)=>{
    setSelected(no);
    setJump({no,quote,ref});
  },[]);
  useEffect(()=>{
    // Wait until React has mounted the actual editor for this question.
    if (!data || !jump || jump.no !== selected) return;
    setJump(undefined);
    layout.current?.scrollIntoView({block:"start"});
    const stem=formRef.current?.elements.namedItem("stem");
    if(!jump.quote||!(stem instanceof HTMLTextAreaElement))return;
    const options=data.questions.find(q=>q.questionNo===selected)?.options??[];
    const i=jump.ref?taskOffset(stem.value,options,jump.ref,jump.quote,data?.questions.find(q=>q.questionNo===jump.no)?.outline):stem.value.indexOf(jump.quote);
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
  const group=data?.groups?.find(g=>g.members.some(m=>m.no===selected));
  const member=group?.members.find(m=>m.no===selected);
  const memberships=data?.groups?.filter(g=>g.members.some(m=>m.no===selected))??[];
  const materials=memberships.flatMap(g=>{
    const uses=g.members.find(m=>m.no===selected)?.uses;
    return g.context.filter(c=>!uses||uses.includes(c.id)).map(c=>({...c,groupId:g.id}));
  });
  const notes = data && question ? candidateNotes(question, data) : [];
  const row = data?.intake?.rows.find((r) => r.no === selected);
  const solution = row?.solution;
  const captured = !!data?.capturedQuestionNos.includes(selected);
  const original = data?.material.fileAssetId ? asset(data.material.fileAssetId,data.material.id) : "";
  const linked = data?.review?.companion;
  const pending = data?.review?.proposal;
  const checks = data?.review?.checks ?? [];
  const adopted = data?.review?.adopted?.find((i) => i.no === selected);
  const answerOriginal = linked ? asset(linked.fileAssetId,linked.id) : original;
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
      await update({action:"prepare",answerId});
      return answerId?"答案卷已配对，可交给助教核对。":"已保留原页，可交给助教整理。";
    }, true);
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
    const shareCrops = new FormData(e.currentTarget).has("shareCrops");
    const stop = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value")==="stop";
    e.currentTarget.reset();
    void run(async () => {
      const shared = !stop;
      await update({ action: "share", shared, shareCrops: shared && shareCrops }, secret);
      return shared ? (shareCrops ? "已共享选题和题面裁图。" : "已共享选题文字，题面裁图未共享。") : "已停止共享。";
    });
  }
  function insertFigure(box: Box, position: string) {
    const form=formRef.current, size=data?.pages[box.page-1];
    if (!form || !size?.width || !size.height) return;
    const el=form.elements.namedItem(position==="stem"?"stem":"options");
    if (!(el instanceof HTMLTextAreaElement) || el.readOnly) return;
    const lines=el.value.split("\n");
    const index=position==="stem" ? lines.length-1 : Number(position);
    if (index>=lines.length) {setStatus("选项已变化，请先保存本题修改。"); return;}
    const pending=figures.current.get(form) ?? [];
    const ref="fig-"+(pending.length+1), tag="![图]("+ref+")";
    pending.push({page:box.page,ref,top:1000*box.y/size.height,bottom:1000*(box.y+box.h)/size.height,
      left:1000*box.x/size.width,right:1000*(box.x+box.w)/size.width});
    figures.current.set(form,pending);
    lines[index] += " "+tag;
    el.value=lines.join("\n");
    const start=el.value.indexOf(tag);
    el.focus(); el.setSelectionRange(start,start+tag.length);
    mark(true);
    setStatus("已插入配图标记。可移动到对应文字之间，保存本题修改后生效。");
  }
  function editPayload() {
    const form = new FormData(formRef.current!);
    const visible = ["stem","options","sharedStem"].map(k=>String(form.get(k)??"")).join("\n");
    const placed = figures.current.get(formRef.current!)?.filter(f=>visible.includes("]("+f.ref+")"));
    return {
      questionNo: selected,
      ...(placed?.length ? {figures:placed} : {}),
      ...(group?{materials:materials?.map((c,i)=>({id:c.id,groupId:c.groupId,text:String(form.get("context"+i)??c.text)}))}:
        {sharedStemText:String(form.get("sharedStem")??"").trim()||null}),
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
      return `第 ${selected} 题修改已保存，仍标为待核。${data?.review?.shared ? "本次修改已停止共享。" : ""}`;
    });
  }
  function saveIntake(action: Record<string, unknown>, message: string) {
    void run(async () => {
      await update(action);
      if (action.action === "locate" && typeof action.no === "string") setSelected(action.no);
      return message + (data?.review?.shared ? "已停止共享。" : "");
    });
  }
  const word = data?.docx && !data.pageRasterAssetIds.length;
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
              ? `已保存 ${data.questions.length} 道题 · 教师修订 ${data.review?.saved?.length ?? 0} 道 · 教师确认收录 ${data.capturedQuestionNos.length} 道`
              : "正在读取候选…"}
          </p>
        </div>
        {data?.pdf &&
          !data.review && !data.layoutPending &&
          !data.intake.rows.some((r) => r.hasEdits||r.suggested) &&
          !data.capturedQuestionNos.length && (
            <button
              type="button"
              className={styles.button}
              disabled={busy || dirty || orderChanged}
              onClick={() => prepare()}
            >
              {busy ? "处理中…" : "准备原页"}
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
              {"关联答案卷"}
            </button>
          </div>
        )}
      {data?.questions.length && data.manualRegionReason ? (
        <p role="status">{data.manualRegionReason}</p>
      ) : null}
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
      {data&&(data.intake.rows.length>0||data.pages.length>0)&&<IntakeWorkBar url={url} materialId={materialId} companion={data.review?.companion?.title} nativeWord={data.docx&&!data.pageRasterAssetIds.length} revision={data.revision} locked={busy||dirty||orderChanged}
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
          }}
          save={saveIntake}
          run={run}
          stems={Object.fromEntries(data.questions.map((q) => [q.questionNo, q.stemText]))}
        />
      )}
      {data && !captured && (
        <CropEditor
          materialId={materialId}
          key={data.revision + selected}
          selected={selected}
          pages={data.pages}
          rasters={data.pageRasterAssetIds}
          figure={question?.regions.length ? { page:question.pageStart, options:question.options,
            disabled:busy||fieldsDirty||orderChanged, insert:insertFigure } : undefined}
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
            <summary className={styles.quiet}>备课选题与助教共享 · 独立于教师确认收录</summary>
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
                <form onSubmit={share} key={data.revision}>
                  <label><input name="shareCrops" type="checkbox" defaultChecked={!!data.review?.shared && !!data.review.shareCrops} /> 同时允许按题查看裁图。请核对局部图和原题框内无作答或个人信息，图片可能交给外部模型。</label>
                  {data.review?.shared && <small>{data.review.shareCrops ? "已允许按题查看裁图，取消勾选可只保留文字共享。" : "当前共享文字，未共享裁图。"}</small>}
                  <input
                    name="secret"
                    type="password"
                    autoComplete="off"
                    placeholder="教师确认凭据"
                    aria-label="共享确认凭据"
                    required
                  />
                  <button type="submit" disabled={dirty || busy || orderChanged} className={styles.button}>
                    {data.review?.shared ? "更新共享范围" : "确认共享选题"}
                  </button>
                  {data.review?.shared && <button type="submit" value="stop" disabled={dirty || busy || orderChanged} className={styles.quiet}>停止共享</button>}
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
                      {item.wordLines ? "第 "+item.wordLines.join("–")+" 段" :
                        "第 "+item.pageStart+(item.pageEnd>item.pageStart?"–"+item.pageEnd:"")+" 页"} ·{" "}
                      {taken
                        ? "已收题"
                        : data.review?.saved?.includes(no)
                          ? "已保存修改"
                          : state?.answerHolds?.length ? "有设问留空" : state?.solution ? "AI 解答待核" : issues[0] || "待核对"}
                    </small>
                    {state && (
                      <small className={state.gaps.length ? styles.gold : undefined}>
                        {state.note.excluded ? "已排除" :
                          state.gaps.find(gap => gap !== issues[0]) || (state.gaps.length ? "待核对" : "可确认收录")}
                      </small>
                    )}
                    {data.review?.focus?.[no] && <small>{data.review.focus[no]}</small>}
                  </button>
                );
              })}
            </nav>
            {question && (
              <div className={styles.intakeMain}>
                <QuestionSourceViewer key={selected} data={data} question={question} url={url} images={row?.images ?? []}/>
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
                    key={JSON.stringify([data.revision, selected, captured])}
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
                      <summary>{group ? (group.title||"题组")+" · 第 "+(group.members.indexOf(member!)+1)+" / "+group.members.length+" 题" : "共用题干"}</summary>
                      {memberships.length>1&&<p>共用 {memberships.length} 组材料 · {memberships.map(g=>g.title||g.id).join("、")}</p>}
                      {group&&<p>同组 {group.members.map(m=>m.no).join("、")}{member?.dependsOn?.length?"　依赖前问 "+member.dependsOn.join("、"):""}</p>}
                      {materials?.map((c,i)=><label key={c.id}>共用材料 {c.id}{c.page?" · 第 "+c.page+" 页":""} · 修改会同步到引用它的题目
                        <textarea name={"context"+i} rows={4} defaultValue={c.text} readOnly={captured||busy||orderChanged||fieldsDirty}/>
                      </label>)}
                      {(!group||!!member?.dependsOn?.length)&&<>
                      <textarea
                        aria-label="共用题干"
                        name="sharedStem"
                        rows={3}
                        readOnly={!!group || captured || busy || orderChanged || fieldsDirty}
                        defaultValue={question.sharedStemText ?? ""}
                      /></>}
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
                    {question.diagramRefs.length > 0 && !word && <details className={styles.sharedBox}>
                      <summary>查看已保存的图文位置</summary>
                      <TextBlock text={[question.sharedStemText, question.stemText, ...question.options].filter(Boolean).join("\n")}
                        allowed={row?.images ?? []} refs={question.diagramRefs} />
                    </details>}
                    {!captured && !!row?.answerHolds?.length && (
                      <aside className={styles.checkNote}>
                        <strong>目前仍不可靠 · 以下设问留空</strong>
                        {row.answerHolds.map(h => <p key={h.ref}>{h.part || "本题"}　{h.reason}</p>)}
                        <small>仍可检索。使用时先核对原卷或配套解析。</small>
                      </aside>
                    )}
                    {!captured && row?.comparison && (
                      <details className={styles.checkNote}>
                        <summary>对照原卷答案与历史试解</summary>
                        <p>原卷　{question.answerText}</p>
                        <p>历史试解　{row.comparison.answer}</p>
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
