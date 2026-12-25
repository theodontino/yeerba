import type { ParsedPageInfo, ParsedQuestionCandidate, ParsedTextLine } from "./paper-parser";

// These sheets put the question type and platform statistics on a separate line.
// A second, numbered "答案解析" section belongs to the same questions.
const heading =
  /^\s*(\d{1,3})\s*(填空题|选择题|单选题|多选题|解答题|实验题|计算题|推断题|综合题|简答题)(?:\s*\d+次作答.*)?\s*$/u;
const solutions = /^(?:参考答案(?:与解析)?|答案解析|答案与解析|试题解析)$/;
const section = /^[一二三四五六七八九十]+、.{1,12}题$/;
const normal = (s: string) => s.normalize("NFKC").trim();
// Some PDFs embed the ordinal in a font without a character map. Keep
// the original rows; use their order only when the key independently
// repeats the section layout, digit widths and one key per question.
function recoverOrdinals(lines: ParsedTextLine[], cut: number) {
  if (
    cut < 0 ||
    lines.some((l) => heading.test(normal(l.text))) ||
    !lines.some((l) => /^\0+$/.test(normal(l.text)))
  )
    return;
  function markers(start: number, end: number) {
    let title = "";
    const anchors: { at: number; title: string; width: number }[] = [];
    for (let i = start; i < end; i++) {
      const s = normal(lines[i].text);
      if (section.test(s)) title = s;
      if (/^\0+$/.test(s)) anchors.push({ at: i, title, width: s.length });
    }
    return anchors;
  }
  const left = markers(0, cut),
    right = markers(cut + 1, lines.length);
  if (left.length < 2 || left.length !== right.length) return;
  const out = lines.slice();
  for (const [i, l] of left.entries()) {
    const r = right[i];
    if (
      !l.title ||
      l.title !== r.title ||
      l.width !== r.width ||
      l.width !== String(i + 1).length ||
      (left[i + 1]?.at ?? cut) <= l.at + 1
    )
      return;
    const key = lines.slice(r.at + 1, right[i + 1]?.at).map((row) => normal(row.text));
    if (key[0] !== "答案" || key.lastIndexOf("答案") !== 0 || key.indexOf("解析") < 2) return;
    const type = l.title.split("、")[1];
    if (!heading.test("1 " + type)) return;
    for (const { at } of [l, r]) out[at] = { ...lines[at], text: String(i + 1) + " " + type };
  }
  return out;
}
function blocks(lines: ParsedTextLine[]) {
  const starts = lines.flatMap((l, i) => {
    const m = normal(l.text).match(heading);
    return m ? [{ i, no: m[1], type: m[2] }] : [];
  });
  return starts.map((s, j) => {
    const rows = lines.slice(s.i + 1, starts[j + 1]?.i ?? lines.length);
    while (rows.length && section.test(normal(rows.at(-1)!.text))) rows.pop();
    return { ...s, header: lines[s.i], rows, stop: lines[s.i + 1 + rows.length] };
  });
}

