import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { SharedTaskTarget, TaskSuggestion } from "@/lib/contracts/material-review";
import { candidatePath } from "@/lib/question-bank/candidate-link";
import { candidateTasks } from "@/lib/question-bank/candidate-tasks";
import { answerHint } from "@/lib/question-bank/answer-review";
import { initialNote, intakeContentIssue, likelyFigure, textFor } from "@/lib/question-bank/intake-analysis";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { parseStoredMaterialMeta } from "./question-capture-service";
import { ServiceError } from "./service-error";

export function reviewKey(json: string) {
  return createHash("sha256").update(json).digest("hex");
}

const stale = () => new ServiceError("共享内容或题序已变化，请重新搜索后再核对", 409);
const denied = () => new ServiceError("设问不在当前共享范围内，请重新搜索已共享材料", 403);
type Source = { id: string; title: string; pagesJson: string; taken: string };
const blankAliases = new Map<string, string>();

// Authorization is read from the material on every request. Never consult
// per-process upload grants here, or expand a teacher's selected sequence.
function* sharedQuestions(source: Source, only?: string) {
  const meta = parseStoredMaterialMeta(source.pagesJson);
  const review = meta.review;
  if (review?.shared !== true || !permittedIntakeText(source.title)) return;
  const byNo = new Map(meta.questions.map((q) => [q.questionNo, q]));
  if (byNo.size !== meta.questions.length) return;
  const order = review.sequence ?? [...byNo.keys()];
  const taken = new Set<string>(JSON.parse(source.taken));
  for (const no of order) {
    if ((only !== undefined && only !== no) || taken.has(no) || !permittedIntakeText(no)) continue;
    const q = byNo.get(no);
    if (!q || !q.stemText?.trim() || q.hasLeakMarkers || !permittedIntakeText(textFor(q))) continue;
    const note = meta.intake?.notes?.[no];
    if (note?.excluded) continue;
    const focus = review.focus?.[no];
    const answerSource = review.companion?.title;
    const saved = !!review.saved?.includes(no);
    const contentIssue = meta.layoutPending ? "原卷题序待核对" : intakeContentIssue(q);
    const solution = meta.intake?.solutions?.[no];
    yield {
      q,
      saved,
      contentIssue,
      focus: focus && permittedIntakeText(focus) ? focus : undefined,
      answerSource: answerSource && permittedIntakeText(answerSource) ? answerSource : undefined,
      context: {
        contentIssue: contentIssue || undefined,
        solution: solution?.questionHash === reviewKey(JSON.stringify(q)) ? answerHint(solution) : undefined,
        labels: (note ?? initialNote(q, blankAliases)).labels.filter((l) => permittedIntakeText(l.tag)),
        suggested: meta.intake?.suggestions?.[no]?.labels.filter((l) => permittedIntakeText(l.tag)),
        teacherLabels: !!note,
        hasImages: likelyFigure(q),
        unresolved: meta.intake?.work?.[no]?.remaining,
      },
    };
  }
}

// Only the selected version and question may supply text to a review. No
// raster IDs, local filenames, drawing regions or full source pages leave ST.
export async function inspectSharedTask(target: SharedTaskTarget) {
  const row = await prisma.sourceMaterial.findUnique({
    where: { id: target.materialId },
    select: { id: true, title: true, pagesJson: true, appearances: { select: { questionNo: true } } },
  });
  if (!row) throw denied();
  const [source] = sharedQuestions(
    { ...row, taken: JSON.stringify(row.appearances.map((a) => a.questionNo)) },
    target.no,
  );
  if (!source) throw denied();
  if (reviewKey(row.pagesJson) !== target.revision) throw stale();
  const { q, context, focus, saved, contentIssue, answerSource } = source;
  const hit = Array.from(candidateTasks(q, context)).find((t) => t.ref === target.ref && t.part === target.part);
  if (!hit) throw stale();
  return {
    status: "review_only",
    target,
    title: row.title,
    teacherEdited: saved,
    focus,
    task: hit,
    original: {
      sharedStem: q.sharedStemText,
      stem: q.stemText,
      options: q.options,
      answer: q.answerText,
      analysis: q.analysisText,
      pages: hit.pages,
      answerPages: q.answerPages,
      answerSource,
    },
    needsVisualReview: context.hasImages || !!q.requiresManualCrop || !!contentIssue,
    contentIssue,
    teacherPath: candidatePath(target),
    notice: "保留原文和教师修订。合列答案仅供查证，不直接视为该小问的答案。需看图时请教师在本机核对。未确认入库。",
  };
}

