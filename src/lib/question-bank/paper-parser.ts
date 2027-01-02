import {readWordText, renderWordPages} from "./word-pages";
export { detectStudentAnswerLeakMarkers, sanitizeStudentAnswerLeak } from "./student-answer-markers";
import {cleanText} from "./source-text";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import {recognizeMissing,paddleHome} from "./paddle-ocr";

import type {
  QuestionAnalysisStatus,
  RegionRect,
  SourceKind,
} from "@/lib/contracts/question-bank";
import type { DocxEmbeddedImage } from "@/lib/question-bank/docx-reader";

export interface ParsedTextLine {
  text: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  kind?: string;
  /** Text painted over an answer line. Keep it out of student text and crops. */
  overprints?: { text: string; rect: RegionRect }[];
}

export interface ParsedDiagramHint {
  page: number;
  label: string;
  rect?: RegionRect;
}

export interface ParsedPageInfo {
  pageNumber: number;
  width: number;
  height: number;
  hasText: boolean;
  textLines: ParsedTextLine[];
  diagramHints: ParsedDiagramHint[];
}

export interface ParsedQuestionCandidate {
  outline?: import('./prompt-outline').Outline;
  printedPoints?: number;
  questionType?: string;
  qSeq: number;
  numberByOrder?: boolean;
  questionNo: string;
  rawLabel: string;
  sectionIdx: number;
  sectionTitle: string | null;
  sharedStemText: string | null;
  stemText: string;
  options: string[];
  answerText: string | null;
  analysisText: string | null;
  analysisStatus: QuestionAnalysisStatus;
  pageStart: number;
  pageEnd: number;
  hasCrossPage: boolean;
  hasSharedStem: boolean;
  regions: RegionRect[];
  wordLines?: [number, number];
  figureRegions?: Record<string, RegionRect>;
  answerLine?: number;
  diagramRefs: string[];
  hasLeakMarkers: boolean;
  visualCount?: number;
  answerPages?: [number,number];
  answerTop?:number;
  reviewRequired?: boolean;
  requiresManualCrop?: boolean;
}

export interface ParsedSourceMaterial {
  title: string;
  sourceKind: SourceKind;
  pageCount: number;
  needsManualRegion: boolean;
  manualRegionReason: string | null;
  pages: ParsedPageInfo[];
  questions: ParsedQuestionCandidate[];
  embeddedImages: DocxEmbeddedImage[];
  leakedMarkersFound: string[];
  generatedPageImages?: Buffer[];
  word?: { paragraphs: string[]; previewWarning?: string };
}

export interface ParseSourceMaterialInput {
  buffer: Buffer;
  mimeType: string;
  title: string;
  pageImages?: Buffer[];
}

interface PdfTextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL: boolean;
}

const DIAGRAM_HINT_RE = /(?:如图|下图|右图|左图|下表|如表|图表|图\s*\d+|装置图|示意图|流程图|曲线图|!\[图\d+\]\([^)]+\))/;

export function normalizeQuestionNo(raw: string): string {
  const trimmed = raw.trim();
  const chinese = trimmed.match(/^第\s*(\d{1,3})\s*题/);
  if (chinese) return chinese[1];
  const numbered = trimmed.match(/^(\d{1,3})\s*[．.、]?$/);
  if (numbered) return numbered[1];
  const paren = trimmed.match(/^[（(](\d{1,3})[）)]$/);
  if (paren) return `(${paren[1]})`;
  return trimmed;
}

