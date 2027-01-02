import { z } from "zod";
import { type PrismaClient } from "@/generated/prisma/client";
import {
  TeachingInterpretationSchema,
  type ResolvedTeachingInterpretation,
  type TeachingEvidenceItem,
  type TeachingInterpretation,
  type TeachingSummaryBundle,
  type TeachingSummaryRequest,
} from "@/lib/contracts/teaching-summary";
import { FEEDBACK_COMMUNICATION_CATEGORIES } from "@/lib/feedback-communication";
import { createLLMClient, getLLMCompletionOptions, getLLMModel } from "@/lib/llm";
import { replaceFeedbackDatesWithRelativeLabels } from "@/lib/feedback-time";
import { prisma } from "@/lib/prisma";
import { withLLMCacheOperation } from "@/services/llm-cache-service";
import { listTeacherObservations, persistObservationCandidates, type ResolvedObservationCandidate } from "@/services/teacher-observation-service";
import { compactHotGenerationRecordsForClass, recordSuccessfulGeneration } from "@/services/generation-memory-service";
import {
  type ReferenceRegistry,
  type TeachingSummaryContext,
  buildTeachingSummaryContext,
  OBSERVATION_VERSION,
} from "./teaching-summary-evidence";
export {
  buildTeachingSummaryContext,
} from "./teaching-summary-evidence";

const PROMPT_VERSION = "teaching-summary-v3";

const interpretationJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["overview", "classComparisons", "noteworthyChanges", "suggestedActions", "observationCandidates"],
  properties: {
    overview: { type: ["string", "null"], maxLength: 800 },
    classComparisons: { type: "array", maxItems: 8, items: { $ref: "#/$defs/evidence" } },
    noteworthyChanges: { type: "array", maxItems: 12, items: { $ref: "#/$defs/evidence" } },
    suggestedActions: { type: "array", maxItems: 12, items: { $ref: "#/$defs/evidence" } },
    observationCandidates: {
      type: "array",
      maxItems: 30,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["studentRef", "kind", "topic", "title", "evidenceSummary", "communicationRefs", "sessionRefs"],
        properties: {
          studentRef: { type: "string" },
          kind: {
            type: "string",
            enum: [
              "repeated-parent-concern",
              "classroom-alignment",
              "classroom-conflict",
              "pending-teacher-commitment",
              "concern-escalation",
            ],
          },
          topic: { type: "string", enum: FEEDBACK_COMMUNICATION_CATEGORIES },
          title: { type: "string", maxLength: 80 },
          evidenceSummary: { type: "string", maxLength: 360 },
          communicationRefs: { type: "array", minItems: 1, maxItems: 20, items: { type: "string" } },
          sessionRefs: { type: "array", maxItems: 20, items: { type: "string" } },
        },
      },
    },
  },
  $defs: {
    evidence: {
      type: "object",
      additionalProperties: false,
      required: ["title", "detail", "studentRefs", "sessionRefs", "communicationRefs"],
      properties: {
        title: { type: "string", maxLength: 80 },
        detail: { type: "string", maxLength: 360 },
        studentRefs: { type: "array", maxItems: 20, items: { type: "string" } },
        sessionRefs: { type: "array", maxItems: 20, items: { type: "string" } },
        communicationRefs: { type: "array", maxItems: 20, items: { type: "string" } },
      },
    },
  },
} as const;

function replaceDatesInValue<T>(value: T, referenceDate: string): T {
  if (typeof value === "string") return replaceFeedbackDatesWithRelativeLabels(value, referenceDate) as T;
  if (Array.isArray(value)) return value.map((item) => replaceDatesInValue(item, referenceDate)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceDatesInValue(item, referenceDate)])) as T;
  }
  return value;
}

function resolveEvidence(
  item: TeachingInterpretation["classComparisons"][number],
  references: ReferenceRegistry,
): TeachingEvidenceItem {
  const students = item.studentRefs.map((ref) => references.students.get(ref));
  const sessions = item.sessionRefs.map((ref) => references.sessions.get(ref));
  const communications = item.communicationRefs.map((ref) => references.communications.get(ref));
  if ([...students, ...sessions, ...communications].some((value) => !value)) {
    throw new Error("llm_reference_invalid");
  }
  return {
    title: item.title,
    detail: item.detail,
    sources: {
      students: students.filter((value): value is NonNullable<typeof value> => Boolean(value)),
      sessions: sessions.filter((value): value is NonNullable<typeof value> => Boolean(value)),
      communications: communications.filter((value): value is NonNullable<typeof value> => Boolean(value)),
    },
  };
}

