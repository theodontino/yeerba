import { mapVersionDto, mapAnnotationDto } from "@/lib/question-bank/version-view";
import { safeParseJson } from "./response-layers";
import {
  AnnotationSourceSchema,
  QuestionAnalysisStatusSchema,
  type AnnotationSource,
  type QuestionAnnotationDto,
  type QuestionSourceAppearanceDto,
  type ResponseClassification,
} from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import {
  evaluatePrerequisiteVerification,
  projectQuestionForAgent,
  questionReviewFlags,
  type AgentDetailTier,
  type ContentGapCode,
  type PrerequisiteVerificationReason,
  type PrerequisiteVerificationTier,
  type SemanticAssetInfo,
  type VerificationBasis,
} from "@/lib/question-bank/semantic-ir";
import { ServiceError } from "@/services/service-error";
import {
  type PrerequisiteVerificationMode,
  type QuestionQueryItem,
  visibleResponses,
  liveSession,
  inSqlBatches,
  mapAppearanceDto,
  buildResponseView,
  buildComparisonSummary,
} from "./question-response-evidence";
export {
  type RecordQuestionResponseInput,
  type RecordQuestionResponseReceipt,
  recordQuestionResponses,
} from "./question-response-recording";
export {
  type PrerequisiteVerificationMode,
  type ResponseEvidenceLocator,
  type QuestionResponseView,
  type QuestionQueryItem,
} from "./question-response-evidence";
export {
  type QuestionDetailResponseItem,
  type QuestionDetailView,
  type GetQuestionDetailOptions,
  type CompactQuestionDetailView,
  getQuestionDetail,
} from "./question-detail";
export {
  type StudentQuestionSeenEntry,
  type ShortlistItemDto,
  shortlistQuestionForSession,
  type SessionQuestionShortlistEntry,
  type SessionQuestionShortlistView,
  getSessionQuestionShortlist,
  removeShortlistedQuestion,
  reorderSessionShortlist,
  replaceShortlistedQuestion,
} from "./session-question-shortlist";

export { mapVersionDto, mapAnnotationDto } from "@/lib/question-bank/version-view";
export { projectResponseLayers, safeParseJson, type ResponseLayersView } from "./response-layers";

export interface QueryQuestionsFilters {
  selection?: import("./shared-candidate-search").AgentSelection;
  questionId?: string;
  classId?: string;
  classIds?: string[];
  studentId?: string;
  studentIds?: string[];
  sessionId?: string;
  sessionIds?: string[];
  classification?: ResponseClassification;
  classifications?: ResponseClassification[];
  hasPromptedCorrect?: boolean;
  dateFrom?: string;
  dateTo?: string;
  subject?: string;
  level?: string;
  searchText?: string;
  excludeUsedForStudentIds?: string[];
  excludeSessionIds?: string[];
  materialIds?: string[];
  requiredTags?: string[];
  excludedKnowledgeTags?: string[];
  requireVerifiedPrerequisites?: boolean;
  verificationMode?: PrerequisiteVerificationMode;
  targetCount?: number;
  limit?: number;
  offset?: number;
  detailLevel?: AgentDetailTier;
  includeResponses?: boolean;
  includeAnswerAnalysis?: boolean;
  includeVersionHistory?: boolean;
}

export interface UnverifiedQuestionItem {
  questionId: string;
  subject: string;
  level: string;
  currentVersionId: string | null;
  stemText: string | null;
  appearances: QuestionSourceAppearanceDto[];
  annotations: QuestionAnnotationDto[];
  reason: PrerequisiteVerificationReason;
  missingDimensions: string[];
  contentGaps: ContentGapCode[];
}

export interface QueryQuestionsShortfall {
  requested: number;
  matched: number;
  gap: number;
  reason: string;
}

export interface QueryQuestionsExcludedSummary {
  byUsage: number;
  byKnowledgeExclusion: number;
  outsideMaterials: number;
  unverified: number;
}

function mergeIdList(single?: string, many?: string[]): string[] | undefined {
  const combined = [
    ...(single ? [single] : []),
    ...(many ?? []),
  ].map((s) => s.trim()).filter(Boolean);
  return combined.length > 0 ? Array.from(new Set(combined)) : undefined;
}