export function inferSourceKindFromMime(mimeType: string): SourceKind {
  const norm = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (norm === "application/pdf") return "pdf";
  if (norm === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (norm.startsWith("image/")) return "image";
  throw new Error(`Unsupported source material mimeType: ${mimeType}`);
}

function localPdfAssetDir(name: "cmaps" | "iccs" | "standard_fonts" | "wasm") {
  const dir = path.resolve(process.cwd(), "node_modules", "pdfjs-dist", name);
  return `${dir.split(path.sep).join("/")}/`;
}

function configurePdfWorker() {
  GlobalWorkerOptions.workerSrc = pathToFileURL(
    path.resolve(process.cwd(), "node_modules", "pdfjs-dist", "legacy", "build", "pdf.worker.mjs"),
  ).href;
}

async function probePageRasterSize(buf: Buffer | undefined): Promise<{ width: number; height: number } | null> {
  if (!buf) return null;
  try {
    const meta = await sharp(buf).metadata();
    if (meta.width && meta.height) return { width: meta.width, height: meta.height };
  } catch {
    return null;
  }
  return null;
}

type PdfRun = { str: string; x: number; y: number; w: number; h: number; fontSize:number; script?:number };

// A formula can have a subscript and charge at the same x. Use relative
// baseline and glyph size, never chemical plausibility, to recover the order.
function orderScripts(runs:PdfRun[]){
  for(const item of runs){
    if(!/^[0-9+−－–-]+$/.test(item.str.trim()))continue;
    const base=runs.find(r=>r.fontSize>item.fontSize*1.18&&r.fontSize<item.fontSize*2.4&&
      r.x<item.x&&item.x<=r.x+r.w+1.5&&Math.abs(r.y-item.y)>=r.fontSize*.11&&
      Math.abs(r.y-item.y)<=r.fontSize*.58);
    if(!base)continue;
    // PDF.js sometimes joins the two fragments on either side of a
    // subscript with a space. Restore it only at an unambiguous gap.
    const gaps=[...base.str.matchAll(/(?<=[A-Za-z)\]）])\s+(?=\S)/g)].filter(m=>
      Math.abs(base.x+base.w*m.index!/base.str.length-item.x)<base.fontSize*.45);
    const inside=item.x<base.x+base.w-base.fontSize*.45;
    if(inside?gaps.length!==1:!/[A-Za-z)\]）]$/.test(base.str.trim()))continue;
    const up=item.y>base.y;
    if(!up&&!/^\d+$/.test(item.str.trim()))continue;
    item.script=up?1:-1;
    const digits=up?"⁰¹²³⁴⁵⁶⁷⁸⁹":"₀₁₂₃₄₅₆₇₈₉";
    item.str=item.str.trim().replace(/\d/g,d=>digits[Number(d)]).replace(/\+/g,"⁺").replace(/[−－–-]/g,"⁻");
    if(inside){
      const gap=gaps[0];
      base.str=base.str.slice(0,gap.index)+item.str+base.str.slice(gap.index!+gap[0].length);
      item.str="";
    }
  }
  return runs.filter(item=>item.str).sort((a,b)=>a.script&&b.script&&Math.abs(a.x-b.x)<.5&&a.script!==b.script?
    a.script-b.script:a.x-b.x);
}

