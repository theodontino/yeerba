import { createHash } from "node:crypto";
import { type Prisma } from "@/generated/prisma/client";
import { z } from "zod";
import {
  AssistLevelSchema,
  OutcomeSchema,
  PromptEntrySchema,
  ResponseClassificationSchema,
  SubmissionStatusSchema,
  type ResponseClassification,
} from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { deriveResponseClassification, normalizeAssistLevel } from "@/lib/question-bank/classification";
import { storeQuestionAsset } from "@/services/question-asset-storage";
import { ServiceError } from "@/services/service-error";

const nonEmptyString = z.string().trim().min(1).max(200);

const recordItemSchema = z.object({
  idempotencyKey: nonEmptyString,
  questionId: nonEmptyString,
  questionVersionId: nonEmptyString.nullable().optional(),
  sourceAppearanceId: nonEmptyString.nullable().optional(),
  studentId: nonEmptyString,
  semesterId: nonEmptyString.nullable().optional(),
  classId: nonEmptyString.nullable().optional(),
  sessionId: nonEmptyString.nullable().optional(),
  occurredAt: z.string().trim().min(1).max(64),
  submissionStatus: SubmissionStatusSchema,
  assistLevel: AssistLevelSchema.default("unknown"),
  outcome: OutcomeSchema.default("ungraded"),
  initialAnswerText: z.string().max(10_000).nullable().optional(),
  initialImageAssetId: nonEmptyString.nullable().optional(),
  initialImageBuffer: z.custom<Uint8Array>((val) => val instanceof Uint8Array, "Expected binary buffer").optional(),
  initialImageMimeType: z.string().trim().min(1).max(120).optional(),
  initialLocator: z.unknown().optional(),
  prompts: z.array(PromptEntrySchema).default([]),
  revisedAnswerText: z.string().max(10_000).nullable().optional(),
  revisedImageAssetId: nonEmptyString.nullable().optional(),
  revisedImageBuffer: z.custom<Uint8Array>((val) => val instanceof Uint8Array, "Expected binary buffer").optional(),
  revisedImageMimeType: z.string().trim().min(1).max(120).optional(),
  score: z.number().finite().nullable().optional(),
  maxScore: z.number().finite().nonnegative().nullable().optional(),
  aiDiagnosis: z.unknown().optional(),
  teacherComment: z.string().max(10_000).nullable().optional(),
});

export type RecordQuestionResponseInput = z.input<typeof recordItemSchema>;

export interface RecordQuestionResponseReceipt {
  idempotencyKey: string;
  status: "created" | "deduplicated" | "conflict" | "error";
  responseId?: string;
  classification?: ResponseClassification;
  questionVersionId?: string;
  error?: string;
}

function serializeOptionalJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return JSON.stringify({ rawText: trimmed });
    }
  }
  return JSON.stringify(value);
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof ServiceError) return error.message;
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
  }

  return "作答记录写入失败";
}

async function resolveResponseImageAssetId(
  explicitAssetId: string | null | undefined,
  buffer: Uint8Array | undefined,
  mimeType: string | undefined,
): Promise<string | null> {
  if (explicitAssetId) {
    const found = await prisma.questionAsset.findUnique({
      where: { id: explicitAssetId },
      select: { id: true },
    });
    if (!found) {
      throw new ServiceError(`作答图片资产不存在: ${explicitAssetId}`, 404);
    }
    return found.id;
  }
  if (buffer && buffer.byteLength > 0) {
    const asset = await storeQuestionAsset(
      Buffer.from(buffer),
      "response_crop",
      mimeType ?? "image/png",
    );
    return asset.id;
  }
  return null;
}

type ParsedResponse = z.output<typeof recordItemSchema>;

