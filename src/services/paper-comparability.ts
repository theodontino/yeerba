import {
  PaperComparabilityInputSchema,
  type ComparabilityVerdict,
  type PaperComparabilityInput,
  type PaperComparabilityResultDto,
} from "@/lib/contracts/student-profile-analytics";
import { prisma } from "@/lib/prisma";
import { ServiceError } from "@/services/service-error";
import {
  isKnowledgeOrCapabilityDimension,
  normalizeTextKey,
} from "./student-profile-metrics";

interface ResolvedPaperQuestion {
  versionId: string | null;
  questionId: string;
  level: string;
  maxScore: number | null;
  tags: string[];
}

interface ResolvedPaperSide {
  complete: boolean;
  materialId: string | null;
  sessionId: string | null;
  questions: ResolvedPaperQuestion[];
}

async function resolvePaperSide(side: {
  materialId?: string;
  sessionId?: string;
  questionIds?: string[];
}): Promise<ResolvedPaperSide> {
  const filterSet = side.questionIds ? new Set(side.questionIds) : null;
  const requested = filterSet ? { questionId: { in: [...filterSet] } } : {};
  const annotations = { where: { isActive: true } };
  const questions = new Map<string, ResolvedPaperQuestion>();
  const materials = new Set<string>();
  let complete = true;
  if (side.materialId) materials.add(side.materialId);

  if (side.sessionId) {
    const session = await prisma.classSession.findUnique({
      where: { id: side.sessionId },
      select: {
        id: true,
        semester: { select: { deletedAt: true } },
        class: { select: { deletedAt: true } },
      },
    });
    if (!session) {
      throw new ServiceError(`课次不存在: ${side.sessionId}`, 404);
    }
    if (session.semester.deletedAt || session.class?.deletedAt) {
      throw new ServiceError(`课次位于回收站，当前不可用: ${side.sessionId}`, 409);
    }

    const where = { sessionId: side.sessionId, ...requested };
    const [responses, usages] = await Promise.all([
      prisma.studentQuestionResponse.findMany({
        where: { ...where, submissionStatus: { not: "not_assigned" } },
        include: { question: { include: { annotations } }, sourceAppearance: true },
      }),
      prisma.questionUsageRecord.findMany({
        where,
        include: { question: { include: { annotations } } },
      }),
    ]);
    for (const r of responses) {
      const source = r.sourceAppearance;
      if (!source || source.questionId !== r.questionId) complete = false;
      if (source) materials.add(source.materialId);
      const maxScore = r.maxScore ?? source?.maxScore ?? null;
      const prior = questions.get(r.questionId);
      if (prior) {
        if (prior.versionId !== r.questionVersionId) prior.versionId = null;
        if (prior.maxScore !== maxScore) prior.maxScore = null;
      } else {
        questions.set(r.questionId, {
          questionId: r.questionId, versionId: r.questionVersionId, maxScore,
          level: r.question.level,
          tags: r.question.annotations
            .filter(a => (!a.questionVersionId || a.questionVersionId === r.questionVersionId) && isKnowledgeOrCapabilityDimension(a.dimension))
            .map(a => normalizeTextKey(a.tag)).filter(Boolean),
        });
      }
    }
    for (const u of usages) {
      const prior = questions.get(u.questionId);
      if (prior) {
        if (prior.versionId !== u.questionVersionId) prior.versionId = null;
      } else {
        complete = false;
        questions.set(u.questionId, {
          questionId: u.questionId, versionId: u.questionVersionId, maxScore: null,
          level: u.question.level,
          tags: u.question.annotations.filter(a => isKnowledgeOrCapabilityDimension(a.dimension))
            .map(a => normalizeTextKey(a.tag)).filter(Boolean),
        });
      }
    }
  }

  const materialId = materials.size === 1 ? [...materials][0] : null;
  if (materialId) {
    const material = await prisma.sourceMaterial.findUnique({
      where: { id: materialId },
      select: {
        appearances: { include: { question: { include: {
          annotations, versions: { select: { id: true }, take: 2 },
        } } } },
        paperIntakeBatches: { where: { status: { in: ["open", "split_partial"] } }, select: { id: true }, take: 1 },
        captureDrafts: { where: { status: "needs_manual_region" }, select: { id: true }, take: 1 },
      },
    });
    if (!material) throw new ServiceError(`试卷来源材料不存在: ${materialId}`, 404);
    if (material.captureDrafts.length || material.paperIntakeBatches.length) complete = false;
    const seen = new Set<string>();
    for (const app of material.appearances) {
      if (seen.has(app.questionId)) complete = false;
      seen.add(app.questionId);
      if (side.sessionId || (filterSet && !filterSet.has(app.questionId))) continue;
      const q = app.question;
      // Appearances have no immutable version pointer. Never substitute the latest revision.
      const versionId = q.versions.length === 1 ? q.versions[0].id : null;
      questions.set(q.id, {
        questionId: q.id, versionId, level: q.level, maxScore: app.maxScore,
        tags: q.annotations.filter(a => (!a.questionVersionId || a.questionVersionId === versionId) && isKnowledgeOrCapabilityDimension(a.dimension))
          .map(a => normalizeTextKey(a.tag)).filter(Boolean),
      });
    }
    if (seen.size !== questions.size || [...seen].some(id => !questions.has(id))) complete = false;
  } else {
    complete = false;
    if (!side.sessionId && filterSet) {
      const rows = await prisma.question.findMany({
        where: { id: { in: [...filterSet] } }, include: { annotations },
      });
      for (const q of rows) {
        questions.set(q.id, {
          questionId: q.id, versionId: null, level: q.level, maxScore: null,
          tags: q.annotations.filter(a => isKnowledgeOrCapabilityDimension(a.dimension))
            .map(a => normalizeTextKey(a.tag)).filter(Boolean),
        });
      }
    }
  }
  if (filterSet && filterSet.size !== questions.size) complete = false;
  return { complete, materialId, sessionId: side.sessionId ?? null, questions: [...questions.values()] };
}

