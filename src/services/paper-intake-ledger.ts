import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import {
  PaperIntakeBatchStatusSchema,
  PaperReceiptStatusSchema,
  type PaperIntakeBatchSummaryDto,
  type PaperIntakeLedgerDto,
  type PaperReceiptCountsDto,
  type PaperReceiptStatus,
  type SplitCheckpointSlotDto,
  type SplitCheckpointSummaryDto,
  type SplitFailedSlotDto,
  type SplitQuestionSummaryDto,
  type StudentPaperReceiptDto,
} from "@/lib/contracts/paper-intake";
import { type RegionRect } from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { ServiceError } from "@/services/service-error";

export interface SplitSlotPlanItem {
  questionNo: string;
  sectionTitle: string | null;
  sharedStemText: string | null;
  stemText: string;
  options: string[];
  answerText: string | null;
  analysisText: string | null;
  regions: RegionRect[];
  diagramAssetIds: string[];
  forceManualRegion?: boolean;
}

interface StoredSplitCheckpoint {
  version: number;
  slotPlan: SplitSlotPlanItem[];
  completedSlots: Record<string, SplitCheckpointSlotDto>;
  failedSlots: Record<string, SplitFailedSlotDto>;
}

export const ALL_RECEIPT_STATUSES: PaperReceiptStatus[] = [
  "received",
  "missing_pages",
  "blurry",
  "unclaimed",
  "missing_paper",
];

export type BatchIntakeDb = PrismaClient | Prisma.TransactionClient;

export function emptySplitCheckpoint(): StoredSplitCheckpoint {
  return { version: 1, slotPlan: [], completedSlots: {}, failedSlots: {} };
}

function parseJsonArray<T>(raw: string | null | undefined, fallback: T[] = []): T[] {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

export function parseStoredCheckpoint(raw: string | null | undefined): StoredSplitCheckpoint {
  if (!raw) return emptySplitCheckpoint();
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSplitCheckpoint>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return {
        version: typeof parsed.version === "number" ? parsed.version : 1,
        slotPlan: Array.isArray(parsed.slotPlan) ? parsed.slotPlan : [],
        completedSlots:
          parsed.completedSlots && typeof parsed.completedSlots === "object" && !Array.isArray(parsed.completedSlots)
            ? parsed.completedSlots
            : {},
        failedSlots:
          parsed.failedSlots && typeof parsed.failedSlots === "object" && !Array.isArray(parsed.failedSlots)
            ? parsed.failedSlots
            : {},
      };
    }
  } catch {
    // ignore malformed checkpoint
  }
  return emptySplitCheckpoint();
}

function checkpointQuestionIds(cp: StoredSplitCheckpoint): string[] {
  const orderedNos = cp.slotPlan.length > 0
    ? cp.slotPlan.map((s) => s.questionNo)
    : Object.keys(cp.completedSlots);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const no of orderedNos) {
    const qId = cp.completedSlots[no]?.questionId;
    if (qId && !seen.has(qId)) {
      seen.add(qId);
      ids.push(qId);
    }
  }
  for (const slot of Object.values(cp.completedSlots)) {
    if (slot.questionId && !seen.has(slot.questionId)) {
      seen.add(slot.questionId);
      ids.push(slot.questionId);
    }
  }
  return ids;
}

export function toCheckpointSummary(cp: StoredSplitCheckpoint): SplitCheckpointSummaryDto {
  const totalSlots = cp.slotPlan.length > 0 ? cp.slotPlan.length : Object.keys(cp.completedSlots).length;
  const completedCount = Object.keys(cp.completedSlots).length;
  const failedCount = Object.keys(cp.failedSlots).length;
  return {
    totalSlots,
    completedSlots: cp.completedSlots,
    failedSlots: cp.failedSlots,
    questionIds: checkpointQuestionIds(cp),
    isComplete: totalSlots > 0 && completedCount === totalSlots && failedCount === 0,
  };
}

export function dedupePages(pages: number[] | undefined): number[] {
  if (!pages) return [];
  return [...new Set(pages)].sort((a, b) => a - b);
}

