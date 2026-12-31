"use client";
import { useEffect, useState } from "react";
import { Pause, Play } from "lucide-react";
import { requestJson } from "@/lib/api-client";
import type { IntakeProgress } from "@/lib/contracts/question-intake";
import styles from "./QuestionArea.module.css";

type Status = IntakeProgress & { revision: string; batchActive: boolean };

export function IntakeWorkBar({
  url,
  nativeWord,
  revision,
  locked,
  shared,
  refresh,
  select,
}: {
  url: string;
  nativeWord: boolean;
  revision: string;
  locked: boolean;
  shared: boolean;
  refresh: () => void;
  select: (no: string, quote?: string, ref?: string) => void;
}) {
  const [work, setWork] = useState<Status>();
  const [sending, setSending] = useState(false);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await requestJson<Status>(url + "?work=1", { signal: stop.signal });
        if (stop.signal.aborted) return;
        setWork(next);
        if (!next.running && !locked && next.revision !== revision) {
          refresh();
          return;
        }
        if (next.running || shared || next.batchActive) timer = setTimeout(read, next.running ? 2200 : 8000);
      } catch {
        if (!stop.signal.aborted) setError("进度读取中断，请刷新后继续。");
      }
    }
    void read();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [url, revision, locked, shared, tick, refresh]);

  async function send(action: "runLocal" | "pauseWork") {
    setSending(true);
    setError("");
    try {
      await requestJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-st-material-source": "local" },
        body: JSON.stringify({ action, revision }),
      });
      setTick((t) => t + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "请检查本机服务");
    } finally {
      setSending(false);
    }
  }
  if (!work) return error ? <p role="alert">{error}</p> : null;
  const { running, completed, remaining, partial, held, total } = work;
  const solveCount = work.review.pendingSolutions?.length ?? 0;
  const canContinue = !!work.agentPaper && (remaining.length > 0 || solveCount > 0);
  const actor = running?.source === "local" ? "本机 Qwen" : "外部助教";
  return (
    <section className={styles.intakeWork} aria-label="收题进度">
      {work.coverage&&<details open={!!(work.coverage.repairs.length||work.coverage.missing.length||work.coverage.unread.length)}>
        <summary>结构初查 · 已定位 {work.coverage.captured} 题 · 有简述 {work.coverage.described} · 待修 {work.coverage.repairs.length} · 缺题 {work.coverage.missing.length}</summary>
        {!!work.coverage.unread.length&&<p>目录待补页　{work.coverage.unread.join("、")}</p>}
        {!!work.coverage.missing.length&&<p>缺少题号　{work.coverage.missing.join("、")}</p>}
        {work.coverage.repairs.map(x=><p key={x.no}>第 {x.no} 题 · {x.reason}</p>)}
        <small>题号齐全只表示已有记录。以原卷抽查和检索结果为准。</small>
      </details>}
      <div className={styles.materialLine} aria-live="polite">
        <strong>
          {running?.locating
            ? (work.message ?? "按原页拆题、配答案")
            : (work.layout ?? "已整理 " + completed.length + " / " + total + " 题")}
        </strong>
        <progress
          value={running?.locating ? undefined : completed.length}
          max={Math.max(total, 1)}
          aria-label="已完成预标注"
        />
        <span>
          待整理 {remaining.length} · 可选补解 {solveCount} · 已跳过 {held.length}
        </span>
        {running ? (
          <>
            <span>
              {actor} ·{" "}
              {running.stopping
                ? "等待在途题目完成"
                : running.locating
                  ? "正在核对原卷"
                  : running.numbers.length
                    ? (running.source === "local" ? "正在整理第 " : "正在标注第 ") + running.numbers.join("、") + " 题"
                    : "排队中"}
            </span>
            <button
              type="button"
              className={styles.button}
              disabled={sending || running.stopping}
              onClick={() => void send("pauseWork")}
            >
              <Pause size={13} />
              {running.source === "agent" ? "收回任务" : "暂停"}
            </button>
          </>
        ) : work.batchActive ? (
          <span>已交本机批次，进度会自动更新</span>
        ) : (
          (canContinue || work.layout) && (
            <>
              <button
                type="button"
                className={styles.primary}
                disabled={locked || sending}
                onClick={() => void send("runLocal")}
              >
                <Play size={13} />
                {work.layout
                  ? "继续千问自主录卷"
                  : completed.length || partial.length
                    ? "本机 Qwen 继续整理"
                    : "交给本机 Qwen"}
              </button>
            </>
          )
        )}
      </div>
      {work.archiveNote && <p>仅归档 · {work.archiveNote}</p>}
      {work.agentPaper && !work.archiveNote && <small>
        {nativeWord ? (work.agentPaper.read ? "已读 Word 原文" : "待读 Word 原文") : "已读原卷 "+work.agentPaper.read+" / "+work.agentPaper.pages+" 页"} · 已交回 {total}{work.agentPaper.expected ? " / "+work.agentPaper.expected : ""} 题
        {!!work.agentPaper.missing.length && " · 待交齐 "+work.agentPaper.missing.join("、")}
      </small>}
      {error ? <p role="alert">{error}</p> : !running && work.message && <p role="status">{work.message}</p>}
      {!!(partial.length || held.length || work.review.answer.length || work.review.figure.length) && (
        <details>
          <summary>
            核对疑点 · 待补设问 {partial.length} 题 · 缺原答案 {work.review.answer.length} 题
            {!!work.review.drafts?.length && `（其中 ${work.review.drafts.length} 题有 AI 参考解答）`}
            {!!work.review.withheld?.length && ` · ${work.review.withheld.length} 题有留空`} · 待核图{" "}
            {work.review.figure.length} 题
          </summary>
          <div className={styles.materialLine}>
            {[
              ...partial.map((no) => ({ no, reason: "有待补设问" })),
              ...work.review.answer.map((no) => ({ no, reason: work.review.withheld?.includes(no)
                ? "有设问留空" : work.review.drafts?.includes(no) ? "核对 AI 参考解答" : "答案待补" })),
              ...work.review.figure.map((no) => ({ no, reason: "图意待核" })),
              ...held,
            ].map(({ no, reason }, idx) => (
              <button
                key={idx}
                type="button"
                className={styles.button}
                disabled={locked}
                onClick={() => select(no)}
              >
                第 {no} 题 · {reason}
              </button>
            ))}
          </div>
        </details>
      )}
      {!running && !work.batchActive && canContinue && (
        <small>
          按已保存题序处理，结果仅供核对。
          {shared ? "本机交回后会停止共享。" : "要让其他助教接手，可在下方共享选题。"}
        </small>
      )}
      {!!total && (
        <TaskLookup
          key={revision}
          url={url}
          select={select}
          disabled={locked || !!work.layout || !!running?.locating}
        />
      )}
    </section>
  );
}

