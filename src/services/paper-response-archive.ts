import {
  ArchiveBatchResponsesInputSchema,
  PaperReceiptStatusSchema,
  type ArchiveBatchResponsesInput,
  type PaperIntakeLedgerDto,
  type PaperReceiptStatus,
  type SplitCheckpointSlotDto,
} from "@/lib/contracts/paper-intake";
import { prisma } from "@/lib/prisma";
import { normalizeQuestionNo } from "@/lib/question-bank/paper-parser";
import { recordQuestionResponses, type RecordQuestionResponseInput, type RecordQuestionResponseReceipt } from "@/services/question-response-service";
import { ServiceError } from "@/services/service-error";
import {
  type BatchIntakeDb,
  parseStoredCheckpoint,
  getPaperIntakeLedger,
} from "./paper-intake-ledger";

async function getPersistedBatchSlotQuestionIdsForStudent(
  db: BatchIntakeDb,
  batchId: string,
  studentId: string,
  splitSlots: SplitCheckpointSlotDto[],
): Promise<Set<string>> {
  if (splitSlots.length === 0) {
    return new Set();
  }
  const slotQuestionIds = new Set(splitSlots.map((s) => s.questionId));
  const slotVersionIds = new Set(splitSlots.map((s) => s.questionVersionId));
  const rows = await db.studentQuestionResponse.findMany({
    where: {
      studentId,
      idempotencyKey: { startsWith: `batch:${batchId}:s:${studentId}:q:` },
    },
    select: {
      questionId: true,
      questionVersionId: true,
    },
  });
  const persisted = new Set<string>();
  for (const row of rows) {
    if (slotQuestionIds.has(row.questionId) || slotVersionIds.has(row.questionVersionId)) {
      persisted.add(row.questionId);
    }
  }
  return persisted;
}

export async function countPersistedBatchResponsesForStudent(
  db: BatchIntakeDb,
  batchId: string,
  studentId: string,
  splitSlots: SplitCheckpointSlotDto[],
): Promise<number> {
  const persisted = await getPersistedBatchSlotQuestionIdsForStudent(
    db,
    batchId,
    studentId,
    splitSlots,
  );
  return persisted.size;
}

export async function recomputeBatchArchiveStatus(
  db: BatchIntakeDb,
  batchId: string,
): Promise<{
  isSplitComplete: boolean;
  batchComplete: boolean;
  targetBatchStatus: "open" | "split_partial" | "split_complete" | "archived";
}> {
  const batch = await db.paperIntakeBatch.findUnique({
    where: { id: batchId },
    select: {
      id: true,
      status: true,
      splitCheckpointJson: true,
      receipts: {
        select: {
          id: true,
          studentId: true,
          status: true,
          archivedResponseCount: true,
        },
      },
    },
  });
  if (!batch) {
    throw new ServiceError(`收卷批次不存在: ${batchId}`, 404);
  }

  const checkpoint = parseStoredCheckpoint(batch.splitCheckpointJson);
  const completedList = Object.values(checkpoint.completedSlots);

  const persistedByStudentId = new Map<string, Set<string>>();
  for (const r of batch.receipts) {
    const persisted = r.studentId
      ? await getPersistedBatchSlotQuestionIdsForStudent(db, batchId, r.studentId, completedList)
      : new Set<string>();
    if (r.studentId) {
      persistedByStudentId.set(r.studentId, persisted);
    }
    if (r.archivedResponseCount !== persisted.size) {
      await db.studentPaperReceipt.update({
        where: { id: r.id },
        data: { archivedResponseCount: persisted.size },
      });
    }
  }

  const persistedSlotsFor = (studentId: string): Set<string> =>
    persistedByStudentId.get(studentId) ?? new Set<string>();

  const isSplitComplete =
    checkpoint.slotPlan.length > 0
    && Object.keys(checkpoint.failedSlots).length === 0
    && completedList.length >= checkpoint.slotPlan.length;

  const hasSplitWork =
    completedList.length > 0 || Object.keys(checkpoint.failedSlots).length > 0;

  const batchComplete =
    isSplitComplete
    && batch.receipts.length > 0
    && batch.receipts.every(
      (r) =>
        r.status === "received"
        && r.studentId !== null
        && persistedSlotsFor(r.studentId).size >= completedList.length,
    );

  const targetBatchStatus = batchComplete
    ? "archived"
    : isSplitComplete
      ? "split_complete"
      : hasSplitWork
        ? "split_partial"
        : "open";

  if (batch.status !== targetBatchStatus) {
    await db.paperIntakeBatch.update({
      where: { id: batchId },
      data: { status: targetBatchStatus },
    });
  }

  return { isSplitComplete, batchComplete, targetBatchStatus };
}

