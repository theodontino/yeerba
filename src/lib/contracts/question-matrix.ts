import type { AssistLevel, Outcome, MatrixClassification, PromptEntry, ResponseClassification, SubmissionStatus } from "./question-bank";

// Both the gradebook and the question drawer read the same version, response
// layers and denominators. A selected but uncollected cell is a view, not a submission.
export type DenominatorMode = "submitted" | "assigned";
export type QuestionVersionMode = "latest" | "all";
export type EvidenceQuality = "has_explanation" | "option_only" | "image_only" | "missing_evidence";

export interface ResponseLayersView {
  originalLayer: {
    initialAnswerText: string | null;
    initialImageAssetId: string | null;
    initialLocator: unknown;
    prompts: PromptEntry[];
    revisedAnswerText: string | null;
    revisedImageAssetId: string | null;
  };
  gradingLayer: {
    score: number | null;
    maxScore: number | null;
    outcome: Outcome;
  };
  aiDiagnosisLayer: unknown;
  teacherLayer: {
    teacherComment: string | null;
  };
}

export interface RateMetric {
  numerator: number;
  denominator: number;
  ratio: number | null;
  display: string;
}

export interface MatrixCell extends ResponseLayersView {
  sheet?:{no:number;classModes:(keyof typeof import("@/lib/contracts/grading").modeLabel)[]};
  responseId: string | null;
  questionId: string;
  questionVersionId: string | null;
  questionVersionNumber: number | null;
  isOutdatedVersion: boolean;
  sessionId: string | null;
  sourceAppearanceId: string | null;
  occurredAt: string | null;
  submissionStatus: SubmissionStatus | "not_collected";
  assistLevel: AssistLevel;
  outcome: Outcome;
  classification: ResponseClassification;
  evidenceQuality: EvidenceQuality;
  attemptCount: number;
}

export interface MatrixRow {
  sessionId: string | null;
  sessionCode: string | null;
  studentId: string;
  studentName: string;
  studentCode: string;
  classId: string | null;
  className: string | null;
  cells: Record<string, MatrixCell>;
}

// Grading and assistance are independent. A marked choice can have no assistance record.
export interface MatrixGrading {
  gradedCount: number;
  correctCount: number;
  correctRateByGraded: RateMetric;
  independentGradedCount: number;
  independentCorrectRate: RateMetric;
}

export interface MatrixSummary extends MatrixGrading {
  aggregation: "latest_per_student_class_session_question";
  ungradedCount: number;
  unknownCount: number;
  studentCount: number;
  questionCount: number;
  submittedCount: number;
  assignedCount: number;
  independentCorrectCount: number;
  independentCorrectRateBySubmitted: RateMetric;
  independentCorrectRateByAssigned: RateMetric;
  classificationCounts: Record<ResponseClassification, number>;
  submissionStatusCounts: Record<SubmissionStatus | "not_collected", number>;
  evidenceCredibilitySummary: {
    totalSubmitted: number;
    withExplanationCount: number;
    optionOnlyCount: number;
    imageOnlyCount: number;
    missingEvidenceCount: number;
    insufficientEvidenceCount: number;
    promptedCorrectBreakdown: {
      total: number;
      withExplanationCount: number;
      optionOnlyCount: number;
      imageOnlyCount: number;
      missingEvidenceCount: number;
      insufficientEvidenceCount: number;
      explainedStudentIds: string[];
      insufficientStudentIds: string[];
      commonInitialExpressions: Array<{
        expression: string;
        count: number;
        studentIds: string[];
      }>;
    };
  };
}

export interface MatrixColumn {
  questionId: string;
  subject: string;
  level: string;
  currentVersionId: string | null;
  currentVersionNumber: number | null;
  stemText: string | null;
  appearancesSummary: Array<{
    materialId: string;
    materialTitle: string;
    questionNo: string;
    pageStart: number | null;
    pageEnd: number | null;
  }>;
  questionStats: MatrixGrading & Pick<MatrixSummary,
    "unknownCount"|"ungradedCount"|"submittedCount"|"assignedCount"|"independentCorrectCount"|
    "independentCorrectRateBySubmitted"|"independentCorrectRateByAssigned"|"classificationCounts">;
}

export interface QuestionResponseMatrixResult {
  filters: {
    semesterId?: string;
    classIds: string[];
    questionIds: string[];
    studentIds: string[];
    sessionIds: string[];
    classifications: MatrixClassification[];
    questionVersionMode: QuestionVersionMode;
  };
  columns: MatrixColumn[];
  rows: MatrixRow[];
  summary: MatrixSummary;
}
