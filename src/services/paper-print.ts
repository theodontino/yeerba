import {draftPrompt,paperCode,itemRefs,paperKinds,paperAnswerLabel,type DraftView} from "@/lib/contracts/editable-paper";
import {exposedSolution,privateItemText} from "@/lib/question-bank/prompt-safety";
import {imageRefs} from "@/lib/question-bank/paper-images";
import {loadQuestionImageAsset,printPicture,renderDocumentFile,type PrintPicture} from "./bank-pdf";
import {ServiceError} from "./service-error";

// Build the two payloads separately. The student renderer never receives answer text,
// teaching notes, provenance labels or solution-only image bytes.
export async function printPaper(view:DraftView,mode:"teacher"|"student",proof=false){
  const {body}=view;
  if (mode==="student" && (exposedSolution([body.title,body.instructions].join("\n")) || body.items.some(privateItemText)))
    throw new ServiceError("学生卷有答案或个人信息，请先分开。",409);
  const items=[];
  let size=0;
  for(const [index,i] of body.items.entries()){
    const {stem, options}=draftPrompt(i, view.sources,body.items[index-1]);
    const images:Record<string,PrintPicture>=Object.create(null);
    const refs=itemRefs(i);
    const members=refs.map(s=>view.sources[s.versionId]);
    const allowed=new Set(members.flatMap(s=>mode==="teacher"?[...s.images,...s.answerImages]:s.images));
    const parts=[stem,...options.map(o=>o.text),...(mode==="teacher"?[i.answer,i.analysis,i.note,i.topNote]:[])];
    for(const key of new Set(imageRefs(parts.join("\n")))){
      if(!allowed.has(key))throw new ServiceError("本卷含未绑定的图片",409);
      const image=await loadQuestionImageAsset(key);
      size+=image.length;
      if(size>40000000)throw new ServiceError("题图较多，请分卷导出",400);
      images[key]=await printPicture(image);
    }
    const sources=refs.map((s,k)=>[(members[k].locations[0]??"题库原题"),"v"+members[k].version,s.part].filter(Boolean).join(" ")).join(" / ");
    const warnings=view.issues[index]?.warnings;
    items.push({stem,options,images,q_type:i.title,points:i.points,partPoints:i.partPoints,
      provisionalPoints:proof&&!view.paperId&&!!i.provisionalPoints,
      section:body.items[index-1]?.section===i.section?"":i.section,
      columns:i.columns,lines:i.lines,spaceStyle:i.spaceStyle,pageBreak:index>0&&i.pageBreak,
      ...(mode==="teacher"?{answer:i.answer,analysis:i.analysis,note:i.note,topNote:i.topNote,
        source:[paperKinds[i.kind],sources,
          i.answer.trim()&&paperAnswerLabel(i,view.sources),warnings?.length&&"待核事项　"+warnings.join("、")].filter(Boolean).join(" · ")}:{})});
  }
  return renderDocumentFile({mode,proof,items,paperTitle:body.title+(view.paperId?" · "+paperCode(view.paperId):""),minutes:body.minutes,instructions:body.instructions,
    total:body.items.reduce((v,q)=>v+q.points,0),revision:view.revision});
}
