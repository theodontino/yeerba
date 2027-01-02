import { mapVersionDto, mapAnnotationDto } from "@/lib/question-bank/version-view";
import { appearanceImages, bindVersionImages, type BoundContent } from "@/lib/question-bank/paper-images";
import {
  QuestionAnalysisStatusSchema,
  type QuestionAnalysisStatus,
  type QuestionAnnotationDto,
  type QuestionAssetDto,
  type QuestionSourceAppearanceDto,
  type QuestionVersionDto,
} from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { projectQuestionForAgent, type AgentDetailTier } from "@/lib/question-bank/semantic-ir";
import { toQuestionAssetDto } from "@/services/question-asset-storage";
import { ServiceError } from "@/services/service-error";
import {
  type QuestionResponseView,
  visibleResponses,
  mapAppearanceDto,
  buildResponseView,
} from "./question-response-evidence";

export interface QuestionDetailResponseItem extends QuestionResponseView {
  versionComparison: {
    responseVersionId: string;
    responseVersionNumber: number;
    currentVersionId: string | null;
    currentVersionNumber: number | null;
    isOutdated: boolean;
    notice: string | null;
  };
}

export interface QuestionDetailView {
  id: string;
  subject: string;
  level: string;
  currentVersionId: string | null;
  parentQuestionId: string | null;
  analysisStatus: QuestionAnalysisStatus;
  currentVersion: QuestionVersionDto | null;
  versions: QuestionVersionDto[];
  displayByVersion?: Record<string, BoundContent>;
  appearances: QuestionSourceAppearanceDto[];
  annotations: QuestionAnnotationDto[];
  annotationsBySource: {
    ai: QuestionAnnotationDto[];
    teacher: QuestionAnnotationDto[];
    classroom: QuestionAnnotationDto[];
  };
  responses: QuestionDetailResponseItem[];
  assets: QuestionAssetDto[];
  assetIds: string[];
  actualUsageCount: number;
  activeShortlistCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GetQuestionDetailOptions {
  detailLevel?: AgentDetailTier;
  includeResponses?: boolean;
  includeAnswerAnalysis?: boolean;
  includeVersionHistory?: boolean;
}

export interface CompactQuestionDetailView {
  detailLevel: "L0" | "L1" | "L2";
  projection: Record<string, unknown>;
}

export async function getQuestionDetail(
  questionId: string,
  options?: Omit<GetQuestionDetailOptions, "detailLevel"> & { detailLevel?: "L3" },
): Promise<QuestionDetailView>;
export async function getQuestionDetail(
  questionId: string,
  options: GetQuestionDetailOptions & { detailLevel: "L0" | "L1" | "L2" },
): Promise<CompactQuestionDetailView>;
export async function getQuestionDetail(
  questionId: string,
  options?: GetQuestionDetailOptions,
): Promise<QuestionDetailView | CompactQuestionDetailView>;
export async function getQuestionDetail(
  questionId: string,
  options: GetQuestionDetailOptions = {},
): Promise<QuestionDetailView | CompactQuestionDetailView> {
  const question = await prisma.question.findUnique({
    where: { id: questionId, reviewState:"recorded" },
    include: {
      versions: { orderBy: { versionNumber: "asc" } },
      appearances: { include: { material: true }, orderBy: { createdAt: "asc" } },
      annotations: { orderBy: { createdAt: "asc" } },
      responses: {
        where: visibleResponses,
        include: {
          student: { select: { name: true } },
          class: { select: { name: true, code: true } },
          questionVersion: { select: { versionNumber: true } },
          sourceAppearance: {
            select: {
              id: true,
              materialId: true,
              questionNo: true,
              pageStart: true,
              pageEnd: true,
              regionsJson: true,
              material: { select: { title: true } },
            },
          },
        },
        orderBy: [{ occurredAt: "desc" }, { createdAt: "asc" }],
      },
      _count: {
        select: {
          usageRecords: true,
          shortlistItems: { where: { status: "shortlisted" } },
        },
      },
    },
  });

  if (!question) {
    throw new ServiceError(`题目不存在: ${questionId}`, 404);
  }

  const versions = question.versions.map(mapVersionDto);
  const currentVersion = question.currentVersionId
    ? versions.find((v) => v.id === question.currentVersionId) ?? null
    : versions.at(-1) ?? null;
  const currentVersionNumber = currentVersion?.versionNumber ?? null;

  const annotations = question.annotations.map(mapAnnotationDto);
  const assetIdSet = new Set<string>();
  for (const v of versions) {
    if (v.originalImageAssetId) assetIdSet.add(v.originalImageAssetId);
    for (const id of v.diagramAssetIds) assetIdSet.add(id);
  }
  for (const r of question.responses) {
    if (r.initialImageAssetId) assetIdSet.add(r.initialImageAssetId);
    if (r.revisedImageAssetId) assetIdSet.add(r.revisedImageAssetId);
  }

  const assetIds = Array.from(assetIdSet);
  const rawAssets = assetIds.length > 0
    ? await prisma.questionAsset.findMany({
      where: {
        OR: [
          { id: { in: assetIds } },
          { derivedFromAssetId: { in: assetIds }, assetKind: "display_derivative" },
        ],
      },
      select: {
        id: true,
        assetKind: true,
        mimeType: true,
        sizeBytes: true,
        width: true,
        height: true,
        sha256: true,
        derivedFromAssetId: true,
        derivationMetaJson: true,
        createdAt: true,
      },
    })
    : [];

  const appearances = question.appearances.map(mapAppearanceDto);
  const assetDtos = rawAssets.map(toQuestionAssetDto);

  if (options.detailLevel === "L0" || options.detailLevel === "L1" || options.detailLevel === "L2") {
    const compactResponses = options.includeResponses
      ? question.responses.map((row) => buildResponseView(row, question.currentVersionId))
      : undefined;
    const projection = projectQuestionForAgent({
      tier: options.detailLevel,
      questionId: question.id,
      subject: question.subject,
      level: question.level,
      currentVersion,
      versions: options.includeVersionHistory ? versions : undefined,
      appearances,
      annotations,
      assets: assetDtos,
      responses: compactResponses,
      usageCount: question._count.usageRecords,
      includeAnswerAnalysis: options.includeAnswerAnalysis,
      includeResponses: options.includeResponses,
      includeVersionHistory: options.includeVersionHistory,
    });
    return {
      detailLevel: options.detailLevel,
      projection,
    };
  }

  const responses: QuestionDetailResponseItem[] = question.responses.map((row) => {
    const view = buildResponseView(row, question.currentVersionId);
    const isOutdated = question.currentVersionId !== null
      && row.questionVersionId !== question.currentVersionId;
    return {
      ...view,
      versionComparison: {
        responseVersionId: row.questionVersionId,
        responseVersionNumber: view.questionVersionNumber,
        currentVersionId: question.currentVersionId,
        currentVersionNumber,
        isOutdated,
        notice: isOutdated && currentVersionNumber !== null
          ? `作答对应 v${view.questionVersionNumber}，当前题面为 v${currentVersionNumber}`
          : null,
      },
    };
  });

  return {
    id: question.id,
    subject: question.subject,
    level: question.level,
    currentVersionId: question.currentVersionId,
    parentQuestionId: question.parentQuestionId,
    analysisStatus: QuestionAnalysisStatusSchema.parse(question.analysisStatus),
    currentVersion,
    versions,
    ...(options.detailLevel ? {} : {
      displayByVersion: Object.fromEntries(question.versions.map(v => [
        v.id, bindVersionImages(v, appearanceImages(question.appearances)),
      ])),
    }),
    appearances,
    annotations,
    annotationsBySource: {
      ai: annotations.filter((a) => a.source === "ai"),
      teacher: annotations.filter((a) => a.source === "teacher"),
      classroom: annotations.filter((a) => a.source === "classroom"),
    },
    responses,
    assets: assetDtos,
    assetIds,
    actualUsageCount: question._count.usageRecords,
    activeShortlistCount: question._count.shortlistItems,
    createdAt: question.createdAt.toISOString(),
    updatedAt: question.updatedAt.toISOString(),
  };
}
