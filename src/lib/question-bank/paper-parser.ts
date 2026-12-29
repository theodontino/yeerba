import {renderWordPages} from "./word-pages";
import { sanitizeStudentAnswerLeak } from "./student-answer-markers";
export { detectStudentAnswerLeakMarkers, sanitizeStudentAnswerLeak } from "./student-answer-markers";
import {cleanText,partsOf,embeddedChoiceKey} from "./intake-analysis";
import {parseWorksheet} from "./worksheet";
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
import { readDocxBuffer, type DocxEmbeddedImage } from "@/lib/question-bank/docx-reader";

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
}

export interface ParseSourceMaterialInput {
  ensureRasters?:boolean;
  nativeTextOnly?: boolean;
  readWithQwen?: boolean;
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

export function inlineSolution(lines: ParsedTextLine[]) {
  const marked = lines.filter(l=>l.overprints?.length);
  if (!marked.length) return null;
  return {
    text: marked.flatMap(l=>l.overprints!.map(a=>a.text)).join("\n"),
    pages: [marked[0].page,marked.at(-1)!.page] as [number,number],
  };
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

const MAJOR_ANCHOR_RE = /^\s*(?:第\s*(\d{1,3})\s*题(?:[：:．.、\s]|$)|(\d{1,3})\s*[．.、]\s*(?=[^\d]|$))/;
const BRACKET_EXERCISE_RE = /^\s*【\s*(例题|练习)\s*(\d{1,3}(?:\s*[-－—–]\s*\d{1,3})?)\s*】/;
const PAREN_ANCHOR_RE = /^\s*[（(](\d{1,3})[）)]\s*(?=\S)/;
const SECTION_RE = /^\s*(考点\s*\d+|[一二三四五六七八九十]+、)\s*\S/;
const SHARED_HEADER_RE = /^\s*【\s*(?:阅读|共用题干|材料)\s*】/;
const SHARED_RANGE_RE = /(?:回答|完成|第)\s*(?:第\s*)?(\d{1,3})\s*[～~\-－—到至]\s*(?:第\s*)?(\d{1,3})\s*题/;
const ANSWER_RE = /(?:【\s*答\s*案\s*】|^\s*答案[：:])/m;
const ANALYSIS_RE = /(?:【\s*(?:详解|分析|解析|解答|点评|点睛)\s*】|^\s*(?:解析|详解|分析)[：:])/m;
const BATCH_HEAD_RE = /【\s*答\s*案\s*】\s*(\d{1,3})\s*[．.、]/;
const BATCH_ITEM_RE = /(?:^|\s)(\d{1,3})\s*[．.、]\s*/g;
const OPTION_LINE_RE = /^\s*([A-J])\s*[．.、|]\s*/;
const OPTION_INLINE_RE = /(?:^|\s)([A-J])\s*[．.、]\s*/g;
const MD_IMG_RE = /!\[[^\]]*\]\(([^)]+)\)/g;