function resolveInterpretation(value: unknown, references: ReferenceRegistry) {
  const parsed = TeachingInterpretationSchema.parse(value);
  const resolveItems = (items: TeachingInterpretation["classComparisons"]) => (
    items.map((item) => resolveEvidence(item, references))
  );
  const observationCandidates: ResolvedObservationCandidate[] = parsed.observationCandidates.map((candidate) => {
    const student = references.students.get(candidate.studentRef);
    const communications = candidate.communicationRefs.map((ref) => references.communications.get(ref));
    const sessions = candidate.sessionRefs.map((ref) => references.sessions.get(ref));
    if (!student || communications.some((communication) => !communication) || sessions.some((session) => !session)) {
      throw new Error("llm_reference_invalid");
    }
    const validCommunications = communications.filter((value): value is NonNullable<typeof value> => Boolean(value));
    if (validCommunications.some((communication) => communication.studentId !== student.id)) {
      throw new Error("llm_reference_invalid");
    }
    return {
      studentId: student.id,
      kind: candidate.kind,
      topic: candidate.topic,
      title: candidate.title,
      evidenceSummary: candidate.evidenceSummary,
      communicationIds: validCommunications.map((communication) => communication.id),
      relatedSessionId: sessions.find((session) => session)?.id ?? validCommunications[0]?.sessionId ?? null,
    };
  });
  return {
    interpretation: {
      overview: parsed.overview,
      classComparisons: resolveItems(parsed.classComparisons),
      noteworthyChanges: resolveItems(parsed.noteworthyChanges),
      suggestedActions: resolveItems(parsed.suggestedActions),
    } satisfies ResolvedTeachingInterpretation,
    observationCandidates,
  };
}

function parseCachedResult(value: string): ResolvedTeachingInterpretation | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed as ResolvedTeachingInterpretation : null;
  } catch {
    return null;
  }
}

function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const direct = (error as { status?: unknown }).status;
  if (typeof direct === "number") return direct;
  const nested = (error as { response?: { status?: unknown } }).response?.status;
  return typeof nested === "number" ? nested : null;
}

function canRetryWithoutStructuredMode(error: unknown) {
  // OpenAI-compatible providers often return a generic 400 when response_format
  // is unsupported. The response is still parsed and reference-validated locally.
  return [400, 422].includes(errorStatus(error) ?? 0);
}

function parseModelJson(content: string) {
  const trimmed = content.trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  return JSON.parse(trimmed) as unknown;
}

async function generateStructuredInterpretation(
  prompt: string,
  modelName: string,
  plainOnly = false,
) {
  const client = createLLMClient();
  const base = {
    model: modelName,
    messages: [{ role: "user" as const, content: prompt }],
    // 当前 DeepSeek 配置接受 low、拒绝 none。提高预算是为了给低强度推理
    // 和结构化正文同时留出空间；实际用量仍由模型按完成时停止决定。
    ...getLLMCompletionOptions(undefined, 8192, true),
  };
  const contentOf = (response: { choices?: Array<{ message?: { content?: string | null } }> }) => {
    const content = response.choices?.[0]?.message?.content;
    if (!content) {
      const finishReason = (response as { choices?: Array<{ finish_reason?: string | null }> })
        .choices?.[0]?.finish_reason;
      throw new Error(finishReason === "length" ? "llm_output_truncated" : "llm_output_empty");
    }
    return content;
  };

  if (!plainOnly) {
    try {
      const response = await client.chat.completions.create({
        ...base,
        response_format: {
          type: "json_schema",
          json_schema: { name: "teaching_summary", strict: true, schema: interpretationJsonSchema },
        },
      });
      return parseModelJson(contentOf(response));
    } catch (error) {
      if (!canRetryWithoutStructuredMode(error)) throw error;
    }

    try {
      const response = await client.chat.completions.create({
        ...base,
        response_format: { type: "json_object" },
      });
      return parseModelJson(contentOf(response));
    } catch (error) {
      if (!canRetryWithoutStructuredMode(error)) throw error;
    }
  }

  const response = await client.chat.completions.create({
    ...base,
    messages: [{
      role: "user" as const,
      content: `${prompt}\n\n严格要求：只返回符合上述字段的 JSON 对象，不要 Markdown、解释或前后缀。`,
    }],
  });
  return parseModelJson(contentOf(response));
}

