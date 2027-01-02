import { type FeedbackIntakeDecision } from "@/services/feedback-intake-service";
import { isBlockingFeedbackIntakeIssue } from "@/lib/feedback-intake-rules";
import {
  type FeedbackGroupIntakeSourceSummary,
  type FeedbackGroupIntakeUnassigned,
  type FeedbackIntakeRunClient,
} from "./feedback-task-types";
import { type FeedbackTaskClassDraft, type FeedbackTaskDraftV2, type FeedbackTaskGroupSnapshot } from "./feedback-task-state";
import {
  selectedFeedbackIntakeDecision,
} from "./feedback-task-scope";

export function partitionFeedbackIntakeConfirmationEntries(
  entries: FeedbackTaskClassDraft[],
  runs: Record<string, FeedbackIntakeRunClient>,
  decisions: Record<string, FeedbackIntakeDecision[]>,
) {
  const alreadyAppliedEntries = entries.filter((item) => runs[item.runId]?.status === "applied");
  const blockedEntries = entries.filter((item) => {
    const run = runs[item.runId];
    return Boolean(run && run.status !== "applied" && run.issues.some((issue) => (
      isBlockingFeedbackIntakeIssue(issue) && !selectedFeedbackIntakeDecision(issue, decisions[run.id] ?? [])
    )));
  });
  const confirmableEntries = entries.filter((item) => (
    runs[item.runId]?.status !== "applied" && !blockedEntries.includes(item)
  ));
  return { alreadyAppliedEntries, blockedEntries, confirmableEntries };
}

export function feedbackIntakeConfirmationOutcome(
  targets: FeedbackTaskClassDraft[],
  settled: PromiseSettledResult<{ result: FeedbackIntakeRunClient }>[],
) {
  const fulfilled = settled.flatMap((result) => result.status === "fulfilled" ? [result.value.result] : []);
  return {
    completed: fulfilled.filter((run) => run.status === "applied"),
    needsReview: fulfilled.filter((run) => run.status !== "applied"),
    reviewEntries: targets.filter((_, index) => {
      const result = settled[index];
      return result?.status === "fulfilled" && result.value.result.status !== "applied";
    }),
    failedEntries: targets.filter((_, index) => settled[index]?.status === "rejected"),
  };
}

export function feedbackIntakeConfirmationDisabled(input: {
  contextActionBlocked: boolean;
  selectedEntryCount: number;
  actionableUnassignedCount: number;
  mode: FeedbackTaskDraftV2["mode"];
  unresolvedBlockingCount: number;
}) {
  return input.contextActionBlocked
    || input.selectedEntryCount === 0
    || input.actionableUnassignedCount > 0
    || (input.mode === "single" && input.unresolvedBlockingCount > 0);
}

export function isActionableUnassignedSource(source: FeedbackGroupIntakeUnassigned) {
  return source.kind !== "ignored" && source.blocking !== false;
}

export function mergeGroupUnassignedSources(
  current: FeedbackGroupIntakeUnassigned[],
  incoming: FeedbackGroupIntakeUnassigned[],
  routedFileNames: Set<string>,
) {
  const merged = new Map<string, FeedbackGroupIntakeUnassigned>();
  for (const source of current) {
    if (isActionableUnassignedSource(source) && !routedFileNames.has(source.fileName)) {
      merged.set(`${source.kind}\u0000${source.fileName}`, source);
    }
  }
  for (const source of incoming) {
    const key = `${source.kind}\u0000${source.fileName}`;
    const previous = merged.get(key);
    if (previous && isActionableUnassignedSource(previous) && !isActionableUnassignedSource(source)) continue;
    merged.set(key, source);
  }
  return [...merged.values()];
}

export function accumulateFeedbackGroupUnassigned(input: {
  sources: FeedbackGroupIntakeUnassigned[];
  persistedActionableCount: number;
  incoming: FeedbackGroupIntakeUnassigned[];
  routedFileNames: Set<string>;
}) {
  const sources = mergeGroupUnassignedSources(input.sources, input.incoming, input.routedFileNames);
  const previouslyKnownActionable = input.sources.filter(isActionableUnassignedSource).length;
  const restoredUnknownActionable = Math.max(0, input.persistedActionableCount - previouslyKnownActionable);
  return {
    sources,
    persistedActionableCount: restoredUnknownActionable + sources.filter(isActionableUnassignedSource).length,
  };
}

export function mergeLoadedGroupRosterEntries(
  entries: FeedbackTaskClassDraft[],
  studentIdsBySession: Map<string, string[]>,
) {
  return entries.map((item) => {
    if (!studentIdsBySession.has(item.sessionCode)) return item;
    const validIds = new Set(studentIdsBySession.get(item.sessionCode));
    const selectedIds = item.studentIds.filter((id) => validIds.has(id));
    return selectedIds.length === item.studentIds.length && selectedIds.every((id, index) => id === item.studentIds[index])
      ? item
      : { ...item, studentIds: selectedIds };
  });
}

export type FeedbackGroupModeSnapshot = FeedbackTaskGroupSnapshot & {
  sourceSummaries: FeedbackGroupIntakeSourceSummary[];
  unassignedSources: FeedbackGroupIntakeUnassigned[];
};

type FeedbackGroupSessionMember = {
  classId: string;
  classCode: string;
  className?: string | null;
  session?: { code: string } | null;
};

