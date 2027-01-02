import { z } from "zod";

export interface LessonFeedbackMaterial {
  version: 1;
  sessionCode?: string;
  scriptLessonNumber?: number;
  semesterScriptSource?: {
    lessonNumber: number;
    libraryUpdatedAt: string;
  };
  perfectPrivateTemplate?: string;
  errorPrivateTemplate?: string;
  lessonSummary?: string;
  lessonSummarySourceHash?: string;
  lessonSummaryStatus?: "model" | "fallback";
  groupFeedbackRaw: string;
  assessmentBriefRaw: string;
  lessonTitle: string;
  classroomContent: string[];
  classroomFocus: string[];
  classroomExplanation: string[];
  homework: string[];
  assessmentFocus: string[];
  correctionAdvice: string[];
  otherNotes: string[];
}

export interface AssessmentKnowledgePoint {
  name: string;
  questionCount: number;
  correctRate: number;
  cohortAverageRate: number | null;
}

export interface AssessmentWrongItem {
  questionNumber: string;
  studentAnswer: string;
  correctAnswer: string;
  knowledgePoints: string[];
}

export interface StudentAssessmentEvidence {
  sourceType?: "assessment_pdf" | "classroom_practice";
  sessionCode?: string;
  studentId?: string;
  reportTitle: string;
  reportDate: string;
  totalQuestions: number;
  correctRate: number;
  cohortAverageRate: number | null;
  knowledgePoints: AssessmentKnowledgePoint[];
  wrongItems: AssessmentWrongItem[];
  similarPracticeCount: number;
}

const text = (max: number) => z.string().max(max);
const requiredText = (max: number) => text(max).trim().min(1);
const count = z.number().int().min(0).max(10000);
const rate = z.number().finite().min(0).max(100);
const optionalRate = rate.nullable();

export const LessonFeedbackMaterialSchema: z.ZodType<LessonFeedbackMaterial> = z.object({
  version: z.literal(1),
  sessionCode: text(128).optional(),
  scriptLessonNumber: z.number().int().min(1).max(1000).optional(),
  semesterScriptSource: z.object({
    lessonNumber: z.number().int().min(1).max(1000),
    libraryUpdatedAt: requiredText(100),
  }).optional(),
  perfectPrivateTemplate: text(100000).optional(),
  errorPrivateTemplate: text(100000).optional(),
  lessonSummary: text(2000).optional(),
  lessonSummarySourceHash: text(64).optional(),
  lessonSummaryStatus: z.enum(["model", "fallback"]).optional(),
  groupFeedbackRaw: text(100000),
  assessmentBriefRaw: text(100000),
  lessonTitle: text(2000),
  classroomContent: z.array(text(2000)).max(100),
  classroomFocus: z.array(text(2000)).max(100),
  classroomExplanation: z.array(text(2000)).max(100),
  homework: z.array(text(2000)).max(100),
  assessmentFocus: z.array(text(2000)).max(100),
  correctionAdvice: z.array(text(2000)).max(100),
  otherNotes: z.array(text(2000)).max(100),
});

export const StudentAssessmentEvidenceSchema: z.ZodType<StudentAssessmentEvidence> = z.object({
  sourceType: z.enum(["assessment_pdf", "classroom_practice"]).optional(),
  sessionCode: text(128).optional(),
  studentId: text(200).optional(),
  reportTitle: text(2000),
  reportDate: text(128),
  totalQuestions: count,
  correctRate: rate,
  cohortAverageRate: optionalRate,
  knowledgePoints: z.array(z.object({
    name: requiredText(500),
    questionCount: count,
    correctRate: rate,
    cohortAverageRate: optionalRate,
  })).max(200),
  wrongItems: z.array(z.object({
    questionNumber: requiredText(100),
    studentAnswer: text(2000),
    correctAnswer: text(2000),
    knowledgePoints: z.array(requiredText(500)).max(50),
  })).max(1000),
  similarPracticeCount: count,
});

export const AssessmentEvidenceRecordSchema = z.record(
  z.string().max(200),
  StudentAssessmentEvidenceSchema,
).refine((value) => Object.keys(value).length <= 200, {
  message: "assessmentEvidence cannot contain more than 200 students",
});
