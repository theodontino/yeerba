import { blockProgramIntake } from "@/services/intake-policy";
import { createHash } from "node:crypto";
import { dimensions } from "@/lib/contracts/question-network";
import { likelyFigure } from "@/lib/question-bank/intake-analysis";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { Prisma } from "@/generated/prisma/client";
import {
  BatchCorrectSplitQuestionsInputSchema,
  CreatePaperIntakeBatchInputSchema,
  PaperReceiptStatusSchema,
  SplitPaperBatchInputSchema,
  UpdatePaperIntakeReceiptsInputSchema,
  type BatchCorrectSplitQuestionsInput,
  type CreatePaperIntakeBatchInput,
  type PaperIntakeLedgerDto,
  type SplitPaperBatchInput,
  type UpdatePaperIntakeReceiptsInput,
} from "@/lib/contracts/paper-intake";
import { type QuestionCreatedBy } from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { decodeBase64Strict } from "@/lib/question-bank/route-helpers";
import { storeQuestionAsset } from "@/services/question-asset-storage";
import {
  StudentAnswerLeakError,
  captureQuestionFromMaterial,
  parseStoredMaterialMeta,
  reviseQuestionVersion,
  type StoredMaterialPagesMeta,
} from "@/services/question-capture-service";
import { ServiceError } from "@/services/service-error";
import {
  getPaperIntakeLedger,
  emptySplitCheckpoint,
  dedupePages,
  parseStoredCheckpoint,
  type SplitSlotPlanItem,
  toCheckpointSummary,
} from "./paper-intake-ledger";
import {
  countPersistedBatchResponsesForStudent,
  recomputeBatchArchiveStatus,
} from "./paper-response-archive";
export {
  type SplitSlotPlanItem,
  getPaperIntakeLedger,
  type ListPaperIntakeBatchesFilter,
  listPaperIntakeBatches,
} from "./paper-intake-ledger";
export {
  type IsolatedReceiptInfo,
  type SkippedArchiveStudent,
  type ArchiveBatchResponsesSummary,
  archiveBatchStudentResponses,
} from "./paper-response-archive";

async function resolveOptionalReceiptAsset(
  fileBase64?: string,
  fileMimeType?: string,
  fileAssetId?: string | null,
): Promise<string | null> {
  if (fileBase64) {
    const buffer = decodeBase64Strict(fileBase64, "学生试卷");
    const asset = await storeQuestionAsset(buffer, "source_material", fileMimeType ?? "image/png");
    return asset.id;
  }
  if (fileAssetId) {
    const found = await prisma.questionAsset.findUnique({
      where: { id: fileAssetId },
      select: { id: true },
    });
    if (!found) {
      throw new ServiceError(`试卷文件资产不存在: ${fileAssetId}`, 404);
    }
    return found.id;
  }
  return null;
}

