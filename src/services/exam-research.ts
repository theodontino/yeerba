import type { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  examFilter,
  type ExamFilter,
  type ExamRow,
  type ExamReport,
  type ExamPaper,
  type examReadOp,
} from "@/lib/contracts/exam-research";
import { searchText } from "@/lib/question-bank/task-search";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { checkBankScope, examSource, prepareExam, rowId, type ExamSourceRow } from "./exam-source";
import { enrichExamRows, examClasses } from "./exam-coverage";
import { ServiceError } from "./service-error";

const collator = new Intl.Collator("zh-CN", { numeric: true });
const unique = (v: string[]) => [...new Set(v.filter(Boolean))].sort(collator.compare);
const key = (...a: unknown[]) => JSON.stringify(a);
const position = (r: ExamRow) => key(r.paperKey, r.no, r.part);
const none = (r: ExamRow) => r.topic === "待归类" || r.pattern === "考法待补" || r.role === "unknown";
const typeRank = { direct: 0, option: 1, context: 2, unknown: 3 };

export function examMatrix(rows: ExamRow[], papers: ExamPaper[], f: ExamFilter) {
  const available = papers.map((p) => p.year);
  const start = f.from ?? (available.length ? Math.min(...available) : f.to);
  const end = f.to ?? (available.length ? Math.max(...available) : f.from);
  if (!start || !end) return [];
  const years = Array.from({ length: end - start + 1 }, (_, i) => start + i);
  const samples = new Map(years.map((y) => [y, papers.filter((p) => p.year === y).length]));
  const groups = new Map<string, ExamRow[]>();
  for (const r of rows) {
    const id = key(r.topic, r.pattern);
    const group = groups.get(id) ?? [];
    group.push(r);
    groups.set(id, group);
  }
  return [...groups.values()]
    .map((group) => {
      const { topic, pattern } = group[0];
      return {
        topic,
        pattern,
        years: years.map((year) => {
          const matches = group.filter((r) => r.year === year);
          return {
            year,
            samples: samples.get(year) ?? 0,
            hits: new Set(matches.map((r) => r.paperKey)).size,
            count: new Set(matches.map(position)).size,
            rowIds: matches.map((r) => r.id),
          };
        }),
      };
    })
    .sort(
      (a, b) =>
        b.years.reduce((n, c) => n + c.hits, 0) - a.years.reduce((n, c) => n + c.hits, 0) ||
        collator.compare(a.topic, b.topic) ||
        collator.compare(a.pattern, b.pattern)
    );
}

function scoreSummary(rows: ExamRow[]) {
  const points = new Map<string, number | null>();
  for (const r of rows) {
    const p = position(r);
    if (!points.has(p)) points.set(p, null);
    if (r.points === null) continue;
    const known = points.get(p);
    points.set(p, known === null || known === r.points ? r.points : NaN);
  }
  // When an overall mark and subpart marks coexist, count the overall mark once.
  const scored = [...points.entries()].filter(([, v]) => v !== null && Number.isFinite(v));
  const values = scored.flatMap(([id, n]) => {
    const [paper, no, part] = JSON.parse(id) as string[];
    const hasParent = scored.some(([other]) => {
      if (other === id) return false;
      const [p, q, parent] = JSON.parse(other) as string[];
      return (
        p === paper && q === no && part.startsWith(parent) && (!parent || /^[①-⑳]/.test(part.slice(parent.length)))
      );
    });
    return hasParent ? [] : [n!];
  });
  return {
    positions: points.size,
    knownScores: values.length,
    points: values.length ? values.reduce((a, b) => a + b, 0) : null,
  };
}

