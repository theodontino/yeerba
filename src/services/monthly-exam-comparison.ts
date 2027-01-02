import {
  MonthlyExamComparisonInputSchema,
  type ComparabilityVerdict,
  type MonthlyExamComparisonInput,
  type PaperComparabilityInput,
  type PaperComparabilityResultDto,
} from "@/lib/contracts/student-profile-analytics";
import { type PromptEntry, type ResponseClassification } from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { isIndependentCorrect, isSubmittedResponse, isAssignedResponse } from "@/lib/question-bank/classification";
import { buildQuestionResponseMatrix, type MatrixCell, type RateMetric } from "@/services/question-matrix-service";
import { ServiceError } from "@/services/service-error";
import {
  type LinkedObservationSummary,
  emptyClassificationCounts,
  makeRate,
  ERROR_AND_PROMPTED_CLASSIFICATIONS,
  isKnowledgeOrCapabilityDimension,
} from "./student-profile-metrics";
import {
  evaluatePaperComparability,
} from "./paper-comparability";

export interface MonthlyClassSummary {
  classId: string | null;
  className: string;
  studentCount: number;
  submittedCount: number;
  assignedCount: number;
  independentCorrectCount: number;
  independentCorrectRateBySubmitted: RateMetric;
  independentCorrectRateByAssigned: RateMetric;
  promptedCorrectCount: number;
  errorCount: number;
  missingCount: number;
  classificationCounts: Record<ResponseClassification, number>;
}

export interface QuestionCrossClassBreakdown {
  classId: string | null;
  className: string;
  submittedCount: number;
  assignedCount: number;
  independentCorrectCount: number;
  independentCorrectRateBySubmitted: RateMetric;
  independentCorrectRateByAssigned: RateMetric;
  promptedCorrectCount: number;
  errorCount: number;
}

export interface QuestionCrossClassRow {
  questionId: string;
  level: string;
  stemText: string | null;
  appearancesSummary: Array<{
    materialId: string;
    materialTitle: string;
    questionNo: string;
    pageStart: number | null;
    pageEnd: number | null;
  }>;
  activeTags: Array<{ id: string; dimension: string; tag: string }>;
  overallStats: {
    submittedCount: number;
    assignedCount: number;
    independentCorrectCount: number;
    independentCorrectRateBySubmitted: RateMetric;
    independentCorrectRateByAssigned: RateMetric;
    classificationCounts: Record<ResponseClassification, number>;
  };
  byClass: QuestionCrossClassBreakdown[];
}

export interface CrossClassErrorDrillDownItem {
  responseId: string;
  studentId: string;
  studentName: string;
  studentCode: string;
  classId: string | null;
  className: string;
  sessionId: string | null;
  questionId: string;
  occurredAt: string | null;
  initialAnswerText: string | null;
  prompts: PromptEntry[];
  teacherComment: string | null;
  linkedObservations: LinkedObservationSummary[];
}

export interface CrossClassErrorBucket {
  dimension: string;
  tag: string;
  classification: ResponseClassification;
  count: number;
  responseIds: string[];
  drillDownItems: CrossClassErrorDrillDownItem[];
}

export interface MonthlyExamComparisonResult {
  filters: {
    semesterId?: string;
    classIds: string[];
    sessionIds: string[];
    questionIds: string[];
    materialId?: string;
  };
  classSummaries: MonthlyClassSummary[];
  questionCrossClassRows: QuestionCrossClassRow[];
  errorDistribution: CrossClassErrorBucket[];
  comparability: {
    verdict: ComparabilityVerdict;
    reasons: string[];
    pairs: Array<{
      classAId: string | null;
      classAName: string;
      classBId: string | null;
      classBName: string;
      result: PaperComparabilityResultDto;
    }>;
  };
  matrixSummary: Awaited<ReturnType<typeof buildQuestionResponseMatrix>>["summary"];
}

function worstVerdict(a: ComparabilityVerdict, b: ComparabilityVerdict): ComparabilityVerdict {
  if (a === "not_comparable" || b === "not_comparable") return "not_comparable";
  if (a === "partial" || b === "partial") return "partial";
  return "direct";
}

