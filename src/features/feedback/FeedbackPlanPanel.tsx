"use client";

import {useFeedbackItemDrafts} from "./useFeedbackItemDrafts";
import {downloadFeedbackExport} from "./feedback-export";

import { AgentHandoff } from "@/features/system/AgentHandoff";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Badge, Button, Section, StatusBanner, Textarea } from "@/components/ui";
import {
  FEEDBACK_CLOSURES_BY_TYPE,
  FEEDBACK_MODULES,
  defaultFeedbackGenerationPreferences,
  isHardFeedbackAuditIssue,
  type FeedbackClosureType,
  type FeedbackPlanType,
  type FeedbackPlanItemGenerationConfig,
} from "@/lib/feedback-plan";
import { stripFeedbackInternalBoundary } from "@/lib/feedback-text-safety";
import { feedbackGenerationApproachLabel } from "@/lib/feedback-generation-approach";
import { type FeedbackContextStudent } from "./context-types";
import { StudentTrendChart, type StudentTrendMetric } from "@/features/students/StudentTrendChart";
import { FeedbackPlanGenerationConfigDialog, independentConfigFromCommon } from "./FeedbackPlanGenerationConfigDialog";
import {
  addFeedbackBatchSelection,
  feedbackBatchApprovalReason,
  feedbackBatchExportReason,
  feedbackBatchSelectionReason,
  toggleFeedbackBatchSelection,
} from "./feedback-batch-selection";
import {
  type FeedbackBatchNotice,
  type FeedbackPlanWorkspace,
  type Plan,
  type PlanItem,
  type RosterCandidate,
  type TaskDraft,
  type ApiFailurePayload,
  apiFailureMessage,
  parseComposition,
  planHasGenerationTrace,
  auditStatus,
  planStatusLabel,
  parseObject,
  typeLabels,
  feedbackPlanUsesRetiredLegacyGeneration,
  feedbackPlanConfiguredApproachLabel,
  itemGenerationSummary,
  formatDuration,
  preferenceLabel,
  pendingAuditMessage,
  feedbackPlanItemShowsApproval,
  auditStatusLabel,
  type AuditIssue,
  describeAuditIssue,
  generationPreferenceLabel,
  generationLengthLabels,
  generationToneLabels,
  feedbackGenerationStageLabel,
  feedbackGenerationErrorKindLabel,
} from "./feedback-plan-view";
import {
  closureLabels,
  moduleLabels,
  moduleDescriptions,
} from "./feedback-field-labels";
export {
  type FeedbackPlanWorkspace,
  type FeedbackGenerationStage,
  type FeedbackItemDraft,
  feedbackPlanItemShouldAutoSave,
  syncFeedbackItemDrafts,
  feedbackPlanItemActualApproach,
  feedbackGenerationStageLabel,
  feedbackPlanItemCurrentStageLabel,
  feedbackPlanUsesRetiredLegacyGeneration,
  feedbackPlanConfiguredApproachLabel,
  feedbackPlanItemShowsApproval,
  feedbackPlanAuditIssueGuidance,
  type FeedbackBatchNotice,
} from "./feedback-plan-view";

export interface FeedbackPlanPanelProps {
  onBatchNotice?: (notice: FeedbackBatchNotice | null) => void;
  embeddedPlanId?: string;
  workspace: FeedbackPlanWorkspace;
  presentation?: "legacy" | "studio";
  focusItemId?: string;
  externalNavigator?: boolean;
  batchSelection?: {
    selectedItemIds: string[];
    setSelectedItemIds: Dispatch<SetStateAction<string[]>>;
  };
  onNextItem?: (currentItemId: string) => void;
}