function toReceiptDto(row: {
  id: string;
  batchId: string;
  studentId: string | null;
  claimedName: string | null;
  status: string;
  fileAssetId: string | null;
  expectedPages: number | null;
  receivedPagesJson: string;
  missingPagesJson: string;
  issueNote: string | null;
  archivedResponseCount: number;
  createdAt: Date;
  updatedAt: Date;
  student?: { name: string } | null;
}): StudentPaperReceiptDto {
  return {
    id: row.id,
    batchId: row.batchId,
    studentId: row.studentId,
    studentName: row.student?.name ?? null,
    claimedName: row.claimedName,
    status: PaperReceiptStatusSchema.parse(row.status),
    fileAssetId: row.fileAssetId,
    expectedPages: row.expectedPages,
    receivedPages: parseJsonArray<number>(row.receivedPagesJson),
    missingPages: parseJsonArray<number>(row.missingPagesJson),
    issueNote: row.issueNote,
    archivedResponseCount: row.archivedResponseCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function buildReceiptCounts(receipts: StudentPaperReceiptDto[]): PaperReceiptCountsDto {
  const counts: PaperReceiptCountsDto = {
    received: 0,
    missing_pages: 0,
    blurry: 0,
    unclaimed: 0,
    missing_paper: 0,
    total: receipts.length,
  };
  for (const r of receipts) {
    counts[r.status] += 1;
  }
  return counts;
}

function groupReceiptsByStatus(
  receipts: StudentPaperReceiptDto[],
): Record<PaperReceiptStatus, StudentPaperReceiptDto[]> {
  const grouped: Record<PaperReceiptStatus, StudentPaperReceiptDto[]> = {
    received: [],
    missing_pages: [],
    blurry: [],
    unclaimed: [],
    missing_paper: [],
  };
  for (const r of receipts) {
    grouped[r.status].push(r);
  }
  return grouped;
}

async function loadSplitQuestions(
  cp: StoredSplitCheckpoint,
): Promise<SplitQuestionSummaryDto[]> {
  const slots = cp.slotPlan.length > 0
    ? cp.slotPlan.map((s) => cp.completedSlots[s.questionNo]).filter((s): s is SplitCheckpointSlotDto => Boolean(s))
    : Object.values(cp.completedSlots);
  if (slots.length === 0) return [];

  const qIds = [...new Set(slots.map((s) => s.questionId))];
  const rows = await prisma.question.findMany({
    where: { id: { in: qIds } },
    include: { versions: { orderBy: { versionNumber: "asc" } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));

  const result: SplitQuestionSummaryDto[] = [];
  for (const slot of slots) {
    const q = byId.get(slot.questionId);
    if (!q) continue;
    const current = q.versions.find((v) => v.id === q.currentVersionId)
      ?? q.versions.find((v) => v.id === slot.questionVersionId)
      ?? q.versions[q.versions.length - 1];
    if (!current) continue;
    result.push({
      questionNo: slot.questionNo,
      questionId: q.id,
      currentVersionId: current.id,
      appearanceId: slot.appearanceId,
      versionNumber: current.versionNumber,
      sharedStemText: current.sharedStemText,
      stemText: current.stemText,
      options: parseJsonArray<string>(current.optionsJson),
      answerText: current.answerText,
      analysisText: current.analysisText,
    });
  }
  return result;
}

export async function getPaperIntakeLedger(batchId: string): Promise<PaperIntakeLedgerDto> {
  const row = await prisma.paperIntakeBatch.findUnique({
    where: { id: batchId },
    include: {
      sourceMaterial: { select: { id: true, title: true } },
      class: { select: { id: true, name: true, code: true } },
      receipts: {
        include: { student: { select: { name: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });
  if (!row) {
    throw new ServiceError(`收卷批次不存在: ${batchId}`, 404);
  }

  const receipts = row.receipts.map(toReceiptDto);
  const cp = parseStoredCheckpoint(row.splitCheckpointJson);
  const splitQuestions = await loadSplitQuestions(cp);

  const batchSummary: PaperIntakeBatchSummaryDto = {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    title: row.title,
    sourceMaterialId: row.sourceMaterialId,
    sourceMaterialTitle: row.sourceMaterial.title,
    classId: row.classId,
    className: row.class ? (row.class.name ?? row.class.code) : null,
    sessionId: row.sessionId,
    status: PaperIntakeBatchStatusSchema.parse(row.status),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };

  return {
    batch: batchSummary,
    counts: buildReceiptCounts(receipts),
    receipts,
    receiptsByStatus: groupReceiptsByStatus(receipts),
    splitCheckpoint: toCheckpointSummary(cp),
    splitQuestions,
  };
}

export interface ListPaperIntakeBatchesFilter {
  classId?: string;
  sessionId?: string;
  status?: string;
  sourceMaterialId?: string;
}

export async function listPaperIntakeBatches(
  filter: ListPaperIntakeBatchesFilter = {},
): Promise<Array<{
  batch: PaperIntakeBatchSummaryDto;
  counts: PaperReceiptCountsDto;
  splitCheckpoint: SplitCheckpointSummaryDto;
}>> {
  const statusFilter = filter.status ? PaperIntakeBatchStatusSchema.parse(filter.status) : undefined;
  const rows = await prisma.paperIntakeBatch.findMany({
    where: {
      ...(filter.classId ? { classId: filter.classId } : {}),
      ...(filter.sessionId ? { sessionId: filter.sessionId } : {}),
      ...(filter.sourceMaterialId ? { sourceMaterialId: filter.sourceMaterialId } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
    },
    include: {
      sourceMaterial: { select: { id: true, title: true } },
      class: { select: { id: true, name: true, code: true } },
      receipts: { select: { status: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });

  return rows.map((row) => {
    const counts: PaperReceiptCountsDto = {
      received: 0,
      missing_pages: 0,
      blurry: 0,
      unclaimed: 0,
      missing_paper: 0,
      total: row.receipts.length,
    };
    for (const r of row.receipts) {
      const s = PaperReceiptStatusSchema.parse(r.status);
      counts[s] += 1;
    }
    const cp = parseStoredCheckpoint(row.splitCheckpointJson);
    return {
      batch: {
        id: row.id,
        idempotencyKey: row.idempotencyKey,
        title: row.title,
        sourceMaterialId: row.sourceMaterialId,
        sourceMaterialTitle: row.sourceMaterial.title,
        classId: row.classId,
        className: row.class ? (row.class.name ?? row.class.code) : null,
        sessionId: row.sessionId,
        status: PaperIntakeBatchStatusSchema.parse(row.status),
        createdBy: row.createdBy,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      },
      counts,
      splitCheckpoint: toCheckpointSummary(cp),
    };
  });
}
