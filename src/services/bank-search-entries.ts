import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { ParsedQuestionCandidate as Question } from "@/lib/question-bank/paper-parser";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { unsafeStudentText } from "@/lib/question-bank/student-answer-markers";
import { intakeContentIssue, likelyFigure } from "@/lib/question-bank/intake-analysis";
import { dimensions } from "@/lib/contracts/question-network";
import type { SharedTaskTarget } from "@/lib/contracts/material-review";

// The teacher's local launcher opts into question-level reading. This is
// never a client parameter, upload grant, or permission to edit a paper.
export function canReadBank() {
  return process.env.YEERBA_AGENT_BANK_READ === "1";
}
export function agentCanFindMaterial(
  eligible: boolean,
  review?: { shared?: boolean; excludeAgentSearch?: boolean; companion?: unknown },
) {
  if (!eligible || !canReadBank() || review?.excludeAgentSearch) return false;
  // Old releases set shared:false automatically on pairing. Preserve the
  // more restrictive interpretation for other old unshared review records.
  return review?.shared !== false || review.excludeAgentSearch === false || !!review.companion;
}
type Origin = "bank" | "inbox";
type RecordRow = {
  id: string;
  subject: string;
  versionId: string | null;
  materialId: string;
  title: string;
  no: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  stem: string;
  shared: string | null;
  options: string;
  answer: string | null;
  analysis: string | null;
  images: string;
  original: string | null;
  draft: string | null;
  tags: string;
  issues: string;
};

