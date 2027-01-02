import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { LessonInput } from "@/lib/contracts/lesson-preparation";
import type { QuestionVersionDto } from "@/lib/contracts/question-bank";
import { mapAnnotationDto, mapVersionDto } from "@/lib/question-bank/version-view";
import { prisma } from "@/lib/prisma";
import {
  evaluatePrerequisiteVerification,
  type SemanticAssetInfo,
} from "@/lib/question-bank/semantic-ir";

export type SlotConflict = {
  number: number;
  questionId: string;
  versionId: string;
  reason: string;
};
type PinnedSlotInput = { questionId: string; versionId: string; number?: number };

type PinnedVersionRow = {
  id: string;
  questionId: string;
  versionNumber: number;
  changeKind: string;
  sharedStemText: string | null;
  stemText: string;
  optionsJson: string;
  answerText: string | null;
  analysisText: string | null;
  analysisStatus: string;
  originalImageAssetId: string | null;
  diagramAssetIdsJson: string;
  createdBy: string;
  changeNote: string | null;
  createdAt: Date;
  question: {
    id: string;
    subject: string;
    level: string;
    currentVersionId: string | null;
    appearances: Array<{ materialId: string }>;
    annotations: Array<{
      id: string;
      questionId: string;
      questionVersionId: string | null;
      dimension: string;
      tag: string;
      source: string;
      targetPart: string | null;
      description: string | null;
      evidence: string | null;
      supersedesId: string | null;
      isActive: boolean;
      createdAt: Date;
    }>;
  };
};

