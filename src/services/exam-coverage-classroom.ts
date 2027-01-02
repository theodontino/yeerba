import type { ExamRow } from "@/lib/contracts/exam-research";
import type { ExamCoverage, ExamCoverageEvidence } from "@/lib/contracts/exam-coverage";
import { modeLabel } from "@/lib/contracts/grading";
import { prisma } from "@/lib/prisma";
import { searchText } from "@/lib/question-bank/task-search";
import { ServiceError } from "./service-error";
import { localDate } from "./semester-service";

const counts = [
  "assigned",
  "submitted",
  "graded",
  "correct",
  "independent",
  "independentCorrect",
  "guided",
  "missing",
  "unknown",
  "taught",
  "practiced",
] as const;
const evidenceKey = (questionId: string, versionId: string) => JSON.stringify([questionId, versionId]);
const sessionLink = (semesterId: string, classId: string, sessionId: string | null) =>
  `/semesters/${encodeURIComponent(semesterId)}?` +
  new URLSearchParams({ classId, ...(sessionId ? { sessionId } : {}) });
const recapLink = (jobId: string) => "/tasks?" + new URLSearchParams({ jobId });
const blankCoverage = (): ExamCoverage => ({
  scope: "question",
  assigned: 0,
  submitted: 0,
  graded: 0,
  correct: 0,
  independent: 0,
  independentCorrect: 0,
  guided: 0,
  missing: 0,
  unknown: 0,
  taught: 0,
  practiced: 0,
  evidence: [],
});

export function mergeExamCoverage(input: (ExamCoverage | undefined)[]): ExamCoverage | undefined {
  // Multiple exam sections or appearances can point at the same exact question.
  const records = [...new Set(input.filter((record): record is ExamCoverage => record !== undefined))];
  if (!records.length) return;
  const total = blankCoverage();
  for (const record of records) {
    for (const count of counts) total[count] += record[count];
    total.evidence.push(...record.evidence);
  }
  return total;
}

type Scope = { classId: string; semesterId: string; today: string; agent: boolean };
type RowLocation = { questionId: string; versionId: string; sessionId: string | null; date: string };
type AttemptRollup = RowLocation & {
  batchId: string | null;
  batchCode: string | null;
  sessionCode: string | null;
  batchRevision: number | null;
  no: number | null;
  assigned: number;
  submitted: number;
  graded: number;
  correct: number;
  independent: number;
  independentCorrect: number;
  guided: number;
  missing: number;
  unknown: number;
};