async function observationsForContext(context: TeachingSummaryContext, db: PrismaClient) {
  const rows = await listTeacherObservations({ semesterId: context.facts.semester.id, limit: 100 }, db);
  return rows.filter((row) => context.involvedStudentIds.has(row.student.id));
}

export async function getTeachingSummary(
  request: TeachingSummaryRequest,
  db: PrismaClient = prisma,
): Promise<TeachingSummaryBundle> {
  const context = await buildTeachingSummaryContext(request, db);
  const modelName = getLLMModel();
  const cache = await db.teachingSummaryCache.findUnique({
    where: {
      scopeType_scopeKey_includeCommunications: {
        scopeType: request.scope.type,
        scopeKey: context.facts.scopeKey,
        includeCommunications: request.includeCommunications,
      },
    },
  });
  const valid = cache
    && cache.sourceFingerprint === context.sourceFingerprint
    && cache.promptVersion === PROMPT_VERSION
    && cache.modelName === modelName;
  return {
    facts: context.facts,
    analysis: valid ? parseCachedResult(cache.resultJson) : null,
    observations: await observationsForContext(context, db),
    cache: {
      status: valid ? "hit" : cache ? "stale" : "miss",
      generatedAt: cache?.generatedAt.toISOString() ?? null,
    },
  };
}

