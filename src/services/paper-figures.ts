import {figureInput, type Figure } from "@/lib/contracts/material-review";
import type { ParsedQuestionCandidate as Candidate } from "@/lib/question-bank/paper-parser";
import type { RegionRect } from "@/lib/contracts/question-bank";
import { imageRefs } from "@/lib/question-bank/paper-images";
import type { StoredMaterialPagesMeta as Paper } from "./material-meta";
import { canonicalSha256 } from "./evaluation/canonical-hash";
import { promptCrop } from "./prompt-crops";
import { storeQuestionAsset } from "./question-asset-storage";
import { ServiceError } from "./service-error";

function inside(rect: RegionRect, outer: RegionRect) {
  const epsilon = 0.01;
  return (rect.page ?? 1) === (outer.page ?? 1) && rect.x >= outer.x - epsilon && rect.y >= outer.y - epsilon &&
    rect.x + rect.w <= outer.x + outer.w + epsilon && rect.y + rect.h <= outer.y + outer.h + epsilon;
}

// Both draft and review use the same scale, including for a multi-page prompt.
export function draftBox(paper: Paper, rect: RegionRect, fallback: number) {
  const page = rect.page ?? fallback;
  const p = paper.pages[page - 1];
  const coord = (value:number, size:number) => Math.max(0, Math.min(1000, Math.round(value * 1_000_000 / size) / 1000));
  return {page, left:coord(rect.x,p.width), right:coord(rect.x+rect.w,p.width),
    top:coord(rect.y,p.height), bottom:coord(rect.y+rect.h,p.height)};
}
export function draftFigures(paper: Paper, q: Candidate) {
  if (!q.figureRegions) return;
  return Object.entries(q.figureRegions).flatMap(([ref, rect]) =>
    q.diagramRefs.includes(ref) ? [{ ref, ...draftBox(paper, rect, q.pageStart) }] : []);
}

// The agent chooses the pixels and the insertion point. No region inferred from
// visualCount, a question number, the OCR text or a nearby illustration.
export async function bindDraftFigures(meta: Paper, question: Candidate, figures: Figure[],
  previous?: Candidate, answerStart?: number) {
  const refs = new Set(imageRefs([question.sharedStemText,question.stemText,...question.options].join("\n")));
  const byName = new Map(figures.map(box => [box.ref, box]));
  if (byName.size !== figures.length || figures.some(f => !refs.has(f.ref)))
    throw new ServiceError("每个图名只定义一次，并在题面对应位置引用。", 400);
  const bindings: Record<string,string> = {};
  const keys = new Map<string,string>();
  const regions: Record<string,RegionRect> = {...question.figureRegions};
  for (const ref of refs) {
    if (question.diagramRefs.includes(ref) && !byName.has(ref)) continue; // retained reference
    const box = byName.get(ref);
    if (!box) {
      const old = previous?.figureRegions?.[ref];
      if (old && previous?.diagramRefs.includes(ref) && meta.embeddedImageAssetMap[ref] &&
          question.regions.some(r => inside(old, r))) {
        regions[ref] = old;
        keys.set(ref, ref);
        continue;
      }
      throw new ServiceError("题图需在 figures 中给出本题原页局部框；缺件可保留 [缺图]。", 400);
    }
    if (ref.startsWith("crop-") && !previous?.figureRegions?.[ref])
      throw new ServiceError("只能沿用当前题已绑定的图号，新图请使用 fig- 名称。", 400);
    const p = meta.pages[box.page - 1];
    if (!p || box.right <= box.left || box.bottom <= box.top || answerStart && box.page >= answerStart ||
        !meta.review?.companion && previous?.answerPages && box.page >= previous.answerPages[0] && box.page <= previous.answerPages[1])
      throw new ServiceError("配图页码或边界有误，请对照原题。", 400);
    const rect = { page: box.page, x: p.width*box.left/1000, y:p.height*box.top/1000,
      w:p.width*(box.right-box.left)/1000, h:p.height*(box.bottom-box.top)/1000 };
    if (!question.regions.some(r => inside(rect, r) && (rect.w < r.w - 0.01 || rect.h < r.h - 0.01)))
      throw new ServiceError("局部图要在当前题框内。整题框只用于回看原题。", 400);
    const old = previous?.figureRegions?.[ref];
    const same = old && draftBox(meta, old, question.pageStart);
    if (old && same && same.page===box.page && same.left===box.left && same.right===box.right &&
        same.top===box.top && same.bottom===box.bottom && previous.diagramRefs.includes(ref) &&
        meta.embeddedImageAssetMap[ref] && question.regions.some(r=>inside(old,r))) {
      regions[ref]=old;
      keys.set(ref,ref);
    } else regions[ref] = rect;
  }
  for (const {ref} of figures) {
    if (keys.has(ref)) continue;
    const rect = regions[ref];
    const crop = await promptCrop(meta, question, rect);
    const asset = await storeQuestionAsset(crop.data, "diagram_crop", "image/png",
      { width: crop.info.width, height: crop.info.height });
    if (!["diagram_crop", "question_crop"].includes(asset.assetKind))
      throw new ServiceError("配图与受保护的原件或作答重复，请重新核对局部范围。", 409);
    // Aliases belong to the source. Reusing 'fig-A' in another question or
    // revising a crop must never retarget an older reference.
    const key = "crop-" + canonicalSha256([question.questionNo, rect, asset.sha256]).slice(0, 24);
    bindings[key] = asset.id;
    keys.set(ref, key);
  }
  const replace = (s: string) => s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (match, label, ref) => keys.has(ref) ? "![" + label + "](" + keys.get(ref) + ")" : match);
  if (keys.size) {
    question.figureRegions = Object.fromEntries([...refs].flatMap(name => regions[name] ? [[keys.get(name) ?? name, regions[name]]] : []));
    question.stemText = replace(question.stemText);
    if (question.sharedStemText) question.sharedStemText = replace(question.sharedStemText);
    question.options = question.options.map(replace);
    question.diagramRefs = [...new Set([...refs].map(ref => keys.get(ref) ?? ref))];
    question.visualCount = question.diagramRefs.length;
  }
  return bindings;
}

