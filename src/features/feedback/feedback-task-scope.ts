import { type FeedbackIntakeDecision } from "@/services/feedback-intake-service";
import { type ArchivedFeedbackTaskReference } from "./FeedbackPlanManager";
import { type FeedbackContextStudent } from "./context-types";
import { type FeedbackContextResponse } from "./types";
import { selectedMaterialIssueDecision } from "./material-issue-actions";
import { type FeedbackIntakeRunClient } from "./feedback-task-types";
import { type FeedbackTaskClassDraft, type FeedbackTaskDraftV2 } from "./feedback-task-state";
import { feedbackTaskDraftScopeKey, type FeedbackTaskDraftScope } from "./useFeedbackTaskDraft";

export const FEEDBACK_INTAKE_UPLOAD_BATCH_BYTES = 80 * 1024 * 1024;

export function feedbackTaskCommonMaterialAction(
  groupProgress: Pick<NonNullable<FeedbackContextResponse["groupProgress"]>, "status" | "isLeadClass"> | null | undefined,
): "group" | "session" | "unavailable" {
  if (groupProgress?.status === "linked") return "group";
  return groupProgress?.status === "lead_required" ? "unavailable" : "session";
}

export function splitFeedbackIntakeUploadBatches<T extends { size: number }>(
  files: T[],
  maxBytes = FEEDBACK_INTAKE_UPLOAD_BATCH_BYTES,
) {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const file of files) {
    if (current.length > 0 && currentBytes + file.size > maxBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(file);
    currentBytes += file.size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function selectedFeedbackIntakeDecision(issue: FeedbackIntakeRunClient["issues"][number], decisions: FeedbackIntakeDecision[]) {
  return selectedMaterialIssueDecision(issue, decisions);
}

export type ActiveRosterStudent = { id: string; classId: string };

export function activeFeedbackStudentsForClass<T extends { id: string }>(students: T[], activeRoster: ActiveRosterStudent[], classId: string) {
  const activeIds = new Set(activeRoster.filter((student) => student.classId === classId).map((student) => student.id));
  return students.filter((student) => activeIds.has(student.id));
}

export function recommendedFeedbackStudentIds(
  students: Array<Pick<FeedbackContextStudent, "id" | "feedbackRecommendationReasons">>,
  assessmentEvidence: Record<string, unknown> = {},
) {
  return students
    .filter((student) => (student.feedbackRecommendationReasons?.length ?? 0) > 0 || student.id in assessmentEvidence)
    .map((student) => student.id);
}

export function defaultFeedbackStudentIds(
  students: Array<Pick<FeedbackContextStudent, "id" | "feedbackRecommendationReasons">>,
  assessmentEvidence: Record<string, unknown> = {},
) {
  const recommendedIds = recommendedFeedbackStudentIds(students, assessmentEvidence);
  return recommendedIds.length ? recommendedIds : students.map((student) => student.id);
}

export function refreshAutomaticFeedbackStudentSelection(
  entry: FeedbackTaskClassDraft,
  students: Array<Pick<FeedbackContextStudent, "id" | "feedbackRecommendationReasons">>,
  assessmentEvidence: Record<string, unknown> = {},
) {
  const availableIds = new Set(students.map((student) => student.id));
  const studentIds = entry.studentSelectionInitialized
    ? entry.studentIds.filter((studentId) => availableIds.has(studentId))
    : defaultFeedbackStudentIds(students, assessmentEvidence);
  if (
    studentIds.length === entry.studentIds.length
    && studentIds.every((studentId, index) => studentId === entry.studentIds[index])
  ) return entry;
  return { ...entry, studentIds };
}

export function refreshFeedbackStudentSelections(
  entries: FeedbackTaskClassDraft[],
  studentsBySession: Record<string, Array<Pick<FeedbackContextStudent, "id" | "feedbackRecommendationReasons">>>,
  runs: Record<string, Pick<FeedbackIntakeRunClient, "appliedSummary">>,
) {
  return entries.map((item) => {
    if (item.studentSelectionInitialized) return item;
    const students = studentsBySession[item.sessionCode];
    if (!students) return item;
    return refreshAutomaticFeedbackStudentSelection(
      item,
      students,
      item.runId ? runs[item.runId]?.appliedSummary.assessmentEvidence : {},
    );
  });
}

export function feedbackGroupIntakeScope(
  entries: FeedbackTaskClassDraft[],
  plannedSessionCodes: Iterable<string> = [],
) {
  const planned = new Set(plannedSessionCodes);
  const selectedEntries = entries.filter((item) => (
    item.selected && !planned.has(item.sessionCode)
  ));
  return {
    sessionCodes: selectedEntries.map((item) => item.sessionCode),
    runIds: Object.fromEntries(selectedEntries.flatMap((item) => (
      item.runId ? [[item.sessionCode, item.runId]] : []
    ))),
  };
}

export function createFeedbackTaskFollowUpDraft(
  draft: FeedbackTaskDraftV2,
  newlyPlannedSessionCodes: Iterable<string>,
): FeedbackTaskDraftV2 | null {
  if (draft.mode !== "group") return null;
  const planned = new Set([...draft.plannedSessionCodes, ...newlyPlannedSessionCodes]);
  const unfinishedEntries = draft.entries.filter((item) => !planned.has(item.sessionCode));
  if (!unfinishedEntries.length) return null;
  const unfinishedSessions = new Set(unfinishedEntries.map((item) => item.sessionCode));
  const unfinishedStudents = new Set(unfinishedEntries.flatMap((item) => item.studentIds));
  return {
    ...draft,
    setupStage: "prepare",
    requestKey: crypto.randomUUID(),
    activeSessionCode: unfinishedEntries[0]!.sessionCode,
    entries: draft.entries.map((item) => ({ ...item, selected: !planned.has(item.sessionCode) })),
    plannedSessionCodes: [...planned],
    classOverrides: draft.classOverrides.filter((override) => unfinishedSessions.has(override.sessionCode)),
    studentOverrides: draft.studentOverrides.filter((override) => unfinishedStudents.has(override.studentId)),
    groupSnapshot: null,
  };
}

export function feedbackTaskGroupDraftForFollowUp(
  draft: FeedbackTaskDraftV2,
  storedGroupDraft: FeedbackTaskDraftV2 | null = null,
): FeedbackTaskDraftV2 | null {
  if (draft.mode === "group") return draft;
  const snapshot = draft.groupSnapshot;
  if (!snapshot) return null;
  const base = storedGroupDraft?.mode === "group" && storedGroupDraft.groupLessonId === snapshot.groupLessonId
    ? storedGroupDraft
    : draft;
  const currentEntries = new Map(draft.entries.map((item) => [item.sessionCode, item]));
  return {
    ...base,
    mode: "group",
    groupLessonId: snapshot.groupLessonId,
    activeSessionCode: snapshot.activeSessionCode,
    entries: snapshot.entries.map((item) => currentEntries.get(item.sessionCode) ?? item),
    plannedSessionCodes: [...new Set([...base.plannedSessionCodes, ...snapshot.plannedSessionCodes])],
    unassignedSourceCount: snapshot.unassignedSourceCount,
    unassignedSources: snapshot.unassignedSources,
    groupSnapshot: null,
  };
}

export function feedbackTaskGroupRestoreAttemptKey(
  scope: Pick<FeedbackTaskDraftScope, "semesterId" | "classId" | "sessionCode">,
  groupLessonId: string,
) {
  return `${feedbackTaskDraftScopeKey({ ...scope, groupLessonId })}:${scope.classId}:${scope.sessionCode}`;
}

export function feedbackTaskOperationScopeToken(
  semesterId: string,
  draft: FeedbackTaskDraftV2,
  plannedSessionCodes: Iterable<string> = [],
  navigation: { stage: string; planId: string; batchId: string } = { stage: "", planId: "", batchId: "" },
) {
  const location = [navigation.stage, navigation.planId, navigation.batchId];
  if (draft.mode === "group") {
    const planned = new Set(plannedSessionCodes);
    const selectedSessions = draft.entries
      .filter((item) => item.selected && !planned.has(item.sessionCode))
      .map((item) => item.sessionCode)
      .sort();
    return JSON.stringify([semesterId, "group", draft.groupLessonId, selectedSessions, ...location]);
  }
  const active = draft.entries.find((item) => item.sessionCode === draft.activeSessionCode) ?? draft.entries[0];
  return JSON.stringify([semesterId, "single", active?.classId ?? "", active?.sessionCode ?? "", ...location]);
}

export function selectedFeedbackTaskStudentOverrides(
  draft: FeedbackTaskDraftV2,
  selectedEntries = draft.entries.filter((item) => item.selected && !draft.plannedSessionCodes.includes(item.sessionCode)),
) {
  const selectedStudentIds = new Set(
    selectedEntries.flatMap((item) => item.studentIds),
  );
  return draft.studentOverrides.filter((override) => selectedStudentIds.has(override.studentId));
}

export function releaseArchivedFeedbackTaskReferences(
  runs: Record<string, FeedbackIntakeRunClient>,
  plannedSessionCodes: string[],
  archived: ArchivedFeedbackTaskReference,
) {
  const archivedSessionCodes = new Set(archived.sessionCodes);
  return {
    // FeedbackIntakeRun.planId is historical compatibility data only. Plan
    // archival changes the local planning ledger, not that legacy pointer.
    runs,
    plannedSessionCodes: plannedSessionCodes.filter((sessionCode) => !archivedSessionCodes.has(sessionCode)),
  };
}
