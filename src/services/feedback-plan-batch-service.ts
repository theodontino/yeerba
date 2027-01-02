import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api-errors";
import {
  feedbackGenerationApproachLabel,
  feedbackGenerationExecutionPublicView,
  normalizeStoredFeedbackGenerationApproach,
} from "@/lib/feedback-generation-approach";
import {
  FeedbackAuditSnapshotSchema,
  FeedbackPlanInputSnapshotSchema,
  FeedbackPlanItemGenerationConfigSchema,
  type FeedbackPlanItemGenerationConfig,
} from "@/lib/feedback-plan";
import {
  FeedbackPlanBatchRenameSchema,
  type FeedbackPlanBatchRename,
} from "@/lib/feedback-plan-batch";
import { feedbackPlanActionBucket, feedbackPlanItemStatusCounts } from "@/lib/feedback-plan-summary";
import { prisma } from "@/lib/prisma";
import {
  assertFeedbackBatchAvailable,
} from "@/services/academic-scope-recycle-service";

type BatchDb = PrismaClient | Prisma.TransactionClient;

type FeedbackPlanBatchNameScope = {
  semesterId: string;
  plans: Array<{ classId: string | null; sessionId?: string | null; rangeEndSessionId?: string | null }>;
};

function feedbackPlanBatchScopeKey(plans: FeedbackPlanBatchNameScope["plans"]) {
  return plans
    .map((plan) => `${plan.classId}:${plan.sessionId ?? plan.rangeEndSessionId ?? ""}`)
    .sort()
    .join("|");
}

async function allocateFeedbackPlanBatchDisplayName(
  db: BatchDb,
  scope: FeedbackPlanBatchNameScope,
  requestedName: string,
  excludeBatchId?: string,
) {
  const baseName = requestedName.trim();
  const targetScope = feedbackPlanBatchScopeKey(scope.plans);
  const batches = await db.feedbackPlanBatch.findMany({
    where: {
      semesterId: scope.semesterId,
      displayName: { not: null },
      ...(excludeBatchId ? { id: { not: excludeBatchId } } : {}),
    },
    select: {
      displayName: true,
      plans: { select: { classId: true, sessionId: true, rangeEndSessionId: true } },
    },
  });
  const names = new Set(batches.flatMap((batch) => (
    batch.displayName && feedbackPlanBatchScopeKey(batch.plans) === targetScope ? [batch.displayName] : []
  )));
  if (!names.has(baseName)) return baseName;
  let suffix = 2;
  while (names.has(`${baseName} ${suffix}`)) suffix += 1;
  return `${baseName} ${suffix}`;
}

const batchInclude = {
  semester: { select: { id: true, name: true } },
  sharedLessonRevision: { include: { groupLesson: { select: { id: true, title: true } } } },
  plans: {
    orderBy: { batchOrder: "asc" as const },
    include: {
      class: { select: { id: true, code: true, name: true } },
      session: { select: { id: true, code: true, date: true, groupLessonSession: { select: { groupLessonId: true } } } },
      rangeStartSession: { select: { id: true, code: true, date: true } },
      rangeEndSession: { select: { id: true, code: true, date: true, groupLessonSession: { select: { groupLessonId: true } } } },
      items: {
        orderBy: { createdAt: "asc" as const },
        select: {
          id: true,
          status: true,
          finalText: true,
          studentId: true,
          generationConfigSnapshot: true,
          generationExecutionSnapshot: true,
          auditSnapshot: true,
          student: { select: { id: true, name: true, studentId: true } },
        },
      },
    },
  },
  exportRuns: { orderBy: { createdAt: "desc" as const } },
} as const;

