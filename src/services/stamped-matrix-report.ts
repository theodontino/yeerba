import { type FixedReportFilters } from "@/lib/contracts/fixed-reports";
import { buildQuestionResponseMatrix, columnStats, computeMatrixSummary } from "@/services/question-matrix-service";
import {
  type StampedQuestionMatrixReport,
  normalizeFixedReportFilters,
  matchesDateRange,
  computeCanonicalFingerprint,
  buildReportStamp,
} from "./fixed-report-scope";

export async function buildStampedQuestionMatrixReport(
  rawFilters?: FixedReportFilters,
): Promise<StampedQuestionMatrixReport> {
  const filters = normalizeFixedReportFilters(rawFilters);
  const matrix = await buildQuestionResponseMatrix({
    semesterId: filters.semesterId,
    classIds: filters.classIds,
    questionIds: filters.questionIds,
    studentIds: filters.studentIds,
    sessionIds: filters.sessionIds,
  });

  let rows = matrix.rows;
  let columns = matrix.columns;
  let summary = matrix.summary;

  if (filters.dateFrom || filters.dateTo) {
    rows = matrix.rows
      .map((row) => ({
        ...row,
        cells: Object.fromEntries(
          Object.entries(row.cells).filter(([, cell]) =>
            cell.submissionStatus === "not_collected"
            || matchesDateRange(cell.occurredAt, filters.dateFrom, filters.dateTo),
          ),
        ),
      }))
      .filter((row) => Object.values(row.cells).some((c) => c.submissionStatus !== "not_collected"));
    const qIds = columns.map((c) => c.questionId);
    summary = computeMatrixSummary(rows, qIds);
    columns = columns.map((col) => {
      const colSummary = computeMatrixSummary(rows, [col.questionId]);
      return { ...col, questionStats: columnStats(colSummary) };
    });
  }

  const totalRecords = rows.reduce(
    (sum, r) => sum + Object.values(r.cells).filter((c) => c.submissionStatus !== "not_collected").length,
    0,
  );
  const dataFingerprint = computeCanonicalFingerprint({
    reportKind: "question_matrix",
    filters,
    columns,
    rows,
    summary,
  });

  return {
    reportKind: "question_matrix",
    filters: matrix.filters,
    columns,
    rows,
    summary,
    dataFingerprint,
    stamp: buildReportStamp({
      reportKind: "question_matrix",
      filters,
      sampleSize: {
        students: summary.studentCount,
        questions: summary.questionCount,
        records: totalRecords,
      },
      missingSummary: {
        missingCount: summary.classificationCounts.missing,
        ungradedCount: summary.ungradedCount,
        unknownPromptCount: summary.unknownCount,
        notCollectedCount: summary.submissionStatusCounts.not_collected,
      },
      dataFingerprint,
    }),
  };
}