function matchPaper(p: ExamPaper, f: ExamFilter) {
  return (
    (!f.school || f.school === p.school) &&
    (!f.kind || f.kind === p.kind) &&
    (!f.paperKey || f.paperKey === p.key) &&
    (!f.from || p.year >= f.from) &&
    (!f.to || p.year <= f.to) &&
    (!f.course || p.course === f.course) &&
    (!f.district || p.district === f.district)
  );
}
function latestPapers(all: ExamSourceRow[]) {
  const catalog = new Map<string, ExamPaper>();
  const occurrences = new Map<string, ExamSourceRow[]>();
  const expected = new Map<string, number>();
  for (const a of all) {
    const ex = a.last;
    if (!ex || !permittedIntakeText(JSON.stringify([ex.paperKey, ex.school, ex.district, ex.kind, a.title])))
      continue;
    const { paperKey: keyId, district, year, kind, school } = ex;
    const prior = catalog.get(keyId);
    const course = a.spec?.course ?? prior?.course ?? "未标学期";
    if (!a.spec?.copy && a.spec?.expectedQuestions)
      expected.set(keyId, Math.max(expected.get(keyId) ?? 0, a.spec.expectedQuestions));
    if (prior && prior.course === "未标学期") prior.course = course;
    if (
      prior &&
      (prior.district !== district ||
        prior.school !== school ||
        prior.year !== year ||
        prior.kind !== kind ||
        prior.course !== course)
    ) {
      prior.missing++;
      continue;
    }
    if (!prior)
      catalog.set(keyId, {
        key: keyId,
        school,
        district,
        year,
        kind,
        course,
        title: a.title,
        questions: 0,
        copies: 0,
        missing: 0,
      });
    const id = key(keyId, a.spec?.canonicalNo ?? a.no);
    const same = occurrences.get(id) ?? [];
    same.push(a);
    occurrences.set(id, same);
  }
  return { catalog, occurrences, expected };
}

export async function readExams(f: ExamFilter, agent = false): Promise<ExamReport> {
  if (agent) checkBankScope();
  if (f.from && f.to && f.from > f.to) throw new ServiceError("起始年份晚于结束年份", 400);
  const sources = await prisma.questionSourceAppearance.findMany({
    where: { examHistory: { some: {} } },
    distinct: ["materialId"],
    select: { materialId: true },
  });
  const all: ExamSourceRow[] = [];
  for (const { materialId } of sources) all.push(...(await examSource(materialId, !agent)));
  const { catalog, occurrences, expected } = latestPapers(all);
  const candidates = [...catalog.values()].sort((a, b) => b.year - a.year || collator.compare(a.key, b.key));
  const papers = candidates.filter((p) => matchPaper(p, f));
  const rows: ExamRow[] = [];
  let stale = 0;
  const searchTerms = (f.search ?? "").split(/\s+/).map(searchText).filter(Boolean);
  const aliases = new Map<string, string[]>();
  if (searchTerms.length)
    for (const c of await prisma.questionConcept.findMany({
      where: { dimension: { in: ["knowledge_point", "exam_pattern"] } },
      distinct: ["dimension", "tag"],
      orderBy: { revision: "desc" },
    })) {
      const names = JSON.parse(c.aliasesJson) as string[];
      aliases.set(key(c.dimension, c.tag), names);
    }
  for (const places of occurrences.values()) {
    const valid = places.filter((x) => x.versionId === x.last?.versionId);
    const anchor = valid.find((x) => !x.spec?.copy);
    const p = catalog.get(places[0].last!.paperKey)!;
    if (!matchPaper(p, f)) continue;
    stale += places.length - valid.length;
    if (!anchor) {
      p.missing++;
      continue;
    }
    p.title = anchor.title;
    p.questions++;
    p.copies += valid.length - 1;
    const no = anchor.spec?.canonicalNo ?? anchor.no;
    const lines = anchor.spec?.lines.length ? anchor.spec.lines : anchor.defaults;
    const locations = valid.map((v) => ({ title: v.title, no: v.no, page: v.page }));
    for (const [idx, line] of lines.entries()) {
      if (f.role && line.role !== f.role) continue;
      const task = anchor.tasks.find(
        (t) => t.target.part === line.part && (!line.ref || t.target.ref === line.ref)
      );
      if (!task) {
        p.missing++;
        continue;
      }
      const evidence = anchor.tasks
        .filter((t) => t.target.part === line.part)
        .map((t) => t.quote)
        .join(" ")
        .slice(0, 520);
      if (searchTerms.length) {
        const fields = [
          line.topic,
          line.pattern,
          line.ability,
          line.strand ?? "",
          line.focus ?? "",
          ...(line.role === "option" ? [] : [evidence]),
          ...(aliases.get(key("knowledge_point", line.topic)) ?? []),
          ...(aliases.get(key("exam_pattern", line.pattern)) ?? []),
        ].map(searchText);
        if (!searchTerms.every((t) => fields.some((v) => v.includes(t)))) continue;
      }
      rows.push({
        ...line,
        id: rowId(anchor.appearanceId, idx),
        year: p.year,
        paperKey: p.key,
        no,
        questionId: anchor.questionId,
        versionId: anchor.versionId,
        appearanceId: anchor.appearanceId,
        revision: anchor.revision,
        evidence,
        locations,
        target: task.target,
        link: task.teacherPath ?? "/questions/library",
      });
    }
  }
  rows.sort(
    (a, b) =>
      a.year - b.year ||
      collator.compare(a.paperKey, b.paperKey) ||
      collator.compare(a.no, b.no) ||
      collator.compare(a.part, b.part) ||
      typeRank[a.role] - typeRank[b.role]
  );
  for (const p of papers) {
    const count = expected.get(p.key);
    p.missing = Math.max(p.missing, count ? Math.abs(count - p.questions) : 1);
  }
  const complete = papers.filter((p) => p.questions > 0 && !p.missing);
  const eligible = new Set(complete.map((p) => p.key));
  const knowledge = await enrichExamRows(rows, f.classId, agent);
  const matrix = examMatrix(
    rows.filter((r) => eligible.has(r.paperKey)),
    complete,
    f
  );
  const totals = {
    papers: complete.length,
    incomplete: papers.length - complete.length,
    questions: new Set(rows.map((r) => key(r.paperKey, r.no))).size,
    parts: rows.length,
    unmapped: rows.filter(none).length,
    stale,
    ...scoreSummary(rows),
  };
  return {
    rows,
    knowledge,
    matrix,
    totals,
    papers,
    classId: f.classId,
    facets: {
      years: [...new Set(candidates.map((p) => p.year))].sort((a, b) => a - b),
      schools: unique(candidates.map((p) => p.school)),
      kinds: unique(candidates.map((p) => p.kind)),
      courses: unique(candidates.map((p) => p.course)),
      districts: unique(candidates.map((p) => p.district)),
      classes: agent ? [] : await examClasses(),
    },
  };
}

