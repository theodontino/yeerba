import type { LessonReview } from "@/lib/contracts/grading";

export type ExamMaterial = {
  title: string;
  locator: string;
  link: string;
  kind: "outline" | "lecture" | "handout" | "slides" | "textbook";
  edition?: "苏教版" | "人教版" | "鲁科版" | "沪科版";
  match: "question" | "tag" | "title" | "body";
};

export type ExamCoverageEvidence = {
  kind: "usage" | "grading" | "responses" | "classroom";
  label: string;
  link: string;
  date: string;
  modes: LessonReview["guidance"][number]["mode"][];
  scope?: "question" | "part";
};

export type ExamCoverage = {
  scope: "question" | "part";
  assigned: number;
  submitted: number;
  graded: number;
  correct: number;
  independent: number;
  independentCorrect: number;
  guided: number;
  missing: number;
  unknown: number;
  taught: number;
  practiced: number;
  evidence: ExamCoverageEvidence[];
};

export type ExamKnowledgeNode = {
  topic: string;
  definition?: string;
  aliases: string[];
  parent: string | null;
  prerequisites: string[];
  patterns: { name: string; count: number; rowIds: string[] }[];
  materials: ExamMaterial[];
  coverage?: ExamCoverage;
  relatedClassroom?: ExamCoverageEvidence[];
};
