import type { ClassSession, Prisma } from "@/generated/prisma/client";
import { archiveMetricBeforeUpdate } from "@/lib/archive";
import { ASSISTANT_ROSTER_RAW_TEXT_PREFIX } from "@/lib/classroom-import-source";
import { recalculateScoreDForStudents } from "@/lib/scoreD";
import { metricEnabled, usesAttendance } from "@/lib/session-semantics";
import type { DraftReviewResult, DraftStudent, DraftStructuredResult } from "@/lib/types";
import { invalidateFeedbackPlans } from "@/services/feedback-plan-invalidation-service";
import { ServiceError } from "@/services/service-error";
import type { StepClassroomPayload } from "@/services/step-classroom-import-service";

type Tx = Prisma.TransactionClient;
type Session = Pick<ClassSession, "id" | "code" | "semesterId" | "classId" | "date" | "type" | "disabledMetrics">;
const dimensions = ["A", "B", "C"] as const;
export const STEP_CONFLICTS = "step_fact_conflicts";

async function currentFacts(tx: Tx, sessionId: string, studentId: string) {
  const attendance = await tx.attendance.findUnique({
    where: { sessionId_studentId: { sessionId, studentId } }, select: { present: true },
  });
  const metric = await tx.sessionMetric.findUnique({ where: { studentId_sessionId: { studentId, sessionId } } });
  return { present: attendance?.present, metric };
}

type ConflictReview = DraftReviewResult & Required<Pick<DraftReviewResult, "stepConflicts">>;

// This is the authenticated device path only. No model output, transcript,
// attention labels or teacher approval operations enter this transaction.
export async function archiveStepFacts(
  tx: Tx, session: Session, payload: StepClassroomPayload, revision: number,
  roster: Map<string, { id: string }>, facts: DraftStructuredResult,
) {
  const assistant = await tx.draftRecord.findFirst({
    where: { sessionCode: session.code, status: { in: ["pending", "confirmed"] },
      rawText: { startsWith: ASSISTANT_ROSTER_RAW_TEXT_PREFIX } },
    select: { status: true },
  });
  const pending: DraftStudent[] = [];
  const review: ConflictReview = { is_valid: false, issues: [], suggestions: [], revised_scores: {}, revised_events: {}, stepConflicts: [] };
  const changed = new Set<string>();
  const sessionId = session.id;
  const stepBridgeSessionId = payload.stepSessionId;
  const existingEvents = await tx.event.findMany({
    where: { sessionId, stepBridgeSessionId },
    select: { id: true, studentId: true, description: true, rawText: true, _count: { select: { assessments: true } } },
  });
  const incomingEvents = facts.students.flatMap((student) => student.events.map((description) => ({
    studentId: roster.get(student.studentId!)!.id, description,
  })));
  // Keep unchanged event IDs and their original evidence. A revision may
  // replace only untouched STEP contributions, never edited or evaluated ones.
  const submitted = new Set(facts.students.map((row) => roster.get(row.studentId!)!.id));
  const removed = existingEvents.filter((old) => submitted.has(old.studentId) && !incomingEvents.some((e) =>
    e.studentId === old.studentId && e.description === old.description));
  if (removed.some((e) => e._count.assessments || e.rawText !== e.description)) {
    return null;
  }
  if (removed.length) {
    await tx.event.deleteMany({ where: { id: { in: removed.map((e) => e.id) } } });
    removed.forEach((e) => changed.add(e.studentId));
  }
  for (const { studentId, description } of incomingEvents) {
    if (existingEvents.some((e) => e.studentId === studentId && e.description === description)) continue;
    await tx.event.upsert({
      where: { studentId_sessionId_description: { studentId, sessionId, description } },
      create: { studentId, sessionId, type: "课堂表现", description, rawText: description, stepBridgeSessionId, stepBridgeRevision: revision },
      update: {},
    });
    changed.add(studentId);
  }

  for (const student of facts.students) {
    const studentId = roster.get(student.studentId!)!.id;
    const { present, metric } = await currentFacts(tx, sessionId, studentId);
    const row: DraftStudent = { name: student.name, studentId: student.studentId,
      scores: { A: null, B: null, C: null }, events: [], communication: null };
    const differences: string[] = [];
    if (usesAttendance(session) && student.present !== undefined && student.present !== present) {
      if (present !== undefined || assistant) {
        row.present = student.present;
        differences.push(`考勤 ${present === undefined ? "助教表待核" : present ? "到课" : "缺勤"} → ${student.present ? "到课" : "缺勤"}`);
      } else {
        await tx.attendance.create({ data: { sessionId, studentId, present: student.present } });
        changed.add(studentId);
      }
    }
    const changes: { scoreA?: number; scoreB?: number; scoreC?: number } = {};
    for (const dimension of dimensions) {
      const incoming = student.scores[dimension];
      const key = `score${dimension}` as const;
      const previous = metric?.[key];
      if (incoming === null || !metricEnabled(session, dimension) || previous === incoming) continue;
      if (previous != null || assistant || (dimension === "A" && metric?.assessmentStatus)) {
        row.scores[dimension] = incoming;
        differences.push(`${dimension} ${previous ?? (assistant ? "助教表待核" : "原始成绩")} → ${incoming}`);
      } else changes[key] = incoming;
    }
    if (Object.keys(changes).length) {
      if (metric) await archiveMetricBeforeUpdate(metric.id, "update", tx);
      await tx.sessionMetric.upsert({
        where: { studentId_sessionId: { studentId, sessionId } },
        create: { studentId, sessionId, date: session.date, operator: "teacher", ...changes },
        update: changes,
      });
      changed.add(studentId);
    }
    if (differences.length) {
      pending.push(row);
      review.issues.push(`${student.name}（${student.studentId}）　${differences.join("，")}`);
      review.stepConflicts.push({ id: studentId, present, incoming: row.scores, derivedA: Boolean(metric?.assessmentStatus), scores: {
        A: metric?.scoreA ?? null, B: metric?.scoreB ?? null, C: metric?.scoreC ?? null,
      } });
    }
  }
  if (changed.size) {
    const studentIds = [...changed];
    await recalculateScoreDForStudents({ semesterId: session.semesterId, studentIds, classId: session.classId,
      targetSessionId: sessionId, updateExistingInSemester: true }, tx);
    await invalidateFeedbackPlans({ sessionId, studentIds }, tx);
  }
  if (assistant) review.suggestions.push("本课有助教表，优先采用助教表。若该表有误，请先处理助教表再核对 STEP。");
  return pending.length ? { result: { students: pending, alert_suggestion: "" }, review } : { result: facts, review: null };
}