function itemConfigFromSnapshot(snapshot: string): FeedbackPlanItemGenerationConfig | null | undefined {
  try {
    const value = JSON.parse(snapshot) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return null;
    const parsed = FeedbackPlanItemGenerationConfigSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function toFeedbackPlanBatchView<T extends {
  generationApproach?: unknown;
  plans: Array<{
    type: string;
    inputSnapshot: string;
    generationApproach?: unknown;
    items: Array<{ id: string; status: string; generationConfigSnapshot?: string; generationExecutionSnapshot?: string; auditSnapshot?: string }>;
  }>;
  exportRuns: Array<{ itemManifest: string }>;
}>(batch: T) {
  const batchExportedItemIds = new Set<string>();
  for (const run of batch.exportRuns) {
    try {
      const entries = JSON.parse(run.itemManifest) as Array<{ itemId?: unknown }>;
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (typeof entry.itemId === "string") batchExportedItemIds.add(entry.itemId);
      }
    } catch { /* malformed historical ledgers do not count as exported */ }
  }
  const plans = batch.plans.map((plan) => {
    const storedGenerationApproach = normalizeStoredFeedbackGenerationApproach(plan.generationApproach);
    const itemStatusCounts = feedbackPlanItemStatusCounts(plan.items);
    const progress = {
      ...itemStatusCounts,
      generated: itemStatusCounts.completed,
      approved: itemStatusCounts.approved + itemStatusCounts.exported,
    };
    let parsedInput: unknown = null;
    try {
      const candidate = FeedbackPlanInputSnapshotSchema.safeParse(JSON.parse(plan.inputSnapshot));
      if (candidate.success) parsedInput = candidate.data;
    } catch { /* malformed historical snapshots remain visible through inputSnapshot */ }
    return {
      ...plan,
      generationApproach: storedGenerationApproach === "legacy" ? null : storedGenerationApproach,
      generationApproachLabel: feedbackGenerationApproachLabel(storedGenerationApproach),
      legacyReadonly: true,
      itemStatusCounts,
      actionBucket: feedbackPlanActionBucket((plan as { status?: string }).status ?? "draft", itemStatusCounts),
      input: parsedInput,
      items: plan.items.map((item) => {
        const { generationExecutionSnapshot, ...publicItem } = item;
        return {
        ...publicItem,
        generationConfig: item.generationConfigSnapshot === undefined
          ? undefined
          : itemConfigFromSnapshot(item.generationConfigSnapshot) ?? null,
        generationExecution: generationExecutionSnapshot === undefined
          ? undefined
          : feedbackGenerationExecutionPublicView(generationExecutionSnapshot),
        audit: item.auditSnapshot === undefined
          ? undefined
          : (() => {
              try {
                const parsed = FeedbackAuditSnapshotSchema.safeParse(JSON.parse(item.auditSnapshot));
                return parsed.success ? parsed.data : null;
              } catch {
                return null;
              }
            })(),
      }; }),
      progress: {
        ...progress,
        exported: plan.items.filter((item) => batchExportedItemIds.has(item.id)).length,
      },
    };
  });
  const allItemStatusCounts = feedbackPlanItemStatusCounts(batch.plans.flatMap((plan) => plan.items));
  const totals = {
    ...allItemStatusCounts,
    generated: allItemStatusCounts.completed,
    approved: allItemStatusCounts.approved + allItemStatusCounts.exported,
    exported: batchExportedItemIds.size,
  };
  const storedGenerationApproach = normalizeStoredFeedbackGenerationApproach(batch.generationApproach);
  return {
    ...batch,
    generationApproach: storedGenerationApproach === "legacy" ? null : storedGenerationApproach,
    generationApproachLabel: feedbackGenerationApproachLabel(storedGenerationApproach),
    legacyReadonly: true,
    plans,
    itemStatusCounts: allItemStatusCounts,
    actionBucket: feedbackPlanActionBucket((batch as { status?: string }).status ?? "draft", allItemStatusCounts, "batch"),
    progress: { ...totals, completedClasses: plans.filter((plan) => plan.progress.failed === 0 && plan.progress.generated === plan.progress.total).length, totalClasses: plans.length },
  };
}

export async function getFeedbackPlanBatch(id: string, db: BatchDb = prisma) {
  await assertFeedbackBatchAvailable(id, db);
  const batch = await db.feedbackPlanBatch.findUnique({ where: { id }, include: batchInclude });
  return batch ? toFeedbackPlanBatchView(batch) : null;
}

export async function listFeedbackPlanBatches(input: { semesterId?: string; archived?: boolean }, db: BatchDb = prisma) {
  const batches = await db.feedbackPlanBatch.findMany({
    where: {
      semester: { deletedAt: null },
      plans: { none: { class: { deletedAt: { not: null } } } },
      ...(input.semesterId ? { semesterId: input.semesterId } : {}),
      ...(input.archived === true ? { archivedAt: { not: null } } : input.archived === false ? { archivedAt: null } : {}),
    },
    orderBy: { updatedAt: "desc" },
    include: batchInclude,
  });
  return batches.map(toFeedbackPlanBatchView);
}

export async function renameFeedbackPlanBatch(
  batchId: string,
  rawInput: FeedbackPlanBatchRename,
  db: PrismaClient = prisma,
) {
  await assertFeedbackBatchAvailable(batchId, db);
  const input = FeedbackPlanBatchRenameSchema.parse(rawInput);
  const current = await db.feedbackPlanBatch.findUnique({ where: { id: batchId }, select: { id: true, planRevision: true } });
  if (!current) throw new ApiError("反馈批次不存在", 404, "not_found", false);
  if (input.expectedPlanRevision && current.planRevision !== input.expectedPlanRevision) {
    throw new ApiError("反馈批次已被其他操作更新，请刷新后重试", 409, "conflict", false);
  }
  const scope = await db.feedbackPlanBatch.findUnique({
    where: { id: batchId },
    select: { semesterId: true, plans: { select: { classId: true, sessionId: true, rangeEndSessionId: true } } },
  });
  if (!scope) throw new ApiError("反馈批次不存在", 404, "not_found", false);
  const displayName = await allocateFeedbackPlanBatchDisplayName(db, scope, input.displayName, batchId);
  const updated = await db.feedbackPlanBatch.updateMany({
    where: { id: batchId, ...(input.expectedPlanRevision ? { planRevision: input.expectedPlanRevision } : {}) },
    data: { displayName, planRevision: { increment: 1 } },
  });
  if (updated.count !== 1) throw new ApiError("反馈批次已被其他操作更新，请刷新后重试", 409, "conflict", false);
  const result = await getFeedbackPlanBatch(batchId, db);
  if (!result) throw new ApiError("反馈批次不存在", 404, "not_found", false);
  return result;
}

export async function archiveFeedbackPlanBatch(batchId: string, db: PrismaClient = prisma) {
  await db.$transaction(async (tx) => {
    const batch = await tx.feedbackPlanBatch.findUnique({
      where: { id: batchId },
      select: {
        status: true,
        plans: { select: { status: true, items: { select: { status: true } } } },
      },
    });
    if (!batch) throw new ApiError("反馈批次不存在", 404, "not_found", false);
    const archivedAt = new Date();
    await tx.feedbackPlan.updateMany({
      where: { batchId, archivedAt: null },
      data: { archivedAt, planRevision: { increment: 1 } },
    });
    await tx.feedbackPlanBatch.update({
      where: { id: batchId },
      data: { status: "archived", archivedAt, planRevision: { increment: 1 } },
    });
  });
  return { success: true };
}

export async function unarchiveFeedbackPlanBatch(batchId: string, db: PrismaClient = prisma) {
  return db.$transaction(async (tx) => {
    const batch = await tx.feedbackPlanBatch.findUnique({
      where: { id: batchId },
      include: {
        plans: {
          orderBy: { batchOrder: "asc" },
          include: {
            items: {
              select: {
                status: true,
                finalText: true,
                selectedGenerationId: true,
                approvedAt: true,
                exportedAt: true,
              },
            },
          },
        },
      },
    });
    if (!batch) throw new ApiError("反馈批次不存在", 404, "not_found", false);
    if (!batch.archivedAt && batch.status !== "archived") {
      const current = await tx.feedbackPlanBatch.findUnique({ where: { id: batchId }, include: batchInclude });
      if (!current) throw new ApiError("反馈批次不存在", 404, "not_found", false);
      return toFeedbackPlanBatchView(current);
    }
    if (!batch.plans.length) throw new ApiError("反馈批次没有可恢复的班级计划", 409, "conflict", false);

    const failedPlan = batch.plans.find((plan) => plan.items.some((item) => item.status === "generation_failed"));
    const completeStatuses = new Set(["needs_review", "approved", "exported"]);
    const allCompleted = batch.plans.every((plan) => (
      plan.items.length > 0 && plan.items.every((item) => completeStatuses.has(item.status))
    ));
    const firstIncomplete = batch.plans.find((plan) => (
      !plan.items.length || plan.items.some((item) => !completeStatuses.has(item.status))
    ));
    const hasGenerationTrace = batch.plans.some((plan) => (
      Boolean(plan.generationStartedAt || plan.generationCompletedAt)
      || plan.items.some((item) => (
        Boolean(item.finalText || item.selectedGenerationId || item.approvedAt || item.exportedAt)
        || ["queued", "generating", "pause_requested", "paused", "generation_failed", "needs_review", "approved", "exported"].includes(item.status)
      ))
    ));
    const status = failedPlan ? "failed" : allCompleted ? "completed" : hasGenerationTrace ? "paused" : "draft";
    const currentPlanId = allCompleted ? null : (failedPlan?.id ?? firstIncomplete?.id ?? batch.plans[0]!.id);

    await tx.feedbackPlan.updateMany({
      where: { batchId, archivedAt: { not: null } },
      data: { archivedAt: null, planRevision: { increment: 1 } },
    });
    await tx.feedbackPlanBatch.update({
      where: { id: batchId },
      data: {
        archivedAt: null,
        status,
        currentPlanId,
        failedPlanId: failedPlan?.id ?? null,
        planRevision: { increment: 1 },
      },
    });
    const restored = await tx.feedbackPlanBatch.findUnique({ where: { id: batchId }, include: batchInclude });
    if (!restored) throw new ApiError("反馈批次不存在", 404, "not_found", false);
    return toFeedbackPlanBatchView(restored);
  });
}