export async function createPaperIntakeBatch(
  input: CreatePaperIntakeBatchInput,
): Promise<{ deduplicated: boolean; ledger: PaperIntakeLedgerDto }> {
  const parsed = CreatePaperIntakeBatchInputSchema.parse(input);

  const existing = await prisma.paperIntakeBatch.findUnique({
    where: { idempotencyKey: parsed.idempotencyKey },
    select: { id: true },
  });
  if (existing) {
    return { deduplicated: true, ledger: await getPaperIntakeLedger(existing.id) };
  }

  const material = await prisma.sourceMaterial.findUnique({
    where: { id: parsed.sourceMaterialId },
    select: { id: true },
  });
  if (!material) {
    throw new ServiceError(`原卷材料不存在: ${parsed.sourceMaterialId}`, 404);
  }

  const session = parsed.sessionId
    ? await prisma.classSession.findUnique({
        where: { id: parsed.sessionId },
        select: { id: true, classId: true, semester: { select: { deletedAt: true } } },
      })
    : null;
  if (parsed.sessionId && (!session || session.semester.deletedAt)) {
    throw new ServiceError("课次不存在或已回收", 404);
  }
  if (session && parsed.classId && session.classId && parsed.classId !== session.classId) {
    throw new ServiceError("课次与班级不一致", 409);
  }
  const effectiveClassId = parsed.classId ?? session?.classId ?? null;

  if (effectiveClassId) {
    const klass = await prisma.class.findFirst({
      where: { id: effectiveClassId, deletedAt: null, semester: { deletedAt: null } },
      select: { id: true },
    });
    if (!klass) {
      throw new ServiceError("班级或学期不存在或已回收", 404);
    }
  }

  const suppliedStudentIds = new Set<string>();
  for (const r of parsed.receipts) {
    if (r.studentId) {
      if (suppliedStudentIds.has(r.studentId)) {
        throw new ServiceError(`同一批次不能为同一学生重复提交收件记录: ${r.studentId}`, 400);
      }
      suppliedStudentIds.add(r.studentId);
    }
  }
  if (suppliedStudentIds.size > 0) {
    const foundStudents = await prisma.student.findMany({
      where: { id: { in: [...suppliedStudentIds] } },
      select: { id: true },
    });
    const foundSet = new Set(foundStudents.map((s) => s.id));
    for (const sid of suppliedStudentIds) {
      if (!foundSet.has(sid)) {
        throw new ServiceError(`学生不存在: ${sid}`, 404);
      }
    }
  }

  const resolvedAssetIds = await Promise.all(
    parsed.receipts.map((r) => resolveOptionalReceiptAsset(r.fileBase64, r.fileMimeType, r.fileAssetId)),
  );

  const rosterStudentIds: string[] = [];
  if (effectiveClassId) {
    const enrollments = await prisma.studentClassEnrollment.findMany({
      where: { classId: effectiveClassId, rosterStatus: "ACTIVE" },
      select: { studentId: true },
      orderBy: { createdAt: "asc" },
    });
    const seenRoster = new Set<string>();
    for (const e of enrollments) {
      if (!seenRoster.has(e.studentId)) {
        seenRoster.add(e.studentId);
        rosterStudentIds.push(e.studentId);
      }
    }
  }

  try {
    const createdBatch = await prisma.$transaction(async (tx) => {
      const batch = await tx.paperIntakeBatch.create({
        data: {
          idempotencyKey: parsed.idempotencyKey,
          title: parsed.title,
          sourceMaterialId: parsed.sourceMaterialId,
          classId: effectiveClassId,
          sessionId: parsed.sessionId ?? null,
          status: "open",
          splitCheckpointJson: JSON.stringify(emptySplitCheckpoint()),
          createdBy: parsed.createdBy,
        },
      });

      const receiptRows: Prisma.StudentPaperReceiptCreateManyInput[] = parsed.receipts.map((r, idx) => ({
        batchId: batch.id,
        studentId: r.studentId ?? null,
        claimedName: r.claimedName ?? null,
        status: r.status,
        fileAssetId: resolvedAssetIds[idx],
        expectedPages: r.expectedPages ?? parsed.expectedPages ?? null,
        receivedPagesJson: JSON.stringify(dedupePages(r.receivedPages)),
        missingPagesJson: JSON.stringify(dedupePages(r.missingPages)),
        issueNote: r.issueNote ?? null,
      }));

      for (const sid of rosterStudentIds) {
        if (!suppliedStudentIds.has(sid)) {
          receiptRows.push({
            batchId: batch.id,
            studentId: sid,
            claimedName: null,
            status: "missing_paper",
            fileAssetId: null,
            expectedPages: parsed.expectedPages ?? null,
            receivedPagesJson: "[]",
            missingPagesJson: "[]",
            issueNote: "未收到试卷",
          });
        }
      }

      if (receiptRows.length > 0) {
        await tx.studentPaperReceipt.createMany({ data: receiptRows });
      }
      return batch;
    });

    return { deduplicated: false, ledger: await getPaperIntakeLedger(createdBatch.id) };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const raced = await prisma.paperIntakeBatch.findUnique({
        where: { idempotencyKey: parsed.idempotencyKey },
        select: { id: true },
      });
      if (raced) {
        return { deduplicated: true, ledger: await getPaperIntakeLedger(raced.id) };
      }
    }
    throw error;
  }
}