/** Re-verify every slot's pinned (questionId, versionId) independently of the 200-item candidate pool. */
export async function verifyPinnedLessonActivities(
  activities: PinnedSlotInput[],
  brief: Pick<LessonInput, "materialIds" | "excludedKnowledgeTags" | "verificationMode" | "coveredPrerequisites" | "progressByStudent">,
  db: PrismaClient | Prisma.TransactionClient = prisma,
) {
  if (!activities.length) {
    return {
      slotConflicts: [] as SlotConflict[],
      verifiedPrerequisitesByKey: new Map<string, string[]>(),
      versionMap: new Map<string, PinnedVersionRow>(),
    };
  }
  const uniquePairs = [
    ...new Map(
      activities.map((a) => [
        `${a.questionId}:${a.versionId}`,
        { id: a.versionId, questionId: a.questionId },
      ]),
    ).values(),
  ];
  const versions = await db.questionVersion.findMany({
    where: { OR: uniquePairs },
    select: {
      id: true,
      questionId: true,
      versionNumber: true,
      changeKind: true,
      sharedStemText: true,
      stemText: true,
      optionsJson: true,
      answerText: true,
      analysisText: true,
      analysisStatus: true,
      originalImageAssetId: true,
      diagramAssetIdsJson: true,
      createdBy: true,
      changeNote: true,
      createdAt: true,
      question: {
        select: {
          id: true,
          subject: true,
          level: true,
          currentVersionId: true,
          appearances: { select: { materialId: true } },
          annotations: {
            where: { isActive: true },
            select: {
              id: true,
              questionId: true,
              questionVersionId: true,
              dimension: true,
              tag: true,
              source: true,
              targetPart: true,
              description: true,
              evidence: true,
              supersedesId: true,
              isActive: true,
              createdAt: true,
            },
          },
        },
      },
    },
  });
  const versionMap = new Map(
    versions.map((v) => [`${v.questionId}:${v.id}`, v]),
  );
  const versionDtoMap = new Map<string, QuestionVersionDto>();
  const allAssetIdSet = new Set<string>();
  for (const v of versions) {
    const dto = mapVersionDto(v);
    if (v.originalImageAssetId) allAssetIdSet.add(v.originalImageAssetId);
    for (const id of dto.diagramAssetIds) if (id) allAssetIdSet.add(id);
    versionDtoMap.set(v.questionId + ":" + v.id, dto);
  }
  const allAssetIds = [...allAssetIdSet];
  const [assetRows, derivRows] = allAssetIds.length
    ? await Promise.all([
        db.questionAsset.findMany({
          where: { id: { in: allAssetIds } },
          select: {
            id: true,
            assetKind: true,
            mimeType: true,
            width: true,
            height: true,
            derivedFromAssetId: true,
          },
        }),
        db.questionAsset.findMany({
          where: {
            derivedFromAssetId: { in: allAssetIds },
            assetKind: "display_derivative",
          },
          select: {
            id: true,
            derivedFromAssetId: true,
          },
        }),
      ])
    : [[], []];
  const derivBySourceId = new Map<string, string>();
  for (const d of derivRows) {
    if (d.derivedFromAssetId) {
      derivBySourceId.set(d.derivedFromAssetId, d.id);
    }
  }
  const semanticAssetById = new Map<string, SemanticAssetInfo>();
  for (const row of assetRows) {
    const derivId = derivBySourceId.get(row.id) ?? null;
    semanticAssetById.set(row.id, {
      id: row.id,
      assetKind: row.assetKind,
      mimeType: row.mimeType,
      width: row.width,
      height: row.height,
      derivedFromAssetId: row.derivedFromAssetId,
      displayDerivativeAssetId: derivId,
      displayDerivativeReady: Boolean(derivId),
    });
  }
  const materialSet = brief?.materialIds?.length
    ? new Set(brief.materialIds)
    : null;
  const excludedKnowledgeTags = brief?.excludedKnowledgeTags ?? [];
  const verificationMode = brief?.verificationMode ?? "teacher_only";
  const allowedSet =
    brief?.coveredPrerequisites !== undefined
      ? new Set(brief.coveredPrerequisites)
      : null;
  const personalSets =
    brief?.progressByStudent !== undefined
      ? brief.progressByStudent.map((p) => new Set(p.coveredPrerequisites))
      : null;
  const slotConflicts: SlotConflict[] = [];
  const verifiedPrerequisitesByKey = new Map<string, string[]>();
  for (let idx = 0; idx < activities.length; idx += 1) {
    const a = activities[idx]!;
    const number = a.number ?? idx + 1;
    const key = `${a.questionId}:${a.versionId}`;
    const dbVer = versionMap.get(key);
    const versionDto = versionDtoMap.get(key);
    if (!dbVer || !versionDto) {
      slotConflicts.push({
        number,
        questionId: a.questionId,
        versionId: a.versionId,
        reason: "version_missing",
      });
      continue;
    }
    if (
      materialSet &&
      !dbVer.question.appearances.some((app) => materialSet.has(app.materialId))
    ) {
      slotConflicts.push({
        number,
        questionId: a.questionId,
        versionId: a.versionId,
        reason: "outside_material_scope",
      });
      continue;
    }
    if (
      hasExcludedTag(
        dbVer.question.annotations,
        a.versionId,
        excludedKnowledgeTags,
      )
    ) {
      slotConflicts.push({
        number,
        questionId: a.questionId,
        versionId: a.versionId,
        reason: "excluded_knowledge_tag",
      });
      continue;
    }
    const annotationDtos = dbVer.question.annotations.map(mapAnnotationDto);
    const assetIds = [
      ...new Set([
        ...versionDto.diagramAssetIds,
        ...(versionDto.originalImageAssetId
          ? [versionDto.originalImageAssetId]
          : []),
      ]),
    ];
    const assets = assetIds
      .map((id) => semanticAssetById.get(id))
      .filter((asset): asset is SemanticAssetInfo => Boolean(asset));
    const verification = evaluatePrerequisiteVerification({
      currentVersion: versionDto,
      annotations: annotationDtos,
      assets,
      verificationMode,
    });
    if (!verification.eligible) {
      slotConflicts.push({
        number,
        questionId: a.questionId,
        versionId: a.versionId,
        reason: verification.reason ?? "verification_failed",
      });
      continue;
    }
    const prereqTags = verification.verifiedPrerequisites.map((p) => p.tag);
    if (allowedSet && prereqTags.some((tag) => !allowedSet.has(tag))) {
      slotConflicts.push({
        number,
        questionId: a.questionId,
        versionId: a.versionId,
        reason: "beyond_covered_prerequisites",
      });
      continue;
    }
    if (
      personalSets &&
      prereqTags.some((tag) =>
        personalSets.some((covered) => !covered.has(tag)),
      )
    ) {
      slotConflicts.push({
        number,
        questionId: a.questionId,
        versionId: a.versionId,
        reason: "beyond_student_progress",
      });
      continue;
    }
    verifiedPrerequisitesByKey.set(key, prereqTags);
  }
  return {
    slotConflicts,
    verifiedPrerequisitesByKey,
    versionMap,
  };
}
function normalizeTag(value: string) {
  return value.trim().normalize("NFKC").toLowerCase();
}
export function tagMatches(candidate: string, target: string) {
  const nc = normalizeTag(candidate);
  const nt = normalizeTag(target);
  return Boolean(nt) && (nc === nt || nc.includes(nt));
}
export function hasExcludedTag(
  annotations: Array<{ tag: string; questionVersionId: string | null }>,
  versionId: string,
  excludedTags: string[],
) {
  if (!excludedTags.length) return false;
  return excludedTags.some((excl) =>
    annotations.some(
      (ann) =>
        (!ann.questionVersionId || ann.questionVersionId === versionId) &&
        tagMatches(ann.tag, excl),
    ),
  );
}
