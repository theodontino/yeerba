import {
  isHardFeedbackAuditIssue,
  type FeedbackCompositionPlan,
  type FeedbackModule,
  type FeedbackPlanType,
  type FeedbackPlanItemGenerationConfig,
  type FeedbackAuditSnapshot,
  type FeedbackEvidenceBundle,
} from "@/lib/feedback-plan";
import { feedbackGenerationApproachLabel, type FeedbackGenerationApproach } from "@/lib/feedback-generation-approach";
import { type FeedbackContextStudent } from "./context-types";
import { type StudentAssessmentEvidence } from "@/lib/feedback-materials";

export type FeedbackPlanWorkspace = {
  activeStep: string;
  setActiveStep: (step: "prepare" | "extract" | "review" | "generate" | "export") => void;
  draftId: string;
  confirmed: boolean;
  context: { semesterId: string; className: string; sessionCode: string };
  lessonMaterial: import("@/lib/feedback-materials").LessonFeedbackMaterial;
  contextStudents: FeedbackContextStudent[];
  confirmedAssessmentEvidence: Record<string, StudentAssessmentEvidence>;
};


export type FeedbackGenerationStage = "planner" | "writer" | "free" | "deterministic_check";

type FeedbackGenerationAttemptView = {
  actualApproach: FeedbackGenerationApproach;
  status: string;
  stage?: FeedbackGenerationStage;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    kind?: "schema" | "timeout" | "connection" | "aborted" | "service";
  };
};

export interface PlanItem {
  id: string;
  studentId: string | null;
  status: string;
  finalText: string | null;
  finalTextHash: string | null;
  generationError?: string | null;
  generationConfig?: FeedbackPlanItemGenerationConfig | null;
  evidenceSnapshot: string;
  compositionSnapshot: string;
  auditSnapshot: string;
  evidence?: FeedbackEvidenceBundle | null;
  composition?: FeedbackCompositionPlan | null;
  audit?: FeedbackAuditSnapshot | null;
  itemRevision: number;
  reviewMode?: "model" | "teacher_edited";
  generationStartedAt?: string | null;
  generationCompletedAt?: string | null;
  generationDurationMs?: number | null;
  generationExecution?: {
    requestedApproach: FeedbackGenerationApproach;
    nextApproach: FeedbackGenerationApproach;
    attempts: FeedbackGenerationAttemptView[];
  } | null;
  selectedGeneration?: { inputSnapshot?: string | null } | null;
  student?: {
    name: string;
    studentId?: string;
    communicationPreference?: { preferenceSnapshot: string } | null;
    communicationPreferenceCandidates?: Array<{ id: string; preferenceSnapshot: string; evidenceSnapshot: string }>;
  } | null;
  tasks?: Array<{ id: string; action: string; status: string; dueType: string; dueDate?: string | null; dueSessionId?: string | null }>;
  attachments?: Array<{ id: string; displayName: string; mimeType: string; sizeBytes: number; sha256: string; relativeLocator: string; status: string }>;
}

export interface Plan {
  id: string;
  displayName?: string | null;
  type: FeedbackPlanType;
  outputRequirement: string;
  status: string;
  archivedAt?: string | null;
  legacyReadonly?: boolean;
  generationApproach?: FeedbackGenerationApproach | null;
  generationApproachLabel?: string;
  generationStartedAt?: string | null;
  generationCompletedAt?: string | null;
  planRevision?: number;
  sessionId?: string | null;
  rangeStartSessionId?: string | null;
  rangeEndSessionId?: string | null;
  input?: { generationPreferences?: { closureType: string; moduleKeys: string[]; length?: string; tone?: string } } | null;
  items: PlanItem[];
  generationProgress?: { total: number; queued: number; running: number; completed: number; failed: number; stale: number };
  generationTiming?: { startedAt: string | null; completedAt: string | null; elapsedMs: number; completedItems: number; averageItemMs: number | null; itemsPerMinute: number | null; asOf: string };
  exportRuns?: Array<{ id: string; mode: string; manifestHash: string; isRepeat?: boolean; createdAt: string }>;
}

export type FeedbackItemDraft = { text: string; revision: number };

export function feedbackPlanItemShouldAutoSave(
  item: { status: string; finalText?: string | null; studentId?: string | null; student?: unknown | null },
  draft: FeedbackItemDraft | undefined,
  saving: boolean,
  archived: boolean,
) {
  return Boolean(
    draft
    && draft.text !== (item.finalText ?? "")
    && !saving
    && !archived
    && (!item.studentId || item.student)
    && !["approved", "exported", "generating", "queued", "pause_requested"].includes(item.status),
  );
}

