"use client";

import { useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { requestJson } from "@/lib/api-client";
import type { SemanticBlock } from "@/lib/question-bank/semantic-ir";
import { QuestionImage } from "./QuestionContent";
import styles from "./QuestionArea.module.css";

type Props = {
  questionId: string;
  versionId: string;
  annotations: { id: string; dimension: string; tag: string }[];
  blocks: SemanticBlock[];
  refresh: () => void;
};

export function QuestionVerification({ questionId, versionId, annotations, blocks, refresh }: Props) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<string[]>([]);
  const [check, setCheck] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const related = annotations.filter(a =>
    ["prerequisite_knowledge", "prerequisite_check", "image_semantics"].includes(a.dimension));
  const tags = [...new Set(related.filter(a => a.dimension === "prerequisite_knowledge").map(a => a.tag))];
  const images = [...new Map(blocks.filter(b => b.kind === "image_ref").map(b => [b.assetId, b])).values()];
  const ready = images.every(i => loaded.includes(i.assetId));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !ready) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const extra = String(data.get("extra") ?? "").split(/[,，、\n]/).map(t => t.trim()).filter(Boolean);
    const secret = form.elements.namedItem("secret") as HTMLInputElement;
    secret.value = "";
    setBusy(true);
    setError("");
    try {
      await requestJson("/api/questions/network", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-st-teacher-confirmation": String(data.get("secret")) },
        body: JSON.stringify({
          action: "verify", questionId, versionId, check,
          expectedAnnotationIds: related.map(a => a.id),
          prerequisites: [...new Set([...tags, ...extra])],
          images: images.map(i => ({ assetId: i.assetId, description: data.get("image-" + i.assetId) })),
        }),
      });
      refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "本版核查未保存");
    } finally {
      setBusy(false);
    }
  }

  return <details onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) { setLoaded([]); setCheck(""); setError(""); }
  }}>
    <summary className={styles.quiet}><ChevronRight size={13} aria-hidden="true" />核查先备与图意</summary>
    {open && <form onSubmit={submit} className="space-y-3 p-2 text-sm">
      {tags.length > 0 && <p>请核对已有先备知识，确认后将沿用这些标签。<br />{tags.join("、")}</p>}
      <div className={styles.buttonRow}>
        <label><input type="radio" name="check" required disabled={tags.length > 0}
          onChange={() => setCheck("checked_none")} /> 无先备知识</label>
        <label><input type="radio" name="check" required
          onChange={() => setCheck("checked_with_prerequisites")} /> 有先备知识</label>
      </div>
      {check === "checked_with_prerequisites" && <label className="block">追加先备知识
        <input name="extra" className={styles.field} required={!tags.length} placeholder="多项用顿号分隔" />
      </label>}
      {images.map((image, index) => <div key={image.assetId}>
        <QuestionImage image={image} onLoad={() => setLoaded(ids => [...ids, image.assetId])} />
        <label>图 {index + 1} 关键图意
          <textarea name={"image-" + image.assetId} className={styles.field} required maxLength={2000}
            defaultValue={image.semanticDescription ?? ""} placeholder="对照上图核实条件、标记和关系" />
        </label>
      </div>)}
      {!ready && <p className={styles.gold}>请等全部图片显示后再确认。缺图时请先修订题目。</p>}
      <label className="block">核查确认凭据
        <input className={styles.field} type="password" name="secret" required minLength={12} autoComplete="off" />
      </label>
      <button className={styles.primary} disabled={busy || !ready}>确认本版核查</button>
      {error && <p role="alert">{error}</p>}
    </form>}
  </details>;
}
