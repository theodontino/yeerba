import { blockProgramIntake } from "./intake-policy";
import { z } from "zod";
import {
  buildRegionsForLines,
  inlineSolution,
  normalizeQuestionNo,
  presplitBlock,
  type ParsedPageInfo,
  type ParsedTextLine,
  type ParsedQuestionCandidate,
} from "@/lib/question-bank/paper-parser";
import { cleanText, partsOf } from "@/lib/question-bank/intake-analysis";
import {
  disambiguateNumbers,
  parseStoredMaterialMeta,
  type StoredMaterialPagesMeta,
} from "./question-capture-service";
import { prisma } from "@/lib/prisma";
import { reviewKey } from "./material-review";
import { permittedIntakeText } from "./question-intake";
const index = z.number().int().nonnegative();
export const structureSchema = z.object({
  kind: z.enum(["exam", "practice", "mixed", "reference", "uncertain"]),
  answerTables: z.array(z.object({
    line: index,
    numbers: z.array(z.coerce.string().trim().min(1).max(32)).max(500),
    answers: z.array(z.string().trim().min(1).max(120)).max(500),
  })).optional(),
  items: z
    .array(
      z.tuple([
        z.union([z.string().trim().min(1).max(32), index]),
        index,
        index,
        index,
        index,
        index,
        index,
        index,
        index,
      ]),
    )
    .max(500),
});
export type Structure = z.infer<typeof structureSchema>;

// Historical layout records remain readable; only an agent can propose new boundaries.
export async function proposeStructure(..._legacy: unknown[]): Promise<never> {
  return blockProgramIntake();
}