async function actualAttempts(scope: Scope, questionIds: string[]) {
  const { classId, semesterId, today, agent } = scope;
  // Keep identification inside SQL. Only current scoped aggregates and source locators leave this query.
  return prisma.$queryRaw<AttemptRollup[]>`
    WITH requested AS (SELECT value AS questionId FROM json_each(${JSON.stringify(questionIds)})),
    batches AS (
      SELECT b.id, b.classId, b.sessionId, b.paperId, b.code AS batchCode, b.revision AS batchRevision,
             b.layoutJson, b.rosterJson, s.code AS sessionCode, s.date AS sessionDate
      FROM SheetBatch b LEFT JOIN ClassSession s ON s.id = b.sessionId
      WHERE b.classId = ${classId} AND (${!agent} OR b.shared = 1)
        AND (b.sessionId IS NULL OR (s.classId = ${classId} AND s.semesterId = ${semesterId} AND s.date <= ${today}))
    ),
    responses AS (
      SELECT r.id, r.questionId, r.questionVersionId AS versionId, r.studentId, r.sessionId,
             coalesce(s.date, substr(r.occurredAt, 1, 10)) AS date, r.occurredAt, r.createdAt,
             r.submissionStatus AS submission, r.assistLevel AS assistance, r.outcome,
             b.id AS batchId, b.batchCode, b.sessionCode, b.batchRevision,
             CASE WHEN b.id IS NOT NULL THEN CAST(substr(r.idempotencyKey, length(receipt.id) + 8) AS integer) END AS no,
             2 AS priority
      FROM requested
      JOIN StudentQuestionResponse r USING (questionId)
      JOIN Question q ON q.id = r.questionId AND q.currentVersionId = r.questionVersionId AND q.reviewState <> 'withdrawn'
      LEFT JOIN ClassSession s ON s.id = r.sessionId
      LEFT JOIN SheetResult receipt ON substr(r.idempotencyKey, 1, 6) = 'sheet:'
        AND receipt.id = substr(r.idempotencyKey, 7, instr(substr(r.idempotencyKey, 7), ':') - 1)
        AND receipt.studentId = r.studentId
      LEFT JOIN batches b ON b.id = receipt.batchId AND b.sessionId IS r.sessionId
      WHERE r.classId = ${classId} AND substr(r.occurredAt, 1, 10) <= ${today}
        AND (r.sessionId IS NULL OR (s.classId = ${classId} AND s.semesterId = ${semesterId} AND s.date <= ${today}))
        AND (substr(r.idempotencyKey, 1, 6) <> 'sheet:' OR b.id IS NOT NULL)
    ),
    actual_batches AS (
      SELECT b.*, min(substr(datetime(CASE WHEN typeof(r.confirmedAt) = 'integer'
                 THEN r.confirmedAt / 1000.0 ELSE NULL END, 'unixepoch'), 1, 10)) AS epochDate,
             min(CASE WHEN typeof(r.confirmedAt) = 'text' THEN substr(r.confirmedAt, 1, 10) END) AS textDate
      FROM batches b JOIN SheetResult r ON r.batchId = b.id
      GROUP BY b.id
    ),
    sheet_questions AS (
      SELECT b.*, q.id AS questionId, q.currentVersionId AS versionId, item.key + 1 AS no,
             coalesce(b.sessionDate, b.textDate, b.epochDate, '') AS date
      FROM actual_batches b
      JOIN PaperSetRevision p ON p.id = b.paperId AND p.ownerKey = 'local_teacher:editable'
      JOIN QuestionBasketRevision d ON d.id = p.basketRevisionId AND d.contentHash = p.basketContentHash
        AND p.paperKey = CASE WHEN p.approvedBy = 'agent:classroom' THEN 'classroom:' || d.id ELSE d.basketKey END
      JOIN json_each(CASE WHEN json_valid(d.selectionJson) THEN d.selectionJson END, '$.body.items') item
      JOIN Question q ON q.id = json_extract(item.value, '$.sources[0].questionId')
        AND q.currentVersionId = json_extract(item.value, '$.sources[0].versionId') AND q.reviewState <> 'withdrawn'
      JOIN requested ON requested.questionId = q.id
      WHERE json_extract(item.value, '$.kind') IN ('bank', 'candidate')
        AND coalesce(json_extract(item.value, '$.sources[0].part'), '') = ''
        AND coalesce(json_extract(item.value, '$.candidatePart'), '') = ''
        AND EXISTS (SELECT 1 FROM json_each(b.layoutJson) pg JOIN json_each(pg.value) box
          WHERE json_extract(box.value, '$.no') = item.key + 1)
        AND NOT EXISTS (SELECT 1 FROM json_each(b.layoutJson, '$[0][0].teaching.skip') skip WHERE skip.value = item.key + 1)
        AND NOT EXISTS (SELECT 1 FROM json_each(b.layoutJson, '$[0][0].teaching.replace') rep
          WHERE json_extract(rep.value, '$.no') = item.key + 1)
    ),
    relevant_batches AS (
      SELECT DISTINCT id, rosterJson FROM sheet_questions
    ),
    roster AS (
      SELECT DISTINCT b.id AS batchId,
             json_extract(card.value, '$.studentId') AS studentId, json_extract(card.value, '$.token') AS token
      FROM relevant_batches b JOIN json_each(b.rosterJson) card
      WHERE json_extract(card.value, '$.studentId') IS NOT NULL
    ),
    scanned AS (
      SELECT DISTINCT p.batchId,
        coalesce(json_extract(p.editJson, '$.token'), json_extract(p.readingJson, '$.token')) AS token
      FROM SheetPage p JOIN relevant_batches b ON b.id = p.batchId
      WHERE p.ignored = 0
    ),
    card_states AS (
      SELECT roster.batchId, roster.studentId,
        max(CASE WHEN scanned.token IS NOT NULL THEN 1 ELSE 0 END) AS hasScan
      FROM roster LEFT JOIN scanned ON scanned.batchId = roster.batchId AND scanned.token = roster.token
      GROUP BY roster.batchId, roster.studentId
    ),
    unresolved AS (
      SELECT DISTINCT scanned.batchId FROM scanned
      WHERE NOT EXISTS (SELECT 1 FROM roster WHERE roster.batchId = scanned.batchId AND roster.token = scanned.token)
    ),
    opportunities AS (
      SELECT b.id AS id, b.questionId, b.versionId, c.studentId, b.sessionId, b.date,
             b.date AS occurredAt, b.date AS createdAt,
             CASE WHEN r.id IS NOT NULL AND mark.value IS NOT NULL
                    AND json_extract(mark.value, '$.unscored') IS NULL THEN 'submitted'
                  WHEN r.id IS NULL AND a.present = 1 AND c.hasScan = 0 AND u.batchId IS NULL THEN 'missing'
                  ELSE 'unknown' END AS submission,
             'unknown' AS assistance, 'ungraded' AS outcome,
             b.id AS batchId, b.batchCode, b.sessionCode, b.batchRevision, b.no, 1 AS priority
      FROM sheet_questions b JOIN card_states c ON c.batchId = b.id
      LEFT JOIN SheetResult r ON r.batchId = b.id AND r.studentId = c.studentId
      LEFT JOIN json_each(r.marksJson) mark ON json_extract(mark.value, '$.no') = b.no
      LEFT JOIN Attendance a ON a.sessionId = b.sessionId AND a.studentId = c.studentId
      LEFT JOIN unresolved u ON u.batchId = b.id
      WHERE a.present IS NOT 0 OR r.id IS NOT NULL
    ),
    observed AS (
      SELECT * FROM responses
      UNION ALL SELECT * FROM opportunities
    ),
    ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY studentId, questionId, coalesce(sessionId, 'batch:' || batchId, '')
        ORDER BY priority DESC, occurredAt DESC, createdAt DESC, id DESC
      ) AS latest
      FROM observed
    )
    SELECT questionId, versionId, sessionId, max(date) AS date, batchId, batchCode, sessionCode, batchRevision, no,
      CAST(count(*) AS int) AS assigned,
      CAST(sum(submission = 'submitted') AS int) AS submitted,
      CAST(sum(submission = 'submitted' AND outcome IN ('correct','wrong','partial')) AS int) AS graded,
      CAST(sum(submission = 'submitted' AND outcome = 'correct') AS int) AS correct,
      CAST(sum(submission = 'submitted' AND assistance = 'independent') AS int) AS independent,
      CAST(sum(submission = 'submitted' AND assistance = 'independent' AND outcome = 'correct') AS int) AS independentCorrect,
      CAST(sum(submission = 'submitted' AND assistance = 'prompted') AS int) AS guided,
      CAST(sum(submission = 'missing') AS int) AS missing,
      CAST(sum(submission = 'unknown' OR (submission = 'submitted' AND assistance NOT IN ('independent','prompted'))) AS int) AS unknown
    FROM ranked WHERE latest = 1 AND submission IN ('submitted','missing','unknown')
    GROUP BY questionId, versionId, sessionId, batchId, batchCode, sessionCode, batchRevision, no`;
}

