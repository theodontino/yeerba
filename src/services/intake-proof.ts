import type {StoredMaterialPagesMeta} from "./material-meta";
import {imageRefs,promptLayout} from "@/lib/question-bank/prompt-layout";
import {promptConcerns} from "@/lib/question-bank/prompt-safety";
import {namedAsks} from "@/lib/question-bank/prompt-outline";
import {renderSourcePages} from "@/lib/question-bank/paper-parser";
import {permittedIntakeText} from "@/lib/question-bank/intake-privacy";
import {loadQuestionImageAsset,printPicture,renderDocumentFile,type PrintPicture} from "./bank-pdf";
import {ServiceError} from "./service-error";

// Print from the saved student projection, never the source preview, answer
// sheet, teacher notes or file IDs supplied by the caller.
export async function intakeProof(meta:StoredMaterialPagesMeta,no:string,part?:string){
  const q=meta.questions.find(x=>x.questionNo===no);
  if(!q||q.hasLeakMarkers)throw new ServiceError("请先核对原题",409);
  const selected=part?namedAsks(q).find(b=>b.id===part||b.part===part):undefined;
  if(part&&!selected)throw new ServiceError("没有这个分段，请核对整题或查看 review 返回的小问",400);
  const source=[q.sharedStemText,selected?.excerpt??q.stemText].filter(Boolean).join("\n");
  const choices=selected?[]:q.options;
  const checks=promptConcerns(source,choices);
  if(checks.blockers.includes("unsafe_student_text")||!permittedIntakeText([source,...choices].join("\n")))
    throw new ServiceError("请先核对题面中的答案或个人资料",409);
  const {stem,options}=promptLayout(source,choices,true);
  const images:Record<string,PrintPicture>=Object.create(null);
  let bytes=0;
  for(const ref of new Set(imageRefs([source,...choices].join("\n")))){
    const id=meta.embeddedImageAssetMap[ref];
    if(!id||!q.diagramRefs.includes(ref))throw new ServiceError("有题图未对应当前题目，请核对原页",409);
    const file=await loadQuestionImageAsset(id);
    bytes+=file.length;
    if(bytes>40_000_000)throw new ServiceError("题图较多，可先分问核对",400);
    images[ref]=await printPicture(file);
  }
  const pdf=await renderDocumentFile({mode:"student",proof:true,paperTitle:"题面校样 · 仅供复核",
    items:[{stem,options,images,q_type:""}]});
  const pages=await renderSourcePages(pdf);
  if(!pages?.length)throw new ServiceError("未能取得学生校样，已保留题目",422);
  return {pages,checks,figures:Object.keys(images).length};
}