export function syncFeedbackItemDrafts(
  current: Record<string, FeedbackItemDraft>,
  incoming: Array<{ id: string; text: string; revision: number }>,
) {
  const next = { ...current };
  for (const item of incoming) {
    const existing = next[item.id];
    const hasLocalEdit = Boolean(existing && existing.text !== item.text);
    const serverRevisionChanged = Boolean(existing && existing.revision !== item.revision);
    if (!existing || !hasLocalEdit || serverRevisionChanged) next[item.id] = { text: item.text, revision: item.revision };
  }
  return next;
}

export interface RosterCandidate {
  id: string;
  name: string;
  studentId: string;
  classId: string;
  rosterStatus: "ACTIVE" | "INACTIVE";
}

export interface TaskDraft {
  action: string;
  dueType: "session" | "date";
  dueSessionId: string;
  dueDate: string;
}

export interface ApiFailurePayload {
  error?: string | { message?: string; code?: string };
  code?: string;
}

export function apiFailureMessage(payload: ApiFailurePayload | null | undefined, fallback: string) {
  if (typeof payload?.error === "string") return payload.error;
  return payload?.error?.message || fallback;
}

export function apiFailureCode(payload: ApiFailurePayload | null | undefined) {
  return payload?.code || (typeof payload?.error === "object" ? payload.error.code : undefined);
}

export const typeLabels: Record<FeedbackPlanType, string> = {
  class_update: "班级公共反馈",
  event_micro: "事件型微反馈",
  stage_trend: "阶段趋势反馈",
  course_end: "结课教学总结",
};

const preferenceLabels: Record<string, string> = {
  unknown: "未设置",
  short: "简短",
  standard: "标准",
  detailed: "详细",
  flexible: "长短均可",
  text: "文字",
  voice: "语音",
  either: "文字或语音均可",
  accepted: "接受微信电话",
  not_accepted: "不接受微信电话",
  teacher_conclusion: "教师结论",
  classroom_example: "课堂例子",
  data_trend: "数据趋势",
  plain: "生活化",
  basic: "基础术语",
  professional: "专业细节",
  inform_only: "只需知情",
  remind_confirm: "提醒确认",
  observe_report: "观察反馈",
  simple_check: "简单检查",
  every_session: "每次反馈",
  stage_only: "阶段总结",
  exception_only: "仅异常时",
};

export function preferenceLabel(value: unknown) {
  return typeof value === "string" ? preferenceLabels[value] ?? value : "未设置";
}

export function feedbackPlanItemActualApproach(item: {
  generationExecution?: { attempts: Array<{ actualApproach: FeedbackGenerationApproach }> } | null;
}) {
  const attempts = item.generationExecution?.attempts ?? [];
  return attempts[attempts.length - 1]?.actualApproach ?? null;
}

export function feedbackGenerationStageLabel(stage: FeedbackGenerationStage | null | undefined) {
  if (stage === "planner") return "Planner 规划";
  if (stage === "writer") return "Writer 撰写";
  if (stage === "free") return "自由生成";
  if (stage === "deterministic_check") return "程序核验";
  return null;
}

export function feedbackGenerationErrorKindLabel(kind: "schema" | "timeout" | "connection" | "aborted" | "service" | undefined) {
  if (kind === "schema") return "结构不合规";
  if (kind === "timeout") return "模型超时";
  if (kind === "connection") return "连接失败";
  if (kind === "aborted") return "已中断";
  if (kind === "service") return "模型服务失败";
  return null;
}

export function feedbackPlanItemCurrentStageLabel(item: {
  generationExecution?: { attempts: Array<{
    status: string;
    stage?: FeedbackGenerationStage;
    actualApproach?: FeedbackGenerationApproach;
  }> } | null;
}) {
  const attempts = item.generationExecution?.attempts ?? [];
  const current = attempts[attempts.length - 1];
  const label = current?.status === "running" ? feedbackGenerationStageLabel(current.stage) : null;
  return label ? `已停止 · ${label}` : null;
}

export function feedbackPlanUsesRetiredLegacyGeneration(plan: { generationApproach?: FeedbackGenerationApproach | null; legacyReadonly?: boolean }) {
  return plan.legacyReadonly === true;
}

export function feedbackPlanConfiguredApproachLabel(plan: {
  generationApproach?: FeedbackGenerationApproach | null;
  generationApproachLabel?: string;
  legacyReadonly?: boolean;
}) {
  if (plan.legacyReadonly === true) return plan.generationApproachLabel?.trim() || feedbackGenerationApproachLabel(null);
  if (plan.generationApproach) return plan.generationApproachLabel?.trim() || feedbackGenerationApproachLabel(plan.generationApproach);
  return "生成方式未标注";
}