export async function updatePaperIntakeReceipts(
  batchId: string,
  input: UpdatePaperIntakeReceiptsInput,
): Promise<{ ledger: PaperIntakeLedgerDto }> {
  const parsed = UpdatePaperIntakeReceiptsInputSchema.parse(input);
  const batch = await prisma.paperIntakeBatch.findUnique({
    where: { id: batchId },
    select: { id: true },
  });
  if (!batch) {
    throw new ServiceError(`收卷批次不存在: ${batchId}`, 404);
  }

  const targetStudentIds = [...new Set(
    parsed.updates.map((u) => u.studentId).filter((id): id is string => Boolean(id)),
  )];
  if (targetStudentIds.length > 0) {
    const found = await prisma.student.findMany({
      where: { id: { in: targetStudentIds } },
      select: { id: true },
    });
    const foundSet = new Set(found.map((s) => s.id));
    for (const sid of targetStudentIds) {
      if (!foundSet.has(sid)) {
        throw new ServiceError(`学生不存在: ${sid}`, 404);
      }
    }
  }

  const resolvedAssets = await Promise.all(
    parsed.updates.map((u) =>
      u.fileBase64 || u.fileAssetId !== undefined
        ? resolveOptionalReceiptAsset(u.fileBase64, u.fileMimeType, u.fileAssetId)
        : Promise.resolve(undefined),
    ),
  );

  await prisma.$transaction(async (tx) => {
    const batchRow = await tx.paperIntakeBatch.findUnique({
      where: { id: batchId },
      select: { splitCheckpointJson: true },
    });
    const checkpoint = parseStoredCheckpoint(batchRow?.splitCheckpointJson);
    const completedList = Object.values(checkpoint.completedSlots);

    for (let i = 0; i < parsed.updates.length; i += 1) {
      const u = parsed.updates[i];
      const existing = await tx.studentPaperReceipt.findUnique({
        where: { id: u.receiptId },
      });
      if (!existing || existing.batchId !== batchId) {
        throw new ServiceError(`收件记录不存在或不属于该批次: ${u.receiptId}`, 404);
      }

      const persistedCount = existing.studentId
        ? await countPersistedBatchResponsesForStudent(tx, batchId, existing.studentId, completedList)
        : 0;
      if (persistedCount > 0 || existing.archivedResponseCount > 0) {
        if (u.studentId !== undefined && u.studentId !== existing.studentId) {
          throw new ServiceError("该收件记录已有归档作答，禁止直接改绑学生，请走人工纠错流程", 409);
        }
        if (resolvedAssets[i] !== undefined && resolvedAssets[i] !== existing.fileAssetId) {
          throw new ServiceError("该收件记录已有归档作答，禁止直接替换原卷文件，请走人工纠错流程", 409);
        }
      }

      const nextStudentId = u.studentId !== undefined ? u.studentId : existing.studentId;
      let nextStatus = u.status ?? PaperReceiptStatusSchema.parse(existing.status);
      if (existing.status === "unclaimed" && u.studentId && !u.status) {
        nextStatus = "received";
      }
      if (nextStatus === "unclaimed" && nextStudentId) {
        throw new ServiceError("unclaimed 状态不能绑定 studentId", 400);
      }
      if (nextStatus !== "unclaimed" && !nextStudentId) {
        throw new ServiceError(`${nextStatus} 状态必须绑定 studentId`, 400);
      }

      if (u.studentId && u.studentId !== existing.studentId) {
        const conflicting = await tx.studentPaperReceipt.findMany({
          where: { batchId, studentId: u.studentId, id: { not: existing.id } },
        });
        const nonMissing = conflicting.find((c) => c.status !== "missing_paper");
        if (nonMissing) {
          throw new ServiceError(`学生 ${u.studentId} 在本批次已有收件记录`, 409);
        }
        const missingIds = conflicting.filter((c) => c.status === "missing_paper").map((c) => c.id);
        if (missingIds.length > 0) {
          await tx.studentPaperReceipt.deleteMany({ where: { id: { in: missingIds } } });
        }
      }

      await tx.studentPaperReceipt.update({
        where: { id: existing.id },
        data: {
          studentId: nextStudentId,
          ...(u.claimedName !== undefined ? { claimedName: u.claimedName } : {}),
          status: nextStatus,
          ...(resolvedAssets[i] !== undefined ? { fileAssetId: resolvedAssets[i] } : {}),
          ...(u.expectedPages !== undefined ? { expectedPages: u.expectedPages } : {}),
          ...(u.receivedPages !== undefined ? { receivedPagesJson: JSON.stringify(dedupePages(u.receivedPages)) } : {}),
          ...(u.missingPages !== undefined ? { missingPagesJson: JSON.stringify(dedupePages(u.missingPages)) } : {}),
          ...(u.issueNote !== undefined ? { issueNote: u.issueNote } : {}),
          archivedResponseCount: nextStudentId
            ? await countPersistedBatchResponsesForStudent(tx, batchId, nextStudentId, completedList)
            : 0,
        },
      });
    }

    await recomputeBatchArchiveStatus(tx, batchId);
  });

  return { ledger: await getPaperIntakeLedger(batchId) };
}

