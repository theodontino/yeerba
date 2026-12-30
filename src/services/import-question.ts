import type {Prisma} from "@/generated/prisma/client";
import {randomUUID} from "node:crypto";
import {optionLines,imageRefs} from "@/lib/question-bank/paper-images";
import {ServiceError} from "./service-error";

export type Receipt={id:string;materialId:string;fingerprint:string;originalJson:string;imagesJson:string;issues:string};
export function importFields(input:Receipt) {
  const raw=JSON.parse(input.originalJson);
  const images=JSON.parse(input.imagesJson) as {ref:string;id:string}[];
  const text=(s:string)=>raw.web?s.replace(/〔(图\d+)〕/g,"![]($1)"):s;
  const stem=text(String(raw.stem||raw.raw_text||""));
  const options=optionLines(raw.options_json||"[]").map(text);
  const answer=text(raw.answer||"")||null,analysis=text(raw.analysis||"")||null;
  const status=answer&&analysis?"complete":"pending_supplement";
  const no=String(raw.q_num||"q"+(raw.q_seq??input.id));
  return {no,sectionTitle:raw.section_title||null,status,stem,options,answer,analysis,
    ids:[...new Set(images.map(i=>i.id))],position:Number.isSafeInteger(raw.q_seq)?raw.q_seq:null};
}

// Web archive and local imports enter the same question/version store.
// importId is an immutable source receipt, never a second editable question.
export async function importQuestion(tx:Prisma.TransactionClient, input: Receipt){
  const {id,materialId,fingerprint,originalJson,imagesJson,issues}=input;
  const existing=await tx.questionSourceAppearance.findUnique({where:{importId:id}});
  if(existing){
    if(existing.materialId!==materialId||existing.originalJson!==originalJson)throw new ServiceError("来源版本已变更，请先核对原件",409);
    return false;
  }
  const f=importFields(input);
  const questionId=randomUUID(),version=randomUUID();
  const raw=JSON.parse(originalJson);
  const refs=new Set(JSON.parse(imagesJson).map((im:{ref:string})=>im.ref));
  if(raw.web && imageRefs([f.stem,...f.options,f.answer,f.analysis].join("\n")).some(ref=>!refs.has(ref)))
    throw new ServiceError("网页图片引用与原件不符",400);
  await tx.question.create({data:{id:questionId,currentVersionId:version,reviewState:"unreviewed",analysisStatus:f.status,
    versions:{create:{id:version,versionNumber:1,createdBy:"import",changeKind:"initial_capture",
      stemText:f.stem,answerText:f.answer,analysisText:f.analysis,analysisStatus:f.status,
      optionsJson:JSON.stringify(f.options),diagramAssetIdsJson:JSON.stringify(f.ids)}},
    appearances:{create:{materialId,locatorFingerprint:fingerprint,questionNo:f.no,sectionTitle:f.sectionTitle,position:f.position,
      origin:"import",importId:id,originalJson,imagesJson,issues}}}});
  return true;
}
