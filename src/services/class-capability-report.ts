import {
  type CapabilityBucketMetric,
  type ClassCapabilityComparisonReport,
  type ClassCapabilityRow,
  type FixedReportFilters,
} from "@/lib/contracts/fixed-reports";
import { prisma } from "@/lib/prisma";
import {
  normalizeFixedReportFilters,
  fetchCollapsedScopedResponses,
  CAPABILITY_DIMENSIONS,
  type MetricAccumulator,
  createMetricAccumulator,
  addResponseToAccumulator,
  makeRate,
  computeCanonicalFingerprint,
  buildReportStamp,
} from "./fixed-report-scope";

export async function buildClassCapabilityComparisonReport(
  rawFilters?: FixedReportFilters,
): Promise<ClassCapabilityComparisonReport> {
  const filters = normalizeFixedReportFilters(rawFilters);
  const collapsed = await fetchCollapsedScopedResponses(filters);

  const questionIds = Array.from(new Set(collapsed.map((c) => c.row.questionId)));
  const annotations = questionIds.length > 0
    ? await prisma.questionAnnotation.findMany({
      where: {
        questionId: { in: questionIds },
        isActive: true,
        dimension: { in: [...CAPABILITY_DIMENSIONS] },
      },
      select: {
        questionId: true,
        questionVersionId: true,
        dimension: true,
        tag: true,
      },
    })
    : [];

  const classMap = new Map<string, {
    classId: string | null;
    classCode: string | null;
    className: string;
    students: Set<string>;
    questions: Set<string>;
    acc: MetricAccumulator;
    buckets: Map<string, { dimension: string; tag: string; acc: MetricAccumulator }>;
  }>();

  if (filters.classIds.length > 0) {
    const requestedClasses = await prisma.class.findMany({
      where: { id: { in: filters.classIds }, deletedAt: null, semester: { deletedAt: null } },
      select: { id: true, code: true, name: true },
    });
    for (const c of requestedClasses) {
      classMap.set(c.id, {
        classId: c.id,
        classCode: c.code,
        className: c.name ?? c.code,
        students: new Set(),
        questions: new Set(),
        acc: createMetricAccumulator(),
        buckets: new Map(),
      });
    }
  }

  for (const { row } of collapsed) {
    const key = row.classId ?? "__unassigned__";
    let entry = classMap.get(key);
    if (!entry) {
      entry = {
        classId: row.classId,
        classCode: row.class?.code ?? null,
        className: row.class ? (row.class.name ?? row.class.code) : "未分班",
        students: new Set(),
        questions: new Set(),
        acc: createMetricAccumulator(),
        buckets: new Map(),
      };
      classMap.set(key, entry);
    }
    entry.students.add(row.studentId);
    entry.questions.add(row.questionId);
    addResponseToAccumulator(entry.acc, row);

    const matchedAnns = annotations.filter(
      (a) => a.questionId === row.questionId && (!a.questionVersionId || a.questionVersionId === row.questionVersionId),
    );
    const seenDimTag = new Set<string>();
    for (const ann of matchedAnns) {
      const dimKey = `${ann.dimension}::${ann.tag}`;
      if (seenDimTag.has(dimKey)) continue;
      seenDimTag.add(dimKey);
      let bucket = entry.buckets.get(dimKey);
      if (!bucket) {
        bucket = { dimension: ann.dimension, tag: ann.tag, acc: createMetricAccumulator() };
        entry.buckets.set(dimKey, bucket);
      }
      addResponseToAccumulator(bucket.acc, row);
    }
  }

  const classes: ClassCapabilityRow[] = Array.from(classMap.values())
    .map((c) => {
      const dimensionBuckets: CapabilityBucketMetric[] = Array.from(c.buckets.values())
        .map((b) => ({
          dimension: b.dimension,
          tag: b.tag,
          submittedCount: b.acc.submittedCount,
          assignedCount: b.acc.assignedCount,
          independentCorrectCount: b.acc.independentCorrectCount,
          promptedCorrectCount: b.acc.promptedCorrectCount,
          missingCount: b.acc.missingCount,
          ungradedCount: b.acc.ungradedCount,
          unknownAssistCount: b.acc.unknownAssistCount,
          independentCorrectRateBySubmitted: makeRate(b.acc.independentCorrectCount, b.acc.submittedCount),
          independentCorrectRateByAssigned: makeRate(b.acc.independentCorrectCount, b.acc.assignedCount),
        }))
        .sort((a, b) => a.dimension.localeCompare(b.dimension) || a.tag.localeCompare(b.tag));

      return {
        classId: c.classId,
        classCode: c.classCode,
        className: c.className,
        studentCount: c.students.size,
        questionCount: c.questions.size,
        questionIds: Array.from(c.questions).sort(),
        submittedCount: c.acc.submittedCount,
        assignedCount: c.acc.assignedCount,
        independentCorrectCount: c.acc.independentCorrectCount,
        promptedCorrectCount: c.acc.promptedCorrectCount,
        promptedWrongCount: c.acc.promptedWrongCount,
        independentWrongCount: c.acc.independentWrongCount,
        missingCount: c.acc.missingCount,
        ungradedCount: c.acc.ungradedCount,
        unknownAssistCount: c.acc.unknownAssistCount,
        independentCorrectRateBySubmitted: makeRate(c.acc.independentCorrectCount, c.acc.submittedCount),
        independentCorrectRateByAssigned: makeRate(c.acc.independentCorrectCount, c.acc.assignedCount),
        dimensionBuckets,
      };
    })
    .sort((a, b) => a.className.localeCompare(b.className));

  const dimGroups = new Map<string, {
    dimension: string;
    tag: string;
    classBreakdown: Array<CapabilityBucketMetric & { classId: string | null; className: string }>;
  }>();
  for (const cls of classes) {
    for (const bucket of cls.dimensionBuckets) {
      const key = `${bucket.dimension}::${bucket.tag}`;
      const group = dimGroups.get(key) ?? { dimension: bucket.dimension, tag: bucket.tag, classBreakdown: [] };
      group.classBreakdown.push({ ...bucket, classId: cls.classId, className: cls.className });
      dimGroups.set(key, group);
    }
  }
  const capabilityDimensions = Array.from(dimGroups.values())
    .sort((a, b) => a.dimension.localeCompare(b.dimension) || a.tag.localeCompare(b.tag));

  const classesWithQuestions = classes.filter((c) => c.questionIds.length > 0);
  let sharedQuestionIds: string[] = [];
  let allClassesShareExactQuestionSet = false;
  let comparabilityNotice = "当前仅包含单个班级（或无跨班作答数据），不涉及跨班同题集可比性差异。";

  if (classesWithQuestions.length >= 2) {
    const firstSet = new Set(classesWithQuestions[0]!.questionIds);
    sharedQuestionIds = classesWithQuestions[0]!.questionIds.filter((qId) =>
      classesWithQuestions.every((c) => c.questionIds.includes(qId)),
    );
    allClassesShareExactQuestionSet = classesWithQuestions.every(
      (c) => c.questionIds.length === firstSet.size && c.questionIds.every((qId) => firstSet.has(qId)),
    );
    comparabilityNotice = allClassesShareExactQuestionSet
      ? `各对比班级作答了完全相同的题目集合（共 ${sharedQuestionIds.length} 题），尚未核实题目版本、整卷覆盖和评分口径，仅供趋势参考，不可直接排名。`
      : `各对比班级作答题目集合不完全相同（共同题 ${sharedQuestionIds.length} 题），横向对比率仅供趋势参考，请结合各班题集与未交人数解读。`;
  } else if (classesWithQuestions.length === 1) {
    sharedQuestionIds = [...classesWithQuestions[0]!.questionIds];
    allClassesShareExactQuestionSet = true;
  }

  const allStudents = new Set(collapsed.map((c) => c.row.studentId));
  const overall = createMetricAccumulator();
  for (const { row } of collapsed) addResponseToAccumulator(overall, row);

  const dataFingerprint = computeCanonicalFingerprint({
    reportKind: "class_capability_comparison",
    filters,
    classes,
    capabilityDimensions,
    sharedQuestionIds,
    allClassesShareExactQuestionSet,
  });

  return {
    reportKind: "class_capability_comparison",
    filters,
    classes,
    capabilityDimensions,
    sharedQuestionIds,
    allClassesShareExactQuestionSet,
    comparabilityNotice,
    dataFingerprint,
    stamp: buildReportStamp({
      reportKind: "class_capability_comparison",
      filters,
      sampleSize: {
        students: allStudents.size,
        questions: questionIds.length,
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