// Use only entries already supplied by the agent or retained from teacher review.
function reviewedSlots(meta: StoredMaterialPagesMeta): SplitSlotPlanItem[] {
  return meta.questions.filter(q => !meta.intake?.notes?.[q.questionNo]?.excluded &&
      (!meta.review?.sequence || meta.review.sequence.includes(q.questionNo)))
    .map(q => ({ ...q, diagramAssetIds: [], forceManualRegion: q.requiresManualCrop }));
}

export interface SplitPaperIntakeBatchResult {
  alreadySplit: boolean;
  createdCount: number;
  resumedCount: number;
  skippedCompletedCount: number;
  failedCount: number;
  questionIds: string[];
  ledger: PaperIntakeLedgerDto;
}

export async function splitPaperIntakeBatch(
  batchId: string,
  input: SplitPaperBatchInput = {},
  internalOptions?: {
    onBeforeCaptureSlot?: (slotIndex: number, slot: SplitSlotPlanItem) => void | Promise<void>;
  },
): Promise<SplitPaperIntakeBatchResult> {
  const parsed = SplitPaperBatchInputSchema.parse(input ?? {});
  const batch = await prisma.paperIntakeBatch.findUnique({
    where: { id: batchId },
    include: { sourceMaterial: true },
  });
  if (!batch) {
    throw new ServiceError(`收卷批次不存在: ${batchId}`, 404);
  }

  const checkpoint = parseStoredCheckpoint(batch.splitCheckpointJson);
  const priorSummary = toCheckpointSummary(checkpoint);
  if (batch.status === "split_complete" || priorSummary.isComplete) {
    return {
      alreadySplit: true,
      createdCount: 0,
      resumedCount: 0,
      skippedCompletedCount: priorSummary.totalSlots,
      failedCount: 0,
      questionIds: priorSummary.questionIds,
      ledger: await getPaperIntakeLedger(batchId),
    };
  }

  const meta = parseStoredMaterialMeta(batch.sourceMaterial.pagesJson);
  // Never revive a rule-generated plan. Existing completed ledgers above stay readable.
  if (meta.layoutPending || !(meta.review || meta.intake) || meta.intake?.agentPaper?.catalog)
    blockProgramIntake();
  if (checkpoint.slotPlan.length === 0) {
    const extracted = reviewedSlots(meta);
    if (extracted.length === 0) {
      throw new ServiceError("原卷未能解析出任何可拆分题目", 422);
    }
    checkpoint.slotPlan = extracted;
    await prisma.paperIntakeBatch.update({
      where: { id: batchId },
      data: { splitCheckpointJson: JSON.stringify(checkpoint) },
    });
  }

  const isResuming =
    Object.keys(checkpoint.completedSlots).length > 0
    || Object.keys(checkpoint.failedSlots).length > 0;
  let createdCount = 0;
  let resumedCount = 0;
  let skippedCompletedCount = 0;
  const createdBy: QuestionCreatedBy = parsed.createdBy ?? "agent";

  for (let slotIndex = 0; slotIndex < checkpoint.slotPlan.length; slotIndex += 1) {
    const slot = checkpoint.slotPlan[slotIndex];
    const existingSlot = checkpoint.completedSlots[slot.questionNo];
    if (existingSlot?.questionId) {
      skippedCompletedCount += 1;
      continue;
    }

    if (internalOptions?.onBeforeCaptureSlot) {
      await internalOptions.onBeforeCaptureSlot(slotIndex, slot);
    }

    const useRegions = slot.regions.length > 0 && meta.pageRasterAssetIds.length > 0
      ? slot.regions
      : undefined;

    const saved = meta.review || meta.intake;
    const candidate = saved && meta.questions.find(q => q.questionNo === slot.questionNo);
    if (saved && (!candidate || meta.intake?.notes?.[slot.questionNo]?.excluded ||
      (meta.review?.sequence && !meta.review.sequence.includes(slot.questionNo))))
      throw new ServiceError("原卷题号或收录范围已改变，请刷新批次", 409);
    const result = candidate ? await captureQuestionFromMaterial({
      materialId: batch.sourceMaterialId,
      materialRevision: createHash("sha256").update(batch.sourceMaterial.pagesJson).digest("hex"),
      questionNo: candidate.questionNo,
      subject: parsed.subject, level: parsed.level, createdBy,
      maxScore: parsed.maxScoreByQuestionNo?.[slot.questionNo],
      forceManualRegion: candidate.requiresManualCrop || candidate.hasLeakMarkers || !candidate.stemText.trim(),
    }, {
      useCropAsDiagram: likelyFigure(candidate),
      async commit(tx, questionId) {
        const labels = meta.intake?.suggestions?.[slot.questionNo]?.labels.filter(l =>
          Object.hasOwn(dimensions, l.dimension) && permittedIntakeText(JSON.stringify(l))) ?? [];
        if (!labels.length) return;
        const question = await tx.question.findUniqueOrThrow({ where: { id: questionId } });
        await tx.questionAnnotation.createMany({ data: labels.map(l => ({
          questionId, questionVersionId: question.currentVersionId, dimension: l.dimension,
          tag: l.tag, source: "ai", targetPart: l.part || null, evidence: l.evidence,
        })) });
      },
    }) : await captureQuestionFromMaterial({
      materialId: batch.sourceMaterialId,
      questionNo: slot.questionNo,
      forceManualRegion: slot.forceManualRegion,
      regions: useRegions,
      subject: parsed.subject,
      level: parsed.level,
      sectionTitle: slot.sectionTitle ?? undefined,
      maxScore: parsed.maxScoreByQuestionNo?.[slot.questionNo],
      sharedStemOverride: slot.sharedStemText,
      stemOverride: slot.forceManualRegion ? undefined : slot.stemText,
      optionsOverride: slot.options,
      answerOverride: slot.answerText,
      analysisOverride: slot.analysisText,
      diagramAssetIds: slot.diagramAssetIds,
      createdBy,
    });

    if (result.status === "needs_manual_region") {
      checkpoint.failedSlots[slot.questionNo] = {
        questionNo: slot.questionNo,
        reason: result.reason,
        draftId: result.draftId,
      };
      await prisma.paperIntakeBatch.update({
        where: { id: batchId },
        data: {
          status: "split_partial",
          splitCheckpointJson: JSON.stringify(checkpoint),
        },
      });
      continue;
    }

    checkpoint.completedSlots[slot.questionNo] = {
      questionNo: slot.questionNo,
      questionId: result.question.id,
      questionVersionId: result.version.id,
      appearanceId: result.appearance.id,
      sharedStemText: result.version.sharedStemText,
    };
    delete checkpoint.failedSlots[slot.questionNo];

    if (!result.deduplicated) {
      createdCount += 1;
    }
    if (isResuming) {
      resumedCount += 1;
    }

    const allDone = Object.keys(checkpoint.completedSlots).length === checkpoint.slotPlan.length
      && Object.keys(checkpoint.failedSlots).length === 0;
    await prisma.paperIntakeBatch.update({
      where: { id: batchId },
      data: {
        status: allDone ? "split_complete" : "split_partial",
        splitCheckpointJson: JSON.stringify(checkpoint),
      },
    });
  }

  const finalSummary = toCheckpointSummary(checkpoint);
  return {
    alreadySplit: false,
    createdCount,
    resumedCount,
    skippedCompletedCount,
    failedCount: Object.keys(checkpoint.failedSlots).length,
    questionIds: finalSummary.questionIds,
    ledger: await getPaperIntakeLedger(batchId),
  };
}

