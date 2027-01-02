import { z } from "zod";

const id = z.string().trim().min(1).max(200);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const coord = z.number().min(0).max(1000);
export const figureInput = z.strictObject({
  ref: z.string().regex(/^(?:fig-[a-zA-Z0-9_-]{1,48}|crop-[a-f0-9]{24})$/).describe("在对应选项、表格或题干原位写 ![图](fig-A)"),
  page: z.int().positive(), top: coord, bottom: coord, left: coord, right: coord,
});
export type Figure = z.infer<typeof figureInput>;

export const candidateEdit = z.strictObject({
  questionNo: id,
  figures: z.array(figureInput).optional(),
  focus: z.string().trim().max(160).optional(),
  stemText: z.string().trim().min(1).max(10000),
  sharedStemText: z.string().trim().nullable().optional(),
  materials:z.array(z.strictObject({id,groupId:id.optional(),text:z.string().trim().min(1)})).optional(),
  options: z.array(z.string().trim().max(2000)).max(20),
  answerText: z.string().trim().max(10000).nullable(),
  analysisText: z.string().trim().max(20000).nullable(),
});
const proposedItem = z.strictObject({
  no: id,
  focus: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(1).max(320),
});
export const selectionOp = z.strictObject({
  operation: z.literal("submit_question_selection"),
  materialId: id,
  revision,
  items: z.array(proposedItem).min(1).max(100),
});
export type MaterialReview = {
  checks?: Array<{
    target: SharedTaskTarget;
    suggestion: TaskSuggestion;
    quote: string;
    questionHash: string;
    outdated?: boolean;
  }>;
  proposal?: { items: z.infer<typeof proposedItem>[]; outdated?: boolean; fromRevision: string };
  adopted?: z.infer<typeof proposedItem>[];
  companion?: { id: string; title: string; fileAssetId: string; sha256: string };
  saved?: string[];
  focus?: Record<string, string>;
  lastEdited?: string;
  shared?: boolean;
  shareCrops?: boolean;
  excludeAgentSearch?: boolean;
  sequence?: string[];
  updatedAt?: string;
};
export const reviewAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("decide"), adopt: z.boolean(), revision }),
  z.strictObject({ action: z.literal("closeCheck"), index:z.int().nonnegative(), revision }),
  z.strictObject({ action: z.literal("prepare"), revision, answerId: id.optional() }),
  z.strictObject({ action: z.literal("edit"), revision, items: z.array(candidateEdit).min(1).max(100) }),
  z.strictObject({ action: z.literal("share"), revision, shared: z.boolean(), shareCrops: z.boolean().optional() }),
  z.strictObject({ action: z.literal("sequence"), revision, sequence: z.array(id).min(1).max(200) }),
]);
export const sharedTaskTarget = z.strictObject({
  origin:z.enum(["bank","inbox"]).optional(),
  recordId:id.optional(),
  materialId: id,
  revision,
  no: id,
  part: z.string().max(80),
  ref: z.string().regex(/^T[1-9]\d{0,3}$/),
});
export type SharedTaskTarget = z.infer<typeof sharedTaskTarget>;
export const taskSuggestion = z.strictObject({
  field: z.enum(["stem", "answer", "diagram", "tag"]),
  reason: z.string().trim().min(1).max(500),
  proposedText: z.string().trim().min(1).max(3000),
});
export type TaskSuggestion = z.infer<typeof taskSuggestion>;
export const collectionOp = z.strictObject({
  operation: z.literal("get_question_collection"),
  search: id.optional(),
  query: z.string().trim().min(1).max(100).optional().describe("在已授权题库中按设问检索，待核题也有稳定的 questionId 和 versionId。空格同时满足，| 任选，? 优先，- 排除。可用 materialId 限定单卷。"),
  tool: z.enum(["preview","review","answer_preview"]).optional().describe("按 target 取已授权的题面图 preview、已收录题的答案解析图 answer_preview 或待核建议 review。图序见 previewIndex"),
  target: sharedTaskTarget.optional().describe("原样传回一条命中的 target，按当前授权范围及来源版本核对该问"),
  revision: revision.optional(),
  materialId: id.optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(20).default(10),
});