export interface IsolatedReceiptInfo {
  receiptId: string;
  studentId: string | null;
  studentName: string | null;
  claimedName: string | null;
  status: PaperReceiptStatus;
  reason: string;
}

export interface SkippedArchiveStudent {
  studentId: string;
  receiptId: string | null;
  status: PaperReceiptStatus | "no_receipt";
  reason: string;
}

const ISOLATION_REASON_MAP: Partial<Record<PaperReceiptStatus, string>> = {
  unclaimed: "试卷尚未认领，已隔离等待认领",
  missing_paper: "学生缺卷，已隔离未归档作答",
  blurry: "试卷模糊待重拍，已隔离",
};

export interface ArchiveBatchResponsesSummary {
  totalResponses: number;
  createdCount: number;
  deduplicatedCount: number;
  conflictCount: number;
  errorCount: number;
  /** Number of students whose submitted responses all succeeded in THIS call (`callStatus` scope, distinct from `batchComplete`). */
  archivedStudentCount: number;
  partialStudentCount: number;
  failedStudentCount: number;
  skippedStudentCount: number;
}

export async function archiveBatchStudentResponses(
  batchId: string,
  input: ArchiveBatchResponsesInput,
  internalOptions?: {
    onBeforeStudentArchive?: (studentIndex: number, studentId: string) => void | Promise<void>;
  },
): Promise<{
  callStatus: "completed" | "partial" | "failed";
  batchComplete: boolean;
  /** Number of students whose submitted responses all succeeded in THIS call (`callStatus` scope, distinct from `batchComplete`). */
  archivedStudentCount: number;
  partialStudentCount: number;
  failedStudentCount: number;
  summary: ArchiveBatchResponsesSummary;
  skippedStudents: SkippedArchiveStudent[];
  isolatedReceipts: IsolatedReceiptInfo[];
  responseReceipts: RecordQuestionResponseReceipt[];
  ledger: PaperIntakeLedgerDto;
}> {
  const parsed = ArchiveBatchResponsesInputSchema.parse(input);
  const batch = await prisma.paperIntakeBatch.findUnique({
    where: { id: batchId },
    include: {
      receipts: {
        include: { student: { select: { name: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });
  if (!batch) {
    throw new ServiceError(`收卷批次不存在: ${batchId}`, 404);
  }

  const checkpoint = parseStoredCheckpoint(batch.splitCheckpointJson);
  const completedList = Object.values(checkpoint.completedSlots);
  if (completedList.length === 0) {
    throw new ServiceError("批次尚未完成拆题，无法归档学生作答", 409);
  }

  const slotByNo = new Map<string, SplitCheckpointSlotDto>();
  const slotByQuestionId = new Map<string, SplitCheckpointSlotDto>();
  for (const slot of completedList) {
    slotByNo.set(slot.questionNo, slot);
    slotByNo.set(normalizeQuestionNo(slot.questionNo), slot);
    slotByQuestionId.set(slot.questionId, slot);
  }

  let effectiveSessionId = batch.sessionId;
  let effectiveOccurredAt = parsed.occurredAt;
  if (parsed.sessionId) {
    if (batch.sessionId && batch.sessionId !== parsed.sessionId) {
      throw new ServiceError("传入课次与批次绑定课次不一致", 409);
    }
    const session = await prisma.classSession.findUnique({
      where: { id: parsed.sessionId },
      select: { id: true, classId: true, date: true },
    });
    if (!session) {
      throw new ServiceError("课次不存在", 404);
    }
    if (batch.classId && session.classId !== batch.classId) {
      throw new ServiceError("传入课次所属班级与批次班级不一致", 409);
    }
    effectiveSessionId = parsed.sessionId;
    if (!effectiveOccurredAt) {
      effectiveOccurredAt = session.date;
    }
  } else {
    effectiveSessionId = parsed.sessionId !== undefined ? parsed.sessionId : batch.sessionId;
    if (!effectiveOccurredAt && effectiveSessionId) {
      const sess = await prisma.classSession.findUnique({
        where: { id: effectiveSessionId },
        select: { date: true },
      });
      effectiveOccurredAt = sess?.date;
    }
  }
  if (!effectiveOccurredAt) {
    effectiveOccurredAt = new Date().toISOString().slice(0, 10);
  }

  const isolatedReceipts: IsolatedReceiptInfo[] = [];
  const receiptById = new Map(batch.receipts.map((r) => [r.id, r]));
  const receiptByStudentId = new Map<string, (typeof batch.receipts)[number]>();

  for (const r of batch.receipts) {
    if (r.studentId) {
      receiptByStudentId.set(r.studentId, r);
    }
    const status = PaperReceiptStatusSchema.parse(r.status);
    const reason = ISOLATION_REASON_MAP[status];
    if (reason) {
      isolatedReceipts.push({
        receiptId: r.id,
        studentId: r.studentId,
        studentName: r.student?.name ?? null,
        claimedName: r.claimedName,
        status,
        reason,
      });
    }
  }

  const skippedStudents: SkippedArchiveStudent[] = [];
  const responseReceipts: RecordQuestionResponseReceipt[] = [];
  let archivedStudentCount = 0;
  let partialStudentCount = 0;
  let failedStudentCount = 0;
  let createdCount = 0;
  let deduplicatedCount = 0;
  let conflictCount = 0;
  let errorCount = 0;

  for (let studentIdx = 0; studentIdx < parsed.items.length; studentIdx += 1) {
    const item = parsed.items[studentIdx];
    const receipt = item.receiptId
      ? receiptById.get(item.receiptId)
      : receiptByStudentId.get(item.studentId);

    if (item.receiptId && !receipt) {
      throw new ServiceError(`收件记录不存在或不属于该批次: ${item.receiptId}`, 404);
    }
    if (!receipt) {
      skippedStudents.push({
        studentId: item.studentId,
        receiptId: null,
        status: "no_receipt",
        reason: "学生在本批次中无收件记录，已拒绝归档",
      });
      continue;
    }
    if (!receipt.studentId) {
      skippedStudents.push({
        studentId: item.studentId,
        receiptId: receipt.id,
        status: "unclaimed",
        reason: "收件记录尚未认领绑定学生，已拒绝归档",
      });
      continue;
    }
    if (receipt.studentId !== item.studentId) {
      throw new ServiceError("收件记录绑定的学生与作答提交学生不一致", 409);
    }

    const rStatus = PaperReceiptStatusSchema.parse(receipt.status);
    const isoReason = ISOLATION_REASON_MAP[rStatus];
    if (isoReason) {
      skippedStudents.push({
        studentId: item.studentId,
        receiptId: receipt.id,
        status: rStatus,
        reason: isoReason,
      });
      continue;
    }

    if (internalOptions?.onBeforeStudentArchive) {
      await internalOptions.onBeforeStudentArchive(studentIdx, item.studentId);
    }

    const mappedInputs: RecordQuestionResponseInput[] = item.responses.map((resp) => {
      const slotByNoMatch = resp.questionNo
        ? (slotByNo.get(resp.questionNo) ?? slotByNo.get(normalizeQuestionNo(resp.questionNo)))
        : undefined;
      const slotByIdMatch = resp.questionId ? slotByQuestionId.get(resp.questionId) : undefined;

      if (
        resp.questionNo
        && resp.questionId
        && (!slotByNoMatch || !slotByIdMatch || slotByNoMatch.questionId !== slotByIdMatch.questionId)
      ) {
        throw new ServiceError(`题号 ${resp.questionNo} 与题目 ID ${resp.questionId} 指向不同拆题槽位`, 400);
      }

      const slot = slotByNoMatch ?? slotByIdMatch;
      if (!slot) {
        throw new ServiceError(
          `题目 ${resp.questionNo ?? resp.questionId ?? "(未知)"} 不属于本批次已拆题记录`,
          400,
        );
      }

      return {
        idempotencyKey: `batch:${batch.id}:s:${item.studentId}:q:${slot.questionNo}`,
        questionId: slot.questionId,
        questionVersionId: slot.questionVersionId,
        sourceAppearanceId: slot.appearanceId,
        studentId: item.studentId,
        classId: batch.classId ?? null,
        sessionId: effectiveSessionId ?? null,
        occurredAt: effectiveOccurredAt,
        submissionStatus: resp.submissionStatus,
        assistLevel: resp.assistLevel,
        outcome: resp.outcome,
        initialAnswerText: resp.initialAnswerText ?? null,
        revisedAnswerText: resp.revisedAnswerText ?? null,
        prompts: resp.prompts,
        score: resp.score ?? null,
        maxScore: resp.maxScore ?? null,
        teacherComment: resp.teacherComment ?? null,
        initialImageAssetId: resp.initialImageAssetId ?? null,
      };
    });

    const studentReceipts = await recordQuestionResponses(mappedInputs);
    responseReceipts.push(...studentReceipts);
    const studentCreated = studentReceipts.filter((r) => r.status === "created").length;
    const studentDeduplicated = studentReceipts.filter((r) => r.status === "deduplicated").length;
    const studentConflict = studentReceipts.filter((r) => r.status === "conflict").length;
    const studentError = studentReceipts.filter((r) => r.status === "error").length;

    createdCount += studentCreated;
    deduplicatedCount += studentDeduplicated;
    conflictCount += studentConflict;
    errorCount += studentError;

    const studentSucceeded = studentCreated + studentDeduplicated;
    const studentFailures = studentConflict + studentError;
    if (studentReceipts.length > 0 && studentFailures === 0 && studentSucceeded > 0) {
      archivedStudentCount += 1;
    } else if (studentSucceeded > 0) {
      partialStudentCount += 1;
    } else {
      failedStudentCount += 1;
    }

    const persistedCount = await countPersistedBatchResponsesForStudent(
      prisma,
      batch.id,
      item.studentId,
      completedList,
    );
    await prisma.studentPaperReceipt.update({
      where: { id: receipt.id },
      data: { archivedResponseCount: persistedCount },
    });
  }

  const { batchComplete } = await recomputeBatchArchiveStatus(prisma, batchId);

  const summary: ArchiveBatchResponsesSummary = {
    totalResponses: responseReceipts.length,
    createdCount,
    deduplicatedCount,
    conflictCount,
    errorCount,
    archivedStudentCount,
    partialStudentCount,
    failedStudentCount,
    skippedStudentCount: skippedStudents.length,
  };

  const callStatus: "completed" | "partial" | "failed" =
    failedStudentCount === 0
    && partialStudentCount === 0
    && skippedStudents.length === 0
    && conflictCount + errorCount === 0
    && archivedStudentCount > 0
      ? "completed"
      : archivedStudentCount === 0 && partialStudentCount === 0
        ? "failed"
        : "partial";

  return {
    callStatus,
    batchComplete,
    archivedStudentCount,
    partialStudentCount,
    failedStudentCount,
    summary,
    skippedStudents,
    isolatedReceipts,
    responseReceipts,
    ledger: await getPaperIntakeLedger(batchId),
  };
}