function countLevels(questions: ResolvedPaperQuestion[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const q of questions) {
    counts[q.level] = (counts[q.level] ?? 0) + 1;
  }
  return counts;
}

function sumMaxScores(questions: ResolvedPaperQuestion[]): number | null {
  if (!questions.length) return null;
  let total = 0;
  for (const q of questions) {
    if (q.maxScore === null || !Number.isFinite(q.maxScore) || q.maxScore <= 0) return null;
    total += q.maxScore;
  }
  return Math.round(total * 100) / 100;
}

export async function evaluatePaperComparability(
  rawInput: PaperComparabilityInput,
): Promise<PaperComparabilityResultDto> {
  const input = PaperComparabilityInputSchema.parse(rawInput);
  const [sideA, sideB] = await Promise.all([
    resolvePaperSide({
      materialId: input.materialAId,
      sessionId: input.sessionAId,
      questionIds: input.questionIdsA,
    }),
    resolvePaperSide({
      materialId: input.materialBId,
      sessionId: input.sessionBId,
      questionIds: input.questionIdsB,
    }),
  ]);

  const qSetA = new Set(sideA.questions.map((q) => q.questionId));
  const qSetB = new Set(sideB.questions.map((q) => q.questionId));
  let overlapQuestionCount = 0;
  for (const qId of qSetA) {
    if (qSetB.has(qId)) overlapQuestionCount += 1;
  }
  const questionUnionCount = new Set([...qSetA, ...qSetB]).size;
  const questionJaccard = questionUnionCount > 0 ? overlapQuestionCount / questionUnionCount : 0;

  const tagsA = new Set(sideA.questions.flatMap((q) => q.tags));
  const tagsB = new Set(sideB.questions.flatMap((q) => q.tags));
  let sharedTagCount = 0;
  for (const t of tagsA) {
    if (tagsB.has(t)) sharedTagCount += 1;
  }
  const tagUnionCount = new Set([...tagsA, ...tagsB]).size;

  const sameQuestionSet = qSetA.size > 0 && qSetA.size === qSetB.size && overlapQuestionCount === qSetA.size;
  const knowledgeOverlapRatio = tagUnionCount > 0
    ? Math.round((sharedTagCount / tagUnionCount) * 1000) / 1000
    : sameQuestionSet
      ? 1
      : Math.round(questionJaccard * 1000) / 1000;

  const maxScoreA = sumMaxScores(sideA.questions);
  const maxScoreB = sumMaxScores(sideB.questions);
  let maxScoreDeltaRatio: number | null = null;
  if (maxScoreA !== null && maxScoreB !== null) {
    const denom = Math.max(maxScoreA, maxScoreB);
    maxScoreDeltaRatio = denom > 0
      ? Math.round((Math.abs(maxScoreA - maxScoreB) / denom) * 1000) / 1000
      : (maxScoreA === maxScoreB ? 0 : 1);
  }

  // Question.level is curriculum metadata, never a difficulty measurement.
  const levelsA = countLevels(sideA.questions);
  const levelsB = countLevels(sideB.questions);

  const reasons: string[] = [];
  let comparable: ComparabilityVerdict;

  const other = new Map(sideB.questions.map(q => [q.questionId, q]));
  const sameVersions = sideA.questions.every(q => q.versionId && q.versionId === other.get(q.questionId)?.versionId);
  const sameMaxScore = maxScoreA !== null && maxScoreB !== null
    && sideA.questions.every(q => q.maxScore === other.get(q.questionId)?.maxScore);
  if (!sideA.complete || !sideB.complete) reasons.push("材料覆盖不完整或无法确认，不能推断整卷可比");
  if (sameQuestionSet && !sameVersions) reasons.push("题目版本不同或缺少版本证据");
  if (maxScoreA === null || maxScoreB === null) reasons.push("部分题目满分缺失或评分口径冲突");
  else if (sameQuestionSet && !sameMaxScore) reasons.push("逐题满分不同，评分口径不一致");
  const pctKnowledge = Math.round(knowledgeOverlapRatio * 100);

  if (qSetA.size === 0 || qSetB.size === 0) {
    comparable = "not_comparable";
    reasons.push("对比范围缺少已入库题目，无法建立同题对比");
  } else if (sideA.complete && sideB.complete && sameQuestionSet && sameVersions && sameMaxScore && knowledgeOverlapRatio >= 0.8) {
    comparable = "direct";
    reasons.push("同卷或同题集，满分与能力范围一致，可直接横向/纵向对比");
  } else if (
    overlapQuestionCount === 0
    || knowledgeOverlapRatio < 0.35
    || (maxScoreDeltaRatio !== null && maxScoreDeltaRatio > 0.25)
  ) {
    comparable = "not_comparable";
    if (overlapQuestionCount === 0) {
      reasons.push(`两份试卷无共同原题（知识点重合度仅 ${pctKnowledge}%）`);
    } else if (knowledgeOverlapRatio < 0.35) {
      reasons.push(`知识点与能力标签重合度仅 ${pctKnowledge}%（低于 35% 阈值）`);
    }
    if (maxScoreDeltaRatio !== null && maxScoreDeltaRatio > 0.25) {
      reasons.push(`满分不一致（A 卷 ${maxScoreA} 分 vs B 卷 ${maxScoreB} 分），不能直接比较原始得分`);
    }
  } else {
    comparable = "partial";
    reasons.push(`仅支持共同题趋势分析（共同题 ${overlapQuestionCount} 题，A 卷 ${qSetA.size} 题 / B 卷 ${qSetB.size} 题，知识点重合度 ${pctKnowledge}%）`);
    if (maxScoreDeltaRatio !== null && maxScoreDeltaRatio > 0) {
      reasons.push(`满分存在差异（A 卷 ${maxScoreA} 分 vs B 卷 ${maxScoreB} 分），建议结合同题正确率对比`);
    }
  }

  return {
    comparable,
    reasons,
    metrics: {
      overlapQuestionCount,
      totalQuestionsA: qSetA.size,
      totalQuestionsB: qSetB.size,
      knowledgeOverlapRatio,
      maxScoreA,
      maxScoreB,
      maxScoreDeltaRatio,
      levelsA,
      levelsB,
    },
  };
}
