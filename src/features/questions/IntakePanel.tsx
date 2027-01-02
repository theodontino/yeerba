"use client";
import { useState, type FormEvent } from "react";
import { dimensions, questionKinds } from "@/lib/contracts/question-network";
import type { IntakeNote, IntakeSheet, IntakeResult } from "@/lib/contracts/question-intake";
import { requestJson } from "@/lib/api-client";
import styles from "./QuestionArea.module.css";

type Save = (action: Record<string, unknown>, message: string) => void;
type Row = IntakeSheet["rows"][number];
const names = (n: IntakeNote, dimension: string) =>
  n.labels
    .filter((l) => l.dimension === dimension)
    .map((t) => t.tag)
    .join("、");
const ready = (r: Row) => !r.note.excluded && !r.gaps.length;
export function IntakePanel({
  sheet,
  url,
  revision,
  disabled,
  select,
  save,
  run,
  stems,
}: {
  sheet: IntakeSheet;
  url: string;
  revision: string;
  disabled: boolean;
  select: (no: string) => void;
  save: Save;
  run: (job: () => Promise<string>) => Promise<void>;
  stems: Record<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const [nos, setNos] = useState<string[]>([]);
  const [receipt, setReceipt] = useState<IntakeResult>();
  const { rows, exam } = sheet;
  const eligible = rows.filter(ready);
  const proposals = rows.filter((r) => r.suggested && !r.hasEdits && !r.note.excluded && !r.unfinished);
  const skipped = rows.filter((r) => r.note.excluded).length;
  function publish(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const secret = String(new FormData(form).get("verifier") ?? "");
    form.reset();
    void run(async () => {
      const result = await requestJson<IntakeResult>(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-st-teacher-confirmation": secret },
        body: JSON.stringify({
          action: "publish",
          revision,
          confirmed: true,
          selected: rows.filter((r) => nos.includes(r.no)).map(({ no, stamp }) => ({ no, stamp })),
        }),
      });
      setReceipt(result);
      setNos([]);
      setOpen(!!result.failed.length);
      return (
        `新增 ${result.added} 题 · 复用 ${result.reused} 题 · 已收录 ${result.unchanged} 题 · 失败 ${result.failed.length} 题` +
        result.failed.map((f) => "　" + f.no + " · " + f.reason).join("")
      );
    });
  }
  function source(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget));
    save(
      { action: "source", exam: { ...data, year: Number(data.year) } },
      "已保存考试出处，确认收录时将关联本卷题目。",
    );
  }
  return (
    <section className={styles.intakeBatch} aria-label="标注审核">
      <div className={styles.materialLine}>
        <strong>标注与收录</strong>
        <span>已保存的题可直接进篮、组卷，使用时核验。</span>
        <span>
          可确认收录 {eligible.length} · 标注待补 {rows.length - eligible.length - skipped} · 已排除 {skipped}
        </span>
        {proposals.length > 1 && (
          <button
            className={styles.button}
            type="button"
            disabled={disabled}
            onClick={() =>
              save({ action: "combineSuggestions" }, "已将助教建议并入待审清单，已有手工标注的题保持原样。")
            }
          >
            将 {proposals.length} 题助教建议并入待审
          </button>
        )}
        {rows.length > 0 && (
          <button
            className={styles.primary}
            type="button"
            aria-expanded={open}
            disabled={disabled}
            onClick={() => setOpen(!open)}
          >
            {open ? "收起清单" : "教师确认收录（可选）"}
          </button>
        )}
      </div>
      {receipt && receipt.failed.length > 0 && (
        <p role="alert">{receipt.failed.map((f) => f.no + " · " + f.reason).join("，")}</p>
      )}
      {open && (
        <section aria-label="收录清单">
          <details>
            <summary>考试出处 · {exam ? exam.paperKey : "未登记，暂不计入考频"}</summary>
            <form onSubmit={source} className={styles.materialLine}>
              {(
                [
                  ["paperKey", "卷名"],
                  ["school", "学校"],
                  ["district", "地区"],
                  ["kind", "考试类型"],
                  ["year", "年份"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  {label}{" "}
                  <input
                    name={key}
                    type={key === "year" ? "number" : "text"}
                    size={key === "paperKey" ? 21 : 10}
                    defaultValue={exam?.[key]}
                    required
                  />
                </label>
              ))}
              <button className={styles.button} disabled={disabled}>
                保存出处
              </button>
              {exam && (
                <button
                  type="button"
                  className={styles.quiet}
                  disabled={disabled}
                  onClick={() => save({ action: "source", exam: null }, "已清除本卷待登记出处")}
                >
                  取消登记
                </button>
              )}
            </form>
          </details>
          <div className={styles.materialLine}>
            <button
              type="button"
              className={styles.button}
              disabled={disabled || !eligible.length}
              onClick={() => setNos(eligible.slice(0, 100).map((r) => r.no))}
            >
              勾选可收录题
            </button>
            <button type="button" className={styles.quiet} onClick={() => setNos([])}>
              清空勾选
            </button>
            <span>每批最多 100 题。点题号对照原页，展开查看全部标注。</span>
          </div>
          <div className={styles.intakeScroll}>
            {rows.map((r) => (
              <div key={r.no} className={styles.intakeLine}>
                <input
                  aria-label={"收录第 " + r.no + " 题"}
                  type="checkbox"
                  checked={nos.includes(r.no)}
                  disabled={disabled || !ready(r) || (nos.length >= 100 && !nos.includes(r.no))}
                  onChange={() => setNos(nos.includes(r.no) ? nos.filter((n) => n !== r.no) : [...nos, r.no])}
                />
                <button
                  className={styles.quiet}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    select(r.no);
                    setOpen(false);
                  }}
                >
                  第 {r.no} 题
                </button>
                <details>
                  <summary>
                    {stems[r.no]?.slice(0, 58)}　{names(r.note, "exam_pattern") || "考法待补"}
                  </summary>
                  <p>{stems[r.no]}</p>
                  <p>
                    {r.note.labels
                      .map((t) => (t.part ? t.part + " " : "") + dimensions[t.dimension] + " · " + t.tag)
                      .join("　")}
                  </p>
                  {r.note.noPrerequisites && <p>已指定无先备</p>}
                  {r.note.imageNotes.map((v, i) => (
                    <p key={i}>
                      图 {i + 1} · {v}
                    </p>
                  ))}
                  {r.note.relation && (
                    <p>
                      {questionKinds[r.note.relation.kind]} · 第 {r.note.relation.peer} 题 ·{" "}
                      {r.note.relation.reason}
                    </p>
                  )}
                </details>
                <span className={r.gaps.length ? styles.gold : undefined}>
                  {r.note.excluded
                    ? "已排除"
                    : r.gaps.join("、") ||
                      (r.note.duplicate === "reuse" ? "仅追加出处" : r.warnings.join("、") || "可收录")}
                </span>
              </div>
            ))}
          </div>
          {exam && (
            <p>
              将登记 {exam.district} · {exam.school} · {exam.year} · {exam.kind} · {exam.paperKey}
            </p>
          )}
          {sheet.canConfirm ? (
            <form onSubmit={publish} className={styles.materialLine} key={JSON.stringify(nos)}>
              <label>
                <input type="checkbox" required /> 已逐题核对原件、内容、标签和先备
              </label>
              <input
                type="password"
                autoComplete="off"
                required
                aria-label="收录确认凭据"
                placeholder="教师确认凭据"
                name="verifier"
              />
              <button className={styles.primary} disabled={disabled || !nos.length}>
                确认收录 {nos.length} 题
              </button>
            </form>
          ) : (
            <p className={styles.gold}>
              本机尚未设置教师确认凭据。可先保存修订，设置凭据并重启叶儿粑后继续确认收录。
            </p>
          )}
        </section>
      )}
    </section>
  );
}