// A teacher PDF can draw text directly over an already drawn blank. Reading
// by x alone concatenates two layers. Never infer an answer from adjacent ink.
function separateOverprints(items: PdfRun[], page: number, height: number, sx: number, sy: number) {
  // Some scans include an invisible OCR layer with line-height transforms
  // spanning a whole paragraph. Its coordinates cannot locate an answer.
  const blanks = new Set(items.filter(item=>{
    const text=item.str.trim();
    return /^[_＿]{3,}(?:mol|mL|g|L|s|min|%)?$/.test(text) && item.w/text.length >= item.h*0.25;
  }));
  const hidden = new Set<PdfRun>();
  const answers = new Map<PdfRun,NonNullable<ParsedTextLine["overprints"]>[number]>();
  for (const blank of blanks) {
    const span=blank.w*blank.str.trim().match(/^[_＿]+/)![0].length/blank.str.trim().length;
    const candidates = items.slice(items.indexOf(blank)+1).filter(item=>item.str.trim() &&
      !/[_＿]{3,}/.test(item.str) && !hidden.has(item) && item.h<=blank.h*1.5 &&
      Math.abs(item.y-blank.y) <= blank.h*0.7);
    const ink=candidates.filter(item=>
      Math.min(blank.x+span,item.x+item.w)-Math.max(blank.x,item.x) >= item.w*0.5);
    if (!ink.length) continue;
    // Subscripts and the last product can extend beyond the printed line.
    // Follow the contiguous answer run, excluding punctuation printed earlier.
    let edge=blank.x+span;
    const first=candidates.indexOf(ink[0]);
    for (const item of (span===blank.w?candidates.slice(first):[]).sort((a,b)=>a.x-b.x)) {
      if (item.x>edge+blank.h*0.25) break;
      if (item.x<blank.x || ink.includes(item)) continue;
      ink.push(item);
      edge=Math.max(edge,item.x+item.w);
    }
    // A printed fraction can sit above and below the answer rule.
    // Require two aligned numbers painted *after* the blank, not a nearby line.
    let fraction="";
    if(ink.length===1&&/^\d+$/.test(ink[0].str.trim())){
      const bottom=ink[0];
      const top=items.slice(items.indexOf(blank)+1).filter(r=>!hidden.has(r)&&/^\d+$/.test(r.str.trim())&&
        Math.abs(r.x+r.w/2-bottom.x-bottom.w/2)<blank.h*.2&&
        r.y-blank.y>blank.h*.7&&r.y-blank.y<blank.h*1.15&&bottom.y<blank.y);
      if(top.length===1){
        ink.push(top[0]);
        fraction=top[0].str.trim()+"/"+bottom.str.trim();
      }
    }
    ink.forEach(item=>hidden.add(item));
    const x=Math.min(blank.x,...ink.map(i=>i.x))-2;
    const right=Math.max(blank.x+span,...ink.map(i=>i.x+i.w))+2;
    const top=Math.max(...ink.map(i=>i.y+i.h))+2;
    const bottom=Math.min(...ink.map(i=>i.y-i.h*0.35))-2;
    answers.set(blank,{
      text: fraction||cleanText(orderScripts(ink).map(i=>i.str).join("")),
      rect: {page, x: Math.max(0,x*sx), y: Math.max(0,(height-top)*sy), w:(right-x)*sx,h:(top-bottom)*sy},
    });
  }
  return {hidden,answers};
}

