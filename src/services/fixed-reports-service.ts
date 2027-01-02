import {
  CreateSavedReportViewInputSchema,
  ExportStampedReportInputSchema,
  SavedReportKindSchema,
  SavedViewModeSchema,
  type CreateSavedReportViewInput,
  type ExportStampedReportInput,
  type FixedReportFilters,
  type NormalizedFixedReportFilters,
  type ReportStampDto,
  type SavedReportKind,
  type SavedReportViewDto,
} from "@/lib/contracts/fixed-reports";
import { prisma } from "@/lib/prisma";
import { safeParseJson } from "./response-layers";
import { ServiceError } from "@/services/service-error";
import {
  type AnyStampedReport,
  normalizeFixedReportFilters,
  normalizeIdList,
  type SavedReportViewResolution,
} from "./fixed-report-scope";
import {
  buildStudentLongitudinalReport,
} from "./student-longitudinal-report";
import {
  buildClassCapabilityComparisonReport,
} from "./class-capability-report";
import {
  buildObservationCoverageReport,
} from "./observation-coverage-report";
import {
  buildQuestionUsageHistoryReport,
} from "./question-usage-report";
import {
  buildStampedQuestionMatrixReport,
} from "./stamped-matrix-report";
export {
  type StampedQuestionMatrixReport,
  type AnyStampedReport,
  type SavedReportViewResolution,
  normalizeFixedReportFilters,
} from "./fixed-report-scope";
export {
  buildStudentLongitudinalReport,
} from "./student-longitudinal-report";
export {
  buildClassCapabilityComparisonReport,
} from "./class-capability-report";
export {
  buildObservationCoverageReport,
} from "./observation-coverage-report";
export {
  buildQuestionUsageHistoryReport,
} from "./question-usage-report";
export {
  buildStampedQuestionMatrixReport,
} from "./stamped-matrix-report";

export async function runFixedReportByKind(
  reportKind: SavedReportKind,
  filters?: FixedReportFilters,
): Promise<AnyStampedReport> {
  const kind = SavedReportKindSchema.parse(reportKind);
  switch (kind) {
    case "question_matrix":
      return buildStampedQuestionMatrixReport(filters);
    case "student_longitudinal":
      return buildStudentLongitudinalReport(filters);
    case "class_capability_comparison":
      return buildClassCapabilityComparisonReport(filters);
    case "observation_coverage":
      return buildObservationCoverageReport(filters);
    case "question_usage_history":
      return buildQuestionUsageHistoryReport(filters);
  }
}

