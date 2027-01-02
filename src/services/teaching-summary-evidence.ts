import { createHash } from "node:crypto";
import { type PrismaClient } from "@/generated/prisma/client";
import {
  CHECKPOINT_EVIDENCE_COMPARABILITY_NOTE,
  type TeachingStudentFact,
  type TeachingSummaryFacts,
  type TeachingSummaryRequest,
  type TeachingSummaryScope,
} from "@/lib/contracts/teaching-summary";
import { isUsefulLegacyFeedbackCommunication, parseFeedbackCommunicationSummary } from "@/lib/feedback-communication";
import { extractFeedbackDateRange, feedbackDateRangeLabel } from "@/lib/feedback-time";
import { prisma } from "@/lib/prisma";
import { readTranscriptFacts } from "@/lib/classroom-transcript";
import {
  averagePresent,
  effectiveScores,
  isRegularSession,
  metricEnabled,
  sessionConfigSnapshot,
  sessionDisplayLabel,
  usesAttendance,
  type NullableScores,
  type SessionType,
} from "@/lib/session-semantics";
import { assertSemesterAvailable, assertSessionAvailable } from "@/services/academic-scope-recycle-service";

export const OBSERVATION_VERSION = "teacher-observation-v1";
const MAX_COMMUNICATIONS_PER_STUDENT = 5;
const MAX_COMMUNICATION_INPUT = 120;

interface CommunicationInput {
  id: string;
  studentId: string;
  target: string;
  summary: string;
  occurredAt: string;
  category: string;
  priority: string;
  sessionId: string;
  sessionCode: string;
}

export interface ReferenceRegistry {
  students: Map<string, { id: string; name: string; href: string }>;
  sessions: Map<string, { id: string; code: string; date: string; href: string }>;
  communications: Map<string, CommunicationInput & { href: string }>;
}

export interface TeachingSummaryContext {
  facts: TeachingSummaryFacts;
  sourceFingerprint: string;
  references: ReferenceRegistry;
  promptPayload: unknown;
  involvedStudentIds: Set<string>;
}

