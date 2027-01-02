import {
  StudentProfileMemoryPayloadSchema,
  UpsertStudentProfileMemoryInputSchema,
  type PendingAgentProposal,
  type ProfileMemoryTier,
  type StudentProfileMemoryPayload,
  type UpsertStudentProfileMemoryInput,
} from "@/lib/contracts/student-profile-analytics";
import { prisma } from "@/lib/prisma";
import { safeParseJson } from "./response-layers";
import { ServiceError } from "@/services/service-error";
import {
  sha256Hex,
} from "./student-profile-metrics";

export type ProfileMemoryActor = "teacher" | "agent";

export interface StudentProfileMemoryDto {
  id: string;
  studentId: string;
  semesterKey: string;
  semesterId: string | null;
  memoryTier: ProfileMemoryTier;
  status: "draft" | "confirmed" | "superseded" | "stale";
  confirmedAt: string | null;
  generatedAt: string;
  updatedAt: string;
  sourceRefs: string[];
  payload: StudentProfileMemoryPayload;
}

export interface UpsertStudentProfileMemoryResult {
  memory: StudentProfileMemoryDto;
  confirmedMemoryProtected: boolean;
  proposalSaved: boolean;
}

function emptyMemoryPayload(): StudentProfileMemoryPayload {
  return {
    schoolProgress: null,
    currentDifficulties: [],
    counterExamples: [],
    unverifiedJudgments: [],
    updatedNote: null,
    pendingAgentProposal: null,
  };
}

function parseProfileMemoryPayload(raw: string | null | undefined): StudentProfileMemoryPayload {
  const parsed = safeParseJson<unknown>(raw, null);
  if (!parsed) return emptyMemoryPayload();
  const checked = StudentProfileMemoryPayloadSchema.safeParse(parsed);
  if (checked.success) return checked.data;
  if (typeof parsed === "object" && parsed !== null) {
    const rec = parsed as Record<string, unknown>;
    return {
      schoolProgress: typeof rec.schoolProgress === "string" ? rec.schoolProgress : null,
      currentDifficulties: Array.isArray(rec.currentDifficulties)
        ? rec.currentDifficulties.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [],
      counterExamples: [],
      unverifiedJudgments: [],
      updatedNote: typeof rec.updatedNote === "string" ? rec.updatedNote : null,
      pendingAgentProposal: null,
    };
  }
  return emptyMemoryPayload();
}

function collectMemorySourceRefs(payload: StudentProfileMemoryPayload, extraRefs: string[] = []): string[] {
  const refs = new Set<string>(extraRefs);
  for (const ce of payload.counterExamples) {
    if (ce.questionId) refs.add(`question:${ce.questionId}`);
    if (ce.responseId) refs.add(`response:${ce.responseId}`);
  }
  return Array.from(refs);
}

function toProfileMemoryDto(row: {
  id: string;
  scopeId: string;
  semesterKey: string;
  semesterId: string | null;
  memoryTier: string;
  status: string;
  confirmedAt: Date | null;
  generatedAt: Date;
  updatedAt: Date;
  sourceRefs: string;
  content: string;
}): StudentProfileMemoryDto {
  const parsedRefs = safeParseJson<unknown[]>(row.sourceRefs, [])
    .filter((item): item is string => typeof item === "string");
  const status = (["draft", "confirmed", "superseded", "stale"].includes(row.status)
    ? row.status
    : "draft") as StudentProfileMemoryDto["status"];
  const memoryTier: ProfileMemoryTier = row.memoryTier === "long-term" ? "long-term" : "semester";
  return {
    id: row.id,
    studentId: row.scopeId,
    semesterKey: row.semesterKey,
    semesterId: row.semesterId,
    memoryTier,
    status,
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    generatedAt: row.generatedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    sourceRefs: parsedRefs,
    payload: parseProfileMemoryPayload(row.content),
  };
}

