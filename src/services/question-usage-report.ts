import { ResponseClassificationSchema, QuestionUsageKindSchema } from "@/lib/contracts/question-bank";
import { type FixedReportFilters, type QuestionUsageHistoryReport, type QuestionUsageHistoryRow } from "@/lib/contracts/fixed-reports";
import { prisma } from "@/lib/prisma";
import {
  normalizeFixedReportFilters,
  LIVE_SESSION_FILTER,
  fetchCollapsedScopedResponses,
  matchesDateRange,
  normalizeIdList,
  computeCanonicalFingerprint,
  buildReportStamp,
} from "./fixed-report-scope";

export async function buildQuestionUsageHistoryReport(
  rawFilters?: FixedReportFilters,
): Promise<QuestionUsageHistoryReport> {
  const filters = normalizeFixedReportFilters(rawFilters);
  const hasSessionScope = Boolean(filters.semesterId || filters.classIds.length || filters.sessionIds.length);

  const scopedSessionWhere = {
    ...LIVE_SESSION_FILTER,
    ...(filters.semesterId ? { semesterId: filters.semesterId } : {}),
    ...(filters.classIds.length > 0 ? { classId: { in: filters.classIds } } : {}),
    ...(filters.sessionIds.length > 0 ? { id: { in: filters.sessionIds } } : {}),
  };

  const [usageRowsRaw, shortlistRows, responseRows] = await Promise.all([
    prisma.questionUsageRecord.findMany({
      where: {
        ...(filters.questionIds.length > 0 ? { questionId: { in: filters.questionIds } } : {}),
        ...(hasSessionScope
          ? { session: scopedSessionWhere }
          : { OR: [{ sessionId: null }, { session: LIVE_SESSION_FILTER }] }),
      },
      include: { session: { select: { id: true, code: true } } },
      orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.lessonQuestionShortlistItem.findMany({
      where: {
        status: "shortlisted",
        ...(filters.questionIds.length > 0 ? { questionId: { in: filters.questionIds } } : {}),
        targetSession: scopedSessionWhere,
      },
      include: { targetSession: { select: { id: true, code: true } } },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    fetchCollapsedScopedResponses(filters),
  ]);

  const usageRows = usageRowsRaw.filter((u) => matchesDateRange(u.occurredAt, filters.dateFrom, filters.dateTo));

  const targetQuestionIds = filters.questionIds.length > 0
    ? filters.questionIds
    : normalizeIdList([
      ...usageRows.map((u) => u.questionId),
      ...shortlistRows.map((s) => s.questionId),
      ...responseRows.map((r) => r.row.questionId),
    ]);

  const questions = targetQuestionIds.length > 0
    ? await prisma.question.findMany({
      where: { id: { in: targetQuestionIds } },
      include: { versions: { orderBy: { versionNumber: "asc" } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
    : !hasSessionScope && !filters.studentIds.length && !filters.dateFrom && !filters.dateTo
      ? await prisma.question.findMany({
        include: { versions: { orderBy: { versionNumber: "asc" } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 500,
      })
      : [];

  const rows: QuestionUsageHistoryRow[] = questions.map((q) => {
    const currentVersion = (q.currentVersionId
      ? q.versions.find((v) => v.id === q.currentVersionId)
      : null) ?? q.versions.at(-1) ?? null;

    const qUsage = usageRows.filter((u) => u.questionId === q.id);
    const qShortlist = shortlistRows.filter((s) => s.questionId === q.id);
    const qSubmittedResponses = responseRows
      .filter((r) => r.row.questionId === q.id && r.row.submissionStatus === "submitted")
      .map((r) => r.row);

    const seenStudentMap = new Map<string, QuestionUsageHistoryRow["seenStudents"][number]>();
    for (const r of qSubmittedResponses) {
      seenStudentMap.set(r.studentId, {
        studentId: r.student.id,
        studentName: r.student.name,
        studentCode: r.student.studentId,
        latestOccurredAt: r.occurredAt,
        latestClassification: ResponseClassificationSchema.parse(r.classification),
      });
    }

    const seenSessionMap = new Map<string, QuestionUsageHistoryRow["seenSessions"][number]>();
    for (const u of qUsage) {
      if (u.sessionId) {
        seenSessionMap.set(u.sessionId, {
          sessionId: u.sessionId,
          sessionCode: u.session?.code ?? null,
          source: "usage_record",
        });
      }
    }
    for (const r of qSubmittedResponses) {
      if (r.sessionId && !seenSessionMap.has(r.sessionId)) {
        seenSessionMap.set(r.sessionId, {
          sessionId: r.sessionId,
          sessionCode: r.session?.code ?? null,
          source: "response",
        });
      }
    }

    const actualUsageCount = qUsage.length;
    const responseStudentCount = seenStudentMap.size;
    const hasHistory = actualUsageCount > 0 || responseStudentCount > 0;

    return {
      questionId: q.id,
      subject: q.subject,
      level: q.level,
      stemText: currentVersion?.stemText ?? null,
      actualUsageCount,
      usageRecords: qUsage.map((u) => ({
        id: u.id,
        sessionId: u.sessionId,
        sessionCode: u.session?.code ?? null,
        usageKind: QuestionUsageKindSchema.parse(u.usageKind),
        occurredAt: u.occurredAt,
        questionVersionId: u.questionVersionId,
      })),
      shortlistCount: qShortlist.length,
      shortlistSessions: qShortlist.map((s) => ({
        targetSessionId: s.targetSessionId,
        sessionCode: s.targetSession.code,
        selectionSourceRef: s.selectionSourceRef,
      })),
      responseStudentCount,
      seenStudents: Array.from(seenStudentMap.values()).sort((a, b) => a.studentName.localeCompare(b.studentName)),
      seenSessions: Array.from(seenSessionMap.values()).sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
      usageHistoryStatus: hasHistory ? "recorded" : "unknown_no_records",
      usageHistoryLabel: hasHistory ? "已查到记录" : "未查到记录",
    };
  });

  const recordedQuestionCount = rows.filter((r) => r.usageHistoryStatus === "recorded").length;
  const totalActualUsageRecords = rows.reduce((sum, r) => sum + r.actualUsageCount, 0);
  const totalShortlistedItems = rows.reduce((sum, r) => sum + r.shortlistCount, 0);
  const distinctStudents = new Set(rows.flatMap((r) => r.seenStudents.map((s) => s.studentId)));
  const summary = {
    questionCount: rows.length,
    recordedQuestionCount,
    unknownNoRecordsCount: rows.length - recordedQuestionCount,
    totalActualUsageRecords,
    totalShortlistedItems,
  };

  const dataFingerprint = computeCanonicalFingerprint({
    reportKind: "question_usage_history",
    filters,
    questions: rows,
    summary,
  });

  return {
    reportKind: "question_usage_history",
    filters,
    questions: rows,
    summary,
    dataFingerprint,
    stamp: buildReportStamp({
      reportKind: "question_usage_history",
      filters,
      sampleSize: {
        students: distinctStudents.size,
        questions: rows.length,
        records: totalActualUsageRecords + responseRows.filter((r) => r.row.submissionStatus === "submitted").length,
      },
      missingSummary: {
        missingCount: summary.unknownNoRecordsCount,
        ungradedCount: 0,
        unknownPromptCount: 0,
        notCollectedCount: 0,
      },
      dataFingerprint,
    }),
  };
}