function round(value: number, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function composite(metric: { scoreA: number | null; scoreB: number | null; scoreC: number | null }) {
  if (metric.scoreA === null || metric.scoreB === null || metric.scoreC === null) return null;
  return round((metric.scoreA + metric.scoreB + metric.scoreC) / 3, 2);
}

function effectiveCommunicationDate(input: {
  summary: string;
  occurredAt?: string | null;
  createdAt: Date;
  session: { date: string };
}) {
  const parsed = parseFeedbackCommunicationSummary(input.summary);
  const occurredAt = input.occurredAt?.trim() || parsed.occurredAt;
  const range = extractFeedbackDateRange(occurredAt);
  if (range) return feedbackDateRangeLabel(range);
  return input.session.date || input.createdAt.toISOString().slice(0, 10);
}

function scopeKey(scope: TeachingSummaryScope) {
  return scope.type === "session" ? `session:${scope.sessionCode}` : `date:${scope.semesterId}:${scope.date}`;
}

function sessionHref(session: { code: string; semesterId: string }) {
  return `/quick-score?semesterId=${encodeURIComponent(session.semesterId)}&sessionCode=${encodeURIComponent(session.code)}`;
}

function stableHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function resolveScope(db: PrismaClient, scope: TeachingSummaryScope) {
  if (scope.type === "session") {
    const session = await db.classSession.findUnique({
      where: { code: scope.sessionCode },
      include: {
        semester: { select: { id: true, name: true, startDate: true, endDate: true } },
        class: { select: { id: true, code: true, name: true } },
      },
    });
    if (!session) throw new Error("session_not_found");
    await assertSessionAvailable(session.id, db);
    return { semester: session.semester, date: session.date, sessions: [session] };
  }
  await assertSemesterAvailable(scope.semesterId, db);
  const semester = await db.semester.findUnique({ where: { id: scope.semesterId } });
  if (!semester) throw new Error("semester_not_found");
  if (scope.date < semester.startDate || scope.date > semester.endDate) throw new Error("date_outside_semester");
  const sessions = await db.classSession.findMany({
    where: {
      semesterId: semester.id,
      date: scope.date,
      OR: [{ classId: null }, { class: { deletedAt: null } }],
    },
    orderBy: [{ semesterNumber: "asc" }, { code: "asc" }],
    include: { class: { select: { id: true, code: true, name: true } } },
  });
  return { semester, date: scope.date, sessions };
}

export async function buildTeachingSummaryContext(
  request: TeachingSummaryRequest,
  db: PrismaClient = prisma,
): Promise<TeachingSummaryContext> {
  const resolved = await resolveScope(db, request.scope);
  const sessions = resolved.sessions;
  const sessionIds = sessions.map((session) => session.id);
  const sessionCodes = sessions.map((session) => session.code);
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const regularSessions = sessions.filter((session) => isRegularSession(session));
  const regularSessionIds = new Set(regularSessions.map((session) => session.id));
  const classIds = sessions.flatMap((session) => session.classId ? [session.classId] : []);
  const hasSchoolSession = sessions.some((session) => !session.classId);

  const [metrics, attendances, events, selectedCommunications, pendingDrafts, feedbackPlans, roster] = await Promise.all([
    db.sessionMetric.findMany({ where: { sessionId: { in: sessionIds } } }),
    db.attendance.findMany({ where: { sessionId: { in: sessionIds } } }),
    db.event.findMany({ where: { sessionId: { in: sessionIds } } }),
    db.communication.findMany({
      where: { sessionId: { in: sessionIds } },
      include: { session: { select: { id: true, code: true, date: true, semesterId: true } } },
    }),
    db.draftRecord.findMany({
      where: { sessionCode: { in: sessionCodes }, status: "pending" },
      select: { id: true, sessionCode: true, studentId: true, kind: true },
    }),
    db.feedbackPlan.findMany({
      where: {
        archivedAt: null,
        OR: [
          { sessionId: { in: sessionIds } },
          { rangeEndSessionId: { in: sessionIds } },
        ],
      },
      select: { sessionId: true, rangeEndSessionId: true },
    }),
    db.student.findMany({
      where: {
        enrollments: {
          some: {
            semesterId: resolved.semester.id,
            rosterStatus: "ACTIVE",
            class: { deletedAt: null },
            ...(hasSchoolSession ? {} : { classId: { in: classIds } }),
          },
        },
      },
      select: {
        id: true,
        name: true,
        enrollments: {
          where: { semesterId: resolved.semester.id },
          include: { class: { select: { id: true, code: true, name: true } } },
        },
      },
    }),
  ]);

  const effectiveMetric = <T extends { scoreA: number | null; scoreB: number | null; scoreC: number | null; scoreD: number | null; sessionId: string | null }>(metric: T) => ({
    ...metric,
    ...effectiveScores({
      scoreA: metric.scoreA,
      scoreB: metric.scoreB,
      scoreC: metric.scoreC,
      scoreD: metric.scoreD,
    }, sessionById.get(metric.sessionId ?? "")),
  });
  const currentMetrics = metrics.map(effectiveMetric);
  const currentAttendances = attendances.filter((attendance) => usesAttendance(sessionById.get(attendance.sessionId)));
  const ordinaryMetrics = currentMetrics.filter((metric) => regularSessionIds.has(metric.sessionId ?? ""));
  const ordinaryAttendances = currentAttendances.filter((attendance) => regularSessionIds.has(attendance.sessionId));

  const participantIds = new Set<string>(roster.map((student) => student.id));
  for (const row of [...metrics, ...attendances, ...events, ...selectedCommunications]) participantIds.add(row.studentId);
  const missingIds = [...participantIds].filter((id) => !roster.some((student) => student.id === id));
  const missingStudents = missingIds.length
    ? await db.student.findMany({
        where: { id: { in: missingIds } },
        select: {
          id: true,
          name: true,
          enrollments: {
            where: { semesterId: resolved.semester.id },
            include: { class: { select: { id: true, code: true, name: true } } },
          },
        },
      })
    : [];
  const students = [...roster, ...missingStudents].map((student) => ({
    id: student.id,
    name: student.name,
    classId: student.enrollments[0]?.classId ?? null,
    class: student.enrollments[0]?.class ?? { id: "", code: "", name: null },
  })).sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  const studentById = new Map(students.map((student) => [student.id, student]));

  const sessionStudentIds = new Map<string, Set<string>>();
  for (const session of sessions) {
    const ids = new Set(students.filter((student) => !session.classId || student.classId === session.classId).map((student) => student.id));
    sessionStudentIds.set(session.id, ids);
  }
  for (const row of [...metrics, ...attendances, ...events, ...selectedCommunications]) {
    if (row.sessionId) sessionStudentIds.get(row.sessionId)?.add(row.studentId);
  }

  const historicalMetrics = participantIds.size
    ? await db.sessionMetric.findMany({
        where: {
          studentId: { in: [...participantIds] },
          session: {
            semesterId: resolved.semester.id,
            date: { lte: resolved.date },
            OR: [{ classId: null }, { class: { deletedAt: null } }],
          },
        },
        include: {
          session: {
            select: {
              id: true,
              code: true,
              date: true,
              semesterNumber: true,
              type: true,
              lessonNumber: true,
              displayLabel: true,
              disabledMetrics: true,
              metricDescriptors: true,
            },
          },
        },
      })
    : [];

  const ordinaryHistoricalMetrics = historicalMetrics
    .filter((metric) => metric.session && isRegularSession(metric.session))
    .map((metric) => ({
      ...metric,
      ...effectiveScores({
        scoreA: metric.scoreA,
        scoreB: metric.scoreB,
        scoreC: metric.scoreC,
        scoreD: metric.scoreD,
      }, metric.session),
    }));

  const recentCommunicationRows = request.includeCommunications && participantIds.size
    ? await db.communication.findMany({
        where: {
          studentId: { in: [...participantIds] },
          session: {
            semesterId: resolved.semester.id,
            date: { lte: resolved.date },
            OR: [{ classId: null }, { class: { deletedAt: null } }],
          },
        },
        orderBy: { createdAt: "desc" },
        take: 500,
        include: { session: { select: { id: true, code: true, date: true, semesterId: true } } },
      })
    : [];
  const selectedCommunicationIds = new Set(selectedCommunications.map((communication) => communication.id));
  const eligibleCommunications = recentCommunicationRows
    .filter((communication) => isUsefulLegacyFeedbackCommunication(communication.summary))
    .map((communication) => {
      const parsed = parseFeedbackCommunicationSummary(communication.summary);
      return {
        id: communication.id,
        studentId: communication.studentId,
        target: communication.target,
        summary: parsed.summary,
        occurredAt: effectiveCommunicationDate(communication),
        category: parsed.decision?.category ?? "legacy",
        priority: parsed.decision?.priority ?? "medium",
        sessionId: communication.session.id,
        sessionCode: communication.session.code,
        selected: selectedCommunicationIds.has(communication.id),
      };
    })
    .sort((left, right) => (
      Number(right.selected) - Number(left.selected)
      || right.occurredAt.localeCompare(left.occurredAt)
      || right.id.localeCompare(left.id)
    ));
  const communicationCounts = new Map<string, number>();
  const communicationInputs: CommunicationInput[] = [];
  for (const communication of eligibleCommunications) {
    const count = communicationCounts.get(communication.studentId) ?? 0;
    if (count >= MAX_COMMUNICATIONS_PER_STUDENT || communicationInputs.length >= MAX_COMMUNICATION_INPUT) continue;
    communicationCounts.set(communication.studentId, count + 1);
    communicationInputs.push(communication);
  }
  const communicationInputTruncated = recentCommunicationRows.length === 500
    || eligibleCommunications.length > communicationInputs.length;
  const ordinaryCommunicationInputs = communicationInputs.filter((communication) => {
    const session = sessionById.get(communication.sessionId);
    // Historical communication rows fetched outside the requested scope do
    // not carry the local session map; they remain ordinary for compatibility.
    return !session || isRegularSession(session);
  });

  const metricsBySession = new Map<string, typeof currentMetrics>();
  const attendancesBySession = new Map<string, typeof attendances>();
  const eventsBySession = new Map<string, typeof events>();
  const communicationsBySession = new Map<string, typeof selectedCommunications>();
  for (const metric of currentMetrics) if (metric.sessionId) metricsBySession.set(metric.sessionId, [...(metricsBySession.get(metric.sessionId) ?? []), metric]);
  for (const attendance of attendances) attendancesBySession.set(attendance.sessionId, [...(attendancesBySession.get(attendance.sessionId) ?? []), attendance]);
  for (const event of events) eventsBySession.set(event.sessionId, [...(eventsBySession.get(event.sessionId) ?? []), event]);
  for (const communication of selectedCommunications) communicationsBySession.set(communication.sessionId, [...(communicationsBySession.get(communication.sessionId) ?? []), communication]);
  const feedbackSessionIds = new Set(feedbackPlans.flatMap((plan) => [plan.sessionId, plan.rangeEndSessionId].filter((id): id is string => Boolean(id))));

  const sessionFacts = sessions.map((session) => {
    const isCheckpoint = !isRegularSession(session);
    const config = sessionConfigSnapshot(session);
    const evidenceMetrics = metricsBySession.get(session.id) ?? [];
    const evidenceAttendances = attendancesBySession.get(session.id) ?? [];
    const sessionMetrics = isCheckpoint ? [] : evidenceMetrics;
    const sessionAttendances = isCheckpoint || !usesAttendance(session) ? [] : evidenceAttendances;
    const sessionEvents = eventsBySession.get(session.id) ?? [];
    const sessionCommunications = communicationsBySession.get(session.id) ?? [];
    const studentCount = sessionStudentIds.get(session.id)?.size ?? 0;
    const enabledClassroomDimensions = (["A", "B", "C"] as const).filter((dimension) => metricEnabled(session, dimension));
    const metricRecordedCount = sessionMetrics.filter((metric) => (
      enabledClassroomDimensions.length > 0
      && enabledClassroomDimensions.every((dimension) => metric[`score${dimension}`] !== null)
    )).length;
    const average = (key: keyof NullableScores) => {
      const value = averagePresent(sessionMetrics.map((metric) => metric[key]));
      return value === null ? null : round(value);
    };
    const checkpointMetricEvidence = isCheckpoint ? evidenceMetrics.map((metric) => {
      const student = studentById.get(metric.studentId);
      return {
        metricId: metric.id,
        studentId: metric.studentId,
        studentName: student?.name ?? metric.studentId,
        studentHref: `/students/${encodeURIComponent(metric.studentId)}?semesterId=${encodeURIComponent(resolved.semester.id)}`,
        rawScore: metric.rawScore ?? null,
        maxScore: metric.maxScore ?? null,
        assessmentStatus: metric.assessmentStatus ?? null,
        conversionRuleVersion: metric.conversionRuleVersion ?? null,
        derivedScoreA: metric.scoreA,
        descriptorA: config.metricDescriptors.A,
      };
    }) : [];
    return {
      id: session.id,
      code: session.code,
      date: session.date,
      semesterNumber: session.semesterNumber,
      type: session.type as SessionType,
      lessonNumber: session.lessonNumber ?? null,
      displayLabel: sessionDisplayLabel(session),
      isCheckpoint,
      config,
      classId: session.classId,
      className: session.class?.name ?? session.class?.code ?? "全校",
      studentCount,
      metricRecordedCount,
      attendanceRecordedCount: sessionAttendances.length,
      presentCount: sessionAttendances.filter((attendance) => attendance.present).length,
      absentCount: sessionAttendances.filter((attendance) => !attendance.present).length,
      eventCount: isCheckpoint ? 0 : sessionEvents.length,
      communicationCount: isCheckpoint ? 0 : sessionCommunications.length,
      evidenceMetricRecordedCount: evidenceMetrics.length,
      evidenceAttendanceRecordedCount: evidenceAttendances.length,
      evidenceEventCount: isCheckpoint ? sessionEvents.length : 0,
      evidenceCommunicationCount: isCheckpoint ? sessionCommunications.length : 0,
      checkpointMetricEvidence,
      transcriptLessonFacts: isCheckpoint ? [] : (readTranscriptFacts(session.transcriptFactsSnapshot)?.lessonFacts ?? []).map(({ kind, text }) => ({ kind, text })),
      averages: { A: average("scoreA"), B: average("scoreB"), C: average("scoreC"), D: average("scoreD") },
      pendingDraftCount: isCheckpoint ? 0 : pendingDrafts.filter((draft) => draft.sessionCode === session.code).length,
      feedbackHistoryFound: !isCheckpoint && feedbackSessionIds.has(session.id),
      href: sessionHref(session),
    };
  });

  const selectedMetricByStudent = new Map<string, typeof currentMetrics[number]>();
  for (const metric of ordinaryMetrics) {
    if (!metric.sessionId) continue;
    const current = selectedMetricByStudent.get(metric.studentId);
    const currentSession = current?.sessionId ? sessionById.get(current.sessionId) : null;
    const nextSession = sessionById.get(metric.sessionId);
    if (!current || (nextSession?.semesterNumber ?? 0) >= (currentSession?.semesterNumber ?? 0)) {
      selectedMetricByStudent.set(metric.studentId, metric);
    }
  }
  const historyByStudent = new Map<string, typeof ordinaryHistoricalMetrics>();
  for (const metric of ordinaryHistoricalMetrics) historyByStudent.set(metric.studentId, [...(historyByStudent.get(metric.studentId) ?? []), metric]);
  const selectedSessionIds = regularSessionIds;
  const studentFacts: TeachingStudentFact[] = students.flatMap((student) => {
    const participated = sessions.filter((session) => sessionStudentIds.get(session.id)?.has(student.id));
    if (!participated.length) return [];
    const regularParticipated = participated.filter((session) => isRegularSession(session));
    const checkpointParticipated = participated.filter((session) => !isRegularSession(session));
    const selectedMetric = selectedMetricByStudent.get(student.id);
    const history = [...(historyByStudent.get(student.id) ?? [])]
      .filter((metric): metric is typeof metric & { session: NonNullable<typeof metric.session> } => Boolean(metric.session))
      .sort((left, right) => (
      left.session.date.localeCompare(right.session.date)
      || left.session.semesterNumber - right.session.semesterNumber
      ));
    const previous = [...history].reverse().find((metric) => !selectedSessionIds.has(metric.session.id));
    const selectedComposite = selectedMetric ? composite(selectedMetric) : null;
    const previousComposite = previous ? composite(previous) : null;
    return [{
      id: student.id,
      name: student.name,
      className: student.class.name ?? student.class.code,
      sessionCodes: regularParticipated.map((session) => session.code),
      checkpointSessionCodes: checkpointParticipated.map((session) => session.code),
      checkpointEvidenceCount: [
        ...metrics.filter((metric) => metric.studentId === student.id && metric.sessionId && !regularSessionIds.has(metric.sessionId)),
        ...attendances.filter((attendance) => attendance.studentId === student.id && !regularSessionIds.has(attendance.sessionId)),
        ...events.filter((event) => event.studentId === student.id && !regularSessionIds.has(event.sessionId)),
        ...selectedCommunications.filter((communication) => communication.studentId === student.id && !regularSessionIds.has(communication.sessionId)),
      ].length,
      selectedComposite,
      previousComposite,
      change: selectedComposite !== null && previousComposite !== null ? round(selectedComposite - previousComposite) : null,
      eventCount: events.filter((event) => event.studentId === student.id && regularSessionIds.has(event.sessionId)).length,
      transcriptEvents: events.filter((event) => event.studentId === student.id && event.transcriptDraftId && regularSessionIds.has(event.sessionId))
        .map((event) => ({ sessionId: event.sessionId, type: event.type, description: event.description })),
      communicationCount: ordinaryCommunicationInputs.filter((communication) => communication.studentId === student.id).length,
      href: `/students/${encodeURIComponent(student.id)}?semesterId=${encodeURIComponent(resolved.semester.id)}`,
    }];
  });

  const pendingItems: TeachingSummaryFacts["pendingItems"] = [];
  for (const session of sessionFacts) {
    if (session.isCheckpoint) continue;
    const sessionDefinition = sessionById.get(session.id);
    const hasEnabledClassroomDimension = (["A", "B", "C"] as const).some((dimension) => metricEnabled(sessionDefinition, dimension));
    const missingMetrics = hasEnabledClassroomDimension
      ? Math.max(0, session.studentCount - session.metricRecordedCount)
      : 0;
    const missingAttendance = Math.max(0, session.studentCount - session.attendanceRecordedCount);
    if (missingMetrics) pendingItems.push({ type: "missing-metrics", label: "评分未完整记录", count: missingMetrics, sessionCode: session.code, href: session.href });
    if (missingAttendance) pendingItems.push({ type: "missing-attendance", label: "考勤未完整记录", count: missingAttendance, sessionCode: session.code, href: session.href });
    const transcriptDraftCount = pendingDrafts.filter((draft) => draft.sessionCode === session.code && draft.kind === "classroom_transcript").length;
    if (session.pendingDraftCount > transcriptDraftCount) pendingItems.push({ type: "pending-drafts", label: "存在待复核草案", count: session.pendingDraftCount - transcriptDraftCount, sessionCode: session.code, href: "/review" });
    if (transcriptDraftCount) pendingItems.push({ type: "pending-drafts", label: "逐字稿待处理", count: transcriptDraftCount, sessionCode: session.code, href: `/feedback?semesterId=${encodeURIComponent(resolved.semester.id)}&sessionCode=${encodeURIComponent(session.code)}&view=intake` });
    if (!session.feedbackHistoryFound) pendingItems.push({ type: "feedback-history-missing", label: "未发现反馈计划", count: 1, sessionCode: session.code, href: `/feedback?semesterId=${encodeURIComponent(resolved.semester.id)}&sessionCode=${encodeURIComponent(session.code)}` });
  }

  const facts: TeachingSummaryFacts = {
    scope: request.scope,
    scopeKey: scopeKey(request.scope),
    semester: resolved.semester,
    date: resolved.date,
    totals: {
      sessionCount: sessionFacts.length,
      regularSessionCount: regularSessions.length,
      checkpointSessionCount: sessionFacts.length - regularSessions.length,
      classCount: new Set(regularSessions.map((session) => session.classId ?? "__school__")).size,
      coveredStudentCount: studentFacts.filter((student) => student.sessionCodes.length > 0).length,
      metricRecordedCount: sessionFacts
        .filter((session) => !session.isCheckpoint)
        .reduce((sum, session) => sum + session.metricRecordedCount, 0),
      attendanceRecordedCount: ordinaryAttendances.length,
      presentCount: ordinaryAttendances.filter((attendance) => attendance.present).length,
      absentCount: ordinaryAttendances.filter((attendance) => !attendance.present).length,
      eventCount: events.filter((event) => regularSessionIds.has(event.sessionId)).length,
      pendingDraftCount: pendingDrafts.filter((draft) => {
        const session = sessions.find((item) => item.code === draft.sessionCode);
        return session ? isRegularSession(session) : true;
      }).length,
      missingFeedbackHistoryCount: sessionFacts.filter((session) => !session.isCheckpoint && !session.feedbackHistoryFound).length,
      communicationCount: ordinaryCommunicationInputs.length,
      communicationInputTruncated,
    },
    sessions: sessionFacts,
    students: studentFacts,
    pendingItems,
  };

  const studentReferences = new Map(students.map((student, index) => [
    `S${String(index + 1).padStart(3, "0")}`,
    { id: student.id, name: student.name, href: `/students/${encodeURIComponent(student.id)}?semesterId=${encodeURIComponent(resolved.semester.id)}` },
  ]));
  const sessionReferences = new Map(sessions.map((session, index) => [
    `X${String(index + 1).padStart(3, "0")}`,
    { id: session.id, code: session.code, date: session.date, href: sessionHref(session) },
  ]));
  const communicationReferences = new Map(communicationInputs.map((communication, index) => [
    `C${String(index + 1).padStart(3, "0")}`,
    {
      ...communication,
      href: `/students/${encodeURIComponent(communication.studentId)}?semesterId=${encodeURIComponent(resolved.semester.id)}`,
    },
  ]));
  const studentRefById = new Map([...studentReferences].map(([ref, student]) => [student.id, ref]));
  const sessionRefById = new Map([...sessionReferences].map(([ref, session]) => [session.id, ref]));

  const promptPayload = {
    facts: {
      scope: facts.scope,
      date: facts.date,
      totals: facts.totals,
      sessions: facts.sessions.map((session) => ({
        ref: sessionRefById.get(session.id),
        type: session.type,
        displayLabel: session.displayLabel,
        isCheckpoint: session.isCheckpoint,
        config: session.config,
        className: session.className,
        studentCount: session.studentCount,
        metrics: session.isCheckpoint ? null : session.averages,
        presentCount: session.isCheckpoint ? null : session.presentCount,
        absentCount: session.isCheckpoint ? null : session.absentCount,
        eventCount: session.isCheckpoint ? null : session.eventCount,
        actualLessonFacts: session.transcriptLessonFacts ?? [],
        checkpointEvidence: session.isCheckpoint ? {
          metrics: session.evidenceMetricRecordedCount,
          attendance: session.evidenceAttendanceRecordedCount,
          events: session.evidenceEventCount,
          communications: session.evidenceCommunicationCount,
          metricDetails: session.checkpointMetricEvidence.map((metric) => ({
            metricRef: metric.metricId,
            studentRef: studentRefById.get(metric.studentId),
            rawScore: metric.rawScore,
            maxScore: metric.maxScore,
            assessmentStatus: metric.assessmentStatus,
            conversionRuleVersion: metric.conversionRuleVersion,
            derivedScoreA: metric.derivedScoreA,
            descriptorA: metric.descriptorA,
          })),
          comparabilityNote: CHECKPOINT_EVIDENCE_COMPARABILITY_NOTE,
        } : null,
        pendingDraftCount: session.pendingDraftCount,
        feedbackHistoryFound: session.feedbackHistoryFound,
      })),
      students: facts.students.map((student) => ({
        ref: studentRefById.get(student.id),
        className: student.className,
        selectedComposite: student.selectedComposite,
        previousComposite: student.previousComposite,
        change: student.change,
        eventCount: student.eventCount,
        transcriptEvents: (student.transcriptEvents ?? [])
          .map((event) => ({ sessionRef: sessionRefById.get(event.sessionId), type: event.type, description: event.description })),
        checkpointSessionCodes: student.checkpointSessionCodes,
        checkpointEvidenceCount: student.checkpointEvidenceCount,
      })),
      pendingItems: facts.pendingItems.map((item) => {
        const { href, ...withoutHref } = item;
        void href;
        return withoutHref;
      }),
    },
    communications: [...communicationReferences].map(([ref, communication]) => ({
      ref,
      studentRef: studentRefById.get(communication.studentId),
      sessionRef: sessionRefById.get(communication.sessionId),
      target: communication.target,
      occurredAt: communication.occurredAt,
      category: communication.category,
      priority: communication.priority,
      summary: communication.summary,
    })),
  };
  const sourceFingerprint = stableHash({ facts, communications: communicationInputs, includeCommunications: request.includeCommunications });
  return {
    facts,
    sourceFingerprint,
    references: {
      students: studentReferences,
      sessions: sessionReferences,
      communications: communicationReferences,
    },
    promptPayload,
    involvedStudentIds: new Set(studentFacts.map((student) => student.id)),
  };
}