export function IntakeEditor({
  row,
  disabled,
  others,
  save,
  changed,
}: {
  row: Row;
  disabled: boolean;
  others: string[];
  save: Save;
  changed: (flag: boolean) => void;
}) {
  const [note, setNote] = useState(row.note);
  const [dimension, setDimension] = useState("knowledge_point");
  const [part, setPart] = useState("");
  const [tag, setTag] = useState("");
  const [reviewed, setReviewed] = useState(!row.suggested);
  function patch(update: Partial<IntakeNote>) {
    setNote({ ...note, ...update });
    changed(true);
  }
  function add() {
    if (!tag.trim()) return;
    if (!note.labels.some((t) => t.tag === tag.trim() && t.part === part && t.dimension === dimension))
      patch({
        labels: [...note.labels, { dimension, part, tag: tag.trim(), evidence: "" }],
        noPrerequisites: dimension === "prerequisite_knowledge" ? false : note.noPrerequisites,
      });
    setTag("");
  }
  function mergeProposal() {
    const labels = [...note.labels];
    for (const t of row.suggested!.labels)
      if (!labels.some((a) => a.dimension === t.dimension && a.part === t.part && a.tag === t.tag))
        labels.push(t);
    patch({
      labels,
      relation: row.suggested?.relation ?? note.relation,
      noPrerequisites: note.noPrerequisites && !labels.some((t) => t.dimension === "prerequisite_knowledge"),
    });
    setReviewed(true);
  }
  const prereqs = names(note, "prerequisite_knowledge");
  return (
    <fieldset disabled={disabled} className={styles.intakeMarks}>
      <legend>入库标注 · {row.hasEdits ? "已保存" : "本机初标，待核对"}</legend>
      {!!row.gaps.length && <p className={styles.gold}>{row.gaps.join(" · ")}</p>}
      {row.suggested && !reviewed && (
        <div className={styles.materialLine}>
          <strong>助教候选</strong>
          {row.suggested.labels.map((t, i) => (
            <span key={i}>
              {t.part} {dimensions[t.dimension]} · {t.tag}（{t.evidence}）
            </span>
          ))}
          {row.suggested.relation && (
            <span>
              {questionKinds[row.suggested.relation.kind]} · 第 {row.suggested.relation.peer} 题
            </span>
          )}
          <button type="button" className={styles.button} onClick={mergeProposal}>
            加入待核标注
          </button>
          <button
            type="button"
            className={styles.quiet}
            onClick={() => {
              setReviewed(true);
              changed(true);
            }}
          >
            不用这批建议
          </button>
        </div>
      )}
      <div className={styles.materialLine}>
        {note.labels.map((t, i) => (
          <button
            className={styles.intakeChip}
            type="button"
            key={i}
            title={"依据　" + (t.evidence || "教师编辑") + "　点击移除"}
            onClick={() => patch({ labels: note.labels.filter((_, j) => j !== i) })}
          >
            {t.part} {dimensions[t.dimension]} · {t.tag} ×
          </button>
        ))}
      </div>
      <div className={styles.materialLine}>
        <select value={part} aria-label="标注位置" onChange={(e) => setPart(e.target.value)}>
          <option value="">整题</option>
          {row.parts.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select value={dimension} aria-label="入库标注维度" onChange={(e) => setDimension(e.target.value)}>
          {Object.entries(dimensions).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <input
          aria-label="标签名称"
          value={tag}
          maxLength={120}
          placeholder="添加标签"
          onChange={(e) => setTag(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className={styles.button} onClick={add}>
          添加
        </button>
      </div>
      <div className={styles.materialLine}>
        <label>
          原题分值{" "}
          <input
            style={{ width: 76 }}
            type="number"
            min={0.1}
            step="any"
            value={note.score ?? ""}
            placeholder="未知"
            onChange={(e) => patch({ score: e.target.value ? Number(e.target.value) : null })}
          />
        </label>
        {prereqs ? (
          <span>先备 · {prereqs}</span>
        ) : (
          <label>
            <input
              type="checkbox"
              checked={note.noPrerequisites}
              onChange={(e) => patch({ noPrerequisites: e.target.checked })}
            />{" "}
            核实无先备知识
          </label>
        )}
      </div>
      {row.images.map((id, i) =>
        id === "missing" ? (
          <p key={i}>请补齐原图。</p>
        ) : (
          <div key={i}>
            {id !== "original" && (
              // eslint-disable-next-line @next/next/no-img-element -- retain private source assets
              <img
                width={180}
                alt="嵌入配图"
                src={"/api/question-assets/" + encodeURIComponent(id) + "/content"}
              />
            )}
            <label>
              图 {i + 1} · {id === "original" ? "核实蓝框包含完整图表" : "核实配图"}
              <textarea
                value={note.imageNotes[i] ?? ""}
                placeholder="填写图中解题必需的信息"
                onChange={(e) =>
                  patch({
                    imageNotes: row.images.map((_, j) =>
                      i === j ? e.target.value : (note.imageNotes[j] ?? ""),
                    ),
                  })
                }
              />
            </label>
          </div>
        ),
      )}
      {(row.duplicate || row.warnings.some((w) => w.includes("同题干"))) && (
        <div className={styles.materialLine}>
          <b>同题干 · {row.duplicate?.title ?? "本卷"}</b>
          <select
            aria-label="重题处理"
            value={note.duplicate ?? ""}
            onChange={(e) => patch({ duplicate: (e.target.value || null) as IntakeNote["duplicate"] })}
          >
            <option value="">请选择处理方式</option>
            {row.duplicate?.reusable && <option value="reuse">沿用原题，仅追加出处</option>}
            <option value="separate">已核对差异，作为独立题</option>
          </select>
        </div>
      )}
      {others.length > 0 && (
        <details open={!!note.relation}>
          <summary>
            {row.similar
              ? "与第 " + row.similar.no + " 题共有「" + row.similar.basis + "」 · 核对关系"
              : "关联同卷题目"}
          </summary>
          <div className={styles.materialLine}>
            <select
              aria-label="关联题号"
              value={note.relation?.peer ?? ""}
              onChange={(e) =>
                patch({ relation: e.target.value ? { peer: e.target.value, kind: "near", reason: "" } : null })
              }
            >
              <option value="">不登记关系</option>
              {others.map((n) => (
                <option key={n} value={n}>
                  第 {n} 题
                </option>
              ))}
            </select>
            {note.relation && (
              <>
                <select
                  aria-label="题间关系"
                  value={note.relation.kind}
                  onChange={(e) =>
                    patch({
                      relation: {
                        ...note.relation!,
                        kind: e.target.value as NonNullable<IntakeNote["relation"]>["kind"],
                      },
                    })
                  }
                >
                  {Object.entries(questionKinds).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="关系依据"
                  placeholder="说明相似之处或变式条件"
                  value={note.relation.reason}
                  onChange={(e) => patch({ relation: { ...note.relation!, reason: e.target.value } })}
                />
              </>
            )}
          </div>
        </details>
      )}
      <div className={styles.materialLine}>
        <label>
          <input
            type="checkbox"
            checked={note.excluded}
            onChange={(e) => patch({ excluded: e.target.checked })}
          />{" "}
          排除本题
        </label>
        <button
          type="button"
          disabled={!reviewed || !!tag.trim()}
          className={styles.button}
          onClick={() =>
            save({ action: "annotate", no: row.no, note }, "第 " + row.no + " 题标注已保存，可在选用时核验。")
          }
        >
          保存标注
        </button>
      </div>
    </fieldset>
  );
}

export type Box = { page: number; x: number; y: number; w: number; h: number };
export function CropEditor({
  materialId,
  selected,
  pages,
  rasters,
  save,
  others,
  locked,
  figure,
}: {
  selected?: string;
  pages: Array<{ pageNumber: number; width: number; height: number }>;
  rasters: string[];
  materialId: string;
  save: Save;
  others: string[];
  locked: boolean;
  figure?: { page: number; options: string[]; disabled: boolean; insert: (box:Box,position:string)=>void };
}) {
  const [page, setPage] = useState(figure?.page ?? 1);
  const [target, setTarget] = useState("stem");
  const [mode, setMode] = useState(selected ? "replace" : "add");
  const [no, setNo] = useState("");
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [live, setLive] = useState<Box>();
  if (!rasters.length) return null;
  const size = pages[page - 1];
  if (!size || !size.width) return null;
  function point(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(size.width, Math.round(((e.clientX - rect.left) * size.width) / rect.width))),
      y: Math.max(0, Math.min(size.height, Math.round(((e.clientY - rect.top) * size.height) / rect.height))),
    };
  }
  function box(e: React.PointerEvent<HTMLDivElement>) {
    const end = point(e);
    return {
      page,
      x: Math.min(drag!.x, end.x),
      y: Math.min(drag!.y, end.y),
      w: Math.abs(drag!.x - end.x),
      h: Math.abs(drag!.y - end.y),
    };
  }
  const next = others[others.indexOf(selected ?? "") + 1];
  return (
    <details className={styles.cropEditor}>
      <summary>校正题面范围 · 插图、拆题、合并或补录</summary>
      <div className={styles.materialLine}>
        <select
          aria-label="校正方式"
          value={mode}
          onChange={(e) => {
            setMode(e.target.value);
            setBoxes([]);
          }}
        >
          {selected && <option value="replace">重划第 {selected} 题</option>}
          {figure && <option value="figure">给第 {selected} 题补配图</option>}
          <option value="add">补录遗漏题</option>
          {selected && <option value="split">拆出本题下半部分</option>}
          {selected && next && <option value="merge">与第 {next} 题合并</option>}
        </select>
        {mode === "merge" ? (
          <button
            className={styles.button}
            disabled={locked}
            type="button"
            onClick={() =>
              save({ action: "merge", no: selected, other: next }, "已合并候选，请核对题面和答案。")
            }
          >
            合并相邻候选
          </button>
        ) : (
          <>
            {mode !== "replace" && mode !== "figure" && (
              <input
                aria-label="新增题号"
                value={no}
                onChange={(e) => setNo(e.target.value)}
                placeholder="新题号"
                maxLength={80}
              />
            )}
            {mode === "figure" && <select aria-label="配图位置" value={target} onChange={e => setTarget(e.target.value)}>
              <option value="stem">题干末尾</option>
              {figure?.options.map((o,i) => <option key={i} value={String(i)}>选项 {o.match(/^\s*([A-Z])[.．、)）]/)?.[1] ?? i+1} 末尾</option>)}
            </select>}
            <select aria-label="圈选页码" value={page} onChange={(e) => setPage(Number(e.target.value))}>
              {pages.map((p) => (
                <option key={p.pageNumber} value={p.pageNumber}>
                  第 {p.pageNumber} 页
                </option>
              ))}
            </select>
            <button type="button" className={styles.quiet} onClick={() => setBoxes([])}>
              清空范围
            </button>
            {mode === "figure" && figure ?
              <button type="button" className={styles.button} disabled={figure.disabled || boxes.length!==1}
                onClick={() => { figure.insert(boxes[0],target); setBoxes([]); }}>插到题面</button>
              : <button
              type="button"
              className={styles.button}
              disabled={locked || !boxes.length || (mode !== "replace" && !no.trim())}
              onClick={() =>
                save(
                  {
                    action: "locate",
                    regions: boxes,
                    no: mode === "replace" ? selected : no,
                    ...(mode === "split" ? { splitFrom: selected } : {}),
                  },
                  "已保存范围，请核对题面、配图和答案。",
                )
              }
            >
              保存范围（{boxes.length}）
            </button>}
          </>
        )}
      </div>
      {mode !== "merge" && (
        <>
          <p>
            {mode === "figure" ? "只框本题需要的一幅图，避开答案和身份栏。插入后可移动图标记，保存本题修改后生效。"
              : mode === "split"
              ? "在单页候选中框出第二题。拆分后需重新核对两题的题干和答案。"
              : "在原页拖动框选题干与图表，避开答案、解析和个人信息。跨页按顺序逐页圈选。"}
          </p>
          <div
            className={styles.drawArea}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag(point(e));
            }}
            onPointerMove={(e) => {
              if (drag) setLive(box(e));
            }}
            onPointerCancel={() => {
              setDrag(null);
              setLive(undefined);
            }}
            onPointerUp={(e) => {
              if (!drag) return;
              const b = box(e);
              if (b.w >= 10 && b.h >= 10) setBoxes(mode === "figure" ? [b] : [...boxes,b]);
              setDrag(null);
              setLive(undefined);
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- selection uses the unscaled raster */}
            <img
              draggable={false}
              src={"/api/question-assets/" + encodeURIComponent(rasters[page - 1]) + "/content?materialId=" + encodeURIComponent(materialId)}
              alt="圈选题面原图"
            />
            {[...boxes, ...(live ? [live] : [])]
              .filter((b) => b.page === page)
              .map((b, i) => (
                <span
                  key={i}
                  className={styles.intakeCropOutline}
                  style={{
                    left: (b.x / size.width) * 100 + "%",
                    top: (b.y / size.height) * 100 + "%",
                    width: (b.w / size.width) * 100 + "%",
                    height: (b.h / size.height) * 100 + "%",
                  }}
                />
              ))}
          </div>
        </>
      )}
    </details>
  );
}