export interface BatchCorrectQuestionReceipt {
  questionId: string;
  status: "updated" | "conflict" | "error";
  versionId?: string;
  versionNumber?: number;
  error?: string;
}

export async function batchCorrectSplitQuestions(
  batchId: string,
  input: BatchCorrectSplitQuestionsInput,
): Promise<{
  receipts: BatchCorrectQuestionReceipt[];
  updatedCount: number;
  conflictCount: number;
  errorCount: number;
  ledger: PaperIntakeLedgerDto;
}> {
  const parsed = BatchCorrectSplitQuestionsInputSchema.parse(input);
  const batch = await prisma.paperIntakeBatch.findUnique({
    where: { id: batchId },
    select: { id: true, splitCheckpointJson: true },
  });
  if (!batch) {
    throw new ServiceError(`收卷批次不存在: ${batchId}`, 404);
  }

  const checkpoint = parseStoredCheckpoint(batch.splitCheckpointJson);
  const allowedQuestionIds = new Set(
    Object.values(checkpoint.completedSlots).map((s) => s.questionId),
  );

  const receipts: BatchCorrectQuestionReceipt[] = [];
  let checkpointDirty = false;

  for (const item of parsed.corrections) {
    if (!allowedQuestionIds.has(item.questionId)) {
      receipts.push({
        questionId: item.questionId,
        status: "error",
        error: "题目不属于本批次拆题产物",
      });
      continue;
    }

    try {
      const revised = await reviseQuestionVersion({
        questionId: item.questionId,
        expectedVersionId: item.expectedVersionId,
        changeKind: item.changeKind,
        stemText: item.stemText,
        sharedStemText: item.sharedStemText,
        options: item.options,
        answerText: item.answerText,
        analysisText: item.analysisText,
        changeNote: item.changeNote,
        createdBy: parsed.createdBy,
      });

      for (const slot of Object.values(checkpoint.completedSlots)) {
        if (slot.questionId === item.questionId) {
          slot.questionVersionId = revised.version.id;
          slot.sharedStemText = revised.version.sharedStemText;
          checkpointDirty = true;
        }
      }

      receipts.push({
        questionId: item.questionId,
        status: "updated",
        versionId: revised.version.id,
        versionNumber: revised.version.versionNumber,
      });
    } catch (error) {
      if (error instanceof ServiceError && error.status === 409) {
        receipts.push({ questionId: item.questionId, status: "conflict", error: error.message });
      } else if (error instanceof ServiceError || error instanceof StudentAnswerLeakError) {
        receipts.push({ questionId: item.questionId, status: "error", error: error.message });
      } else {
        receipts.push({
          questionId: item.questionId,
          status: "error",
          error: error instanceof Error ? error.message : "题目修订失败",
        });
      }
    }
  }

  if (checkpointDirty) {
    await prisma.paperIntakeBatch.update({
      where: { id: batchId },
      data: { splitCheckpointJson: JSON.stringify(checkpoint) },
    });
  }

  return {
    receipts,
    updatedCount: receipts.filter((r) => r.status === "updated").length,
    conflictCount: receipts.filter((r) => r.status === "conflict").length,
    errorCount: receipts.filter((r) => r.status === "error").length,
    ledger: await getPaperIntakeLedger(batchId),
  };
}



export { ALL_RECEIPT_STATUSES } from "./paper-intake-ledger";
