import { z } from "zod";
import {sharedTaskTarget} from "./material-review";

const id=z.string().trim().min(1).max(200);
export const pickRequest=z.strictObject({
  target:sharedTaskTarget.optional().describe("原样交回 find 的 target，默认保留整题"),
  questionId:id.optional(),versionId:id.optional(),
  reason:z.string().trim().max(400).optional(), excerpt:z.boolean().optional().describe("摘取 target 中的指定小问"),
});
export type PickRequest=z.infer<typeof pickRequest>;
export type PickRow={
  key:string; questionId:string; versionId:string; stem:string; title:string; reason:string;
  options:string[]; answer:string; analysis:string; type:string; difficulty:string; topic:string;
  location:string; href:string; part:string; images:string[]; warning:string;
  decisionNote?:string; candidateRef?:string; target?:z.infer<typeof sharedTaskTarget>; author:"agent"|"teacher";
};
export type Tray={
  revision:number; items:PickRow[]; recommended:PickRow[]; title:string; shared:boolean;
  generated?:string; canRestore?:boolean;
};
export const trayAction=z.strictObject({
  action:z.enum(["add","arrange","restore","reset","generate","share","fromDraft","decision"]),
  expectedRevision:z.number().int().nonnegative(), requestKey:id, title:id.optional(),
  picks:z.array(pickRequest).max(100).optional(), order:z.array(z.string().max(1200)).max(100).optional(),
  decision:z.strictObject({key:z.string().min(1).max(1200),note:z.string().trim().max(180)}).optional(),
  clear:z.boolean().optional(), shared:z.boolean().optional(),draftId:id.optional(),
});
export type TrayAction=z.infer<typeof trayAction>;
export const candidateKey=(id:string)=>"picked-"+id;
