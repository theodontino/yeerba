import {requestJson} from "@/lib/api-client";
import {selectedFeedbackTaskStudentOverrides} from "./feedback-task-scope";
import type {FeedbackTaskDraftV2} from "./feedback-task-state";

// Capture the teacher's selected scope before sending the request. The caller
// decides whether the response may still update the currently visible lesson.
export async function createSelectedFeedbackPlan(operationSemesterId:string,operationDraft:FeedbackTaskDraftV2) {
  const planned = new Set(operationDraft.plannedSessionCodes);
  const selectedEntries = operationDraft.entries.filter((item) => item.selected && !planned.has(item.sessionCode) && item.runId);
  const planType = operationDraft.revisionSource?.type ?? "event_micro";
  const studentOverrides = planType === "class_update"
    ? []
    : selectedFeedbackTaskStudentOverrides(operationDraft, selectedEntries);
  let planId = "";
  if (operationDraft.mode === "single") {
    const target = selectedEntries[0];
    if (!target) throw new Error("没有可建立计划的班级范围");
    const created = await requestJson<{ result: { plan?: { id: string }; planId?: string } }>(`/api/feedback/intake/runs/${encodeURIComponent(target.runId)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "create_plan",
        plan: {
          requestKey: operationDraft.requestKey,
          ...(operationDraft.displayName.trim() ? { displayName: operationDraft.displayName.trim() } : {}),
          ...(operationDraft.revisionSource?.kind === "plan" ? { basedOnPlanId: operationDraft.revisionSource.planId } : {}),
          type: planType,
          outputRequirement: operationDraft.outputRequirement,
          generationApproach: operationDraft.generationApproach,
          ...(target.rangeStartSessionId ? { rangeStartSessionId: target.rangeStartSessionId } : {}),
          ...(target.rangeEndSessionId ? { rangeEndSessionId: target.rangeEndSessionId } : {}),
          ...(planType === "class_update" ? {} : { studentIds: target.studentIds }),
          generationPreferences: operationDraft.preferences,
          studentOverrides,
          commonMaterial: operationDraft.materialSelection,
        },
      }),
    });
    planId = created.result.plan?.id ?? created.result.planId ?? "";
  } else {
    if (operationDraft.materialSelection.mode === "session_snapshot") {
      throw new Error("班级组计划只能使用共同课修订或明确不使用公共材料");
    }
    const created = await requestJson<{ plan: { id: string } }>("/api/report/feedback-plans", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestKey: operationDraft.requestKey,
        ...(operationDraft.displayName.trim() ? { displayName: operationDraft.displayName.trim() } : {}),
        ...(operationDraft.revisionSource?.kind === "batch" ? { basedOnBatchId: operationDraft.revisionSource.batchId } : {}),
        semesterId: operationSemesterId,
        type: planType,
        outputRequirement: operationDraft.outputRequirement,
        generationApproach: operationDraft.generationApproach,
        generationPreferences: operationDraft.preferences,
        groupLessonId: operationDraft.groupLessonId,
        ...(operationDraft.materialSelection.mode === "linked_revision" ? {
          sharedLessonRevisionId: operationDraft.materialSelection.revisionId,
          sharedMaterialConfirmed: true,
        } : {}),
        scopes: selectedEntries.map((item) => {
          const override = operationDraft.classOverrides.find((candidate) => candidate.sessionCode === item.sessionCode);
          return {
            classId: item.classId,
            ...(planType === "stage_trend"
              ? {
                  rangeStartSessionId: item.rangeStartSessionId,
                  rangeEndSessionId: item.rangeEndSessionId ?? item.sessionCode,
                }
              : { sessionId: item.sessionCode }),
            intakeRunId: item.runId,
            ...(planType === "class_update" ? {} : { studentIds: item.studentIds }),
            outputRequirement: override?.outputRequirement?.trim() || operationDraft.outputRequirement,
            generationPreferences: override?.preferences
              ? { ...operationDraft.preferences, ...override.preferences }
              : operationDraft.preferences,
            ...(planType === "class_update" ? {} : {
              studentOverrides: studentOverrides.filter((candidate) => item.studentIds.includes(candidate.studentId)),
            }),
          };
        }),
      }),
    });
    planId = created.plan.id;
  }
  if (!planId) throw new Error("计划草稿建立后没有返回可打开的计划");
  return {planId,selectedEntries};
}
