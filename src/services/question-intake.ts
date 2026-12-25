import {
  formatQuestionPromptSections,
  type AnnotationValidationResult,
} from "@/lib/question-bank/annotation-validator";
import { dimensions } from "@/lib/contracts/question-network";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import {
  editIntake,
  intakeSuggestionOp,
  publishIntake,
  type IntakeRow,
  type IntakeSheet,
  type IntakeResult,
  type IntakeNote,
} from "@/lib/contracts/question-intake";
import {
  answerNumbers,
  answerSections,
  cleanText,
  writingTask,
  missingEquationGlyphs,
  intakeContentIssue,
  initialNote,
  likelyFigure,
  partsOf,
  textFor,
} from "@/lib/question-bank/intake-analysis";
import {
  explicitAliases,
  intakeAliases,
  termKey,
  vocabularyFor,
  type TeachingTerm,
} from "@/lib/question-bank/annotation-terms";
import { permittedIntakeText, safeIntakeContent as safe } from "@/lib/question-bank/intake-privacy";
import { holdReason } from "@/lib/question-bank/answer-review";
export { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { intakeTasks, type IntakePlan } from "@/lib/question-bank/intake-tasks";
import { summarizeComparison, type IntakeComparison } from "@/lib/question-bank/intake-comparison";
import {
  normalizeQuestionNo,
  type ParsedQuestionCandidate as Candidate,
} from "@/lib/question-bank/paper-parser";
import {
  captureQuestionFromMaterial,
  parseStoredMaterialMeta,
  type StoredMaterialPagesMeta as Meta,
} from "./question-capture-service";
import { reviewKey } from "./material-review";
import { teacherTerms } from "./annotation-terms";
import { mapVersionDto } from "./question-response-service";
import { detectQuestionContentGaps } from "@/lib/question-bank/semantic-ir";
import { verifyPinnedLessonActivities } from "./lesson-plan-service";
import { saveReviewedLink } from "./question-links";
import { ServiceError } from "./service-error";

type Material = { id: string; title: string; sourceKind: string; mimeType: string; pagesJson: string };
const conflict = () => new ServiceError("材料或核对内容已变化，请刷新后继续", 409);
const compact = (s: string | null | undefined) => (s ?? "").normalize("NFC").replace(/\s+/g, "");
const signature = (q: { sharedStemText?: string | null; stemText: string; options: string[] }) =>
  JSON.stringify([compact(q.sharedStemText), compact(q.stemText), q.options.map(compact)]);
export const docx = (m: Pick<Material, "mimeType">) =>
  m.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const hasOwn = <T>(dict: Record<string, T> | undefined, key: string) =>
  dict && Object.hasOwn(dict, key) ? dict[key] : undefined;

async function load(id: string, revision: string) {
  const material = await prisma.sourceMaterial.findUnique({ where: { id } });
  if (!material || reviewKey(material.pagesJson) !== revision) throw conflict();
  return { material, meta: parseStoredMaterialMeta(material.pagesJson) };
}
async function save(material: Material, meta: Meta, revoke = true) {
  if (revoke && meta.review) {
    meta.review.shared = false;
    if (meta.review.proposal) meta.review.proposal.outdated = true;
  }
  const pagesJson = JSON.stringify(meta);
  const updated = await prisma.sourceMaterial.updateMany({
    where: { id: material.id, pagesJson: material.pagesJson },
    data: { pagesJson },
  });
  if (!updated.count) throw conflict();
  return { revision: reviewKey(pagesJson) };
}

function conditions(q: Candidate, n: IntakeNote, m: Material, meta: Meta, images: string[]) {
  const gaps: string[] = [],
    warnings: string[] = [];
  if (meta.layoutPending) warnings.push("原卷题序待核对");
  if(missingEquationGlyphs(q.stemText))warnings.push("微粒可能只在原图中，请对照原页核对配平形式");
  if(q.numberByOrder)warnings.push("题号字形缺失，按前后两区相同顺序定位，请对照原卷");
  const concern = intakeContentIssue(q);
  if(concern) gaps.push(concern);
  if (!q.stemText.trim() || (q.hasSharedStem && !q.sharedStemText?.trim())) gaps.push("题干待补");
  if (!q.answerText?.trim()) gaps.push("答案待补");
  if (
    !q.sharedStemText?.trim() &&
    /(?:见|结合|根据|承接|延续|参照)(?:上题|上文材料|上题材料)|^(?:[（(]1[）)])?\s*(?:指出|写出|说明)?\s*该(?:氧化还原)?反应/.test(
      q.stemText,
    )
  )
    gaps.push("共用题干待补");
  if (!q.analysisText?.trim()) warnings.push("解析待补");
  if (q.hasLeakMarkers || !safe(textFor(q)) || !safe(JSON.stringify(n)))
    gaps.push("疑含个人信息，需移除后重新导入");
  if (/\[(?:UNRECOVERABLE_)?FORMULA\]/i.test(textFor(q))) gaps.push("公式待补");
  if (textFor(q).includes("识别截断")) gaps.push("识别截断，请核对原文");
  if (q.requiresManualCrop) gaps.push("需重划题面范围");
  if (!docx(m)) {
    if (!q.regions.length) gaps.push("未定位题面");
    for (let i = q.pageStart; i <= q.pageEnd; i++)
      if (!meta.pageRasterAssetIds[i - 1] || !q.regions.some((r) => (r.page ?? q.pageStart) === i)) {
        gaps.push("跨页范围或页图不齐");
        break;
      }
  }
  if (/缺[失少]?图|图[片像]?缺[失少]|图待补/.test(q.stemText) || images.includes("missing"))
    gaps.push("缺图");
  else if (images.some((_, i) => !n.imageNotes[i]?.trim())) gaps.push("图意未核对");
  if (!n.labels.some((t) => t.dimension === "knowledge_point")) gaps.push("知识点待补");
  if (!n.labels.some((t) => t.dimension === "exam_pattern")) gaps.push("考法待补");
  if (!n.labels.some((t) => t.dimension === "capability")) gaps.push("能力待补");
  if (n.labels.some((t) => t.dimension === "prerequisite_knowledge") === n.noPrerequisites)
    gaps.push("先备待核对");
  if (q.hasCrossPage) warnings.push("题面跨页");
  if (/[⁺⁻₀-₉]|[A-Za-z]\d|[+=→]/.test(textFor(q))) warnings.push("核对公式");
  return { gaps, warnings };
}
type Match = {
  questionId: string;
  versionId: string;
  stemText: string;
  sharedStemText: string | null;
  optionsJson: string;
  answerText: string | null;
  diagramAssetIdsJson: string;
  title: string | null;
};
async function matches(questions: Candidate[]) {
  const requested = new Set(questions.map(signature));
  const out = new Map<string, Match>();
  if (!requested.size) return out;
  // Bound memory even for a large library. Only compare current question versions.
  const stems = JSON.stringify([
    ...new Set(questions.map((q) => q.stemText.replace(/[ \n\r\t\u3000\u00a0]/g, ""))),
  ]);
  let cursor = "";
  for (;;) {
    const rows = await prisma.$queryRaw<
      Match[]
    >`SELECT q.id questionId,v.id versionId,v.stemText,v.sharedStemText,v.optionsJson,v.answerText,v.diagramAssetIdsJson,
    (SELECT m.title FROM QuestionSourceAppearance a JOIN SourceMaterial m ON a.materialId=m.id WHERE a.questionId=q.id ORDER BY a.createdAt LIMIT 1) title
    FROM Question q JOIN QuestionVersion v ON v.id=q.currentVersionId AND v.questionId=q.id
    WHERE q.subject='chemistry' AND
      replace(replace(replace(replace(replace(replace(v.stemText,' ',''),char(10),''),char(13),''),char(9),''),char(12288),''),char(160),'')
      IN (SELECT value FROM json_each(${stems})) AND q.id>${cursor} ORDER BY q.id LIMIT 500`;
    for (const row of rows) {
      let options: unknown;
      try {
        options = JSON.parse(row.optionsJson);
      } catch {
        continue;
      }
      if (!Array.isArray(options) || options.some((v) => typeof v !== "string")) continue;
      const key = signature({ ...row, options });
      if (requested.has(key) && !out.has(key)) out.set(key, row);
    }
    if (rows.length < 500 || out.size === requested.size) break;
    cursor = rows[rows.length - 1].questionId;
  }
  return out;
}

export async function intakeSheet(
  m: Material,
  meta: Meta,
  captured: string[],
  vocabulary?: TeachingTerm[],
): Promise<IntakeSheet> {
  const empty = {
    exam: meta.intake?.exam ?? null,
    canConfirm: /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(
      process.env.STUDENT_TRACK_TEACHER_CONFIRMATION_VERIFIER ?? "",
    ),
  };
  if (!meta.questions.length) return { ...empty, rows: [] };
  const questions = meta.questions.filter((q) => !captured.includes(q.questionNo));
  const [terms, duplicates] = await Promise.all([vocabulary ?? teacherTerms(), matches(questions)]);
  const aliases = explicitAliases(terms);
  const noCounts = new Map<string, number>();
  for (const item of meta.questions) {
    const key = normalizeQuestionNo(item.questionNo);
    noCounts.set(key, (noCounts.get(key) ?? 0) + 1);
  }
  const seen = new Map<string, string>();
  const patterns = new Map<string, string>();
  const rows: IntakeSheet["rows"] = [];
  for (const q of questions) {
    const no = q.questionNo;
    const saved = hasOwn(meta.intake?.notes, no),
      suggested = hasOwn(meta.intake?.suggestions, no);
    const note = saved ?? initialNote(q, aliases);
    const parts = answerNumbers(q);
    // Keep a previously annotated parent or enumerated condition editable.
    const priorParts = new Set([...(saved?.labels ?? []), ...(suggested?.labels ?? [])].map((t) => t.part));
    if (priorParts.size)
      for (const { part } of partsOf(q.stemText)) {
        if (priorParts.has(part) && !parts.includes(part)) parts.push(part);
      }
    const embedded = q.diagramRefs.flatMap((ref) =>
      meta.embeddedImageAssetMap[ref] ? [meta.embeddedImageAssetMap[ref]] : [],
    );
    const images = embedded.length ? embedded : likelyFigure(q) ? [docx(m) ? "missing" : "original"] : [];
    if (docx(m) && embedded.length !== q.diagramRefs.length && !images.includes("missing"))
      images.push("missing");
    const { gaps, warnings } = conditions(q, note, m, meta, images);
    if ((noCounts.get(normalizeQuestionNo(no)) ?? 0) > 1) gaps.push("原卷题号重复，需区分大题");
    if (note.labels.some((t) => t.part && !parts.includes(t.part))) gaps.push("小问编号已变化");
    const row: IntakeRow = { no, note, parts, gaps, warnings, images, hasEdits: !!saved, suggested };
    if (!q.answerText?.trim() && !q.analysisText?.trim()) {
      const stored = hasOwn(meta.intake?.solutions, no);
      const solution = stored?.questionHash === reviewKey(JSON.stringify(q)) ? stored : undefined;
      const holds = intakeTasks(q, true).flatMap(task => {
        const reason = holdReason(q, task) || solution?.held?.find(h => h.ref === task.ref)?.reason;
        return reason ? [{ ref: task.ref, part: task.part, reason }] : [];
      });
      if (holds.length) row.answerHolds = holds;
      // Do not allow an older whole-question draft to fill a newly held part.
      if (solution && holds.every(h => solution.held?.some(s => s.ref === h.ref)))
        row.solution = solution.draft;
    }
    const unfinished=hasOwn(meta.intake?.work,no)?.remaining.length;
    if (unfinished && !saved){
      row.unfinished=unfinished;
      gaps.push("还有 "+unfinished+" 个设问待补，可继续整理或逐题核对");
    }
    const key = signature(q),
      d = duplicates.get(key);
    if (d) {
      const reusable =
        !images.length &&
        d.diagramAssetIdsJson === "[]" &&
        !!q.answerText &&
        compact(d.answerText) === compact(q.answerText);
      row.duplicate = {
        questionId: d.questionId,
        versionId: d.versionId,
        stem: d.stemText.slice(0, 150),
        title: d.title ?? "题库原题",
        reusable,
      };
      if (!note.duplicate || (note.duplicate === "reuse" && !reusable)) gaps.push("同题干待判断");
      if (note.duplicate === "reuse" && reusable) {
        for (const reason of ["知识点待补", "能力待补", "考法待补", "先备待核对"]) {
          const i = gaps.indexOf(reason);
          if (i !== -1) gaps.splice(i, 1);
        }
      }
    } else if (note.duplicate === "reuse") gaps.push("原题已变化");
    const repeated = seen.get(key);
    if (repeated) {
      warnings.push("与本卷第 " + repeated + " 题同题干");
      if (note.duplicate !== "separate") gaps.push("同卷重题待判断");
    }
    if (!note.excluded && !gaps.length) seen.set(key, no);
    for (const t of note.labels.filter(
      (t) => t.dimension === "exam_pattern" || t.dimension === "solution_method",
    )) {
      const k = t.dimension + t.tag;
      const peer = patterns.get(k);
      if (peer && peer !== no && !row.similar) row.similar = { no: peer, basis: t.tag };
      else if (!note.excluded) patterns.set(k, no);
    }
    if (suggested) gaps.push("助教标注待处理");
    if (
      note.relation &&
      !meta.questions.some((peer) => peer.questionNo === note.relation?.peer && peer.questionNo !== no)
    )
      gaps.push("关联题待核对");
    rows.push({ ...row, stamp: reviewKey(JSON.stringify(row)) });
  }
  return { ...empty, rows };
}

function checkLabels(q: Candidate, labels: IntakeNote["labels"], evidence = false) {
  const parts = partsOf(q.stemText).map((p) => p.part);
  const answers = evidence ? answerSections(q) : [];
  const seen = new Set<string>();
  for (const t of labels) {
    const k = JSON.stringify([t.dimension, t.tag, t.part]);
    if (seen.has(k)) throw new ServiceError("同一位置的标签重复", 400);
    seen.add(k);
    if (t.part && !parts.includes(t.part)) throw new ServiceError("小问编号与原文不符", 400);
    if (
      evidence &&
      t.part &&
      !answers.some((p) => p.part === t.part && compact(p.text).includes(compact(t.evidence)))
    )
      throw new ServiceError("小问依据须来自对应的作答位置", 400);
    if (evidence && !compact(textFor(q)).includes(compact(t.evidence)))
      throw new ServiceError("标注依据应摘自对应题面、答案或解析", 400);
  }
}

export async function submitIntakeAnnotations(raw: unknown) {
  const input = intakeSuggestionOp.parse(raw);
  const { material, meta } = await load(input.materialId, input.revision);
  if (!meta.review?.shared) throw new ServiceError("尚未共享这份材料", 403);
  const allowed = new Set(meta.review.sequence ?? meta.questions.map((q) => q.questionNo));
  const captured = await prisma.questionSourceAppearance.findMany({
    where: { materialId: material.id },
    select: { questionNo: true },
  });
  const suggestions = { ...meta.intake?.suggestions };
  for (const { no, labels, relation } of input.items) {
    const q = meta.questions.find((q) => q.questionNo === no);
    if (
      !q ||
      !allowed.has(no) ||
      hasOwn(suggestions, no) ||
      captured.some((c) => c.questionNo === no) ||
      !safe(JSON.stringify([labels, relation]))
    )
      throw conflict();
    if (relation && (relation.peer === no || !allowed.has(relation.peer))) throw conflict();
    if (!labels.length && !relation) throw new ServiceError("缺少标注或关系", 400);
    checkLabels(q, labels, true);
    suggestions[no] = { labels, relation };
  }
  meta.intake = { ...meta.intake, suggestions };
  return {
    ...(await save(material, meta, false)),
    state: "pending",
    items: input.items.length,
    formalWrites: 0,
  };
}

export async function changeIntake(id: string, raw: unknown) {
  const input = editIntake.parse(raw);
  const { material, meta } = await load(id, input.revision);
  const state = (meta.intake ??= {});
  const taken = await prisma.questionSourceAppearance.findMany({
    where: { materialId: id },
    select: { questionNo: true },
  });
  if (input.action === "combineSuggestions") {
    const sheet = await intakeSheet(
      material,
      meta,
      taken.map((t) => t.questionNo),
    );
    for (const row of sheet.rows) {
      if (!row.suggested || row.hasEdits || row.note.excluded || row.unfinished) continue;
      const note = row.note;
      for (const label of row.suggested.labels) {
        if (
          !note.labels.some(
            (t) => t.dimension === label.dimension && t.part === label.part && t.tag === label.tag,
          )
        )
          note.labels.push(label);
      }
      if (note.labels.length > 150) throw new ServiceError("单题标注过多，请逐题复核", 400);
      if (row.suggested.relation) note.relation = row.suggested.relation;
      state.notes = { ...state.notes, [row.no]: note };
      if (state.suggestions) delete state.suggestions[row.no];
      if (state.work) delete state.work[row.no];
    }
    return save(material, meta);
  }
  if (input.action === "source") {
    if (taken.length) throw new ServiceError("已有题入库，后续出处修订请在题库中进行", 409);
    if (!safe(JSON.stringify(input.exam))) throw new ServiceError("请检查考试信息", 400);
    state.exam = input.exam;
    return save(material, meta);
  }
  const no = input.no;
  const q = meta.questions.find((item) => item.questionNo === no);
  const published = (n: string) => taken.some((t) => t.questionNo === n);
  if (published(no)) throw conflict();
  if (input.action === "annotate") {
    if (!q || !safe(JSON.stringify(input.note))) throw conflict();
    checkLabels(q, input.note.labels);
    state.notes = { ...state.notes, [no]: input.note };
    if (state.suggestions) delete state.suggestions[no];
    if (state.work) delete state.work[no];
    return save(material, meta);
  }
  const unchanged = (n: string) =>
    !published(n) &&
    !hasOwn(state.notes, n) &&
    !hasOwn(state.suggestions, n) &&
    !meta.review?.saved?.includes(n);
  if (input.action === "merge") {
    const i = meta.questions.findIndex((item) => item.questionNo === no),
      other = meta.questions[i + 1];
    if (
      !q ||
      !other ||
      other.questionNo !== input.other ||
      !unchanged(no) ||
      !unchanged(other.questionNo) ||
      q.hasLeakMarkers ||
      other.hasLeakMarkers ||
      q.sharedStemText !== other.sharedStemText ||
      q.options.length ||
      other.options.length
    )
      throw new ServiceError("只允许合并相邻且未修订、无独立选项的误拆候选", 409);
    q.stemText += "\n" + other.stemText;
    q.pageEnd = other.pageEnd;
    q.regions.push(...other.regions);
    q.hasCrossPage = q.pageStart !== q.pageEnd;
    q.diagramRefs.push(...other.diagramRefs);
    q.visualCount = (q.visualCount ?? 0) + (other.visualCount ?? 0);
    q.requiresManualCrop = !!(q.requiresManualCrop || other.requiresManualCrop);
    q.answerText = [q.answerText, other.answerText].filter(Boolean).join("\n") || null;
    q.analysisText = [q.analysisText, other.analysisText].filter(Boolean).join("\n") || null;
    q.analysisStatus = q.answerText && q.analysisText ? "complete" : "pending_supplement";
    q.reviewRequired = true;
    if (other.answerPages) q.answerPages = [q.answerPages?.[0] ?? other.answerPages[0], other.answerPages[1]];
    meta.questions.splice(i + 1, 1);
    if (meta.review?.sequence) meta.review.sequence = meta.review.sequence.filter((n) => n !== input.other);
  } else {
    if (docx(material)) throw new ServiceError("文档题请直接核对文字和嵌图", 400);
    const regions = input.regions;
    const first = regions[0].page ?? 1,
      last = regions.at(-1)?.page ?? 1;
    let prev = first;
    for (const r of regions) {
      const n = r.page ?? 1,
        p = meta.pages.find((p) => p.pageNumber === n);
      if (
        !p ||
        !meta.pageRasterAssetIds[n - 1] ||
        n < prev ||
        n > prev + 1 ||
        r.x + r.w > p.width ||
        r.y + r.h > p.height ||
        r.w < 10 ||
        r.h < 10
      )
        throw new ServiceError("范围超出原页、页序错误或缺页图", 400);
      prev = n;
    }
    const lines = regions.flatMap((r) =>
      meta.pages
        .find((p) => p.pageNumber === (r.page ?? 1))!
        .textLines.filter(
          (l) =>
            l.y + l.height / 2 >= r.y &&
            l.y + l.height / 2 <= r.y + r.h &&
            l.x < r.x + r.w &&
            l.x + l.width > r.x,
        ),
    );
    if (!safe(lines.map((l) => l.text).join("\n")))
      throw new ServiceError("区域内有个人信息，请重新圈定", 400);
    if (q) {
      if (q.hasLeakMarkers || input.splitFrom) throw conflict();
      Object.assign(q, {
        regions,
        pageStart: first,
        pageEnd: last,
        hasCrossPage: last !== first,
        requiresManualCrop: false,
        reviewRequired: true,
      });
      const note = hasOwn(state.notes, no);
      if (note) note.imageNotes = [];
    } else {
      if (
        meta.questions.some((item) => normalizeQuestionNo(item.questionNo) === normalizeQuestionNo(no)) ||
        normalizeQuestionNo(no) !== no ||
        no.length > 80
      )
        throw conflict();
      const from = meta.questions.find((item) => item.questionNo === input.splitFrom);
      if (input.splitFrom && (!from || !unchanged(input.splitFrom) || from.hasLeakMarkers)) throw conflict();
      const next: Candidate = {
        qSeq: meta.questions.length + 1,
        questionNo: no,
        rawLabel: no,
        sectionIdx: 0,
        sectionTitle: null,
        stemText: cleanText(lines.map((l) => l.text).join("\n")),
        sharedStemText: null,
        options: [],
        answerText: null,
        analysisText: null,
        analysisStatus: "pending_supplement",
        pageStart: first,
        pageEnd: last,
        hasCrossPage: last !== first,
        hasSharedStem: false,
        regions,
        diagramRefs: [],
        reviewRequired: true,
        hasLeakMarkers: false,
      };
      if (from) {
        const cut = regions[0];
        const r = from.regions.find((r) => (r.page ?? 1) === first && r.y < cut.y && r.y + r.h > cut.y);
        if (!r || regions.length !== 1 || from.regions.length !== 1 || cut.y - r.y < 10 || last !== first)
          throw new ServiceError("请在单页候选框内圈出下半题，保留上半题", 400);
        r.h = cut.y - r.y;
        from.stemText = cleanText(
          meta.pages[first - 1].textLines
            .filter((l) => l.y + l.height / 2 >= r.y && l.y + l.height / 2 < cut.y)
            .map((l) => l.text)
            .join("\n"),
        );
        from.options = [];
        from.answerText = null;
        from.analysisText = null;
        from.answerPages = undefined;
        from.analysisStatus = "pending_supplement";
        meta.questions.splice(meta.questions.indexOf(from) + 1, 0, next);
      } else meta.questions.push(next);
    }
  }
  return save(material, meta);
}

async function writeDetails(
  tx: Prisma.TransactionClient,
  questionId: string,
  appearanceId: string,
  row: IntakeRow,
  exam: IntakeSheet["exam"],
  peer?: { questionId: string; versionId: string },
) {
  const { note } = row;
  const q = await tx.question.findUniqueOrThrow({
    where: { id: questionId },
    select: { currentVersionId: true },
  });
  const versionId = q.currentVersionId;
  if (!versionId) throw conflict();
  if (note.duplicate === "reuse") {
    if (row.duplicate?.versionId !== versionId || row.duplicate.questionId !== questionId) throw conflict();
  } else {
    const version = await tx.questionVersion.findUniqueOrThrow({ where: { id: versionId } });
    const { imageRefs } = detectQuestionContentGaps({
      currentVersion: mapVersionDto(version),
      annotations: [],
    });
    if (
      imageRefs.length !== row.images.length ||
      imageRefs.some((image, i) => row.images[i] !== "original" && image.assetId !== row.images[i])
    )
      throw new ServiceError("图意与配图不对应，请重新确认", 409);
    const labels = note.labels.map((t) => ({
      dimension: t.dimension,
      tag: t.tag,
      targetPart: t.part || null,
      evidence: t.evidence || null,
      description: t.dimension === "common_pitfall" ? "推测的易错点，非学生实测" : null,
    }));
    labels.push({
      dimension: "prerequisite_check",
      tag: note.noPrerequisites ? "checked_none" : "checked_with_prerequisites",
      targetPart: null,
      evidence: null,
      description: null,
    });
    for (const [i, img] of imageRefs.entries())
      labels.push({
        dimension: "image_semantics",
        tag: "verified_diagram",
        targetPart: img.assetId,
        evidence: null,
        description: note.imageNotes[i],
      });
    await tx.questionAnnotation.createMany({
      data: labels.map((t) => ({ ...t, source: "teacher", questionId, questionVersionId: versionId })),
    });
  }
  const gate = await verifyPinnedLessonActivities(
    [{ questionId, versionId }],
    { verificationMode: "teacher_only", excludedKnowledgeTags: [] },
    tx,
  );
  if (gate.slotConflicts.length)
    throw new ServiceError("题目未通过正式组卷核查，请核对先备、图意和公式", 409);
  if (exam) await tx.examAttribution.create({ data: { ...exam, appearanceId, versionId, revision: 1 } });
  if (note.relation && peer)
    await saveReviewedLink(tx, {
      action: "link",
      revision: 0,
      active: true,
      note: note.relation.reason,
      relation: {
        type: "question",
        kind: note.relation.kind,
        left: [questionId, versionId],
        right: [peer.questionId, peer.versionId],
      },
    });
}

export async function publishReviewed(id: string, raw: unknown): Promise<IntakeResult> {
  const { selected, revision } = publishIntake.parse(raw);
  if (new Set(selected.map((item) => item.no)).size !== selected.length) throw conflict();
  const { material, meta } = await load(id, revision);
  const prior = await prisma.questionSourceAppearance.findMany({
    where: { materialId: id },
    select: { questionNo: true, questionId: true, question: { select: { currentVersionId: true } } },
  });
  const linked = new Map(
    prior.flatMap((item) =>
      item.question.currentVersionId
        ? [
            [
              item.questionNo,
              { questionId: item.questionId, versionId: item.question.currentVersionId },
            ] as const,
          ]
        : [],
    ),
  );
  const { rows, exam } = await intakeSheet(
    material,
    meta,
    prior.map((p) => p.questionNo),
  );
  const todo = new Map(selected.map((item) => [item.no, item.stamp]));
  const result: IntakeResult = { added: 0, reused: 0, unchanged: 0, failed: [], ids: [] };
  // Each question is atomic; a broken crop must not discard a previously confirmed item.
  while (todo.size) {
    let advanced = false;
    for (const [no, stamp] of todo) {
      const row = rows.find((r) => r.no === no);
      const n = row?.note;
      if (n?.relation && todo.has(n.relation.peer)) continue;
      todo.delete(no);
      advanced = true;
      try {
        const previous = linked.get(no);
        if (previous) {
          result.ids.push(previous.questionId);
          result.unchanged++;
          continue;
        }
        if (!row || !n || row.stamp !== stamp) throw conflict();
        if (n.excluded || row.gaps.length) throw new ServiceError(row.gaps.join("、") || "已排除", 409);
        const question = meta.questions.find((q) => q.questionNo === no)!;
        checkLabels(question, n.labels);
        const peer = n.relation ? linked.get(n.relation.peer) : undefined;
        if (n.relation && !peer) throw new ServiceError("请同时选入关联的基础题", 409);
        const captured = await captureQuestionFromMaterial(
          {
            materialId: id,
            materialRevision: revision,
            createdBy: "teacher",
            questionNo: no,
            targetQuestionId: n.duplicate === "reuse" ? row.duplicate!.questionId : undefined,
            maxScore: n.score ?? undefined,
          },
          {
            useCropAsDiagram: row.images.includes("original"),
            commit: (tx, qid, aid) => writeDetails(tx, qid, aid, row, exam, peer),
          },
        );
        if (captured.status !== "captured") throw new ServiceError("题面待补", 409);
        linked.set(no, { questionId: captured.question.id, versionId: captured.version.id });
        result.ids.push(captured.question.id);
        if (captured.deduplicated) result.unchanged++;
        else if (n.duplicate === "reuse") result.reused++;
        else result.added++;
      } catch (error) {
        result.failed.push({
          no,
          reason: error instanceof ServiceError ? error.message : "未完成入库，请重新读取后再核对",
        });
      }
    }
    if (!advanced) {
      for (const no of todo.keys()) result.failed.push({ no, reason: "题间关系循环，请调整后重试" });
      break;
    }
  }
  return result;
}

export function intakeBlock(q: Candidate, row: IntakeRow, mode: "annotate" | "find" = "annotate"): string | undefined {
  if (row.note.excluded) return "已排除";
  if (!q.stemText.trim()) return "题干待补";
  if (q.hasLeakMarkers || !permittedIntakeText(textFor(q))) return "疑含个人信息";
  if (mode === "find") return;
  const concern = intakeContentIssue(q);
  if(concern) return concern;
  if (row.hasEdits) return "已有手工标注";
  if (row.duplicate) return "同题干待判断";
  return row.gaps.find(g => ["缺图", "原卷题号重复，需区分大题", "公式待补", "共用题干待补", "同卷重题待判断", "识别截断，请核对原文"].includes(g));
}

export function filterIntakeLabels(
  q: Candidate,
  row: IntakeRow,
  output: AnnotationValidationResult,
  aliases: Map<string, string>,
  count: (reason: string) => void,
  previous: IntakeRow["suggested"],
) {
  let rejected = 0;
  const accepted: AnnotationValidationResult["annotations"] = [];
  const labels: IntakeNote["labels"] = [];
  const pending = new Set(output.uncertainFields);
  const pattern = (name: string) => aliases.get(termKey("exam_pattern", name)) ?? name;
  const missing = pattern("缺项配平");
  const alternatives = new Set(
    [
      "系数配平",
      "给定微粒归位配平",
      "电极反应式书写",
      "根据反应条件写离子方程式",
      "由反应条件写化学方程式",
    ].map(pattern),
  );

  const existing = [...row.note.labels, ...(previous?.labels ?? [])];
  const asks=intakeTasks(q,true);
  const writingPatterns=new Set([missing,...alternatives,pattern("方程式配平")]);
  const parts = partsOf(q.stemText);
  const source = [q.sharedStemText, q.stemText, ...q.options].map(compact);
  for (const a of output.annotations) {
    const tag = aliases.get(termKey(a.dimension, a.tag)) ?? a.tag;
    const label = { dimension: a.dimension, tag, part: a.targetPart || "", evidence: a.evidence };
    const ask=asks.find(t=>t.ref===a.taskRef);
    const kind=ask?writingTask(ask.text,!ask.part&&q.options.length>=2):"";
    if(kind==="选择或判断"&&((a.dimension==="exam_pattern"&&writingPatterns.has(tag))||
       (a.dimension==="response_format"&&/方程式|反应式|配平/.test(tag)))){
      if(a.taskRef)pending.add(a.taskRef);
      count("choice_not_writing");rejected++;continue;
    }
    if (a.dimension === "exam_pattern" && tag === missing) {
      // The brief quote can omit a skeleton at the start of a long ask.
      // Recover the complete ask by ref, never a neighbouring task or the key.
      const conflict = output.annotations.some(
        (t) =>
          t.taskRef === a.taskRef &&
          ((t.dimension === "exam_pattern" && alternatives.has(pattern(t.tag))) ||
            (t.dimension === "response_format" && /电极反应|选择选项/.test(t.tag))),
      );
      if (!ask || kind!=="缺项配平" || conflict) {
        if (a.taskRef) pending.add(a.taskRef);
        count("unsupported_missing_species");
        rejected++;
        continue;
      }
    }
    if (
      [...labels, ...existing].some(
        (l) => l.dimension === label.dimension && l.tag === label.tag && l.part === label.part,
      )
    ) {
      accepted.push(a);
      count("duplicate");
      continue;
    }
    // A part can require two answers, methods or concepts. Preserve a
    // previous rating instead of adding a conflicting second rating.
    if (
      previous &&
      ["difficulty", "cognitive_level", "integration", "context_familiarity"].includes(label.dimension) &&
      existing.some((l) => l.dimension === label.dimension && l.part === label.part)
    ) {
      count("occupied_field");
      continue;
    }
    const quote = compact(label.evidence);
    let reason = "";
    if (existing.length + labels.length >= 150) reason = "capacity";
    else if (!permittedIntakeText(JSON.stringify(label))) reason = "unsafe";
    else if (!Object.hasOwn(dimensions, label.dimension)) reason = "invalid_dimension";
    else if (!tag.trim() || tag.length > 120 || label.evidence.length > 320) reason = "invalid_length";
    else if (!quote || !source.some((s) => s.includes(quote))) reason = "unmatched_evidence";
    else if (label.part && !parts.some((p) => p.part === label.part && compact(p.text).includes(quote)))
      reason = "wrong_part";
    if (reason) {
      count(reason);
      rejected++;
      continue;
    }
    accepted.push(a);
    labels.push(label);
  }

  return { labels, rejected, accepted, pending };
}

// This entry is for the on-device bank CLI only. The external MCP entry
// above still requires explicit sharing. Neither path can publish a question.
export async function annotateLocalIntake(
  materialId: string,
  limit: number,
  apply: boolean,
  infer: (text: string, parts: string[], plan: IntakePlan) => Promise<AnnotationValidationResult>,
  { supplement = false, compare = false }: { supplement?: boolean; compare?: boolean } = {},
) {
  if (compare && (apply || supplement)) throw new ServiceError("对照仅可独立预览", 400);
  const original = await prisma.sourceMaterial.findUnique({ where: { id: materialId } });
  if (!original) throw new ServiceError("材料不存在", 404);
  const meta = parseStoredMaterialMeta(original.pagesJson);
  const taken = await prisma.questionSourceAppearance.findMany({
    where: { materialId },
    select: { questionNo: true },
  });
  const terms = (await teacherTerms()).filter((t) => permittedIntakeText(JSON.stringify(t)));
  const aliases = intakeAliases(terms);
  const sheet = await intakeSheet(
    original,
    meta,
    taken.map((a) => a.questionNo),
    terms,
  );
  const suggestions = { ...meta.intake?.suggestions };
  const diagnostics: Record<string, number> = Object.create(null);
  function count(reason: string, n = 1) {
    if (n) diagnostics[reason] = (diagnostics[reason] ?? 0) + n;
  }
  // A comparison is an independent preview. Never merge the old answers
  // into the prompt or the new suggestions. Do not emit source passages.
  const compactMarks = (items: IntakeNote["labels"]) =>
    items.map(({ part, dimension, tag }) => ({ part, dimension, tag }));
  const comparison: IntakeComparison[] = [];
  const counts = {
    attempted: 0,
    pending: 0,
    labels: 0,
    rejectedLabels: 0,
    ungrounded: 0,
    unavailable: 0,
    skipped: 0,
    unchanged: 0,
  };
  for (const row of sheet.rows) {
    if (counts.attempted >= limit) break;
    const q = meta.questions.find((it) => it.questionNo === row.no)!;
    if (intakeBlock(q, row) || (row.suggested && !supplement && !compare)    ) {
      counts.skipped++;
      continue;
    }
    // Earlier analyses may contain a previous assistant's interpretation.
    // Keep the answer as context, and ground tags only in the actual question.
    const text = formatQuestionPromptSections({ ...q, analysisText: null });
    const tasks = intakeTasks(q);
    if (!tasks.length) {
      count("no_task");
      counts.skipped++;
      continue;
    }
    const vocabulary = vocabularyFor([q.sharedStemText, q.stemText, ...q.options].join("\n"), terms, aliases);
    counts.attempted++;
    let output: AnnotationValidationResult;
    try {
      output = await infer(text, row.parts, { tasks, vocabulary });
    } catch {
      counts.unavailable++;
      count("model_unavailable");
      break;
    }
    for (const reason of output.rejectedReasons)
      count(/^[a-z_]{1,36}$/.test(reason) ? reason : "invalid_output");
    count("unresolved_task", output.uncertainFields.length);
    count("missing_task", output.evidenceGaps.length);
    counts.rejectedLabels += output.rejectedReasons.length;
    const {labels,rejected} = filterIntakeLabels(q,row,output,aliases,count,compare?undefined:row.suggested);
    counts.rejectedLabels+=rejected;
    if (compare)
      comparison.push({
        no: row.no,
        positions: [...new Set(tasks.map((t) => t.part))],
        before: compactMarks(row.suggested?.labels ?? []),
        after: compactMarks(labels),
        rules: compactMarks(row.note.labels),
      });
    if (!labels.length) {
      if (output.ok) counts.unchanged++;
      else counts.ungrounded++;
      continue;
    }
    suggestions[row.no] = {
      ...row.suggested,
      labels: [...(row.suggested?.labels ?? []), ...labels],
    };
    counts.pending++;
    counts.labels += labels.length;
  }
  if (apply && counts.pending) {
    // The teacher could have captured an item while the local model was busy.
    // Save only if both the reviewed text and publication state are unchanged.
    meta.intake = { ...meta.intake, suggestions };
    if (meta.review) {
      meta.review.shared = false;
      if (meta.review.proposal) meta.review.proposal.outdated = true;
    }
    const changed = await prisma.sourceMaterial.updateMany({
      where: {
        id: materialId,
        pagesJson: original.pagesJson,
        appearances: { none: { questionNo: { in: Object.keys(suggestions) } } },
      },
      data: { pagesJson: JSON.stringify(meta) },
    });
    if (!changed.count) throw conflict();
  }
  return {
    mode: compare ? "compare" : apply ? "pending" : "preview",
    ...counts,
    diagnostics,
    formalWrites: 0,
    ...(compare ? { comparison, summary: summarizeComparison(comparison) } : {}),
  };
}
