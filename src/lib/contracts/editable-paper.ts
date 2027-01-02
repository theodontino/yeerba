import { imageRefs } from "@/lib/question-bank/paper-images";
import { promptLayout } from "@/lib/question-bank/prompt-layout";
import {pickRequest,candidateKey,type PickRow,type Tray} from "./live-basket";
import {z} from "zod";
import {PaperSelectionSchema} from "./paper-catalog";

const id=z.string().trim().min(1).max(200);
const text=z.string().max(30000);
export const paperSource=z.strictObject({
  questionId:id,versionId:id,part:z.string().trim().max(200).optional(),
});
export const paperItem=z.strictObject({
  itemId:id.optional().describe("卷内题目身份。新增交给 叶儿粑 分配，续改按此定位，不用显示题号"),
  kind:z.enum(["bank","excerpt","adapted","original","candidate"]).describe("原题只传一个固定来源。摘问或改编传来源和卷内题面。原创不挂原题"),
  sources:z.array(paperSource).max(20).default([]),
  candidateRef:id.optional(),candidatePart:id.optional(),
  title:z.string().trim().max(120).default(""),
  section:z.string().trim().max(100).default(""),
  stem:text.default(""), options:z.array(z.string().max(8000)).max(30).default([]),
  answer:text.default(""),analysis:text.default(""),note:z.string().max(4000).default("").describe("仅用于教师版的教法备注"),
  points:z.number().min(0).max(1000).multipleOf(.5).default(1),
  provisionalPoints:z.boolean().optional().describe("题源未提供配分，采用暂定值。明确设置分值后清除。"),
  lines:z.int().min(0).max(20).default(2),
  columns:z.int().min(1).max(4).default(1),
  spaceStyle:z.enum(["blank","line","grid"]).default("blank"),
  topNote:z.string().max(4000).default(""),
  partPoints:z.array(z.number().min(0).max(1000).multipleOf(.5)).max(50).default([]),
  pageBreak:z.boolean().default(false),
});
export const paperBody=z.strictObject({
  title:id,minutes:z.int().min(1).max(600).optional(),
  instructions:z.string().max(1000).default(""),
  selection:PaperSelectionSchema.default({subject:"chemistry",searchText:"",focusTags:[],capabilityTags:[],excludedKnowledgeTags:[],lessonMode:"sync"}),
  items:z.array(paperItem).min(1).max(100),
});
// Zod 4 applies defaults even inside .partial(). A one-field edit must not reset the rest.
export const draftFields=z.strictObject({
  kind:paperItem.shape.kind.optional(), sources:paperItem.shape.sources.removeDefault().optional(),
  title:paperItem.shape.title.removeDefault().optional(),section:paperItem.shape.section.removeDefault().optional(),
  stem:text.optional(),options:paperItem.shape.options.removeDefault().optional(),answer:text.optional(),analysis:text.optional(),
  note:paperItem.shape.note.removeDefault().optional(),points:paperItem.shape.points.removeDefault().optional(),
  lines:paperItem.shape.lines.removeDefault().optional(),columns:paperItem.shape.columns.removeDefault().optional(),
  pageBreak:z.boolean().optional(),
  spaceStyle:paperItem.shape.spaceStyle.removeDefault().optional(),topNote:paperItem.shape.topNote.removeDefault().optional(),
  partPoints:paperItem.shape.partPoints.removeDefault().optional(),
});
export const draftChange=z.strictObject({
  action:z.enum(["edit","replace","insert","remove","move"]),
  itemId:id.optional(),afterId:id.nullable().optional(),
  item:draftFields.optional(),
});
export const paperDraftOp=z.strictObject({
  operation:z.literal("paper_draft"),
  action:z.enum(["list","read","create","patch","basket","recommend"]),
  picks:z.array(pickRequest).min(1).max(100).optional().describe("recommend 向常驻篮追加。每项传 target 或 questionId + versionId，可附 reason"),
  search:z.string().trim().max(200).optional(),limit:z.int().min(1).max(50).optional(),offset:z.int().nonnegative().optional(),
  draftId:id.optional(),revision:z.int().positive().optional().describe("read 可指定旧修订，默认最新"),
  expectedRevision:z.int().nonnegative().optional(),requestKey:id.optional().describe("写入必填，重试沿用"),
  title:id.optional(),minutes:z.int().min(1).max(600).optional(),instructions:z.string().max(1000).optional(),
  selection:PaperSelectionSchema.optional(),
  items:z.array(paperItem.extend({points:draftFields.shape.points})).min(1).max(100).optional().describe("仅 create 使用。未配分的题以暂定分值进入草稿"),
  changes:z.array(draftChange).max(200).optional().describe("patch 按 itemId 逐条修改。insert 和 move 用 afterId 定位，null 表示最前。edit 只传需要改的字段。"),
});
export const savePaperDraft=z.strictObject({
  draftId:id.optional(),expectedRevision:z.int().nonnegative(),requestKey:id,shared:z.boolean(),body:paperBody,
});
export const approvePaperDraft=z.strictObject({
  draftId:id,expectedRevision:z.int().positive(),digest:id,requestKey:id,
  collect:z.array(id).max(100).default([]),
});
export type PaperDraftOp=z.infer<typeof paperDraftOp>;
export type DraftSource=z.infer<typeof paperSource>;
export type DraftItem=z.infer<typeof paperItem>&{itemId:string};
export type DraftBody=Omit<z.infer<typeof paperBody>,"items">&{items:DraftItem[]};
export const itemRefs=(item:DraftItem)=>{
  if(!item.candidateRef)return item.sources;
  const projection={questionId:item.sources[0]?.questionId??"",versionId:candidateKey(item.candidateRef),part:item.candidatePart};
  return item.sources.length<=1?[projection]:[...item.sources,projection];
};
export type DraftIssue={itemId:string;warnings:string[];blockers:string[]};
export type DraftView={
  classroomPaperId?:string;
  draftId:string; revision:number; digest:string; shared:boolean; author:"agent"|"teacher";
  body:DraftBody; issues:DraftIssue[]; url:string; paperId:string|null;
  sources:Record<string,{outline?:import("@/lib/question-bank/prompt-outline").Outline;common?:string;version:number;locations:string[];stem:string;options:string[];answer:string;analysis:string;images:string[];answerImages:string[];difficulty?:string;scan?:string}>;
  initial?:Pick<Tray,"revision"|"items"|"recommended">;changed:string[]; updatedAt:string;
};
// A revision author may have changed only the layout. Compare the actual answer
// with the pinned source without assigning authorship to a teacher or assistant.
export function paperAnswerLabel(item:DraftItem,sources:DraftView["sources"]){
  if(!item.answer.trim())return "本卷答案待补";
  const refs=itemRefs(item);
  if(!refs.length)return "本卷答案来源未标明";
  if(refs.length>1)return "本卷答案涉及多个题源";
  const source=sources[refs[0].versionId];
  if(!source)return "本卷答案来源未标明";
  if(!source.answer.trim())return "本卷另附答案，题源未附答案";
  if(item.answer.trim()===source.answer.trim())return "与题源答案一致";
  return refs[0].part?"本卷小问答案，参照题源核对":"本卷答案与题源不同";
}
export type DraftSummary=Pick<DraftView,"draftId"|"revision"|"shared"|"author"|"url"|"updatedAt"|"paperId">&{title:string;count:number;points:number;provisionalPoints?:boolean};
export const paperCode=(id:string)=>"YB-"+id.replace(/[^A-Za-z0-9]/g,"").slice(-10).toUpperCase();
export const paperKinds={candidate:"待核题",bank:"原题",excerpt:"摘问",adapted:"改编",original:"原创"};