export function buildRegionsForLines(lines: ParsedTextLine[], pages: ParsedPageInfo[]): RegionRect[] {
  const pageMap = new Map(pages.map((p) => [p.pageNumber, p]));
  const grouped = new Map<number, ParsedTextLine[]>();
  for (const ln of lines) {
    if (ln.width <= 0 || ln.height <= 0) continue;
    const list = grouped.get(ln.page) ?? [];
    list.push(ln);
    grouped.set(ln.page, list);
  }
  const pad = 12;
  const regions: RegionRect[] = [];
  for (const [pageNum, pageLines] of [...grouped.entries()].sort((a, b) => a[0] - b[0])) {
    const pageInfo = pageMap.get(pageNum);
    const maxW = pageInfo?.width ?? 1000;
    const maxH = pageInfo?.height ?? 1400;
    const minX = Math.min(...pageLines.map((l) => l.x));
    const minY = Math.min(...pageLines.map((l) => l.y));
    // A continuation page can begin with a diagram before the first text line.
    // Do not reach back across a previous question or include footer graphics.
    const leading = pageInfo && pageNum > lines[0].page && pageLines[0] === pageInfo.textLines[0]
      ? pageInfo.diagramHints.flatMap(h => h.label === "picture" && h.rect && h.rect.y < minY &&
          h.rect.y + h.rect.h <= minY + pad ? [h.rect] : [])
      : [];
    const maxRight = Math.max(...pageLines.map((l) => l.x + l.width));
    const maxBottom = Math.max(...pageLines.map((l) => l.y + l.height));
    // Text bounds alone can cut off part of an apparatus. Include pictures
    // within this group's vertical span, without widening into another column.
    const pictures = pageInfo?.diagramHints.flatMap(({ label, rect: r }) => {
      if (label !== "picture" || !r || r.y < minY - pad || r.y + r.h > maxBottom + pad ||
          r.x >= maxRight || r.x + r.w <= minX) return [];
      const left = Math.min(minX, r.x) - pad, right = Math.max(maxRight, r.x + r.w) + pad;
      const crossesText = pageInfo.textLines.some(t =>
        t.y < maxBottom + pad && t.y + t.height > minY - pad && t.x < right && t.x + t.width > left &&
        (t.x >= maxRight + pad || t.x + t.width <= minX - pad) && !pageLines.includes(t));
      return crossesText ? [] : [r];
    }) ?? [];
    const bounds = [...leading, ...pictures];
    const x = Math.max(0, Math.min(minX, ...bounds.map(r => r.x)) - pad);
    const y = Math.max(0, Math.min(minY, ...leading.map(r => r.y)) - pad);
    regions.push({
      page: pageNum,
      x,
      y,
      w: Math.max(1, Math.min(maxW - x, Math.max(maxRight, ...bounds.map(r => r.x + r.w)) + pad - x)),
      h: Math.max(1, Math.min(maxH - y, maxBottom + pad - y)),
    });
  }
  return regions;
}

function parseBatchTail(tail: string): Map<string, { answer: string; analysis: string }> {
  const rows = tail.split("\n");
  let cut = rows.length;
  for (let i = 0; i < rows.length; i += 1) {
    if (ANALYSIS_RE.test(rows[i]) || (i > 0 && MAJOR_ANCHOR_RE.test(rows[i]))) {
      cut = i;
      break;
    }
  }
  const blob = rows.slice(0, cut).join(" ").replace(ANSWER_RE, " ");
  const hits = [...blob.matchAll(BATCH_ITEM_RE)];
  const answers = new Map<string, string>();
  for (let i = 0; i < hits.length; i += 1) {
    const num = hits[i][1];
    const start = (hits[i].index ?? 0) + hits[i][0].length;
    const end = hits[i + 1]?.index ?? blob.length;
    const val = blob.slice(start, end).trim();
    if (val && !answers.has(num)) answers.set(num, val);
  }
  const perQ = new Map<string, string[]>();
  const shared: string[] = [];
  let cur = "";
  for (const row of rows.slice(cut)) {
    const m = row.match(MAJOR_ANCHOR_RE);
    if (m) {
      cur = m[1] ?? m[2];
      const list = perQ.get(cur) ?? [];
      const rest = row.slice(m[0].length).trim();
      if (rest) list.push(rest);
      perQ.set(cur, list);
    } else if (cur) {
      perQ.get(cur)?.push(row);
    } else if (row.trim()) {
      shared.push(row.trim());
    }
  }
  const sharedText = shared.join("\n").trim();
  const out = new Map<string, { answer: string; analysis: string }>();
  for (const [num, answer] of answers.entries()) {
    const own = (perQ.get(num) ?? []).join("\n").trim();
    out.set(num, { answer, analysis: [sharedText, own].filter(Boolean).join("\n") });
  }
  for (const [num, lines] of perQ.entries()) {
    if (!out.has(num)) out.set(num, { answer: "", analysis: lines.join("\n").trim() });
  }
  return out;
}