async function actualUsage(scope: Scope, questionIds: string[], topics: string[]) {
  const { classId, semesterId, today } = scope;
  return prisma.$queryRaw<Array<RowLocation & { usageKind: string; tag: string | null }>>`
    WITH requested AS (SELECT value AS questionId FROM json_each(${JSON.stringify(questionIds)})),
    terms AS (SELECT value AS tag FROM json_each(${JSON.stringify(topics)}))
    SELECT q.id AS questionId, q.currentVersionId AS versionId, s.id AS sessionId,
           s.date, u.usageKind, a.tag
    FROM ClassSession s JOIN QuestionUsageRecord u ON u.sessionId = s.id
    JOIN Question q ON q.id = u.questionId AND u.questionVersionId = q.currentVersionId AND q.reviewState <> 'withdrawn'
    LEFT JOIN QuestionAnnotation a ON a.questionId = q.id AND a.isActive = 1 AND a.dimension = 'knowledge_point'
      AND (a.questionVersionId IS NULL OR a.questionVersionId = q.currentVersionId)
      AND a.tag IN (SELECT tag FROM terms)
    WHERE s.classId = ${classId} AND s.semesterId = ${semesterId} AND s.date <= ${today}
      AND substr(u.occurredAt, 1, 10) <= ${today} AND u.usageKind IN ('taught','assigned','retested')
      AND (a.tag IS NOT NULL OR q.id IN (SELECT questionId FROM requested))`;
}

