"use client";
import { useRef, useState } from "react";
import { requestJson } from "@/lib/api-client";
import type { ExamPaper, ExamRow, ExamRole } from "@/lib/contracts/exam-research";
import s from "./ExamResearch.module.css";

const headings = [
  "行定位符",
  "试卷题目ID",
  "题目版本ID",
  "修订号",
  "题号",
  "小问",
  "知识点",
  "考法",
  "设问方式",
  "选项",
  "能力",
  "分值",
] as const;
const roleLabels: Record<ExamRole, string> = {
  direct: "直接设问",
  option: "选项辨析",
  context: "情境",
  unknown: "待确认",
};
type Change = Pick<
  ExamRow,
  "id" | "appearanceId" | "versionId" | "revision" | "topic" | "pattern" | "role" | "option" | "ability" | "points"
>;
type Preview = {
  line: number;
  label: string;
  change?: Change;
  current?: ExamRow;
  matchedBy?: "定位符" | "题号";
  problem?: string;
};
async function download(rows: ExamRow[]) {
  const XLSX = await import("xlsx");
  const data = [
    [...headings],
    ...rows.map((r) => [
      r.id,
      r.appearanceId,
      r.versionId,
      r.revision,
      r.no,
      r.part,
      r.topic,
      r.pattern,
      roleLabels[r.role],
      r.option,
      r.ability,
      r.points,
    ]),
  ];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(data), "细目");
  XLSX.writeFile(book, "考情细目导入模板.xlsx");
}
function string(value: unknown) {
  return String(value ?? "").trim();
}
function parseRows(grid: unknown[][], rows: ExamRow[]): Preview[] {
  const header = grid[0]?.map(string) ?? [];
  const ix = (name: string) => header.indexOf(name);
  const required = ["题号", "小问", "知识点", "考法", "设问方式", "选项", "能力", "分值"];
  if (required.some((name) => ix(name) < 0))
    throw new Error(`表头缺少：${required.filter((name) => ix(name) < 0).join("、")}。请使用本卷模板。`);
  const value = (line: unknown[], name: string) => (ix(name) < 0 ? "" : string(line[ix(name)]));
  const result: Preview[] = [];
  for (let i = 1; i < grid.length; i++) {
    const line = grid[i];
    if (!line.some((v) => string(v))) continue;
    const id = value(line, "行定位符"),
      no = value(line, "题号"),
      part = value(line, "小问"),
      option = value(line, "选项"),
      label = `第 ${no || "?"} 题 ${part} ${option ? `选项 ${option}` : ""}`;
    const matches = id
      ? rows.filter((r) => r.id === id)
      : rows.filter((r) => r.no === no && r.part === part && r.option === option);
    if (matches.length !== 1) {
      result.push({
        line: i + 1,
        label,
        problem: matches.length ? "对应多条细目，无法唯一匹配" : "没有匹配的细目",
      });
      continue;
    }
    const row = matches[0];
    if(row.no !== no || row.part !== part) {
      result.push({line:i+1,label,problem:"题号或小问与行定位符不一致，请核对表格"});
      continue;
    }
    if (
      (id &&
        (value(line, "试卷题目ID") !== row.appearanceId ||
          value(line, "题目版本ID") !== row.versionId ||
          value(line, "修订号") !== String(row.revision))) ||
      (!id &&
        ((value(line, "试卷题目ID") && value(line, "试卷题目ID") !== row.appearanceId) ||
          (value(line, "题目版本ID") && value(line, "题目版本ID") !== row.versionId) ||
          (value(line, "修订号") && value(line, "修订号") !== String(row.revision))))
    ) {
      result.push({ line: i + 1, label, problem: "版本或修订已变化，请重新下载模板" });
      continue;
    }
    const topic = value(line, "知识点"),
      pattern = value(line, "考法"),
      ability = value(line, "能力"),
      roleRaw = value(line, "设问方式");
    const role = (Object.entries(roleLabels).find(([key, label]) => key === roleRaw || label === roleRaw)?.[0] ??
      "") as ExamRole;
    const rawPoints = value(line, "分值"),
      points = rawPoints ? Number(rawPoints) : null;
    if (
      !topic ||
      topic.length > 200 ||
      !pattern ||
      pattern.length > 200 ||
      option.length > 40 ||
      ability.length > 160 ||
      !role ||
      (points !== null && (!Number.isFinite(points) || points < 0 || points > 1000))
    ) {
      result.push({ line: i + 1, label, problem: "知识点、考法、设问方式或分值不符合要求" });
      continue;
    }
    result.push({
      line: i + 1,
      label,
      current: row,
      matchedBy: id ? "定位符" : "题号",
      change: {
        id: row.id,
        appearanceId: row.appearanceId,
        versionId: row.versionId,
        revision: row.revision,
        topic,
        pattern,
        role,
        option,
        ability,
        points,
      },
    });
  }
  const counts = new Map<string, number>();
  for (const p of result) if (p.change) counts.set(p.change.id, (counts.get(p.change.id) ?? 0) + 1);
  return result.map((p) =>
    p.change && (counts.get(p.change.id) ?? 0) > 1
      ? { line: p.line, label: p.label, problem: "同一细目在表内重复，请先合并" }
      : p
  );
}
export default function ExamResearchImport({
  papers,
  rows,
  paperKey,
  onPaper,
  onSaved,
  restricted,
}: {
  papers: ExamPaper[];
  rows: ExamRow[];
  paperKey: string;
  onPaper: (key: string) => void;
  onSaved: () => void;
  restricted: boolean;
}) {
  const [preview, setPreview] = useState<Preview[]>([]),
    [fileName, setFileName] = useState(""),
    [source, setSource] = useState<"official" | "teacher">("teacher"),
    [title, setTitle] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const credential = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const selectedRows = rows.filter((r) => r.paperKey === paperKey);
  async function load(file: File) {
    const current = ++generation.current;
    setPreview([]);
    setMessage("");
    setFileName(file.name);
    setTitle(file.name.replace(/\.[^.]+$/, ""));
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("文件超过 10 MB，请拆分后导入。");
      const XLSX = await import("xlsx"),
        book = XLSX.read(await file.arrayBuffer(), { type: "array" });
      let chosen: Preview[] | undefined,
        lastError = "没有找到有效工作表";
      for (const name of book.SheetNames) {
        try {
          const grid = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[name], {
            header: 1,
            defval: "",
            raw: false,
          });
          const parsed = parseRows(grid, selectedRows);
          if (parsed.length) {
            chosen = parsed;
            break;
          }
        } catch (e) {
          lastError = e instanceof Error ? e.message : lastError;
        }
      }
      if (!chosen) throw new Error(lastError);
      if (current === generation.current) setPreview(chosen);
    } catch (e) {
      if (current === generation.current) setMessage(e instanceof Error ? e.message : "读取失败");
    }
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const items = preview.flatMap((p) => (p.change ? [p.change] : []));
    if (!items.length || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await requestJson<{ updated: number }>("/api/questions/exams", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ST-Teacher-Confirmation": credential.current?.value ?? "",
        },
        body: JSON.stringify({ action: "import", source, sourceTitle: title, items }),
      });
      setPreview([]);
      setFileName("");
      setMessage(`已导入 ${result.updated} 条细目。`);
      if (credential.current) credential.current.value = "";
      onSaved();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "导入失败，请重新读取最新数据后核对。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className={s.import} open={Boolean(paperKey)}>
      <summary>导入单卷细目表</summary>
      <div className={s.importBody}>
        <p>
          选择已登记试卷，下载模板后填写。保留行定位符及版本信息可准确匹配；缺少定位符时，仅按唯一题号、小问和选项匹配当前版本，歧义行会跳过。请比较现有内容和导入内容，导入将保留原有历史。
        </p>
        <label>
          试卷
          <select
            aria-label="导入目标试卷"
            value={paperKey}
            onChange={(e) => {
              generation.current++;
              onPaper(e.target.value);
              setPreview([]);
              setFileName("");
            }}
          >
            <option value="">请选择一份试卷</option>
            {papers.map((p) => (
              <option key={p.key} value={p.key}>
                {p.title} · {p.year}
              </option>
            ))}
          </select>
        </label>
        {restricted && (
          <p className={s.note}>当前还有其他筛选，模板只包含筛选后的细目。请清除其他筛选后再导入完整试卷。</p>
        )}
        <div className={s.headingActions}>
          <button
            type="button"
            disabled={!paperKey || !selectedRows.length || restricted}
            onClick={() => void download(selectedRows)}
          >
            下载本卷模板
          </button>
          <label className={s.fileButton}>
            选择 CSV / Excel
            <input
              type="file"
              accept=".csv,.xlsx,.xls"
              disabled={!paperKey || !selectedRows.length || restricted || busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void load(file);
                e.target.value = "";
              }}
            />
          </label>
        </div>
        {fileName && <p>已选择：{fileName}</p>}
        {!!preview.length && (
          <form onSubmit={submit} className={s.form}>
            <p>
              匹配 {preview.filter((p) => p.change).length} 行，跳过 {preview.filter((p) => p.problem).length}{" "}
              行。提交前请核对；未匹配行不会写入。
              {preview.filter((p) => p.change).length > 1000 && "一次最多导入 1000 行，请拆分文件。"}
            </p>
            <div className={s.preview}>
              {preview.map((p) => (
                <div key={p.line} className={s.previewRow}>
                  <strong>
                    第 {p.line} 行 · {p.label}
                  </strong>
                  {p.problem ? (
                    <p>{p.problem}</p>
                  ) : (
                    <>
                      <p>
                        按{p.matchedBy}匹配 · 当前修订 {p.current?.revision}
                      </p>
                      <p>
                        现有：{p.current?.topic} / {p.current?.pattern} /{" "}
                        {p.current ? roleLabels[p.current.role] : ""} / {p.current?.option || "无选项"} /{" "}
                        {p.current?.ability || "能力未填"} / {p.current?.points ?? "分值未填"}
                      </p>
                      <p>
                        导入：{p.change?.topic} / {p.change?.pattern} / {p.change ? roleLabels[p.change.role] : ""}{" "}
                        / {p.change?.option || "无选项"} / {p.change?.ability || "能力未填"} /{" "}
                        {p.change?.points ?? "分值未填"}
                      </p>
                    </>
                  )}
                </div>
              ))}
            </div>
            <label>
              细目来源
              <select value={source} onChange={(e) => setSource(e.target.value as "official" | "teacher")}>
                <option value="official">官方细目表</option>
                <option value="teacher">教师整理</option>
              </select>
            </label>
            <label>
              来源文件标题
              <input required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              教师确认凭据
              <input
                type="password"
                ref={credential}
                required
                minLength={12}
                autoComplete="off"
                placeholder="仅用于本次导入"
              />
            </label>
            <div className={s.headingActions}>
              <button
                type="submit"
                disabled={busy || !preview.some((p) => p.change) || preview.filter((p) => p.change).length > 1000}
              >
                导入匹配的细目
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setPreview([]);
                  setFileName("");
                  setMessage("已取消导入。");
                }}
              >
                取消
              </button>
            </div>
          </form>
        )}
        {message && <p role="status">{message}</p>}
      </div>
    </details>
  );
}