export function presplitBlock(rawText: string, fallback?: { answer: string; analysis: string }) {
  const ansMatch = rawText.match(ANSWER_RE);
  let stemPart = rawText.trim();
  let answerText = "";
  let analysisText = "";
  if (ansMatch && ansMatch.index !== undefined) {
    stemPart = rawText.slice(0, ansMatch.index).trim();
    const rest = rawText.slice(ansMatch.index + ansMatch[0].length);
    const anaMatch = rest.match(ANALYSIS_RE);
    if (anaMatch && anaMatch.index !== undefined) {
      answerText = rest.slice(0, anaMatch.index).trim();
      analysisText = rest.slice(anaMatch.index + anaMatch[0].length).trim();
    } else {
      answerText = rest.trim();
    }
  } else {
    const anaMatch = rawText.match(ANALYSIS_RE);
    if (anaMatch && anaMatch.index !== undefined) {
      stemPart = rawText.slice(0, anaMatch.index).trim();
      analysisText = rawText.slice(anaMatch.index + anaMatch[0].length).trim();
    }
  }

  const options: string[] = [];
  const stemLines = stemPart.split("\n").flatMap(line =>
    OPTION_LINE_RE.test(line) ? line.split(/\s+(?=[B-J][．.、]\s*)/) : [line]);
  const keptStemLines: string[] = [];
  let curOptKey = "";
  let curOptBuf: string[] = [];
  for (const ln of stemLines) {
    const optM = ln.match(OPTION_LINE_RE);
    if (optM) {
      if (curOptKey) options.push(`${curOptKey}. ${curOptBuf.join(" ").trim()}`);
      curOptKey = optM[1];
      curOptBuf = [ln.slice(optM[0].length).trim()];
    } else if (curOptKey) {
      curOptBuf.push(ln.trim());
    } else {
      keptStemLines.push(ln);
    }
  }
  if (curOptKey) options.push(`${curOptKey}. ${curOptBuf.join(" ").trim()}`);

  let stem = keptStemLines.join("\n").trim();
  if (options.length < 2) {
    options.length = 0;
    const inlineHits = [...stemPart.matchAll(OPTION_INLINE_RE)];
    if (inlineHits.length >= 3) {
      stem = stemPart.slice(0, inlineHits[0].index ?? 0).trim();
      for (let i = 0; i < inlineHits.length; i += 1) {
        const start = (inlineHits[i].index ?? 0) + inlineHits[i][0].length;
        const end = inlineHits[i + 1]?.index ?? stemPart.length;
        options.push(`${inlineHits[i][1]}. ${stemPart.slice(start, end).trim()}`);
      }
    } else {
      stem = stemPart;
    }
  }
  // Options in a subpart belong to that subpart. A flat option list would
  // consume everything after it, including subsequent numbered questions.
  if (options.length && (partsOf(stemPart).length || options.some(o=>/^[A-J]\.\s*$/.test(o)))) {
    stem = stemPart;
    options.length = 0;
  }
  // A solved handout may have the letter typeset inside the answer
  // brackets. Do not infer a key from a diagram label such as “装置(A)”.
  const key=options.length>=2?embeddedChoiceKey(stem):null;
  const marked=!!key&&[...key[1]].every(letter=>options.some(o=>o.startsWith(letter+".")));
  if(marked&&key){
    const replacement=key[0].replace(/[（(].*$/u,"（　　）");
    stem=stem.slice(0,key.index)+replacement+stem.slice(key.index+key[0].length);
    if(!answerText&&!fallback?.answer)answerText=key[1];
  }
  stem = stem.replace(/^\s*(?:第\s*\d{1,3}\s*题[：:．.、\s]*|\d{1,3}\s*[．.、]\s*|[（(]\d{1,3}[）)]\s*)/, "").trim();
  const finalAnswer = (answerText || fallback?.answer || "").trim() || null;
  const finalAnalysis = (analysisText || fallback?.analysis || "").trim() || null;
  const analysisStatus: QuestionAnalysisStatus = finalAnalysis ? "complete" : "pending_supplement";
  return { stemText: stem, options, answerText: finalAnswer, analysisText: finalAnalysis, analysisStatus, marked };
}

function splitLinesIntoQuestions(lines: ParsedTextLine[], pages: ParsedPageInfo[]): {
  questions: ParsedQuestionCandidate[];
  leakedMarkersFound: string[];
} {
  const hasMajor = lines.some((ln) => MAJOR_ANCHOR_RE.test(ln.text));
  const anchorRe = hasMajor ? MAJOR_ANCHOR_RE : PAREN_ANCHOR_RE;
  const accepted: { idx: number; num: number; label: string; sectionIdx: number; sectionTitle: string | null }[] = [];
  let expected = 1;
  let sectionIdx = 0;
  let currentSection: string | null = null;
  let inSummary = false;
  const sharedBlocks: { startIdx: number; endIdx: number; range: [number, number] | null; sectionIdx: number }[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const txt = lines[i].text.trim();
    if (SECTION_RE.test(txt) && txt.length < 50) {
      currentSection = txt;
      inSummary = false;
      continue;
    }
    if (BATCH_HEAD_RE.test(txt)) inSummary = true;
    if (SHARED_HEADER_RE.test(txt) || SHARED_RANGE_RE.test(txt)) {
      const rMatch = txt.match(SHARED_RANGE_RE);
      const range: [number, number] | null = rMatch ? [Number(rMatch[1]), Number(rMatch[2])] : null;
      sharedBlocks.push({ startIdx: i, endIdx: i + 1, range, sectionIdx });
      continue;
    }
    if (sharedBlocks.length > 0 && sharedBlocks[sharedBlocks.length - 1].endIdx === i && !anchorRe.test(txt)) {
      const rMatch = txt.match(SHARED_RANGE_RE);
      if (rMatch && !sharedBlocks[sharedBlocks.length - 1].range) {
        sharedBlocks[sharedBlocks.length - 1].range = [Number(rMatch[1]), Number(rMatch[2])];
      }
      sharedBlocks[sharedBlocks.length - 1].endIdx = i + 1;
      continue;
    }
    const m = txt.match(anchorRe);
    if (!m) continue;
    const num = Number(m[1] ?? m[2]);
    if (num < 1 || num > 200) continue;
    if (inSummary && num !== expected) continue;
    if (num === expected || (expected === 1 && num <= 20)) {
      accepted.push({ idx: i, num, label: m[0].trim(), sectionIdx, sectionTitle: currentSection });
      expected = num + 1;
      inSummary = false;
    } else if (num === 1 && expected > 2) {
      sectionIdx += 1;
      accepted.push({ idx: i, num, label: m[0].trim(), sectionIdx, sectionTitle: currentSection });
      expected = 2;
      inSummary = false;
    }
  }

  const sharedSet = new Set<number>();
  const sharedTexts: { lines: ParsedTextLine[]; text: string; range: [number, number] | null; sectionIdx: number; anchorIdx: number }[] = [];
  for (const sb of sharedBlocks) {
    for (let k = sb.startIdx; k < sb.endIdx; k += 1) sharedSet.add(k);
    const cleaned = lines.slice(sb.startIdx, sb.endIdx).map((l) => l.text.replace(SHARED_HEADER_RE, "").trim()).filter(Boolean).join("\n");
    if (cleaned) sharedTexts.push({ lines: lines.slice(sb.startIdx, sb.endIdx), text: cleaned, range: sb.range, sectionIdx: sb.sectionIdx, anchorIdx: sb.endIdx });
  }

  const rawBlocks = accepted.map((item, pos) => {
    const end = accepted[pos + 1]?.idx ?? lines.length;
    const chunk = lines.slice(item.idx, end).filter((_, offset) => !sharedSet.has(item.idx + offset));
    return { ...item, chunk, rawText: chunk.map((c) => c.text).join("\n"), batch: null as Map<string, { answer: string; analysis: string }> | null, ownBatch: undefined as { answer: string; analysis: string } | undefined };
  });

  for (const b of rawBlocks) {
    const m = b.rawText.match(BATCH_HEAD_RE);
    if (!m || m.index === undefined) continue;
    const parsed = parseBatchTail(b.rawText.slice(m.index));
    if (parsed.size < 2) continue;
    b.rawText = b.rawText.slice(0, m.index).trim();
    b.batch = parsed;
  }
  for (const b of rawBlocks) {
    if (!b.batch) continue;
    for (const peer of rawBlocks) {
      if (peer.sectionIdx !== b.sectionIdx || ANSWER_RE.test(peer.rawText)) continue;
      const got = b.batch.get(String(peer.num));
      if (got) peer.ownBatch = got;
    }
  }

  const leakedMarkersFound: string[] = [];
  const questions: ParsedQuestionCandidate[] = rawBlocks.map((b, pos) => {
    const matchedShared = sharedTexts.find((st) => st.sectionIdx === b.sectionIdx && (
      st.range ? b.num >= st.range[0] && b.num <= st.range[1] : st.anchorIdx === b.idx
    ));
    const fallback = b.ownBatch ?? b.batch?.get(String(b.num));
    const rawClean = sanitizeStudentAnswerLeak(cleanText(b.rawText));
    const split = presplitBlock(rawClean.cleanText, fallback);
    const sharedClean = matchedShared ? sanitizeStudentAnswerLeak(matchedShared.text) : { cleanText: "", leakedMarkers: [] };
    leakedMarkersFound.push(...rawClean.leakedMarkers, ...sharedClean.leakedMarkers);
    const sharedLines = matchedShared?.lines ?? [];
    const boundary=b.chunk.findIndex(l=>ANSWER_RE.test(l.text)||ANALYSIS_RE.test(l.text));
    const mixed=boundary>=0&&!/^\s*(?:【|答案[：:]|解析[：:])/.test(b.chunk[boundary].text);
    const promptLines=boundary<0?b.chunk:b.chunk.slice(0,boundary);
    const inline=inlineSolution(promptLines);
    const regions = mixed?[]:[...buildRegionsForLines(sharedLines, pages), ...buildRegionsForLines(promptLines, pages)];
    const pageNums = [...sharedLines, ...promptLines].map((c) => c.page);
    if(!pageNums.length)pageNums.push(b.chunk[0].page);
    const pageStart = Math.min(...pageNums);
    const pageEnd = Math.max(...pageNums);
    const diagramRefs = [...new Set([...`${sharedClean.cleanText}\n${rawClean.cleanText}`.matchAll(MD_IMG_RE)].map((m) => m[1]))];
    if (diagramRefs.length === 0 && DIAGRAM_HINT_RE.test(sharedClean.cleanText + "\n" + split.stemText)) diagramRefs.push("inline_diagram_hint");
    return {
      ...((mixed||split.marked)&&pages.some(p=>p.width>0)?{requiresManualCrop:true}:{}),
      qSeq: pos + 1,
      questionNo: hasMajor ? String(b.num) : `(${b.num})`,
      rawLabel: b.label,
      sectionIdx: b.sectionIdx,
      sectionTitle: b.sectionTitle,
      sharedStemText: sharedClean.cleanText || null,
      stemText: split.stemText,
      options: split.options,
      answerText: split.answerText ?? inline?.text ?? null,
      ...(inline ? {answerPages:inline.pages,reviewRequired:true} : {}),
      analysisText: split.analysisText,
      analysisStatus: split.analysisStatus,
      pageStart,
      pageEnd,
      hasCrossPage: pageEnd > pageStart,
      hasSharedStem: Boolean(sharedClean.cleanText),
      regions,
      diagramRefs,
      hasLeakMarkers: rawClean.leakedMarkers.length > 0 || sharedClean.leakedMarkers.length > 0,
    };
  });
  return { questions, leakedMarkersFound };
}

function splitBracketExercises(lines: ParsedTextLine[], pages: ParsedPageInfo[]): {
  questions: ParsedQuestionCandidate[];
  leakedMarkersFound: string[];
} {
  const anchors = lines.flatMap((line, idx) => {
    const match = line.text.match(BRACKET_EXERCISE_RE);
    return match ? [{ idx, match }] : [];
  });
  const seen = new Map<string, number>();
  const leakedMarkersFound: string[] = [];
  const questions = anchors.map(({ idx, match }, pos): ParsedQuestionCandidate => {
    const label = `${match[1]} ${match[2].replace(/\s+/g, "")}`;
    const occurrence = (seen.get(label) ?? 0) + 1;
    seen.set(label, occurrence);
    const questionNo = occurrence === 1 ? label : `${label} #${occurrence}`;
    const chunk = lines.slice(idx, anchors[pos + 1]?.idx ?? lines.length);
    const raw = chunk.map((line) => line.text).join("\n").replace(BRACKET_EXERCISE_RE, "").trim();
    const clean = sanitizeStudentAnswerLeak(raw);
    leakedMarkersFound.push(...clean.leakedMarkers);
    const split = presplitBlock(clean.cleanText);
    const answerIndex = chunk.findIndex((line) => ANSWER_RE.test(line.text) || ANALYSIS_RE.test(line.text));
    const requiresManualCrop = split.marked || answerIndex >= 0 && !/^\s*(?:【\s*(?:答\s*案|详解|分析|解析|解答|点评|点睛)\s*】|(?:答案|解析|详解|分析)[：:])/.test(chunk[answerIndex].text);
    const stemLines = answerIndex >= 0 ? chunk.slice(0, answerIndex) : chunk;
    const inline=inlineSolution(stemLines);
    const pageNumbers = (stemLines.length ? stemLines : chunk).map((line) => line.page);
    const pageStart = Math.min(...pageNumbers);
    const pageEnd = Math.max(...pageNumbers);
    const regions = requiresManualCrop ? [] : buildRegionsForLines(stemLines, pages);
    const visualCount = regions.reduce((count, region) => count + (pages[(region.page ?? pageStart) - 1]?.diagramHints ?? [])
      .filter((hint) => (hint.label === "picture" || hint.label === "table") && hint.rect &&
        Math.max(0, Math.min(region.x + region.w, hint.rect.x + hint.rect.w) - Math.max(region.x, hint.rect.x)) *
        Math.max(0, Math.min(region.y + region.h, hint.rect.y + hint.rect.h) - Math.max(region.y, hint.rect.y)) > 0).length, 0);
    const diagramRefs = DIAGRAM_HINT_RE.test(split.stemText) && visualCount === 0 ? ["inline_diagram_hint"] : [];
    return {
      qSeq: pos + 1,
      questionNo,
      rawLabel: match[0].trim(),
      sectionIdx: 0,
      sectionTitle: null,
      sharedStemText: null,
      stemText: split.stemText,
      options: split.options,
      answerText: split.answerText ?? inline?.text ?? null,
      ...(inline ? {answerPages:inline.pages} : {}),
      analysisText: split.analysisText,
      analysisStatus: split.analysisStatus,
      pageStart,
      pageEnd,
      hasCrossPage: pageEnd > pageStart,
      hasSharedStem: false,
      regions,
      diagramRefs,
      hasLeakMarkers: clean.leakedMarkers.length > 0,
      visualCount,
      reviewRequired: true,
      requiresManualCrop,
    };
  });
  return { questions, leakedMarkersFound };
}

export async function parseSourceMaterial(input: ParseSourceMaterialInput): Promise<ParsedSourceMaterial> {
  const sourceKind = inferSourceKindFromMime(input.mimeType);
  if (input.readWithQwen && (sourceKind === "pdf" || sourceKind === "image")) {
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
  if (sourceKind === "image") {
    const raster = await probePageRasterSize(input.pageImages?.[0] ?? input.buffer);
    const pages:ParsedPageInfo[]=[{pageNumber:1,width:raster?.width??0,height:raster?.height??0,hasText:false,textLines:[],diagramHints:[]}];
    if(input.ensureRasters&&raster&&paddleHome()&&["image/png","image/jpeg","image/webp"].includes(input.mimeType)){
      const filled=await fillMissingText(input.buffer,pages,false,true,true);
      const lines=filled.pages[0].textLines;
      if(lines.length){
        const parsed=parseWorksheet(filled.pages,sanitizeStudentAnswerLeak,presplitBlock)??(lines.some(l=>BRACKET_EXERCISE_RE.test(l.text))?splitBracketExercises(lines,filled.pages):splitLinesIntoQuestions(lines,filled.pages));
        return {title:input.title,sourceKind,pageCount:1,needsManualRegion:!parsed.questions.length,
          manualRegionReason:"图片由本机 OCR 识别。请核对公式、配图和裁剪边界，未分题可直接圈选。",pages:filled.pages,embeddedImages:[],
          ...parsed,questions:parsed.questions.map(q=>({...q,reviewRequired:true}))};
      }
    }
    return {title:input.title,sourceKind,pageCount:1,needsManualRegion:true,manualRegionReason:"未能自动拆分图片，请圈选原题。",pages,questions:[],embeddedImages:[],leakedMarkersFound:[]};
  }
  if (sourceKind === "docx") {
    const docx = readDocxBuffer(input.buffer);
    if(input.readWithQwen){
      const rendered=await renderWordPages(input.buffer);
      if(rendered){
        const result=await parseSourceMaterial({...input,mimeType:"application/pdf",buffer:rendered});
        return {...result,sourceKind,embeddedImages:docx.embeddedImages};
      }
      return {
        title:input.title,sourceKind,pageCount:1,questions:[],leakedMarkersFound:[],
        embeddedImages:docx.embeddedImages,needsManualRegion:true,
        manualRegionReason:"Word 原件已归档。无可用页图，保留原生文字，等待助教核对，未自动拆题。",
        pages:[{pageNumber:1,width:0,height:0,hasText:!!docx.lines.length,diagramHints:[],
          textLines:docx.lines.map(l=>({page:1,x:0,y:0,width:0,height:0,text:l.text}))}],
      };
    }
    // Word may put the drawing runs before the paragraph's number. Move
    // just the number forward so the images stay attached to this question.
    const textLines: ParsedTextLine[] = docx.lines.flatMap(ln => ln.text.split("\n").map(row => row.trim())
      .filter(Boolean).map(row => ({
        text: row.replace(/^((?:!\[[^\]]*\]\(docx-(?:img-\d+|missing[^)]*)\)\s*)+)(\d{1,3}\s*[．.、])(?!\d)/u, "$2 $1"),
        page: 1, x: 0, y: 0, width: 0, height: 0,
      })));
    const pages: ParsedPageInfo[] = [{
      pageNumber: 1,
      width: 0,
      height: 0,
      hasText: textLines.length > 0,
      textLines,
      diagramHints: docx.embeddedImages.map((img) => ({ page: 1, label: img.key })),
    }];
    const { questions, leakedMarkersFound } = textLines.some(l=>BRACKET_EXERCISE_RE.test(l.text))
      ?splitBracketExercises(textLines,pages):splitLinesIntoQuestions(textLines, pages);
    for(const q of questions)q.requiresManualCrop=false;
    return {
      title: input.title,
      sourceKind,
      pageCount: 1,
      needsManualRegion: questions.length === 0,
      manualRegionReason: questions.length === 0 ? "DOCX 未识别到明确题号结构，请手动指定" : null,
      pages,
      questions,
      embeddedImages: docx.embeddedImages,
      leakedMarkersFound,
    };
  }
  const base=await extractPdfPages(input.buffer,input.pageImages);
  const filled= input.nativeTextOnly ? {pages:base} : await fillMissingText(input.buffer,base,!input.pageImages?.length,true);
  if(input.ensureRasters&&!input.pageImages?.length&&!filled.images){
    const images=await renderSourcePages(input.buffer).catch(()=>undefined);
    if(images){
      filled.images=images.map(image=>Buffer.from(image));
      filled.pages=await extractPdfPages(input.buffer,images);
    }
  }
  const pages=filled.pages;
  const allLines = pages.flatMap((p) => p.textLines);
  if (allLines.length === 0) {
    return {
      title: input.title,
      sourceKind,
      pageCount: Math.max(1, pages.length),
      needsManualRegion: true,
      manualRegionReason: filled.notice??"PDF 无可提取文字（疑似扫描件），请一次圈选题目区域",
      generatedPageImages:filled.images,
      pages,
      questions: [],
      embeddedImages: [],
      leakedMarkersFound: [],
    };
  }
  const { questions, leakedMarkersFound } = parseWorksheet(pages,sanitizeStudentAnswerLeak,presplitBlock) ?? (allLines.some((line) => BRACKET_EXERCISE_RE.test(line.text))
    ? splitBracketExercises(allLines, pages)
    : splitLinesIntoQuestions(allLines, pages));
  return {
    title: input.title,
    sourceKind,
    pageCount: pages.length,
    needsManualRegion: questions.length === 0 || pages.some(p=>!p.hasText),
    manualRegionReason: filled.notice??(questions.length === 0 ? "PDF 未识别到明确题号结构，请圈选题目区域" : null),
    pages,
    questions:questions.map(q=>filled.notice?{...q,reviewRequired:true}:q),
    embeddedImages: [],
    leakedMarkersFound,
    generatedPageImages: filled.images,
  };
}

