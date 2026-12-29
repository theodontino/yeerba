import {paperCode,itemRefs,paperKinds,paperAnswerLabel,type DraftView} from "@/lib/contracts/editable-paper";
import {imageRefs} from "@/lib/question-bank/paper-images";
import {loadQuestionImageAsset,renderDocumentFile} from "./bank-word";
import {ServiceError} from "./service-error";

// Build the two payloads separately. The student renderer never receives answer text,
// teaching notes, provenance labels or solution-only image bytes.
export async function printPaper(view:DraftView,mode:"teacher"|"student"){
  const {body}=view;
  const items=[];
  let size=0;
  for(const [index,i] of body.items.entries()){
    const options=i.options.map((line,n)=>{
      const m=line.match(/^\s*([A-Za-z])[.．、)]\s*([\s\S]*)$/);
      return {key:m?.[1]??String.fromCharCode(65+n),text:m?.[2]??line};
    });
    const images:Record<string,string>=Object.create(null);
    const refs=itemRefs(i);
    const members=refs.map(s=>view.sources[s.versionId]);
    const allowed=new Set(members.flatMap(s=>mode==="teacher"?[...s.images,...s.answerImages]:s.images));
    const parts=[i.stem,...i.options,...(mode==="teacher"?[i.answer,i.analysis,i.note,i.topNote]:[])];
    for(const key of new Set(imageRefs(parts.join("\n")))){
      if(!allowed.has(key))throw new ServiceError("本卷含未绑定的图片",409);
      const image=await loadQuestionImageAsset(key);
      size+=image.length;
      if(size>40000000)throw new ServiceError("题图较多，请分卷导出",400);
      images[key]=image.toString("base64");
    }
    const sources=refs.map((s,k)=>[(members[k].locations[0]??"题库原题"),"v"+members[k].version,s.part].filter(Boolean).join(" ")).join(" / ");
    const warnings=view.issues[index]?.warnings;
    items.push({stem:i.stem,options,images,q_type:i.title,points:i.points,partPoints:i.partPoints,
      section:body.items[index-1]?.section===i.section?"":i.section,
      columns:i.columns,lines:i.lines,spaceStyle:i.spaceStyle,pageBreak:index>0&&i.pageBreak,
      ...(mode==="teacher"?{answer:i.answer,analysis:i.analysis,note:i.note,topNote:i.topNote,
        source:[i.webRef&&i.kind==="original"?"网页题":paperKinds[i.kind],sources,
          i.answer.trim()&&paperAnswerLabel(i,view.sources),warnings?.length&&"待核事项　"+warnings.join("、")].filter(Boolean).join(" · ")}:{})});
  }
  return renderDocumentFile("pdf",{mode,items,paperTitle:body.title+(view.paperId?" · "+paperCode(view.paperId):""),minutes:body.minutes,instructions:body.instructions,
    total:body.items.reduce((v,q)=>v+q.points,0),revision:view.revision});
}