// The original region is always retained. A loose draft may have a usable text
// and one unfinished picture. Isolate only the broken slot; never infer pixels.
export async function saveIntakeFigures(meta:Paper,q:Candidate,figures:unknown[],previous:Candidate|undefined,
  answerStart:number|undefined,imageOnly:boolean,notes:string[]){
  const bindings:Record<string,string>={};
  if(imageOnly) {
    q.visualCount=1;
    const fragments:string[]=[];
    for(const r of q.regions){
      if(answerStart && (r.page??q.pageStart)>=answerStart){fragments.push("[缺图]");continue;}
      try {
        const crop=await promptCrop(meta,q,r);
        const a=await storeQuestionAsset(crop.data,"question_crop","image/png",{width:crop.info.width,height:crop.info.height});
        if(!["diagram_crop","question_crop"].includes(a.assetKind))throw new ServiceError("请核对整题图边界",409);
        const key="crop-"+canonicalSha256([q.questionNo,r,a.sha256]).slice(0,24);
        bindings[key]=a.id;
        (q.figureRegions??={})[key]=r;
        q.diagramRefs.push(key);
        fragments.push("![原题]("+key+")");
      } catch(e) {
        if(!(e instanceof ServiceError))throw e;
        fragments.push("[缺图]");
      }
    }
    q.stemText=fragments.join("\n")||"[缺图]";
    if(q.stemText.includes("[缺图]"))notes.push("原件已保留，整题图需要核对原页或答案边界");
    return bindings;
  }
  // Keep invalid aliases out of the attachment map. An unknown alias must
  // never resolve via an unrelated question in the same source.
  const refs=new Set(imageRefs([q.sharedStemText,q.stemText,...q.options].join("\n")));
  const byName=new Map<string,Figure[]>();
  for(const raw of figures){
    const parsed=figureInput.safeParse(raw);
    if(!parsed.success||!refs.has(parsed.data.ref)){
      notes.push("有图框格式或引用位置待核，已保留题文与原件");
      continue;
    }
    const box=parsed.data;
    byName.set(box.ref,[...(byName.get(box.ref)??[]),box]);
  }
  const rewrites=new Map<string,string>();
  for(const ref of refs){
    if(q.diagramRefs.includes(ref))continue;
    // Use exactly the same scope, dimensions and provenance checks as manual
    // correction. A bad crop cannot invalidate the other options.
    const slot:Candidate={...q,sharedStemText:null,stemText:"![]("+ref+")",options:[],diagramRefs:[]};
    try{
      Object.assign(bindings,await bindDraftFigures(meta,slot,byName.get(ref)??[],previous,answerStart));
      const bound=slot.diagramRefs[0];
      if(!bound||!slot.figureRegions?.[bound])throw new ServiceError("未定位题图",400);
      rewrites.set(ref,bound);
      (q.figureRegions??={})[bound]=slot.figureRegions[bound];
    }catch(error){
      if(!(error instanceof ServiceError)||error.status>=500)throw error;
      notes.push("图 "+ref+" 未插入，已保留缺图位置。"+error.message);
    }
  }
  if(!refs.size)return bindings;
  const rewrite=(s:string)=>s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,(raw,label,ref)=>{
    const key=rewrites.get(ref);
    if(key)return "!["+label+"]("+key+")";
    return q.diagramRefs.includes(ref)?raw:"[缺图]";
  });
  q.stemText=rewrite(q.stemText);
  q.options=q.options.map(rewrite);
  if(q.sharedStemText)q.sharedStemText=rewrite(q.sharedStemText);
  q.diagramRefs=[...new Set(imageRefs([q.sharedStemText,q.stemText,...q.options].join("\n")))];
  q.visualCount=Math.max(q.diagramRefs.length,refs.size);
  return bindings;
}
