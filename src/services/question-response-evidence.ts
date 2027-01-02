import { projectResponseLayers, safeParseJson, type ResponseLayersView } from "./response-layers";
import { type Prisma } from "@/generated/prisma/client";
import {
  AssistLevelSchema,
  OutcomeSchema,
  RegionRectSchema,
  ResponseClassificationSchema,
  SourceKindSchema,
  SubmissionStatusSchema,
  type AnnotationSource,
  type AssistLevel,
  type Outcome,
  type PromptEntry,
  type QuestionAnalysisStatus,
  type QuestionAnnotationDto,
  type QuestionSourceAppearanceDto,
  type QuestionVersionDto,
  type RegionRect,
  type ResponseClassification,
  type SubmissionStatus,
} from "@/lib/contracts/question-bank";
import { type PrerequisiteVerificationTier, type VerificationBasis } from "@/lib/question-bank/semantic-ir";

export function mapAppearanceDto(row: {
  id: string;
  materialId: string;
  questionId: string;
  locatorFingerprint: string;
  questionNo: string;
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  hasCrossPage: boolean;
  hasSharedStem: boolean;
  regionsJson: string;
  maxScore: number | null;
  createdAt: Date;
  material: { title: string; pageCount: number | null; sourceKind: string; usageScope: string };
}): QuestionSourceAppearanceDto {
  const rawRegions = safeParseJson<unknown[]>(row.regionsJson, []);
  const regions: RegionRect[] = rawRegions.flatMap((entry) => {
    const res = RegionRectSchema.safeParse(entry);
    return res.success ? [res.data] : [];
  });
  return {
    id: row.id,
    materialId: row.materialId,
    materialTitle: row.material.title,
    materialPageCount: row.material.pageCount,
    sourceKind: SourceKindSchema.parse(row.material.sourceKind),
    usageScope: row.material.usageScope,
    questionId: row.questionId,
    locatorFingerprint: row.locatorFingerprint,
    questionNo: row.questionNo,
    sectionTitle: row.sectionTitle,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    hasCrossPage: row.hasCrossPage,
    hasSharedStem: row.hasSharedStem,
    regions,
    maxScore: row.maxScore,
    createdAt: row.createdAt.toISOString(),
  };
}

export type PrerequisiteVerificationMode = "any_active" | "teacher_only";

// Bound SQLite parameter lists, including Prisma's relation lookups.
export async function inSqlBatches<T>(ids:string[],load:(part:string[])=>Promise<T[]>) {
  const rows:T[]=[];
  for(let i=0;i<ids.length;i+=400)rows.push(...await load(ids.slice(i,i+400)));
  return rows;
}

export interface ResponseEvidenceLocator {
  sourceAppearance: {
    appearanceId: string;
    materialId: string;
    materialTitle: string;
    questionNo: string;
    pageStart: number | null;
    pageEnd: number | null;
    regions: RegionRect[];
  } | null;
  initialImageAssetId: string | null;
  initialLocator: unknown;
  revisedImageAssetId: string | null;
}

export interface QuestionResponseView extends ResponseLayersView {
  responseId: string;
  idempotencyKey: string;
  studentId: string;
  studentName: string;
  classId: string | null;
  className: string | null;
  sessionId: string | null;
  occurredAt: string;
  questionVersionId: string;
  questionVersionNumber: number;
  isOutdatedVersion: boolean;
  submissionStatus: SubmissionStatus;
  assistLevel: AssistLevel;
  outcome: Outcome;
  classification: ResponseClassification;
  evidenceLocators: ResponseEvidenceLocator;
}

export interface QuestionQueryItem {
  questionId: string;
  qualityFlags?: string[];
  subject: string;
  level: string;
  analysisStatus: QuestionAnalysisStatus;
  currentVersionId: string | null;
  currentVersion: QuestionVersionDto | null;
  appearances: QuestionSourceAppearanceDto[];
  annotations: QuestionAnnotationDto[];
  matchedResponses: QuestionResponseView[];
  responses: QuestionResponseView[];
  comparisonSummary: {
    totalResponses: number;
    classificationCounts: Record<ResponseClassification | "not_assigned" | "ungraded", number>;
    summaryText: string;
    items: Array<{
      responseId: string;
      studentId: string;
      studentName: string;
      classification: ResponseClassification;
      questionVersionId: string;
      questionVersionNumber: number;
      initialAnswerText: string | null;
      prompts: PromptEntry[];
      revisedAnswerText: string | null;
      teacherComment: string | null;
      evidenceLocators: ResponseEvidenceLocator;
    }>;
  };
  evidenceLocators: {
    appearances: Array<{
      appearanceId: string;
      materialId: string;
      materialTitle: string;
      questionNo: string;
      pageStart: number | null;
      pageEnd: number | null;
      hasCrossPage: boolean;
      hasSharedStem: boolean;
      regions: RegionRect[];
    }>;
    responses: Array<{
      responseId: string;
      studentId: string;
      studentName: string;
      classification: ResponseClassification;
      initialImageAssetId: string | null;
      initialLocator: unknown;
      revisedImageAssetId: string | null;
    }>;
  };
  selectionEvidence: {
    matchedTags: string[];
    verifiedPrerequisites: Array<{
      tag: string;
      dimension: string;
      source: AnnotationSource;
      evidence: string | null;
    }>;
    verificationTier?: PrerequisiteVerificationTier;
    verificationBasis?: VerificationBasis | null;
    materialAppearances: Array<{
      materialId: string;
      materialTitle: string;
      questionNo: string;
      pageStart: number | null;
      pageEnd: number | null;
    }>;
    usageCount: number;
    usedByExcludedStudents: boolean;
  };
}