function canonical(value: unknown): unknown {
  if (value instanceof Uint8Array) return { sha256: createHash("sha256").update(value).digest("hex") };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function responseHash(item: ParsedResponse) {
  const fields = Object.fromEntries(Object.entries(item).filter(([, value]) => value != null));
  fields.assistLevel = normalizeAssistLevel(item.assistLevel, item.prompts);
  return createHash("sha256").update(JSON.stringify(canonical(fields))).digest("hex");
}

async function replay(idempotencyKey: string, hash: string): Promise<RecordQuestionResponseReceipt | null> {
  const row = await prisma.studentQuestionResponse.findUnique({
    where: { idempotencyKey }, select: { id: true, requestHash: true, classification: true, questionVersionId: true },
  });
  if (!row) return null;
  if (!row.requestHash || row.requestHash !== hash) {
    return { idempotencyKey, status: "conflict", error: row.requestHash ? "幂等键已用于不同作答" : "历史请求内容无法核验，请先核对原记录" };
  }
  return { idempotencyKey, status: "deduplicated", responseId: row.id,
    questionVersionId: row.questionVersionId, classification: ResponseClassificationSchema.parse(row.classification) };
}

async function responseScope(tx: Prisma.TransactionClient, item: ParsedResponse) {
  const { studentId, sessionId } = item;
  const session = sessionId ? await tx.classSession.findUnique({
    where: { id: sessionId }, select: { classId: true, semesterId: true, semester: { select: { deletedAt: true } } },
  }) : null;
  if (sessionId && (!session || session.semester.deletedAt)) throw new ServiceError("课次不存在或已回收", 404);
  if (session && item.classId && item.classId !== session.classId) throw new ServiceError("课次和班级不一致", 409);
  const classId = session?.classId ?? item.classId ?? null;
  const classroom = classId ? await tx.class.findFirst({
    where: { id: classId, deletedAt: null, semester: { deletedAt: null } }, select: { semesterId: true },
  }) : null;
  if (classId && !classroom) throw new ServiceError("班级或学期不存在或已回收", 404);
  const semesterId = session?.semesterId ?? classroom?.semesterId ?? item.semesterId;
  if (!semesterId) return null; // Standalone practice has no class attribution.
  if ((item.semesterId && item.semesterId !== semesterId) || (classroom && classroom.semesterId !== semesterId)) {
    throw new ServiceError("学期与班级或课次不一致", 409);
  }
  const enrollment = await tx.studentClassEnrollment.findFirst({
    where: { studentId, semesterId, classId: classId ?? undefined, semester: { deletedAt: null },
      class: { semesterId, deletedAt: null } },
  });
  // Transferred students may still have an authoritative record in the earlier session.
  if (!enrollment && !(sessionId && classId && (
    await tx.attendance.count({ where: { studentId, sessionId, present: true } }) ||
    await tx.sessionMetric.count({ where: { studentId, sessionId } })
  ))) throw new ServiceError("学生不属于指定学期和班级，且无该课次历史记录", 409);
  return classId ?? (session ? null : enrollment?.classId ?? null);
}

export async function recordQuestionResponses(
  items: RecordQuestionResponseInput[],
): Promise<RecordQuestionResponseReceipt[]> {
  const receipts: RecordQuestionResponseReceipt[] = [];

  for (const rawItem of items) {
    const fallbackKey = typeof rawItem?.idempotencyKey === "string"
      ? rawItem.idempotencyKey.trim()
      : "";

    let hash = "";
    try {
      const parsed = recordItemSchema.parse(rawItem);
      hash = responseHash(parsed);
      const prior = await replay(parsed.idempotencyKey, hash);
      if (prior) { receipts.push(prior); continue; }
      if (parsed.submissionStatus !== "submitted" && (parsed.outcome !== "ungraded" || parsed.score != null ||
        parsed.initialAnswerText || parsed.revisedAnswerText || parsed.initialImageAssetId || parsed.initialImageBuffer ||
        parsed.revisedImageAssetId || parsed.revisedImageBuffer || parsed.prompts.length || parsed.assistLevel !== "unknown")) {
        throw new ServiceError("未交或未布置的记录不能包含作答、提示或成绩", 400);
      }
      const question = await prisma.question.findUnique({
        where: { id: parsed.questionId },
        select: { id: true, currentVersionId: true },
      });
      if (!question) {
        throw new ServiceError(`题目不存在: ${parsed.questionId}`, 404);
      }

      const targetVersionId = parsed.questionVersionId ?? question.currentVersionId;
      if (!targetVersionId) {
        throw new ServiceError("题目缺少当前版本，无法记录作答", 409);
      }
      const version = await prisma.questionVersion.findUnique({
        where: { id: targetVersionId },
        select: { id: true, questionId: true },
      });
      if (!version || version.questionId !== question.id) {
        throw new ServiceError("目标题目版本不存在或不属于该题目", 400);
      }

      const student = await prisma.student.findUnique({
        where: { id: parsed.studentId },
        select: { id: true },
      });
      if (!student) {
        throw new ServiceError(`学生不存在: ${parsed.studentId}`, 404);
      }

      if (parsed.sourceAppearanceId) {
        const appearance = await prisma.questionSourceAppearance.findUnique({
          where: { id: parsed.sourceAppearanceId },
          select: { id: true, questionId: true },
        });
        if (!appearance || appearance.questionId !== question.id) {
          throw new ServiceError("出处定位不存在或不属于该题目", 400);
        }
      }

      const initialImageAssetId = await resolveResponseImageAssetId(
        parsed.initialImageAssetId,
        parsed.initialImageBuffer,
        parsed.initialImageMimeType,
      );
      const revisedImageAssetId = await resolveResponseImageAssetId(
        parsed.revisedImageAssetId,
        parsed.revisedImageBuffer,
        parsed.revisedImageMimeType,
      );

      const effectiveAssistLevel = normalizeAssistLevel(parsed.assistLevel, parsed.prompts);
      const classification = deriveResponseClassification({
        submissionStatus: parsed.submissionStatus,
        assistLevel: effectiveAssistLevel,
        outcome: parsed.outcome,
      });

      const created = await prisma.$transaction(async tx => {
        const resolvedClassId = await responseScope(tx, parsed);
        return tx.studentQuestionResponse.create({
          data: {
            requestHash: hash,
            idempotencyKey: parsed.idempotencyKey,
            questionId: question.id,
            questionVersionId: version.id,
            sourceAppearanceId: parsed.sourceAppearanceId ?? null,
            studentId: student.id,
            classId: resolvedClassId,
            sessionId: parsed.sessionId ?? null,
            occurredAt: parsed.occurredAt,
            submissionStatus: parsed.submissionStatus,
            assistLevel: effectiveAssistLevel,
            outcome: parsed.outcome,
            classification,
            initialAnswerText: parsed.initialAnswerText ?? null,
            initialImageAssetId,
            initialLocatorJson: serializeOptionalJson(parsed.initialLocator),
            promptsJson: JSON.stringify(parsed.prompts),
            revisedAnswerText: parsed.revisedAnswerText ?? null,
            revisedImageAssetId,
            score: parsed.score ?? null,
            maxScore: parsed.maxScore ?? null,
            aiDiagnosisJson: serializeOptionalJson(parsed.aiDiagnosis),
            teacherComment: parsed.teacherComment ?? null,
          },
          select: { id: true, classification: true, questionVersionId: true },
        });
      });

      receipts.push({
        idempotencyKey: parsed.idempotencyKey,
        status: "created",
        responseId: created.id,
        classification: ResponseClassificationSchema.parse(created.classification),
        questionVersionId: created.questionVersionId,
      });
    } catch (error) {
      if (
        fallbackKey
        && typeof error === "object"
        && error !== null
        && "code" in error
        && (error as { code?: string }).code === "P2002"
      ) {
        const prior = await replay(fallbackKey, hash);
        if (prior) { receipts.push(prior); continue; }
      }
      receipts.push({
        idempotencyKey: fallbackKey,
        status: "error",
        error: safeErrorMessage(error),
      });
    }
  }

  return receipts;
}