// Corrections never become question text, annotations, sharing settings or
// approvals. Keep them out of search so an unreviewed answer cannot become
// the source for another agent's verification.
export async function suggestSharedTask(target: SharedTaskTarget, suggestion: TaskSuggestion) {
  if (!permittedIntakeText(suggestion.proposedText) || !permittedIntakeText(suggestion.reason))
    throw new ServiceError("请移除学生信息和私人联系方式", 400);
  const row = await prisma.sourceMaterial.findUnique({
    where: { id: target.materialId },
    select: { id: true, title: true, pagesJson: true, appearances: { select: { questionNo: true } } },
  });
  if (!row) throw denied();
  const [source] = sharedQuestions(
    { ...row, taken: JSON.stringify(row.appearances.map((a) => a.questionNo)) },
    target.no,
  );
  if (!source) throw denied();
  const meta = parseStoredMaterialMeta(row.pagesJson);
  if (meta.review?.shared !== true) throw denied();
  const checks = meta.review.checks ?? [];
  const questionHash = reviewKey(JSON.stringify(source.q));
  const prior = checks.find(
    (c) =>
      c.target.no === target.no &&
      c.target.part === target.part &&
      c.target.ref === target.ref &&
      c.suggestion.field === suggestion.field &&
      c.questionHash === questionHash,
  );
  const receipt = (revision: string, deduplicated: boolean) => ({
    state: "pending",
    deduplicated,
    formalWrites: 0,
    target: { ...target, revision },
    teacherPath: candidatePath({ ...target, revision }),
  });
  const current = reviewKey(row.pagesJson);
  if (
    prior?.target.revision === target.revision &&
    JSON.stringify(prior.suggestion) === JSON.stringify(suggestion)
  )
    return receipt(current, true);
  if (target.revision !== current) throw stale();
  if (prior || checks.length >= 200) throw new ServiceError("已有待核意见或已达本卷上限，请先由教师核对", 409);
  const hit = Array.from(candidateTasks(source.q, source.context)).find(
    (t) => t.ref === target.ref && t.part === target.part,
  );
  if (!hit) throw stale();
  meta.review.checks = [...checks, { target, suggestion, quote: hit.quote.slice(0, 320), questionHash }];
  // Update only the review field. Retain opaque metadata and every original version.
  const pagesJson = JSON.stringify({ ...JSON.parse(row.pagesJson), review: meta.review });
  const changed = await prisma.sourceMaterial.updateMany({
    where: { id: row.id, pagesJson: row.pagesJson, appearances: { none: { questionNo: target.no } } },
    data: { pagesJson },
  });
  if (!changed.count) throw stale();
  return receipt(reviewKey(pagesJson), false);
}

export async function searchSharedTasks(
  query: string,
  offset: number,
  limit: number,
  revision?: string,
  materialId?: string,
) {
  // Read and discard one small group of materials at a time. This avoids
  // building a complete intake sheet and running duplicate checks per paper.
  const items = [];
  let matches = 0,
    materials = 0,
    after = "";
  const snapshot = createHash("sha256").update(JSON.stringify([query, materialId]));
  for (;;) {
    const rows = await prisma.$queryRaw<Source[]>`
      SELECT m.id,m.title,m.pagesJson,
        (SELECT json_group_array(a.questionNo) FROM QuestionSourceAppearance a WHERE a.materialId=m.id) AS taken
      FROM SourceMaterial m
      WHERE m.id > ${after} AND (${materialId ?? null} IS NULL OR m.id=${materialId ?? null})
        AND CASE WHEN json_valid(m.pagesJson) THEN json_type(m.pagesJson,'$.review.shared')='true' ELSE 0 END
      ORDER BY m.id LIMIT 12`;
    for (const row of rows) {
      const version = reviewKey(row.pagesJson);
      snapshot.update(JSON.stringify([row.id, row.title, version, JSON.parse(row.taken).sort()]));
      let matched = false;
      for (const { q, context, saved } of sharedQuestions(row)) {
        for (const hit of candidateTasks(q, context, query)) {
          if (!matched) {
            materials++;
            matched = true;
          }
          if (matches++ < offset || items.length >= limit) continue;
          const target: SharedTaskTarget = {
            materialId: row.id,
            revision: version,
            no: hit.no,
            part: hit.part,
            ref: hit.ref,
          };
          items.push({
            target,
            title: row.title,
            teacherEdited: saved,
            pages: hit.pages,
            kind: hit.kind,
            quote: hit.quote.length <= 300 ? hit.quote : hit.quote.slice(0, 96) + " … " + hit.quote.slice(-190),
            terms: hit.terms,
            proposedTerms: hit.proposedTerms,
            answerState: !q.answerText
              ? "missing"
              : hit.answer
                ? "located"
                : hit.parentAnswer
                  ? "grouped"
                  : "check_parent",
            matchScope: hit.matchScope,
            qualityFlags: hit.qualityFlags,
            review: hit.review,
          });
        }
      }
    }
    if (rows.length < 12) break;
    after = rows.at(-1)!.id;
  }
  const version = snapshot.digest("hex");
  if (revision && version !== revision) throw stale();
  return {
    status: "review_only",
    matches,
    materials,
    items,
    revision: version,
    nextOffset: offset + items.length < matches ? offset + items.length : null,
    notice:
      "只查教师已共享的候选，命中按设问计。按原样传回 target 查看原题和对应答案。翻页带上本次 revision。未命中不代表私有材料中没有。",
  };
}
