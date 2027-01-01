import {z} from "zod";

const id=z.string().trim().min(1).max(200);
const no=z.int().positive().max(100);
// Keep the print geometry and the original paper. Only a classroom batch can override its grading scope.
export const teachingScope=z.strictObject({
  basis:z.string().trim().min(1).max(500),
  skip:z.array(no).max(100).default([]),
  inspectChoices:z.boolean().default(false),
  replace:z.array(z.strictObject({no,box:no,title:id,stem:z.string().trim().min(1).max(2000),
    answer:z.string().trim().min(1).max(2000),rubric:z.string().trim().min(1).max(1000)})).max(100).default([])
});
export type TeachingScope=z.infer<typeof teachingScope>;
export const mark=z.strictObject({
  no,unscored:z.enum(["blank","unclear"]).optional().describe("实授批次的整题留白或无法辨认须留空分数，不进分母，保留原答和原因。"), answer:z.string().max(6000).default(""),
  score:z.number().min(0).max(1000).multipleOf(.5).nullable(),
  reason:z.string().trim().max(1000), uncertain:z.boolean().default(false),
  assistance:z.enum(["independent","prompted","unknown"]).default("unknown"),
  assistanceBasis:z.string().trim().min(1).max(300).optional().describe("仅个人确证，例如教师的逐人记录。整班要求、对错或空白都不能证明个人独立性。"),
  parts:z.array(z.number().min(0).max(1000).multipleOf(.5)).max(50).optional(),
});
export const pageMarks=z.strictObject({
  marks:z.array(mark).max(100),
  issue:z.string().trim().max(400).default(""),
  name:z.string().trim().max(80).optional(),
  number:z.string().trim().max(60).optional(),
});
const version=z.int().positive();
// A classroom instruction applies to a question or part, never to the independence of every student.
export const lessonReview=z.strictObject({
  summary:z.string().trim().min(1).max(1200),
  next:z.array(z.string().trim().min(1).max(400)).max(6),
  guidance:z.array(z.strictObject({no,part:id.optional(),
    mode:z.enum(["answer_given","guided","independent_task","demonstration","mixed"]),
    evidence:z.string().trim().min(1).max(300)})).max(150),
});
export const modeLabel={answer_given:"已给答案",guided:"带讲或提示",independent_task:"要求独立",demonstration:"跟画或示范",mixed:"分步讲练"};
export type LessonReview=z.infer<typeof lessonReview>;
export type ReviewInfo=LessonReview & {jobId:string;revision:number;stale:boolean;pdfPath?:string};
const correction=z.strictObject({mark,reason:z.string().trim().min(1).max(500)});