function mapSavedViewDto(row: {
  id: string;
  name: string;
  reportKind: string;
  viewMode: string;
  filtersJson: string;
  denominatorMode: string;
  selectionSnapshotId: string | null;
  dataFingerprint: string | null;
  snapshotTakenAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}): SavedReportViewDto {
  const parsedFilters = normalizeFixedReportFilters(
    safeParseJson<FixedReportFilters>(row.filtersJson, {}),
    row.denominatorMode === "assigned" ? "assigned" : "submitted",
  );
  return {
    id: row.id,
    name: row.name,
    reportKind: SavedReportKindSchema.parse(row.reportKind),
    viewMode: SavedViewModeSchema.parse(row.viewMode),
    filters: parsedFilters,
    denominatorMode: parsedFilters.denominatorMode,
    selectionSnapshotId: row.selectionSnapshotId,
    dataFingerprint: row.dataFingerprint,
    snapshotTakenAt: row.snapshotTakenAt ? row.snapshotTakenAt.toISOString() : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createSavedReportView(rawInput: CreateSavedReportViewInput): Promise<SavedReportViewDto> {
  const input = CreateSavedReportViewInputSchema.parse(rawInput);
  const filters = normalizeFixedReportFilters(input.filters, input.denominatorMode);

  if (input.selectionSnapshotId) {
    const sel = await prisma.reportSelectionSnapshot.findUnique({
      where: { id: input.selectionSnapshotId },
      select: { id: true },
    });
    if (!sel) {
      throw new ServiceError(`选区快照不存在: ${input.selectionSnapshotId}`, 404);
    }
  }

  const liveReport = await runFixedReportByKind(input.reportKind, filters);
  const takenAt = input.viewMode === "snapshot" ? new Date() : null;
  const reportForStorage: AnyStampedReport = takenAt
    ? {
      ...liveReport,
      stamp: {
        ...liveReport.stamp,
        viewMode: "snapshot",
        snapshotTakenAt: takenAt.toISOString(),
      },
    }
    : liveReport;

  const created = await prisma.savedReportView.create({
    data: {
      name: input.name,
      reportKind: input.reportKind,
      viewMode: input.viewMode,
      filtersJson: JSON.stringify(filters),
      denominatorMode: filters.denominatorMode,
      selectionSnapshotId: input.selectionSnapshotId ?? null,
      frozenSnapshotJson: input.viewMode === "snapshot" ? JSON.stringify(reportForStorage) : null,
      dataFingerprint: liveReport.dataFingerprint,
      snapshotTakenAt: takenAt,
      createdBy: input.createdBy ?? "teacher",
    },
  });

  return mapSavedViewDto(created);
}

export async function listSavedReportViews(reportKind?: SavedReportKind): Promise<SavedReportViewDto[]> {
  const kind = reportKind ? SavedReportKindSchema.parse(reportKind) : undefined;
  const rows = await prisma.savedReportView.findMany({
    where: kind ? { reportKind: kind } : undefined,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return rows.map(mapSavedViewDto);
}

function intersectScope(requested: string[], authorized?: string[]): { values: string[]; empty: boolean } {
  if (!authorized) return { values: requested, empty: false };
  const authSet = new Set(normalizeIdList(authorized));
  if (authSet.size === 0) return { values: [], empty: true };
  if (requested.length === 0) return { values: Array.from(authSet), empty: false };
  const intersection = requested.filter((id) => authSet.has(id));
  return { values: intersection, empty: intersection.length === 0 };
}

function buildViewChangeSummary(original: AnyStampedReport, current: AnyStampedReport, changed: boolean): string[] {
  if (!changed) return [];
  const diffs: string[] = [];
  if (original.stamp.sampleSize.records !== current.stamp.sampleSize.records) {
    diffs.push(`样本记录数变化: ${original.stamp.sampleSize.records} -> ${current.stamp.sampleSize.records}`);
  }
  if (original.stamp.sampleSize.students !== current.stamp.sampleSize.students) {
    diffs.push(`涉及学生数变化: ${original.stamp.sampleSize.students} -> ${current.stamp.sampleSize.students}`);
  }
  if (original.stamp.missingSummary.missingCount !== current.stamp.missingSummary.missingCount) {
    diffs.push(`未交/缺口数变化: ${original.stamp.missingSummary.missingCount} -> ${current.stamp.missingSummary.missingCount}`);
  }
  if (diffs.length === 0) {
    diffs.push("底层数据指纹已变化，实时结果与快照存在差异");
  }
  return diffs;
}

// Local HTTP and Agent callers run as the same single teacher. Only trusted
// server code may supply a narrower grant; never derive it from request filters.
type ReportAuthorization = {
  authorizedStudentIds?: string[];
  authorizedClassIds?: string[];
};

export async function resolveSavedReportView(
  viewId: string,
  authorization?: ReportAuthorization,
  expectedKind?: SavedReportKind,
): Promise<SavedReportViewResolution> {
  const row = await prisma.savedReportView.findUnique({ where: { id: viewId.trim() } });
  if (!row) {
    throw new ServiceError(`收藏视图不存在: ${viewId}`, 404);
  }
  const view = mapSavedViewDto(row);
  if (expectedKind && view.reportKind !== expectedKind) {
    throw new ServiceError("报表类型与所选收藏视图类型不一致", 400);
  }

  const studentScope = intersectScope(view.filters.studentIds, authorization?.authorizedStudentIds);
  const classScope = intersectScope(view.filters.classIds, authorization?.authorizedClassIds);
  if (studentScope.empty || classScope.empty) {
    throw new ServiceError("无权访问该收藏视图范围内的学生数据", 403);
  }

  const effectiveFilters: NormalizedFixedReportFilters = {
    ...view.filters,
    studentIds: studentScope.values,
    classIds: classScope.values,
  };
  const scopeNarrowed = Boolean(authorization?.authorizedStudentIds || authorization?.authorizedClassIds);

  // Frozen aggregates lack row-level provenance. A partial projection could
  // disclose excluded people via breakdowns, metadata, or the fingerprint.
  if (scopeNarrowed && (view.viewMode === "snapshot" || view.reportKind !== "student_longitudinal")) {
    throw new ServiceError("当前授权范围无法安全还原完整报表，请使用授权范围内的实时学生纵向报表", 403);
  }

  if (view.viewMode === "live") {
    const currentReport = await runFixedReportByKind(view.reportKind, effectiveFilters);
    return {
      view: scopeNarrowed ? {
        ...view, filters: effectiveFilters, selectionSnapshotId: null, dataFingerprint: currentReport.dataFingerprint,
      } : view,
      mode: "live",
      report: currentReport,
      originalFingerprint: scopeNarrowed ? currentReport.dataFingerprint : view.dataFingerprint,
      currentFingerprint: currentReport.dataFingerprint,
      dataChangedSinceSnapshot: false,
      changeSummary: [],
      restrictedByAuthorization: scopeNarrowed,
    };
  }

  if (!row.frozenSnapshotJson) {
    throw new ServiceError(`快照视图缺少冻结数据: ${view.id}`, 409);
  }
  const parsedFrozen = safeParseJson<AnyStampedReport | null>(row.frozenSnapshotJson, null);
  if (!parsedFrozen || parsedFrozen.reportKind !== view.reportKind || parsedFrozen.stamp?.reportKind !== view.reportKind) {
    throw new ServiceError(`快照视图数据损坏: ${view.id}`, 409);
  }

  const currentReport = await runFixedReportByKind(view.reportKind, effectiveFilters);
  const originalFingerprint = parsedFrozen.dataFingerprint;
  const currentFingerprint = currentReport.dataFingerprint;
  const dataChangedSinceSnapshot = currentFingerprint !== originalFingerprint;

  return {
    view,
    mode: "snapshot",
    report: parsedFrozen,
    originalFingerprint,
    currentFingerprint,
    dataChangedSinceSnapshot,
    changeSummary: buildViewChangeSummary(parsedFrozen, currentReport, dataChangedSinceSnapshot),
    restrictedByAuthorization: false,
  };
}

export async function deleteSavedReportView(viewId: string): Promise<{ deleted: true; id: string }> {
  const existing = await prisma.savedReportView.findUnique({
    where: { id: viewId.trim() },
    select: { id: true },
  });
  if (!existing) {
    throw new ServiceError(`收藏视图不存在: ${viewId}`, 404);
  }
  await prisma.savedReportView.delete({ where: { id: existing.id } });
  return { deleted: true, id: existing.id };
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function extractReportTable(report: AnyStampedReport): { headers: string[]; rows: Array<Array<string | number>> } {
  switch (report.reportKind) {
    case "question_matrix": {
      const headers = ["学生", "学号", "班级", "课次", ...report.columns.map((c) => c.appearancesSummary[0]?.questionNo ?? c.questionId)];
      const rows = report.rows.map((r) => [
        r.studentName,
        r.studentCode,
        r.className ?? "未分班",
        r.sessionCode ?? "无课次",
        ...report.columns.map((c) => {
          const cell = r.cells[c.questionId];
          if (!cell) return "-";
          if (cell.submissionStatus === "not_collected") return "未采集";
          if (cell.submissionStatus === "submitted" && cell.outcome === "ungraded") return "未评分";
          return cell.classification;
        }),
      ]);
      return { headers, rows };
    }
    case "student_longitudinal": {
      const headers = ["学生", "学号", "班级", "已布置", "已交", "独立答对", "提示后答对", "提示仍错", "独立答错", "未交", "未评分", "未知独立性", "按已交独立答对率", "按已布置独立答对率"];
      const rows = report.students.map((s) => [
        s.studentName,
        s.studentCode,
        s.className ?? "未分班",
        s.assignedCount,
        s.submittedCount,
        s.independentCorrectCount,
        s.promptedCorrectCount,
        s.promptedWrongCount,
        s.independentWrongCount,
        s.missingCount,
        s.ungradedCount,
        s.unknownAssistCount,
        s.independentCorrectRateBySubmitted.display,
        s.independentCorrectRateByAssigned.display,
      ]);
      return { headers, rows };
    }
    case "class_capability_comparison": {
      const headers = ["班级", "学生数", "题数", "已交", "已布置", "独立答对", "提示后答对", "未交", "按已交独立答对率", "按已布置独立答对率", "可比性说明"];
      const rows = report.classes.map((c) => [
        c.className,
        c.studentCount,
        c.questionCount,
        c.submittedCount,
        c.assignedCount,
        c.independentCorrectCount,
        c.promptedCorrectCount,
        c.missingCount,
        c.independentCorrectRateBySubmitted.display,
        c.independentCorrectRateByAssigned.display,
        report.comparabilityNotice,
      ]);
      return { headers, rows };
    }
    case "observation_coverage": {
      const headers = ["学生", "学号", "班级", "沟通观察数", "课堂事件数", "元素卡数", "总记录数", "已覆盖", "最近观察时间"];
      const rows = report.students.map((s) => [
        s.studentName,
        s.studentCode,
        s.className ?? "未分班",
        s.observationCount,
        s.classroomEventCount,
        s.cardEventCount,
        s.totalTouchCount,
        s.isObserved ? "是" : "否",
        s.lastObservedAt ?? "",
      ]);
      return { headers, rows };
    }
    case "question_usage_history": {
      const headers = ["题目ID", "题干摘要", "使用史状态", "实际使用次数", "备选清单数(非实际使用)", "已交作答学生数"];
      const rows = report.questions.map((q) => [
        q.questionId,
        (q.stemText ?? "").slice(0, 60),
        q.usageHistoryLabel,
        q.actualUsageCount,
        q.shortlistCount,
        q.responseStudentCount,
      ]);
      return { headers, rows };
    }
  }
}

export async function exportStampedReport(rawInput: ExportStampedReportInput, authorization?: ReportAuthorization): Promise<{
  format: "csv" | "markdown" | "json";
  filename: string;
  mimeType: string;
  content: string;
  stamp: ReportStampDto;
}> {
  const input = ExportStampedReportInputSchema.parse(rawInput);

  let report: AnyStampedReport;
  if (input.viewId) {
    const resolved = await resolveSavedReportView(input.viewId, authorization, input.reportKind);
    report = resolved.report;
  } else {
    if (authorization?.authorizedStudentIds || authorization?.authorizedClassIds) {
      throw new ServiceError("受限授权下请通过实时学生纵向收藏视图导出", 403);
    }
    report = await runFixedReportByKind(input.reportKind, input.filters);
  }

  const stamp = report.stamp;
  const datePart = stamp.generatedAt.slice(0, 10);
  const baseName = `${stamp.reportKind}-${datePart}`;

  if (input.format === "json") {
    return {
      format: "json",
      filename: `${baseName}.json`,
      mimeType: "application/json; charset=utf-8",
      content: JSON.stringify({ stamp, report }, null, 2),
      stamp,
    };
  }

  const table = extractReportTable(report);
  const missingText = `missingCount=${stamp.missingSummary.missingCount}, ungradedCount=${stamp.missingSummary.ungradedCount}, unknownPromptCount=${stamp.missingSummary.unknownPromptCount}, notCollectedCount=${stamp.missingSummary.notCollectedCount}`;
  const sampleText = `students=${stamp.sampleSize.students}, questions=${stamp.sampleSize.questions}, records=${stamp.sampleSize.records}`;

  if (input.format === "markdown") {
    const headerRow = `| ${table.headers.join(" | ")} |`;
    const sepRow = `| ${table.headers.map(() => "---").join(" | ")} |`;
    const bodyRows = table.rows.map((r) => `| ${r.map((cell) => String(cell).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`);
    const lines = [
      `# ${stamp.title}`,
      "",
      "## 统计口径与数据印章 (Statistical Stamp)",
      `- reportKind: \`${stamp.reportKind}\``,
      `- scopeDescription: ${stamp.scopeDescription}`,
      `- timeRange: ${stamp.timeRange.dateFrom ?? "不限"} ~ ${stamp.timeRange.dateTo ?? "不限"}`,
      `- sampleSize: ${sampleText}`,
      `- denominatorMode: \`${stamp.denominatorMode}\``,
      `- denominatorFormula: ${stamp.denominatorFormula}`,
      `- missingSummary: ${missingText}`,
      `- dataFingerprint: \`${stamp.dataFingerprint}\``,
      `- viewMode: \`${stamp.viewMode}\``,
      `- snapshotTakenAt: ${stamp.snapshotTakenAt ?? "无（实时视图）"}`,
      `- generatedAt: ${stamp.generatedAt}`,
      "",
      "## 报表明细",
      headerRow,
      sepRow,
      ...bodyRows,
    ];
    return {
      format: "markdown",
      filename: `${baseName}.md`,
      mimeType: "text/markdown; charset=utf-8",
      content: lines.join("\n"),
      stamp,
    };
  }

  const stampHeaderLines = [
    `# title: ${stamp.title}`,
    `# reportKind: ${stamp.reportKind}`,
    `# scopeDescription: ${stamp.scopeDescription}`,
    `# timeRange: ${stamp.timeRange.dateFrom ?? ""}..${stamp.timeRange.dateTo ?? ""}`,
    `# sampleSize: ${sampleText}`,
    `# denominatorMode: ${stamp.denominatorMode}`,
    `# denominatorFormula: ${stamp.denominatorFormula}`,
    `# missingSummary: ${missingText}`,
    `# dataFingerprint: ${stamp.dataFingerprint}`,
    `# viewMode: ${stamp.viewMode}`,
    `# snapshotTakenAt: ${stamp.snapshotTakenAt ?? ""}`,
    `# generatedAt: ${stamp.generatedAt}`,
  ];
  const csvRows = [
    table.headers.map(escapeCsvCell).join(","),
    ...table.rows.map((r) => r.map(escapeCsvCell).join(",")),
  ];
  return {
    format: "csv",
    filename: `${baseName}.csv`,
    mimeType: "text/csv; charset=utf-8",
    content: `${stampHeaderLines.join("\n")}\n${csvRows.join("\n")}`,
    stamp,
  };
}