export async function compareMonthlyExamAcrossClasses(
  rawInput: MonthlyExamComparisonInput = {},
): Promise<MonthlyExamComparisonResult> {
  const input = MonthlyExamComparisonInputSchema.parse(rawInput);

  let effectiveQuestionIds = input.questionIds?.length
    ? Array.from(new Set(input.questionIds))
    : undefined;

  if (input.materialId && (!effectiveQuestionIds || effectiveQuestionIds.length === 0)) {
    const material = await prisma.sourceMaterial.findUnique({
      where: { id: input.materialId },
      select: { id: true },
    });
    if (!material) {
      throw new ServiceError(`试卷来源材料不存在: ${input.materialId}`, 404);
    }
    const appearances = await prisma.questionSourceAppearance.findMany({
      where: { materialId: input.materialId },
      select: { questionId: true },
      orderBy: [{ createdAt: "asc" }, { questionNo: "asc" }],
    });
    effectiveQuestionIds = Array.from(new Set(appearances.map((a) => a.questionId)));
  }

  const matrix = await buildQuestionResponseMatrix({
    semesterId: input.semesterId,
    classIds: input.classIds,
    sessionIds: input.sessionIds,
    questionIds: effectiveQuestionIds,
  });

  const orderedQuestionIds = matrix.columns.map((c) => c.questionId);
  const studentIds = Array.from(new Set(matrix.rows.map((r) => r.studentId)));

  const [annotationsRaw, observationsRaw] = await Promise.all([
    orderedQuestionIds.length > 0
      ? prisma.questionAnnotation.findMany({
          where: { questionId: { in: orderedQuestionIds }, isActive: true },
          select: { id: true, questionId: true, dimension: true, tag: true },
          orderBy: { createdAt: "asc" },
        })
      : [],
    studentIds.length > 0
      ? prisma.teacherObservation.findMany({
          where: { studentId: { in: studentIds } },
          include: {
            sources: {
              include: {
                communication: {
                  select: {
                    sessionId: true,
                    occurredAt: true,
                    session: {
                      select: {
                        date: true,
                        semesterId: true,
                        semester: { select: { deletedAt: true } },
                        class: { select: { deletedAt: true } },
                      },
                    },
                  },
                },
                relatedSession: {
                  select: {
                    date: true,
                    semester: { select: { deletedAt: true } },
                    class: { select: { deletedAt: true } },
                  },
                },
              },
            },
          },
          orderBy: [{ lastDetectedAt: "desc" }, { id: "desc" }],
        })
      : [],
  ]);

  const annotationsByQuestion = new Map<string, Array<{ id: string; dimension: string; tag: string }>>();
  for (const ann of annotationsRaw) {
    const list = annotationsByQuestion.get(ann.questionId) ?? [];
    list.push({ id: ann.id, dimension: ann.dimension, tag: ann.tag });
    annotationsByQuestion.set(ann.questionId, list);
  }

  const observationsByStudent = new Map<string, Array<{
    summary: LinkedObservationSummary;
    sessionIds: Set<string>;
    dates: Set<string>;
  }>>();
  for (const obs of observationsRaw) {
    const validSources = obs.sources.filter((src) => {
      const s = src.communication.session;
      if (s.semester.deletedAt || s.class?.deletedAt) return false;
      if (input.semesterId && s.semesterId !== input.semesterId) return false;
      return true;
    });
    if (obs.sources.length > 0 && validSources.length === 0) continue;

    const sessionIds = new Set<string>();
    const dates = new Set<string>();
    for (const src of validSources) {
      sessionIds.add(src.communication.sessionId);
      if (src.relatedSessionId) sessionIds.add(src.relatedSessionId);
      if (src.communication.occurredAt) dates.add(src.communication.occurredAt.slice(0, 10));
      if (src.communication.session.date) dates.add(src.communication.session.date.slice(0, 10));
      if (src.relatedSession?.date) dates.add(src.relatedSession.date.slice(0, 10));
    }
    const list = observationsByStudent.get(obs.studentId) ?? [];
    list.push({
      summary: {
        id: obs.id,
        kind: obs.kind,
        topic: obs.topic,
        title: obs.title,
        evidenceSummary: obs.evidenceSummary,
        status: obs.status,
        lastDetectedAt: obs.lastDetectedAt.toISOString(),
      },
      sessionIds,
      dates,
    });
    observationsByStudent.set(obs.studentId, list);
  }

  function matchStudentObservations(studentId: string, sessionId: string | null, occurredAt: string | null): LinkedObservationSummary[] {
    const candidates = observationsByStudent.get(studentId) ?? [];
    const datePrefix = occurredAt ? occurredAt.slice(0, 10) : null;
    return candidates
      .filter((c) => {
        if (sessionId && c.sessionIds.has(sessionId)) return true;
        if (datePrefix && c.dates.has(datePrefix)) return true;
        return c.sessionIds.size === 0 && c.dates.size === 0;
      })
      .map((c) => c.summary);
  }

  const classMap = new Map<string, {
    classId: string | null;
    className: string;
    students: Set<string>;
    submittedCount: number;
    assignedCount: number;
    independentCorrectCount: number;
    promptedCorrectCount: number;
    errorCount: number;
    missingCount: number;
    classificationCounts: Record<ResponseClassification, number>;
    sessionIds: Set<string>;
    questionIds: Set<string>;
  }>();

  for (const row of matrix.rows) {
    const cKey = row.classId ?? "__unassigned__";
    const cEntry = classMap.get(cKey) ?? {
      classId: row.classId,
      className: row.className ?? "未分班",
      students: new Set<string>(),
      submittedCount: 0,
      assignedCount: 0,
      independentCorrectCount: 0,
      promptedCorrectCount: 0,
      errorCount: 0,
      missingCount: 0,
      classificationCounts: emptyClassificationCounts(),
      sessionIds: new Set<string>(),
      questionIds: new Set<string>(),
    };
    cEntry.students.add(row.studentId);
    if (row.sessionId) cEntry.sessionIds.add(row.sessionId);

    for (const qId of orderedQuestionIds) {
      const cell = row.cells[qId];
      if (!cell || cell.submissionStatus === "not_collected") continue;
      cEntry.questionIds.add(qId);
      if (cell.sessionId) cEntry.sessionIds.add(cell.sessionId);
      const subStatus = cell.submissionStatus;
      if (isSubmittedResponse(subStatus)) cEntry.submittedCount += 1;
      if (isAssignedResponse(subStatus)) cEntry.assignedCount += 1;
      if (isIndependentCorrect(cell.classification)) cEntry.independentCorrectCount += 1;
      if (cell.classification === "prompted_correct") cEntry.promptedCorrectCount += 1;
      if (cell.classification === "independent_wrong" || cell.classification === "prompted_wrong") {
        cEntry.errorCount += 1;
      }
      if (cell.classification === "missing") cEntry.missingCount += 1;
      if (subStatus !== "not_assigned" && !(subStatus === "submitted" && cell.outcome === "ungraded")) {
        cEntry.classificationCounts[cell.classification] += 1;
      }
    }
    classMap.set(cKey, cEntry);
  }

  const classEntries = Array.from(classMap.values()).sort((a, b) =>
    a.className.localeCompare(b.className),
  );

  const classSummaries: MonthlyClassSummary[] = classEntries.map((c) => ({
    classId: c.classId,
    className: c.className,
    studentCount: c.students.size,
    submittedCount: c.submittedCount,
    assignedCount: c.assignedCount,
    independentCorrectCount: c.independentCorrectCount,
    independentCorrectRateBySubmitted: makeRate(c.independentCorrectCount, c.submittedCount),
    independentCorrectRateByAssigned: makeRate(c.independentCorrectCount, c.assignedCount),
    promptedCorrectCount: c.promptedCorrectCount,
    errorCount: c.errorCount,
    missingCount: c.missingCount,
    classificationCounts: c.classificationCounts,
  }));

  const questionCrossClassRows: QuestionCrossClassRow[] = matrix.columns.map((col) => {
    const byClass: QuestionCrossClassBreakdown[] = classEntries.map((c) => {
      let submittedCount = 0;
      let assignedCount = 0;
      let independentCorrectCount = 0;
      let promptedCorrectCount = 0;
      let errorCount = 0;
      for (const row of matrix.rows) {
        if ((row.classId ?? "__unassigned__") !== (c.classId ?? "__unassigned__")) continue;
        const cell: MatrixCell | undefined = row.cells[col.questionId];
        if (!cell || cell.submissionStatus === "not_collected") continue;
        if (isSubmittedResponse(cell.submissionStatus)) submittedCount += 1;
        if (isAssignedResponse(cell.submissionStatus)) assignedCount += 1;
        if (isIndependentCorrect(cell.classification)) independentCorrectCount += 1;
        if (cell.classification === "prompted_correct") promptedCorrectCount += 1;
        if (cell.classification === "independent_wrong" || cell.classification === "prompted_wrong") {
          errorCount += 1;
        }
      }
      return {
        classId: c.classId,
        className: c.className,
        submittedCount,
        assignedCount,
        independentCorrectCount,
        independentCorrectRateBySubmitted: makeRate(independentCorrectCount, submittedCount),
        independentCorrectRateByAssigned: makeRate(independentCorrectCount, assignedCount),
        promptedCorrectCount,
        errorCount,
      };
    });

    return {
      questionId: col.questionId,
      level: col.level,
      stemText: col.stemText,
      appearancesSummary: col.appearancesSummary,
      activeTags: annotationsByQuestion.get(col.questionId) ?? [],
      overallStats: col.questionStats,
      byClass,
    };
  });

  const errorMap = new Map<string, CrossClassErrorBucket>();
  for (const row of matrix.rows) {
    for (const qId of orderedQuestionIds) {
      const cell = row.cells[qId];
      if (!cell || !cell.responseId) continue;
      if (!ERROR_AND_PROMPTED_CLASSIFICATIONS.has(cell.classification)) continue;

      const allTags = annotationsByQuestion.get(qId) ?? [];
      const kcTags = allTags.filter((t) => isKnowledgeOrCapabilityDimension(t.dimension));
      const bucketTags = kcTags.length > 0
        ? kcTags.map((t) => ({ dimension: t.dimension, tag: t.tag }))
        : [{ dimension: "knowledge_point", tag: "未标注知识点" }];
      const linkedObservations = matchStudentObservations(row.studentId, cell.sessionId, cell.occurredAt);

      for (const bt of bucketTags) {
        const key = `${bt.dimension}\0${bt.tag}\0${cell.classification}`;
        const bucket = errorMap.get(key) ?? {
          dimension: bt.dimension,
          tag: bt.tag,
          classification: cell.classification,
          count: 0,
          responseIds: [],
          drillDownItems: [],
        };
        if (!bucket.responseIds.includes(cell.responseId)) {
          bucket.count += 1;
          bucket.responseIds.push(cell.responseId);
          bucket.drillDownItems.push({
            responseId: cell.responseId,
            studentId: row.studentId,
            studentName: row.studentName,
            studentCode: row.studentCode,
            classId: row.classId,
            className: row.className ?? "未分班",
            sessionId: cell.sessionId,
            questionId: qId,
            occurredAt: cell.occurredAt,
            initialAnswerText: cell.originalLayer.initialAnswerText,
            prompts: cell.originalLayer.prompts,
            teacherComment: cell.teacherLayer.teacherComment,
            linkedObservations,
          });
        }
        errorMap.set(key, bucket);
      }
    }
  }

  const errorDistribution = Array.from(errorMap.values()).sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag) || a.classification.localeCompare(b.classification),
  );

  // Automatic comparability check across participating classes
  let overallVerdict: ComparabilityVerdict = "direct";
  const allReasons = new Set<string>();
  const pairs: MonthlyExamComparisonResult["comparability"]["pairs"] = [];

  if (classEntries.length >= 2) {
    const base = classEntries[0];
    const baseSessionId = base.sessionIds.size === 1 ? Array.from(base.sessionIds)[0] : undefined;
    for (let i = 1; i < classEntries.length; i += 1) {
      const other = classEntries[i];
      const otherSessionId = other.sessionIds.size === 1 ? Array.from(other.sessionIds)[0] : undefined;
      const compInput: PaperComparabilityInput = baseSessionId && otherSessionId
        ? { sessionAId: baseSessionId, sessionBId: otherSessionId,
            materialAId: input.materialId, materialBId: input.materialId,
            questionIdsA: [...base.questionIds], questionIdsB: [...other.questionIds] }
        : {
            questionIdsA: Array.from(base.questionIds),
            questionIdsB: Array.from(other.questionIds),
          };
      const result = await evaluatePaperComparability(compInput);
      overallVerdict = worstVerdict(overallVerdict, result.comparable);
      for (const r of result.reasons) allReasons.add(r);
      pairs.push({
        classAId: base.classId,
        classAName: base.className,
        classBId: other.classId,
        classBName: other.className,
        result,
      });
    }
  } else if (orderedQuestionIds.length > 0) {
    overallVerdict = "not_comparable";
    allReasons.add("缺少第二个班级，仅可分析各题作答率");
  } else {
    overallVerdict = "not_comparable";
    allReasons.add("当前筛选条件下暂无已入库作答记录");
  }

  return {
    filters: {
      semesterId: input.semesterId,
      classIds: matrix.filters.classIds,
      sessionIds: matrix.filters.sessionIds,
      questionIds: orderedQuestionIds,
      materialId: input.materialId,
    },
    classSummaries,
    questionCrossClassRows,
    errorDistribution,
    comparability: {
      verdict: overallVerdict,
      reasons: Array.from(allReasons),
      pairs,
    },
    matrixSummary: matrix.summary,
  };
}
