import { ResponseClassificationSchema, type QuestionSourceAppearanceDto, type ResponseClassification } from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { ServiceError } from "@/services/service-error";
import {
  visibleResponses,
  liveSession,
  mapAppearanceDto,
} from "./question-response-evidence";

export interface StudentQuestionSeenEntry {
  studentId: string;
  studentName: string;
  seenStatus: "seen" | "no_record";
  source: "response" | "usage_record" | null;
  lastClassification: ResponseClassification | null;
  occurredAt: string | null;
  sessionId: string | null;
  displayLabel: string;
}

export interface ShortlistItemDto {
  id: string;
  targetSessionId: string;
  questionId: string;
  pinnedVersionId: string | null;
  status: "shortlisted" | "removed";
  sortOrder: number;
  selectionReason: string | null;
  selectionSourceRef: string | null;
  createdAt: string;
  updatedAt: string;
}

function mapShortlistItemDto(row: {
  id: string;
  targetSessionId: string;
  questionId: string;
  pinnedVersionId: string | null;
  status: string;
  sortOrder: number;
  selectionReason: string | null;
  selectionSourceRef: string | null;
  createdAt: Date;
  updatedAt: Date;
}): ShortlistItemDto {
  return {
    id: row.id,
    targetSessionId: row.targetSessionId,
    questionId: row.questionId,
    pinnedVersionId: row.pinnedVersionId,
    status: row.status as "shortlisted" | "removed",
    sortOrder: row.sortOrder,
    selectionReason: row.selectionReason,
    selectionSourceRef: row.selectionSourceRef,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function computeQuestionSeenSummary(
  questionId: string,
  targetSession: { id: string; semesterId: string; classId: string | null },
  explicitStudentIds?: string[],
): Promise<StudentQuestionSeenEntry[]> {
  const targetStudents: Array<{ id: string; name: string }> = [];

  if (explicitStudentIds && explicitStudentIds.length > 0) {
    const rows = await prisma.student.findMany({
      where: { id: { in: explicitStudentIds } },
      select: { id: true, name: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    targetStudents.push(...rows);
  } else {
    const enrollments = await prisma.studentClassEnrollment.findMany({
      where: {
        semesterId: targetSession.semesterId,
        ...(targetSession.classId ? { classId: targetSession.classId } : {}),
        rosterStatus: "ACTIVE",
      },
      include: { student: { select: { id: true, name: true } } },
    });
    const seenIds = new Set<string>();
    for (const e of enrollments) {
      if (!seenIds.has(e.student.id)) {
        seenIds.add(e.student.id);
        targetStudents.push(e.student);
      }
    }
    targetStudents.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  if (targetStudents.length === 0) {
    return [];
  }

  const studentIds = targetStudents.map((s) => s.id);
  const [responses, usageRecords] = await Promise.all([
    prisma.studentQuestionResponse.findMany({
      where: { ...visibleResponses, questionId, studentId: { in: studentIds }, submissionStatus: "submitted" },
      select: { studentId: true, classification: true, occurredAt: true, sessionId: true },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
    }),
    prisma.questionUsageRecord.findMany({
      where: { questionId, session: liveSession },
      include: {
        session: {
          select: {
            id: true,
            classId: true,
            semesterId: true,
            attendances: {
              where: { studentId: { in: studentIds } },
              select: { studentId: true },
            },
            sessionMetrics: {
              where: { studentId: { in: studentIds } },
              select: { studentId: true },
            },
          },
        },
      },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
    }),
  ]);

  const latestResponseByStudent = new Map<string, (typeof responses)[number]>();
  for (const r of responses) {
    if (!latestResponseByStudent.has(r.studentId)) {
      latestResponseByStudent.set(r.studentId, r);
    }
  }

  const latestUsageByStudent = new Map<string, { occurredAt: string; sessionId: string | null }>();
  for (const usage of usageRecords) {
    if (!usage.session) continue;
    const touchedIds = new Set<string>([
      ...usage.session.attendances.map((a) => a.studentId),
      ...usage.session.sessionMetrics.map((m) => m.studentId),
    ]);
    for (const sid of touchedIds) {
      if (!latestUsageByStudent.has(sid)) {
        latestUsageByStudent.set(sid, { occurredAt: usage.occurredAt, sessionId: usage.sessionId });
      }
    }
  }

  return targetStudents.map((student) => {
    const resp = latestResponseByStudent.get(student.id);
    if (resp) {
      return {
        studentId: student.id,
        studentName: student.name,
        seenStatus: "seen" as const,
        source: "response" as const,
        lastClassification: ResponseClassificationSchema.parse(resp.classification),
        occurredAt: resp.occurredAt,
        sessionId: resp.sessionId,
        displayLabel: "已查到作答记录",
      };
    }

    const usage = latestUsageByStudent.get(student.id);
    if (usage) {
      return {
        studentId: student.id,
        studentName: student.name,
        seenStatus: "seen" as const,
        source: "usage_record" as const,
        lastClassification: null,
        occurredAt: usage.occurredAt,
        sessionId: usage.sessionId,
        displayLabel: "已查到课堂使用记录",
      };
    }

    return {
      studentId: student.id,
      studentName: student.name,
      seenStatus: "no_record" as const,
      source: null,
      lastClassification: null,
      occurredAt: null,
      sessionId: null,
      displayLabel: "未查到记录",
    };
  });
}

export async function shortlistQuestionForSession(input: {
  targetSessionId: string;
  questionId: string;
  pinnedVersionId?: string | null;
  selectionReason?: string | null;
  selectionSourceRef?: string | null;
  studentIds?: string[];
}): Promise<{
  item: ShortlistItemDto;
  seenSummary: StudentQuestionSeenEntry[];
  actualUsageCount: number;
}> {
  if (input.selectionSourceRef) {
    // A selection can justify a new practice question that was not in the report.
    const { resolveReportSelectionSnapshot } = await import("./question-matrix-service");
    await resolveReportSelectionSnapshot(input.selectionSourceRef);
  }
  const [session, question] = await Promise.all([
    prisma.classSession.findUnique({
      where: { id: input.targetSessionId, ...liveSession },
      select: { id: true, semesterId: true, classId: true },
    }),
    prisma.question.findUnique({
      where: { id: input.questionId },
      select: { id: true, currentVersionId: true },
    }),
  ]);

  if (!session) {
    throw new ServiceError(`目标课次不存在: ${input.targetSessionId}`, 404);
  }
  if (!question) {
    throw new ServiceError(`题目不存在: ${input.questionId}`, 404);
  }

  const pinnedVersionId = input.pinnedVersionId ?? question.currentVersionId ?? null;
  if (pinnedVersionId) {
    const version = await prisma.questionVersion.findUnique({
      where: { id: pinnedVersionId },
      select: { id: true, questionId: true },
    });
    if (!version || version.questionId !== question.id) {
      throw new ServiceError("指定版本不存在或不属于该题目", 400);
    }
  }

  const upserted = await prisma.$transaction(async (tx) => {
    const existing = await tx.lessonQuestionShortlistItem.findUnique({
      where: {
        targetSessionId_questionId: {
          targetSessionId: session.id,
          questionId: question.id,
        },
      },
      select: { id: true, status: true, sortOrder: true },
    });

    let nextSortOrder: number;
    if (existing && existing.status === "shortlisted" && existing.sortOrder > 0) {
      nextSortOrder = existing.sortOrder;
    } else {
      const agg = await tx.lessonQuestionShortlistItem.aggregate({
        where: { targetSessionId: session.id, status: "shortlisted" },
        _max: { sortOrder: true },
      });
      nextSortOrder = (agg._max.sortOrder ?? 0) + 1;
    }

    return tx.lessonQuestionShortlistItem.upsert({
      where: {
        targetSessionId_questionId: {
          targetSessionId: session.id,
          questionId: question.id,
        },
      },
      create: {
        targetSessionId: session.id,
        questionId: question.id,
        pinnedVersionId,
        status: "shortlisted",
        sortOrder: nextSortOrder,
        selectionReason: input.selectionReason ?? null,
        selectionSourceRef: input.selectionSourceRef ?? null,
      },
      update: {
        pinnedVersionId,
        status: "shortlisted",
        sortOrder: nextSortOrder,
        selectionReason: input.selectionReason ?? null,
        selectionSourceRef: input.selectionSourceRef ?? null,
      },
    });
  });

  const [seenSummary, actualUsageCount] = await Promise.all([
    computeQuestionSeenSummary(question.id, session, input.studentIds),
    prisma.questionUsageRecord.count({ where: { questionId: question.id } }),
  ]);

  return {
    item: mapShortlistItemDto(upserted),
    seenSummary,
    actualUsageCount,
  };
}

export interface SessionQuestionShortlistEntry {
  item: ShortlistItemDto;
  question: {
    id: string;
    subject: string;
    level: string;
    currentVersionId: string | null;
    stemText: string | null;
    appearances: QuestionSourceAppearanceDto[];
  };
  seenSummary: StudentQuestionSeenEntry[];
  actualUsageCount: number;
}

export interface SessionQuestionShortlistView {
  targetSessionId: string;
  items: SessionQuestionShortlistEntry[];
}

export async function getSessionQuestionShortlist(targetSessionId: string): Promise<SessionQuestionShortlistView> {
  const session = await prisma.classSession.findUnique({
    where: { id: targetSessionId, ...liveSession },
    select: { id: true, semesterId: true, classId: true },
  });
  if (!session) {
    throw new ServiceError(`目标课次不存在: ${targetSessionId}`, 404);
  }

  const rows = await prisma.lessonQuestionShortlistItem.findMany({
    where: { targetSessionId, status: "shortlisted" },
    include: {
      question: {
        include: {
          versions: { orderBy: { versionNumber: "asc" } },
          appearances: { include: { material: true }, orderBy: { createdAt: "asc" } },
          _count: { select: { usageRecords: true } },
        },
      },
    },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });

  const items = await Promise.all(
    rows.map(async (row) => {
      const targetVersion = (row.pinnedVersionId
        ? row.question.versions.find((v) => v.id === row.pinnedVersionId)
        : null)
        ?? (row.question.currentVersionId
          ? row.question.versions.find((v) => v.id === row.question.currentVersionId)
          : null)
        ?? row.question.versions.at(-1)
        ?? null;

      const seenSummary = await computeQuestionSeenSummary(row.questionId, session);
      return {
        item: mapShortlistItemDto(row),
        question: {
          id: row.question.id,
          subject: row.question.subject,
          level: row.question.level,
          currentVersionId: row.question.currentVersionId,
          stemText: targetVersion?.stemText ?? null,
          appearances: row.question.appearances.map(mapAppearanceDto),
        },
        seenSummary,
        actualUsageCount: row.question._count.usageRecords,
      };
    }),
  );

  return { targetSessionId, items };
}

export async function removeShortlistedQuestion(input: {
  targetSessionId: string;
  questionId: string;
}): Promise<ShortlistItemDto> {
  const existing = await prisma.lessonQuestionShortlistItem.findUnique({
    where: {
      targetSessionId_questionId: {
        targetSessionId: input.targetSessionId,
        questionId: input.questionId,
      },
    },
  });
  if (!existing) {
    throw new ServiceError("备选清单中未找到该题目", 404);
  }

  const updated = await prisma.lessonQuestionShortlistItem.update({
    where: { id: existing.id },
    data: { status: "removed" },
  });

  return mapShortlistItemDto(updated);
}

export async function reorderSessionShortlist(input: {
  targetSessionId: string;
  orderedQuestionIds: string[];
}): Promise<SessionQuestionShortlistView> {
  const session = await prisma.classSession.findUnique({
    where: { id: input.targetSessionId, ...liveSession },
    select: { id: true },
  });
  if (!session) {
    throw new ServiceError(`目标课次不存在: ${input.targetSessionId}`, 404);
  }

  const orderedIds = input.orderedQuestionIds.map((qId) => qId.trim()).filter(Boolean);
  if (orderedIds.length !== input.orderedQuestionIds.length || new Set(orderedIds).size !== orderedIds.length) {
    throw new ServiceError("排序题目列表包含空值或重复题目 ID", 400);
  }

  await prisma.$transaction(async (tx) => {
    const activeItems = await tx.lessonQuestionShortlistItem.findMany({
      where: { targetSessionId: session.id, status: "shortlisted" },
      select: { id: true, questionId: true },
    });
    const activeByQuestionId = new Map(activeItems.map((item) => [item.questionId, item.id]));
    if (
      activeByQuestionId.size !== orderedIds.length
      || orderedIds.some((qId) => !activeByQuestionId.has(qId))
    ) {
      throw new ServiceError("排序题目列表与当前备选清单有效题目不一致，请刷新后重试", 409);
    }

    for (let idx = 0; idx < orderedIds.length; idx += 1) {
      const itemId = activeByQuestionId.get(orderedIds[idx]!)!;
      await tx.lessonQuestionShortlistItem.update({
        where: { id: itemId },
        data: { sortOrder: idx + 1 },
      });
    }
  });

  return getSessionQuestionShortlist(session.id);
}

export async function replaceShortlistedQuestion(input: {
  targetSessionId: string;
  removeQuestionId: string;
  newQuestionId: string;
  pinnedVersionId?: string | null;
  selectionReason?: string | null;
  selectionSourceRef?: string | null;
}): Promise<SessionQuestionShortlistView & {
  replaced: {
    removeQuestionId: string;
    newQuestionId: string;
    sortOrder: number;
  };
}> {
  if (input.removeQuestionId === input.newQuestionId) {
    throw new ServiceError("替换后的题目不能与原题目相同", 400);
  }
  if (input.selectionSourceRef) {
    const { resolveReportSelectionSnapshot } = await import("./question-matrix-service");
    await resolveReportSelectionSnapshot(input.selectionSourceRef);
  }

  const [session, newQuestion] = await Promise.all([
    prisma.classSession.findUnique({
      where: { id: input.targetSessionId, ...liveSession },
      select: { id: true },
    }),
    prisma.question.findUnique({
      where: { id: input.newQuestionId },
      select: { id: true, currentVersionId: true },
    }),
  ]);
  if (!session) {
    throw new ServiceError(`目标课次不存在: ${input.targetSessionId}`, 404);
  }
  if (!newQuestion) {
    throw new ServiceError(`题目不存在: ${input.newQuestionId}`, 404);
  }

  const pinnedVersionId = input.pinnedVersionId ?? newQuestion.currentVersionId ?? null;
  if (pinnedVersionId) {
    const version = await prisma.questionVersion.findUnique({
      where: { id: pinnedVersionId },
      select: { id: true, questionId: true },
    });
    if (!version || version.questionId !== newQuestion.id) {
      throw new ServiceError("指定版本不存在或不属于该题目", 400);
    }
  }

  const assignedSortOrder = await prisma.$transaction(async (tx) => {
    const removeItem = await tx.lessonQuestionShortlistItem.findUnique({
      where: {
        targetSessionId_questionId: {
          targetSessionId: session.id,
          questionId: input.removeQuestionId,
        },
      },
    });
    if (!removeItem || removeItem.status !== "shortlisted") {
      throw new ServiceError("备选清单中未找到待替换的有效题目", 404);
    }

    const existingNew = await tx.lessonQuestionShortlistItem.findUnique({
      where: {
        targetSessionId_questionId: {
          targetSessionId: session.id,
          questionId: newQuestion.id,
        },
      },
      select: { id: true, status: true },
    });
    if (existingNew && existingNew.status === "shortlisted") {
      throw new ServiceError("目标替换题目已在当前备选清单中", 409);
    }

    let targetSortOrder = removeItem.sortOrder;
    if (targetSortOrder <= 0) {
      const orderedActive = await tx.lessonQuestionShortlistItem.findMany({
        where: { targetSessionId: session.id, status: "shortlisted" },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      });
      const idx = orderedActive.findIndex((item) => item.id === removeItem.id);
      targetSortOrder = idx >= 0 ? idx + 1 : 1;
    }

    const removed = await tx.lessonQuestionShortlistItem.updateMany({
      where: { id: removeItem.id, status: "shortlisted" },
      data: { status: "removed" },
    });
    if (removed.count !== 1) {
      throw new ServiceError("原备选题目状态已变化，请刷新后重试", 409);
    }

    await tx.lessonQuestionShortlistItem.upsert({
      where: {
        targetSessionId_questionId: {
          targetSessionId: session.id,
          questionId: newQuestion.id,
        },
      },
      create: {
        targetSessionId: session.id,
        questionId: newQuestion.id,
        pinnedVersionId,
        status: "shortlisted",
        sortOrder: targetSortOrder,
        selectionReason: input.selectionReason ?? null,
        selectionSourceRef: input.selectionSourceRef ?? null,
      },
      update: {
        pinnedVersionId,
        status: "shortlisted",
        sortOrder: targetSortOrder,
        selectionReason: input.selectionReason ?? null,
        selectionSourceRef: input.selectionSourceRef ?? null,
      },
    });

    return targetSortOrder;
  });

  const updated = await getSessionQuestionShortlist(session.id);
  return {
    ...updated,
    replaced: {
      removeQuestionId: input.removeQuestionId,
      newQuestionId: newQuestion.id,
      sortOrder: assignedSortOrder,
    },
  };
}