type Matches = {
  matches: number;
  nextOffset: number | null;
  items: {
    no: string;
    part: string;
    ref: string;
    quote: string;
    answer: string | null;
    parentAnswer?: { part: string; text: string };
    kind?: string;
    review: string[];
    matchReasons?: string[];
    qualityFlags?: string[];
    pages?: number[];
    wordLines?: [number,number];
  }[];
};

function TaskLookup({
  url,
  select,
  disabled,
}: {
  url: string;
  select: (no: string, quote?: string, ref?: string) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Matches>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function find(term: string, offset = 0) {
    if (!term.trim() || busy) return;
    setQuery(term);
    setError("");
    setBusy(true);
    try {
      const data = await requestJson<Matches>(url + "?find=" + encodeURIComponent(term) + "&offset=" + offset);
      setFound((prev) => (prev && offset ? { ...data, items: [...prev.items, ...data.items] } : data));
    } catch {
      setError("未能读取设问，请刷新后再查。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className={styles.taskLookup}>
      <summary>按小问查找原题和答案</summary>
      <div className={styles.materialLine}>
        <input
          value={query}
          className={styles.field}
          aria-label="查找本卷设问"
          maxLength={100}
          disabled={busy || disabled}
          onChange={(e) => {
            setQuery(e.target.value);
            setFound(undefined);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void find(query);
            }
          }}
          placeholder="空格同时满足，? 优先，- 排除"
        />
        <button
          className={styles.primary}
          type="button"
          disabled={disabled || busy || !query.trim()}
          onClick={() => void find(query)}
        >
          查找
        </button>
        {["离子方程式书写", "缺项配平", "电极反应式书写"].map((s) => (
          <button
            className={styles.button}
            type="button"
            disabled={disabled || busy}
            key={s}
            onClick={() => void find(s)}
          >
            {s}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {found && (
        <>
          <p role="status">
            本卷命中 {found.matches} 处设问，可直接选题，使用时核验。题面有疑点的项目请看上方核对清单。
          </p>
          {found.items.map((t) => (
            <article key={t.no + "/" + t.ref}>
              <button
                type="button"
                disabled={disabled}
                className={styles.button}
                onClick={() => select(t.no, t.quote, t.ref)}
              >
                核对第 {t.no} 题 {t.part}　›
              </button>
              <span>
                {t.kind} · {t.wordLines ? "Word 第 "+t.wordLines.join("–")+" 段" : t.pages?.length ? "第 "+t.pages[0]+" 页起" : "核对原件"}
              </span>
              <div>{t.quote}</div>
              {t.matchReasons?.length ? <small>{t.matchReasons.join("　")}</small> : null}
              {!!t.qualityFlags?.length && <strong>{t.qualityFlags.join(" · ")}</strong>}
              {t.answer && <p>原卷答案　{t.answer}</p>}
              {t.parentAnswer && (
                <p>
                  原卷第 {t.parentAnswer.part} 问合列答案　{t.parentAnswer.text}
                </p>
              )}
              {!!t.review.length && <small>{t.review.join(" · ")}</small>}
            </article>
          ))}
          {found.nextOffset !== null && (
            <button
              type="button"
              className={styles.button}
              disabled={busy || disabled}
              onClick={() => void find(query, found.nextOffset!)}
            >
              继续查看
            </button>
          )}
        </>
      )}
    </details>
  );
}
