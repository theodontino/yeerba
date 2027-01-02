import { createHash } from "node:crypto";
import { type Prisma } from "@/generated/prisma/client";
import { AssistLevelSchema, OutcomeSchema, ResponseClassificationSchema, SubmissionStatusSchema } from "@/lib/contracts/question-bank";
import {
  FixedReportFiltersSchema,
  type ClassCapabilityComparisonReport,
  type FixedReportFilters,
  type NormalizedFixedReportFilters,
  type ObservationCoverageReport,
  type QuestionUsageHistoryReport,
  type ReportDenominatorMode,
  type ReportRateMetric,
  type ReportStampDto,
  type SavedReportKind,
  type SavedReportViewDto,
  type SavedViewMode,
  type StudentLongitudinalReport,
} from "@/lib/contracts/fixed-reports";
import { isAssignedResponse, isSubmittedResponse } from "@/lib/question-bank/classification";
import { prisma } from "@/lib/prisma";
import { type QuestionResponseMatrixResult } from "@/services/question-matrix-service";

export type StampedQuestionMatrixReport = QuestionResponseMatrixResult & {
  reportKind: "question_matrix";
  dataFingerprint: string;
  stamp: ReportStampDto;
};

export type AnyStampedReport =
  | StampedQuestionMatrixReport
  | StudentLongitudinalReport
  | ClassCapabilityComparisonReport
  | ObservationCoverageReport
  | QuestionUsageHistoryReport;

export interface SavedReportViewResolution {
  view: SavedReportViewDto;
  mode: SavedViewMode;
  report: AnyStampedReport;
  originalFingerprint: string | null;
  currentFingerprint: string;
  dataChangedSinceSnapshot: boolean;
  changeSummary: string[];
  restrictedByAuthorization: boolean;
}

const REPORT_TITLES: Record<SavedReportKind, string> = {
  question_matrix: "逐题作答矩阵",
  student_longitudinal: "学生历次作答表现报告",
  class_capability_comparison: "班级与知识点/能力横向对比报告",
  observation_coverage: "课堂观察覆盖率报告",
  question_usage_history: "题目使用史与备选分离报告",
};

export const CAPABILITY_DIMENSIONS = ["knowledge_point", "capability", "cognitive_level"] as const;
export const LIVE_SESSION_FILTER: Prisma.ClassSessionWhereInput = {
  semester: { deletedAt: null },
  OR: [{ classId: null }, { class: { deletedAt: null } }],
};

export function normalizeIdList(values?: string[]): string[] {
  return Array.from(new Set((values ?? []).map((v) => v.trim()).filter(Boolean)));
}

export function normalizeFixedReportFilters(
  raw?: FixedReportFilters,
  overrideDenominator?: ReportDenominatorMode,
): NormalizedFixedReportFilters {
  const parsed = raw ? FixedReportFiltersSchema.parse(raw) : {};
  return {
    ...(parsed.semesterId ? { semesterId: parsed.semesterId } : {}),
    classIds: normalizeIdList(parsed.classIds),
    studentIds: normalizeIdList(parsed.studentIds),
    questionIds: normalizeIdList(parsed.questionIds),
    sessionIds: normalizeIdList(parsed.sessionIds),
    ...(parsed.dateFrom ? { dateFrom: parsed.dateFrom } : {}),
    ...(parsed.dateTo ? { dateTo: parsed.dateTo } : {}),
    denominatorMode: overrideDenominator ?? parsed.denominatorMode ?? "submitted",
  };
}

export function makeRate(numerator: number, denominator: number): ReportRateMetric {
  return {
    numerator,
    denominator,
    ratio: denominator > 0 ? numerator / denominator : null,
    display: `${numerator}/${denominator}`,
  };
}

export function matchesDateRange(dateValue: string | null | undefined, dateFrom?: string, dateTo?: string): boolean {
  if (!dateFrom && !dateTo) return true;
  if (!dateValue) return false;
  const day = dateValue.trim().slice(0, 10);
  if (dateFrom && day < dateFrom.slice(0, 10)) return false;
  if (dateTo && day > dateTo.slice(0, 10)) return false;
  return true;
}