async function classroomReferences(scope: Scope) {
  const { classId, semesterId, today, agent } = scope;
  return prisma.$queryRaw<
    Array<{
      sessionId: string;
      date: string;
      text: string;
      jobId: string | null;
      mode: string | null;
      source: "content" | "review" | "next";
    }>
  >`
    WITH reviews AS (
      SELECT s.id AS sessionId, s.date, c.jobId, json_extract(c.snapshot, '$.sheetReview') AS review
      FROM SheetBatch b JOIN ClassSession s ON s.id = b.sessionId
      JOIN AgentCheckpoint c ON c.jobId = 'grading-' || s.code || '-' || b.code
        AND c.revision = (SELECT max(last.revision) FROM AgentCheckpoint last WHERE last.jobId = c.jobId)
      WHERE b.classId = ${classId} AND (${!agent} OR b.shared = 1)
        AND s.classId = ${classId} AND s.semesterId = ${semesterId} AND s.date <= ${today}
        AND json_valid(c.snapshot) AND json_extract(c.snapshot, '$.sheetReview.batchId') = b.id
        AND json_extract(c.snapshot, '$.sheetReview.batchRevision') = b.revision
        AND EXISTS (SELECT 1 FROM SheetResult r WHERE r.batchId = b.id)
    )
    SELECT s.id AS sessionId, s.date, json_extract(fact.value, '$.text') AS text,
           NULL AS jobId, NULL AS mode, 'content' AS source
    FROM ClassSession s
    JOIN json_each(CASE WHEN json_valid(s.transcriptFactsSnapshot) THEN s.transcriptFactsSnapshot END, '$.lessonFacts') fact
    WHERE s.classId = ${classId} AND s.semesterId = ${semesterId} AND s.date <= ${today}
      AND json_extract(s.transcriptFactsSnapshot, '$.version') = 1
      AND typeof(json_extract(s.transcriptFactsSnapshot, '$.confirmedAt')) = 'text'
      AND json_extract(fact.value, '$.selected') = 1 AND json_extract(fact.value, '$.kind') = 'content'
      AND typeof(json_extract(fact.value, '$.text')) = 'text'
    UNION ALL
    SELECT sessionId, date, json_extract(review, '$.summary'), jobId, NULL, 'review'
    FROM reviews WHERE typeof(json_extract(review, '$.summary')) = 'text'
    UNION ALL
    SELECT sessionId, date, json_extract(hint.value, '$.evidence'), jobId, json_extract(hint.value, '$.mode'), 'review'
    FROM reviews JOIN json_each(review, '$.guidance') hint
    WHERE typeof(json_extract(hint.value, '$.evidence')) = 'text'
    UNION ALL
    SELECT sessionId, date, suggestion.value, jobId, NULL, 'next'
    FROM reviews JOIN json_each(review, '$.next') suggestion
    WHERE suggestion.type = 'text'`;
}

