import { type PrismaClient } from "@/generated/prisma/client";
import { processDraftReview } from "@/services/review-service";
import { createFeedbackPlan, getFeedbackPlan } from "@/services/feedback-plan-service";
import { type FeedbackPlanCreateInput } from "@/lib/feedback-plan";
import { LessonFeedbackMaterialSchema } from "@/lib/contracts/feedback";
import { isBlockingFeedbackIntakeIssue, isSourceScopedBoundaryIssue } from "@/lib/feedback-intake-rules";
import { prisma } from "@/lib/prisma";
import { assertSessionAvailable } from "@/services/academic-scope-recycle-service";
import { isRegularSession } from "@/lib/session-semantics";
import { ApiError } from "@/lib/api-errors";
import { isExplicitNoneMaterialSnapshot } from "@/services/common-material-service";
import {
  readInboxFiles,
} from "./feedback-intake-files";
import {
  type IntakeFile,
  type FeedbackIntakeInspection,
  type FeedbackIntakeDb,
  type FeedbackIntakeRunView,
  type IntakeSnapshot,
  type FeedbackIntakeDecision,
  type FeedbackIntakeIssue,
  loadSession,
  type FeedbackScopeConfirmation,
} from "./feedback-intake-model";
import {
  selectedAssessmentDuplicateCandidate,
  mergeParsedResults,
} from "./feedback-intake-matching";
import {
  inspectFeedbackIntakeInternal,
} from "./feedback-intake-inspection";
export {
  expandFeedbackIntakeFiles,
  classifyFeedbackIntakeFile,
} from "./feedback-intake-files";
export {
  type IntakeKind,
  type FeedbackIntakeDb,
  type FeedbackScoreCandidate,
  type FeedbackScoreConflict,
  type FeedbackAssessmentDuplicate,
  type FeedbackAttendanceConflict,
  type IntakeFile,
  type ExpandedFeedbackIntakeFile,
  type FeedbackIntakeIssue,
  type FeedbackIntakeDecisionAction,
  type FeedbackIntakeDecision,
  type FeedbackIntakeSummary,
  type FeedbackIntakeInspection,
  type FeedbackScopeConfirmation,
  type FeedbackIntakeRunView,
} from "./feedback-intake-model";
export {
  resolveIntakeStudentIdentity,
} from "./feedback-intake-matching";

export async function inspectFeedbackIntake(input: { sessionCode: string; files: IntakeFile[]; db?: PrismaClient }): Promise<FeedbackIntakeInspection> {
  const db = input.db ?? prisma;
  const session = await db.classSession.findUnique({ where: { code: input.sessionCode }, select: { id: true } });
  if (!session) throw new Error("反馈材料目标课次不存在");
  await assertSessionAvailable(session.id, db);
  return inspectFeedbackIntakeInternal(input);
}

function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function isPrismaClientDb(db: FeedbackIntakeDb): db is PrismaClient {
  return "$connect" in db && "$disconnect" in db;
}

type CommonMaterialSelection =
  | { mode: "linked_revision"; revisionId: string }
  | { mode: "session_snapshot" }
  | { mode: "none" };

