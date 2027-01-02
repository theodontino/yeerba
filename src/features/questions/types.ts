import type { ResponseClassification, SubmissionStatus as SavedSubmission } from "@/lib/contracts/question-bank";
import type { ParsedQuestionCandidate as Candidate } from "@/lib/question-bank/paper-parser";
import type * as Matrix from "@/lib/contracts/question-matrix";
import type { RateMetric, ResponseLayersView } from "@/lib/contracts/question-matrix";
import type { IntakeSheet } from "@/lib/contracts/question-intake";
import type { MaterialReview } from "@/lib/contracts/material-review";
import type { QuestionGroup } from "@/lib/question-bank/question-groups";
export type { PromptEntry, ResponseClassification } from "@/lib/contracts/question-bank";
export type { DenominatorMode, QuestionVersionMode, RateMetric, ResponseLayersView } from "@/lib/contracts/question-matrix";
export type SubmissionStatus = SavedSubmission | "not_collected";

// Historic snapshots lack some grading metrics and per-student evidence.
// Keep this relaxation local to display. Newly computed reports are complete.
export type MatrixCell = Omit<Matrix.MatrixCell,"sourceAppearanceId">;
export type MatrixRow = Omit<Matrix.MatrixRow,"cells"> & {cells:Record<string,MatrixCell>};
type ColumnAdditions = keyof Matrix.MatrixGrading | "unknownCount" | "ungradedCount";
type Stats = Matrix.MatrixColumn["questionStats"];
export type MatrixColumn = Omit<Matrix.MatrixColumn,"questionStats"> & {
  questionStats: Omit<Stats,ColumnAdditions> & Partial<Pick<Stats,ColumnAdditions>>;
};
type Evidence = Matrix.MatrixSummary["evidenceCredibilitySummary"];
export type MatrixSummary = Omit<Matrix.MatrixSummary,keyof Matrix.MatrixGrading | "aggregation" | "evidenceCredibilitySummary"> &
  Partial<Matrix.MatrixGrading> & {
    evidenceCredibilitySummary: Omit<Evidence,"promptedCorrectBreakdown"> & {
      promptedCorrectBreakdown: Omit<Evidence["promptedCorrectBreakdown"],
        "explainedStudentIds"|"insufficientStudentIds"|"commonInitialExpressions">;
    };
  };
export interface QuestionResponseMatrixResult {
  filters: Matrix.QuestionResponseMatrixResult["filters"];
  columns: MatrixColumn[];
  rows: MatrixRow[];
  summary: MatrixSummary;
}

export type PickedPaperQuestion={questionId:string;versionId:string;stem:string;versionHash?:string;stale?:boolean;versionNumber?:number;scopeWarnings?:string[]};

export type ReviewData = {
  material: { id: string; title: string; fileAssetId: string | null; pageCount: number; sourceKind: string };
  groups?:QuestionGroup[];
  questions: Candidate[];
  pages: Array<{ pageNumber: number; width: number; height: number }>;
  pageRasterAssetIds: string[];
  manualRegionReason: string | null;
  capturedQuestionNos: string[];
  captured: Array<PickedPaperQuestion & { no: string }>;
  intake: IntakeSheet;
  pdf: boolean;
  docx: boolean;
  layoutPending?: boolean;
  agentCanSearch?: boolean;
  revision: string;
  review?: MaterialReview;
  companions: { id: string; title: string }[];
  answerRasters: string[];
};

export interface QuestionVersionData {
  id: string;
  questionId: string;
  versionNumber: number;
  changeKind: string;
  sharedStemText: string | null;
  stemText: string;
  options: string[];
  answerText: string | null;
  analysisText: string | null;
  analysisStatus: "complete" | "pending_supplement";
  originalImageAssetId: string | null;
  diagramAssetIds: string[];
  createdBy: string;
  changeNote: string | null;
  createdAt: string;
}

export interface QuestionAppearanceData {
  id: string;
  materialId: string;
  materialTitle: string;
  materialPageCount?: number | null;
  sourceKind: string;
  usageScope: string;
  questionNo: string;
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  hasCrossPage: boolean;
  hasSharedStem: boolean;
}

export interface QuestionDetailResponseData extends ResponseLayersView {
  responseId: string;
  studentId: string;
  studentName: string;
  className: string | null;
  occurredAt: string;
  questionVersionId: string;
  questionVersionNumber: number;
  isOutdatedVersion: boolean;
  classification: ResponseClassification;
  submissionStatus: SubmissionStatus;
  versionComparison: {
    responseVersionId: string;
    responseVersionNumber: number;
    currentVersionId: string | null;
    currentVersionNumber: number | null;
    isOutdated: boolean;
    notice: string | null;
  };
}

export interface QuestionDetailData {
  id: string;
  subject: string;
  level: string;
  currentVersionId: string | null;
  analysisStatus: "complete" | "pending_supplement";
  currentVersion: QuestionVersionData | null;
  versions: QuestionVersionData[];
  displayByVersion?: Record<string, import("@/lib/question-bank/paper-images").BoundContent>;
  appearances: QuestionAppearanceData[];
  responses: QuestionDetailResponseData[];
  actualUsageCount: number;
  activeShortlistCount: number;
}

export interface SeenSummaryEntry {
  studentId: string;
  studentName: string;
  seenStatus: "seen" | "no_record";
  source: "response" | "usage_record" | null;
  lastClassification: ResponseClassification | null;
  occurredAt: string | null;
  displayLabel: string;
}

export const CLASSIFICATION_META: Record<
  ResponseClassification,
  { label: string; shortLabel: string; tone: "success" | "info" | "warning" | "danger" | "neutral" }
> = {
  independent_correct: { label: "独立答对", shortLabel: "独立对", tone: "success" },
  prompted_correct: { label: "提示后答对", shortLabel: "提示对", tone: "info" },
  prompted_wrong: { label: "提示后仍错", shortLabel: "提示错", tone: "danger" },
  independent_wrong: { label: "独立答错", shortLabel: "独立错", tone: "danger" },
  missing: { label: "未交", shortLabel: "未交", tone: "warning" },
  unknown: { label: "判定未知", shortLabel: "未知", tone: "neutral" },
};

export function formatRatePercent(rate: RateMetric): string {
  if (rate.ratio === null) return "—";
  return `${Math.round(rate.ratio * 100)}%`;
}