function jobId(row: AttemptRollup) {
  return `grading-${row.sessionCode ?? row.batchId}-${row.batchCode}`;
}

type Mode = ExamCoverageEvidence["modes"][number];
type BatchGuide = { batchId: string; batchRevision: number; modes: Map<number, Set<Mode>> };

async function latestGuidance(rows: AttemptRollup[]): Promise<Map<string, BatchGuide>> {
  const jobs = [...new Set(rows.filter((r) => r.batchId).map(jobId))];
  if (!jobs.length) return new Map();
  const records = await prisma.$queryRaw<
    Array<{ jobId: string; batchId: string; batchRevision: number; guidance: string }>
  >`
    SELECT c.jobId, json_extract(c.snapshot,'$.sheetReview.batchId') AS batchId,
           json_extract(c.snapshot,'$.sheetReview.batchRevision') AS batchRevision,
           json_extract(c.snapshot,'$.sheetReview.guidance') AS guidance
    FROM AgentCheckpoint c JOIN json_each(${JSON.stringify(jobs)}) j ON j.value = c.jobId
    WHERE c.revision = (SELECT max(last.revision) FROM AgentCheckpoint last WHERE last.jobId = c.jobId)
      AND json_valid(c.snapshot) AND json_type(c.snapshot,'$.sheetReview.guidance') = 'array'`;
  return new Map(
    records.map((record) => {
      const modes = new Map<number, Set<Mode>>();
      for (const mark of JSON.parse(record.guidance) as unknown[]) {
        if (
          !mark ||
          typeof mark !== "object" ||
          !("no" in mark) ||
          !("mode" in mark) ||
          typeof mark.no !== "number" ||
          typeof mark.mode !== "string" ||
          !Object.hasOwn(modeLabel, mark.mode)
        )
          continue;
        const group = modes.get(mark.no) ?? new Set<Mode>();
        group.add(mark.mode as Mode);
        modes.set(mark.no, group);
      }
      return [record.jobId, { batchId: record.batchId, batchRevision: record.batchRevision, modes }];
    })
  );
}