async function confirmedMaterialForSession(
  sessionId: string,
  db: FeedbackIntakeDb,
  selection?: CommonMaterialSelection,
  legacyRevisionId?: string,
) {
  const session = await db.classSession.findUnique({ where: { id: sessionId }, select: { commonMaterialSnapshot: true } });
  const explicitNone = isExplicitNoneMaterialSnapshot(session?.commonMaterialSnapshot);
  // A per-session opt-out is authoritative when no newer explicit shared
  // revision was selected. It does not mutate the linked GroupLesson.
  if (explicitNone && (!selection || selection.mode === "session_snapshot" || selection.mode === "none")) return null;
  const link = await db.groupLessonSession.findUnique({
    where: { sessionId },
    include: { groupLesson: { include: { revisions: { orderBy: { revision: "desc" }, take: 1 } } } },
  });
  const revisionId = selection?.mode === "linked_revision" ? selection.revisionId : legacyRevisionId;
  const selectedRevision = revisionId
    ? await db.groupLessonRevision.findUnique({ where: { id: revisionId }, select: { id: true, groupLessonId: true, materialSnapshot: true } })
    : null;
  if (selection?.mode === "linked_revision" && (!selectedRevision || !link || selectedRevision.groupLessonId !== link.groupLessonId)) {
    throw new Error("共同课修订未确认或未关联当前课次");
  }
  if (selection?.mode === "none") return null;
  if (selection?.mode === "session_snapshot") {
    if (link) throw new Error("当前课次已关联共同课，请选择当前共同课修订或明确不使用");
    const parsedSession = session?.commonMaterialSnapshot ? parseJson(session.commonMaterialSnapshot, null) : null;
    const sessionMaterial = LessonFeedbackMaterialSchema.safeParse(parsedSession);
    return sessionMaterial.success ? sessionMaterial.data : null;
  }
  const raw = selectedRevision?.materialSnapshot ?? link?.groupLesson.revisions[0]?.materialSnapshot;
  if (!raw) return null;
  const parsed = LessonFeedbackMaterialSchema.safeParse(parseJson(raw, null));
  return parsed.success ? parsed.data : null;
}