export async function getStudentProfileMemory(
  studentId: string,
  semesterKey = "current",
  memoryTier: ProfileMemoryTier = "semester",
): Promise<StudentProfileMemoryDto | null> {
  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: { id: true },
  });
  if (!student) {
    throw new ServiceError(`学生不存在: ${studentId}`, 404);
  }
  const row = await prisma.teachingMemory.findUnique({
    where: {
      scopeType_scopeId_semesterKey_memoryTier: {
        scopeType: "student",
        scopeId: studentId,
        semesterKey,
        memoryTier,
      },
    },
  });
  return row ? toProfileMemoryDto(row) : null;
}

export async function upsertStudentProfileMemory(
  rawInput: UpsertStudentProfileMemoryInput,
  actor: ProfileMemoryActor,
): Promise<UpsertStudentProfileMemoryResult> {
  const parsed = UpsertStudentProfileMemoryInputSchema.parse(rawInput);
  const student = await prisma.student.findUnique({
    where: { id: parsed.studentId },
    select: { id: true },
  });
  if (!student) {
    throw new ServiceError(`学生不存在: ${parsed.studentId}`, 404);
  }

  const semesterKey = parsed.semesterKey ?? "current";
  const memoryTier: ProfileMemoryTier = parsed.memoryTier ?? "semester";
  const existing = await prisma.teachingMemory.findUnique({
    where: {
      scopeType_scopeId_semesterKey_memoryTier: {
        scopeType: "student",
        scopeId: parsed.studentId,
        semesterKey,
        memoryTier,
      },
    },
  });

  if (parsed.action === "confirm_memory" || parsed.action === "withdraw_memory") {
    if (actor === "agent") {
      throw new ServiceError("仅教师本人可确认或撤回学生档案判断", 403);
    }
    if (!existing) {
      throw new ServiceError("尚未找到对应学生档案记忆记录", 404);
    }

    if (parsed.action === "withdraw_memory") {
      const updated = await prisma.teachingMemory.update({
        where: { id: existing.id },
        data: { status: "stale", confirmedAt: null },
      });
      return {
        memory: toProfileMemoryDto(updated),
        confirmedMemoryProtected: false,
        proposalSaved: false,
      };
    }

    const base = parseProfileMemoryPayload(existing.content);
    const proposal = base.pendingAgentProposal;
    const promoted: StudentProfileMemoryPayload = StudentProfileMemoryPayloadSchema.parse({
      schoolProgress: parsed.schoolProgress !== undefined
        ? parsed.schoolProgress
        : (proposal?.schoolProgress !== undefined ? proposal.schoolProgress : base.schoolProgress),
      currentDifficulties: parsed.currentDifficulties !== undefined
        ? parsed.currentDifficulties
        : (proposal?.currentDifficulties !== undefined ? proposal.currentDifficulties : base.currentDifficulties),
      counterExamples: parsed.counterExamples !== undefined
        ? parsed.counterExamples
        : (proposal?.counterExamples !== undefined ? proposal.counterExamples : base.counterExamples),
      unverifiedJudgments: parsed.unverifiedJudgments !== undefined
        ? parsed.unverifiedJudgments
        : (proposal?.unverifiedJudgments !== undefined ? proposal.unverifiedJudgments : base.unverifiedJudgments),
      updatedNote: parsed.updatedNote !== undefined
        ? parsed.updatedNote
        : (proposal?.updatedNote !== undefined ? proposal.updatedNote : base.updatedNote ?? null),
      pendingAgentProposal: null,
    });

    const contentJson = JSON.stringify(promoted);
    const sourceRefs = collectMemorySourceRefs(promoted);
    const updated = await prisma.teachingMemory.update({
      where: { id: existing.id },
      data: {
        status: "confirmed",
        confirmedAt: new Date(),
        semesterId: parsed.semesterId !== undefined ? parsed.semesterId : existing.semesterId,
        content: contentJson,
        sourceRefs: JSON.stringify(sourceRefs),
        sourceFingerprint: sha256Hex(contentJson),
      },
    });
    return {
      memory: toProfileMemoryDto(updated),
      confirmedMemoryProtected: false,
      proposalSaved: false,
    };
  }

  // action === "upsert_memory"
  const existingPayload = existing ? parseProfileMemoryPayload(existing.content) : emptyMemoryPayload();

  if (actor === "agent" && existing?.status === "confirmed") {
    const proposal: PendingAgentProposal = {
      ...(parsed.schoolProgress !== undefined ? { schoolProgress: parsed.schoolProgress } : {}),
      ...(parsed.currentDifficulties !== undefined ? { currentDifficulties: parsed.currentDifficulties } : {}),
      ...(parsed.counterExamples !== undefined ? { counterExamples: parsed.counterExamples } : {}),
      ...(parsed.unverifiedJudgments !== undefined ? { unverifiedJudgments: parsed.unverifiedJudgments } : {}),
      ...(parsed.updatedNote !== undefined ? { updatedNote: parsed.updatedNote } : {}),
      proposedAt: new Date().toISOString(),
    };
    const protectedPayload: StudentProfileMemoryPayload = {
      ...existingPayload,
      pendingAgentProposal: proposal,
    };
    const contentJson = JSON.stringify(protectedPayload);
    const existingRefs = safeParseJson<string[]>(existing.sourceRefs, []);
    const updated = await prisma.teachingMemory.update({
      where: { id: existing.id },
      data: {
        // Never alter status or confirmedAt on confirmed rows when actor is agent.
        content: contentJson,
        sourceRefs: JSON.stringify(collectMemorySourceRefs(protectedPayload, existingRefs)),
        sourceFingerprint: sha256Hex(contentJson),
      },
    });
    return {
      memory: toProfileMemoryDto(updated),
      confirmedMemoryProtected: true,
      proposalSaved: true,
    };
  }

  const nextPayload = StudentProfileMemoryPayloadSchema.parse({
    schoolProgress: parsed.schoolProgress !== undefined ? parsed.schoolProgress : existingPayload.schoolProgress,
    currentDifficulties: parsed.currentDifficulties !== undefined ? parsed.currentDifficulties : existingPayload.currentDifficulties,
    counterExamples: parsed.counterExamples !== undefined ? parsed.counterExamples : existingPayload.counterExamples,
    unverifiedJudgments: parsed.unverifiedJudgments !== undefined ? parsed.unverifiedJudgments : existingPayload.unverifiedJudgments,
    updatedNote: parsed.updatedNote !== undefined ? parsed.updatedNote : (existingPayload.updatedNote ?? null),
    pendingAgentProposal: actor === "teacher" ? null : (existingPayload.pendingAgentProposal ?? null),
  });

  const contentJson = JSON.stringify(nextPayload);
  const sourceRefs = JSON.stringify(collectMemorySourceRefs(nextPayload));
  const sourceFingerprint = sha256Hex(contentJson);
  const now = new Date();

  let nextStatus: "draft" | "confirmed" = "draft";
  let nextConfirmedAt: Date | null = null;
  if (actor === "teacher") {
    if (parsed.confirmImmediately === true) {
      nextStatus = "confirmed";
      nextConfirmedAt = now;
    } else if (parsed.confirmImmediately === false) {
      nextStatus = "draft";
      nextConfirmedAt = null;
    } else if (existing?.status === "confirmed") {
      nextStatus = "confirmed";
      nextConfirmedAt = existing.confirmedAt ?? now;
    }
  }

  const saved = await prisma.teachingMemory.upsert({
    where: {
      scopeType_scopeId_semesterKey_memoryTier: {
        scopeType: "student",
        scopeId: parsed.studentId,
        semesterKey,
        memoryTier,
      },
    },
    create: {
      scopeType: "student",
      scopeId: parsed.studentId,
      semesterKey,
      semesterId: parsed.semesterId ?? null,
      memoryTier,
      status: nextStatus,
      content: contentJson,
      sourceRefs,
      sourceFingerprint,
      generatedAt: now,
      confirmedAt: nextConfirmedAt,
    },
    update: {
      semesterId: parsed.semesterId !== undefined ? parsed.semesterId : existing?.semesterId ?? null,
      status: nextStatus,
      content: contentJson,
      sourceRefs,
      sourceFingerprint,
      generatedAt: now,
      confirmedAt: nextConfirmedAt,
    },
  });

  return {
    memory: toProfileMemoryDto(saved),
    confirmedMemoryProtected: false,
    proposalSaved: false,
  };
}