export function computeCanonicalFingerprint(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function buildDenominatorFormula(reportKind: SavedReportKind, denominatorMode: ReportDenominatorMode): string {
  if (reportKind === "observation_coverage") {
    return `覆盖率 = 已覆盖学生数 / 目标名单总人数（默认作答口径参数: ${denominatorMode}）`;
  }
  if (reportKind === "question_usage_history") {
    return `实际使用次数仅计 QuestionUsageRecord；备选清单独立计 shortlistCount；分母参数: ${denominatorMode}`;
  }
  return denominatorMode === "submitted"
    ? "独立答对率（按已交）= independent_correct / submitted（仅含已交卷作答，不含未交与未布置）"
    : "独立答对率（按已布置）= independent_correct / (submitted + missing)（含已布置未交，不含未布置）";
}

function buildScopeDescription(filters: NormalizedFixedReportFilters): string {
  const parts: string[] = [];
  if (filters.semesterId) parts.push(`学期=${filters.semesterId}`);
  if (filters.classIds.length) parts.push(`班级(${filters.classIds.length})`);
  if (filters.studentIds.length) parts.push(`学生(${filters.studentIds.length})`);
  if (filters.questionIds.length) parts.push(`题目(${filters.questionIds.length})`);
  if (filters.sessionIds.length) parts.push(`课次(${filters.sessionIds.length})`);
  if (filters.dateFrom || filters.dateTo) parts.push(`日期=${filters.dateFrom ?? ".."}~${filters.dateTo ?? ".."}`);
  return parts.length > 0 ? parts.join(" · ") : "全量未删除教学范围";
}

export function buildReportStamp(params: {
  reportKind: SavedReportKind;
  filters: NormalizedFixedReportFilters;
  sampleSize: { students: number; questions: number; records: number };
  missingSummary: {
    missingCount: number;
    ungradedCount: number;
    unknownPromptCount: number;
    notCollectedCount: number;
  };
  dataFingerprint: string;
  viewMode?: SavedViewMode;
  snapshotTakenAt?: string | null;
}): ReportStampDto {
  return {
    reportKind: params.reportKind,
    title: REPORT_TITLES[params.reportKind],
    scopeDescription: buildScopeDescription(params.filters),
    timeRange: {
      dateFrom: params.filters.dateFrom ?? null,
      dateTo: params.filters.dateTo ?? null,
    },
    sampleSize: params.sampleSize,
    denominatorMode: params.filters.denominatorMode,
    denominatorFormula: buildDenominatorFormula(params.reportKind, params.filters.denominatorMode),
    missingSummary: params.missingSummary,
    dataFingerprint: params.dataFingerprint,
    generatedAt: new Date().toISOString(),
    viewMode: params.viewMode ?? "live",
    snapshotTakenAt: params.snapshotTakenAt ?? null,
  };
}

export interface MetricAccumulator {
  submittedCount: number;
  assignedCount: number;
  notAssignedCount: number;
  independentCorrectCount: number;
  promptedCorrectCount: number;
  promptedWrongCount: number;
  independentWrongCount: number;
  missingCount: number;
  ungradedCount: number;
  unknownAssistCount: number;
}

export function createMetricAccumulator(): MetricAccumulator {
  return {
    submittedCount: 0,
    assignedCount: 0,
    notAssignedCount: 0,
    independentCorrectCount: 0,
    promptedCorrectCount: 0,
    promptedWrongCount: 0,
    independentWrongCount: 0,
    missingCount: 0,
    ungradedCount: 0,
    unknownAssistCount: 0,
  };
}

export function addResponseToAccumulator(
  acc: MetricAccumulator,
  row: { submissionStatus: string; outcome: string; assistLevel: string; classification: string },
) {
  const submissionStatus = SubmissionStatusSchema.parse(row.submissionStatus);
  const outcome = OutcomeSchema.parse(row.outcome);
  const assistLevel = AssistLevelSchema.parse(row.assistLevel);
  const classification = ResponseClassificationSchema.parse(row.classification);

  if (submissionStatus === "not_assigned") {
    acc.notAssignedCount += 1;
    return;
  }
  if (isSubmittedResponse(submissionStatus)) acc.submittedCount += 1;
  if (isAssignedResponse(submissionStatus)) acc.assignedCount += 1;

  if (submissionStatus === "missing") {
    acc.missingCount += 1;
    return;
  }
  if (outcome === "ungraded") {
    acc.ungradedCount += 1;
    return;
  }
  if (assistLevel === "unknown" || classification === "unknown") {
    acc.unknownAssistCount += 1;
    return;
  }
  if (classification === "independent_correct") acc.independentCorrectCount += 1;
  else if (classification === "prompted_correct") acc.promptedCorrectCount += 1;
  else if (classification === "prompted_wrong") acc.promptedWrongCount += 1;
  else if (classification === "independent_wrong") acc.independentWrongCount += 1;
}

export async function fetchCollapsedScopedResponses(filters: NormalizedFixedReportFilters) {
  const rawResponses = await prisma.studentQuestionResponse.findMany({
    where: {
      AND: [
        ...(filters.semesterId
          ? [{ OR: [{ class: { semesterId: filters.semesterId } }, { session: { semesterId: filters.semesterId } }] }]
          : []),
        { OR: [{ classId: null }, { class: { deletedAt: null, semester: { deletedAt: null } } }] },
        { OR: [{ sessionId: null }, { session: LIVE_SESSION_FILTER }] },
      ],
      ...(filters.questionIds.length > 0 ? { questionId: { in: filters.questionIds } } : {}),
      ...(filters.classIds.length > 0 ? { classId: { in: filters.classIds } } : {}),
      ...(filters.studentIds.length > 0 ? { studentId: { in: filters.studentIds } } : {}),
      ...(filters.sessionIds.length > 0 ? { sessionId: { in: filters.sessionIds } } : {}),
    },
    include: {
      student: { select: { id: true, name: true, studentId: true } },
      class: { select: { id: true, code: true, name: true } },
      session: { select: { id: true, code: true, date: true } },
      sourceAppearance: { select: { questionNo: true } },
      question: {
        select: {
          id: true,
          appearances: { select: { questionNo: true }, orderBy: { createdAt: "asc" }, take: 1 },
        },
      },
    },
    orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });

  const dateFiltered = rawResponses.filter((row) =>
    matchesDateRange(row.occurredAt, filters.dateFrom, filters.dateTo),
  );

  const collapsed = new Map<string, { row: (typeof dateFiltered)[number]; attemptCount: number }>();
  for (const row of dateFiltered) {
    const key = JSON.stringify([row.studentId, row.classId, row.sessionId, row.questionId]);
    const prev = collapsed.get(key);
    collapsed.set(key, {
      row,
      attemptCount: (prev?.attemptCount ?? 0) + 1,
    });
  }

  return Array.from(collapsed.values());
}