export function restoreFeedbackGroupMode(input: {
  groupLessonId: string;
  members: FeedbackGroupSessionMember[];
  currentEntries: FeedbackTaskClassDraft[];
  studentsBySession: Record<string, Array<{ id: string }>>;
  snapshot: FeedbackGroupModeSnapshot | null;
}) {
  const saved = input.snapshot?.groupLessonId === input.groupLessonId ? input.snapshot : null;
  const previous = new Map((saved?.entries ?? input.currentEntries).map((item) => [item.sessionCode, item]));
  const entries = input.members.flatMap((member) => member.session ? [{
    classId: member.classId,
    classCode: member.classCode,
    className: member.className ?? member.classCode,
    sessionCode: member.session.code,
    runId: previous.get(member.session.code)?.runId ?? "",
    studentIds: previous.get(member.session.code)?.studentIds
      ?? input.studentsBySession[member.session.code]?.map((student) => student.id)
      ?? [],
    studentSelectionInitialized: previous.get(member.session.code)?.studentSelectionInitialized ?? false,
    selected: previous.get(member.session.code)?.selected ?? true,
  } satisfies FeedbackTaskClassDraft] : []);
  return {
    entries,
    activeSessionCode: saved?.activeSessionCode ?? "",
    plannedSessionCodes: saved?.plannedSessionCodes ?? [],
    sourceSummaries: saved?.sourceSummaries ?? [],
    unassignedSources: saved?.unassignedSources ?? [],
    unassignedSourceCount: saved?.unassignedSourceCount ?? 0,
  };
}

function restoredSourceStatus(input: { fileCount: number; matched: number; total: number; issueCount: number }): FeedbackGroupIntakeSourceSummary["status"] {
  if (input.fileCount === 0) return "empty";
  if (input.issueCount > 0) return "needs_review";
  if (input.matched === 0) return "unassigned";
  if (input.matched < input.total) return "partial";
  return "complete";
}

export function feedbackGroupMaterialSourceStatus(input: {
  summaryStatus?: FeedbackGroupIntakeSourceSummary["status"];
  unresolvedIssueCount: number;
  allSelectedRunsApplied: boolean;
}): "missing" | "ready" | "needs_review" | "applied" {
  if (input.unresolvedIssueCount > 0) return "needs_review";
  if (!input.summaryStatus || input.summaryStatus === "empty") return "missing";
  return input.allSelectedRunsApplied ? "applied" : "ready";
}

export function rebuildGroupSourceSummaries(
  entries: FeedbackTaskClassDraft[],
  runs: Record<string, FeedbackIntakeRunClient>,
  studentsBySession: Record<string, Array<{ id: string }>> = {},
): FeedbackGroupIntakeSourceSummary[] {
  const sourceNames = {
    assistant_roster: new Set<string>(),
    step_classroom: new Set<string>(),
    assessment_pdf: new Set<string>(),
  };
  const matchedClasses = {
    assistant_roster: new Set<string>(),
    step_classroom: new Set<string>(),
  };
  const matchedStudents = new Set<string>();
  const issueCounts = { assistant_roster: 0, step_classroom: 0, assessment_pdf: 0 };

  for (const entry of entries) {
    const run = entry.runId ? runs[entry.runId] : undefined;
    if (!run) continue;
    const kindBySourceName = new Map<string, keyof typeof sourceNames>();
    run.sourceManifest.forEach((source, index) => {
      if (source.kind !== "assistant_roster" && source.kind !== "step_classroom" && source.kind !== "assessment_pdf") return;
      const sourceName = typeof source.name === "string" && source.name ? source.name : `${run.id}:${index}`;
      sourceNames[source.kind].add(sourceName);
      if (typeof source.name === "string" && source.name) kindBySourceName.set(source.name, source.kind);
      if (source.kind === "assistant_roster" || source.kind === "step_classroom") matchedClasses[source.kind].add(entry.classId);
    });
    for (const studentId of Object.keys(run.appliedSummary.assessmentEvidence ?? {})) matchedStudents.add(studentId);
    if (run.status !== "applied") {
      for (const issue of run.issues) {
        const kind = issue.sourceName ? kindBySourceName.get(issue.sourceName) : undefined;
        if (kind) issueCounts[kind] += 1;
      }
    }
  }

  const totalClasses = entries.length;
  const totalStudents = new Set(entries.flatMap((item) => (
    studentsBySession[item.sessionCode]?.map((student) => student.id) ?? item.studentIds
  ))).size;
  const assistantFileCount = sourceNames.assistant_roster.size;
  const assistantMatchedClasses = matchedClasses.assistant_roster.size;
  const stepFileCount = sourceNames.step_classroom.size;
  const stepMatchedClasses = matchedClasses.step_classroom.size;
  const assessmentFileCount = sourceNames.assessment_pdf.size;
  const assessmentMatchedStudents = matchedStudents.size;
  return [
    {
      kind: "assistant_roster",
      fileCount: assistantFileCount,
      matchedClasses: assistantMatchedClasses,
      totalClasses,
      issueCount: issueCounts.assistant_roster,
      status: restoredSourceStatus({ fileCount: assistantFileCount, matched: assistantMatchedClasses, total: totalClasses, issueCount: issueCounts.assistant_roster }),
    },
    {
      kind: "step_classroom",
      fileCount: stepFileCount,
      matchedClasses: stepMatchedClasses,
      totalClasses,
      issueCount: issueCounts.step_classroom,
      status: restoredSourceStatus({ fileCount: stepFileCount, matched: stepMatchedClasses, total: totalClasses, issueCount: issueCounts.step_classroom }),
    },
    {
      kind: "assessment_pdf",
      fileCount: assessmentFileCount,
      matchedStudents: assessmentMatchedStudents,
      totalStudents,
      issueCount: issueCounts.assessment_pdf,
      status: restoredSourceStatus({ fileCount: assessmentFileCount, matched: assessmentMatchedStudents, total: totalStudents, issueCount: issueCounts.assessment_pdf }),
    },
  ];
}
