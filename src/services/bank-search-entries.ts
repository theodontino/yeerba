import {readOutline} from "@/lib/question-bank/prompt-outline";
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
export type RecordRow = {
  id: string;
  importId: string|null;
  origin:string;
  state:string;
  subject: string;
  versionId: string | null;
  materialId: string;
  title: string;
  no: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  outline?:string|null;
  stem: string;
  shared: string | null;
  options: string;
  answer: string | null;
  analysis: string | null;
  images: string;
  original: string | null;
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
  const stem = literal(row.stem);
  const no = literal(formal ? row.no : raw.q_num) || String(raw.q_seq ?? 1);
  const options = list(row.options).flatMap((o) => {
    if (typeof o === "string") return [o];
    if (o && typeof o === "object" && "text" in o && typeof o.text === "string")
      return [("key" in o ? literal(o.key) + ". " : "") + o.text];
    return [];
  });
  const answer = literal(row.answer) || null;
  const analysis = literal(row.analysis) || null;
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
    ...(row.outline&&permittedIntakeText(row.outline)?{outline:readOutline(row.outline)}:{}),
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
    .update(JSON.stringify([origin, formal ? row.id : row.importId, formal ? row.versionId : null, row.materialId, row.title, q, terms, contentIssue]))
    .digest("hex");
  return {
    origin,
    id: formal ? row.id : row.importId!,
    questionId:row.id,
    materialId: row.materialId,
    title: row.title,
    revision,
    q,
    questionVersionId: row.versionId ?? undefined,
    context: { labels: [], title: row.title, catalogTerms: terms, hasImages: likelyFigure(q), contentIssue },
    saved: false,
    contentIssue,
    teacherPath: formal
      ? "/questions/library?" +
        new URLSearchParams({ filters: JSON.stringify({ searchText: row.id, subject: row.subject }) })
      : "/questions/library?" + new URLSearchParams({ view: "maintenance", materialSearch: row.importId! }),
  };
}

// A single version scan. Original files and receipt JSON never supply the
// editable text. Source sharing is evaluated again when following a link.
export async function* bankEntries(material?: string, target?: SharedTaskTarget, db: Prisma.TransactionClient = prisma, localTeacher=false) {
  const library=localTeacher||canReadBank();
  const source=material??null;
  const id=target?.recordId??null;
  let after="";
  for(;;){
    const rows=await db.$queryRaw<RecordRow[]>`
      SELECT q.id,q.subject,q.reviewState AS state,v.id AS versionId,coalesce(a.materialId,q.id) AS materialId,
        coalesce(m.title,'独立收录') AS title,a.questionNo AS no,a.pageStart,a.pageEnd,a.origin,a.importId,
        v.stemText AS stem,v.outlineJson AS outline,v.sharedStemText AS shared,v.optionsJson AS options,
        v.answerText AS answer,v.analysisText AS analysis,v.diagramAssetIdsJson AS images,
        a.originalJson AS original,a.issues,
        (SELECT json_group_array(tag) FROM QuestionAnnotation t WHERE t.questionId=q.id
          AND (t.questionVersionId IS NULL OR t.questionVersionId=v.id) AND t.isActive=1
          AND t.dimension IN (SELECT value FROM json_each(${JSON.stringify(Object.keys(dimensions))}))) AS tags
      FROM Question q JOIN QuestionVersion v ON v.id=q.currentVersionId AND v.questionId=q.id
      LEFT JOIN QuestionSourceAppearance a ON a.id=(SELECT sa.id FROM QuestionSourceAppearance sa WHERE sa.questionId=q.id
        AND (${source} IS NULL OR sa.materialId=${source}) ORDER BY sa.id LIMIT 1)
      LEFT JOIN SourceMaterial m ON m.id=a.materialId
      WHERE q.id>${after} AND q.reviewState!='withdrawn'
        AND (${id} IS NULL OR q.id=${id} OR a.importId=${id})
        AND (${source} IS NULL OR a.materialId=${source} OR (q.id=${source} AND NOT EXISTS (SELECT 1 FROM QuestionSourceAppearance WHERE questionId=q.id)))
        AND ((q.reviewState='recorded' AND ${library?1:0}=1)
          OR (q.reviewState='unreviewed' AND m.usageScope='private_teaching'
            AND m.sourceKind IN ('chem_qb_import','webarchive','image','pdf','docx')
            AND NOT EXISTS(SELECT 1 FROM PaperIntakeBatch p WHERE p.sourceMaterialId=m.id)
            AND (a.origin='sheet' OR (a.origin='import' AND json_valid(m.pagesJson)
              AND coalesce(json_extract(m.pagesJson,'$.review.excludeAgentSearch'),0)=0
              AND json_type(m.pagesJson,'$.review.sequence') IS NULL))))
      ORDER BY q.id LIMIT 300`;
    for(const r of rows){
      if(r.state==="unreviewed"&&r.origin==="sheet"){
        if(!target)yield {origin:"candidate" as const,row:r};
        continue;
      }
      const origin=r.state==="recorded"?"bank":"inbox";
      if(!library || (target && target.origin!==origin))continue;
      const item=asEntry(r,origin);
      if(item)yield item;
    }
    if(rows.length<300)break;
    after=rows[rows.length-1].id;
  }
}
