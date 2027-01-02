import { OutcomeSchema, type PromptEntry } from "@/lib/contracts/question-bank";

import type { ResponseLayersView } from "@/lib/contracts/question-matrix";
export type { ResponseLayersView } from "@/lib/contracts/question-matrix";

export function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function projectResponseLayers(row: {
  initialAnswerText: string | null;
  initialImageAssetId: string | null;
  initialLocatorJson: string | null;
  promptsJson: string;
  revisedAnswerText: string | null;
  revisedImageAssetId: string | null;
  score: number | null;
  maxScore: number | null;
  outcome: string;
  aiDiagnosisJson: string | null;
  teacherComment: string | null;
}): ResponseLayersView {
  return {
    originalLayer: {
      initialAnswerText: row.initialAnswerText,
      initialImageAssetId: row.initialImageAssetId,
      initialLocator: safeParseJson<unknown>(row.initialLocatorJson, null),
      prompts: safeParseJson<PromptEntry[]>(row.promptsJson, []),
      revisedAnswerText: row.revisedAnswerText,
      revisedImageAssetId: row.revisedImageAssetId,
    },
    gradingLayer: {
      score: row.score,
      maxScore: row.maxScore,
      outcome: OutcomeSchema.parse(row.outcome),
    },
    aiDiagnosisLayer: safeParseJson<unknown>(row.aiDiagnosisJson, null),
    teacherLayer: {
      teacherComment: row.teacherComment,
    },
  };
}
