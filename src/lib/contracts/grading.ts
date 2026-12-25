import {z} from "zod";

const id=z.string().trim().min(1).max(200);
export const mark=z.strictObject({
  no:z.int().positive().max(100), answer:z.string().max(6000).default(""),
  score:z.number().min(0).max(1000).multipleOf(.5).nullable(),
  reason:z.string().trim().max(1000), uncertain:z.boolean().default(false),
  assistance:z.enum(["independent","prompted","unknown"]).default("unknown"),
  parts:z.array(z.number().min(0).max(1000).multipleOf(.5)).max(50).optional(),
});
export const pageMarks=z.strictObject({
  marks:z.array(mark).max(100),
  issue:z.string().trim().max(400).default(""),
  name:z.string().trim().max(80).optional(),
  number:z.string().trim().max(60).optional(),
});
const version=z.int().positive();
export const gradeOp=z.strictObject({
  operation:z.literal("grade_papers"),
  action:z.enum(["list","read","page","submit"]).describe("list 查共享批次，read 取评分依据，page 读待判图，submit 交回一页的建议。不能确认成绩"),
  batchId:id.optional(),pageId:id.optional(),expectedRevision:version.optional(),
  proposal:pageMarks.optional().describe("只交回该页待判题，按 no 填写实际作答和评分依据。看不清给 null 并写 issue。备用卡只抄姓名、学号，不自认身份"),
});
export const teacherSheetOp=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("create"),paperId:id,classId:id,sessionId:id.optional(),spares:z.int().min(0).max(40).default(2),requestKey:id,shared:z.boolean().default(false)}),
  z.strictObject({action:z.literal("share"),batchId:id,expectedRevision:version,shared:z.boolean()}),
  z.strictObject({action:z.literal("edit"),batchId:id,pageId:id,expectedRevision:version,token:id,page:version,grading:pageMarks}),
  z.strictObject({action:z.literal("ignore"),batchId:id,pageId:id,expectedRevision:version,ignore:z.boolean()}),
  z.strictObject({action:z.literal("bind"),batchId:id,expectedRevision:version,token:id,studentId:id.optional(),register:z.strictObject({name:z.string().trim().min(1).max(80),number:z.string().trim().min(1).max(60)}).optional()}),
  z.strictObject({action:z.literal("confirm"),batchId:id,expectedRevision:version,students:z.array(id).min(1).max(500)}),
]);
export type TeacherSheetOp=z.infer<typeof teacherSheetOp>;
export type GradeOp=z.infer<typeof gradeOp>;
export type Mark=z.infer<typeof mark>;
export type PageMarks=z.infer<typeof pageMarks>;
export type Card={token:string;studentId:string|null;name:string;number:string;spare:boolean};
export type Box={no:number;top:number;height:number;options:number;points:number;partPoints:number[]};
export type Layout=Box[][];
export type Reading={token:string|null;page:number|null;issue:string;marks:Mark[];aligned:boolean;spare?:boolean};
export type PageView={
  id:string;revision:number;token:string|null;page:number|null;issue:string;
  marks:Mark[];name?:string;number?:string;filePage:number;ignored:boolean;
  confirmed:boolean;agent:boolean;edited:boolean;needed:number[];local:number[];
};
export type SheetInfo={id:string;code:string;title:string;paperId:string;className:string;shared:boolean;revision:number;expectedPages:number};
export type SheetProgress={
  total:number;receivedPages:number;missing:number;review:number;ready:number;confirmed:number;
  incomplete:number;duplicates:number;unclaimedPages:number;extraPages:number;exceptions:number;
};
export type SheetDesk=SheetInfo&{
  progress:SheetProgress;
  layout:Layout;roster:Card[];pages:PageView[];
  students:{studentId:string;name:string;number:string;state:"ready"|"review"|"missing"|"confirmed";reasons:string[];missingPages:number[];duplicatePages:number[];pageIds:string[];score:number|null;marks:Mark[]}[];
  key:{no:number;answer:string;points:number;stem:string;partPoints:number[]}[];
};
export type Setup={classes:{id:string;label:string;sessions:{id:string;label:string}[]}[];batches:SheetInfo[]};
