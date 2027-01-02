import {
  StudentLongitudinalProfileParamsSchema,
  type PaperComparabilityInput,
  type PaperComparabilityResultDto,
  type StudentLongitudinalProfileParams,
} from "@/lib/contracts/student-profile-analytics";
import {
  ResponseClassificationSchema,
  SubmissionStatusSchema,
  type PromptEntry,
  type ResponseClassification,
  type SubmissionStatus,
} from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { isIndependentCorrect, isSubmittedResponse, isAssignedResponse } from "@/lib/question-bank/classification";
import { type RateMetric } from "@/services/question-matrix-service";
import { projectResponseLayers } from "./response-layers";
import { ServiceError } from "@/services/service-error";
import {
  type StudentProfileMemoryDto,
  getStudentProfileMemory,
} from "./student-profile-memory";
import {
  type LinkedObservationSummary,
  ERROR_AND_PROMPTED_CLASSIFICATIONS,
  isKnowledgeOrCapabilityDimension,
  makeRate,
} from "./student-profile-metrics";
import {
  evaluatePaperComparability,
} from "./paper-comparability";
export {
  type ProfileMemoryActor,
  type StudentProfileMemoryDto,
  type UpsertStudentProfileMemoryResult,
  getStudentProfileMemory,
  upsertStudentProfileMemory,
} from "./student-profile-memory";
export {
  type LinkedObservationSummary,
} from "./student-profile-metrics";
export {
  evaluatePaperComparability,
} from "./paper-comparability";
export {
  type MonthlyClassSummary,
  type QuestionCrossClassBreakdown,
  type QuestionCrossClassRow,
  type CrossClassErrorDrillDownItem,
  type CrossClassErrorBucket,
  type MonthlyExamComparisonResult,
  compareMonthlyExamAcrossClasses,
} from "./monthly-exam-comparison";

export interface StudentTimelineItem {
  responseId: string;
  occurredAt: string;
  sessionId: string | null;
  sessionCode: string | null;
  sessionDate: string | null;
  classId: string | null;
  className: string | null;
  materialId: string | null;
  materialTitle: string | null;
  questionId: string;
  questionNo: string | null;
  questionVersionNumber: number;
  stemPreview: string;
  classification: ResponseClassification;
  submissionStatus: SubmissionStatus;
  assistLevel: string;
  outcome: string;
  originalLayer: {
    initialAnswerText: string | null;
    initialImageAssetId: string | null;
    prompts: PromptEntry[];
    revisedAnswerText: string | null;
    revisedImageAssetId: string | null;
    score: number | null;
    maxScore: number | null;
    teacherComment: string | null;
    aiDiagnosis: unknown;
  };
  activeTags: Array<{
    id: string;
    dimension: string;
    tag: string;
    description: string | null;
    source: string;
  }>;
  linkedObservations: LinkedObservationSummary[];
}

export interface LongitudinalSessionSummary {
  sessionId: string | null;
  sessionCode: string | null;
  sessionDate: string | null;
  displayLabel: string | null;
  classId: string | null;
  className: string | null;
  submittedCount: number;
  assignedCount: number;
  independentCorrectCount: number;
  promptedCorrectCount: number;
  independentCorrectRateBySubmitted: RateMetric;
  independentCorrectRateByAssigned: RateMetric;
  promptedCorrectRateBySubmitted: RateMetric;
  linkedObservations: LinkedObservationSummary[];
  stepEncounters: Array<{
    id: string;
    encounterId: string;
    elementNumber: number;
    elementSymbol: string;
    elementName: string;
    action: string;
    knowledgePointName: string | null;
    occurredAt: string;
  }>;
  classroomEvents: Array<{
    id: string;
    type: string;
    description: string;
    createdAt: string;
  }>;
}