export const gradeOp=z.strictObject({
  operation:z.literal("grade_papers"),
  action:z.enum(["issue","list","read","by_question","page","submit","sample","scope","resolve_scans","recap","correct"]).describe("issue 从已共享草稿直接生成本班卡，传 draftId、expectedRevision 和 classId，可选 sessionId、spares。read 取报告及任务，by_question 用 batchId、no 分页横看全班同题，可传 part 对照小问分，page 看题框，submit 交回逐题评分，sample 按 pageId 抽检已入库原答。"),
  duplicates:z.array(z.strictObject({keepPageId:id,duplicatePageId:id,reason:z.string().trim().min(1).max(400)})).min(1).max(100).optional().describe("resolve_scans 核对两页笔迹后选择保留页，另一页可恢复。如笔迹不同不得排除。"),
  recap:lessonReview.optional().describe("课堂批改小结，按题记录课堂提示和出处，不能推断个人独立性。传最新 expectedRevision 和 reviewRevision（首版 0）。"),
  reviewRevision:z.int().nonnegative().optional(),
  correction:correction.optional().describe("correct 只改指定 pageId 上一道题。expectedRevision 为批次修订。附原答、重判理由和改后分数，不能修改教师手改。"),
  teaching:teachingScope.optional().describe("课堂变更在收卷前以 scope 绑定本批次。skip 为未布置题号，replace 指明新题及原作答框，inspectChoices 用于涂点偏移需逐项看原图时。"),
  draftId:id.optional(),classId:id.optional(),sessionId:id.optional(),
  spares:z.int().min(0).max(40).optional(),
  offset:z.int().nonnegative().optional(),limit:z.int().positive().max(12).optional(),
  part:z.int().positive().max(50).optional().describe("by_question 小问序号从 1 开始，共用书写框不强切。"),
  no:no.optional().describe("page 指定题号时只取这一个实际作答框供转录，不带姓名栏、标准答案、判分。共框只取一次。"),
  batchId:id.optional(),pageId:id.optional(),expectedRevision:version.optional(),
  proposal:pageMarks.optional().describe("只交回该页待判题，按 no 填写实际作答和评分依据。看不清给 null 并写 issue。备用卡只抄姓名、学号，不自认身份"),
});
export const teacherSheetOp=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("create"),paperId:id,classId:id,sessionId:id.optional(),spares:z.int().min(0).max(40).default(2),requestKey:id,shared:z.boolean().default(false)}),
  z.strictObject({action:z.literal("share"),batchId:id,expectedRevision:version,shared:z.boolean()}),
  z.strictObject({action:z.literal("edit"),batchId:id,pageId:id,expectedRevision:version,token:id,page:version,grading:pageMarks}),
  z.strictObject({action:z.literal("correct"),batchId:id,pageId:id,expectedRevision:version,correction}),
  z.strictObject({action:z.literal("ignore"),batchId:id,pageId:id,expectedRevision:version,ignore:z.boolean()}),
  z.strictObject({action:z.literal("bind"),batchId:id,expectedRevision:version,token:id,studentId:id.optional(),register:z.strictObject({name:z.string().trim().min(1).max(80),number:z.string().trim().min(1).max(60)}).optional()}),
  z.strictObject({action:z.literal("confirm"),batchId:id,expectedRevision:version,students:z.array(id).min(1).max(500)}),
]);
export type TeacherSheetOp=z.infer<typeof teacherSheetOp>;
export type GradeOp=z.infer<typeof gradeOp>;
export type Mark=z.infer<typeof mark>;
export type PageMarks=z.infer<typeof pageMarks>;
export type Card={token:string;studentId:string|null;name:string;number:string;spare:boolean};
export type Box={teaching?:TeachingScope;no:number;top:number;height:number;options:number;points:number;partPoints:number[]};
export type Layout=Box[][];
export type Reading={duplicate?:{of:string;reason:string};token:string|null;page:number|null;issue:string;marks:Mark[];aligned:boolean;spare?:boolean};
export type PageView={
  id:string;revision:number;token:string|null;page:number|null;issue:string;
  duplicate?:Reading["duplicate"];history?:{by:string;reason:string;before:Mark;at:string}[];marks:Mark[];name?:string;number?:string;filePage:number;ignored:boolean;
  confirmed:boolean;agent:boolean;edited:boolean;needed:number[];local:number[];
};
export type SheetInfo={automatic?:boolean;id:string;code:string;title:string;paperId:string;className:string;shared:boolean;revision:number;expectedPages:number};
export type SheetProgress={
  absent:number;presentMissing:number;unknownMissing:number;attendanceConflicts:number;total:number;receivedPages:number;missing:number;review:number;ready:number;confirmed:number;
  incomplete:number;duplicates:number;unclaimedPages:number;extraPages:number;exceptions:number;
};
export type SheetDesk=SheetInfo&{
  progress:SheetProgress;reviewInfo?:ReviewInfo;sessionId?:string|null;
  layout:Layout;roster:Card[];pages:PageView[];
  students:{present?:boolean;studentId:string;name:string;number:string;state:"ready"|"review"|"missing"|"confirmed";scoredMax?:number;reasons:string[];missingPages:number[];duplicatePages:number[];pageIds:string[];score:number|null;marks:Mark[]}[];
  key:{no:number;answer:string;points:number;stem:string;partPoints:number[]}[];
};
export type Setup={classes:{id:string;label:string;sessions:{id:string;label:string}[]}[];batches:SheetInfo[]};