export async function extractPdfPages(buffer: Buffer, pageImages?: Buffer[]): Promise<ParsedPageInfo[]> {
  configurePdfWorker();
  const loadingTask = getDocument({
    data: new Uint8Array(buffer),
    cMapUrl: localPdfAssetDir("cmaps"),
    cMapPacked: true,
    iccUrl: localPdfAssetDir("iccs"),
    standardFontDataUrl: localPdfAssetDir("standard_fonts"),
    wasmUrl: localPdfAssetDir("wasm"),
    useWorkerFetch: false,
    stopAtErrors: false,
    maxImageSize: 0,
    verbosity: 0,
  });

  try {
    const doc = await loadingTask.promise;
    const pages: ParsedPageInfo[] = [];
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
      const page = await doc.getPage(pageNum);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const rasterSize = await probePageRasterSize(pageImages?.[pageNum - 1]);
        const pageWidth = rasterSize?.width ?? Math.round(viewport.width);
        const pageHeight = rasterSize?.height ?? Math.round(viewport.height);
        const scaleX = pageWidth / Math.max(1, viewport.width);
        const scaleY = pageHeight / Math.max(1, viewport.height);
        const content = await page.getTextContent();
        const runs: PdfRun[]=[];
        const buckets: { baseline: number; lineHeight: number; items: PdfRun[] }[] = [];

        for (const rawItem of content.items) {
          if (!("str" in rawItem)) continue;
          const item = rawItem as PdfTextItemLike;
          if (!item.str) continue;
          const x = Number(item.transform[4] ?? 0);
          const y = Number(item.transform[5] ?? 0);
          const h = Math.max(Math.abs(Number(item.transform[0] ?? 0)), Math.abs(Number(item.transform[3] ?? 0)), Math.abs(item.height || 0), 10);
          const w = /^[_＿]{3,}$/.test(item.str.trim())
            ? item.width || 0
            : Math.max(item.width || 0, h * 0.4 * item.str.length);
          runs.push({str:item.str,x,y,w,h,fontSize:Math.abs(item.height||item.transform[3]||0)});
        }
        const {hidden,answers:overprints}=separateOverprints(runs,pageNum,viewport.height,scaleX,scaleY);
        for (const run of runs) {
          if(hidden.has(run))continue;
          const {y,h}=run;
          const hit = buckets.find((b) => Math.abs(b.baseline - y) <= Math.max(2, Math.min(b.lineHeight, h) * 0.45));
          if (hit) {
            hit.items.push(run);
            hit.lineHeight = Math.max(hit.lineHeight, h);
          } else {
            buckets.push({ baseline: y, lineHeight: h, items: [run] });
          }
        }

        const textLines: ParsedTextLine[] = buckets
          .sort((a, b) => b.baseline - a.baseline)
          .map((bucket) => {
            const sorted = orderScripts(bucket.items);
            const answers = sorted.flatMap(item=>overprints.get(item)??[]);
            let text = "";
            let prevRight = 0;
            sorted.forEach((it, idx) => {
              if (idx > 0 && !it.script && it.x - prevRight > Math.max(2, it.h * 0.25) && !text.endsWith(" ") && !it.str.startsWith(" ")) {
                text += " ";
              }
              if(it.script)text=text.trimEnd();
              text += it.str;
              prevRight = it.x + it.w;
            });
            const minX = Math.min(...sorted.map((it) => it.x));
            const maxRight = Math.max(...sorted.map((it) => it.x + it.w));
            const maxTopPdfY = Math.max(...sorted.map((it) => it.y + it.h));
            return {
              text:cleanText(text),
              ...(answers.length ? { overprints:answers } : {}),
              page: pageNum,
              x: Math.max(0, Math.round(minX * scaleX)),
              y: Math.max(0, Math.round((viewport.height - maxTopPdfY) * scaleY)),
              width: Math.max(1, Math.round((maxRight - minX) * scaleX)),
              height: Math.max(1, Math.round(bucket.lineHeight * scaleY)),
            };
          })
          .filter((ln) => ln.text.length > 0);

        const diagramHints: ParsedDiagramHint[] = textLines
          .filter((ln) => DIAGRAM_HINT_RE.test(ln.text))
          .map((ln) => ({
            page: pageNum,
            label: ln.text.slice(0, 60),
            rect: { page: pageNum, x: ln.x, y: ln.y, w: ln.width, h: ln.height },
          }));

        pages.push({ pageNumber: pageNum, width: pageWidth, height: pageHeight, hasText: textLines.length > 0, textLines, diagramHints });
      } finally {
        page.cleanup();
      }
    }
    return pages;
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}