function view(run: { id: string; sessionCode: string; status: string; sourceFingerprint: string; sourceManifest: string; appliedSummary: string; issues: string; createdAt: Date; updatedAt: Date }): FeedbackIntakeRunView {
  return {
    id: run.id,
    sessionCode: run.sessionCode,
    status: run.status,
    sourceFingerprint: run.sourceFingerprint,
    sourceManifest: parseJson(run.sourceManifest, []),
    appliedSummary: parseJson(run.appliedSummary, {}),
    issues: parseJson(run.issues, []),
    // Compatibility field only. Plan lineage lives in plan snapshots/history;
    // the retained database column is no longer a production pointer.
    planId: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export async function getFeedbackIntakeRun(id: string, db: PrismaClient = prisma) {
  const run = await db.feedbackIntakeRun.findUnique({ where: { id } });
  if (run) {
    const session = await db.classSession.findUnique({ where: { code: run.sessionCode }, select: { id: true } });
    if (session) await assertSessionAvailable(session.id, db);
  }
  return run ? view(run) : null;
}

export async function createOrGetFeedbackIntakeRun(input: { sessionCode: string; files: IntakeFile[]; runId?: string; db?: PrismaClient }) {
  const db = input.db ?? prisma;
  const targetSession = await db.classSession.findUnique({ where: { code: input.sessionCode }, select: { id: true } });
  if (!targetSession) throw new Error("反馈材料目标课次不存在");
  await assertSessionAvailable(targetSession.id, db);
  const previousRun = input.runId ? await db.feedbackIntakeRun.findUnique({ where: { id: input.runId } }) : null;
  if (input.runId && !previousRun) throw new Error("反馈材料运行不存在");
  if (previousRun && previousRun.sessionCode !== input.sessionCode) throw new Error("不能把材料追加到另一课次");
  const previousSnapshot = previousRun ? parseJson<IntakeSnapshot>(previousRun.appliedSummary, {}) : undefined;
  const inspection = await inspectFeedbackIntakeInternal(input, previousRun ? { sourceManifest: parseJson(previousRun.sourceManifest, []), snapshot: previousSnapshot ?? {} } : undefined);
  if (previousRun) {
    if (input.files.length === 0) {
      return {
        run: view(previousRun),
        inspection: { ...inspection, sourceFingerprint: previousRun.sourceFingerprint },
        duplicate: true,
      };
    }
    // Inbox scans can present the same files again. If no source changed, keep
    // the teacher's confirmation, decisions and saved scope exactly as-is.
    if (inspection.sourceFingerprint === previousRun.sourceFingerprint) {
      return { run: view(previousRun), inspection, duplicate: true };
    }
    // A browser can restore an older empty/partial run while another tab (or a
    // previous scan) has already persisted the same complete source batch. The
    // fingerprint is intentionally unique, so reuse that canonical run instead
    // of updating into a unique-constraint error.
    const canonical = await db.feedbackIntakeRun.findFirst({
      where: { sourceFingerprint: inspection.sourceFingerprint, id: { not: previousRun.id } },
      orderBy: { updatedAt: "desc" },
    });
    if (canonical) return { run: view(canonical), inspection, duplicate: true };
    try {
      const updated = await db.feedbackIntakeRun.update({
        where: { id: previousRun.id },
        data: {
          sourceFingerprint: inspection.sourceFingerprint,
          sourceManifest: JSON.stringify(inspection.sourceManifest),
          status: inspection.issues.length ? "needs_review" : "ready",
          issues: JSON.stringify(inspection.issues),
          appliedSummary: JSON.stringify({ ...inspection.summary, parsedResult: inspection.parsedResult, assessmentEvidence: inspection.assessmentEvidence, existingScores: inspection.existingScores, sourceFacts: inspection.sourceFacts, decisions: [], applied: false }),
        },
      });
      return { run: view(updated), inspection, duplicate: false };
    } catch (error) {
      const isFingerprintConflict = error instanceof Error
        && error.message.includes("Unique constraint failed on the fields: (`sourceFingerprint`)");
      if (isFingerprintConflict) {
        const canonical = await db.feedbackIntakeRun.findUnique({ where: { sourceFingerprint: inspection.sourceFingerprint } });
        if (canonical) return { run: view(canonical), inspection, duplicate: true };
      }
      throw error;
    }
  }
  const existing = await db.feedbackIntakeRun.findUnique({ where: { sourceFingerprint: inspection.sourceFingerprint } });
  if (existing) return { run: view(existing), inspection, duplicate: true };
  try {
    const run = await db.feedbackIntakeRun.create({
      data: {
        sessionCode: input.sessionCode,
        sourceFingerprint: inspection.sourceFingerprint,
        sourceManifest: JSON.stringify(inspection.sourceManifest),
        status: inspection.issues.length ? "needs_review" : "ready",
        issues: JSON.stringify(inspection.issues),
        appliedSummary: JSON.stringify({ ...inspection.summary, parsedResult: inspection.parsedResult, assessmentEvidence: inspection.assessmentEvidence, existingScores: inspection.existingScores, sourceFacts: inspection.sourceFacts, decisions: [], applied: false }),
      },
    });
    return { run: view(run), inspection, duplicate: false };
  } catch (error) {
    // Two scans may pass the read-before-create check concurrently. Treat a
    // Prisma unique conflict as the same idempotent duplicate case.
    const isFingerprintConflict = error instanceof Error
      && error.message.includes("Unique constraint failed on the fields: (`sourceFingerprint`)");
    if (isFingerprintConflict) {
      const canonical = await db.feedbackIntakeRun.findUnique({ where: { sourceFingerprint: inspection.sourceFingerprint } });
      if (canonical) return { run: view(canonical), inspection, duplicate: true };
    }
    throw error;
  }
}

/**
 * Starts or resumes intake without adding another file source. Existing
 * SessionMetric, Attendance and Event rows remain the source of truth for the
 * feedback context; confirming this run only records that there are no new
 * material facts to apply.
 */
export async function prepareFeedbackIntakeFromExistingFacts(input: {
  sessionCode: string;
  runId?: string;
  db?: PrismaClient;
}) {
  return createOrGetFeedbackIntakeRun({ ...input, files: [] });
}

export async function applyFeedbackIntakeRun(id: string, db: FeedbackIntakeDb = prisma, decisions: FeedbackIntakeDecision[] = []) {
  const execute = async (tx: FeedbackIntakeDb) => {
    const run = await tx.feedbackIntakeRun.findUnique({ where: { id } });
  if (!run) throw new Error("反馈材料运行不存在");
  const snapshot = parseJson<IntakeSnapshot>(run.appliedSummary, {});
  const allDecisions = [...(snapshot.decisions ?? []).filter((old) => !decisions.some((next) => next.issueId === old.issueId)), ...decisions];
  if (run.status === "applied" || snapshot.applied === true) return view(run);
  const runIssues = parseJson<FeedbackIntakeIssue[]>(run.issues, []);
  const dynamicIssueCodes = new Set(["score_conflict", "assessment_duplicate", "attendance_conflict"]);
  const knownSourceDecision = (decision: FeedbackIntakeDecision) => runIssues.some((item) => (
    item.id === decision.issueId && item.code !== "assessment_duplicate"
  ));
  const recomputeDynamicIssuesFirst = allDecisions.some((decision) => (
    decision.action === "bind_student"
    || decision.action === "skip_student"
    || ((decision.action === "ignore_source" || decision.action === "accept_source") && knownSourceDecision(decision))
  ));
  let issueCatalog = runIssues;
  const resolvedByDecision = (item: FeedbackIntakeIssue) => {
    const decision = allDecisions.find((candidate) => candidate.issueId === item.id);
    if (!decision) return false;
    if (item.code === "assessment_duplicate") {
      return Boolean(selectedAssessmentDuplicateCandidate(item.assessmentDuplicate, decision));
    }
    if (item.code === "attendance_conflict") {
      return ["use_assistant", "use_step", "skip_attendance"].includes(decision.action)
        && Boolean(item.attendanceConflict?.studentId)
        && decision.studentId === item.attendanceConflict?.studentId;
    }
    if (item.code !== "score_conflict") return true;
    if (decision.action === "skip_score") {
      return Boolean(item.scoreConflict?.candidates.some((candidate) => candidate.sourceKind === "current_metric"));
    }
    if (decision.action !== "use_score_candidate") return false;
    const selected = item.scoreConflict?.candidates.find((candidate) => candidate.id === decision.candidateId);
    if (!selected) return false;
    if (selected.sourceKind !== "assessment_pdf" || !selected.sourceId) return true;
    const duplicateIssue = issueCatalog.find((candidate) => (
      candidate.code === "assessment_duplicate"
      && candidate.assessmentDuplicate?.candidates.some((pdf) => pdf.id === selected.sourceId)
    ));
    if (!duplicateIssue) return true;
    const duplicateDecision = allDecisions.find((candidate) => candidate.issueId === duplicateIssue.id);
    return selectedAssessmentDuplicateCandidate(duplicateIssue.assessmentDuplicate, duplicateDecision)?.id === selected.sourceId;
  };
  const ignoredSourceIds = new Set(allDecisions.filter((decision) => decision.action === "ignore_source" && decision.sourceId && knownSourceDecision(decision)).map((decision) => decision.sourceId!));
  const ignoredSources = new Set(allDecisions.filter((decision) => decision.action === "ignore_source" && !decision.sourceId && decision.sourceName && knownSourceDecision(decision)).map((decision) => decision.sourceName!));
  const acceptedSourceIds = new Set(allDecisions.filter((decision) => decision.action === "accept_source" && decision.sourceId && knownSourceDecision(decision)).map((decision) => decision.sourceId!));
  const acceptedSources = new Set(allDecisions.filter((decision) => decision.action === "accept_source" && !decision.sourceId && decision.sourceName && knownSourceDecision(decision)).map((decision) => decision.sourceName!));
  const resolvedBySource = (item: FeedbackIntakeIssue) => item.code !== "assessment_duplicate" && Boolean(item.sourceName && (
    (item.sourceId ? ignoredSourceIds.has(item.sourceId) : ignoredSources.has(item.sourceName))
    || ((item.sourceId ? acceptedSourceIds.has(item.sourceId) : acceptedSources.has(item.sourceName)) && isSourceScopedBoundaryIssue(item))
  ));
  const unresolved = runIssues.filter((item) => (
    isBlockingFeedbackIntakeIssue(item)
    && !(recomputeDynamicIssuesFirst && dynamicIssueCodes.has(item.code))
    && !resolvedByDecision(item)
    && !resolvedBySource(item)
  ));
  if (unresolved.length) throw new Error(`还有 ${unresolved.length} 项材料异常未处理，请先完成事实确认`);
  const { existingScores: liveExistingScores } = await loadSession(tx, run.sessionCode);
  const scoreBaseline = snapshot.existingScores ?? liveExistingScores;
  const merged = snapshot.sourceFacts?.length
    ? mergeParsedResults(snapshot.sourceFacts, allDecisions, scoreBaseline)
    : {
      parsedResult: snapshot.parsedResult ?? { students: [], alert_suggestion: "" },
      assessmentEvidence: snapshot.assessmentEvidence ?? {},
      issues: [],
    };
  const latestIssues = [
    ...runIssues.filter((item) => !dynamicIssueCodes.has(item.code)),
    ...merged.issues,
  ]
    .filter((item, index, items) => items.findIndex((candidate) => candidate.id === item.id) === index);
  issueCatalog = latestIssues;
  const generatedUnresolved = merged.issues.filter((item) => (
    isBlockingFeedbackIntakeIssue(item)
    && !resolvedByDecision(item)
    && !resolvedBySource(item)
  ));
  if (generatedUnresolved.length) {
    const updated = await tx.feedbackIntakeRun.update({
      where: { id },
      data: {
        status: "needs_review",
        issues: JSON.stringify(latestIssues),
        appliedSummary: JSON.stringify({
          ...snapshot,
          parsedResult: merged.parsedResult,
          assessmentEvidence: merged.assessmentEvidence,
          existingScores: scoreBaseline,
          decisions: allDecisions,
          applied: false,
        }),
      },
    });
    return view(updated);
  }
  if (snapshot.existingScores) {
    for (const student of merged.parsedResult.students) {
      if (!student.studentId) continue;
      for (const dimension of ["A", "B", "C"] as const) {
        if (student.scores[dimension] === null) continue;
        const before = snapshot.existingScores[student.studentId]?.scores[dimension];
        const now = liveExistingScores[student.studentId]?.scores[dimension];
        if (before !== now) {
          throw new Error(`${student.name} 的 ${dimension} 分在核对期间已变化，请重新添加材料后再确认`);
        }
      }
    }
  }
  const effectiveSnapshot = {
    ...snapshot,
    parsedResult: merged.parsedResult,
    assessmentEvidence: merged.assessmentEvidence,
    existingScores: scoreBaseline,
    decisions: allDecisions,
  };
  const appliedSummary = {
    ...effectiveSnapshot,
    appliedStudentCount: effectiveSnapshot.parsedResult?.students?.length ?? 0,
    assessmentStudentCount: Object.keys(effectiveSnapshot.assessmentEvidence ?? {}).length,
    applied: true,
  };
  const retainedIssues = latestIssues
    .filter((item) => !isBlockingFeedbackIntakeIssue(item))
    .filter((item, index, items) => items.findIndex((candidate) => candidate.id === item.id) === index);
  if (!effectiveSnapshot.parsedResult?.students?.length) {
    const updated = await tx.feedbackIntakeRun.update({
      where: { id },
      data: {
        status: "applied",
        issues: JSON.stringify(retainedIssues),
        appliedSummary: JSON.stringify(appliedSummary),
      },
    });
    return view(updated);
  }
  const rawText = JSON.stringify({
    stepSessionId: `feedback-intake:${run.id}`,
    class: { code: run.sessionCode, name: "统一课后材料" },
    students: effectiveSnapshot.parsedResult.students,
  });
  const existingDraft = await tx.draftRecord.findFirst({
    where: { sessionCode: run.sessionCode, rawText, status: { in: ["pending", "confirmed"] } },
    select: { id: true, status: true, intakeRunId: true },
  });
  if (!existingDraft) {
    const draft = await tx.draftRecord.create({
      data: {
        rawText,
        parsedResult: JSON.stringify(effectiveSnapshot.parsedResult),
        status: "pending",
        sessionCode: run.sessionCode,
        intakeRunId: run.id,
        studentId: effectiveSnapshot.parsedResult.students[0]?.studentId ?? null,
      },
    });
    await processDraftReview({ draftId: draft.id, action: "confirm", edits: effectiveSnapshot.parsedResult }, tx);
  } else {
    if (!existingDraft.intakeRunId) await tx.draftRecord.update({ where: { id: existingDraft.id }, data: { intakeRunId: run.id } });
    if (existingDraft.status === "pending") {
      await processDraftReview({ draftId: existingDraft.id, action: "confirm", edits: effectiveSnapshot.parsedResult }, tx);
    }
  }
  const updated = await tx.feedbackIntakeRun.update({
    where: { id },
    data: {
      status: "applied",
      issues: JSON.stringify(retainedIssues),
      appliedSummary: JSON.stringify(appliedSummary),
    },
  });
  return view(updated);
  };
  return isPrismaClientDb(db) ? db.$transaction((tx) => execute(tx)) : execute(db);
}

export async function confirmFeedbackIntakeScope(
  id: string,
  input: { classId: string; sessionCode: string; studentIds: string[] },
  db: FeedbackIntakeDb = prisma,
) {
  const execute = async (tx: FeedbackIntakeDb) => {
    const run = await tx.feedbackIntakeRun.findUnique({ where: { id } });
    if (!run) throw new Error("反馈材料运行不存在");
    if (run.status !== "applied") throw new Error("请先确认本班材料与事实");
    if (run.sessionCode !== input.sessionCode) throw new Error("材料运行与当前课次不一致");
    const session = await tx.classSession.findUnique({
      where: { code: input.sessionCode },
      select: { id: true, classId: true, semesterId: true, type: true },
    });
    if (session && !isRegularSession(session)) throw new ApiError("检查点课次不能用于反馈", 400, "invalid_request", false);
    if (!session?.classId || session.classId !== input.classId) throw new Error("当前班级与课次不一致");
    const studentIds = [...new Set(input.studentIds.map((studentId) => studentId.trim()).filter(Boolean))];
    if (!studentIds.length) throw new Error("至少选择一名反馈对象");
    const roster = await tx.student.findMany({
      where: {
        id: { in: studentIds },
        enrollments: { some: { semesterId: session.semesterId, classId: session.classId, rosterStatus: "ACTIVE" } },
      },
      select: { id: true },
    });
    if (roster.length !== studentIds.length) throw new Error("反馈对象必须属于当前班级的 ACTIVE 花名册");
    const snapshot = parseJson<IntakeSnapshot>(run.appliedSummary, {});
    const scopeConfirmation: FeedbackScopeConfirmation = {
      classId: session.classId,
      sessionCode: input.sessionCode,
      studentIds,
      confirmedAt: new Date().toISOString(),
    };
    const updated = await tx.feedbackIntakeRun.update({
      where: { id },
      data: { appliedSummary: JSON.stringify({ ...snapshot, scopeConfirmation }) },
    });
    return view(updated);
  };
  return isPrismaClientDb(db) ? db.$transaction((tx) => execute(tx)) : execute(db);
}

export async function clearFeedbackIntakeScope(id: string, db: FeedbackIntakeDb = prisma) {
  const run = await db.feedbackIntakeRun.findUnique({ where: { id } });
  if (!run) throw new Error("反馈材料运行不存在");
  const snapshot = parseJson<IntakeSnapshot>(run.appliedSummary, {});
  const next = { ...snapshot };
  delete next.scopeConfirmation;
  const updated = await db.feedbackIntakeRun.update({
    where: { id },
    data: { appliedSummary: JSON.stringify(next) },
  });
  return view(updated);
}

export async function resolveFeedbackIntakeRun(id: string, input: { action: "apply" | "confirm" | "resolve" | "create_plan" | "confirm_scope" | "clear_scope"; decisions?: FeedbackIntakeDecision[]; scope?: { classId: string; sessionCode: string; studentIds: string[] }; plan?: Omit<FeedbackPlanCreateInput, "sessionId" | "semesterId" | "classId"> & { type?: FeedbackPlanCreateInput["type"]; commonLessonRevisionId?: string; commonMaterial?: CommonMaterialSelection } }, db: FeedbackIntakeDb = prisma) {
  const run = await db.feedbackIntakeRun.findUnique({ where: { id } });
  if (!run) throw new Error("反馈材料运行不存在");
  const targetSession = await db.classSession.findUnique({
    where: { code: run.sessionCode },
    select: { id: true, type: true },
  });
  if (!targetSession) throw new Error("反馈材料目标课次不存在");
  if (!isRegularSession(targetSession)) throw new ApiError("检查点课次不能用于反馈", 400, "invalid_request", false);
  await assertSessionAvailable(targetSession.id, db);
  if (input.action === "confirm_scope") {
    if (!input.scope) throw new Error("缺少班级范围确认信息");
    return confirmFeedbackIntakeScope(id, input.scope, db);
  }
  if (input.action === "clear_scope") return clearFeedbackIntakeScope(id, db);
  if (input.action === "apply" || input.action === "confirm" || input.action === "resolve") return applyFeedbackIntakeRun(id, db, input.decisions ?? []);
  if (run.status !== "applied") throw new Error("请先完成事实确认，再创建 FeedbackPlan");
  const session = await db.classSession.findUnique({ where: { code: run.sessionCode }, select: { id: true, semesterId: true, classId: true, type: true } });
  if (!session?.classId) throw new Error("反馈材料目标课次不存在或未关联班级");
  if (!isRegularSession(session)) throw new ApiError("检查点课次不能用于反馈", 400, "invalid_request", false);
  const snapshot = parseJson<IntakeSnapshot>(run.appliedSummary, {});
  const confirmedLessonMaterial = await confirmedMaterialForSession(session.id, db, input.plan?.commonMaterial, input.plan?.commonLessonRevisionId);
  const planInput = {
    ...(input.plan?.requestKey ? { requestKey: input.plan.requestKey } : {}),
    ...(input.plan?.displayName !== undefined ? { displayName: input.plan.displayName } : {}),
    ...(input.plan?.basedOnPlanId ? { basedOnPlanId: input.plan.basedOnPlanId } : {}),
    type: input.plan?.type ?? "event_micro",
    outputRequirement: input.plan?.outputRequirement ?? "为每名入选学生生成一条可复核的家长反馈",
    ...(input.plan?.generationApproach ? { generationApproach: input.plan.generationApproach } : {}),
    semesterId: session.semesterId,
    classId: session.classId,
    sessionId: session.id,
    ...(input.plan?.rangeStartSessionId ? { rangeStartSessionId: input.plan.rangeStartSessionId } : {}),
    ...(input.plan?.rangeEndSessionId ? { rangeEndSessionId: input.plan.rangeEndSessionId } : {}),
    intakeRunIds: [id],
    ...(input.plan?.studentIds ? { studentIds: input.plan.studentIds } : {}),
    ...(input.plan?.studentOverrides ? { studentOverrides: input.plan.studentOverrides } : {}),
    ...(input.plan?.generationPreferences ? { generationPreferences: input.plan.generationPreferences } : {}),
    ...(confirmedLessonMaterial ? { lessonMaterial: confirmedLessonMaterial } : {}),
    ...(Object.keys(snapshot.assessmentEvidence ?? {}).length ? { assessmentEvidence: snapshot.assessmentEvidence } : {}),
  } as FeedbackPlanCreateInput;
  const createPlanInTransaction = async (tx: FeedbackIntakeDb) => {
    const plan = await createFeedbackPlan(planInput, tx, { withinTransaction: true });
    return { planId: plan.id };
  };
  const result = isPrismaClientDb(db)
    ? await db.$transaction((tx) => createPlanInTransaction(tx))
    : await createPlanInTransaction(db);
  const updated = await db.feedbackIntakeRun.findUniqueOrThrow({ where: { id } });
  return { ...view(updated), plan: await getFeedbackPlan(result.planId, db) };
}

export async function filesFromInbox() {
  return readInboxFiles();
}

export {isBlockingFeedbackIntakeIssue} from "@/lib/feedback-intake-rules";