export function buildResponseView(
  row: {
    id: string;
    idempotencyKey: string;
    studentId: string;
    classId: string | null;
    sessionId: string | null;
    occurredAt: string;
    questionVersionId: string;
    submissionStatus: string;
    assistLevel: string;
    outcome: string;
    classification: string;
    initialAnswerText: string | null;
    initialImageAssetId: string | null;
    initialLocatorJson: string | null;
    promptsJson: string;
    revisedAnswerText: string | null;
    revisedImageAssetId: string | null;
    score: number | null;
    maxScore: number | null;
    aiDiagnosisJson: string | null;
    teacherComment: string | null;
    student: { name: string };
    class: { name: string | null; code: string } | null;
    questionVersion: { versionNumber: number };
    sourceAppearance: {
      id: string;
      materialId: string;
      questionNo: string;
      pageStart: number | null;
      pageEnd: number | null;
      regionsJson: string;
      material: { title: string };
    } | null;
  },
  currentVersionId: string | null,
): QuestionResponseView {
  const layers = projectResponseLayers(row);
  const regions: RegionRect[] = row.sourceAppearance
    ? safeParseJson<unknown[]>(row.sourceAppearance.regionsJson, []).flatMap((entry) => {
      const parsed = RegionRectSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
    : [];

  return {
    responseId: row.id,
    idempotencyKey: row.idempotencyKey,
    studentId: row.studentId,
    studentName: row.student.name,
    classId: row.classId,
    className: row.class ? (row.class.name ?? row.class.code) : null,
    sessionId: row.sessionId,
    occurredAt: row.occurredAt,
    questionVersionId: row.questionVersionId,
    questionVersionNumber: row.questionVersion.versionNumber,
    isOutdatedVersion: currentVersionId !== null && row.questionVersionId !== currentVersionId,
    submissionStatus: SubmissionStatusSchema.parse(row.submissionStatus),
    assistLevel: AssistLevelSchema.parse(row.assistLevel),
    outcome: OutcomeSchema.parse(row.outcome),
    classification: ResponseClassificationSchema.parse(row.classification),
    ...layers,
    evidenceLocators: {
      sourceAppearance: row.sourceAppearance
        ? {
          appearanceId: row.sourceAppearance.id,
          materialId: row.sourceAppearance.materialId,
          materialTitle: row.sourceAppearance.material.title,
          questionNo: row.sourceAppearance.questionNo,
          pageStart: row.sourceAppearance.pageStart,
          pageEnd: row.sourceAppearance.pageEnd,
          regions,
        }
        : null,
      initialImageAssetId: row.initialImageAssetId,
      initialLocator: layers.originalLayer.initialLocator,
      revisedImageAssetId: row.revisedImageAssetId,
    },
  };
}

export function buildComparisonSummary(responses: QuestionResponseView[]): QuestionQueryItem["comparisonSummary"] {
  const state = (r: QuestionResponseView) => r.submissionStatus === "not_assigned" ? "not_assigned"
    : r.submissionStatus === "submitted" && r.outcome === "ungraded" ? "ungraded" : r.classification;
  const counts: QuestionQueryItem["comparisonSummary"]["classificationCounts"] = {
    ungraded: 0, not_assigned: 0,
    independent_correct: 0,
    prompted_correct: 0,
    prompted_wrong: 0,
    independent_wrong: 0,
    missing: 0,
    unknown: 0,
  };
  for (const r of responses) {
    counts[state(r)] += 1;
  }

  const parts = responses.map((r) => {
    const first = r.originalLayer.initialAnswerText ?? (r.originalLayer.initialImageAssetId ? "[图片作答]" : "[无原答]");
    const promptCount = r.originalLayer.prompts.length;
    const revised = r.originalLayer.revisedAnswerText;
    if (promptCount > 0 || revised) {
      const promptDesc = r.originalLayer.prompts.map((p) => p.promptText).join(" / ") || "有提示";
      return `${r.studentName}(${state(r)}): 首答=${first}; 提示=${promptDesc}; 修订=${revised ?? "无"}`;
    }
    return `${r.studentName}(${state(r)}): 首答=${first}`;
  });

  return {
    totalResponses: responses.length,
    classificationCounts: counts,
    summaryText: parts.join(" | "),
    items: responses.map((r) => ({
      responseId: r.responseId,
      studentId: r.studentId,
      studentName: r.studentName,
      classification: r.classification,
      questionVersionId: r.questionVersionId,
      questionVersionNumber: r.questionVersionNumber,
      initialAnswerText: r.originalLayer.initialAnswerText,
      prompts: r.originalLayer.prompts,
      revisedAnswerText: r.originalLayer.revisedAnswerText,
      teacherComment: r.teacherLayer.teacherComment,
      evidenceLocators: r.evidenceLocators,
    })),
  };
}

export const liveSession = {
  semester: { deletedAt: null }, OR: [{ classId: null }, { class: { deletedAt: null } }],
};

export const visibleResponses: Prisma.StudentQuestionResponseWhereInput = {
  AND: [
    { OR: [{ classId: null }, { class: { deletedAt: null, semester: { deletedAt: null } } }] },
    { OR: [{ sessionId: null }, { session: liveSession }] },
  ],
};