// Do not overwrite native text with generative OCR. Preserve archived page coordinates.
export async function fillMissingText(buffer:Buffer,pages:ParsedPageInfo[],render=false,layout=false,image=false){
  const missing=pages.filter(p=>!p.hasText).map(p=>p.pageNumber);
  if((!layout&&!missing.length)||!paddleHome())return {pages};
  try{
    const data=await recognizeMissing(buffer,missing,render,layout,image);
    if(!data||data.pages.length!==pages.length||render&&data.pageImages?.length!==pages.length)throw Error();
    const images=render?data.pageImages?.map(s=>Buffer.from(s,"base64")):undefined;
    const result=await Promise.all(pages.map(async(p,i)=>{
      const size=await probePageRasterSize(images?.[i]);
      const width=size?.width??p.width,height=size?.height??p.height;
      const sx=width/data.pages[i].width,sy=height/data.pages[i].height;
      const ax=width/p.width,ay=height/p.height;
      const textLines=p.hasText?p.textLines.map(l=>({...l,x:l.x*ax,y:l.y*ay,width:l.width*ax,height:l.height*ay,
        ...(l.overprints ? {overprints:l.overprints.map(({text,rect:r})=>({text,rect:{...r,x:r.x*ax,y:r.y*ay,w:r.w*ax,h:r.h*ay}}))}:{}),
      })):
        data.lines.filter(l=>l.page===p.pageNumber).flatMap(l=>{
          const lines=cleanText(l.text).split("\n");
          return lines.map((text,i)=>({...l,text,x:Math.round(l.x*sx),y:Math.round((l.y+i*l.height/lines.length)*sy),
            width:Math.max(1,Math.round(l.width*sx)),height:Math.max(1,Math.round(l.height*sy/lines.length))}));
        });
      const visuals=data.visuals.filter(v=>v.page===p.pageNumber).map(v=>({page:v.page,label:v.kind,
        rect:{page:v.page,x:Math.round(v.x*sx),y:Math.round(v.y*sy),w:Math.round(v.width*sx),h:Math.round(v.height*sy)}}));
      if(p.hasText&&!size&&!visuals.length)return p;
      const hints=p.diagramHints.map(h=>({...h,rect:h.rect?{...h.rect,x:h.rect.x*ax,y:h.rect.y*ay,w:h.rect.w*ax,h:h.rect.h*ay}:undefined}));
      return {...p,width,height,textLines,hasText:textLines.length>0,diagramHints:[...hints,...visuals]};
    }));
    const unread=result.filter(p=>!p.hasText).length;
    return {pages:result,images,notice:!missing.length?undefined:"本地 OCR 补读 "+(missing.length-unread)+" 页，仍有 "+unread+" 页无文字。请核对题号、图表、公式与答案。"};
  }catch{
    return {pages,notice:"本地 OCR 未完成，已保留原件及可读内容，请人工核对。"};
  }
}

export async function parseSourceMaterial(input: ParseSourceMaterialInput): Promise<ParsedSourceMaterial> {
  const sourceKind = inferSourceKindFromMime(input.mimeType);
  if (sourceKind === "pdf" || sourceKind === "image") {
    const images = input.pageImages?.length ? input.pageImages
      : sourceKind === "pdf" ? await renderSourcePages(input.buffer) : [input.buffer];
    if (!images?.length) throw new Error("未生成完整页图，请检查原件");
    // Keep native lines for local text-first reading, privacy checks and overprint masks.
    // It cannot decide whether to run OCR or supply any default questions.
    const pages: ParsedPageInfo[] = sourceKind === "pdf" ? await extractPdfPages(input.buffer, images) : [];
    if (sourceKind === "image") {
      const size = await probePageRasterSize(images[0]);
      if (!size) throw new Error("无法读取原图");
      pages.push({ pageNumber: 1, ...size, hasText: false, textLines: [], diagramHints: [] });
    }
    if (pages.length !== images.length) throw new Error("原卷页图数量不符");
    return {
      title: input.title, sourceKind, pageCount: pages.length, pages, generatedPageImages: images,
      questions: [], embeddedImages: [], leakedMarkersFound: [], needsManualRegion: false,
      manualRegionReason: "已保留原页，等待助教整理材料。",
    };
  }
  if (sourceKind === "docx") {
    // Original paragraphs are usable even without an office installation or
    // when the renderer cannot reconstruct the layout.
    const docx = await readWordText(input.buffer);
    const rendered = await renderWordPages(input.buffer).catch(() => undefined);
    if (rendered) {
      const result = await parseSourceMaterial({...input, mimeType:"application/pdf", buffer:rendered}).catch(() => undefined);
      if (result) {
        const paragraphs = docx.lines.map(l => l.text);
        const chinese = (s: string) => s.match(/\p{Script=Han}/gu)?.length ?? 0;
        const count = chinese(paragraphs.join(""));
        const visible = result.pages.reduce((n, p) => n + chinese(p.textLines.map(l => l.text).join("")), 0);
        const previewWarning = count && visible < count / 2
          ? "分页预览的中文明显少于 Word 原文，可能缺字体。请对照原段落和页图，不能照搬旧页码。" : undefined;
        return { ...result, sourceKind, embeddedImages: docx.embeddedImages,
          word: { paragraphs, previewWarning }, manualRegionReason: previewWarning ?? result.manualRegionReason };
      }
    }
    const textLines = docx.lines.map(({text}) => ({page:1,x:0,y:0,width:0,height:0,text}));
    const hasText = textLines.some(line => line.text.trim());
    return {
      title:input.title, sourceKind, pageCount:1, questions:[], leakedMarkersFound:[],
      embeddedImages:docx.embeddedImages, needsManualRegion:!hasText,
      manualRegionReason:hasText ? "可按 Word 原文段落与嵌图录入，无分页预览。" : "未读到 Word 原文或嵌图，请核对原件。",
      pages:[{pageNumber:1,width:0,height:0,hasText,diagramHints:[],textLines}],
    };
  }
  throw new Error("不支持的原卷格式");
}