export function parseWorksheet(
  pages: ParsedPageInfo[],
  clean: (s: string) => { cleanText: string; leakedMarkers: string[] },
  splitChoice?: (raw: string) => {
    stemText: string;
    options: string[];
    marked?: boolean;
    answerText?: string | null;
  },
) {
  // Only strip a page counter in the bottom margin. A fraction can be part of the answer.
  const footers = new Map<number, number>();
  const original = pages.flatMap((p) =>
    p.textLines.filter((l) => {
      if (l.y < 0.9 * p.height || !/^(?:\d+\s*\/\s*\d+|\0+\/\0+)$/.test(normal(l.text))) return true;
      const marks = p.diagramHints.flatMap(({ rect: r }) =>
        r && r.y > 0.9 * p.height && r.y <= l.y && r.y + r.h >= l.y && Math.abs(r.w - r.h) < 2 ? [r.y] : [],
      );
      footers.set(p.pageNumber, Math.floor(Math.min(l.y, ...marks) - 2));
      return false;
    }),
  );
  const cut = original.findIndex((l) => solutions.test(normal(l.text)));
  const recovered = recoverOrdinals(original, cut);
  const lines = recovered ?? original;
  const prompts = blocks(cut < 0 ? lines : lines.slice(0, cut));
  if (!prompts.length || (prompts.length === 1 && !/次作答/.test(prompts[0].header.text) && cut < 0)) return null;
  const answers = cut < 0 ? [] : blocks(lines.slice(cut + 1));
  const valid = prompts.every((q, i) => Number(q.no) === i + 1);
  if (!valid) return null;
  const paired =
    answers.length === prompts.length &&
    answers.every((a, i) => a.no === prompts[i].no && a.type === prompts[i].type);
  const leakedMarkersFound: string[] = [];
  const text = (rows: ParsedTextLine[]) => {
    const t = clean(rows.map((l) => l.text.trim()).join("\n"));
    leakedMarkersFound.push(...t.leakedMarkers);
    return t.cleanText.trim();
  };
  const questions = prompts.map(({ no, header, rows, stop, type }, i): ParsedQuestionCandidate => {
    const before = leakedMarkersFound.length;
    const sol = paired ? answers[i].rows : [];
    const a = sol.findIndex((l) => /^【?答案】?[：:]?$/.test(normal(l.text)));
    const b = sol.findIndex((l) => /^【?(?:解析|详解)】?[：:]?$/.test(normal(l.text)));
    let answerText = a >= 0 && b > a ? text(sol.slice(a + 1, b)) : null;
    const analysisText = answerText ? text(sol.slice(b + 1)) : null;
    const pageStart = header.page;
    const limit = stop ?? lines[cut];
    const end = rows.at(-1) ?? header;
    const pageEnd = Math.max(end.page, (limit?.page ?? end.page) - 1);
    const regions = [];
    let visualCount = 0;
    let uncertain = !rows.length;
    for (const page of pages.filter((p) => p.pageNumber >= pageStart && p.pageNumber <= pageEnd)) {
      const top = page.pageNumber === pageStart ? Math.ceil(header.y + header.height + 1) : 0;
      const bottom =
        limit?.page === page.pageNumber
          ? Math.floor(limit.y - 2)
          : (footers.get(page.pageNumber) ?? Math.floor(page.height));
      if (bottom <= top || !page.hasText || page.width <= 0) {
        uncertain = true;
        continue;
      }
      visualCount += page.diagramHints.filter(
        (h) => h.rect && h.rect.y >= top && h.rect.y + h.rect.h <= bottom && h.rect.h > page.height * 0.03,
      ).length;
      regions.push({ page: page.pageNumber, x: 0, y: top, w: Math.floor(page.width), h: bottom - top });
    }
    const raw = text(rows);
    const parsed = splitChoice && /选择|单选|多选/.test(type) ? splitChoice(raw) : { stemText: raw, options: [] };
    const { stemText, options } = parsed;
    if (parsed.marked) {
      uncertain = true;
      answerText ??= parsed.answerText ?? null;
    }
    const inlineAnswer = /(?:【答案】|^答案[：:]|^答案$)/m.test(raw);
    const answerHeader = answerText && paired ? answers[i].header : undefined;
    const answerHeight = pages.find((p) => p.pageNumber === answerHeader?.page)?.height;
    return {
      ...(answerHeader && answerHeight ? { answerTop: answerHeader.y / answerHeight } : {}),
      qSeq: i + 1,
      questionNo: no,
      ...(recovered ? { numberByOrder: true } : {}),
      rawLabel: no + " " + type,
      sectionIdx: 0,
      sectionTitle: type,
      stemText,
      sharedStemText: null,
      options,
      answerText,
      analysisText,
      analysisStatus: answerText && analysisText ? "complete" : "pending_supplement",
      pageStart,
      pageEnd,
      hasCrossPage: pageEnd > pageStart,
      hasSharedStem: false,
      regions,
      diagramRefs: [],
      visualCount,
      reviewRequired: true,
      requiresManualCrop: uncertain || inlineAnswer || leakedMarkersFound.length > before,
      hasLeakMarkers: leakedMarkersFound.length > before,
      ...(answerHeader ? { answerPages: [answers[i].header.page, sol.at(-1)!.page] as [number, number] } : {}),
    };
  });
  return { questions, leakedMarkersFound };
}