// Preserve the exact same source and image bindings on every path into a draft.
export function pickItem(p:PickRow){
  const score=p.points===undefined ? {provisionalPoints:true}:{points:p.points};
  if(p.candidateRef){
    const picture=p.scan??(imageRefs([p.stem,...p.options].join("\n")).length?"":p.images.map(id=>"![]("+id+")").join("\n"));
    return paperItem.parse({...score,kind:p.part?"excerpt":"candidate",candidateRef:p.candidateRef,
      sources:p.questionId.startsWith("candidate-")?[]:[{questionId:p.questionId,versionId:p.versionId,part:p.part||undefined}],
      candidatePart:p.part||undefined,stem:picture&&!p.part?picture:p.stem,options:picture&&!p.part?[]:p.options,
      title:p.type,answer:p.answer,analysis:p.analysis,note:p.reason});
  }
  return paperItem.parse({...score,kind:p.part?"excerpt":"bank",sources:[{questionId:p.questionId,versionId:p.versionId,part:p.part||undefined}],
    ...(p.part?{stem:p.stem,options:p.options,answer:p.answer}:{}),title:p.type,note:p.reason});
}

// Only substitute a full capture for an unchanged bank item. Layout edits are
// independent of content. A teacher's adapted prompt always takes precedence.
export function draftPrompt(item: DraftItem, sources: DraftView["sources"], previous?:DraftItem) {
  // Collapse only explicitly shared text of consecutive original questions.
  const common=(row:DraftItem)=>{
    if(row.kind!=="bank"&&row.kind!=="candidate")return;
    const source=sources[itemRefs(row)[0]?.versionId];
    if(source?.common&&row.stem===source.stem&&row.stem.startsWith(source.common+"\n")&&!source.scan)return source.common;
  };
  const shared=common(item);
  if(previous && !item.pageBreak && previous.section===item.section && shared && shared===common(previous)){
    return promptLayout(item.stem.slice(shared.length+1),item.options,true);
  }
  const original = item.kind === "bank" && item.sources.length === 1
    ? sources[item.sources[0].versionId] : undefined;
  if (original?.scan && original.stem === item.stem &&
    original.options.length === item.options.length && original.options.every((v, k) => v === item.options[k])) {
    return { stem: original.scan, options: [] };
  }
  return promptLayout(item.stem, item.options, true);
}