export async function agentExams(input: z.infer<typeof examReadOp>) {
  checkBankScope();
  const { operation, view = "summary", materialId, offset = 0, limit = 20, ...filters } = input;
  if (view === "source") {
    if (!materialId) throw new ServiceError("先用 find 选定试卷，再传 materialId", 400);
    const source = await prepareExam(materialId);
    return {
      ...source,
      questions: source.questions.slice(offset, offset + limit),
      total: source.questions.length,
      nextOffset: offset + limit < source.questions.length ? offset + limit : null,
    };
  }
  if (materialId) throw new ServiceError("按原卷查看设问时使用 view=source", 400);
  const f = examFilter.parse(filters);
  const result = await readExams(f, true);
  const params = new URLSearchParams({view:"exams"});
  if (view === "knowledge") params.set("map","knowledge");
  for(const [key,value] of Object.entries(f)) if(value!==undefined) params.set(key,String(value));
  const url = "/questions/library?"+params.toString();
  const { totals, papers } = result;
  const entries = view === "rows" ? result.rows : view === "knowledge" ? result.knowledge : result.matrix;
  const page = entries.slice(offset, offset + limit);
  const heat = result.matrix.slice(offset, offset + limit);
  const lookup = new Map(result.rows.map((row) => [row.id, row]));
  const items =
    view !== "summary"
      ? page
      : heat.map((x) => ({
          ...x,
          years: x.years.map(({ rowIds, ...cell }) => ({
            ...cell,
            examples: rowIds.slice(0, 4).map((id) => {
              const r = lookup.get(id)!;
              return {
                paperKey: r.paperKey,
                no: r.no,
                part: r.part,
                role: r.role,
                option: r.option,
                focus: r.focus,
                source: r.source,
                link: "/questions/library?view=exams&row=" + encodeURIComponent(id),
              };
            }),
          })),
        }));
  return {
    operation,
    view,
    url,
    totals,
    papers: papers.slice(0, 40),
    total: entries.length,
    nextOffset: offset + limit < entries.length ? offset + limit : null,
    items,
    basis:
      "按同一考试和统一题位计数。samples=0 缺卷，缺分保持未知。同题多个标签只按小问计一次总分。选项与独立书写分开看。agent 为建议，official 为教师导入的命题资料。按 search、role 细查，view=rows 返回原题链接，knowledge 查教材与覆盖。",
  };
}
