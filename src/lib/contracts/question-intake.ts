import { z } from "zod";
import { sharedTaskTarget, taskSuggestion } from "./material-review";
import { dimensions } from "./question-network";
import { RegionRectSchema } from "./question-bank";

const word = z.string().trim().min(1).max(120);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const label = z.strictObject({
  dimension: word.refine((d) => Object.hasOwn(dimensions, d), "标注维度不支持"),
  tag: word,
  part: z.string().trim().max(80),
  evidence: z.string().trim().max(320),
});
const relation = z.strictObject({
  peer: word,
  kind: z.enum(["progression", "variant", "same_source", "near", "isomorphic"]),
  reason: z.string().trim().min(1).max(300),
});
export const noteSchema = z.strictObject({
  labels: z.array(label).max(150),
  score: z.number().finite().positive().max(1000).nullable(),
  noPrerequisites: z.boolean(),
  imageNotes: z.array(z.string().trim().max(1000)).max(24),
  excluded: z.boolean(),
  relation: relation.nullable(),
  duplicate: z.enum(["separate", "reuse"]).nullable(),
});
export const examSchema = z.strictObject({
  paperKey: z.string().trim().min(1).max(200),
  school: word,
  district: word,
  kind: word,
  year: z.int().min(1900).max(2200),
});
export type ExamSource = z.infer<typeof examSchema>;
export type IntakeNote = z.infer<typeof noteSchema>;
export type IntakeLabel = z.infer<typeof label>;
type Suggestion = { labels: IntakeLabel[]; relation?: z.infer<typeof relation> };
export const solutionDraft = z.strictObject({
  answer: z.string().trim().min(1).max(4000),
  explanation: z.string().trim().min(1).max(6000),
  caution: z.string().trim().max(500).optional(),
});
export type SolutionDraft = z.infer<typeof solutionDraft>;
export type AnswerHold = { ref: string; part: string; reason: string };
export type IntakeSolution = {
  questionHash: string;
  draft?: SolutionDraft;
  held?: AnswerHold[];
};
export type IntakeState = {
  briefs?: Record<string,{text:string;keywords:string[];issue?:string}>;
  agentPaper?: {
    archiveNote?: string;
    expected: string[];
    delivered: string[];
    delegated: number;
    peerRevision?: string;
    read: number[];
    sourcePages: number[];
    // One record per indexed source page. Absence means the page still needs indexing.
    answerStart?: number;
    inspectPages?: number[];
    rasterPages?: number[];
    catalogSize?: number;
    catalog?: Record<string, { questions: string[]; answers: string[] }>;
  };
  layout?: { by:"qwen"|"agent";kind:string };
  notes?: Record<string, IntakeNote>;
  suggestions?: Record<string, Suggestion>;
  // Teacher review only. Never use as an original answer or a publishing default.
  solutions?: Record<string, IntakeSolution>;
  // Survives app restarts. No credentials, prompts or private model replies.
  work?: Record<string, { source: "local" | "agent"; stamp: string; remaining: string[] }>;
  lastAgentReturn?: string;
  exam?: ExamSource | null;
};
export type IntakeProgress = {
  archiveNote?:string;
  coverage?:import("@/lib/question-bank/intake-coverage").Coverage;
  agentPaper?: { read:number; pages:number; expected:number; delegated:number; missing:string[] };
  total: number;
  layout?:string;
  completed: string[];
  remaining: string[];
  partial: string[];
  held: { no: string; reason: string }[];
  review: {answer:string[];figure:string[];drafts?:string[];pendingSolutions?:string[];withheld?:string[]};
  running?: { source: "local" | "agent"; numbers: string[]; stopping: boolean; locating?:boolean; solving?:boolean };
  message?: string;
};
const responseItem = z.strictObject({
  ref: z.string().regex(/^T[1-9]\d{0,3}$/),
  labels: z.record(z.string().max(48),z.array(z.string().trim().min(1).max(120)).max(24)),
});
export const intakeWorkOp = z.strictObject({
  operation: z.literal("work_question_intake"),
  action: z.enum(["status","take","submit","release","local","pause","find","suggest","desk"]),
  tool:z.enum(["help","paper","key","review","draft","preview","deliver"]).optional(),
  params:z.record(z.string(),z.unknown()).optional(),
  revision:z.string().max(128).optional(),
  target: sharedTaskTarget.optional(),
  suggestion: taskSuggestion.optional(),
  query:z.string().trim().min(1).max(100).optional(),
  offset:z.int().nonnegative().optional(),
  materialId: word,
  limit: z.int().min(1).max(500).optional(),
  ticket: z.string().uuid().optional(),
  results: z.array(z.strictObject({
    no: word,
    items: z.array(responseItem).max(80),
    unresolved: z.array(z.string().max(10)).max(80).optional(),
  })).min(1).max(5).optional(),
});
export type IntakeWorkRequest = z.infer<typeof intakeWorkOp>;
export const localWorkAction = z.strictObject({
  action: z.enum(["runLocal","pauseWork"]),
  batch: z.boolean().optional(),
  revision,
  limit: z.int().min(1).max(500).optional(),
});
export type IntakeRow = {
  no: string;
  solution?: SolutionDraft;
  comparison?: SolutionDraft;
  answerHolds?: AnswerHold[];
  unfinished?: number;
  note: IntakeNote;
  gaps: string[];
  warnings: string[];
  parts: string[];
  images: string[];
  duplicate?: { questionId: string; versionId: string; reusable: boolean; title: string; stem: string };
  similar?: { no: string; basis: string };
  suggested?: Suggestion;
  hasEdits: boolean;
};
export const editIntake = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("annotate"), revision, no: word, note: noteSchema }),
  z.strictObject({ action: z.literal("combineSuggestions"), revision }),
  z.strictObject({ action: z.literal("source"), revision, exam: examSchema.nullable() }),
  z.strictObject({
    action: z.literal("locate"),
    revision,
    no: word,
    regions: z.array(RegionRectSchema).min(1).max(20),
    splitFrom: word.optional(),
  }),
  z.strictObject({ action: z.literal("merge"), revision, no: word, other: word }),
]);
export const publishIntake = z.strictObject({
  action: z.literal("publish"),
  revision,
  confirmed: z.literal(true),
  selected: z
    .array(z.strictObject({ no: word, stamp: revision }))
    .min(1)
    .max(100),
});
export type IntakeSheet = {
  rows: Array<IntakeRow & { stamp: string }>;
  exam: ExamSource | null;
  canConfirm: boolean;
};
export const intakeSuggestionOp = z.strictObject({
  operation: z.literal("submit_intake_annotations"),
  materialId: word,
  revision,
  items: z
    .array(
      z.strictObject({
        no: word,
        labels: z.array(label.extend({ evidence: z.string().trim().min(1).max(320) })).max(100),
        relation: relation.optional(),
      }),
    )
    .min(1)
    .max(20),
});
export type IntakeResult = {
  added: number;
  reused: number;
  unchanged: number;
  failed: { no: string; reason: string }[];
  ids: string[];
};