export function assembleStructure(meta: StoredMaterialPagesMeta, plan: Structure, peer?: StoredMaterialPagesMeta) {
  if (plan.kind === "uncertain" || (plan.kind === "reference") !== !plan.items.length) throw Error("待核材料类型");
  const primary = meta.pages.flatMap((p) => p.textLines);
  const all = peer ? primary.concat(peer.pages.flatMap((p) => p.textLines)) : primary;
  const text = (rows: ParsedTextLine[]) => cleanText(rows.map(l => l.text).join("\n"));
  const span = (a: number, b: number, source = primary) => {
    if (!a && !b) return [];
    if (a < 1 || a > b || b > source.length) throw Error("行号越界");
    return source.slice(a - 1, b);
  };
  let previous = 0;
  const bodies = new Set<number>(),
    answers = new Set<number>();
  for (const [, a, b, , , , , c, d] of plan.items) {
    if (a <= previous || !span(a, b).length) throw Error("题面重叠");
    previous = b;
    for (let i = a; i <= b; i++) bodies.add(i);
    if (c || d) for (const [i] of span(c, d).entries()) bodies.add(c + i);
  }
  // Qwen may point several MCQs at the same printed key (e.g. 1-3 ACB).
  // Accept it only when each number has exactly one source letter.
  const keys = new Map<number, Map<number, string>>();
  for (const line of new Set(plan.items.map((item) => item[3]).filter(Boolean))) {
    const refs = plan.items.filter((item) => item[3] === line && item[4] === line);
    if (refs.length < 2) continue;
    const key = new Map<number, string>();
    const source = text(span(line, line, all));
    const table = plan.answerTables?.find(t => t.line === line);
    if (table) {
      // Check the two ordered rows against the source. A guessed or shifted
      // answer cell must never be attributed to a printed key.
      // Boundaries in printed keys may include full-width labels next to a number.
      const words = (text: string) => text.normalize("NFKC")
        .split(/[\s\p{Ps}\p{Pe}:]+|(?<=\d)[.、](?=\s|[A-Z])/u).filter(Boolean);
      const tokens = words(source);
      const matchesRow = (values: string[]) => {
        const cells = values.flatMap(words);
        return cells.length > 0 && tokens.some((_, i) => cells.every((v, k) => tokens[i + k] === v));
      };
      const columns = table.numbers.flatMap((no, i) => [no, table.answers[i]]);
      if (!table.numbers.length || table.numbers.length !== table.answers.length ||
          !(matchesRow(table.numbers) && matchesRow(table.answers) || matchesRow(columns)))
        throw Error("原表与对应答案不一致");
      table.numbers.forEach((n, i) => key.set(Number(n), table.answers[i]));
      if (key.size !== table.numbers.length) throw Error("答案表有重复题号");
    }
    const rest = table ? "" : source.replace(/(\d+)[-—~～](\d+)\s*([A-D]+)/g, (_, a, b, letters: string) => {
      if (Number(b) - Number(a) + 1 !== letters.length) throw Error("答案个数待核");
      for (let i = 0; i < letters.length; i++) {
        if (key.has(Number(a) + i)) throw Error("答案题号重复");
        key.set(Number(a) + i, letters[i]);
      }
      return "";
    });
    if (
      rest.trim() ||
      bodies.has(line) ||
      refs.length !== key.size ||
      new Set(refs.map((r) => Number(r[0]))).size !== refs.length ||
      refs.some((r) => !key.has(Number(r[0])))
    )
      throw Error("答案范围冲突");
    keys.set(line, key);
    answers.add(line);
  }
  const questions = plan.items.map(([raw, a, b, aa, ab, ea, eb, c, d], i): ParsedQuestionCandidate => {
    const no = normalizeQuestionNo(String(raw));
    if (!no || !/\d|[一二三四五六七八九十]/.test(no) || !permittedIntakeText(no)) throw Error("原题号待核");
    const rows = span(a, b),
      shared = span(c, d);
    const source = [...shared, ...rows];
    if (source.some(l => l.kind === "answer" || l.kind === "analysis"))
      throw Error("题面混入答案，请对照原页");
    const pageStart = source[0].page,
      pageEnd = rows.at(-1)!.page;
    const body = text(rows);
    const paper = presplitBlock(body);
    // A table can repeat A/B/C/D, and a subquestion may have its own
    // options. A flat option list would swallow following subquestions.
    if (partsOf(body).length || paper.options.some((v, k) => !v.startsWith(String.fromCharCode(65 + k) + "."))) {
      // Preserve nested options but never put an answer already separated
      // by presplitBlock back into the student text.
      if(paper.answerText||paper.analysisText)throw Error("答案与题面重叠");
      paper.stemText = body;
      paper.options = [];
    }
    if (!paper.stemText || !permittedIntakeText(text(source))) throw Error("原文待核");
    const linked: ParsedTextLine[] = [];
    function fromAnswer(start: number, end: number, key?: Map<number, string>) {
      if (!start && !end) return null;
      if (peer && start <= primary.length) throw Error("解析卷位置待核");
      const section = span(start, end, all);
      linked.push(...section);
      if (key && start === end) return key.get(Number(no))!;
      for (let k = start; k <= end; k++) {
        if (bodies.has(k) || answers.has(k)) throw Error("答案范围冲突");
        answers.add(k);
      }
      const result = text(section)
        .replace(/^【?(?:参考答案|答案|解析|详解)】?[：:]?(?:\n|$)/u, "")
        .trim();
      if (!permittedIntakeText(result)) throw Error("答案待核");
      return result || null;
    }
    const overlay = peer ? null : inlineSolution(rows);
    if(overlay && !permittedIntakeText(overlay.text))throw Error("答案待核");
    const answerText = fromAnswer(aa, ab, keys.get(aa)) ?? paper.answerText ?? overlay?.text ?? null,
      analysisText = fromAnswer(ea, eb) ?? paper.analysisText;
    // Non-adjacent common material and the question must not enclose
    // intervening questions or answer keys in a single student crop.
    const regions = shared.length && d + 1 !== a
      ? [...buildRegionsForLines(shared, meta.pages), ...buildRegionsForLines(rows, meta.pages)]
      : buildRegionsForLines(source, meta.pages);
    const visuals = regions.reduce(
      (count, r) =>
        count +
        (meta.pages
          .find((p) => p.pageNumber === r.page)
          ?.diagramHints.filter((h) => h.rect && h.rect.y + h.rect.h > r.y && h.rect.y < r.y + r.h).length ?? 0),
      0,
    );
    const diagramRefs = [...new Set([...text(source).matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]))];
    const answerHeight = linked.length && (peer ?? meta).pages.find((p) => p.pageNumber === linked[0].page)?.height;
    return {
      qSeq: i + 1,
      questionNo: no,
      rawLabel: String(raw),
      sectionTitle: null,
      sectionIdx: 0,
      sharedStemText: text(shared) || null,
      hasSharedStem: !!shared.length,
      stemText: paper.stemText,
      options: paper.options,
      answerText,
      analysisText,
      analysisStatus: answerText && analysisText ? "complete" : "pending_supplement",
      pageStart,
      pageEnd,
      hasCrossPage: pageEnd > pageStart,
      regions,
      diagramRefs,
      visualCount: visuals,
      reviewRequired: true,
      hasLeakMarkers: false,
      requiresManualCrop: !!(paper.answerText || paper.analysisText),
      ...(linked.length
        ? {
            answerPages: [linked[0].page, linked.at(-1)!.page] as [number, number],
            answerTop: answerHeight ? linked[0].y / answerHeight : undefined,
          }
        : overlay ? {answerPages:overlay.pages} : {}),
    };
  });
  disambiguateNumbers(questions);
  return questions;
}

