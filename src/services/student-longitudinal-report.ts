import { AssistLevelSchema, OutcomeSchema, ResponseClassificationSchema, SubmissionStatusSchema } from "@/lib/contracts/question-bank";
import {
  type FixedReportFilters,
  type StudentLongitudinalPoint,
  type StudentLongitudinalReport,
  type StudentLongitudinalRow,
} from "@/lib/contracts/fixed-reports";
import {
  normalizeFixedReportFilters,
  fetchCollapsedScopedResponses,
  type MetricAccumulator,
  createMetricAccumulator,
  addResponseToAccumulator,
  makeRate,
  computeCanonicalFingerprint,
  buildReportStamp,
} from "./fixed-report-scope";

export async function buildStudentLongitudinalReport(
  rawFilters?: FixedReportFilters,
): Promise<StudentLongitudinalReport> {
  const filters = normalizeFixedReportFilters(rawFilters);
  const collapsed = await fetchCollapsedScopedResponses(filters);

  const studentBuckets = new Map<string, {
    studentId: string;
    studentName: string;
    studentCode: string;
    classId: string | null;
    className: string | null;
    acc: MetricAccumulator;
    points: StudentLongitudinalPoint[];
  }>();

  for (const { row, attemptCount } of collapsed) {
    let bucket = studentBuckets.get(row.studentId);
    if (!bucket) {
      bucket = {
        studentId: row.student.id,
        studentName: row.student.name,
        studentCode: row.student.studentId,
        classId: row.classId,
        className: row.class ? (row.class.name ?? row.class.code) : null,
        acc: createMetricAccumulator(),
        points: [],
      };
      studentBuckets.set(row.studentId, bucket);
    }
    addResponseToAccumulator(bucket.acc, row);
    const questionNo = row.sourceAppearance?.questionNo ?? row.question.appearances[0]?.questionNo ?? null;
    const textPreview = (row.initialAnswerText ?? "").trim();
    bucket.points.push({
      responseId: row.id,
      occurredAt: row.occurredAt,
      sessionId: row.sessionId,
      sessionCode: row.session?.code ?? null,
      classId: row.classId,
      className: row.class ? (row.class.name ?? row.class.code) : null,
      questionId: row.questionId,
      questionNo,
      classification: ResponseClassificationSchema.parse(row.classification),
      submissionStatus: SubmissionStatusSchema.parse(row.submissionStatus),
      assistLevel: AssistLevelSchema.parse(row.assistLevel),
      outcome: OutcomeSchema.parse(row.outcome),
      attemptCount,
      originalAnswerPreview: textPreview
        ? textPreview.slice(0, 120)
        : row.initialImageAssetId
          ? "[附图作答]"
          : null,
    });
  }

  const students: StudentLongitudinalRow[] = Array.from(studentBuckets.values())
    .map((b) => ({
      studentId: b.studentId,
      studentName: b.studentName,
      studentCode: b.studentCode,
      classId: b.classId,
      className: b.className,
      assignedCount: b.acc.assignedCount,
      submittedCount: b.acc.submittedCount,
      notAssignedCount: b.acc.notAssignedCount,
      independentCorrectCount: b.acc.independentCorrectCount,
      promptedCorrectCount: b.acc.promptedCorrectCount,
      promptedWrongCount: b.acc.promptedWrongCount,
      independentWrongCount: b.acc.independentWrongCount,
      missingCount: b.acc.missingCount,
      ungradedCount: b.acc.ungradedCount,
      unknownAssistCount: b.acc.unknownAssistCount,
      independentCorrectRateBySubmitted: makeRate(b.acc.independentCorrectCount, b.acc.submittedCount),
      independentCorrectRateByAssigned: makeRate(b.acc.independentCorrectCount, b.acc.assignedCount),
      points: b.points,
    }))
    .sort((a, b) => a.studentName.localeCompare(b.studentName) || a.studentId.localeCompare(b.studentId));

  const overall = createMetricAccumulator();
  const questionSet = new Set<string>();
  for (const { row } of collapsed) {
    addResponseToAccumulator(overall, row);
    questionSet.add(row.questionId);
  }

  const summary = {
    studentCount: students.length,
    recordCount: collapsed.length,
    submittedCount: overall.submittedCount,
    assignedCount: overall.assignedCount,
    independentCorrectCount: overall.independentCorrectCount,
    independentCorrectRateBySubmitted: makeRate(overall.independentCorrectCount, overall.submittedCount),
    independentCorrectRateByAssigned: makeRate(overall.independentCorrectCount, overall.assignedCount),
  };

  const dataFingerprint = computeCanonicalFingerprint({
    reportKind: "student_longitudinal",
    filters,
    students,
    summary,
  });

  return {
    reportKind: "student_longitudinal",
    filters,
    students,
    summary,
    dataFingerprint,
    stamp: buildReportStamp({
      reportKind: "student_longitudinal",
      filters,
      sampleSize: {
        students: students.length,
        questions: questionSet.size,
        records: collapsed.length,
      },
      missingSummary: {
        missingCount: overall.missingCount,
        ungradedCount: overall.ungradedCount,
        unknownPromptCount: overall.unknownAssistCount,
        notCollectedCount: 0,
      },
      dataFingerprint,
    }),
  };
}
