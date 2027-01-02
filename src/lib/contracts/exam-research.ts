import { z } from "zod";
import type { ExamCoverage, ExamKnowledgeNode, ExamMaterial } from "./exam-coverage";

const word = z.string().trim().min(1).max(200);
const year = z.int().min(1900).max(2200);
export const roles = ["direct", "option", "context", "unknown"] as const;
const role = z.enum(roles);
const amount = z.number().min(0).max(1000).nullable();
export const examFilter = z.strictObject({
  district: word.optional(),
  school: word.optional(),
  course: word.optional(),
  kind: word.optional(),
  from: year.optional(),
  to: year.optional(),
  paperKey: word.optional(),
  search: word.optional(),
  role: role.optional(),
  classId: word.optional(),
});
export type ExamFilter = z.infer<typeof examFilter>;
const changeFields = {
  topic: word,
  pattern: word,
  role,
  option: z.string().trim().max(40),
  ability: z.string().trim().max(160),
  points: amount,
};
export const reviseExam = z.strictObject({
  action: z.literal("revise"),
  appearanceId: word,
  versionId: word,
  revision: z.int().positive(),
  id: z.string().max(600),
  ...changeFields,
});
export type ExamRole = z.infer<typeof role>;
export type ExamRow = {
  id: string;
  paperKey: string;
  year: number;
  no: string;
  part: string;
  questionId: string;
  versionId: string;
  appearanceId: string;
  revision: number;
  strand?: string;
  focus?: string;
  topic: string;
  pattern: string;
  role: ExamRole;
  option: string;
  ability: string;
  points: number | null;
  source: "agent" | "teacher" | "official";
  sourceTitle?: string;
  evidence: string;
  link: string;
  target?: import("./material-review").SharedTaskTarget;
  locations: { title: string; no: string; page: number | null }[];
  coverage?: ExamCoverage;
  materials?: ExamMaterial[];
};
export type ExamPaper = {
  key: string;
  school: string;
  district: string;
  year: number;
  course: string;
  kind: string;
  title: string;
  questions: number;
  copies: number;
  missing: number;
};
export type ExamReport = {
  facets: {
    districts: string[];
    schools: string[];
    courses: string[];
    kinds: string[];
    years: number[];
    classes: { id: string; label: string }[];
  };
  papers: ExamPaper[];
  rows: ExamRow[];
  knowledge: ExamKnowledgeNode[];
  matrix: {
    topic: string;
    pattern: string;
    years: { year: number; samples: number; hits: number; count: number; rowIds: string[] }[];
  }[];
  totals: {
    papers: number;
    questions: number;
    parts: number;
    positions: number;
    knownScores: number;
    points: number | null;
    unmapped: number;
    stale: number;
    incomplete: number;
  };
  classId?: string;
};

// Store task judgments together with the immutable source attribution revision.
// A row may describe just one option. Points remain unknown unless supplied.
export const examLine = z.strictObject({
  strand: word.optional().describe("知识点所属板块，不改教师词典"),
  focus: z.string().trim().min(1).max(60).optional().describe("简写题材或关键对照，供跨年查看"),
  part: z.string().trim().max(100).default(""),
  ref: z
    .string()
    .regex(/^T[1-9]\d{0,3}$/)
    .optional(),
  topic: word,
  pattern: word,
  role: role.default("unknown"),
  option: changeFields.option.default(""),
  ability: changeFields.ability.default(""),
  points: amount.default(null),
});
export const examSheet = z.strictObject({
  course: word,
  canonicalNo: word,
  expectedQuestions: z.int().positive().optional(),
  copy: z.boolean().default(false),
  lines: z
    .array(examLine.extend({ source: z.enum(["agent", "teacher", "official"]), sourceTitle: word.optional() }))
    .max(250),
});
export type ExamSheet = z.infer<typeof examSheet>;
export const examRegistration = z.strictObject({
  paperKey: word.describe("同一场考试的稳定标识，多个版本沿用；不同场次分开。"),
  school: word,
  district: word,
  kind: word,
  year,
  course: word.describe("年级与学期，如高一上"),
  materialId: word,
  expectedQuestions: z
    .int()
    .min(1)
    .max(5000)
    .optional()
    .describe("整场考试应有的大题数。合订本分卷时填写该场数量，默认按当前来源可见大题数"),
  questions: z
    .array(
      z.strictObject({
        appearanceId: word,
        versionId: word,
        revision: z.int().nonnegative(),
        canonicalNo: word.optional().describe("同场统一题位，默认原题号；重号须含分节名"),
        copy: z.boolean().optional().describe("已核对的同场副本，必须已有对应统一题位，仅追加出处"),
        lines: z
          .array(examLine)
          .max(250)
          .optional()
          .describe("按 source 返回的 part/ref 交回，含多个考点时可重复引用同一问。未给部分保留原有建议。"),
      })
    )
    .min(1)
    .max(300),
});
export const examReadOp = examFilter.extend({
  operation: z.literal("research_exams"),
  view: z.enum(["summary", "rows", "knowledge", "source"]).optional(),
  materialId: word.optional().describe("source 按原件读整卷当前题位及建议，供登记或修订"),
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(100).optional(),
});
export const examWriteOp = examRegistration.extend({ operation: z.literal("register_exam") });
export const examTeacherOp = z.discriminatedUnion("action", [
  reviseExam,
  z.strictObject({
    action: z.literal("import"),
    source: z.enum(["teacher", "official"]),
    sourceTitle: word,
    items: z
      .array(reviseExam.omit({ action: true }))
      .min(1)
      .max(1000),
  }),
]);
export type ExamTeacherOp = z.infer<typeof examTeacherOp>;