// One update per original. A changed teacher draft or an ambiguous match
// leaves that material entirely untouched. This cannot publish questions.
export async function useStructure(
  id: string,
  revision: string,
  raw: unknown,
  apply = false,
  peerRevision?: string,
  ocrPages?: ParsedPageInfo[],
  keepPrefix = 0,
  peerPages?: ParsedPageInfo[],
) {
  const plan = structureSchema.parse(raw);
  const row = await prisma.sourceMaterial.findUniqueOrThrow({ where: { id } });
  if (reviewKey(row.pagesJson) !== revision) throw Error("原件已变化");
  const meta = parseStoredMaterialMeta(row.pagesJson);
  if (
    meta.review?.shared ||
    meta.review?.saved?.length ||
    meta.review?.sequence ||
    meta.review?.proposal ||
    meta.intake?.notes ||
    (await prisma.questionSourceAppearance.count({ where: { materialId: id } }))
  )
    throw Error("材料已经人工处理");
  let peer;
  if (meta.review?.companion) {
    const other = await prisma.sourceMaterial.findUniqueOrThrow({ where: { id: meta.review.companion.id } });
    if (other.sha256 !== meta.review.companion.sha256 || reviewKey(other.pagesJson) !== peerRevision)
      throw Error("解析已变化");
    peer = parseStoredMaterialMeta(other.pagesJson);
    if (peerPages) peer.pages = peerPages;
  }
  if (
    ocrPages &&
    (ocrPages.length !== meta.pages.length ||
      ocrPages.some(
        (p, i) =>
          p.pageNumber !== meta.pages[i].pageNumber ||
          p.width !== meta.pages[i].width ||
          p.height !== meta.pages[i].height,
      ))
  )
    throw Error("页图已变化");
  const questions = assembleStructure(ocrPages ? { ...meta, pages: ocrPages } : meta, plan, peer);
  if (peer && ocrPages && !questions.some(q => q.answerPages))
    throw Error("未能从配套卷定位任何答案");
  const old = meta.questions;
  if (
    peer &&
    old.some((q) => q.answerText && !questions.some((slot) => slot.questionNo === q.questionNo && slot.answerText))
  )
    throw Error("配对答案缺失");
  const fixed = old.filter(
    (q, i) =>
      i < keepPrefix ||
      !!meta.intake?.suggestions?.[q.questionNo] ||
      meta.intake?.work?.[q.questionNo]?.remaining.length === 0,
  );
  const proposed = [...questions];
  let separate = false;
  for (const saved of fixed) {
    const i = questions.findIndex(
      (q) => q.questionNo === saved.questionNo && q.pageStart <= saved.pageEnd && q.pageEnd >= saved.pageStart,
    );
    if (i >= 0) {
      questions[i] = saved;
      continue;
    }
    // Keep earlier sections intact only when no new source region or
    // answer crosses into them. The same page can include two sections.
    const overlaps = ([first, last]: number[]) => first <= saved.pageEnd && last >= saved.pageStart;
    if (
      !questions.length ||
      peer ||
      saved.answerPages ||
      proposed.some(
        (q) =>
          q.questionNo === saved.questionNo ||
          (overlaps([q.pageStart, q.pageEnd]) &&
            (!q.regions.length ||
              !saved.regions.length ||
              q.regions.some((a) =>
                saved.regions.some((b) => a.page === b.page && a.y < b.y + b.h && b.y < a.y + a.h),
              ))) ||
          (q.answerPages && overlaps(q.answerPages)),
      )
    )
      throw Error("旧成果需对照");
    separate = true;
    questions.push(saved);
  }
  if (fixed.length) {
    const reserved = new Set(fixed.map((q) => q.qSeq));
    let seq = 1;
    questions.sort((a, b) => a.pageStart - b.pageStart);
    for (const item of questions) {
      if (fixed.includes(item)) continue;
      while (reserved.has(seq)) seq++;
      item.qSeq = seq++;
    }
  }
  if (meta.intake?.work) {
    const locked = new Set(fixed.map((q) => q.questionNo));
    meta.intake.work = Object.fromEntries(Object.entries(meta.intake.work).filter(([no]) => locked.has(no)));
  }
  const stats = {
    kind: plan.kind,
    prior: old.length,
    questions: questions.length,
    frozen: fixed.length,
    answers: questions.filter((q) => q.answerText).length,
    analysis: questions.filter((q) => q.analysisText).length,
  };
  if (apply) {
    meta.questions = questions;
    if (ocrPages) meta.pages = ocrPages;
    delete meta.layoutPending;
    delete meta.pageDraft;
    (meta.intake??={}).layout={by:"qwen",kind:plan.kind};
    meta.needsManualRegion = questions.some((q) => q.requiresManualCrop);
    meta.manualRegionReason =
      plan.kind === "reference"
        ? "本机 Qwen 识别为参考资料，保留原件，未拆为练习。"
        : ocrPages
          ? "本机 Qwen 已直接读图整理，请对照原页核对题面、公式和答案。"
          : "本机 Qwen 已按原页整理题目，答案和配图请对照原件核实。";
    if (separate) meta.manualRegionReason += " 部分原有片段已有标注，保留原样，请对照原页核对分题。";
    const saved = await prisma.sourceMaterial.updateMany({
      where: { id, pagesJson: row.pagesJson, appearances: { none: {} } },
      data: { pagesJson: JSON.stringify(meta) },
    });
    if (!saved.count) throw Error("材料已变化");
    return {...stats,revision:reviewKey(JSON.stringify(meta))};
  }
  return stats;
}