const PREREQUISITE_DIMENSIONS = new Set([
  "prerequisite_knowledge",
  "prerequisite",
  "knowledge",
  "knowledge_point",
  "前置知识",
  "前置知识点",
  "知识点",
]);

function normalizeTagText(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

function normalizeFilterStrings(values?: string[]): string[] | undefined {
  const cleaned = (values ?? []).map((v) => v.trim()).filter(Boolean);
  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined;
}

function isPrerequisiteDimension(dimension: string): boolean {
  return PREREQUISITE_DIMENSIONS.has(normalizeTagText(dimension));
}

function tagMatches(candidateTag: string, targetTag: string): boolean {
  const normCandidate = normalizeTagText(candidateTag);
  const normTarget = normalizeTagText(targetTag);
  return Boolean(normTarget) && (normCandidate === normTarget || normCandidate.includes(normTarget));
}

function currentVersionTextPool(version: {
  sharedStemText: string | null;
  stemText: string;
  optionsJson: string;
  analysisText: string | null;
} | null): string[] {
  if (!version) return [];
  const options = safeParseJson<string[]>(version.optionsJson, []);
  return [
    version.sharedStemText ?? "",
    version.stemText,
    ...options,
    version.analysisText ?? "",
  ];
}

function hasExcludedKnowledge(
  activeAnnotations: Array<{ tag: string }>,
  currentVersion: {
    sharedStemText: string | null;
    stemText: string;
    optionsJson: string;
    analysisText: string | null;
  } | null,
  excludedKnowledgeTags?: string[],
): boolean {
  if (!excludedKnowledgeTags || excludedKnowledgeTags.length === 0) return false;
  const textPool = currentVersionTextPool(currentVersion).map(normalizeTagText);
  return excludedKnowledgeTags.some((excl) => {
    const normExcl = normalizeTagText(excl);
    if (!normExcl) return false;
    if (activeAnnotations.some((ann) => tagMatches(ann.tag, excl))) return true;
    return textPool.some((text) => text.includes(normExcl));
  });
}

function questionTextOrTagsOverlap(
  activeAnnotations: Array<{ tag: string }>,
  currentVersion: {
    sharedStemText: string | null;
    stemText: string;
    optionsJson: string;
    analysisText: string | null;
  } | null,
  requiredTags?: string[],
): boolean {
  if (!requiredTags || requiredTags.length === 0) return true;
  const textPool = currentVersionTextPool(currentVersion).map(normalizeTagText);
  return requiredTags.some((req) => {
    const normReq = normalizeTagText(req);
    if (!normReq) return false;
    if (activeAnnotations.some((ann) => tagMatches(ann.tag, req))) return true;
    return textPool.some((text) => text.includes(normReq));
  });
}

function buildShortfallReason(
  summary: QueryQuestionsExcludedSummary,
  matched: number,
  requested: number,
): string {
  const parts: string[] = [];
  if (summary.byUsage > 0) parts.push(`已做题排除 ${summary.byUsage} 道`);
  if (summary.byKnowledgeExclusion > 0) parts.push(`知识点硬排除 ${summary.byKnowledgeExclusion} 道`);
  if (summary.unverified > 0) parts.push(`缺少前置知识校验 ${summary.unverified} 道`);
  if (summary.outsideMaterials > 0) parts.push(`指定材料范围外 ${summary.outsideMaterials} 道`);
  const detail = parts.length > 0 ? `；${parts.join("、")}` : "";
  return `符合硬排除与校验条件的题目共 ${matched} 道，低于目标 ${requested} 道（缺口 ${requested - matched} 道）${detail}`;
}

export interface QueryQuestionsFullResult {
  total: number;
  detailLevel?: "L3";
  items: QuestionQueryItem[];
  questions: QuestionQueryItem[];
  unverifiedQuestions: UnverifiedQuestionItem[];
  shortfall: QueryQuestionsShortfall | null;
  excludedSummary: QueryQuestionsExcludedSummary;
}

export interface CompactUnverifiedQuestionItem {
  questionId: string;
  currentVersionId: string | null;
  reason: PrerequisiteVerificationReason;
  contentGaps: ContentGapCode[];
  missingDimensions: string[];
  stemPreview: string | null;
}

export interface QueryQuestionsCompactResult {
  total: number;
  detailLevel: "L0" | "L1" | "L2";
  items: Array<Record<string, unknown>>;
  unverifiedQuestions: CompactUnverifiedQuestionItem[];
  unverifiedTotal: number;
  unverifiedTruncated: boolean;
  shortfall: QueryQuestionsShortfall | null;
  excludedSummary: QueryQuestionsExcludedSummary;
}

export async function queryQuestions(
  filters?: Omit<QueryQuestionsFilters, "detailLevel"> & { detailLevel?: "L3" },
): Promise<QueryQuestionsFullResult>;
export async function queryQuestions(
  filters: QueryQuestionsFilters & { detailLevel: "L0" | "L1" | "L2" },
): Promise<QueryQuestionsCompactResult>;
export async function queryQuestions(
  filters?: QueryQuestionsFilters,
): Promise<QueryQuestionsFullResult | QueryQuestionsCompactResult>;
export async function queryQuestions(
  filters: QueryQuestionsFilters = {},
): Promise<QueryQuestionsFullResult | QueryQuestionsCompactResult> {
  const classIds = mergeIdList(filters.classId, filters.classIds);
  const studentIds = mergeIdList(filters.studentId, filters.studentIds);
  const sessionIds = mergeIdList(filters.sessionId, filters.sessionIds);
  const targetClassifications = (() => {
    const set = new Set<ResponseClassification>();
    if (filters.classification) set.add(filters.classification);
    for (const c of filters.classifications ?? []) set.add(c);
    if (filters.hasPromptedCorrect) set.add("prompted_correct");
    return set.size > 0 ? Array.from(set) : undefined;
  })();

  const excludeUsedForStudentIds = mergeIdList(undefined, filters.excludeUsedForStudentIds);
  const excludeSessionIds = mergeIdList(undefined, filters.excludeSessionIds);
  const materialIds = normalizeFilterStrings(filters.materialIds);
  const requiredTags = normalizeFilterStrings(filters.requiredTags);
  const excludedKnowledgeTags = normalizeFilterStrings(filters.excludedKnowledgeTags);
  if (excludedKnowledgeTags && excludedKnowledgeTags.length > 0 && filters.requireVerifiedPrerequisites === false) {
    throw new ServiceError("指定排除前置知识标签时不能关闭完整性核验 (requireVerifiedPrerequisites=false)", 400);
  }
  if (filters.verificationMode === "teacher_only" && filters.requireVerifiedPrerequisites === false) {
    throw new ServiceError("teacher_only 模式不能关闭完整性核验 (requireVerifiedPrerequisites=false)", 400);
  }
  const requireVerifiedPrerequisites = Boolean(
    filters.requireVerifiedPrerequisites
    || (excludedKnowledgeTags && excludedKnowledgeTags.length > 0)
    || filters.verificationMode === "teacher_only",
  );
  const verificationMode: PrerequisiteVerificationMode = filters.verificationMode ?? "any_active";
  const selection=filters.selection;
  const searchNeedle = selection ? "" : filters.searchText?.trim().normalize("NFKC").toLowerCase() ?? "";

  const excludedQuestionIds = new Set<string>();
  if (excludeSessionIds) {
    const [respUsed, usageUsed] = await Promise.all([
      prisma.studentQuestionResponse.findMany({
        where: { ...visibleResponses, submissionStatus: "submitted", sessionId: { in: excludeSessionIds } },
        select: { questionId: true },
      }),
      prisma.questionUsageRecord.findMany({
        where: { session: liveSession, sessionId: { in: excludeSessionIds } },
        select: { questionId: true },
      }),
    ]);
    for (const row of respUsed) excludedQuestionIds.add(row.questionId);
    for (const row of usageUsed) excludedQuestionIds.add(row.questionId);
  }

  if (excludeUsedForStudentIds) {
    const [respUsed, enrollments, attendances, metrics] = await Promise.all([
      prisma.studentQuestionResponse.findMany({
        where: { ...visibleResponses, submissionStatus: "submitted", studentId: { in: excludeUsedForStudentIds } },
        select: { questionId: true },
      }),
      prisma.studentClassEnrollment.findMany({
        where: { studentId: { in: excludeUsedForStudentIds }, rosterStatus: "ACTIVE" },
        select: { classId: true, semesterId: true },
      }),
      prisma.attendance.findMany({
        where: { studentId: { in: excludeUsedForStudentIds } },
        select: { sessionId: true },
      }),
      prisma.sessionMetric.findMany({
        where: { studentId: { in: excludeUsedForStudentIds }, sessionId: { not: null } },
        select: { sessionId: true },
      }),
    ]);
    for (const row of respUsed) excludedQuestionIds.add(row.questionId);

    const touchedSessionIds = new Set<string>([
      ...attendances.map((a) => a.sessionId),
      ...metrics.map((m) => m.sessionId).filter((id): id is string => Boolean(id)),
    ]);
    if (enrollments.length > 0) {
      const classSessions = await prisma.classSession.findMany({
        where: {
          OR: enrollments.map((e) => ({ classId: e.classId, semesterId: e.semesterId })),
        },
        select: { id: true },
      });
      for (const s of classSessions) touchedSessionIds.add(s.id);
    }
    if (touchedSessionIds.size > 0) {
      const usageUsed = await prisma.questionUsageRecord.findMany({
        where: { session: liveSession, sessionId: { in: Array.from(touchedSessionIds) } },
        select: { questionId: true },
      });
      for (const row of usageUsed) excludedQuestionIds.add(row.questionId);
    }
  }

  const hasScopeResponseFilter = Boolean(
    classIds || studentIds || sessionIds || filters.dateFrom || filters.dateTo,
  );
  const hasAnyResponseFilter = hasScopeResponseFilter || Boolean(targetClassifications);

  const responseScopeWhere = {
    ...visibleResponses,
    ...(classIds ? { classId: { in: classIds } } : {}),
    ...(studentIds ? { studentId: { in: studentIds } } : {}),
    ...(sessionIds ? { sessionId: { in: sessionIds } } : {}),
    ...(filters.dateFrom || filters.dateTo
      ? {
        occurredAt: {
          ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
          ...(filters.dateTo ? { lte: filters.dateTo } : {}),
        },
      }
      : {}),
  };

  const offset = Math.max(0, filters.offset ?? 0);
  const limit = filters.targetCount !== undefined
    ? Math.min(200, Math.max(1, filters.targetCount))
    : Math.min(200, Math.max(1, filters.limit ?? 50));
  // Common text lookups already have ranked, authorized IDs. Hydrate this page only.
  const prePaged=selection && !filters.questionId && !filters.subject && !filters.level &&
    !materialIds && !requiredTags && !excludedQuestionIds.size && !requireVerifiedPrerequisites && !hasAnyResponseFilter;
  const versions=selection && Array.from(selection.values(),hit=>hit.versionId);
  const loadPage = (versionIds?:string[])=>prisma.question.findMany({
    where: {
      reviewState:selection?{not:"withdrawn"}:"recorded",
      ...(versionIds ? {currentVersionId:{in:versionIds}} : {}),
      ...(filters.questionId ? { id: filters.questionId } : {}),
      ...(filters.subject ? { subject: selection && ["chemistry","化学"].includes(filters.subject) ? {in:["chemistry","化学"]} : filters.subject } : {}),
      ...(filters.level ? { level: filters.level } : {}),
      ...(hasAnyResponseFilter
        ? {
          responses: {
            some: {
              ...responseScopeWhere,
              ...(targetClassifications ? {
                classification: { in: targetClassifications },
                OR: [{ submissionStatus: "missing" }, { submissionStatus: "submitted", outcome: { not: "ungraded" } }],
              } : {}),
            },
          },
        }
        : {}),
    },
    include: {
      versions: { orderBy: { versionNumber: "asc" } },
      appearances: { include: { material: {select:{title:true,pageCount:true,sourceKind:true,usageScope:true}} }, orderBy: { createdAt: "asc" } },
      annotations: { where: { isActive: true }, orderBy: { createdAt: "asc" } },
      _count: { select: { usageRecords: true } },
      responses: {
        where: responseScopeWhere,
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
    },
    orderBy: { createdAt: "desc" },
  });

  const questions = !versions ? await loadPage() : prePaged
    ? await loadPage(versions.slice(offset,offset+limit))
    : await inSqlBatches(versions,loadPage);

  const textFilteredQuestions = searchNeedle
    ? questions.filter((q) => {
      const versionTexts = q.versions.flatMap((v) => [
        v.sharedStemText ?? "",
        v.stemText,
        v.optionsJson,
        v.answerText ?? "",
        v.analysisText ?? "",
      ]);
      const annotationTexts = q.annotations.flatMap((a) => [a.tag, a.description ?? "", a.evidence ?? ""]);
      const appearanceTexts = q.appearances.flatMap((a) => [
        a.questionNo,
        a.sectionTitle ?? "",
        a.material.title,
      ]);
      return [q.id,...versionTexts, ...annotationTexts, ...appearanceTexts]
        .some((text) => text.normalize("NFKC").toLowerCase().includes(searchNeedle));
    })
    : questions;

  const allAssetIds = Array.from(
    new Set(
      textFilteredQuestions.flatMap((q) => {
        const cv = q.currentVersionId
          ? q.versions.find((v) => v.id === q.currentVersionId) ?? null
          : q.versions.at(-1) ?? null;
        if (!cv) return [];
        const ids = safeParseJson<string[]>(cv.diagramAssetIdsJson, []);
        if (cv.originalImageAssetId) ids.push(cv.originalImageAssetId);
        return ids;
      }),
    ),
  );
  const [diagramAssetRows, derivAssetRows] = allAssetIds.length > 0
    ? await Promise.all([
      inSqlBatches(allAssetIds,part=>prisma.questionAsset.findMany({
        where: { id: { in: part } },
        select: {
          id: true,
          assetKind: true,
          mimeType: true,
          width: true,
          height: true,
          derivedFromAssetId: true,
        },
      })),
      inSqlBatches(allAssetIds,part=>prisma.questionAsset.findMany({
        where: { derivedFromAssetId: { in: part }, assetKind: "display_derivative" },
        select: {
          id: true,
          assetKind: true,
          mimeType: true,
          width: true,
          height: true,
          derivedFromAssetId: true,
        },
      })),
    ])
    : [[], []];
  const derivBySourceId = new Map<string, string>();
  for (const d of derivAssetRows) {
    if (d.derivedFromAssetId) {
      derivBySourceId.set(d.derivedFromAssetId, d.id);
    }
  }
  const semanticAssetById = new Map<string, SemanticAssetInfo>();
  for (const row of diagramAssetRows) {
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

  const excludedSummary: QueryQuestionsExcludedSummary = {
    byUsage: 0,
    byKnowledgeExclusion: 0,
    outsideMaterials: 0,
    unverified: 0,
  };
  const unverifiedQuestions: UnverifiedQuestionItem[] = [];
  const qualifiedQuestions: Array<{
    row: (typeof textFilteredQuestions)[number];
    matchedTags: string[];
    verifiedPrerequisites: Array<{
      tag: string;
      dimension: string;
      source: AnnotationSource;
      evidence: string | null;
    }>;
    verificationTier: PrerequisiteVerificationTier;
    verificationBasis: VerificationBasis | null;
    verification: ReturnType<typeof evaluatePrerequisiteVerification>;
    questionAssets: SemanticAssetInfo[];
  }> = [];

  for (const q of textFilteredQuestions) {
    const match=selection?.get(q.id);
    if(selection && (!match || match.versionId!==q.currentVersionId)) continue;
    if(match?.pending)q.appearances=q.appearances.filter(a=>a.materialId===match.target.materialId);
    const currentRow = q.currentVersionId
      ? q.versions.find((v) => v.id === q.currentVersionId) ?? null
      : q.versions.at(-1) ?? null;
    const currentDto = currentRow ? mapVersionDto(currentRow) : null;
    const activeAnnotations = q.annotations;
    const activeAnnotationDtos = activeAnnotations.map(mapAnnotationDto);
    const matchedTags = requiredTags
      ? requiredTags.filter((req) => activeAnnotations.some((ann) => tagMatches(ann.tag, req)))
      : [];
    const matchesAllRequiredTags = !requiredTags || matchedTags.length === requiredTags.length;

    const inMaterials = !materialIds || q.appearances.some((app) => materialIds.includes(app.materialId));
    if (!inMaterials) {
      if (!requiredTags || matchesAllRequiredTags) {
        excludedSummary.outsideMaterials += 1;
      }
      continue;
    }

    if (excludedQuestionIds.has(q.id)) {
      excludedSummary.byUsage += 1;
      continue;
    }

    if (hasExcludedKnowledge(activeAnnotations, currentRow, excludedKnowledgeTags)) {
      excludedSummary.byKnowledgeExclusion += 1;
      continue;
    }

    const questionAssetIds = Array.from(
      new Set([
        ...(currentDto?.diagramAssetIds ?? []),
        ...(currentDto?.originalImageAssetId ? [currentDto.originalImageAssetId] : []),
      ]),
    );
    const questionAssets = questionAssetIds
      .map((id) => semanticAssetById.get(id))
      .filter((a): a is SemanticAssetInfo => Boolean(a));
    const evalResult = evaluatePrerequisiteVerification({
      currentVersion: currentDto,
      annotations: activeAnnotationDtos,
      assets: questionAssets,
      verificationMode,
    });
    const hasBlockingContentGap = evalResult.contentGaps.some((g) =>
      g === "unresolved_formula"
      || g === "missing_diagram_asset"
      || g === "unverified_critical_diagram"
      || g === "unreadable_diagram"
      || g === "prerequisite_check_conflict",
    );

    if (requireVerifiedPrerequisites && !evalResult.eligible) {
      if (
        matchesAllRequiredTags
        || questionTextOrTagsOverlap(activeAnnotations, currentRow, requiredTags)
        || (Boolean(materialIds) && hasBlockingContentGap)
      ) {
        excludedSummary.unverified += 1;
        unverifiedQuestions.push({
          questionId: q.id,
          subject: q.subject,
          level: q.level,
          currentVersionId: q.currentVersionId,
          stemText: currentRow?.stemText ?? null,
          appearances: q.appearances.map(mapAppearanceDto),
          annotations: activeAnnotationDtos,
          reason: evalResult.reason ?? "missing_prerequisite_check",
          missingDimensions: evalResult.missingDimensions,
          contentGaps: evalResult.contentGaps,
        });
      }
      continue;
    }

    if (!matchesAllRequiredTags) {
      continue;
    }

    const fallbackPrerequisites = evalResult.verifiedPrerequisites.length > 0
      ? evalResult.verifiedPrerequisites
      : (verificationMode === "teacher_only"
        ? activeAnnotations.filter((a) => a.source === "teacher")
        : activeAnnotations)
        .filter((a) => isPrerequisiteDimension(a.dimension))
        .map((a) => ({
          tag: a.tag,
          dimension: a.dimension,
          source: AnnotationSourceSchema.parse(a.source),
          evidence: a.evidence,
        }));

    qualifiedQuestions.push({
      row: q,
      matchedTags,
      verifiedPrerequisites: fallbackPrerequisites,
      verificationTier: evalResult.tier,
      verificationBasis: evalResult.verificationBasis,
      verification: evalResult,
      questionAssets,
    });
  }

  if(selection)qualifiedQuestions.sort((a,b)=>selection.get(a.row.id)!.rank-selection.get(b.row.id)!.rank);
  const total=prePaged ? selection.size : qualifiedQuestions.length;
  const paged = prePaged ? qualifiedQuestions : qualifiedQuestions.slice(offset, offset + limit);

  const shortfall: QueryQuestionsShortfall | null = filters.targetCount !== undefined
    && total < filters.targetCount
    ? {
      requested: filters.targetCount,
      matched: total,
      gap: filters.targetCount - total,
      reason: buildShortfallReason(excludedSummary, total, filters.targetCount),
    }
    : null;

  if (filters.detailLevel === "L0" || filters.detailLevel === "L1" || filters.detailLevel === "L2") {
    const compactItems = paged.map(({ row: q, matchedTags, verifiedPrerequisites, verification, questionAssets }) => {
      const currentRow = q.currentVersionId
        ? q.versions.find((v) => v.id === q.currentVersionId) ?? null
        : q.versions.at(-1) ?? null;
      const scopeResponses = filters.includeResponses
        ? q.responses.map((r) => buildResponseView(r, q.currentVersionId))
        : undefined;
      const hit=selection?.get(q.id);
      return {...(hit?{target:hit.target,reviewState:q.reviewState}:{}),...projectQuestionForAgent({
        tier: filters.detailLevel!,
        questionId: q.id,
        subject: q.subject,
        level: q.level,
        currentVersion: currentRow ? mapVersionDto(currentRow) : null,
        versions: filters.includeVersionHistory ? q.versions.map(mapVersionDto) : undefined,
        appearances: q.appearances.map(mapAppearanceDto),
        annotations: q.annotations.map(mapAnnotationDto),
        assets: questionAssets,
        responses: scopeResponses,
        verification,
        verifiedPrerequisites,
        matchedTags,
        usageCount: q._count.usageRecords,
        includeAnswerAnalysis: filters.includeAnswerAnalysis,
        includeResponses: filters.includeResponses,
        includeVersionHistory: filters.includeVersionHistory,
      })};
    });

    const unverifiedCap = Math.min(50, Math.max(1, filters.limit ?? 20));
    const compactUnverified: CompactUnverifiedQuestionItem[] = unverifiedQuestions
      .slice(0, unverifiedCap)
      .map((u) => {
        const rawStem = u.stemText?.replace(/\s+/g, " ").trim() ?? null;
        const stemPreview = rawStem
          ? (rawStem.length <= 120 ? rawStem : `${rawStem.slice(0, 117)}...`)
          : null;
        return {
          questionId: u.questionId,
          currentVersionId: u.currentVersionId,
          reason: u.reason,
          contentGaps: u.contentGaps,
          missingDimensions: u.missingDimensions,
          stemPreview,
        };
      });

    return {
      total: total,
      detailLevel: filters.detailLevel,
      items: compactItems,
      unverifiedQuestions: compactUnverified,
      unverifiedTotal: unverifiedQuestions.length,
      unverifiedTruncated: unverifiedQuestions.length > compactUnverified.length,
      shortfall,
      excludedSummary,
    };
  }

  const items: QuestionQueryItem[] = paged.map(({
    row: q,
    verification,
    matchedTags,
    verifiedPrerequisites,
    verificationTier,
    verificationBasis,
  }) => {
    const currentRow = q.currentVersionId
      ? q.versions.find((v) => v.id === q.currentVersionId) ?? null
      : q.versions.at(-1) ?? null;
    const appearances = q.appearances.map(mapAppearanceDto);
    const scopeResponses = q.responses.map((r) => buildResponseView(r, q.currentVersionId));
    const matchedResponses = targetClassifications
      ? scopeResponses.filter((r) => targetClassifications.includes(r.classification) &&
        (r.submissionStatus === "missing" || (r.submissionStatus === "submitted" && r.outcome !== "ungraded")))
      : scopeResponses;

    return {
      questionId: q.id,
      subject: q.subject,
      level: q.level,
      analysisStatus: QuestionAnalysisStatusSchema.parse(q.analysisStatus),
      qualityFlags: questionReviewFlags(currentRow?.answerText, verification),
      currentVersionId: q.currentVersionId,
      currentVersion: currentRow ? mapVersionDto(currentRow) : null,
      appearances,
      annotations: q.annotations.map(mapAnnotationDto),
      matchedResponses,
      responses: scopeResponses,
      comparisonSummary: buildComparisonSummary(scopeResponses),
      evidenceLocators: {
        appearances: appearances.map((a) => ({
          appearanceId: a.id,
          materialId: a.materialId,
          materialTitle: a.materialTitle,
          questionNo: a.questionNo,
          pageStart: a.pageStart,
          pageEnd: a.pageEnd,
          hasCrossPage: a.hasCrossPage,
          hasSharedStem: a.hasSharedStem,
          regions: a.regions,
        })),
        responses: scopeResponses.map((r) => ({
          responseId: r.responseId,
          studentId: r.studentId,
          studentName: r.studentName,
          classification: r.classification,
          initialImageAssetId: r.originalLayer.initialImageAssetId,
          initialLocator: r.originalLayer.initialLocator,
          revisedImageAssetId: r.originalLayer.revisedImageAssetId,
        })),
      },
      selectionEvidence: {
        matchedTags,
        verifiedPrerequisites,
        verificationTier,
        verificationBasis,
        materialAppearances: appearances.map((a) => ({
          materialId: a.materialId,
          materialTitle: a.materialTitle,
          questionNo: a.questionNo,
          pageStart: a.pageStart,
          pageEnd: a.pageEnd,
        })),
        usageCount: q._count.usageRecords,
        usedByExcludedStudents: excludedQuestionIds.has(q.id),
      },
    };
  });

  return {
    total: total,
    ...(filters.detailLevel === "L3" ? { detailLevel: "L3" as const } : {}),
    items,
    questions: items,
    unverifiedQuestions,
    shortfall,
    excludedSummary,
  };
}
