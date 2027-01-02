import { createHash } from "node:crypto";
import { type Prisma, type PrismaClient } from "@/generated/prisma/client";
import { type ParsedStudent } from "@/lib/parser";
import { type DraftStructuredResult } from "@/lib/types";
import { isRegularSession } from "@/lib/session-semantics";
import { ApiError } from "@/lib/api-errors";

export const INTAKE_PARSER_VERSION = 5;

export type IntakeSource = "upload" | "inbox";
export type IntakeKind = "assistant_roster" | "step_classroom" | "assessment_pdf";
export type ScoreDimension = "A" | "B" | "C";
export type FeedbackIntakeDb = PrismaClient | Prisma.TransactionClient;

export interface FeedbackScoreCandidate {
  id: string;
  sourceKind: IntakeKind | "current_metric";
  sourceName: string;
  sourceId?: string;
  label: string;
  score: number;
}

export interface FeedbackScoreConflict {
  studentId: string;
  studentName: string;
  dimension: ScoreDimension;
  candidates: FeedbackScoreCandidate[];
}

export interface FeedbackAssessmentDuplicate {
  studentId: string;
  studentName: string;
  candidates: Array<{
    id: string;
    sourceName: string;
    label: string;
    scoreA: number;
    correctRate?: number;
  }>;
}

export interface FeedbackAttendanceConflict {
  studentId: string;
  studentName: string;
}

interface ExistingScoreSnapshot {
  metricId: string;
  scores: Record<ScoreDimension, number | null>;
}

export type ExistingScoreSnapshots = Record<string, ExistingScoreSnapshot>;

export interface IntakeFile {
  name: string;
  buffer: ArrayBuffer;
  source: IntakeSource;
}

export interface ExpandedFeedbackIntakeFile extends IntakeFile {
  displayName: string;
}

export interface FeedbackIntakeIssue {
  id: string;
  code: string;
  message: string;
  sourceName?: string;
  sourceId?: string;
  candidates?: Array<{ id: string; name: string; studentId: string }>;
  stage?: "class" | "student" | "session" | "fact";
  rowNumber?: number;
  reportedStudent?: { name: string; studentId: string };
  rosterHint?: string;
  scoreConflict?: FeedbackScoreConflict;
  assessmentDuplicate?: FeedbackAssessmentDuplicate;
  attendanceConflict?: FeedbackAttendanceConflict;
  severity: "requires_teacher" | "error";
}



export type FeedbackIntakeDecisionAction =
  | "ignore_source"
  | "accept_source"
  | "bind_student"
  | "skip_student"
  | "use_assistant"
  | "use_step"
  | "skip_attendance"
  | "merge_observation"
  | "use_observation"
  | "ignore_observation"
  | "edit_observation"
  | "select_pdf"
  | "use_score_candidate"
  | "skip_score";

export interface FeedbackIntakeDecision {
  issueId: string;
  action: FeedbackIntakeDecisionAction;
  studentId?: string;
  sourceName?: string;
  sourceId?: string;
  candidateId?: string;
  text?: string;
}

export interface FeedbackIntakeSummary {
  sourceCount: number;
  recognizedCount: number;
  ignoredCount: number;
  assistantFileCount: number;
  stepFileCount: number;
  assessmentFileCount: number;
  appliedStudentCount: number;
  assessmentStudentCount: number;
  issueCount: number;
}

export interface FeedbackIntakeInspection {
  sessionCode: string;
  sourceFingerprint: string;
  sourceManifest: Array<{ name: string; source: IntakeSource; kind: IntakeKind | "ignored"; size: number; sourceHash?: string; parserVersion: number }>;
  parsedResult: DraftStructuredResult;
  assessmentEvidence: Record<string, unknown>;
  existingScores: ExistingScoreSnapshots;
  issues: FeedbackIntakeIssue[];
  summary: FeedbackIntakeSummary;
  sourceFacts?: IntakeSourceFact[];
}