export interface LongitudinalErrorBucket {
  dimension: string;
  tag: string;
  classification: ResponseClassification;
  count: number;
  responseIds: string[];
  evidenceSnippets: Array<{
    responseId: string;
    questionId: string;
    questionNo: string | null;
    occurredAt: string;
    initialAnswerText: string | null;
    prompts: PromptEntry[];
    teacherComment: string | null;
    linkedObservations: LinkedObservationSummary[];
  }>;
}

export interface TimelineComparabilityEntry {
  fromMaterialId: string | null;
  fromMaterialTitle: string | null;
  fromSessionId: string | null;
  toMaterialId: string | null;
  toMaterialTitle: string | null;
  toSessionId: string | null;
  comparability: PaperComparabilityResultDto;
}

export interface StudentLongitudinalProfileResult {
  student: {
    id: string;
    name: string;
    studentId: string;
    gender: string;
  };
  timeline: StudentTimelineItem[];
  sessionSummaries: LongitudinalSessionSummary[];
  errorDistribution: LongitudinalErrorBucket[];
  paperComparability: TimelineComparabilityEntry[];
  profileMemory: StudentProfileMemoryDto | null;
}

function stemSnippet(stemText: string | null | undefined, maxLen = 140): string {
  const cleaned = (stemText ?? "").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export async function getStudentLongitudinalProfile(
  studentId: string,
  rawFilters?: StudentLongitudinalProfileParams,
): Promise<StudentLongitudinalProfileResult> {
  const filters = rawFilters
    ? StudentLongitudinalProfileParamsSchema.parse(rawFilters)
    : {};

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: { id: true, name: true, studentId: true, gender: true },
  });
  if (!student) {
    throw new ServiceError(`学生不存在: ${studentId}`, 404);
  }

  if (filters.semesterId) {
    const sem = await prisma.semester.findUnique({
      where: { id: filters.semesterId },
      select: { id: true, deletedAt: true },
    });
    if (!sem) throw new ServiceError(`学期不存在: ${filters.semesterId}`, 404);
    if (sem.deletedAt) throw new ServiceError("学期位于回收站，当前不可用", 409);
  }

  const sessionIds = filters.sessionIds?.length ? Array.from(new Set(filters.sessionIds)) : undefined;
  const materialIds = filters.materialIds?.length ? Array.from(new Set(filters.materialIds)) : undefined;

  const responses = await prisma.studentQuestionResponse.findMany({
    where: {
      studentId,
      AND: [
        { OR: [{ classId: null }, { class: { deletedAt: null, semester: { deletedAt: null } } }] },
        { OR: [{ sessionId: null }, { session: { semester: { deletedAt: null }, OR: [{ classId: null }, { class: { deletedAt: null } }] } }] },
        ...(filters.semesterId ? [{ OR: [{ class: { semesterId: filters.semesterId } }, { session: { semesterId: filters.semesterId } }] }] : []),
        ...(sessionIds ? [{ sessionId: { in: sessionIds } }] : []),
        ...(materialIds ? [{ sourceAppearance: { materialId: { in: materialIds } } }] : []),
        ...(filters.dateFrom ? [{ occurredAt: { gte: filters.dateFrom } }] : []),
        ...(filters.dateTo ? [{ occurredAt: { lte: filters.dateTo } }] : []),
      ],
    },
    include: {
      question: {
        include: {
          annotations: { where: { isActive: true }, orderBy: { createdAt: "asc" } },
        },
      },
      questionVersion: true,
      sourceAppearance: {
        include: {
          material: { select: { id: true, title: true } },
        },
      },
      session: {
        select: {
          id: true,
          code: true,
          date: true,
          displayLabel: true,
          semesterId: true,
        },
      },
      class: {
        select: { id: true, code: true, name: true },
      },
      initialImageAsset: { select: { id: true } },
      revisedImageAsset: { select: { id: true } },
    },
    orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });

  const [observationsRaw, encountersRaw, eventsRaw, profileMemory] = await Promise.all([
    prisma.teacherObservation.findMany({
      where: { studentId },
      include: {
        sources: {
          include: {
            communication: {
              select: {
                id: true,
                occurredAt: true,
                sessionId: true,
                session: {
                  select: {
                    id: true,
                    date: true,
                    semesterId: true,
                    semester: { select: { deletedAt: true } },
                    class: { select: { deletedAt: true } },
                  },
                },
              },
            },
            relatedSession: {
              select: {
                id: true,
                date: true,
                semesterId: true,
                semester: { select: { deletedAt: true } },
                class: { select: { deletedAt: true } },
              },
            },
          },
        },
      },
      orderBy: [{ lastDetectedAt: "desc" }, { id: "desc" }],
    }),
    prisma.stepElementEncounter.findMany({
      where: {
        studentId,
        deletedAt: null,
        session: {
          semester: { deletedAt: null },
          OR: [{ classId: null }, { class: { deletedAt: null } }],
          ...(filters.semesterId ? { semesterId: filters.semesterId } : {}),
          ...(sessionIds ? { id: { in: sessionIds } } : {}),
        },
      },
      include: {
        session: { select: { id: true, code: true, date: true, displayLabel: true } },
      },
      orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
    }),
    prisma.event.findMany({
      where: {
        studentId,
        session: {
          semester: { deletedAt: null },
          OR: [{ classId: null }, { class: { deletedAt: null } }],
          ...(filters.semesterId ? { semesterId: filters.semesterId } : {}),
          ...(sessionIds ? { id: { in: sessionIds } } : {}),
        },
      },
      include: {
        session: { select: { id: true, code: true, date: true, displayLabel: true } },
      },
      orderBy: [{ createdAt: "asc" }],
    }),
    getStudentProfileMemory(studentId),
  ]);

  const observations = observationsRaw.map((obs) => {
    const validSources = obs.sources.filter((src) => {
      const commSess = src.communication.session;
      const alive = !commSess.semester.deletedAt && !commSess.class?.deletedAt;
      if (!alive) return false;
      if (filters.semesterId && commSess.semesterId !== filters.semesterId) return false;
      return true;
    });
    const sessionIdsLinked = new Set<string>();
    const datesLinked = new Set<string>();
    for (const src of validSources) {
      sessionIdsLinked.add(src.communication.sessionId);
      if (src.relatedSessionId) sessionIdsLinked.add(src.relatedSessionId);
      if (src.communication.occurredAt) datesLinked.add(src.communication.occurredAt.slice(0, 10));
      if (src.communication.session.date) datesLinked.add(src.communication.session.date.slice(0, 10));
      if (src.relatedSession?.date) datesLinked.add(src.relatedSession.date.slice(0, 10));
    }
    if (obs.sources.length === 0) {
      datesLinked.add(obs.lastDetectedAt.toISOString().slice(0, 10));
    }
    return {
      summary: {
        id: obs.id,
        kind: obs.kind,
        topic: obs.topic,
        title: obs.title,
        evidenceSummary: obs.evidenceSummary,
        status: obs.status,
        lastDetectedAt: obs.lastDetectedAt.toISOString(),
      } satisfies LinkedObservationSummary,
      hasRecycledOnlySources: obs.sources.length > 0 && validSources.length === 0,
      sessionIdsLinked,
      datesLinked,
    };
  }).filter((o) => !o.hasRecycledOnlySources);

  function matchObservations(sessionId: string | null, occurredDate: string | null): LinkedObservationSummary[] {
    const datePrefix = occurredDate ? occurredDate.slice(0, 10) : null;
    const matched: LinkedObservationSummary[] = [];
    for (const obs of observations) {
      const bySession = Boolean(sessionId && obs.sessionIdsLinked.has(sessionId));
      const byDate = Boolean(datePrefix && obs.datesLinked.has(datePrefix));
      const unlinkedGlobal = obs.sessionIdsLinked.size === 0 && obs.datesLinked.size === 0;
      if (bySession || byDate || unlinkedGlobal) {
        matched.push(obs.summary);
      }
    }
    return matched;
  }

  const timeline: StudentTimelineItem[] = [];
  const sessionGroups = new Map<string, {
    sessionId: string | null;
    sessionCode: string | null;
    sessionDate: string | null;
    displayLabel: string | null;
    classId: string | null;
    className: string | null;
    submittedCount: number;
    assignedCount: number;
    independentCorrectCount: number;
    promptedCorrectCount: number;
  }>();
  const errorMap = new Map<string, LongitudinalErrorBucket>();

  for (const resp of responses) {
    const layers = projectResponseLayers(resp);
    const classification = ResponseClassificationSchema.parse(resp.classification);
    const submissionStatus = SubmissionStatusSchema.parse(resp.submissionStatus);
    const linkedObservations = matchObservations(resp.sessionId, resp.session?.date ?? resp.occurredAt);
    const activeTags = resp.question.annotations
      .filter(ann => !ann.questionVersionId || ann.questionVersionId === resp.questionVersionId)
      .map((ann) => ({
      id: ann.id,
      dimension: ann.dimension,
      tag: ann.tag,
      description: ann.description,
      source: ann.source,
    }));

    const item: StudentTimelineItem = {
      responseId: resp.id,
      occurredAt: resp.occurredAt,
      sessionId: resp.sessionId,
      sessionCode: resp.session?.code ?? null,
      sessionDate: resp.session?.date ?? null,
      classId: resp.classId,
      className: resp.class ? (resp.class.name ?? resp.class.code) : null,
      materialId: resp.sourceAppearance?.materialId ?? null,
      materialTitle: resp.sourceAppearance?.material.title ?? null,
      questionId: resp.questionId,
      questionNo: resp.sourceAppearance?.questionNo ?? null,
      questionVersionNumber: resp.questionVersion.versionNumber,
      stemPreview: stemSnippet(resp.questionVersion.stemText),
      classification,
      submissionStatus,
      assistLevel: resp.assistLevel,
      outcome: resp.outcome,
      originalLayer: {
        initialAnswerText: layers.originalLayer.initialAnswerText,
        initialImageAssetId: resp.initialImageAsset?.id ?? layers.originalLayer.initialImageAssetId,
        prompts: layers.originalLayer.prompts,
        revisedAnswerText: layers.originalLayer.revisedAnswerText,
        revisedImageAssetId: resp.revisedImageAsset?.id ?? layers.originalLayer.revisedImageAssetId,
        score: layers.gradingLayer.score,
        maxScore: layers.gradingLayer.maxScore ?? resp.sourceAppearance?.maxScore ?? null,
        teacherComment: layers.teacherLayer.teacherComment,
        aiDiagnosis: layers.aiDiagnosisLayer,
      },
      activeTags,
      linkedObservations,
    };
    timeline.push(item);

    const sKey = resp.sessionId ?? "__unlinked_session__";
    const group = sessionGroups.get(sKey) ?? {
      sessionId: resp.sessionId,
      sessionCode: resp.session?.code ?? null,
      sessionDate: resp.session?.date ?? null,
      displayLabel: resp.session?.displayLabel ?? null,
      classId: resp.classId,
      className: resp.class ? (resp.class.name ?? resp.class.code) : null,
      submittedCount: 0,
      assignedCount: 0,
      independentCorrectCount: 0,
      promptedCorrectCount: 0,
    };
    if (isSubmittedResponse(submissionStatus)) group.submittedCount += 1;
    if (isAssignedResponse(submissionStatus)) group.assignedCount += 1;
    if (isIndependentCorrect(classification)) group.independentCorrectCount += 1;
    if (classification === "prompted_correct") group.promptedCorrectCount += 1;
    sessionGroups.set(sKey, group);

    if (ERROR_AND_PROMPTED_CLASSIFICATIONS.has(classification)) {
      const kcTags = activeTags.filter((t) => isKnowledgeOrCapabilityDimension(t.dimension));
      const bucketTags = kcTags.length > 0
        ? kcTags.map((t) => ({ dimension: t.dimension, tag: t.tag }))
        : [{ dimension: "knowledge_point", tag: "未标注知识点" }];
      for (const bt of bucketTags) {
        const key = `${bt.dimension}\0${bt.tag}\0${classification}`;
        const bucket = errorMap.get(key) ?? {
          dimension: bt.dimension,
          tag: bt.tag,
          classification,
          count: 0,
          responseIds: [],
          evidenceSnippets: [],
        };
        if (!bucket.responseIds.includes(resp.id)) {
          bucket.count += 1;
          bucket.responseIds.push(resp.id);
          bucket.evidenceSnippets.push({
            responseId: resp.id,
            questionId: resp.questionId,
            questionNo: item.questionNo,
            occurredAt: resp.occurredAt,
            initialAnswerText: item.originalLayer.initialAnswerText,
            prompts: item.originalLayer.prompts,
            teacherComment: item.originalLayer.teacherComment,
            linkedObservations,
          });
        }
        errorMap.set(key, bucket);
      }
    }
  }

  const sessionSummaries: LongitudinalSessionSummary[] = Array.from(sessionGroups.values()).map((g) => ({
    ...g,
    independentCorrectRateBySubmitted: makeRate(g.independentCorrectCount, g.submittedCount),
    independentCorrectRateByAssigned: makeRate(g.independentCorrectCount, g.assignedCount),
    promptedCorrectRateBySubmitted: makeRate(g.promptedCorrectCount, g.submittedCount),
    linkedObservations: matchObservations(g.sessionId, g.sessionDate),
    stepEncounters: encountersRaw
      .filter((e) => e.sessionId === g.sessionId)
      .map((e) => ({
        id: e.id,
        encounterId: e.encounterId,
        elementNumber: e.elementNumber,
        elementSymbol: e.elementSymbol,
        elementName: e.elementName,
        action: e.action,
        knowledgePointName: e.knowledgePointName,
        occurredAt: e.occurredAt,
      })),
    classroomEvents: eventsRaw
      .filter((ev) => ev.sessionId === g.sessionId)
      .map((ev) => ({
        id: ev.id,
        type: ev.type,
        description: ev.description,
        createdAt: ev.createdAt.toISOString(),
      })),
  }));

  const errorDistribution = Array.from(errorMap.values()).sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag) || a.classification.localeCompare(b.classification),
  );

  const paperComparability: TimelineComparabilityEntry[] = [];
  if (filters.includeComparability !== false) {
    const checkpoints: Array<{
      materialId: string | null;
      materialTitle: string | null;
      sessionId: string | null;
      questionIds: string[];
    }> = [];
    for (const item of timeline) {
      const last = checkpoints.at(-1);
      if (
        last
        && last.sessionId === item.sessionId
        && last.materialId === item.materialId
      ) {
        if (!last.questionIds.includes(item.questionId)) {
          last.questionIds.push(item.questionId);
        }
      } else {
        checkpoints.push({
          materialId: item.materialId,
          materialTitle: item.materialTitle,
          sessionId: item.sessionId,
          questionIds: [item.questionId],
        });
      }
    }

    for (let i = 1; i < checkpoints.length; i += 1) {
      const prev = checkpoints[i - 1];
      const curr = checkpoints[i];
      const compInput: PaperComparabilityInput = {
        sessionAId: prev.sessionId ?? undefined, sessionBId: curr.sessionId ?? undefined,
        materialAId: prev.materialId ?? undefined, materialBId: curr.materialId ?? undefined,
        questionIdsA: prev.questionIds, questionIdsB: curr.questionIds,
      };
      const comparability = await evaluatePaperComparability(compInput);
      paperComparability.push({
        fromMaterialId: prev.materialId,
        fromMaterialTitle: prev.materialTitle,
        fromSessionId: prev.sessionId,
        toMaterialId: curr.materialId,
        toMaterialTitle: curr.materialTitle,
        toSessionId: curr.sessionId,
        comparability,
      });
    }
  }

  return {
    student,
    timeline,
    sessionSummaries,
    errorDistribution,
    paperComparability,
    profileMemory,
  };
}