// Render locally even when the optional OCR engine is not installed. Never
// silently crop an oversized page or substitute a blank raster on failure.
function openLocalPdf(input: { data:Uint8Array } | { url:string }) {
 configurePdfWorker();
 return getDocument({...input, ...("url" in input ? {disableStream:true,disableAutoFetch:true}:{}),cMapUrl:localPdfAssetDir("cmaps"),cMapPacked:true,
   standardFontDataUrl:localPdfAssetDir("standard_fonts"),wasmUrl:localPdfAssetDir("wasm"),
   // Keep drawing valid objects after a recoverable PDF graphics-state error.
   // Aborting the operator list here can turn an entire exam into white pages.
   useWorkerFetch:false,verbosity:0,stopAtErrors:false,maxImageSize:40000000});
}

async function renderPage(doc:Awaited<ReturnType<typeof openLocalPdf>["promise"]>, n:number, jpeg=false){
 const factory=doc.canvasFactory as {create(w:number,h:number):{canvas:HTMLCanvasElement&{toBuffer(type:string,quality?:number):Buffer};context:CanvasRenderingContext2D};destroy(pair:unknown):void};
 const page=await doc.getPage(n);
 const plain=page.getViewport({scale:1});
 const limit=jpeg?2000:2400;
 const viewport=page.getViewport({scale:Math.min(jpeg?4:2,limit/Math.max(plain.width,plain.height))});
 const pair=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height));
 try{
   await page.render({canvas:pair.canvas,canvasContext:pair.context,viewport}).promise;
   return jpeg?pair.canvas.toBuffer("image/jpeg",92):pair.canvas.toBuffer("image/png");
 }finally{factory.destroy(pair);page.cleanup()}
}

// A textbook may be much longer than an exam. Read a single page from disk
// with PDF.js range requests and leave the rest of the document on disk.
export async function renderPdfPageJpeg(filename:string,n:number) {
 const task=openLocalPdf({url:pathToFileURL(filename).href});
 try{
   const doc=await task.promise;
   if(!Number.isSafeInteger(n)||n<1||n>doc.numPages)return;
   return await renderPage(doc,n,true);
 }finally{await task.destroy().catch(()=>undefined)}
}

export async function renderSourcePages(buffer:Buffer){
 const task=openLocalPdf({data:new Uint8Array(buffer)});
 try{
   const doc=await task.promise;
   if(doc.numPages>200)return;
   const images:Buffer[]=[];
   let bytes=0;
   for(let n=1;n<=doc.numPages;n++){
     const image=await renderPage(doc,n);
     bytes+=image.length;if(bytes>128*1024*1024)return;
     images.push(image);
   }
   return images;
 }finally{await task.destroy().catch(()=>undefined)}
}
