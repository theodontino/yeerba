import {
  AnnotationSourceSchema, QuestionAnalysisStatusSchema, QuestionChangeKindSchema,
  QuestionCreatedBySchema, type QuestionAnnotationDto, type QuestionVersionDto,
} from "@/lib/contracts/question-bank";
import { optionLines } from "./paper-images";

function diagramIds(raw: string): string[] {
  try {
    const ids: unknown = JSON.parse(raw);
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

export function mapVersionDto(row: {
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
}): QuestionVersionDto {
  return {
    id: row.id,
    questionId: row.questionId,
    versionNumber: row.versionNumber,
    changeKind: QuestionChangeKindSchema.parse(row.changeKind),
    sharedStemText: row.sharedStemText,
    stemText: row.stemText,
    options: optionLines(row.optionsJson),
    answerText: row.answerText,
    analysisText: row.analysisText,
    analysisStatus: QuestionAnalysisStatusSchema.parse(row.analysisStatus),
    originalImageAssetId: row.originalImageAssetId,
    diagramAssetIds: diagramIds(row.diagramAssetIdsJson),
    createdBy: QuestionCreatedBySchema.parse(row.createdBy),
    changeNote: row.changeNote,
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapAnnotationDto(row: {
  id: string;
  questionId: string;
  questionVersionId?: string | null;
  dimension: string;
  tag: string;
  description: string | null;
  evidence: string | null;
  targetPart: string | null;
  source: string;
  supersedesId: string | null;
  isActive: boolean;
  createdAt: Date;
}): QuestionAnnotationDto {
  return {
    id: row.id,
    questionId: row.questionId,
    questionVersionId: row.questionVersionId ?? null,
    dimension: row.dimension,
    tag: row.tag,
    description: row.description,
    evidence: row.evidence,
    targetPart: row.targetPart,
    source: AnnotationSourceSchema.parse(row.source),
    supersedesId: row.supersedesId,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
  };
}