// Render locally even when the optional OCR engine is not installed. Never
// silently crop an oversized page or substitute a blank raster on failure.
export async function renderSourcePages(buffer:Buffer){
 configurePdfWorker();
 const task=getDocument({data:new Uint8Array(buffer),cMapUrl:localPdfAssetDir("cmaps"),cMapPacked:true,
   standardFontDataUrl:localPdfAssetDir("standard_fonts"),wasmUrl:localPdfAssetDir("wasm"),
   // Keep drawing valid objects after a recoverable PDF graphics-state error.
   // Aborting the operator list here can turn an entire exam into white pages.
   useWorkerFetch:false,verbosity:0,stopAtErrors:false,maxImageSize:40000000});
 try{
   const doc=await task.promise;
   if(doc.numPages>200)return;
   const factory=doc.canvasFactory as {create(w:number,h:number):{canvas:HTMLCanvasElement&{toBuffer(type:string):Buffer};context:CanvasRenderingContext2D};destroy(pair:unknown):void};
   const images:Buffer[]=[];
   let bytes=0;
   for(let n=1;n<=doc.numPages;n++){
     const page=await doc.getPage(n);
     const plain=page.getViewport({scale:1});
     const viewport=page.getViewport({scale:Math.min(2,2400/Math.max(plain.width,plain.height))});
     const pair=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height));
     try{
       await page.render({canvas:pair.canvas,canvasContext:pair.context,viewport}).promise;
       const image=pair.canvas.toBuffer("image/png");
       bytes+=image.length;if(bytes>128*1024*1024)return;
       images.push(image);
     }finally{factory.destroy(pair);page.cleanup()}
   }
   return images;
 }finally{await task.destroy().catch(()=>undefined)}
}
