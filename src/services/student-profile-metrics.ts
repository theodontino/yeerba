import { createHash } from "node:crypto";
import { type ResponseClassification } from "@/lib/contracts/question-bank";
import { type RateMetric } from "@/services/question-matrix-service";

const KNOWLEDGE_CAPABILITY_DIMENSIONS = new Set([
  "knowledge_point",
  "knowledge",
  "prerequisite_knowledge",
  "prerequisite",
  "知识点",
  "前置知识",
  "前置知识点",
  "capability",
  "ability",
  "能力",
  "学科能力",
  "核心素养",
]);

export function normalizeTextKey(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

export function isKnowledgeOrCapabilityDimension(dimension: string): boolean {
  return KNOWLEDGE_CAPABILITY_DIMENSIONS.has(normalizeTextKey(dimension));
}

export function makeRate(numerator: number, denominator: number): RateMetric {
  return {
    numerator,
    denominator,
    ratio: denominator > 0 ? numerator / denominator : null,
    display: `${numerator}/${denominator}`,
  };
}

export function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function emptyClassificationCounts(): Record<ResponseClassification, number> {
  return {
    independent_correct: 0,
    prompted_correct: 0,
    prompted_wrong: 0,
    independent_wrong: 0,
    missing: 0,
    unknown: 0,
  };
}

export interface LinkedObservationSummary {
  id: string;
  kind: string;
  topic: string;
  title: string;
  evidenceSummary: string;
  status: string;
  lastDetectedAt: string;
}

export const ERROR_AND_PROMPTED_CLASSIFICATIONS = new Set<ResponseClassification>([
  "independent_wrong",
  "prompted_wrong",
  "prompted_correct",
  "missing",
]);