export interface IntakeSourceFact {
  key: string;
  sourceId?: string;
  kind: IntakeKind;
  sourceNames: string[];
  parsedResult?: DraftStructuredResult;
  assessmentEvidence?: Record<string, unknown>;
  assessmentScoreCandidates?: Record<string, {
    name: string;
    studentId: string;
    scoreA: number;
    sourceName: string;
    sourceId?: string;
  }>;
  issues: FeedbackIntakeIssue[];
  assistantMatch?: {
    matchedClass: boolean;
    matchedStudents: number;
    totalStudentRows: number;
    sessionStatus: "matched" | "missing" | "mismatch";
  };
  unresolvedStudents?: Array<{
    issueId: string;
    student: ParsedStudent;
    candidates: Array<{ id: string; name: string; studentId: string }>;
  }>;
  unresolvedObservations?: Array<{
    issueId: string;
    studentId: string;
    studentName: string;
    text: string;
  }>;
  unresolvedAssessments?: Array<{
    issueId: string;
    evidence: unknown;
    scoreA?: number;
    candidates?: Array<{ id: string; name: string; studentId: string }>;
  }>;
}

export interface IntakeSnapshot {
  parsedResult?: DraftStructuredResult;
  assessmentEvidence?: Record<string, unknown>;
  existingScores?: ExistingScoreSnapshots;
  sourceFacts?: IntakeSourceFact[];
  decisions?: FeedbackIntakeDecision[];
  applied?: boolean;
  scopeConfirmation?: FeedbackScopeConfirmation;
}

export interface FeedbackScopeConfirmation {
  classId: string;
  sessionCode: string;
  studentIds: string[];
  confirmedAt: string;
}

export interface FeedbackIntakeRunView {
  id: string;
  sessionCode: string;
  status: string;
  sourceFingerprint: string;
  sourceManifest: Array<Record<string, unknown>>;
  appliedSummary: Record<string, unknown>;
  issues: FeedbackIntakeIssue[];
  planId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export function sha256(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest("hex");
}

export function issue(code: string, message: string, sourceName?: string, severity: FeedbackIntakeIssue["severity"] = "requires_teacher", candidates?: FeedbackIntakeIssue["candidates"]): FeedbackIntakeIssue {
  return {
    id: `${code}:${sourceName ?? "run"}:${sha256(message).slice(0, 10)}`,
    code,
    message,
    ...(sourceName ? { sourceName } : {}),
    ...(candidates?.length ? { candidates } : {}),
    severity,
  };
}

export function withSourceId(item: FeedbackIntakeIssue, sourceId: string): FeedbackIntakeIssue {
  return { ...item, id: `${item.id}:${sourceId}`, sourceId };
}

export function normalizeDraftStudent(value: ParsedStudent): DraftStructuredResult["students"][number] {
  return {
    name: value.name,
    ...(value.studentId ? { studentId: value.studentId } : {}),
    scores: value.scores,
    events: value.events,
    communication: null,
    ...(value.present === undefined ? {} : { present: value.present }),
    ...(value.teacherInterventions?.length ? { teacherInterventions: value.teacherInterventions } : {}),
    attentionSignals: [],
  };
}

export async function loadSession(db: FeedbackIntakeDb, sessionCode: string) {
  const session = await db.classSession.findUnique({
    where: { code: sessionCode },
    include: { class: { select: { id: true, code: true, name: true } } },
  });
  if (!session?.classId || !session.class) throw new Error("课次不存在或未关联班级");
  if (!isRegularSession(session)) throw new ApiError("检查点课次不能用于反馈", 400, "invalid_request", false);
  const roster = await db.student.findMany({
    where: { enrollments: { some: { semesterId: session.semesterId, classId: session.classId, rosterStatus: "ACTIVE" } } },
    select: { id: true, name: true, studentId: true },
    orderBy: { studentId: "asc" },
  });
  if (!roster.length) throw new Error("当前课次班级没有 ACTIVE 学生");
  const metrics = await db.sessionMetric.findMany({
    where: { sessionId: session.id, studentId: { in: roster.map((student) => student.id) } },
    select: { id: true, studentId: true, scoreA: true, scoreB: true, scoreC: true },
  });
  const businessIdByStudentId = new Map(roster.map((student) => [student.id, student.studentId]));
  const existingScores = Object.fromEntries(metrics.flatMap((metric) => {
    const studentId = businessIdByStudentId.get(metric.studentId);
    return studentId ? [[studentId, {
      metricId: metric.id,
      scores: { A: metric.scoreA, B: metric.scoreB, C: metric.scoreC },
    }] as const] : [];
  })) satisfies ExistingScoreSnapshots;
  return { session, roster, existingScores };
}