function list(value: unknown): unknown[] {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
const literal = (v: unknown) => (typeof v === "string" ? v : "");
function asEntry(row: RecordRow, origin: Origin) {
  const formal = origin === "bank";
  const raw = row.original ? (JSON.parse(row.original) ?? {}) : {};
  const edits = row.draft ? JSON.parse(row.draft) : null;
  const stem = literal(formal ? row.stem : edits ? edits.stem : raw.stem);
  const no = literal(formal ? row.no : raw.q_num) || String(raw.q_seq ?? 1);
  const options = list(formal ? row.options : edits ? edits.options : raw.options_json).flatMap((o) => {
    if (typeof o === "string") return [o];
    if (o && typeof o === "object" && "text" in o && typeof o.text === "string")
      return [("key" in o ? literal(o.key) + ". " : "") + o.text];
    return [];
  });
  const answer = literal(formal ? row.answer : (edits ?? raw).answer) || null;
  const analysis = literal(formal ? row.analysis : (edits ?? raw).analysis) || null;
  if (
    !stem.trim() ||
    no.length > 200 ||
    ![row.title, no, stem, row.shared, ...options, answer, analysis].every((t) => !t || permittedIntakeText(t)) ||
    unsafeStudentText([row.shared, stem, ...options].join("\n"))
  )
    return;
  const first = Number(row.pageStart ?? 1);
  const q: Question = {
    qSeq: 1,
    questionNo: no,
    rawLabel: no,
    sectionIdx: 0,
    sectionTitle: null,
    sharedStemText: row.shared,
    stemText: stem,
    options,
    answerText: answer,
    analysisText: analysis,
    analysisStatus: answer && analysis ? "complete" : "pending_supplement",
    pageStart: first,
    pageEnd: Number(row.pageEnd ?? first),
    hasCrossPage: !!row.pageEnd && row.pageEnd !== first,
    hasSharedStem: !!row.shared,
    regions: [],
    diagramRefs: [],
    visualCount: list(row.images).length,
    hasLeakMarkers: false,
  };
  const clean = (t: unknown): t is string =>
    typeof t === "string" && !!t.trim() && t.length <= 120 && permittedIntakeText(t);
  const terms = [...new Set([...list(row.tags), ...list(raw.knowledge_tags)].filter(clean))];
  const unreliable = list(row.issues).some((i) => typeof i === "string" && /FORMULA|SPLIT|IMAGE/.test(i));
  const contentIssue = intakeContentIssue(q) || (unreliable ? "旧收件箱的公式、图或拆题仍待复核" : undefined);
  const revision = createHash("sha256")
    .update(JSON.stringify([origin, row.id, row.versionId, row.materialId, row.title, q, terms, contentIssue]))
    .digest("hex");
  return {
    origin,
    id: row.id,
    materialId: row.materialId,
    title: row.title,
    revision,
    q,
    questionVersionId: row.versionId ?? undefined,
    context: { labels: [], title: row.title, catalogTerms: terms, hasImages: likelyFigure(q), contentIssue },
    saved: !!edits,
    contentIssue,
    teacherPath: formal
      ? "/questions/library?" +
        new URLSearchParams({ filters: JSON.stringify({ searchText: row.id, subject: row.subject }) })
      : "/questions/library?" + new URLSearchParams({ view: "maintenance", materialSearch: row.id }),
  };
}

// Project the current version once even when a question appears in several
// papers. Old imports leave this queue as soon as a formal question exists.
// Neither query reads student answers, notes, raw OCR, or an entire page.
export async function* bankEntries(material?: string, target?: SharedTaskTarget, db: Prisma.TransactionClient = prisma) {
  if (!canReadBank()) return;
  const source = material ?? null;
  const id = target?.recordId ?? null;
  for (const origin of ["bank", "inbox"] as const) {
    if (target && target.origin !== origin) continue;
    let after = "";
    for (;;) {
      const rows: RecordRow[] =
        origin === "bank"
          ? await db.$queryRaw<RecordRow[]>`
        SELECT q.id,q.subject,v.id AS versionId,coalesce(a.materialId,q.id) AS materialId,
          coalesce(m.title,'独立收录') AS title,a.questionNo AS no,a.pageStart,a.pageEnd,
          v.stemText AS stem,v.sharedStemText AS shared,v.optionsJson AS options,
          v.answerText AS answer,v.analysisText AS analysis,v.diagramAssetIdsJson AS images,
          b.originalJson AS original,NULL AS draft,'[]' AS issues,
          (SELECT json_group_array(tag) FROM QuestionAnnotation t WHERE t.questionId=q.id
           AND (t.questionVersionId IS NULL OR t.questionVersionId=v.id) AND t.isActive=1
           AND t.dimension IN (SELECT value FROM json_each(${JSON.stringify(Object.keys(dimensions))}))) AS tags
        FROM Question q JOIN QuestionVersion v ON v.id=q.currentVersionId AND v.questionId=q.id
        LEFT JOIN BankIntake b ON b.questionId=q.id
        LEFT JOIN QuestionSourceAppearance a ON a.id=(SELECT sa.id FROM QuestionSourceAppearance sa WHERE sa.questionId=q.id
          AND (${source} IS NULL OR sa.materialId=${source}) ORDER BY sa.id LIMIT 1)
        LEFT JOIN SourceMaterial m ON m.id=a.materialId
        WHERE q.id>${after} AND (${id} IS NULL OR q.id=${id}) AND
          (${source} IS NULL OR a.materialId=${source} OR (q.id=${source} AND NOT EXISTS (SELECT 1 FROM QuestionSourceAppearance WHERE questionId=q.id)))
        ORDER BY q.id LIMIT 100`
          : await db.$queryRaw<RecordRow[]>`
        SELECT b.id,NULL AS versionId,b.materialId,m.title,NULL AS no,NULL AS pageStart,NULL AS pageEnd,
          NULL AS shared,b.originalJson AS original,b.draft,b.issues,b.imagesJson AS images,'[]' AS tags
        FROM BankIntake b JOIN SourceMaterial m ON b.materialId=m.id
        WHERE b.id>${after} AND b.questionId IS NULL AND (${id} IS NULL OR b.id=${id})
          AND (${source} IS NULL OR b.materialId=${source})
          AND m.usageScope='private_teaching' AND m.sourceKind IN ('chem_qb_import','webarchive','pdf','docx','image')
          AND json_valid(b.originalJson) AND (b.draft IS NULL OR json_valid(b.draft))
          AND NOT EXISTS (SELECT 1 FROM PaperIntakeBatch p WHERE p.sourceMaterialId=m.id)
          AND CASE WHEN json_valid(m.pagesJson) THEN coalesce(json_extract(m.pagesJson,'$.review.excludeAgentSearch'),0)=0
            AND json_type(m.pagesJson,'$.review.sequence') IS NULL ELSE 0 END
        ORDER BY b.id LIMIT 100`;
      for (const row of rows) {
        const entry = asEntry(row, origin);
        if (entry) yield entry;
      }
      if (rows.length < 100) break;
      after = rows.at(-1)!.id;
    }
  }
}