// The stored draft, never client edits, defines which fields may change.
export async function checkStepConflictEdits(tx: Tx, session: Omit<Session, "code">, draft: {
  parsedResult: string; reviewResult: string | null;
}, edits: DraftStructuredResult) {
  const original: DraftStructuredResult = JSON.parse(draft.parsedResult);
  const review: ConflictReview = JSON.parse(draft.reviewResult!);
  if (edits.students.length !== original.students.length) throw new ServiceError("请只核对原有冲突项", 409);
  for (const [index, row] of edits.students.entries()) {
    const source = original.students[index];
    const before = review.stepConflicts[index];
    const student = await tx.student.findUnique({ where: { id: before.id }, select: { studentId: true } });
    if (row.studentId !== source.studentId || row.studentId !== student?.studentId || row.name !== source.name
      || row.events.length || row.communication || row.attentionSignals?.length || row.teacherInterventions?.length
      || (row.present !== undefined && source.present === undefined)) {
      throw new ServiceError("请只核对 STEP 提示的考勤和评分", 409);
    }
    const { present, metric } = await currentFacts(tx, session.id, before.id);
    if (row.present !== undefined && (present !== before.present || !usesAttendance(session))) {
      throw new ServiceError("考勤已变动，请保留当前值并在课次中核对", 409);
    }
    for (const dim of dimensions) {
      if (row.scores[dim] === null) continue;
      if (dim === "A" && before.derivedA) {
        row.scores.A = null;
        continue;
      }
      if (source.scores[dim] !== row.scores[dim] || !metricEnabled(session, dim) || (metric?.[`score${dim}`] ?? null) !== before.scores[dim]) {
        throw new ServiceError("评分已变动或不在冲突范围内，请在课次中核对", 409);
      }
      if (dim === "A" && metric?.assessmentStatus) throw new ServiceError("A 由原始成绩计算，请保留原值并在原始成绩处修改", 409);
    }
  }
}