export function FeedbackPlanPanel({ onBatchNotice, embeddedPlanId, workspace, presentation = "legacy", focusItemId, externalNavigator = false, batchSelection, onNextItem }: FeedbackPlanPanelProps) {
  const showPanel = workspace.activeStep === "review" || workspace.activeStep === "generate" || workspace.activeStep === "export";
  const requestedPlanId = embeddedPlanId ?? (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("planId"));
  const [type, setType] = useState<FeedbackPlanType>("event_micro");
  const generationApproach = "restricted";
  const [generationClosureType, setGenerationClosureType] = useState<string>(defaultFeedbackGenerationPreferences("event_micro").closureType);
  const [generationModuleKeys, setGenerationModuleKeys] = useState<string[]>(defaultFeedbackGenerationPreferences("event_micro").moduleKeys);
  const [outputRequirement, setOutputRequirement] = useState("自然地记录本次最值得家长了解的教学信息，默认采用家庭已确认的表达偏好。");
  const [sessionMeta, setSessionMeta] = useState<{ classId: string; sessionId: string } | null>(null);
  const [rangeSessions, setRangeSessions] = useState<Array<{ id: string; code: string; date: string; semesterNumber: number }>>([]);
  const [rangeContextStudents, setRangeContextStudents] = useState<FeedbackContextStudent[]>([]);
  const [rangeStartSessionId, setRangeStartSessionId] = useState("");
  const [rangeEndSessionId, setRangeEndSessionId] = useState("");
  const [plans, setPlans] = useState<Plan[]>([]);
  const [plansLoaded, setPlansLoaded] = useState(false);
  const [activePlan, setActivePlan] = useState<Plan | null>(null);
  const [planLoading, setPlanLoading] = useState(Boolean(requestedPlanId));
  const [selectedStudentIds, setSelectedStudentIds] = useState<string[]>([]);
  const [studentOverrides, setStudentOverrides] = useState<Record<string, FeedbackPlanItemGenerationConfig>>({});
  const [independentStudentTarget, setIndependentStudentTarget] = useState<{ id: string; name: string } | null>(null);
  const [independentItemTarget, setIndependentItemTarget] = useState<{ item: PlanItem; studentName: string } | null>(null);
  const [inactiveCandidates, setInactiveCandidates] = useState<RosterCandidate[]>([]);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [localBatchSelectedItemIds, setLocalBatchSelectedItemIds] = useState<string[]>([]);
  const batchSelectedItemIds = batchSelection?.selectedItemIds ?? localBatchSelectedItemIds;
  const setBatchSelectedItemIds = batchSelection?.setSelectedItemIds ?? setLocalBatchSelectedItemIds;
  const [exportSuccess, setExportSuccess] = useState("");
  const [batchActionResult, setLocalBatchNotice] = useState<FeedbackBatchNotice | null>(null);
  const setBatchActionResult = onBatchNotice ?? setLocalBatchNotice;
  const [taskDrafts, setTaskDrafts] = useState<Record<string, TaskDraft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const {drafts,setDrafts,savingItemIds,saveItem}=useFeedbackItemDrafts(activePlan,busy,setActivePlan,setPlans,setError);
  const [contextMetaError, setContextMetaError] = useState("");
  const [contextMetaReloadKey, setContextMetaReloadKey] = useState(0);
  const [repeatExportRequest, setRepeatExportRequest] = useState<{ planId: string; mode: "complete" | "approved_only"; itemIds?: string[] } | null>(null);
  const [studioFilter, setStudioFilter] = useState<"action" | "review" | "done" | "all">("action");
  const [studioItemId, setStudioItemId] = useState("");
  const candidateDefaultsKey = useRef("");
  const activePlanResponseSequence = useRef(0);

  function changePlanType(nextType: FeedbackPlanType) {
    setType(nextType);
    const defaults = defaultFeedbackGenerationPreferences(nextType);
    setGenerationClosureType(defaults.closureType);
    setGenerationModuleKeys(defaults.moduleKeys);
  }

  function commonGenerationConfig(planType: FeedbackPlanType, requirement: string, preferences?: { closureType: string; moduleKeys: string[]; length?: string; tone?: string } | null): FeedbackPlanItemGenerationConfig {
    const defaults = defaultFeedbackGenerationPreferences(planType);
    return {
      version: 1,
      type: planType,
      outputRequirement: requirement,
      generationPreferences: {
        closureType: (preferences?.closureType ?? defaults.closureType) as FeedbackClosureType,
        moduleKeys: [...(preferences?.moduleKeys ?? defaults.moduleKeys)],
        length: (preferences?.length ?? "inherit") as FeedbackPlanItemGenerationConfig["generationPreferences"]["length"],
        tone: (preferences?.tone ?? "inherit") as FeedbackPlanItemGenerationConfig["generationPreferences"]["tone"],
      },
    };
  }

  function openIndependentStudent(student: { id: string; name: string }) {
    setIndependentStudentTarget(student);
  }

  function saveIndependentStudent(config: FeedbackPlanItemGenerationConfig) {
    if (!independentStudentTarget) return;
    setStudentOverrides((current) => ({ ...current, [independentStudentTarget.id]: config }));
    setSelectedStudentIds((current) => [...new Set([...current, independentStudentTarget.id])]);
    setIndependentStudentTarget(null);
  }

  function resetIndependentStudent() {
    if (!independentStudentTarget) return;
    setStudentOverrides((current) => {
      const next = { ...current };
      delete next[independentStudentTarget.id];
      return next;
    });
    setIndependentStudentTarget(null);
  }

  function toggleGenerationModule(key: string, enabled: boolean) {
    setGenerationModuleKeys((current) => enabled
      ? [...new Set([...current, key])]
      : current.filter((candidate) => candidate !== key));
  }

  const assessmentEvidenceForStudentIds = (studentIds: string[]) => Object.fromEntries(
    studentIds.flatMap((studentId) => workspace.confirmedAssessmentEvidence[studentId]
      ? [[studentId, workspace.confirmedAssessmentEvidence[studentId]]]
      : []),
  );

  const candidateSourceStudents = type === "stage_trend" || type === "course_end"
    ? (rangeContextStudents.length ? rangeContextStudents : workspace.contextStudents)
    : workspace.contextStudents;
  const recommendedStudents = useMemo(() => candidateSourceStudents.filter((student) => (
    (student.feedbackRecommendationReasons?.length ?? 0) > 0
  )), [candidateSourceStudents]);
  const confirmedAssessmentStudentIds = useMemo(() => new Set(
    Object.keys(workspace.confirmedAssessmentEvidence).filter((studentId) => candidateSourceStudents.some((student) => student.id === studentId)),
  ), [candidateSourceStudents, workspace.confirmedAssessmentEvidence]);
  const candidateStudents = useMemo(() => {
    if (type === "event_micro") return candidateSourceStudents;
    return candidateSourceStudents.filter((student) => student.preview.today.length > 0 || student.preview.trend !== "暂无近期评分趋势");
  }, [type, candidateSourceStudents]);

  const loadPlans = useCallback(async () => {
    if (!sessionMeta) return;
    const query = new URLSearchParams({ classId: sessionMeta.classId, semesterId: workspace.context.semesterId });
    const response = await fetch(`/api/report/feedback-plans?${query.toString()}`);
    if (!response.ok) throw new Error("无法读取反馈计划");
    const payload = await response.json() as { plans: Plan[] };
    setPlans(payload.plans);
    setPlansLoaded(true);
  }, [sessionMeta, workspace.context.semesterId]);

  const loadInactiveCandidates = useCallback(async () => {
    if (!sessionMeta || (type !== "stage_trend" && type !== "course_end")) {
      setInactiveCandidates([]);
      return;
    }
    const query = new URLSearchParams({ scope: "all", semesterId: workspace.context.semesterId });
    const response = await fetch(`/api/students?${query.toString()}`);
    if (!response.ok) throw new Error("无法读取停读学生名单");
    const students = await response.json() as RosterCandidate[];
    setInactiveCandidates(students.filter((student) => student.classId === sessionMeta.classId && student.rosterStatus === "INACTIVE"));
  }, [sessionMeta, type, workspace.context.semesterId]);

  const loadRangeSessions = useCallback(async () => {
    if (!workspace.context.semesterId || !workspace.context.className) return;
    const query = new URLSearchParams({ semesterId: workspace.context.semesterId, className: workspace.context.className, purpose: "classroom" });
    const response = await fetch(`/api/sessions?${query.toString()}`);
    if (!response.ok) throw new Error("无法读取阶段范围课次");
    const payload = await response.json() as Array<{ id: string; code: string; date: string; semesterNumber: number }>;
    setRangeSessions(payload);
  }, [workspace.context.className, workspace.context.semesterId]);

  const loadRangeContext = useCallback(async () => {
    if (!sessionMeta || (type !== "stage_trend" && type !== "course_end") || rangeSessions.length === 0) {
      setRangeContextStudents([]);
      return;
    }
    const end = rangeSessions.find((session) => session.id === (rangeEndSessionId || sessionMeta.sessionId));
    const eligible = rangeSessions.filter((session) => !end || session.date < end.date || (session.date === end.date && session.semesterNumber <= end.semesterNumber));
    const selectedRange = rangeStartSessionId
      ? eligible.slice(Math.max(0, eligible.findIndex((session) => session.id === rangeStartSessionId)))
      : type === "stage_trend" ? eligible.slice(-4) : eligible;
    const sessionIds = selectedRange.map((session) => session.id);
    if (!sessionIds.length) return;
    const query = new URLSearchParams({ semesterId: workspace.context.semesterId, sessionCode: workspace.context.sessionCode, sessionIds: sessionIds.join(",") });
    const response = await fetch(`/api/report/feedback-context?${query.toString()}`);
    if (!response.ok) throw new Error("无法读取阶段范围候选学生");
    const payload = await response.json() as { students?: FeedbackContextStudent[] };
    setRangeContextStudents(payload.students ?? []);
  }, [rangeEndSessionId, rangeSessions, rangeStartSessionId, sessionMeta, type, workspace.context.semesterId, workspace.context.sessionCode]);

  useEffect(() => {
    setSessionMeta(null);
    setActivePlan(null);
    setPlanLoading(Boolean(requestedPlanId));
    setPlans([]);
    setPlansLoaded(false);
    setInactiveCandidates([]);
    setStudentOverrides({});
    setIndependentStudentTarget(null);
    setIndependentItemTarget(null);
    setSelectedItemIds([]);
    setLocalBatchSelectedItemIds([]);
    setLocalBatchNotice(null);
    setExportSuccess("");
    setRepeatExportRequest(null);
    setContextMetaError("");
    candidateDefaultsKey.current = "";
  }, [requestedPlanId, workspace.context.semesterId, workspace.context.sessionCode]);
  useEffect(() => {
    if (!workspace.context.semesterId || !workspace.context.sessionCode) return;
    let cancelled = false;
    setContextMetaError("");
    void fetch(`/api/report/feedback-context?sessionCode=${encodeURIComponent(workspace.context.sessionCode)}&semesterId=${encodeURIComponent(workspace.context.semesterId)}`)
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as ({ session?: { id: string; classId: string } } & ApiFailurePayload) | null;
        if (!response.ok) throw new Error(apiFailureMessage(payload, `请求失败（HTTP ${response.status}）`));
        if (!payload?.session) throw new Error("当前课次缺少班级信息");
        return payload.session;
      })
      .then((session) => {
        if (cancelled) return;
        setSessionMeta({ classId: session.classId, sessionId: session.id });
        setContextMetaError("");
      })
      .catch((reason) => {
        if (!cancelled) setContextMetaError(reason instanceof Error ? reason.message : "未知错误");
      });
    return () => { cancelled = true; };
  }, [contextMetaReloadKey, workspace.context.semesterId, workspace.context.sessionCode]);
  useEffect(() => {
    if (!sessionMeta) return;
    void loadPlans().catch((reason) => setError(reason instanceof Error ? reason.message : "无法读取反馈计划"));
  }, [loadPlans, sessionMeta]);
  useEffect(() => {
    if (workspace.activeStep === "prepare") return;
    if (requestedPlanId && activePlan?.id === requestedPlanId) return;
    if (!requestedPlanId && activePlan) return;
    if (workspace.activeStep === "review" && !requestedPlanId) return;
    if (!requestedPlanId && (!sessionMeta || !plansLoaded)) return;
    const candidateId = requestedPlanId ?? plans.find((plan) => (
      plan.sessionId === sessionMeta?.sessionId
      || plan.rangeEndSessionId === sessionMeta?.sessionId
    ))?.id;
    if (!candidateId) {
      setPlanLoading(false);
      return;
    }
    if (activePlan && activePlan.id !== candidateId) setActivePlan(null);
    let cancelled = false;
    setPlanLoading(true);
    void fetch(`/api/report/feedback-plans/${encodeURIComponent(candidateId)}`)
      .then(async (response) => {
        if (!response.ok) throw new Error("无法恢复当前课次的反馈计划");
        return response.json() as Promise<{ plan: Plan }>;
      })
      .then((payload) => { if (!cancelled) setActivePlan(payload.plan); })
      .catch((reason) => { if (!cancelled) setError(reason instanceof Error ? reason.message : "无法恢复反馈计划"); })
      .finally(() => { if (!cancelled) setPlanLoading(false); });
    return () => { cancelled = true; };
  }, [activePlan, plans, plansLoaded, requestedPlanId, sessionMeta, workspace.activeStep]);
  useEffect(() => {
    void loadInactiveCandidates().catch((reason) => setError(reason instanceof Error ? reason.message : "无法读取停读学生名单"));
  }, [loadInactiveCandidates]);
  useEffect(() => {
    void loadRangeSessions().catch((reason) => setError(reason instanceof Error ? reason.message : "无法读取阶段范围课次"));
  }, [loadRangeSessions]);
  useEffect(() => {
    void loadRangeContext().catch((reason) => setError(reason instanceof Error ? reason.message : "无法读取阶段范围候选学生"));
  }, [loadRangeContext]);
  useEffect(() => {
    setRangeEndSessionId(sessionMeta?.sessionId ?? "");
  }, [sessionMeta?.sessionId]);
  useEffect(() => {
    const key = [
      workspace.context.sessionCode,
      type,
      rangeStartSessionId,
      rangeEndSessionId,
      candidateStudents.map((student) => student.id).join(","),
      recommendedStudents.map((student) => student.id).join(","),
    ].join(":");
    if (candidateDefaultsKey.current === key) return;
    candidateDefaultsKey.current = key;
    const defaultIds = type === "event_micro"
      ? [...new Set([...recommendedStudents.map((student) => student.id), ...confirmedAssessmentStudentIds])]
      : candidateStudents.map((student) => student.id);
    setSelectedStudentIds(defaultIds);
  }, [candidateStudents, confirmedAssessmentStudentIds, rangeEndSessionId, rangeStartSessionId, recommendedStudents, type, workspace.context.sessionCode]);
  useEffect(() => {
    if (!activePlan) return;
    setSelectedItemIds((current) => {
      const selectable = new Set(activePlan.items
        .filter((item) => !["approved", "exported", "stale", "generating", "queued", "pause_requested"].includes(item.status))
        .map((item) => item.id));
      return current.length ? current.filter((id) => selectable.has(id)) : [...selectable];
    });
  }, [activePlan]);

  async function createPlan() {
    if (!sessionMeta) return;
    if (workspace.draftId && !workspace.confirmed) {
      setError("当前结构化记录还没有写入。请先点击“确认写入”，再创建反馈计划，避免计划遗漏刚才的复核修改。");
      return;
    }
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/report/feedback-plans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type,
          outputRequirement,
          generationApproach,
          semesterId: workspace.context.semesterId,
          classId: sessionMeta.classId,
          sessionId: sessionMeta.sessionId,
          rangeStartSessionId: type === "stage_trend" || type === "course_end" ? (rangeStartSessionId || undefined) : undefined,
          rangeEndSessionId: type === "stage_trend" || type === "course_end" ? (rangeEndSessionId || sessionMeta.sessionId) : sessionMeta.sessionId,
          ...(type === "class_update" ? {} : { studentIds: selectedStudentIds }),
          ...(type === "class_update" ? {} : { assessmentEvidence: assessmentEvidenceForStudentIds(selectedStudentIds) }),
          ...(type === "class_update" ? {} : {
            studentOverrides: Object.entries(studentOverrides)
              .filter(([studentId]) => selectedStudentIds.includes(studentId))
              .map(([studentId, generationConfig]) => ({ studentId, generationConfig })),
          }),
          lessonMaterial: workspace.lessonMaterial,
          generationPreferences: {
            closureType: generationClosureType,
            moduleKeys: generationModuleKeys,
          },
        }),
      });
      const payload = await response.json() as { plan?: Plan } & ApiFailurePayload;
      if (!response.ok || !payload.plan) throw new Error(apiFailureMessage(payload, "创建反馈计划失败"));
      await openPlan(payload.plan.id);
      workspace.setActiveStep("generate");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "创建反馈计划失败"); }
    finally { setBusy(false); }
  }

  async function retainStaleText(plan: Plan) {
    const itemIds = plan.items.filter((item) => item.status === "stale" && item.finalText?.trim()).map((item) => item.id);
    if (!itemIds.length) return;
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/report/feedback-plans/${plan.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retain_stale", itemIds }),
      });
      const payload = await response.json().catch(() => null) as ApiFailurePayload | null;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "保留现有反馈失败"));
      await openPlan(plan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保留现有反馈失败"); }
    finally { setBusy(false); }
  }

  async function openPlan(id: string): Promise<Plan> {
    const responseSequence = ++activePlanResponseSequence.current;
    const response = await fetch(`/api/report/feedback-plans/${id}`);
    if (!response.ok) throw new Error("无法读取反馈计划详情");
    const payload = await response.json() as { plan: Plan };
    if (responseSequence === activePlanResponseSequence.current) setActivePlan(payload.plan);
    await loadPlans();
    return payload.plan;
  }

  function startNewPlan() {
    const url = new URL(window.location.href);
    url.searchParams.delete("planId");
    window.history.replaceState({}, "", url);
    setActivePlan(null);
    setSelectedItemIds([]);
    setDrafts({});
    setTaskDrafts({});
    setRepeatExportRequest(null);
    setError("");
    candidateDefaultsKey.current = "";
  }

  function openPlanRevision() {
    if (embeddedPlanId) {
      window.open("/feedback?" + new URLSearchParams({planId:embeddedPlanId,view:"plan"}), "_blank", "noopener,noreferrer");
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("view", "plan");
    window.location.assign(`${url.pathname}?${url.searchParams.toString()}${url.hash}`);
  }

  async function resolvePreferenceCandidate(item: PlanItem, candidateId: string, decision: "confirmed" | "rejected") {
    if (!item.studentId) return;
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/students/${encodeURIComponent(item.studentId)}/communication-preference/candidates/${encodeURIComponent(candidateId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      const payload = await response.json().catch(() => null) as ApiFailurePayload | null;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "处理沟通偏好候选失败"));
      if (activePlan) await openPlan(activePlan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "处理沟通偏好候选失败"); }
    finally { setBusy(false); }
  }

  function openIndependentItem(item: PlanItem) {
    if (!item.studentId || !item.student) return;
    setIndependentItemTarget({ item, studentName: item.student.name });
  }

  async function saveIndependentItem(config: FeedbackPlanItemGenerationConfig | null) {
    if (!activePlan || !independentItemTarget) return;
    if (planHasGenerationTrace(activePlan)) {
      setError("已有草稿的计划不能原位修改学生设置，请回到“规划”建立修正计划。");
      return;
    }
    const item = independentItemTarget.item;
    if (item.finalText?.trim() && item.reviewMode !== "teacher_edited") {
      const confirmed = window.confirm("修改独立计划会清除这位学生当前未批准的草稿，之后需要请助教补写。是否继续？");
      if (!confirmed) return;
    }
    const response = await fetch(`/api/report/feedback-plans/${activePlan.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "item", itemId: item.id, patch: { generationConfig: config, expectedItemRevision: item.itemRevision } }),
    });
    const payload = await response.json().catch(() => null) as ApiFailurePayload | null;
    if (!response.ok) throw new Error(apiFailureMessage(payload, "保存学生独立计划失败"));
    await openPlan(activePlan.id);
    setIndependentItemTarget(null);
  }

  async function approvePlan(plan: Plan, explicitItemIds?: string[], batchSummary?: { selectedCount: number; skippedReasons: string[] }) {
    const approvalIds = explicitItemIds ?? selectedItemIds;
    const dirtySelected = plan.items.filter((item) => {
      const draft = drafts[item.id];
      return approvalIds.includes(item.id) && draft && draft.text !== (item.finalText ?? "");
    });
    if (dirtySelected.length) {
      setError(`请先保存所选反馈中的未保存修改：${dirtySelected.map((item) => item.student?.name ?? "班级公共反馈").join("、")}`);
      return;
    }
    setBusy(true); setError(""); setBatchActionResult(null); setExportSuccess("");
    try {
      const approvable = plan.items.filter((item) => (
        approvalIds.includes(item.id)
        && !["approved", "exported", "stale", "generating"].includes(item.status)
        && Boolean(item.finalText?.trim())
        && auditStatus(item) !== "blocked"
      ));
      if (!approvable.length) {
        const selected = plan.items.filter((item) => approvalIds.includes(item.id));
        const failures = selected.map((item) => {
          const name = item.student?.name ?? "班级公共反馈";
          if (!item.finalText?.trim()) return `${name}：尚无最终文本`;
          if (["stale", "generating"].includes(item.status)) return `${name}：${planStatusLabel(item.status)}`;
          if (auditStatus(item) === "blocked") return `${name}：存在必须先修改的程序核验问题`;
          return `${name}：当前状态不能批准`;
        });
        throw new Error(failures.length ? failures.join("；") : "请先选择要批准的反馈条目。");
      }
      const expectedHashes = Object.fromEntries(approvable.map((item) => [item.id, item.finalTextHash || ""]));
      const response = await fetch(`/api/report/feedback-plans/${plan.id}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "approve", itemIds: approvable.map((item) => item.id), expectedHashes }),
      });
      const payload = await response.json() as ApiFailurePayload;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "批准反馈失败"));
      if (batchSummary) {
        const skippedCount = Math.max(0, batchSummary.selectedCount - approvable.length);
        const skippedReasons = [...new Set(batchSummary.skippedReasons)];
        setBatchActionResult({
          tone: skippedCount > 0 ? "warning" : "success",
          message: `已批准 ${approvable.length} 条；未处理 ${skippedCount} 条${skippedReasons.length ? `：${skippedReasons.join("；")}` : "。"}`,
        });
      }
      await openPlan(plan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "批准反馈失败"); }
    finally { setBusy(false); }
  }

  async function createTask(plan: Plan, item: PlanItem) {
    const composition = parseObject(item.compositionSnapshot);
    const followup = (composition.modules || []).find((module: { key: string; content?: string }) => module.key === "followup_observation" || module.key === "teacher_support");
    const anchorId = plan.rangeEndSessionId || plan.sessionId;
    const anchorIndex = rangeSessions.findIndex((session) => session.id === anchorId);
    const nextSession = anchorIndex >= 0 ? rangeSessions[anchorIndex + 1] : undefined;
    const draft = taskDrafts[item.id] ?? {
      action: followup?.content || "在后续课次观察该问题是否稳定改善",
      dueType: nextSession ? "session" as const : "date" as const,
      dueSessionId: nextSession?.id ?? "",
      dueDate: "",
    };
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/report/feedback-plans/${plan.id}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "task",
          itemId: item.id,
          taskAction: draft.action,
          dueType: draft.dueType,
          dueSessionId: draft.dueType === "session" ? draft.dueSessionId || undefined : undefined,
          dueDate: draft.dueType === "date" ? draft.dueDate : undefined,
          estimatedMinutes: 3,
          promiseExcerpt: followup?.content || draft.action,
        }),
      });
      const payload = await response.json() as ApiFailurePayload;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "创建教师任务失败"));
      await openPlan(plan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "创建教师任务失败"); }
    finally { setBusy(false); }
  }

  async function uploadAttachment(plan: Plan, item: PlanItem, file: File | undefined) {
    if (!file) return;
    setBusy(true); setError("");
    try {
      const form = new FormData(); form.set("file", file); form.set("itemId", item.id);
      const response = await fetch(`/api/report/feedback-plans/${plan.id}/attachments`, { method: "POST", body: form });
      const payload = await response.json().catch(() => null) as ApiFailurePayload | null;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "保存附件失败"));
      await openPlan(plan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存附件失败"); }
    finally { setBusy(false); }
  }

  async function removeAttachment(plan: Plan, attachmentId: string) {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/report/feedback-plans/${plan.id}/attachments`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attachmentId }),
      });
      const payload = await response.json().catch(() => null) as ApiFailurePayload | null;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "删除附件失败"));
      await openPlan(plan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "删除附件失败"); }
    finally { setBusy(false); }
  }

  async function exportPlan(plan: Plan, mode: "complete" | "approved_only", allowRepeat = false, itemIds?: string[]) {
    setBusy(true); setError(""); setExportSuccess(""); setBatchActionResult(null);
    try {
      await downloadFeedbackExport(plan.id,{action:"export",mode,allowRepeat,itemIds},
        ()=>setRepeatExportRequest({planId:plan.id,mode,itemIds}));
      setRepeatExportRequest(null);
      const scopedExportItems = plan.items.filter((item) => (!itemIds || itemIds.includes(item.id)) && !feedbackBatchExportReason(item));
      let downloadedItems = mode === "approved_only" && !plan.legacyReadonly
        ? scopedExportItems.filter((item) => item.status === "approved") : scopedExportItems;
      if (!downloadedItems.length && allowRepeat) downloadedItems = scopedExportItems;
      if (presentation === "studio") {
          const exportedItemIds = new Set(downloadedItems.map((item) => item.id));
          setBatchSelectedItemIds((current) => current.filter((id) => !exportedItemIds.has(id)));
          const skippedItems = selectedBatchItems.filter((item) => !exportedItemIds.has(item.id));
          const skippedCount = skippedItems.length;
          const skippedReasons = skippedItems.map((item) => `${item.student?.name ?? "班级公共反馈"}：${feedbackBatchExportReason(item) || "不在本次下载范围"}`);
          setBatchActionResult({
            tone: skippedCount > 0 ? "warning" : "success",
            message: `已导出 ${downloadedItems.length} 条；未处理 ${skippedCount} 条${skippedReasons.length ? `：${skippedReasons.join("；")}` : "。"}`,
          });
      } else {
        setExportSuccess(`已下载 ${downloadedItems.length} 条反馈。`);
      }
      await openPlan(plan.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "反馈计划导出失败"); }
    finally { setBusy(false); }
  }

  async function exportWeComDrafts(plan: Plan) {
    setBusy(true); setError("");
    try {
      await downloadFeedbackExport(plan.id,{action:"export_wecom_drafts"});
    } catch (reason) { setError(reason instanceof Error ? reason.message : "企微草稿包导出失败"); }
    finally { setBusy(false); }
  }

  async function deletePlan(plan: Plan) {
    if (!window.confirm(`确认删除“${typeLabels[plan.type]}”计划及其受控附件吗？此操作不可撤销。`)) return;
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/report/feedback-plans/${plan.id}`, { method: "DELETE" });
      const payload = await response.json().catch(() => null) as ApiFailurePayload | null;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "删除反馈计划失败"));
      setActivePlan(null);
      await loadPlans();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "删除反馈计划失败"); }
    finally { setBusy(false); }
  }

  async function archivePlan(plan: Plan) {
    if (!window.confirm(`确认归档“${typeLabels[plan.type]}”计划吗？归档后默认不显示，但仍可在反馈历史中恢复。`)) return;
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/report/feedback-plans/${plan.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "archive" }),
      });
      const payload = await response.json() as ApiFailurePayload;
      if (!response.ok) throw new Error(apiFailureMessage(payload, "归档反馈计划失败"));
      setActivePlan(null);
      await loadPlans();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "归档反馈计划失败"); }
    finally { setBusy(false); }
  }

  const studioMatches = useCallback((item: PlanItem, filter: typeof studioFilter) => {
    if (filter === "all") return true;
    if (filter === "done") return ["approved", "exported"].includes(item.status);
    if (filter === "review") return item.status === "needs_review";
    return ["evidence_ready", "queued", "generating", "generation_failed", "stale", "pause_requested", "paused"].includes(item.status)
      || !["needs_review", "approved", "exported"].includes(item.status);
  }, []);

  useEffect(() => {
    if (presentation !== "studio" || !activePlan?.items.length) return;
    const visible = activePlan.items.filter((item) => studioMatches(item, studioFilter));
    if (!visible.some((item) => item.id === studioItemId)) setStudioItemId((visible[0] ?? activePlan.items[0]).id);
  }, [activePlan, presentation, studioFilter, studioItemId, studioMatches]);

  useEffect(() => {
    if (presentation !== "studio" || !focusItemId || !activePlan?.items.length) return;
    const target = activePlan.items.find((item) => item.id === focusItemId);
    if (!target) return;
    const targetFilter = ["approved", "exported"].includes(target.status)
      ? "done"
      : target.status === "needs_review" ? "review" : "action";
    setStudioFilter(targetFilter);
    setStudioItemId(target.id);
  }, [activePlan, focusItemId, presentation]);

  if (!showPanel) return null;
  const isReview = workspace.activeStep === "review";
  const isGenerate = workspace.activeStep === "generate";
  const isExport = workspace.activeStep === "export";
  const studioMode = presentation === "studio" && isExport;
  const title = isReview ? "复核与反馈计划" : isGenerate ? "助教交接" : studioMode ? "逐学生计划工作室" : "编辑与导出";
  const description = isReview
    ? "确认课堂记录后，填写反馈对象和写作要求，将计划交给助教。"
    : isGenerate
      ? "助教提交后，可从反馈计划里继续复核和编辑。"
    : isExport
      ? studioMode ? "一次只聚焦一名学生；左侧切换对象，右侧完成证据复核、正文编辑、独立设置与批准。" : "只把已批准的教师最终文本写入 Excel；未批准条目不会进入导出。"
      : "默认展示学生、历史趋势、证据摘要、模型建议、家庭偏好和可编辑正文；其余内容在高级区域。";
  const legacyGenerationRetired = Boolean(activePlan && feedbackPlanUsesRetiredLegacyGeneration(activePlan));
  const staleTextCount = activePlan?.items.filter((item) => item.status === "stale" && item.finalText?.trim()).length ?? 0;
  const allItemsApproved = Boolean(activePlan?.items.length && activePlan.items.every((item) => ["approved", "exported"].includes(item.status)));
  const archivedReadOnly = Boolean(activePlan?.archivedAt || activePlan?.legacyReadonly);
  const studioItems = activePlan?.items.filter((item) => studioMatches(item, studioFilter)) ?? [];
  const batchSelectableItems = (activePlan?.items ?? []).filter((item) => !feedbackBatchSelectionReason(item, activePlan?.id ?? "", activePlan?.id ?? "", planStatusLabel(item.status)));
  const selectedBatchItems = (activePlan?.items ?? []).filter((item) => batchSelectedItemIds.includes(item.id));
  const selectedBatchApprovalItems = selectedBatchItems.filter((item) => !feedbackBatchApprovalReason(item, planStatusLabel(item.status)));
  const selectedBatchExportItems = selectedBatchItems.filter((item) => !feedbackBatchExportReason(item, planStatusLabel(item.status)));
  const unsavedBatchApprovalItems = selectedBatchApprovalItems.filter((item) => {
    const draft = drafts[item.id];
    return Boolean(draft && draft.text !== (item.finalText ?? "")) || savingItemIds.includes(item.id);
  });
  const unhandledBatchApprovals = selectedBatchItems.flatMap((item) => {
    const reason = feedbackBatchApprovalReason(item, planStatusLabel(item.status))
      || (unsavedBatchApprovalItems.includes(item) ? "正文未保存，先保存反馈" : "");
    return reason ? [`${item.student?.name ?? "班级公共反馈"}：${reason}`] : [];
  });
  const unhandledBatchExports = selectedBatchItems.flatMap((item) => {
    const reason = feedbackBatchExportReason(item, planStatusLabel(item.status));
    return reason ? [`${item.student?.name ?? "班级公共反馈"}：${reason}`] : [];
  });
  const visibleBatchSelectableItems = studioItems.filter((item) => !feedbackBatchSelectionReason(item, activePlan?.id ?? "", activePlan?.id ?? "", planStatusLabel(item.status)));
  const requestedExportItemIds = studioMode ? selectedBatchExportItems.map((item) => item.id) : selectedItemIds;
  function approveSelectedBatchItems(plan: Plan) {
    const pendingIds = selectedBatchApprovalItems
      .filter((item) => !unsavedBatchApprovalItems.includes(item))
      .map((item) => item.id);
    return approvePlan(plan, pendingIds, {
      selectedCount: selectedBatchItems.length,
      skippedReasons: unhandledBatchApprovals,
    });
  }
  const visiblePlanItems = studioMode && studioItemId
    ? activePlan?.items.filter((item) => item.id === studioItemId) ?? []
    : activePlan?.items ?? [];
  const hasUnconfirmedDraft = Boolean(workspace.draftId && !workspace.confirmed);

  const publicGenerationConfig = commonGenerationConfig(type, outputRequirement, {
    closureType: generationClosureType,
    moduleKeys: generationModuleKeys,
  });
  const independentStudentConfig = independentStudentTarget
    ? independentConfigFromCommon(publicGenerationConfig, studentOverrides[independentStudentTarget.id] ?? null)
    : publicGenerationConfig;
  const independentItemConfig = independentItemTarget && activePlan
    ? independentConfigFromCommon(
      commonGenerationConfig(activePlan.type, activePlan.outputRequirement, activePlan.input?.generationPreferences),
      independentItemTarget.item.generationConfig,
    )
    : publicGenerationConfig;

  const sectionActions = isReview
    ? <div className="feedback-plan-header-actions">
      {activePlan && <Button uiSize="sm" variant="secondary" onClick={startNewPlan} disabled={busy}>新建反馈计划</Button>}
      <Button onClick={() => activePlan ? workspace.setActiveStep("generate") : void createPlan()} disabled={busy || (!activePlan && (hasUnconfirmedDraft || !sessionMeta || !outputRequirement.trim() || (type !== "class_update" && selectedStudentIds.length === 0)))}>{busy ? "处理中…" : activePlan ? "交给助教" : "交给助教"}</Button>
      {activePlan && !archivedReadOnly && activePlan.status === "draft" && <Button uiSize="sm" variant="ghost" onClick={() => void deletePlan(activePlan)} disabled={busy}>删除草稿</Button>}
    </div>
    : activePlan ? <div className="feedback-plan-header-actions">
      <div className="feedback-plan-current-actions" aria-label="当前计划操作">
        {legacyGenerationRetired && (isGenerate || studioMode) && !["queued", "generating", "pause_requested"].includes(activePlan.status) && <Button uiSize="sm" variant="secondary" onClick={openPlanRevision} disabled={busy}>另存为新计划</Button>}
        {isExport && staleTextCount > 0 && <Button uiSize="sm" variant="secondary" onClick={() => void retainStaleText(activePlan)} disabled={busy || archivedReadOnly}>保留现有正文（{staleTextCount}）</Button>}
        {isExport && studioMode && <Button uiSize="sm" onClick={() => void approveSelectedBatchItems(activePlan)} disabled={busy || archivedReadOnly || !selectedBatchApprovalItems.length || unsavedBatchApprovalItems.length > 0}>批准已勾选反馈（{selectedBatchApprovalItems.length}）</Button>}
        {isExport && !studioMode && !allItemsApproved && <Button uiSize="sm" onClick={() => void approvePlan(activePlan)} disabled={busy || archivedReadOnly || selectedItemIds.length === 0}>批准所选可通过项</Button>}
      </div>
      {isExport && <div className="feedback-plan-tool-actions" role="toolbar" aria-label="计划工具栏">
        <Button uiSize="sm" variant="secondary" onClick={() => void exportPlan(activePlan, "complete", false, requestedExportItemIds)} disabled={busy || !requestedExportItemIds.length}>{studioMode ? `导出已勾选反馈（${selectedBatchExportItems.length}）` : "导出已选反馈"}</Button>
        <Button uiSize="sm" variant="secondary" onClick={() => void exportPlan(activePlan, "complete")} disabled={busy || !allItemsApproved}>导出全部反馈</Button>
        <Button uiSize="sm" variant="secondary" onClick={() => void exportPlan(activePlan, "approved_only")} disabled={busy || !activePlan.items.some((item) => item.status === "approved")}>导出尚未下载的已批准反馈</Button>
        <Button uiSize="sm" variant="secondary" onClick={() => void exportWeComDrafts(activePlan)} disabled={busy || !activePlan.items.some((item) => item.studentId && ["approved", "exported"].includes(item.status) && item.finalText?.trim())}>导出企微草稿 JSON</Button>
        {!archivedReadOnly && <Button uiSize="sm" variant="ghost" onClick={() => void archivePlan(activePlan)} disabled={busy}>归档计划</Button>}
      </div>}
    </div> : null;

  return <Section title={title} description={description} className="feedback-plan-panel" actions={sectionActions}>

    {error && <StatusBanner tone="danger">{error}</StatusBanner>}
    {exportSuccess && <StatusBanner tone="success">{exportSuccess}</StatusBanner>}
    {batchActionResult && <StatusBanner tone={batchActionResult.tone}>{batchActionResult.message}</StatusBanner>}
    {isReview && !activePlan && hasUnconfirmedDraft && <StatusBanner tone="warning">当前结构化记录尚未写入，暂不能交给助教。请先在上方完成“确认写入”；之后候选学生和证据会自动刷新。</StatusBanner>}
    {contextMetaError && <StatusBanner tone="danger"><span>当前课次信息读取失败：{contextMetaError}</span><Button uiSize="sm" variant="secondary" onClick={() => setContextMetaReloadKey((key) => key + 1)}>重试读取课次</Button></StatusBanner>}
    {archivedReadOnly && <StatusBanner tone="warning">{activePlan?.archivedAt ? "已归档，只读；请在反馈历史中取消归档后修改。" : "历史版本只读。请另存为新计划后修改。"}</StatusBanner>}
    {!isReview && !activePlan && (planLoading || !plansLoaded) && <StatusBanner tone="info">正在读取反馈计划…</StatusBanner>}
    {!isReview && !activePlan && !planLoading && plansLoaded && !requestedPlanId && <StatusBanner tone="warning"><span>当前课次还没有可恢复的反馈计划，请先回到“复核”步骤创建计划。</span><Button uiSize="sm" variant="secondary" onClick={() => workspace.setActiveStep("review")}>返回复核</Button></StatusBanner>}
    {repeatExportRequest && activePlan?.id === repeatExportRequest.planId && <StatusBanner tone="warning"><span>相同文本已经导出过。只有确实需要重新下载时才继续。</span><Button uiSize="sm" variant="secondary" onClick={() => void exportPlan(activePlan, repeatExportRequest.mode, true, repeatExportRequest.itemIds)} disabled={busy}>确认重复导出</Button><Button uiSize="sm" variant="ghost" onClick={() => setRepeatExportRequest(null)} disabled={busy}>取消</Button></StatusBanner>}
    {activePlan&&(studioMode||isGenerate)&&!archivedReadOnly&&<StatusBanner tone="info">已保存的证据可交给助教。<AgentHandoff label="复制反馈任务" task={"请用叶儿粑读取反馈计划 "+activePlan.id+"，通过 get_feedback_items 取证，按学生起草并用 submit_feedback_drafts 交回待审稿。保留手改，不审批、不发送。"}/></StatusBanner>}
    {isReview && !activePlan && <div className="feedback-plan-create">
      <div className="feedback-plan-form-grid">
        <label><span>反馈类型</span><select aria-label="反馈类型" value={type} onChange={(event) => changePlanType(event.target.value as FeedbackPlanType)}>{Object.entries(typeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label><span>反馈要求与补充事实</span><textarea rows={3} value={outputRequirement} onChange={(event) => setOutputRequirement(event.target.value)} placeholder="告诉助教这次怎么写，也可以补充或纠正事实；老师在这里写出的事实会直接视为已确认。" /></label>
      </div>
      <fieldset className="feedback-plan-generation-preferences">
        <legend>写作结构</legend>
        <p>结尾类型和可选模块在创建计划时确定，并写入计划快照；生成与审核会遵守这里的选择，导出阶段只负责使用已批准正文。不选择模块时，按当前反馈类型自然组织，不会因数量阻断。</p>
        <div className="feedback-plan-form-grid">
          <label><span>结尾类型</span><select aria-label="生成结尾类型" value={generationClosureType} onChange={(event) => setGenerationClosureType(event.target.value)}>{FEEDBACK_CLOSURES_BY_TYPE[type].map((closure) => <option key={closure} value={closure}>{closureLabels[closure] || closure}</option>)}</select></label>
          <div className="feedback-plan-modules" aria-label="公共计划可选模块"><span className="feedback-plan-label">写作模块（可选）</span>{FEEDBACK_MODULES[type].map((key) => {
            const label = moduleLabels[key] || key;
            const descriptionId = `feedback-public-${key}-description`;
            return <label key={key} className={`feedback-plan-module ${generationModuleKeys.includes(key) ? "is-selected" : ""}`}>
              <input type="checkbox" checked={generationModuleKeys.includes(key)} aria-label={`选择公共模块：${label}`} aria-describedby={descriptionId} onChange={(event) => toggleGenerationModule(key, event.target.checked)} />
              <span><strong>{label}</strong><small id={descriptionId}>{moduleDescriptions[key] || "决定这条反馈关注的内容"}</small></span>
            </label>;
          })}</div>
        </div>
      </fieldset>
      {type !== "class_update" && <fieldset className="feedback-plan-candidates">
        <legend>反馈对象</legend>
        <div className="feedback-plan-candidate-toolbar"><span>{selectedStudentIds.length} 人已选择</span><div><Button uiSize="sm" variant="ghost" onClick={() => setSelectedStudentIds(candidateStudents.map((student) => student.id))}>全选在读</Button><Button uiSize="sm" variant="ghost" onClick={() => setSelectedStudentIds([])}>清空</Button>{type === "event_micro" && <Button uiSize="sm" variant="ghost" onClick={() => setSelectedStudentIds(recommendedStudents.map((student) => student.id))}>仅推荐</Button>}</div></div>
        <div className="feedback-plan-candidate-grid">{candidateStudents.length ? candidateStudents.map((student) => { const recommended = recommendedStudents.some((candidate) => candidate.id === student.id); const hasAssessment = confirmedAssessmentStudentIds.has(student.id); const independent = Boolean(studentOverrides[student.id]); return <div key={student.id} className={`feedback-plan-candidate ${selectedStudentIds.includes(student.id) ? "is-selected" : ""}`}><label><input type="checkbox" checked={selectedStudentIds.includes(student.id)} onChange={(event) => setSelectedStudentIds((ids) => event.target.checked ? [...new Set([...ids, student.id])] : ids.filter((id) => id !== student.id))} /><span><strong>{student.name}</strong><small>{recommended ? student.feedbackRecommendationReasons?.join("、") : hasAssessment ? "已有确认 PDF 证据" : "有确认记录，可手动加入"}</small></span></label><Button type="button" uiSize="sm" variant={independent ? "secondary" : "ghost"} onClick={() => openIndependentStudent({ id: student.id, name: student.name })}>{independent ? "独立计划" : "单独设置"}</Button></div>; }) : <span>当前上下文暂无候选学生</span>}</div>
        {(type === "stage_trend" || type === "course_end") && inactiveCandidates.length > 0 && <details className="feedback-plan-inactive-candidates"><summary>停读学生（仅手动加入）</summary><div className="feedback-plan-candidate-grid">{inactiveCandidates.map((student) => { const independent = Boolean(studentOverrides[student.id]); return <div key={student.id} className={`feedback-plan-candidate ${selectedStudentIds.includes(student.id) ? "is-selected" : ""}`}><label><input type="checkbox" checked={selectedStudentIds.includes(student.id)} onChange={(event) => setSelectedStudentIds((ids) => event.target.checked ? [...new Set([...ids, student.id])] : ids.filter((id) => id !== student.id))} /><span><strong>{student.name}</strong><small>停读 · 手动加入后按历史范围取证</small></span></label><Button type="button" uiSize="sm" variant={independent ? "secondary" : "ghost"} onClick={() => openIndependentStudent({ id: student.id, name: student.name })}>{independent ? "独立计划" : "单独设置"}</Button></div>; })}</div></details>}
      </fieldset>}
      {(type === "stage_trend" || type === "course_end") && <fieldset className="feedback-plan-range"><legend>{type === "stage_trend" ? "阶段范围" : "学期范围"}</legend><p>{type === "stage_trend" ? "首次默认最近四次已完成课次，后续从上一份已批准阶段反馈之后开始。" : "默认覆盖当前学期截至当前课次的全部范围。"}</p><div className="feedback-plan-form-grid"><label><span>起始课次</span><select aria-label="反馈计划起始课次" value={rangeStartSessionId} onChange={(event) => setRangeStartSessionId(event.target.value)}><option value="">自动</option>{rangeSessions.map((session) => <option key={session.id} value={session.id}>{session.code} · {session.date} · 第{session.semesterNumber}次</option>)}</select></label><label><span>截止课次</span><select aria-label="反馈计划截止课次" value={rangeEndSessionId} onChange={(event) => setRangeEndSessionId(event.target.value)}>{rangeSessions.map((session) => <option key={session.id} value={session.id}>{session.code} · {session.date} · 第{session.semesterNumber}次</option>)}</select></label></div></fieldset>}
    </div>}
    {isReview && activePlan && <div className="feedback-plan-existing" role="status"><strong>已恢复反馈计划：{activePlan.displayName?.trim() || typeLabels[activePlan.type]}</strong><span>{typeLabels[activePlan.type]} · {planStatusLabel(activePlan.status)} · {activePlan.items.length} 条目 · {activePlan.outputRequirement}</span><p>{feedbackPlanUsesRetiredLegacyGeneration(activePlan) ? "旧生成方式已经退役；历史配置只读，已有正文仍可复核、批准和导出。需要新稿时可另存后交给助教。" : "核对课次与材料后，可将已有计划交给助教。"}</p></div>}
    {isReview && plans.length > 0 && <div className="feedback-plan-history"><div><strong>计划历史</strong><span>可按名称恢复最近 8 个计划</span></div><div className="feedback-plan-history-list">{plans.slice(0, 8).map((plan) => <Button key={plan.id} uiSize="sm" variant={activePlan?.id === plan.id ? "secondary" : "ghost"} onClick={() => void openPlan(plan.id)}>{plan.displayName?.trim() || typeLabels[plan.type]} · {feedbackPlanConfiguredApproachLabel(plan)} · {planStatusLabel(plan.status)} · {plan.items.length}条</Button>)}</div></div>}
    {isGenerate && activePlan && <div className="feedback-plan-generation" role="status">
      <div className="feedback-plan-generation__summary">
        <div><strong>{typeLabels[activePlan.type]}</strong><span>{planStatusLabel(activePlan.status)}</span></div>
        <Badge tone={activePlan.status === "generation_failed" ? "danger" : activePlan.status === "paused" ? "neutral" : "info"}>{planStatusLabel(activePlan.status)}</Badge>
      </div>
      {activePlan.status === "draft" && legacyGenerationRetired && <StatusBanner tone="warning"><span>历史配置只读，已有正文仍可复核、批准和导出。</span><Button uiSize="sm" variant="secondary" onClick={openPlanRevision}>另存为新计划</Button></StatusBanner>}
      <div className="feedback-generation-item-times">
        {activePlan.items.map((item) => <div key={item.id}><span>{item.student?.name ?? "班级公共反馈"}<small>{itemGenerationSummary(activePlan, item)}</small></span><Badge tone={item.status === "generation_failed" ? "danger" : item.status === "generating" ? "info" : item.generationDurationMs !== null && item.generationDurationMs !== undefined ? "success" : "neutral"}>{planStatusLabel(item.status)}</Badge><strong>{item.generationDurationMs !== null && item.generationDurationMs !== undefined ? formatDuration(item.generationDurationMs) : item.status === "generating" && item.generationStartedAt ? formatDuration(Date.now() - new Date(item.generationStartedAt).getTime()) : "—"}</strong></div>)}
      </div>
      {activePlan.items.filter((item) => item.status === "generation_failed").map((item) => <StatusBanner key={item.id} tone="danger"><span>{item.student?.name ?? "班级公共反馈"}：{item.generationError || "本条生成失败"} · {itemGenerationSummary(activePlan, item)}</span></StatusBanner>)}
      {["in_review", "approved", "partially_approved", "exported", "partially_exported"].includes(activePlan.status) && <div className="feedback-generation-complete"><div><strong>反馈已交回</strong><span>请核对正文和对应证据。</span></div><Button onClick={() => workspace.setActiveStep("export")}>查看并编辑反馈</Button></div>}
    </div>}
    {isExport && activePlan && <div className={`feedback-plan-detail ${studioMode ? "feedback-plan-detail--studio" : ""} ${studioMode && externalNavigator ? "feedback-plan-detail--studio-external" : ""}`}>
      {studioMode && !externalNavigator && <aside className="feedback-plan-studio-sidebar" aria-label={activePlan.type === "class_update" ? "班级公共反馈导航" : "计划学生导航"}>
        <header><strong>{activePlan.type === "class_update" ? `${activePlan.items.length} 条班级公共反馈` : `${activePlan.items.length} 名反馈对象`}</strong><span>一次只处理一条</span><div className="feedback-plan-studio-export-selection"><span>已勾选批量操作 {selectedBatchItems.length}/{batchSelectableItems.length} · 可批准 {selectedBatchApprovalItems.length} · 可导出 {selectedBatchExportItems.length}</span><div><Button uiSize="sm" variant="ghost" onClick={() => setBatchSelectedItemIds((current) => addFeedbackBatchSelection(current, visibleBatchSelectableItems.map((item) => item.id)))} disabled={!visibleBatchSelectableItems.length}>全选当前筛选</Button><Button uiSize="sm" variant="ghost" onClick={() => setBatchSelectedItemIds([])} disabled={!batchSelectedItemIds.length}>清空</Button></div></div></header>
        {unsavedBatchApprovalItems.length > 0 && <p role="status">有 {unsavedBatchApprovalItems.length} 条待批准正文尚未保存，请先保存后再批量批准。</p>}
        {selectedBatchItems.length > 0 && (unhandledBatchApprovals.length > 0 || unhandledBatchExports.length > 0) && <details className="feedback-plan-studio-batch-summary"><summary>本次批准可处理 {selectedBatchApprovalItems.length - unsavedBatchApprovalItems.length} 条，导出可处理 {selectedBatchExportItems.length} 条；查看未处理原因</summary><div><strong>批准未处理</strong><ul>{unhandledBatchApprovals.length ? unhandledBatchApprovals.map((reason) => <li key={`approve:${reason}`}>{reason}</li>) : <li>无</li>}</ul><strong>导出未处理</strong><ul>{unhandledBatchExports.length ? unhandledBatchExports.map((reason) => <li key={`export:${reason}`}>{reason}</li>) : <li>无</li>}</ul><strong>本次批准范围</strong><p>{selectedBatchApprovalItems.filter((item) => !unsavedBatchApprovalItems.includes(item)).map((item) => item.student?.name ?? "班级公共反馈").join("、") || "无"}</p><strong>本次导出范围</strong><p>{selectedBatchExportItems.map((item) => item.student?.name ?? "班级公共反馈").join("、") || "无"}</p></div></details>}
        <div className="feedback-plan-studio-filters">{(["action", "review", "done", "all"] as const).map((filter) => <button type="button" key={filter} className={studioFilter === filter ? "is-active" : ""} onClick={() => setStudioFilter(filter)}>{filter === "action" ? "待处理" : filter === "review" ? "待复核" : filter === "done" ? "已完成" : "全部"}<small>{activePlan.items.filter((item) => studioMatches(item, filter)).length}</small></button>)}</div>
        <div className="feedback-plan-studio-students">{studioItems.length ? studioItems.map((item) => { const reason = feedbackBatchSelectionReason(item, activePlan.id, activePlan.id, planStatusLabel(item.status)); const actionReason = item.status === "needs_review" ? feedbackBatchApprovalReason(item, planStatusLabel(item.status)) : feedbackBatchExportReason(item, planStatusLabel(item.status)); return <div key={item.id} className={`feedback-plan-studio-student ${studioItemId === item.id ? "is-active" : ""}`}><label title={reason || actionReason || "可批量操作"}><input type="checkbox" aria-label={`批量选择${item.student?.name ?? "班级公共"}反馈`} checked={batchSelectedItemIds.includes(item.id)} disabled={Boolean(reason)} onChange={(event) => setBatchSelectedItemIds((ids) => toggleFeedbackBatchSelection(ids, item.id, event.target.checked))} /></label><button type="button" onClick={() => setStudioItemId(item.id)}><span><strong>{item.student?.name ?? "班级公共反馈"}</strong><small>{item.student?.studentId ?? "公共条目"}{reason ? ` · ${reason}` : actionReason ? ` · ${actionReason}` : ""}</small></span><Badge tone={item.status === "generation_failed" || item.status === "stale" ? "danger" : ["approved", "exported"].includes(item.status) ? "success" : "warning"}>{planStatusLabel(item.status)}</Badge></button></div>; }) : <p>当前筛选下没有条目</p>}</div>
      </aside>}
      <header className="feedback-plan-detail__heading"><div><strong>{typeLabels[activePlan.type]}</strong><span>{activePlan.outputRequirement}</span></div><Badge tone={activePlan.status === "stale" ? "danger" : activePlan.status === "approved" || activePlan.status === "exported" ? "success" : "warning"}>{planStatusLabel(activePlan.status)}</Badge></header>{!studioMode && <div className="feedback-plan-selection-toolbar"><span>已选择 {selectedItemIds.length}/{activePlan.items.length} 条</span><div><Button uiSize="sm" variant="ghost" disabled={archivedReadOnly} onClick={() => setSelectedItemIds(activePlan.items.filter((item) => !["approved", "exported", "stale", "generating", "queued"].includes(item.status)).map((item) => item.id))}>选择可批准项</Button><Button uiSize="sm" variant="ghost" disabled={archivedReadOnly} onClick={() => setSelectedItemIds([])}>清空</Button></div></div>}{visiblePlanItems.map((item) => {
      const composition = parseComposition(item.compositionSnapshot, item.generationConfig?.type ?? activePlan.type, item.composition);
      const audit = item.audit ?? parseObject(item.auditSnapshot);
      const evidence = item.evidence ?? parseObject(item.evidenceSnapshot);
      const assessmentEvidence = evidence.assessmentEvidence || [];
      const requiredEvidenceIds = new Set([
        ...(evidence.teachingEvidence || []),
        ...assessmentEvidence,
      ].filter((entry: { confirmed?: boolean; kind?: string }) => entry.confirmed !== false && entry.kind !== "model_candidate")
        .map((entry: { id: string }) => entry.id));
      const generationPreferences = activePlan.input?.generationPreferences ?? null;
      const effectiveGenerationPreferences = item.generationConfig?.generationPreferences ?? generationPreferences;
      const draft = drafts[item.id] ?? { text: item.finalText ?? composition.draftFeedback ?? "", revision: item.itemRevision };
      const normalizedDraftText = draft.text.normalize("NFKC").replace(/[\s\p{P}\p{S}]+/gu, "");
      const coveredEvidenceIds = new Set((composition.evidenceCoverage || [])
        .filter((coverage) => requiredEvidenceIds.has(coverage.evidenceId)
          && normalizedDraftText.includes(coverage.statement.normalize("NFKC").replace(/[\s\p{P}\p{S}]+/gu, "")))
        .map((coverage) => coverage.evidenceId));
      const selectedGenerationInput = parseObject(item.selectedGeneration?.inputSnapshot);
      const initialDraft = parseObject(selectedGenerationInput.draftComposition as Record<string, unknown> | undefined);
      const initialDraftText = typeof initialDraft.draftFeedback === "string" ? stripFeedbackInternalBoundary(initialDraft.draftFeedback) : "";
      const normalizedInitialDraftText = initialDraftText.normalize("NFKC").replace(/[\s\p{P}\p{S}]+/gu, "");
      const initialDraftCoveredEvidenceIds = new Set((Array.isArray(initialDraft.evidenceCoverage) ? initialDraft.evidenceCoverage : [])
        .filter((coverage: { evidenceId?: string; statement?: string }) => (
          Boolean(coverage.evidenceId && coverage.statement)
          && requiredEvidenceIds.has(coverage.evidenceId!)
          && normalizedInitialDraftText.includes(coverage.statement!.normalize("NFKC").replace(/[\s\p{P}\p{S}]+/gu, ""))
        ))
        .map((coverage: { evidenceId: string }) => coverage.evidenceId));
      const auditIssues = audit.items || [];
      const blockedIssues = auditIssues.filter((issue: { code: string }) => isHardFeedbackAuditIssue(issue.code));
      const preference = parseObject(item.student?.communicationPreference?.preferenceSnapshot);
      const pendingPreferenceCandidate = item.student?.communicationPreferenceCandidates?.[0];
      const pendingPreference = parseObject(pendingPreferenceCandidate?.preferenceSnapshot);
      const anchorId = activePlan.rangeEndSessionId || activePlan.sessionId;
      const anchorIndex = rangeSessions.findIndex((session) => session.id === anchorId);
      const futureSessions = anchorIndex >= 0 ? rangeSessions.slice(anchorIndex + 1) : [];
      const followup = (composition.modules || []).find((module: { key: string; content?: string }) => module.key === "followup_observation" || module.key === "teacher_support");
      const taskDraft = taskDrafts[item.id] ?? {
        action: followup?.content || "在后续课次观察该问题是否稳定改善",
        dueType: futureSessions.length ? "session" as const : "date" as const,
        dueSessionId: futureSessions[0]?.id ?? "",
        dueDate: "",
      };
      const itemLabel = item.student?.name ?? (item.studentId ? "学生信息加载失败" : "班级公共反馈");
      const history = "historySnapshot" in evidence ? evidence.historySnapshot : null;
      const historyMetrics = history ? [history.current, ...history.recent]
        .filter((metric, index, metrics) => Boolean(metric) && metrics.findIndex((candidate) => (
          candidate?.sessionId === metric?.sessionId && candidate?.metricId === metric?.metricId
        )) === index)
        .slice(0, 5) : [];
      const studentTrendMetrics: StudentTrendMetric[] = historyMetrics.map((metric, index) => ({
        id: metric.metricId ?? metric.sessionId ?? `history-${index}`,
        date: metric.date,
        scoreA: metric.scoreA,
        scoreB: metric.scoreB,
        scoreC: metric.scoreC,
        scoreD: metric.scoreD,
      }));
      const teachingEvidence = evidence.teachingEvidence || [];
      const evidenceSummary = teachingEvidence.slice(0, 4);
      const taskSummary = item.tasks?.[0]?.action || followup?.content || "暂无当日任务";
      const itemSaving = savingItemIds.includes(item.id);
      const itemDirty = draft.text !== (item.finalText ?? "");
      const activePreferenceItems = ([
        ["长度", preference.length],
        ["形式", preference.deliveryChannel],
        ["电话", preference.phoneContact],
        ["证据", preference.evidence],
        ["术语", preference.terminology],
        ["家庭参与", preference.familyParticipation],
        ["频率", preference.frequency],
      ] as Array<[string, unknown]>).flatMap(([label, value]) => (
        typeof value === "string" && value !== "unknown"
          ? [[label, preferenceLabel(value)] as [string, string]]
          : []
      ));
      const itemImmutable = archivedReadOnly || ["approved", "exported", "generating", "queued", "pause_requested"].includes(item.status);
      const generationConfigImmutable = planHasGenerationTrace(activePlan) || itemImmutable || item.reviewMode === "teacher_edited";
      const auditPending = pendingAuditMessage(item.status);
      const nextStudioItem = activePlan.items.find((candidate) => candidate.id !== item.id && studioMatches(candidate, "action"))
        ?? activePlan.items.find((candidate) => candidate.id !== item.id && studioMatches(candidate, "review"));
      const taskIssueIndex = auditIssues.findIndex((issue: { code: string }) => ["followup_without_task", "promise_without_task"].includes(issue.code));
      const queuePosition = activePlan.items.findIndex((candidate) => candidate.id === item.id) + 1;
      const generationAttempts = item.generationExecution?.attempts ?? [];
      return <article key={item.id} className={`feedback-plan-item ${studioMode ? "feedback-plan-item--studio" : ""}`}>
        <section className="feedback-plan-current-status" data-workspace-section="current_status" aria-label={`${itemLabel}当前状态`}>
          <header className="feedback-plan-item__heading">{studioMode ? <div><strong>{itemLabel}</strong><small>{item.student?.studentId || (item.studentId ? "学生关系缺失" : "班级条目")} · 队列 {queuePosition}/{activePlan.items.length} · 版本 {item.itemRevision}</small></div> : <label className="feedback-plan-item-select"><input type="checkbox" aria-label={`选择${itemLabel}反馈`} checked={selectedItemIds.includes(item.id)} disabled={itemImmutable} onChange={(event) => setSelectedItemIds((ids) => event.target.checked ? [...new Set([...ids, item.id])] : ids.filter((id) => id !== item.id))} /><span><strong>{itemLabel}</strong><small>{item.student?.studentId || (item.studentId ? "学生关系缺失" : "班级条目")} · 队列 {queuePosition}/{activePlan.items.length} · 版本 {item.itemRevision}</small></span></label>}<div className="feedback-plan-item__badges"><Badge tone={blockedIssues.length || item.status === "stale" || (item.studentId && !item.student) ? "danger" : item.status === "approved" || item.status === "exported" ? "success" : "warning"}>{planStatusLabel(item.status)}</Badge><Badge tone="neutral">配置：{feedbackPlanConfiguredApproachLabel(activePlan)}</Badge><Badge tone="neutral">{itemGenerationSummary(activePlan, item)}</Badge>{item.generationConfig && <Badge tone="info">独立计划</Badge>}</div></header>
          {studioMode && <div className="feedback-plan-studio-item-actions">
            {legacyGenerationRetired && ["evidence_ready", "paused", "generation_failed"].includes(item.status) && <Button uiSize="sm" variant="secondary" onClick={openPlanRevision} disabled={busy}>另存为新计划</Button>}
            {feedbackPlanItemShowsApproval(item.status) && <Button uiSize="sm" onClick={() => void approvePlan(activePlan, [item.id])} disabled={busy || itemDirty || itemImmutable || !item.finalText?.trim() || auditStatus(item) === "blocked"}>批准当前反馈</Button>}
            {(onNextItem || nextStudioItem) && <Button uiSize="sm" variant="ghost" onClick={() => onNextItem ? onNextItem(item.id) : nextStudioItem && setStudioItemId(nextStudioItem.id)}>下一名学生</Button>}
          </div>}
          <section className="feedback-plan-audit-panel" aria-label={`${itemLabel}程序核验结果`}>
            <header><div><strong>程序核验</strong><span>初稿覆盖 {initialDraftCoveredEvidenceIds.size}/{requiredEvidenceIds.size} · 成稿保留 {coveredEvidenceIds.size}/{requiredEvidenceIds.size}</span></div><Badge tone={auditPending ? "warning" : blockedIssues.length ? "danger" : auditIssues.length ? "warning" : "success"}>{auditPending ? "尚未完成核验" : auditStatusLabel(auditStatus(item))}</Badge></header>
            {auditPending
              ? <StatusBanner tone="warning"><div className="feedback-plan-audit-success"><strong>暂不能判断是否通过</strong><span>{auditPending}</span></div></StatusBanner>
              : auditIssues.length === 0
              ? <StatusBanner tone="success"><div className="feedback-plan-audit-success"><strong>程序核验通过</strong><span>仍请教师核对教学判断和最终措辞。</span></div></StatusBanner>
              : auditIssues.map((issue: AuditIssue, index: number) => {
                const guidance = describeAuditIssue(issue);
                const hardBlocked = isHardFeedbackAuditIssue(issue.code);
                return <StatusBanner key={`${issue.code}-${index}`} tone={hardBlocked ? "danger" : "warning"}><div className="feedback-plan-audit-issue"><div><strong>{guidance.area}：{guidance.title}</strong><Badge tone={hardBlocked ? "danger" : "warning"}>{hardBlocked ? "阻断批准" : "需确认"}</Badge></div><p><b>检测结果：</b>{issue.message}</p>{issue.excerpt && <p><b>检测片段：</b>{issue.excerpt}</p>}<p><b>影响：</b>{guidance.impact}</p><p><b>处理建议：</b>{guidance.action}</p>{feedbackPlanItemShowsApproval(item.status) && index === taskIssueIndex && <div className="feedback-plan-task-form"><input aria-label={`${itemLabel}教师任务`} value={taskDraft.action} disabled={itemImmutable} onChange={(event) => setTaskDrafts((current) => ({ ...current, [item.id]: { ...taskDraft, action: event.target.value } }))} /><select aria-label={`${itemLabel}任务截止方式`} value={taskDraft.dueType} disabled={itemImmutable} onChange={(event) => setTaskDrafts((current) => ({ ...current, [item.id]: { ...taskDraft, dueType: event.target.value as TaskDraft["dueType"] } }))}><option value="session" disabled={futureSessions.length === 0}>按课次</option><option value="date">按日期</option></select>{taskDraft.dueType === "session" ? <select aria-label={`${itemLabel}教师任务截止课次`} value={taskDraft.dueSessionId} disabled={itemImmutable} onChange={(event) => setTaskDrafts((current) => ({ ...current, [item.id]: { ...taskDraft, dueSessionId: event.target.value } }))}>{futureSessions.map((session) => <option key={session.id} value={session.id}>{session.date} · {session.code}</option>)}</select> : <input aria-label={`${itemLabel}任务截止日期`} type="date" value={taskDraft.dueDate} disabled={itemImmutable} onChange={(event) => setTaskDrafts((current) => ({ ...current, [item.id]: { ...taskDraft, dueDate: event.target.value } }))} />}<Button uiSize="sm" variant="secondary" onClick={() => void createTask(activePlan, item)} disabled={busy || itemImmutable || !taskDraft.action.trim() || (taskDraft.dueType === "date" && !taskDraft.dueDate)}>批准并创建教师任务</Button></div>}</div></StatusBanner>;
              })}
          </section>
          {item.studentId && !item.student && <StatusBanner tone="danger">学生身份没有加载完整，已禁止把该条目当作班级公共反馈。请刷新计划后重试。</StatusBanner>}
          {item.status === "stale" && <StatusBanner tone="warning">来源信息已更新，但当前正文仍然保留。你可以直接修改并保存或点击顶部“保留现有正文”；需要换用最新事实或写作要求时，请回到“规划”建立另一份计划。</StatusBanner>}
        </section>

        <section className="feedback-plan-workspace-section feedback-plan-final-editor" data-workspace-section="teacher_final_text" aria-label={`${itemLabel}教师最终正文`}>
          <div className="feedback-plan-card-label"><strong>教师最终正文</strong><span>首屏主要工作区 · 批准与导出唯一权威</span></div>
          <div className="feedback-plan-editor"><Textarea aria-label={`${itemLabel}反馈计划文本`} rows={10} value={draft.text} onChange={(event) => { const text = event.target.value; setDrafts((current) => ({ ...current, [item.id]: { ...draft, text } })); }} disabled={busy || itemImmutable || Boolean(item.studentId && !item.student)} /><div className="feedback-plan-editor__actions"><span>{draft.text.length} 个字符 · {itemSaving ? "保存中" : itemDirty ? "等待约 800ms 自动保存" : "已保存"}</span><Button uiSize="sm" onClick={() => void saveItem(item)} disabled={busy || itemSaving || itemImmutable || Boolean(item.studentId && !item.student) || !itemDirty}>{itemSaving ? "保存中…" : !itemDirty ? "已保存" : item.status === "stale" ? "保留当前正文并复核" : "立即保存"}</Button></div></div>
        </section>

        <section className="feedback-plan-workspace-section feedback-plan-plan-content" data-workspace-section="plan_content" aria-label={`${itemLabel}计划内容`}>
          <div className="feedback-plan-card-label"><strong>计划内容</strong><span>生成开始后的冻结边界不变</span></div>
          <div className="feedback-plan-generation-preferences feedback-plan-generation-preferences--readonly">
            <strong>{item.generationConfig ? "学生独立计划" : generationPreferences ? "沿用公共计划" : legacyGenerationRetired ? "旧生成配置（只读）" : "计划配置"}</strong>
            <span>反馈类型：{typeLabels[item.generationConfig?.type ?? activePlan.type]}</span>
            {item.generationExecution?.attempts.length ? <span>历史生成方式：{feedbackPlanConfiguredApproachLabel(activePlan)}</span> : null}
            <span>总体要求：{item.generationConfig?.outputRequirement || activePlan.outputRequirement}</span>
            {effectiveGenerationPreferences ? <><span>结尾：{closureLabels[effectiveGenerationPreferences.closureType] || effectiveGenerationPreferences.closureType}</span><span>详略：{generationPreferenceLabel(effectiveGenerationPreferences.length, generationLengthLabels)} · 语气：{generationPreferenceLabel(effectiveGenerationPreferences.tone, generationToneLabels)}</span><span>模块：{effectiveGenerationPreferences.moduleKeys.length ? effectiveGenerationPreferences.moduleKeys.map((key) => moduleLabels[key] || key).join("、") : "未预选，按当前类型自然组织"}</span></> : <span>请按已确认的事实和本次要求起草。</span>}
            {item.studentId && item.student && !legacyGenerationRetired && <Button uiSize="sm" variant="secondary" onClick={() => openIndependentItem(item)} disabled={busy || generationConfigImmutable} title={generationConfigImmutable ? "已编辑、批准或正在处理的条目不能覆盖计划配置" : undefined}>{item.generationConfig ? "调整独立计划" : "设置独立计划"}</Button>}
          </div>
        </section>

        <section className="feedback-plan-workspace-section feedback-plan-student-facts" data-workspace-section="student_facts" aria-label={`${itemLabel}学生事实`}>
          <div className="feedback-plan-card-label"><strong>学生事实</strong><span>确定性事实与模型建议分开</span></div>
          <div className="feedback-plan-facts-grid">
            <section className="feedback-plan-fact-card"><div className="feedback-plan-card-label"><strong>已确认课堂事实</strong><span>{teachingEvidence.length} 条</span></div><div className="feedback-plan-fact-list">{evidenceSummary.length ? evidenceSummary.map((entry: { id?: string; content: string }, index: number) => <p key={entry.id ?? index}>{entry.content}</p>) : <p className="is-empty">暂无已确认课堂证据</p>}</div></section>
            <section className="feedback-plan-fact-card"><div className="feedback-plan-card-label"><strong>测评摘要</strong><span>{assessmentEvidence.length} 条</span></div><div className="feedback-plan-fact-list">{assessmentEvidence.length ? assessmentEvidence.slice(0, 4).map((entry: { id?: string; content: string }, index: number) => <p key={entry.id ?? index}>{entry.content}</p>) : <p className="is-empty">暂无已确认测评证据</p>}</div></section>
            <section className="feedback-plan-compact-card"><strong>沟通偏好</strong><p>{activePreferenceItems.length ? activePreferenceItems.map(([label, value]) => `${label} ${value}`).join(" · ") : "未设置"}</p></section>
            <section className="feedback-plan-compact-card"><strong>教师任务</strong><p>{taskSummary}</p></section>
          </div>
          {pendingPreferenceCandidate && <details className="feedback-plan-preference" open><summary>发现新的家庭沟通偏好，等待确认</summary><div className="feedback-plan-preference__candidate"><p>待确认：长度 {preferenceLabel(pendingPreference.length)} · 形式 {preferenceLabel(pendingPreference.deliveryChannel)} · 电话 {preferenceLabel(pendingPreference.phoneContact)} · 频率 {preferenceLabel(pendingPreference.frequency)}</p><div><Button uiSize="sm" onClick={() => void resolvePreferenceCandidate(item, pendingPreferenceCandidate.id, "confirmed")} disabled={busy || archivedReadOnly}>确认并用于反馈</Button><Button uiSize="sm" variant="ghost" onClick={() => void resolvePreferenceCandidate(item, pendingPreferenceCandidate.id, "rejected")} disabled={busy || archivedReadOnly}>不是偏好</Button></div></div></details>}
        </section>

        <section className="feedback-plan-workspace-section feedback-plan-student-trends" data-workspace-section="student_trends" aria-label={`${itemLabel}学生趋势`}>
          <div className="feedback-plan-card-label"><strong>学生趋势</strong><span>本学期最近 {studentTrendMetrics.length} 个有效样本；缺失值不按 0 处理</span></div>
          {studentTrendMetrics.length > 0 ? <div className="feedback-plan-student-trend"><StudentTrendChart metrics={studentTrendMetrics} compact title="最近课堂评价" /><p>时间范围：{studentTrendMetrics.at(-1)?.date ?? "—"} 至 {studentTrendMetrics[0]?.date ?? "—"} · 学期均值 A{history?.semesterAverage?.A ?? "—"} · B{history?.semesterAverage?.B ?? "—"} · C{history?.semesterAverage?.C ?? "—"} · D{history?.semesterAverage?.D ?? "—"}</p></div> : <p className="feedback-plan-section-empty">当前没有足够的有效课堂评价样本，暂不绘制趋势。</p>}
        </section>

        <details className="feedback-plan-advanced" data-workspace-section="advanced">
          <summary><span><strong>高级选项</strong><small>详细证据、生成轨迹、模型初稿、任务历史与附件</small></span><span className="feedback-plan-advanced__hint">按需展开</span></summary>
          <div className="feedback-plan-advanced__body">
            {initialDraftText && <section className="feedback-plan-model-suggestion"><div className="feedback-plan-card-label"><strong>模型初稿（只读）</strong><span>仅供与教师最终正文比较</span></div><p>{initialDraftText}</p></section>}
            {(teachingEvidence.length > evidenceSummary.length || assessmentEvidence.length > 0) && <section className="feedback-plan-diagnostic-card"><strong>详细证据</strong>{teachingEvidence.map((entry: { id?: string; content: string }, index: number) => <p key={`teaching-${entry.id ?? index}`}>{entry.content}</p>)}{assessmentEvidence.map((entry: { id?: string; content: string }, index: number) => <p key={`assessment-${entry.id ?? index}`}>测评：{entry.content}</p>)}</section>}
            {generationAttempts.length > 0 && <section className="feedback-plan-diagnostic-card"><strong>历史生成轨迹</strong><p>{legacyGenerationRetired ? "旧生成方式已退役，历史轨迹只读。" : `${itemGenerationSummary(activePlan, item)}；请求方式 ${item.generationExecution?.requestedApproach ? feedbackGenerationApproachLabel(item.generationExecution.requestedApproach) : feedbackPlanConfiguredApproachLabel(activePlan)}。`}</p>{generationAttempts.length ? generationAttempts.map((attempt, index) => <p key={`${attempt.actualApproach}-${index}`}>第 {index + 1} 次：{feedbackGenerationApproachLabel(attempt.actualApproach)}{feedbackGenerationStageLabel(attempt.stage) ? ` · ${feedbackGenerationStageLabel(attempt.stage)}` : ""}{feedbackGenerationErrorKindLabel(attempt.error?.kind) ? ` · ${feedbackGenerationErrorKindLabel(attempt.error?.kind)}` : ""} · {attempt.status}</p>) : <p>尚无执行尝试。</p>}</section>}
            {auditIssues.length > 0 && <section className="feedback-plan-diagnostic-card"><strong>技术核验码</strong><p>{auditIssues.map((issue: AuditIssue) => issue.code).join(" · ")}</p></section>}
            {item.tasks?.map((task) => <p className="feedback-plan-task" key={task.id}>教师任务：{task.action} · {task.status}</p>)}
            {item.attachments?.map((attachment) => <div className={`feedback-plan-attachment ${attachment.status === "missing" ? "is-missing" : ""}`} key={attachment.id}><span>发送附件：{attachment.displayName} · {attachment.sizeBytes}B · {attachment.status === "missing" ? "文件缺失，不能导出" : attachment.status}</span><Button uiSize="sm" variant="ghost" onClick={() => void removeAttachment(activePlan, attachment.id)} disabled={busy || itemImmutable}>移除</Button></div>)}
            {isExport && <label className="feedback-plan-attachment-picker">标记发送附件<input type="file" onChange={(event) => void uploadAttachment(activePlan, item, event.target.files?.[0])} disabled={busy || item.status === "stale" || itemImmutable} /></label>}
          </div>
        </details>
      </article>;
    })}</div>}
    {isExport && activePlan?.exportRuns && activePlan.exportRuns.length > 0 && <div className="feedback-plan-exports"><strong>导出记录</strong>{activePlan.exportRuns.slice(0, 5).map((run, index) => { const isFirst = index === activePlan.exportRuns!.length - 1; const label = run.isRepeat ? "重复导出" : isFirst ? "首次导出" : run.mode === "approved_only" ? "补导" : "完整导出"; return <span key={run.id}>{label} · {new Date(run.createdAt).toLocaleString("zh-CN")} · {run.manifestHash.slice(0, 10)}…</span>; })}</div>}
    <FeedbackPlanGenerationConfigDialog
      open={Boolean(independentStudentTarget)}
      studentName={independentStudentTarget?.name ?? ""}
      initialConfig={independentStudentConfig}
      onClose={() => setIndependentStudentTarget(null)}
      onSave={saveIndependentStudent}
      onReset={studentOverrides[independentStudentTarget?.id ?? ""] ? resetIndependentStudent : undefined}
      busy={busy}
    />
    <FeedbackPlanGenerationConfigDialog
      open={Boolean(independentItemTarget)}
      studentName={independentItemTarget?.studentName ?? ""}
      initialConfig={independentItemConfig}
      onClose={() => setIndependentItemTarget(null)}
      onSave={saveIndependentItem}
      onReset={independentItemTarget?.item.generationConfig ? () => saveIndependentItem(null) : undefined}
      busy={busy}
      error={error}
    />
  </Section>;
}