export async function examClassEvidence(
  classId: string,
  agent: boolean,
  rows: ExamRow[],
  topics: Map<string, string[]>,
  classroomTerms: Map<string, string[]>
) {
  const cls = await prisma.class.findFirst({
    where: { id: classId, deletedAt: null, semester: { deletedAt: null } },
    select: { semesterId: true },
  });
  if (!cls) throw new ServiceError("未找到所选班级", 404);
  const scope = { classId, semesterId: cls.semesterId, today: localDate(new Date()), agent };
  const versionKeys = new Set(rows.map((r) => evidenceKey(r.questionId, r.versionId)));
  const questionIds = [...new Set(rows.map((r) => r.questionId))];
  const names = [...new Set([...topics.values()].flat())];
  const keywords = new Map([...topics, ...classroomTerms]);
  const coverage = new Map<string, ExamCoverage>();
  const related = new Map<string, ExamCoverageEvidence[]>();
  if (!questionIds.length) return { coverage, related };
  const [attempts, usages, facts] = await Promise.all([
    actualAttempts(scope, questionIds),
    actualUsage(scope, questionIds, names),
    [...keywords.values()].some((x) => x.length) ? classroomReferences(scope) : [],
  ]);
  const guidance = await latestGuidance(attempts);
  const taught = new Map<string, Set<string>>();
  const practiced = new Map<string, Set<string>>();
  function occurrences(map: Map<string, Set<string>>, key: string, occurrence: string) {
    const group = map.get(key) ?? new Set();
    group.add(occurrence);
    map.set(key, group);
    return group.size;
  }
  function record(key: string) {
    const entry = coverage.get(key) ?? blankCoverage();
    coverage.set(key, entry);
    return entry;
  }
  function addRelated(topic: string, evidence: ExamCoverageEvidence) {
    const group = related.get(topic) ?? [];
    group.push(evidence);
    related.set(topic, group);
  }
  for (const row of attempts) {
    const key = evidenceKey(row.questionId, row.versionId);
    if (!versionKeys.has(key)) continue;
    const entry = record(key);
    for (const count of counts) {
      if (count !== "taught" && count !== "practiced") entry[count] += Number(row[count]);
    }
    const occurrence = row.sessionId ?? row.batchId ?? row.date;
    if (Number(row.submitted) > 0) entry.practiced = occurrences(practiced, key, occurrence);
    const job = jobId(row);
    const review = row.batchId ? guidance.get(job) : undefined;
    const valid =
      review && review.batchId === row.batchId && Number(review.batchRevision) === Number(row.batchRevision);
    const modes: ExamCoverageEvidence["modes"] =
      valid && row.no !== null ? [...(review.modes.get(Number(row.no)) ?? [])] : [];
    entry.evidence.push({
      kind: row.batchId ? "grading" : "responses",
      date: row.date,
      scope: "question",
      modes,
      label: row.batchId
        ? `答题卡 ${row.batchCode} · 第 ${row.no} 题${modes.length ? " · 待核课后复盘" : ""}`
        : "本班逐题作答记录",
      link: valid ? recapLink(job) : sessionLink(scope.semesterId, classId, row.sessionId),
    });
  }
  const labels = { taught: "讲过此题", assigned: "布置此题", retested: "用此题复测" } as const;
  for (const use of usages) {
    const key = evidenceKey(use.questionId, use.versionId);
    if (!use.sessionId || !Object.hasOwn(labels, use.usageKind)) continue;
    const label = labels[use.usageKind as keyof typeof labels];
    const link = sessionLink(scope.semesterId, classId, use.sessionId);
    if (versionKeys.has(key)) {
      const entry = record(key);
      if (use.usageKind === "taught") entry.taught = occurrences(taught, key, use.sessionId);
      if (use.usageKind === "retested") entry.practiced = occurrences(practiced, key, use.sessionId);
      entry.evidence.push({ kind: "usage", label, link, date: use.date, modes: [], scope: "question" });
    } else if (use.tag) {
      for (const [topic, aliases] of topics) {
        if (aliases.includes(use.tag))
          addRelated(topic, {
            kind: "usage",
            label: `相关课堂 · ${label.replace("此题", "同主题题")}`,
            link,
            date: use.date,
            modes: [],
          });
      }
    }
  }
  for (const fact of facts) {
    const text = searchText(fact.text);
    for (const [topic, aliases] of keywords) {
      const matched = aliases.some(
        (alias) => (alias.length >= 2 || /^\p{Script=Han}$/u.test(alias)) && text.includes(searchText(alias))
      );
      if (matched)
        addRelated(topic, {
          kind: "classroom",
          label:
            fact.source === "next"
              ? "相关课堂 · 复盘建议（未计授课）"
              : `相关课堂 · ${fact.source === "review" ? "待核课后复盘" : "教师确认课堂内容"}的关键词线索`,
          link: fact.jobId ? recapLink(fact.jobId) : sessionLink(scope.semesterId, classId, fact.sessionId),
          date: fact.date,
          modes: fact.mode && Object.hasOwn(modeLabel, fact.mode) ? [fact.mode as Mode] : [],
        });
    }
  }
  for (const entry of coverage.values()) {
    const evidence = new Map(entry.evidence.map((item) => [JSON.stringify([item.link, item.label]), item]));
    entry.evidence = [...evidence.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
  }
  return { coverage, related };
}
