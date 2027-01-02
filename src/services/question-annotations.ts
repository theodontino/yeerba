import { mapAnnotationDto as toQuestionAnnotationDto } from "@/lib/question-bank/version-view";
import { AnnotationSourceSchema, type AnnotationSource, type QuestionAnnotationDto } from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { ServiceError } from "./service-error";

const VERSION_BOUND_ANNOTATION_DIMENSIONS = new Set([
  "exam_pattern","solution_method","response_format","integration","difficulty",
  "prerequisite_check",
  "image_semantics",
  "prerequisite_knowledge",
]);

export interface AddQuestionAnnotationInput {
  questionId: string;
  questionVersionId?: string | null;
  dimension: string;
  tag: string;
  description?: string | null;
  evidence?: string | null;
  targetPart?: string | null;
  source: AnnotationSource;
  supersedesId?: string | null;
}

export async function addQuestionAnnotation(input: AddQuestionAnnotationInput): Promise<QuestionAnnotationDto> {
  const source = AnnotationSourceSchema.parse(input.source);
  const dimension = input.dimension.trim();
  const tag = input.tag.trim();
  if (!dimension || !tag) {
    throw new ServiceError("标注维度和标签不能为空", 400);
  }
  const created = await prisma.$transaction(async (tx) => {
    const question = await tx.question.findUnique({
      where: { id: input.questionId },
      select: { id: true, currentVersionId: true },
    });
    if (!question) throw new ServiceError(`题目不存在: ${input.questionId}`, 404);

    let resolvedVersionId: string | null;
    if (input.questionVersionId !== undefined) {
      if (input.questionVersionId) {
        const version = await tx.questionVersion.findFirst({
          where: { id: input.questionVersionId, questionId: input.questionId },
          select: { id: true },
        });
        if (!version) {
          throw new ServiceError("目标题目版本不存在或不属于该题目", 400);
        }
        resolvedVersionId = version.id;
      } else {
        resolvedVersionId = null;
      }
    } else {
      resolvedVersionId = VERSION_BOUND_ANNOTATION_DIMENSIONS.has(dimension)
        ? (question.currentVersionId ?? null)
        : null;
    }

    if (input.supersedesId) {
      const target = await tx.questionAnnotation.findUnique({ where: { id: input.supersedesId } });
      if (!target || target.questionId !== input.questionId) {
        throw new ServiceError(`要替代的标注不存在: ${input.supersedesId}`, 404);
      }
      if (target.source === "teacher" && source !== "teacher") {
        throw new ServiceError("非教师来源不得替代或停用教师已确认标注", 403);
      }
      await tx.questionAnnotation.update({ where: { id: input.supersedesId }, data: { isActive: false } });
    }
    return tx.questionAnnotation.create({
      data: {
        questionId: input.questionId,
        questionVersionId: resolvedVersionId,
        dimension,
        tag,
        description: input.description?.trim() || null,
        evidence: input.evidence?.trim() || null,
        targetPart: input.targetPart?.trim() || null,
        source,
        supersedesId: input.supersedesId ?? null,
        isActive: true,
      },
    });
  });
  return toQuestionAnnotationDto(created);
}

export interface BatchAnnotateQuestionItemInput {
  questionId: string;
  questionVersionId?: string | null;
  dimension: string;
  tag: string;
  description?: string | null;
  evidence?: string | null;
  targetPart?: string | null;
  source?: "ai";
}

export interface BatchAnnotateQuestionReceipt {
  questionId: string;
  status: "created" | "skipped_existing" | "skipped_teacher_locked";
  annotationId?: string;
}

export interface BatchAnnotateQuestionsResult {
  receipts: BatchAnnotateQuestionReceipt[];
  summary: {
    total: number;
    createdCount: number;
    skippedExistingCount: number;
    skippedTeacherLockedCount: number;
  };
}

function normalizeAnnotationKey(value: string): string {
  return value.trim().normalize("NFKC");
}