export function feedbackPlanItemShowsApproval(status: string) {
  return !["approved", "exported"].includes(status);
}

export function itemGenerationSummary(plan: Plan, item: PlanItem) {
  const currentStage = feedbackPlanItemCurrentStageLabel(item);
  if (currentStage) return currentStage;
  const actual = feedbackPlanItemActualApproach(item);
  if (actual) return `${feedbackGenerationApproachLabel(actual)} · 实际执行`;
  if (plan.legacyReadonly === true) return feedbackGenerationApproachLabel(null);
  return item.finalText ? "已有正文" : "等待助教交稿";
}

export const generationLengthLabels: Record<string, string> = {
  inherit: "随家庭偏好",
  short: "简洁",
  standard: "标准",
  detailed: "详细",
};

export const generationToneLabels: Record<string, string> = {
  inherit: "随家庭偏好",
  warm: "温和",
  professional: "专业",
};

export function generationPreferenceLabel(value: string | undefined, labels: Record<string, string>) {
  return labels[value ?? "inherit"] ?? value ?? labels.inherit;
}

export function formatDuration(milliseconds: number | null | undefined) {
  if (milliseconds === null || milliseconds === undefined) return "—";
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}小时 ${String(minutes).padStart(2, "0")}分 ${String(seconds).padStart(2, "0")}秒`;
  if (minutes > 0) return `${minutes}分 ${String(seconds).padStart(2, "0")}秒`;
  return `${seconds}秒`;
}

const statusLabels: Record<string, string> = {
  draft: "草稿",
  queued: "历史排队（已停用）",
  generating: "历史生成（已停止）",
  pause_requested: "历史任务已停止",
  paused: "历史暂停",
  generation_failed: "部分生成失败",
  in_review: "待复核",
  partially_approved: "部分已批准",
  approved: "已批准",
  partially_exported: "部分已导出",
  exported: "已导出",
  stale: "证据已变化",
  evidence_ready: "证据就绪",
  needs_review: "待教师批准",
  exported_item: "已导出",
};

export function parseObject(value: string | Record<string, unknown> | undefined | null) {
  if (value && typeof value === "object") return value as Record<string, any>;
  if (!value) return {} as Record<string, any>;
  try { return JSON.parse(value) as Record<string, any>; } catch { return {}; }
}

export function parseComposition(value: string | undefined, planType?: FeedbackPlanType, parsed?: FeedbackCompositionPlan | null): FeedbackCompositionPlan {
  if (parsed) return parsed;
  const compositionData = parseObject(value);
  const modules = Array.isArray(compositionData.modules)
    ? compositionData.modules.filter((module): module is FeedbackModule => Boolean(module && typeof module.key === "string"))
    : [];
  return {
    version: 1,
    closureType: typeof compositionData.closureType === "string"
      ? compositionData.closureType as FeedbackCompositionPlan["closureType"]
      : planType === "class_update" ? "informational" : "positive_recognition",
    needParentAction: compositionData.needParentAction === true,
    parentAction: compositionData.parentAction && typeof compositionData.parentAction === "object" ? compositionData.parentAction : null,
    modules,
    evidenceCoverage: Array.isArray(compositionData.evidenceCoverage)
      ? compositionData.evidenceCoverage.filter((entry): entry is FeedbackCompositionPlan["evidenceCoverage"][number] => (
        Boolean(entry && typeof entry.evidenceId === "string" && typeof entry.statement === "string")
      ))
      : [],
    draftFeedback: typeof compositionData.draftFeedback === "string" ? compositionData.draftFeedback : "",
  };
}

export function planStatusLabel(status: string) {
  return statusLabels[status] ?? status;
}

export function auditStatus(item: PlanItem) {
  const audit = item.audit ?? parseObject(item.auditSnapshot);
  const issues = Array.isArray(audit.items) ? audit.items as Array<{ code?: string }> : [];
  if (issues.some((issue) => typeof issue.code === "string" && isHardFeedbackAuditIssue(issue.code))) return "blocked";
  return audit.status === "pass" ? "pass" : "needs_review";
}

export type AuditIssue = FeedbackAuditSnapshot["items"][number];

const auditIssueGuidance: Record<string, { area: string; title: string; impact: string; action: string }> = {
  empty_text: { area: "教师最终正文", title: "正文为空", impact: "没有可供教师批准和导出的反馈文本。", action: "在正文编辑框补充反馈并保存。" },
  restricted_writer_output_invalid: { area: "受限 Writer 草稿", title: "草稿未通过程序核验", impact: "草稿已保留供教师检查，但当前不能批准、导出或生成企微草稿。", action: "逐字核对并实际修改正文，保存后系统会重新执行程序核验。" },
  recipient_mismatch: { area: "正文称呼", title: "反馈对象可能写错", impact: "面向家长的反馈使用了直接对学生说话的表达。", action: "把“你要……”等学生式称呼改为面向家长的表述。" },
  recipient_placeholder: { area: "正文称呼", title: "收件人占位符尚未替换", impact: "反馈中仍有模板姓名或家长称呼占位符，因此不能批准或导出。", action: "把占位符替换为适合当前家长的自然称呼后保存。" },
  module_not_allowed: { area: "写作结构 → 模块", title: "反馈类型与模块不匹配", impact: "当前计划类型不允许使用其中一个模块。", action: "新建计划时选择当前类型允许的模块。" },
  evidence_ref_missing: { area: "模块引用证据", title: "模块引用的证据已经不存在", impact: "正文结构无法追溯到本计划冻结的证据。", action: "对照事实修正正文；如需助教重写，请建立一份修正计划。" },
  evidence_coverage_duplicate: { area: "正文证据覆盖", title: "同一证据被重复登记", impact: "系统无法准确判断正文是否完整保留证据。", action: "先修正并保存正文；如需助教重写，请建立修正计划，并保留此错误代码用于排查。" },
  evidence_coverage_unknown: { area: "正文证据覆盖", title: "覆盖声明指向了无效证据", impact: "模型声明使用了不属于本课教学或测评的材料。", action: "对照本课事实和出门测详情修改正文，然后保存；如需助教重写，请建立修正计划。" },
  evidence_coverage_unsubstantiated: { area: "教师最终正文", title: "正文表述与原始证据对应不清", impact: "程序没有在正文中找到足够关键词来证明这句话来自对应证据。", action: "对照左侧本课事实和出门测详情，确认无误后可保留；否则改写为更贴近原始事实的表述。" },
  final_evidence_omitted: { area: "教师最终正文", title: "部分已确认证据没有写入正文", impact: "反馈可能遗漏本课事实或出门测结果，但教师可以有意删减。", action: "查看提示中的证据和下方出门测详情；需要时补入正文，不重要时可直接确认。" },
  unconfirmed_evidence: { area: "证据来源", title: "正文使用了尚未确认的材料", impact: "存在把模型猜测或未复核材料当成学生事实的风险，因此禁止批准。", action: "回到复核步骤确认对应记录，或从正文和模块中移除这项材料后重新核验。" },
  parent_action_mismatch: { area: "写作结构 → 家长任务", title: "家长任务开关与内容不一致", impact: "正文结构无法确定是否真的要求家庭配合。", action: "新建计划时选择家长动作模块，并由教师复核具体内容。" },
  parent_action_disabled: { area: "家长任务", title: "未启用家长任务却写入了任务", impact: "导出文本可能意外要求家长执行动作。", action: "启用家长动作模块，或删除家庭任务内容。" },
  parent_action_module_missing: { area: "写作结构 → 家长动作", title: "家长任务没有对应模块", impact: "任务内容没有进入受控的反馈结构。", action: "新建计划时加入家长动作模块。" },
  parent_action_content_missing: { area: "写作结构 → 家长动作", title: "家长动作模块缺少具体内容", impact: "正文提出了家庭配合，但没有明确动作或完成标准。", action: "补充具体、可执行的家长动作，或新建计划取消该模块。" },
  teacher_intervention_unconfirmed: { area: "教师处理证据", title: "写了教师处理，但没有确认记录", impact: "正文可能把未发生的教师介入写成事实。", action: "回到复核补充并确认教师处理，或删除对应模块和表述。" },
  intervention_outcome_without_action: { area: "教师处理结果", title: "只有处理结果，没有处理动作", impact: "家长看不到结果是由什么措施产生的。", action: "补充教师处理模块，或删除孤立的处理结果。" },
  followup_without_task: { area: "后续观察", title: "承诺跟进但没有教师任务", impact: "反馈形成了未来承诺，但系统没有可追踪的执行任务。", action: "在卡片底部创建教师任务并设置截止课次或日期。" },
  closure_requires_followup: { area: "写作结构 → 结尾类型", title: "“继续观察”结尾缺少跟进内容", impact: "结尾承诺继续观察，但正文结构没有后续观察模块。", action: "新建计划时同时选择后续观察模块。" },
  closure_requires_intervention: { area: "写作结构 → 结尾类型", title: "“教师已处理”结尾缺少处理证据", impact: "结尾声称已经处理，但没有已确认的教师处理模块。", action: "新建计划时选择教师处理模块，并确认对应事实。" },
  closure_requires_parent_action: { area: "写作结构 → 结尾类型", title: "“家庭配合”结尾缺少家长动作", impact: "结尾要求配合，但没有可执行的家庭任务。", action: "新建计划时同时选择家长动作模块。" },
  closure_not_allowed: { area: "写作结构 → 结尾类型", title: "当前反馈类型不能使用这个结尾", impact: "反馈类型和收尾方式不符合既定规则。", action: "新建计划时选择当前类型允许的结尾。" },
  internal_content_leak: { area: "教师最终正文", title: "正文包含内部工作信息", impact: "家长可能看到续班研判、内部标签、模型过程或教师任务等内部内容。", action: "删除内部信息，只保留可面向家长的教学事实和建议。" },
  cross_student_content: { area: "教师最终正文", title: "正文出现了其他学生姓名", impact: "存在错发学生信息和隐私泄露风险，因此禁止批准。", action: "删除或改正其他学生姓名，并重新核对整段正文。" },
  implicit_parent_action: { area: "教师最终正文", title: "正文要求家长行动，但结构中未登记", impact: "家长任务绕过了可控模块，可能造成未经确认的要求。", action: "启用家长动作模块并确认内容，或删除要求家长执行的句子。" },
  promise_without_task: { area: "教师最终正文", title: "正文承诺后续动作，但没有教师任务", impact: "“后续关注/下次检查”等承诺没有执行记录。", action: "在卡片底部创建教师任务，或删除未来承诺。" },
  promise_requires_teacher: { area: "教师最终正文", title: "检测到教师未来承诺", impact: "任务已经存在，但仍需确认承诺范围和截止节点是否准确。", action: "核对下方教师任务与正文一致后再批准。" },
};

export function feedbackPlanAuditIssueGuidance(code: string) {
  return auditIssueGuidance[code] ?? {
    area: "程序核验",
    title: "发现未归类的核验问题",
    impact: "系统无法自动判断这项问题是否会影响最终反馈。",
    action: "先根据检测结果核对正文；如无法判断，请保留错误代码并反馈。",
  };
}

export function describeAuditIssue(issue: AuditIssue) {
  return feedbackPlanAuditIssueGuidance(issue.code);
}

export function auditStatusLabel(status: ReturnType<typeof auditStatus>) {
  if (status === "blocked") return "阻断，必须修改";
  if (status === "needs_review") return "需教师确认";
  return "通过";
}

export function pendingAuditMessage(status: string) {
  if (status === "evidence_ready") return "本条等待助教交稿，提交后会核对证据、学生身份、任务和结构。";
  if (status === "queued") return "旧任务已停止，尚无正文。可另存新计划后交给助教。";
  if (status === "generating" || status === "pause_requested") return "旧任务已停止，请检查是否已有正文。";
  if (status === "generation_failed") return "旧任务未交稿，可交给助教补写。";
  if (status === "stale") return "本条来源信息已经变化，旧核验结果不再作为批准依据；请保留现有正文并复核，或建立修正计划。";
  return null;
}

export async function persistFeedbackItemDraft(planId: string, item: PlanItem, draft: FeedbackItemDraft) {
  const response = await fetch(`/api/report/feedback-plans/${planId}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "item", itemId: item.id, patch: { finalText: draft.text, reviewMode: "teacher_edited", expectedItemRevision: draft.revision } }),
  });
  const payload = await response.json() as ApiFailurePayload & { item?: PlanItem };
  if (!response.ok) throw new Error(apiFailureMessage(payload, "保存反馈失败"));
  if (!payload.item) throw new Error("保存反馈成功，但返回结果不完整");
  return payload.item;
}

const generatedPlanStatuses = new Set([
  "queued", "generating", "pause_requested", "paused", "generation_failed",
  "in_review", "partially_approved", "approved", "partially_exported", "exported",
]);

export function planHasGenerationTrace(plan: Plan) {
  return Boolean(plan.generationStartedAt || plan.generationCompletedAt)
    || generatedPlanStatuses.has(plan.status)
    || plan.items.some((item) => Boolean(item.finalText || item.selectedGeneration)
      || ["queued", "generating", "pause_requested", "paused", "generation_failed", "needs_review", "approved", "exported"].includes(item.status));
}

export type FeedbackBatchNotice = { tone: "success" | "warning"; message: string };
