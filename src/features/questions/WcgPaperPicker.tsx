"use client";
import { useState } from "react";
import { hasProductCapability } from "@/lib/product-edition";
import { requestJson } from "@/lib/api-client";
import styles from "./QuestionArea.module.css";

type FileInfo = { id: string; title: string; sizeBytes: number; modifiedAt: string };
type Selection = { query: string; extension: string; offset: number };
type Received = { material: { id: string; title: string }; deduplicated: boolean; count: number };
function bridge<T>(body: object) {
  return requestJson<T>("/api/questions/materials", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-st-material-source": "wcg" },
    body: JSON.stringify(body),
  });
}
export default function WcgPaperPicker({ reader, finish }: { reader: "qwen" | "basic"; finish: (items: Received[], notice: string) => void }) {
  const [scope, setScope] = useState<Selection>();
  const [data, setData] = useState<{ files: FileInfo[]; more: boolean }>();
  const [selected, setSelected] = useState<FileInfo[]>([]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  if (!hasProductCapability("wecomIntegration")) return null;
  async function find(s: Selection) {
    if (!s.query.trim() || busy) return;
    setBusy(true);
    setData(undefined);
    setSelected([]);
    setNotice("");
    try {
      const page = await bridge<{ files: FileInfo[]; more: boolean }>({ action: "wcgFind", ...s });
      setScope(s);
      setData(page);
      if (!page.files.length) setNotice("本页没有匹配的本机附件。请确认原件已下载，或调整检索词。");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "WCG 检索失败");
    } finally {
      setBusy(false);
    }
  }
  async function receive() {
    if (!scope || busy) return;
    setBusy(true);
    const results: Received[] = [],
      failed: string[] = [];
    for (const item of selected) {
      setNotice(`正在接收 ${results.length + failed.length + 1} / ${selected.length} · ${item.title}`);
      try {
        results.push(await bridge<Received>({ action: "wcgReceive", reader, ...scope, selection: item }));
      } catch (e) {
        failed.push(item.title + " · " + (e instanceof Error ? e.message : "接收失败"));
      }
    }
    setBusy(false);
    const msg = `已接收 ${results.length} 份，其中复用 ${results.filter((r) => r.deduplicated).length} 份。${failed.join("　")}`;
    setNotice(msg);
    if (results.length) finish(results, msg);
  }
  return (
    <details className={styles.intakeBatch}>
      <summary>从 WCG 收试卷 · 本机实验桥</summary>
      <p>
        仅查本机已有附件。选中的文件会由 WCG 暂存并交给叶儿粑解析，原件不动。请避开带姓名、作答或批改的学生卷。
      </p>
      <form
        className={styles.materialLine}
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void find({ query: String(f.get("term")).trim(), extension: String(f.get("kind")), offset: 0 });
        }}
      >
        <input
          name="term"
          type="search"
          placeholder="文件名关键词"
          aria-label="WCG 文件名"
          maxLength={100}
          required
        />
        <select name="kind" aria-label="附件格式">
          {["pdf", "docx", "png", "jpg", "jpeg"].map((k) => (
            <option key={k} value={k}>
              {k.toUpperCase()}
            </option>
          ))}
        </select>
        <button className={styles.button} disabled={busy}>
          查询本机附件
        </button>
      </form>
      {scope && data && (
        <>
          <p>
            检索「{scope.query}」 · {scope.extension.toUpperCase()} · 单份上限 64 MB
          </p>
          {data.files.map((f) => (
            <label className={styles.materialLine} key={f.id}>
              <input
                type="checkbox"
                disabled={busy}
                checked={selected.includes(f)}
                onChange={() =>
                  setSelected(selected.includes(f) ? selected.filter((i) => i !== f) : [...selected, f])
                }
              />
              {f.title} · {Math.ceil(f.sizeBytes / 1024)} KB · {f.modifiedAt}
            </label>
          ))}
          <div className={styles.materialLine}>
            {!!scope.offset && (
              <button
                className={styles.quiet}
                type="button"
                disabled={busy}
                onClick={() => void find({ ...scope, offset: scope.offset - 30 })}
              >
                上一页附件
              </button>
            )}
            {data.more && (
              <button
                className={styles.quiet}
                type="button"
                disabled={busy}
                onClick={() => void find({ ...scope, offset: scope.offset + 30 })}
              >
                下一页附件
              </button>
            )}
            <button
              type="button"
              className={styles.primary}
              disabled={!selected.length || busy}
              onClick={() => void receive()}
            >
              接收并拆题（{selected.length}）
            </button>
          </div>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </details>
  );
}
