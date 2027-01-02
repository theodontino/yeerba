"use client";

import { useEffect, useRef, useState } from "react";
import { requestJson } from "@/lib/api-client";
import ExamResearchImport from "./ExamResearchImport";
import type { ExamRole, ExamRow, ExamReport } from "@/lib/contracts/exam-research";
import { samePick, type PickRow } from "@/lib/contracts/live-basket";
import { modeLabel } from "@/lib/contracts/grading";
import s from "./ExamResearch.module.css";

type Role = ExamRole;
type Row = ExamRow;
type Report = ExamReport;
const api = "/api/questions/exams";
const labels: Record<Role, string> = { direct: "直接设问", option: "选项辨析", context: "情境", unknown: "待确认" };
const fields = [
  "district",
  "school",
  "course",
  "kind",
  "from",
  "to",
  "search",
  "role",
  "paperKey",
  "classId",
] as const;
type Field = (typeof fields)[number];
type Filters = Record<Field, string>;
function initialFilters(initialQuery: string): Filters {
  const q = new URLSearchParams(initialQuery);
  return Object.fromEntries(fields.map((key) => [key, q.get(key) ?? ""])) as Filters;
}
function location(row: Row) {
  return [row.no && `第 ${row.no} 题`, row.part, row.option && `选项 ${row.option}`].filter(Boolean).join(" ");
}