export async function batchAnnotateQuestions(
  items: BatchAnnotateQuestionItemInput[],
): Promise<BatchAnnotateQuestionsResult> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ServiceError("批量标注列表不能为空", 400);
  }
  for (const item of items) {
    if (item.source !== undefined && item.source !== "ai") {
      throw new ServiceError("批量候选标注仅支持 source: ai", 400);
    }
    if (!item.dimension?.trim() || !item.tag?.trim()) {
      throw new ServiceError("标注维度和标签不能为空", 400);
    }
  }

  const receipts = await prisma.$transaction(async (tx) => {
    const uniqueQuestionIds = Array.from(new Set(items.map((item) => item.questionId)));
    const foundQuestions = await tx.question.findMany({
      where: { id: { in: uniqueQuestionIds } },
      select: { id: true, currentVersionId: true },
    });
    const currentVersionByQuestion = new Map(foundQuestions.map((q) => [q.id, q.currentVersionId ?? null]));
    for (const qid of uniqueQuestionIds) {
      if (!currentVersionByQuestion.has(qid)) {
        throw new ServiceError(`题目不存在: ${qid}`, 404);
      }
    }

    const explicitVersionIds = Array.from(
      new Set(
        items
          .map((item) => item.questionVersionId)
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0),
      ),
    );
    const versionOwnerById = new Map<string, string>();
    if (explicitVersionIds.length > 0) {
      const versionRows = await tx.questionVersion.findMany({
        where: { id: { in: explicitVersionIds } },
        select: { id: true, questionId: true },
      });
      for (const vr of versionRows) {
        versionOwnerById.set(vr.id, vr.questionId);
      }
      for (const item of items) {
        if (item.questionVersionId && versionOwnerById.get(item.questionVersionId) !== item.questionId) {
          throw new ServiceError("目标题目版本不存在或不属于该题目", 400);
        }
      }
    }

    const activeRows = await tx.questionAnnotation.findMany({
      where: { questionId: { in: uniqueQuestionIds }, isActive: true },
      orderBy: { createdAt: "asc" },
    });
    const byQuestion = new Map<string, typeof activeRows>();
    for (const row of activeRows) {
      const list = byQuestion.get(row.questionId) ?? [];
      list.push(row);
      byQuestion.set(row.questionId, list);
    }

    const results: BatchAnnotateQuestionReceipt[] = [];
    for (const item of items) {
      const dim = item.dimension.trim();
      const tag = item.tag.trim();
      const normDim = normalizeAnnotationKey(dim);
      const normTag = normalizeAnnotationKey(tag);
      const normEvidence = item.evidence != null && item.evidence.trim() !== "" ? item.evidence.trim() : null;
      const normDescription = item.description != null && item.description.trim() !== "" ? item.description.trim() : null;
      const normTargetPart = item.targetPart != null && item.targetPart.trim() !== "" ? item.targetPart.trim() : null;
      const resolvedVersionId = item.questionVersionId !== undefined
        ? (item.questionVersionId || null)
        : (VERSION_BOUND_ANNOTATION_DIMENSIONS.has(dim)
          ? (currentVersionByQuestion.get(item.questionId) ?? null)
          : null);

      const currentActive = byQuestion.get(item.questionId) ?? [];
      const teacherLocked = currentActive.find(
        (row) =>
          row.source === "teacher"
          && normalizeAnnotationKey(row.dimension) === normDim
          && normalizeAnnotationKey(row.tag) === normTag
          && (resolvedVersionId === null || row.questionVersionId === null || row.questionVersionId === resolvedVersionId)
          && (dim !== "image_semantics" || (row.targetPart ?? null) === normTargetPart),
      );
      if (teacherLocked) {
        results.push({
          questionId: item.questionId,
          status: "skipped_teacher_locked",
          annotationId: teacherLocked.id,
        });
        continue;
      }

      const existingAi = currentActive.find(
        (row) =>
          row.source === "ai"
          && normalizeAnnotationKey(row.dimension) === normDim
          && normalizeAnnotationKey(row.tag) === normTag
          && (row.questionVersionId ?? null) === resolvedVersionId
          && (dim !== "image_semantics" || (row.targetPart ?? null) === normTargetPart)
          && (row.evidence != null && row.evidence.trim() !== "" ? row.evidence.trim() : null) === normEvidence,
      );
      if (existingAi) {
        results.push({
          questionId: item.questionId,
          status: "skipped_existing",
          annotationId: existingAi.id,
        });
        continue;
      }

      const created = await tx.questionAnnotation.create({
        data: {
          questionId: item.questionId,
          questionVersionId: resolvedVersionId,
          dimension: dim,
          tag,
          description: normDescription,
          evidence: normEvidence,
          targetPart: normTargetPart,
          source: "ai",
          supersedesId: null,
          isActive: true,
        },
      });
      currentActive.push(created);
      byQuestion.set(item.questionId, currentActive);
      results.push({
        questionId: item.questionId,
        status: "created",
        annotationId: created.id,
      });
    }
    return results;
  });

  return {
    receipts,
    summary: {
      total: receipts.length,
      createdCount: receipts.filter((r) => r.status === "created").length,
      skippedExistingCount: receipts.filter((r) => r.status === "skipped_existing").length,
      skippedTeacherLockedCount: receipts.filter((r) => r.status === "skipped_teacher_locked").length,
    },
  };
}