export async function generateTeachingSummary(
  request: TeachingSummaryRequest,
  db: PrismaClient = prisma,
): Promise<TeachingSummaryBundle> {
  const context = await buildTeachingSummaryContext(request, db);
  const modelName = getLLMModel();
  const existing = await db.teachingSummaryCache.findUnique({
    where: {
      scopeType_scopeKey_includeCommunications: {
        scopeType: request.scope.type,
        scopeKey: context.facts.scopeKey,
        includeCommunications: request.includeCommunications,
      },
    },
  });
  const cacheValid = existing
    && existing.sourceFingerprint === context.sourceFingerprint
    && existing.promptVersion === PROMPT_VERSION
    && existing.modelName === modelName;
  if (cacheValid && !request.forceRefresh) {
    return {
      facts: context.facts,
      analysis: parseCachedResult(existing.resultJson),
      observations: await observationsForContext(context, db),
      cache: { status: "hit", generatedAt: existing.generatedAt.toISOString() },
    };
  }
  if (context.facts.sessions.length === 0) {
    return {
      facts: context.facts,
      analysis: null,
      observations: await observationsForContext(context, db),
      cache: { status: existing ? "stale" : "miss", generatedAt: existing?.generatedAt.toISOString() ?? null },
    };
  }

  const modelPromptPayload = replaceDatesInValue(context.promptPayload, context.facts.date);
  const prompt = `你是教师内部教学分析助手。只能依据输入中的确定性事实和已确认沟通摘要工作。
本次分析的目标日期作为“今天”的时间锚点。沟通和课堂历史中的时间由程序按实际发生时间换成今天、昨天、前天或更早；不要把历史证据归入今天，也不要在分析文字中附带精确日期。需要表达先后时使用相对时间。
所有数字必须照抄，不得自行计算或补写。每条分析必须引用提供的 S/X/C 短编号。
type=CHECKPOINT 的课次只是独立检查点证据，不能计入普通课次、班级均值、学生表现比较、缺失反馈提醒或风险判断；如需提及，只能明确标注为检查点证据。只有 type=REGULAR 的课次参与普通统计。
检查点的原始分、满分、状态、换算规则和派生 A 只可作为该次检查点的受控证据；不同学校、试卷或换算规则不可直接比较，不得平均、排名、补成课堂分数、推导风险或续班/CRM 结论。null 表示未记录，不是 0。
一般观察不是警告。只有沟通内容与课堂事实有明确呼应、冲突、重复关切、关注升级或未兑现教师承诺时，才输出 observationCandidates。
没有证据时返回空数组。不要输出家长话术，不要评价人格。

输出必须严格使用以下 JSON 结构和字段名，不得改名、缩写或增加字段：
{
  "overview": "字符串或 null",
  "classComparisons": [{ "title": "字符串", "detail": "字符串", "studentRefs": ["S001"], "sessionRefs": ["X001"], "communicationRefs": ["C001"] }],
  "noteworthyChanges": [{ "title": "字符串", "detail": "字符串", "studentRefs": [], "sessionRefs": ["X001"], "communicationRefs": [] }],
  "suggestedActions": [{ "title": "字符串", "detail": "字符串", "studentRefs": ["S001"], "sessionRefs": [], "communicationRefs": [] }],
  "observationCandidates": [{
    "studentRef": "S001",
    "kind": "repeated-parent-concern | classroom-alignment | classroom-conflict | pending-teacher-commitment | concern-escalation",
    "topic": "learning-progress | learning-difficulty | learning-habit | learning-method | learning-confidence | parent-concern | feedback-preference | teacher-commitment | temporary-learning-context",
    "title": "字符串",
    "evidenceSummary": "字符串",
    "communicationRefs": ["C001"],
    "sessionRefs": ["X001"]
  }]
}
每个 classComparisons、noteworthyChanges、suggestedActions 项至少引用一个真实短编号。每个 observationCandidates 项必须引用至少一条真实 C 编号；未纳入沟通时 observationCandidates 必须为空数组。

输入：
${JSON.stringify(modelPromptPayload)}`;

  const resolved = await withLLMCacheOperation("daily-report", "生成教师教学总结", async () => {
    const first = await generateStructuredInterpretation(prompt, modelName);
    try {
      return replaceDatesInValue(resolveInterpretation(first, context.references), context.facts.date);
    } catch (error) {
      if (!(error instanceof z.ZodError) && !(error instanceof Error && error.message === "llm_reference_invalid")) {
        throw error;
      }
      // 某些 OpenAI-compatible 模型不支持 response_format。首次自由 JSON 偏离契约时，
      // 只进行一次明确纠错；第二次仍不合格则交给 API 返回可操作错误。
      const corrected = await generateStructuredInterpretation(
        `${prompt}\n\n上一次输出未通过结构或来源校验。请逐字使用上面的字段名和枚举，只返回完整 JSON 对象。`,
        modelName,
        true,
      );
      return replaceDatesInValue(resolveInterpretation(corrected, context.references), context.facts.date);
    }
  });
  if (request.includeCommunications) {
    await persistObservationCandidates(db, resolved.observationCandidates, OBSERVATION_VERSION);
  } else if (resolved.observationCandidates.length) {
    throw new Error("llm_reference_invalid");
  }
  const generatedAt = new Date();
  await db.teachingSummaryCache.upsert({
    where: {
      scopeType_scopeKey_includeCommunications: {
        scopeType: request.scope.type,
        scopeKey: context.facts.scopeKey,
        includeCommunications: request.includeCommunications,
      },
    },
    create: {
      scopeType: request.scope.type,
      scopeKey: context.facts.scopeKey,
      includeCommunications: request.includeCommunications,
      sourceFingerprint: context.sourceFingerprint,
      resultJson: JSON.stringify(resolved.interpretation),
      promptVersion: PROMPT_VERSION,
      modelName,
      generatedAt,
    },
    update: {
      sourceFingerprint: context.sourceFingerprint,
      resultJson: JSON.stringify(resolved.interpretation),
      promptVersion: PROMPT_VERSION,
      modelName,
      generatedAt,
    },
  });
  const classIds = [...new Set(context.facts.sessions.flatMap((session) => session.classId ? [session.classId] : []))];
  await recordSuccessfulGeneration({
    taskType: "teaching-summary",
    stage: "interpretation",
    semesterId: context.facts.semester.id,
    classId: classIds.length === 1 ? classIds[0] : null,
    sessionId: request.scope.type === "session" ? context.facts.sessions[0]?.id ?? null : null,
    sourceRefs: [
      ...context.facts.sessions.map((session) => ({ type: "session" as const, id: session.id })),
      ...context.facts.students.map((student) => ({ type: "student" as const, id: student.id })),
    ],
    promptVersion: PROMPT_VERSION,
    inputSnapshot: { facts: context.facts, includeCommunications: request.includeCommunications },
    outputSnapshot: { analysis: resolved.interpretation },
  }, db).catch(() => undefined);
  if (classIds.length === 1) await compactHotGenerationRecordsForClass(classIds[0], db).catch(() => undefined);
  return {
    facts: context.facts,
    analysis: resolved.interpretation,
    observations: await observationsForContext(context, db),
    cache: { status: "hit", generatedAt: generatedAt.toISOString() },
  };
}