export default function ExamResearch({
  initialQuery,
  onDirty,
  tray,
  trayBusy,
  onPick,
}: {
  initialQuery: string;
  onDirty: (dirty: boolean) => void;
  tray: PickRow[];
  trayBusy: boolean;
  onPick: (row: Row, excerpt: boolean) => Promise<string>;
}) {
  const [filters, setFilters] = useState<Filters>(() => initialFilters(initialQuery));
  const [report, setReport] = useState<Report>();
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [epoch, setEpoch] = useState(0);
  const [picked, setPicked] = useState<string[]>([]);
  const [selected, setSelected] = useState(() => new URLSearchParams(initialQuery).get("row") ?? "");
  const [mapView, setMapView] = useState<"heat" | "knowledge">(() =>
    new URLSearchParams(initialQuery).get("map") === "knowledge" ? "knowledge" : "heat"
  );
  const [editing, setEditing] = useState(false),
    [dirty, setDirtyState] = useState(false),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const credential = useRef<HTMLInputElement>(null);
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const timer = setTimeout(() => {
      void requestJson<Report>(`${api}${query ? `?${query}` : ""}`, { signal: controller.signal })
        .then((data) => {
          if (!controller.signal.aborted) {
            setReport(data);
            setLoading(false);
          }
        })
        .catch((e: unknown) => {
          if (!controller.signal.aborted) {
            setError(e instanceof Error ? e.message : "读取失败");
            setLoading(false);
          }
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, epoch]);
  useEffect(() => {
    const url = new URL(window.location.href);
    for (const key of fields) {
      if (filters[key]) url.searchParams.set(key, filters[key]);
      else url.searchParams.delete(key);
    }
    if (mapView === "knowledge") url.searchParams.set("map", "knowledge");
    else url.searchParams.delete("map");
    if (selected) url.searchParams.set("row", selected);
    else url.searchParams.delete("row");
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }, [filters, selected, mapView]);
  function setDirty(value: boolean) {
    setDirtyState(value);
    onDirty(value);
  }
  function canLeave() {
    if (dirty && !window.confirm("放弃尚未保存的考法修订？")) return false;
    setDirty(false);
    return true;
  }
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function filter(key: Field, value: string) {
    if (!canLeave()) return;
    setFilters((old) => ({ ...old, [key]: value }));
    setPicked([]);
    setSelected("");
    setEditing(false);
  }
  function choose(ids: string[]) {
    if (!canLeave()) return;
    setPicked(ids);
    setSelected(ids[0] ?? "");
    setEditing(false);
    setNotice("");
  }
  const row = report?.rows.find((item) => item.id === selected);
  const visible = picked.length
    ? (report?.rows.filter((item) => picked.includes(item.id)) ?? [])
    : (report?.rows ?? []);
  async function revise(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!row || busy) return;
    const form = new FormData(event.currentTarget),
      secret = credential.current?.value ?? "";
    setBusy(true);
    setNotice("");
    try {
      const rawPoints = String(form.get("points") ?? "").trim();
      await requestJson(api, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-ST-Teacher-Confirmation": secret },
        body: JSON.stringify({
          action: "revise",
          appearanceId: row.appearanceId,
          versionId: row.versionId,
          revision: row.revision,
          id: row.id,
          topic: form.get("topic"),
          pattern: form.get("pattern"),
          role: form.get("role"),
          option: form.get("option"),
          ability: form.get("ability"),
          points: rawPoints === "" ? null : Number(rawPoints),
        }),
      });
      if (credential.current) credential.current.value = "";
      setDirty(false);
      setEditing(false);
      setNotice("已保存修订，正在读取最新结果。");
      setEpoch((n) => n + 1);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }
  function exportRows() {
    const csvCell = (value: unknown) => {
      let text = String(value ?? "");
      if (/^[\s]*[=+\-@\t\r]/.test(text)) text = "'" + text;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const data = [
      [
        "学年结束年份",
        "地区",
        "学校",
        "考试类型",
        "试卷",
        "题目出处",
        "题号",
        "小问",
        "知识点",
        "考法",
        "设问方式",
        "选项",
        "能力",
        "分值",
        "依据",
        "细目来源",
        "原题链接",
      ],
      ...visible.map((r) => {
        const paper = report?.papers.find((p) => p.key === r.paperKey);
        return [
          r.year,
          paper?.district,
          paper?.school,
          paper?.kind,
          paper?.title,
          r.locations
            .map((l) => [l.title, l.page !== null ? `第 ${l.page} 页` : ""].filter(Boolean).join(" "))
            .filter((v, i, a) => a.indexOf(v) === i)
            .join(" / "),
          r.no,
          r.part,
          r.topic,
          r.pattern,
          labels[r.role],
          r.option,
          r.ability,
          r.points,
          r.evidence,
          r.sourceTitle || (r.source === "official" ? "官方细目" : r.source === "teacher" ? "教师整理" : "助教"),
          r.link,
        ];
      }),
    ];
    const blob = new Blob(["\ufeff" + data.map((values) => values.map(csvCell).join(",")).join("\r\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob),
      link = document.createElement("a");
    link.href = url;
    link.download = "考情细目.csv";
    link.click();
    URL.revokeObjectURL(url);
  }
  const facets = report?.facets;
  const index = new Map(report?.rows.map((r) => [r.id, r]));
  function heatCell(cell: Report["matrix"][number]["years"][number]) {
    const list = cell.rowIds.map((id) => index.get(id)!).filter(Boolean);
    const kinds = [...new Set(list.map((r) => r.role))];
    const first = list[0];
    const mode = kinds.length === 1 ? kinds[0] : "mixed";
    const title = list.map((r) => [location(r), r.focus, r.ability].filter(Boolean).join(" · ")).join("\n");
    return (
      <button
        type="button"
        className={s.cell}
        title={title}
        key={cell.year}
        aria-pressed={cell.rowIds.includes(selected)}
        data-mode={mode}
        style={{
          backgroundColor: `color-mix(in srgb, var(--cell-tint) ${Math.round(8 + (19 * cell.hits) / cell.samples)}%, var(--panel))`,
        }}
        onClick={() => choose(cell.rowIds)}
        aria-label={`${first.topic} ${first.pattern} ${cell.year}，${cell.hits} / ${cell.samples} 份卷命中，查看 ${list.length} 条细目`}
      >
        <b>{list.length === 1 ? first.focus || location(first) : cell.count + " 个题位"}</b>
        <small>
          {kinds.map((k) => labels[k]).join(" / ")} · {cell.hits}/{cell.samples} 卷
        </small>
      </button>
    );
  }
  return (
    <section className={s.root} aria-label="考情研究">
      <div className={s.intro}>
        <div>
          <p className={s.eyebrow}>EXAM RESEARCH / 考情研究</p>
          <h2>历年考法对照</h2>
          <p>按学年结束年份统计。选择格子看设问、对照教材或加入试题篮。</p>
        </div>
        {report && (
          <div className={s.totals}>
            <strong>{report.totals.papers}</strong> 份卷 <span>·</span> <strong>{report.totals.questions}</strong>{" "}
            道题 <span>·</span> <strong>{report.totals.positions}</strong> 个题位 <span>·</span>{" "}
            <strong>{report.totals.parts}</strong> 条细目
          </div>
        )}
      </div>
      {report && (
        <p className={s.scoreNote}>
          分值已知 {report.totals.knownScores} / {report.totals.positions} 个题位
          {report.totals.points !== null ? `，已知分值合计 ${report.totals.points} 分` : ""}；未知分值不计入合计。
        </p>
      )}
      <div className={s.filters} aria-label="考情筛选">
        {(
          [
            { key: "district", label: "地区", options: facets?.districts },
            { key: "school", label: "学校", options: facets?.schools },
            { key: "course", label: "年级 / 学期", options: facets?.courses },
            { key: "kind", label: "考试类型", options: facets?.kinds },
          ] as const
        ).map(({ key, label, options }) => (
          <label key={key}>
            {label}
            <select value={filters[key]} onChange={(e) => filter(key, e.target.value)}>
              <option value="">全部</option>
              {options?.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </label>
        ))}
        <label>
          起始年份
          <select value={filters.from} onChange={(e) => filter("from", e.target.value)}>
            <option value="">不限</option>
            {facets?.years.map((y) => <option key={y}>{y}</option>)}
          </select>
        </label>
        <label>
          截止年份
          <select value={filters.to} onChange={(e) => filter("to", e.target.value)}>
            <option value="">不限</option>
            {facets?.years.map((y) => <option key={y}>{y}</option>)}
          </select>
        </label>
        <label>
          设问方式
          <select value={filters.role} onChange={(e) => filter("role", e.target.value)}>
            <option value="">全部</option>
            <option value="direct">直接设问</option>
            <option value="option">选项辨析</option>
            <option value="context">情境</option>
            <option value="unknown">待确认</option>
          </select>
        </label>
        <label>
          教学班级
          <select value={filters.classId} onChange={(e) => filter("classId", e.target.value)}>
            <option value="">不限定</option>
            {facets?.classes.map((c) => (
              <option value={c.id} key={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className={s.search}>
          搜索细目
          <input
            type="search"
            value={filters.search}
            onChange={(e) => filter("search", e.target.value)}
            placeholder="知识点、考法或原题"
          />
        </label>
        <button
          type="button"
          onClick={() => {
            if (!canLeave()) return;
            setFilters(Object.fromEntries(fields.map((key) => [key, ""])) as Filters);
            setPicked([]);
            setSelected("");
            setEditing(false);
          }}
        >
          清除筛选
        </button>
      </div>
      {loading && (
        <p role="status" className={s.state}>
          正在读取考情…
        </p>
      )}
      {error && (
        <p role="alert" className={s.state}>
          {error}{" "}
          <button type="button" onClick={() => setEpoch((n) => n + 1)}>
            重试
          </button>
        </p>
      )}
      {!error && report && (
        <div aria-busy={loading} inert={loading} className={s.results}>
          {report.totals.incomplete > 0 && (
            <p className={s.note}>
              有 {report.totals.incomplete} 份卷待补题或确认范围，细目保留，暂不计入热力图分母。
            </p>
          )}
          {(report.totals.unmapped > 0 || report.totals.stale > 0) && (
            <p className={s.note}>
              有 {report.totals.unmapped} 条尚未归类，{report.totals.stale} 条依据版本已变化；请结合原题核对。
            </p>
          )}
          <div className={s.views} role="group" aria-label="研究视图">
            <button type="button" aria-pressed={mapView === "heat"} onClick={() => setMapView("heat")}>
              考法分布
            </button>
            <button type="button" aria-pressed={mapView === "knowledge"} onClick={() => setMapView("knowledge")}>
              知识地图
            </button>
          </div>
          {mapView === "knowledge" && (
            <section className={s.panel}>
              <div className={s.heading}>
                <div>
                  <h3>知识地图</h3>
                  <p>从知识点展开考法、教材与课堂依据，选择考法查看原题。</p>
                </div>
              </div>
              {filters.classId && (
                <p className={s.note}>课堂复盘和课纲匹配只作线索。没有同题同版本作答时，不推算掌握率。</p>
              )}
              {!report.knowledge?.length ? (
                <p className={s.empty}>当前范围暂无知识关联。</p>
              ) : (
                <div className={s.knowledge}>
                  {report.knowledge.map((node, i) => (
                    <details key={`${node.topic}:${i}`}>
                      <summary>
                        <strong>
                          {node.parent && <small className={s.strand}>{node.parent}　/　</small>}
                          {node.topic}
                        </strong>
                        <span>
                          {node.patterns.length} 种考法
                          {filters.classId &&
                            (node.coverage?.independent
                              ? " · 有独立作答"
                              : node.relatedClassroom?.length || node.coverage?.practiced
                                ? " · 待独立复测"
                                : " · 暂无同题记录")}
                        </span>
                      </summary>
                      <div className={s.knowledgeBody}>
                        {node.definition && <p>{node.definition}</p>}
                        {!!node.aliases.length && <p className={s.muted}>别名：{node.aliases.join("、")}</p>}
                        {node.parent && <p className={s.muted}>上位知识：{node.parent}</p>}
                        {!!node.prerequisites.length && (
                          <p className={s.muted}>先备：{node.prerequisites.join("、")}</p>
                        )}
                        <div className={s.patterns}>
                          {node.patterns.map((pattern, j) => (
                            <button
                              type="button"
                              key={`${pattern.name}:${j}`}
                              onClick={() => choose(pattern.rowIds)}
                            >
                              {pattern.name || "考法待补"} · {pattern.count} 条 ↗
                            </button>
                          ))}
                        </div>
                        {!!node.materials.length && (
                          <div className={s.related}>
                            <strong>教材与讲义</strong>
                            {node.materials.map((m, j) => (
                              <p key={`${m.title}:${j}`}>
                                <a href={m.link}>{m.title}</a>
                                {m.locator && ` · ${m.locator}`}{" "}
                                <small>
                                  （
                                  {m.match === "question"
                                    ? "题目关联"
                                    : m.match === "tag"
                                      ? "标签关联"
                                      : m.match === "title"
                                        ? "标题匹配"
                                        : "正文匹配"}
                                  ）
                                </small>
                              </p>
                            ))}
                          </div>
                        )}
                        {node.coverage && (
                          <div className={s.related}>
                            <strong>对应考试题的教学记录</strong>
                            <p>
                              布置 {node.coverage.assigned} · 已评分 {node.coverage.graded} · 独立作答{" "}
                              {node.coverage.independent} · 独立满分 {node.coverage.independentCorrect} ·
                              有个人提示记录 {node.coverage.guided}
                            </p>
                            <p>
                              未收 {node.coverage.missing} · 提交或受助情况未知 {node.coverage.unknown}
                            </p>
                            <p>
                              题目 × 课次：已教 {node.coverage.taught} · 已练 {node.coverage.practiced}
                            </p>
                            <small>作答、评分按人 × 题 × 课次计；未知项可能与已提交或已评分重叠。</small>
                            {node.coverage.evidence.map((ev, j) => (
                              <p key={`${ev.link}:${j}`}>
                                <a href={ev.link}>{ev.label}</a> {ev.date}{" "}
                                {ev.modes.length ? ` · ${ev.modes.map((m) => modeLabel[m]).join(" / ")}` : ""}{" "}
                                {ev.scope === "question"
                                  ? "（整题依据）"
                                  : ev.scope === "part"
                                    ? "（小问依据）"
                                    : ""}
                              </p>
                            ))}
                          </div>
                        )}
                        {!!node.relatedClassroom?.length && (
                          <div className={s.related}>
                            <strong>同主题其他课堂</strong>
                            <small> · 不计入上述考试题成绩</small>
                            {node.relatedClassroom.map((ev, j) => (
                              <p key={`${ev.link}:${j}`}>
                                <a href={ev.link}>{ev.label}</a> {ev.date}{" "}
                                {ev.modes.length ? ` · ${ev.modes.map((m) => modeLabel[m]).join(" / ")}` : ""}
                              </p>
                            ))}
                          </div>
                        )}
                      </div>
                    </details>
                  ))}
                </div>
              )}
            </section>
          )}
          {mapView === "heat" && (
            <section className={s.panel}>
              <div className={s.heading}>
                <div>
                  <h3>考法分布</h3>
                  <p>命中卷数 / 已登记卷数。空格表示筛选下未见，缺卷和待核不当作未考。</p>
                </div>
                <div className={s.legend}>
                  <span className={s.directKey}>直接设问</span>　<span className={s.optionKey}>选项辨析</span>
                </div>
              </div>
              {!report.matrix.length ? (
                <p className={s.empty}>当前范围暂无可比较的考法。可调整筛选，或请助教录入并归类试卷。</p>
              ) : (
                <div className={s.scroll}>
                  <table className={s.matrix}>
                    <thead>
                      <tr>
                        <th scope="col">知识点 / 考法</th>
                        {report.matrix[0]?.years.map((y) => (
                          <th scope="col" key={y.year}>
                            {y.year}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {report.matrix.map((line, i) => (
                        <tr key={`${line.topic}:${line.pattern}:${i}`}>
                          <th scope="row">
                            <span>{line.topic || "待归类"}</span>
                            <strong>{line.pattern || "考法待补"}</strong>
                          </th>
                          {line.years.map((cell) => (
                            <td key={cell.year}>
                              {cell.samples === 0 ? (
                                <span className={s.missing}>缺卷</span>
                              ) : cell.hits === 0 ? (
                                <span className={s.none}>
                                  — <small>0 / {cell.samples}</small>
                                </span>
                              ) : (
                                heatCell(cell)
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
          <div className={s.columns}>
            <section className={s.panel}>
              <div className={s.heading}>
                <div>
                  <h3>{picked.length ? "所选考法的细目" : "试卷细目"}</h3>
                  <p>{visible.length} 条 · 题号与小问按原卷显示</p>
                </div>
                <div className={s.headingActions}>
                  {picked.length > 0 && (
                    <button type="button" onClick={() => choose([])}>
                      显示全部
                    </button>
                  )}
                  <button type="button" disabled={!visible.length} onClick={exportRows}>
                    导出当前细目 CSV
                  </button>
                </div>
              </div>
              {!visible.length ? (
                <p className={s.empty}>当前范围没有细目。</p>
              ) : (
                <div className={s.scroll}>
                  <table className={s.details}>
                    <thead>
                      <tr>
                        <th>出处 / 题号</th>
                        <th>知识点与考法</th>
                        <th>设问</th>
                        <th>分值</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((item) => (
                        <tr key={item.id} data-selected={item.id === selected}>
                          <td>
                            <button
                              type="button"
                              className={s.rowButton}
                              onClick={() => {
                                if (!canLeave()) return;
                                setSelected(item.id);
                                setEditing(false);
                                setNotice("");
                              }}
                            >
                              {item.year} · {location(item)}
                            </button>
                            <small>
                              {item.locations
                                .map((l) => l.title)
                                .filter((v, i, a) => a.indexOf(v) === i)
                                .join(" / ")}
                            </small>
                          </td>
                          <td>
                            {item.topic || "待归类"}
                            <small>{item.pattern || "考法待补"}</small>
                          </td>
                          <td>{labels[item.role]}</td>
                          <td>{item.points === null ? "—" : `${item.points} 分`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
            <aside className={s.panel} aria-label="考法依据">
              <div className={s.heading}>
                <div>
                  <h3>依据与修订</h3>
                  <p>选择一条细目，核对原题与教学关联。</p>
                </div>
              </div>
              {!row ? (
                <p className={s.empty}>从热力图或细目表选择一条记录。</p>
              ) : (
                <div className={s.evidence}>
                  <div className={s.meta}>
                    {row.year} · {location(row)} <span>{labels[row.role]}</span>
                  </div>
                  <h4>
                    {row.focus && <span>{row.focus} · </span>}
                    {row.pattern || "考法待补"}
                  </h4>
                  <p>{row.evidence || "暂无摘录，请查看原题。"}</p>
                  <p className={s.muted}>
                    知识点：{row.topic || "待归类"}　能力：{row.ability || "待补"}　来源：
                    {row.source === "teacher" ? "教师修订" : row.source === "agent" ? "助教" : "官方细目"}
                    {row.sourceTitle ? ` · ${row.sourceTitle}` : ""}
                  </p>
                  {row.locations.map((loc, i) => (
                    <p className={s.muted} key={`${loc.title}:${i}`}>
                      {loc.title}
                      {loc.no ? ` · 原卷第 ${loc.no} 题${loc.no !== row.no ? `（对照题位 ${row.no}）` : ""}` : ""}
                      {loc.page !== null ? ` · 第 ${loc.page} 页` : ""}
                    </p>
                  ))}
                  {row.link && <a href={row.link}>查看原题 ↗</a>}
                  <div className={s.pickActions}>
                    <button
                      type="button"
                      disabled={trayBusy || tray.some((item) => samePick(item, row, ""))}
                      onClick={() => void onPick(row, false).then(setNotice)}
                    >
                      {tray.some((item) => samePick(item, row, ""))
                        ? "整题已在篮中（保留原版本）"
                        : "整题加入试题篮"}
                    </button>
                    {row.target?.part && (
                      <button
                        type="button"
                        disabled={trayBusy || tray.some((item) => samePick(item, row, row.target!.part))}
                        onClick={() => void onPick(row, true).then(setNotice)}
                      >
                        {tray.some((item) => samePick(item, row, row.target!.part))
                          ? `已摘取 ${row.target.part}（保留原版本）`
                          : `摘取 ${row.target.part} 加入试题篮`}
                      </button>
                    )}
                  </div>
                  <small className={s.muted}>整题保留原题；摘问仅取所选小问，使用时请核对共用条件与答案。</small>
                  {!!row.materials?.length && (
                    <div className={s.related}>
                      <strong>相关教材</strong>
                      {row.materials.map((m, i) => (
                        <p key={`${m.title}:${i}`}>
                          <a href={m.link}>{m.title}</a>
                          {m.locator && ` · ${m.locator}`}
                        </p>
                      ))}
                    </div>
                  )}
                  {row.coverage && (
                    <div className={s.related}>
                      <strong>教学覆盖</strong>
                      <p>
                        布置 {row.coverage.assigned} · 已评分 {row.coverage.graded} · 独立作答{" "}
                        {row.coverage.independent} · 满分 {row.coverage.correct} · 有个人提示记录{" "}
                        {row.coverage.guided}
                      </p>
                      <small>
                        {row.coverage.scope === "question" ? "整题口径；" : "小问口径；"}
                        仅反映已有记录，未记录不代表没有教学。
                      </small>
                      {row.coverage.evidence.map((ev, i) => (
                        <p key={`${ev.link}:${i}`}>
                          <a href={ev.link}>{ev.label}</a> {ev.date}
                          {ev.modes.length ? ` · ${ev.modes.map((m) => modeLabel[m]).join(" / ")}` : ""}
                        </p>
                      ))}
                    </div>
                  )}
                  {!editing ? (
                    <button type="button" onClick={() => setEditing(true)}>
                      修订考法
                    </button>
                  ) : (
                    <form
                      className={s.form}
                      onChange={() => setDirty(true)}
                      onSubmit={revise}
                      key={`${row.id}:${row.revision}`}
                    >
                      <label>
                        知识点
                        <input name="topic" defaultValue={row.topic} required maxLength={200} />
                      </label>
                      <label>
                        考法
                        <input name="pattern" defaultValue={row.pattern} required maxLength={200} />
                      </label>
                      <label>
                        设问方式
                        <select name="role" defaultValue={row.role}>
                          {Object.entries(labels).map(([value, label]) => (
                            <option value={value} key={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        选项
                        <input name="option" defaultValue={row.option} />
                      </label>
                      <label>
                        能力
                        <input name="ability" defaultValue={row.ability} />
                      </label>
                      <label>
                        分值
                        <input name="points" type="number" min="0" step="any" defaultValue={row.points ?? ""} />
                      </label>
                      <label>
                        教师确认凭据
                        <input
                          type="password"
                          ref={credential}
                          autoComplete="off"
                          minLength={12}
                          required
                          placeholder="仅用于本次保存"
                        />
                      </label>
                      <div>
                        <button type="submit" disabled={busy}>
                          保存修订
                        </button>{" "}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (canLeave()) setEditing(false);
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </form>
                  )}
                  {notice && <p role="status">{notice}</p>}
                </div>
              )}
            </aside>
          </div>
          <ExamResearchImport
            key={filters.paperKey}
            papers={report.papers}
            rows={report.rows}
            paperKey={filters.paperKey}
            onPaper={(key) => filter("paperKey", key)}
            onSaved={() => setEpoch((n) => n + 1)}
            restricted={fields.some((key) => key !== "paperKey" && Boolean(filters[key]))}
          />
          <details className={s.papers}>
            <summary>本次纳入的试卷（{report.papers.length}）</summary>
            {report.papers.map((p) => (
              <p key={p.key}>
                <button type="button" onClick={() => filter("paperKey", p.key)}>
                  {p.title}
                </button>{" "}
                · {p.school} · {p.year} · {p.questions} 题{p.copies > 0 ? ` · 另有 ${p.copies} 份副本` : ""}
                {p.missing ? ` · ${p.missing} 处待核对` : ""}
              </p>
            ))}
          </details>
        </div>
      )}
    </section>
  );
}