export interface ConfirmQuestionAnnotationInput {
  annotationId: string;
  teacherTag?: string;
  teacherDescription?: string | null;
  teacherEvidence?: string | null;
  teacherTargetPart?: string | null;
}

export async function confirmQuestionAnnotation(input: ConfirmQuestionAnnotationInput): Promise<{
  annotation: QuestionAnnotationDto;
  superseded: QuestionAnnotationDto;
}> {
  return prisma.$transaction(async (tx) => {
    const old = await tx.questionAnnotation.findUnique({ where: { id: input.annotationId } });
    if (!old) {
      throw new ServiceError(`标注不存在: ${input.annotationId}`, 404);
    }
    const supersededChild = await tx.questionAnnotation.findFirst({
      where: { supersedesId: old.id },
      select: { id: true },
    });
    if (!old.isActive || supersededChild) {
      throw new ServiceError("该标注已被替代或已失效，请刷新后操作", 409);
    }

    const nextTag = input.teacherTag !== undefined ? input.teacherTag.trim() : old.tag;
    if (!nextTag) {
      throw new ServiceError("确认后的标签不能为空", 400);
    }
    const nextDescription = input.teacherDescription !== undefined
      ? (input.teacherDescription?.trim() || null)
      : old.description;
    const nextEvidence = input.teacherEvidence !== undefined
      ? (input.teacherEvidence?.trim() || null)
      : old.evidence;
    const nextTargetPart = input.teacherTargetPart !== undefined
      ? (input.teacherTargetPart?.trim() || null)
      : old.targetPart;

    if (
      old.source === "teacher"
      && nextTag === old.tag
      && nextDescription === old.description
      && nextEvidence === old.evidence
      && nextTargetPart === old.targetPart
    ) {
      throw new ServiceError("该标注已是教师确认版本且内容未变化", 409);
    }

    const updated = await tx.questionAnnotation.updateMany({
      where: { id: old.id, isActive: true },
      data: { isActive: false },
    });
    if (updated.count !== 1) {
      throw new ServiceError("标注状态已变化，请重新读取", 409);
    }

    let resolvedVersionId = old.questionVersionId ?? null;
    if (!resolvedVersionId && VERSION_BOUND_ANNOTATION_DIMENSIONS.has(old.dimension)) {
      const question = await tx.question.findUnique({
        where: { id: old.questionId },
        select: { currentVersionId: true },
      });
      resolvedVersionId = question?.currentVersionId ?? null;
    }

    const created = await tx.questionAnnotation.create({
      data: {
        questionId: old.questionId,
        questionVersionId: resolvedVersionId,
        dimension: old.dimension,
        tag: nextTag,
        description: nextDescription,
        evidence: nextEvidence,
        targetPart: nextTargetPart,
        source: "teacher",
        supersedesId: old.id,
        isActive: true,
      },
    });

    return {
      annotation: toQuestionAnnotationDto(created),
      superseded: toQuestionAnnotationDto({ ...old, isActive: false }),
    };
  });
}

export interface ListQuestionAnnotationsInput {
  questionId: string;
  dimension?: string;
  source?: AnnotationSource;
  activeOnly?: boolean;
}

export async function listQuestionAnnotations(input: ListQuestionAnnotationsInput): Promise<{
  questionId: string;
  annotations: QuestionAnnotationDto[];
}> {
  const source = input.source !== undefined ? AnnotationSourceSchema.parse(input.source) : undefined;
  const question = await prisma.question.findUnique({
    where: { id: input.questionId },
    select: { id: true },
  });
  if (!question) {
    throw new ServiceError(`题目不存在: ${input.questionId}`, 404);
  }
  const rows = await prisma.questionAnnotation.findMany({
    where: {
      questionId: input.questionId,
      ...(input.dimension?.trim() ? { dimension: input.dimension.trim() } : {}),
      ...(source ? { source } : {}),
      ...(input.activeOnly !== false ? { isActive: true } : {}),
    },
    orderBy: { createdAt: "asc" },
  });
  return {
    questionId: input.questionId,
    annotations: rows.map(toQuestionAnnotationDto),
  };
}
