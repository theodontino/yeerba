import {intakeProof} from "./intake-proof";
import {inputBlock,prepareBlocks,namedAsks,originalBlocks} from "@/lib/question-bank/prompt-outline";
import {intakeCoverage} from "@/lib/question-bank/intake-coverage";
import {applyGroups, groupInput, groupIssue, membership, type QuestionGroup} from "@/lib/question-bank/question-groups";
import { z } from "zod";
import sharp from "sharp";
import { dimensions } from "@/lib/contracts/question-network";
import {
  solutionDraft,
  type IntakeLabel,
} from "@/lib/contracts/question-intake";
import { intakeTasks } from "@/lib/question-bank/intake-tasks";
import { termKey } from "@/lib/question-bank/annotation-terms";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { unsafeStudentText } from "@/lib/question-bank/student-answer-markers";
import {
  type ParsedQuestionCandidate,
} from "@/lib/question-bank/paper-parser";
import type { StoredMaterialPagesMeta as Paper } from "./material-meta";
import { readIntakePage } from "./intake-page";
import { copyWordLines, type WordSource } from "@/lib/question-bank/word-source";
import { imageRefs } from "@/lib/question-bank/paper-images";
import { readQuestionAsset, studentCrop } from "./question-asset-storage";
import { reviewKey } from "./shared-candidate-search";
import { saveIntakeFigures, draftBox, draftFigures } from "./paper-figures";
import { figureInput } from "@/lib/contracts/material-review";
import { promptConcerns } from "@/lib/question-bank/prompt-safety";
import { ServiceError } from "./service-error";

const no = z.union([z.int().positive(), z.string().trim().min(1).max(80)]).describe("助教指定的卷内唯一标识。分节重号时分别命名，不能只用印刷题号");
const page = z.int().positive();
const coord = z.number().min(0).max(1000);
const region = z.strictObject({
  page,
  top: coord,
  bottom: coord,
  left: coord.optional(),
  right: coord.optional(),
});
const words = z.string().trim().min(1);
const description = {
  brief: words.max(700).optional().describe("简述题给条件和学生需要完成的操作。多问标出各自任务。不写解答"),
  keywords: z.array(words.max(80)).max(20).optional().describe("可选的查找词和同义词"),
  issue: words.max(400).optional().describe("只说明题面不完整或边界存疑的具体位置")
};
const draft = z.strictObject({
  ...description,
  no:no.optional().describe("任意唯一编号。不清楚可留空，回执给临时片段号。"),
  page:page.optional().describe("不清楚题框时可只给已读的页码，按片段保存。"),
  rawLabel: words.max(80).optional().describe("原件上的印刷编号，可重复"),
  sectionTitle: words.max(160).optional().describe("原件分节或专题名"),
  regions: z
    .array(region)
    .optional()
    .describe("全页左上为原点，宽高均按1000，按阅读顺序，可跨页。缺省整行"),
  stem:z.string().optional().describe("完整题面，原文或自由图文。可改用 blocks。只有原图时给 regions 即可。"),
  blocks:z.array(z.union([inputBlock,z.string()])).optional().describe("可选的原序片段。按需标材料和设问，不能拆的直接写整段。"),
  points:z.number().optional().describe("选填。原卷整题分值，不推测小问配分。"),
  questionType:z.string().trim().optional().describe("选填，如单项选择题。表格、图片选项也可注明。"),
  optionNotes:z.array(z.string()).optional().describe("选项的考查内容，按原顺序，只供查找，不印入题面。"),
  shared: z.string().optional().describe("整题共用条件。局部条件和图可放在 blocks 里。"),
  options: z
    .array(words)
    .optional()
    .describe("只放整道题共用的一组选项。多小问各自的选项放回 stem 中原处"),
  figure: z.boolean().optional().describe("原题含图而尚未分出局部时标记"),
  figures: z.array(z.union([figureInput,z.record(z.string(),z.unknown())])).optional().describe("题框内的局部图，原页 0 到 1000 坐标。用 ![图](fig-A) 放到题干、小问、选项或表格原位。"),
  solution: solutionDraft.optional().describe("仅教师另行要求试解时使用"),
  doubt: z.string().max(500).optional().describe("无法作答时注明原因"),
  revision: z
    .string()
    .optional()
    .describe("改题时填该题的 questionRevision。整卷 materialRevision 填外层 revision"),
});
const wordDraft = draft.omit({ regions: true, figures: true }).extend({
  fromLine: page.describe("题面在 Word 中的起始段号，从 1 开始"),
  toLine: page.describe("题面结束段号，含最后一段，不含答案解析"),
});
const pagedWordDraft = draft.extend({ fromLine: page.optional(), toLine: page.optional() });
const wordRead = z.strictObject({
  reread: z.boolean().optional().describe("旧段落有缺字、公式占位时，按当前读取能力重读本卷 Word 原件，不改原稿。"),
  view: z.literal("word").optional(),
  fromLine: page.optional(), toLine: page.optional(),
  image: words.optional().describe("留空读原文。查看指定嵌图时填原文中的 docx-img-N"),
});
const tags = z.record(z.string(), z.array(words.max(120)));
const row = z.strictObject({
  ...description,
  no,
  printed: words.optional().describe("只抄原件印刷答案。没有就省略"),
  answerPage: page.optional(),
  printedAnalysis: words.optional(),
  labels: tags.optional().describe("单问直接给维度到短标签数组的映射"),
  parts: z
    .array(z.strictObject({ ref: words, labels: tags }))
    .optional()
    .describe("有多个设问时按 review 中的 T 编号交回"),
});
const review = z.strictObject({
  nos:z.array(no).nonempty().optional().describe("只查看指定条目的完整草稿，例如 nos:[1,2]。长卷默认返回目录。"),
  groups:groupInput.optional().describe("可选题组。context 给共同材料，members 按原卷顺序引用 no。uses 选用材料，dependsOn 引用前问。独立题不用分组。"),
  archiveNote: words.max(400).optional().describe("仅作参考资料时交回用途说明，不建题。与 expected 二选一"),
  now: z
    .boolean()
    .optional()
    .describe("需要立即查看时传 true，否则无变化时等待新稿或心跳"),
  full: z.boolean().optional().describe("无变化时也要重读完整草稿，传 true"),
  expected: z
    .array(no)
    .nonempty()
    .optional()
    .describe("整卷唯一标识清单，按助教确定的顺序，含未交回项"),
});
const pageArgs = z.strictObject({
  page: page.optional(),
  view: z.enum(["text", "image"]).optional(),
  box:region.omit({page:true}).optional().describe("提交前可按原页坐标预览局部裁图"),
});
export type ReadingHints = {
  rereadWord?: () => Promise<WordSource>;
  coordinator?:boolean;
  batch?:boolean;
  host?: { read: Set<number>; keys: Set<number> };
  answerStart?: number;
  inspectPages?: number[];
  rasterPages?: number[];
};
export function nativePage(p: Paper["pages"][number]) {
  const raw = p.textLines.map((l) => l.text).join("\n");
  check(permittedIntakeText(raw), "原页含个人资料，需核对。");
  // Watermarks and broken character maps are not useful OCR. Never discard the raster.
  const lines = p.textLines.filter(
    (l) => !/^\s*\{#\{.*\}#\}\s*$/u.test(l.text),
  );
  const body = lines.map((l) => l.text).join("");
  const readable = (body.match(/[\p{Letter}\p{Number}]/gu) ?? []).length;
  if (
    readable < 8 ||
    (body.match(/[\ufffd\ue000-\uf8ff]/g)?.length ?? 0) > readable / 5
  )
    return "";
  const y = (v: number) =>
    Math.max(0, Math.min(1000, Math.round((1000 * v) / Math.max(1, p.height))));
  return lines
    .map((l) => "[" + y(l.y) + "-" + y(l.y + l.height) + "] " + l.text)
    .join("\n");
}
const preview = z.strictObject({ no });
const proof = z.strictObject({no, part:words.optional(),page:page.optional()});
const deliver = z.strictObject({ items: z.array(row).nonempty() });
const wordDeliver = z.strictObject({
  items: z.array(row.omit({answerPage:true}).extend({
    answerLine: page.optional().describe("原件答案或解析起始段号"),
  })).nonempty(),
});
const tool = (name: string, description: string, schema: z.ZodType) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }),
});
const text = (value: unknown) => ({
  type: "text",
  text: JSON.stringify(value),
});
const image = async (buffer: Buffer) => ({
  type: "image",
  mimeType: "image/png",
  data: (
    await sharp(buffer)
      .resize({
        width: 1800,
        height: 2400,
        fit: "inside",
        withoutEnlargement: true,
      })
      .png()
      .toBuffer()
  ).toString("base64"),
});
class Correction extends Error {}
function check(ok: unknown, hint: string): asserts ok {
  if (!ok) throw new Correction(hint);
}
const version = (q: ParsedQuestionCandidate) =>
  reviewKey(JSON.stringify({...q,outline:undefined})+(q.outline?JSON.stringify(q.outline):"")).slice(0, 12);
// Check the raw fields before JSON escaping or adding display prefixes.
// Both transformations can conceal a marker at the beginning of a line.
function permittedFields(value:unknown):boolean {
  if (typeof value === "string") return permittedIntakeText(value);
  return !value || typeof value!=="object" || Object.entries(value).every(([key,v])=>permittedIntakeText(key)&&permittedFields(v));
}
const isSafeNo = (n: string) =>
  !Object.hasOwn(Object.prototype, n) && permittedIntakeText(n);

export function paperDesk(
  meta: Paper,
  peer: Paper | undefined,
  peerRevision: string | undefined,
  aliases: Map<string, string>,
  save: (next: Paper, nos: string[]) => Promise<void>,
  phase: (s: string) => void,
  hints: ReadingHints = {},
) {
  const state = meta.intake?.agentPaper;
  // A teacher-supplied, hash-matched page boundary is stronger evidence than a
  // model that repeats the same number in both columns of an answer table.
  const boundary = state?.answerStart ?? hints.answerStart;
  const answerStart =
    boundary &&
    Number.isInteger(boundary) &&
    boundary > 1 &&
    boundary <= meta.pages.length
      ? boundary
      : undefined;
  const inspectPages = new Set(state?.inspectPages ?? hints.inspectPages ?? []);
  const raster = new Set(state?.rasterPages ?? hints.rasterPages ?? []);
  const seen = hints.host?.read ?? new Set(state?.read);
  const keys = hints.host?.keys ?? new Set(state?.sourcePages);
  const delegated = state?.delegated ?? 0;
  // The caller allows text without rasters only for an original DOCX.
  const paragraphs = !meta.pageRasterAssetIds.length ? meta.pages[0]?.textLines : undefined;
  const word = paragraphs?.map(l => l.text) ?? meta.word?.paragraphs;
  const paperArgs = paragraphs ? wordRead : meta.word ? z.union([pageArgs, wordRead.extend({view:z.literal("word")})]) : pageArgs;
  const draftArgs = paragraphs ? wordDraft : meta.word ? pagedWordDraft : draft;
  const tools = [
    tool(
      "paper",
      paragraphs ? "读 Word 全文和段号，按 image 引用取嵌图" : "原卷。默认读文字和纵坐标，无可用文字看图。view=image 看原图",
      paperArgs,
    ),
    ...(peer
      ? [tool("key", "配套答案卷，默认读文字，view=image 看原图", pageArgs)]
      : []),
    tool("draft", "交回或修订一道大题。题目、试解分开，疑点可留空", draftArgs),
    tool("proof","按已保存正文和图生成学生打印校样。part 可选分段标识，默认整题；page 指校样页码。",proof),
    tool("preview", paragraphs ? "回看本题引用的 Word 段落和嵌图" : "回看某题实际裁图，核对边界与公式", preview),
    tool(
      "review",
      "查看草稿、版本和缺件。用 expected 登记自主确定的条目标识顺序",
      review,
    ),
    tool(
      "deliver",
      "交回简述和原答案。原答案需给" + (paragraphs ? "段号" : "页码") + "。可选标签维度 " +
        JSON.stringify(dimensions),
      paragraphs ? wordDeliver : deliver,
    ),
  ];
  const status = () => {
    const a = meta.intake?.agentPaper;
    const missing = a?.expected.filter((n) => !a.delivered.includes(n)) ?? [];
    return {
      received: meta.questions.length,
      delivered: a?.delivered.length ?? 0,
      missing,
      archiveNote: a?.archiveNote,
      complete: !!a?.archiveNote || (
        !!a?.expected.length && !a.unlisted?.length &&
        !missing.length &&
        a.delivered.length === meta.questions.length &&
        seen.size === meta.pages.length),
      delegated,
    };
  };
  async function change(
    nos: string[],
    edit: (
      next: Paper,
      a: NonNullable<NonNullable<Paper["intake"]>["agentPaper"]>,
    ) => void,
  ) {
    const next = structuredClone(meta);
    const intake = (next.intake ??= {});
    intake.layout = { by: "agent", kind: "agent" };
    const a = (intake.agentPaper ??= {
      expected: [],
      delivered: [],
      delegated,
      peerRevision,
      read: [],
      sourcePages: [],
    });
    Object.assign(a, { delegated, read: [...seen], sourcePages: [...keys] });
    if (answerStart) {
      a.answerStart = answerStart;
    }
    if (inspectPages.size) a.inspectPages = [...inspectPages];
    if (raster.size) a.rasterPages = [...raster];
    delete next.layoutPending;
    delete next.pageDraft;
    edit(next, a);
    applyGroups(next.questions,next.groups??[],meta.groups);
    next.questions.sort((q, r) =>
      a.expected.length &&
      a.expected.includes(q.questionNo) &&
      a.expected.includes(r.questionNo)
        ? a.expected.indexOf(q.questionNo) - a.expected.indexOf(r.questionNo)
        : q.pageStart - r.pageStart ||
          (q.wordLines?.[0] ?? q.regions[0]?.y ?? 0) - (r.wordLines?.[0] ?? r.regions[0]?.y ?? 0) ||
          q.questionNo.localeCompare(r.questionNo, "zh", { numeric: true }),
    );
    for (const [i, q] of next.questions.entries()) {
      q.qSeq = i + 1;
      const solution = intake.solutions?.[q.questionNo];
      if (solution && nos.includes(q.questionNo)) solution.questionHash = reviewKey(JSON.stringify(q));
    }
    next.needsManualRegion = next.questions.some((q) => q.requiresManualCrop);
    next.manualRegionReason =
      "助教自主录卷，题面、公式、图和答案仍需对照原件。";
    await save(next, nos);
    meta = next;
  }
  const find = (n: string) => meta.questions.find((q) => q.questionNo === n);
  const locate = (index: number, answer: boolean) => {
    const p = answer ? peer : meta;
    const info = p?.pages[index - 1],
      id = p?.pageRasterAssetIds[index - 1];
    check(info && id, "页码不存在，检查总页数");
    return { info, id };
  };
  async function read(index: number, answer: boolean, visual = false) {
    const { info, id } = locate(index, answer);
    const body = nativePage(info);
    phase(
      (answer ? "核对原答案" : "读原卷") +
        "第 " +
        index +
        " / " +
        (answer ? peer! : meta).pages.length +
        " 页",
    );
    const data =
      !visual && body
        ? text({ page: index, lines: body, ...(answer || !inspectPages.has(index) && !raster.has(index) ? {} : {hint:"本页文字或图示需结合 view=image 核对"}) })
        : await image(await readIntakePage(id));
    (answer ? keys : seen).add(index);
    return [data];
  }
  function wordText(from: number, to: number, source=word) {
    check(source && from <= to && to <= source.length, "请按原文段号核对范围");
    const lines = source.slice(from - 1, to);
    check(permittedIntakeText(lines.join("\n")), "材料含个人信息，请核对原件");
    return lines.map((line, i) => "[" + (from+i) + "] " + line).join("\n");
  }
  async function embedded(ref: string, source: string) {
    const id = meta.embeddedImageAssetMap[ref];
    check(/^docx-img-\d+$/.test(ref) && typeof id === "string" && imageRefs(source).includes(ref),
      "请使用原文段落中的图号");
    const {asset,buffer} = await readQuestionAsset(id);
    check(asset.assetKind === "diagram_crop" && asset.mimeType.startsWith("image/"), "请核对 Word 嵌图");
    return image(buffer);
  }
  async function submit(d: z.infer<typeof pagedWordDraft> | z.infer<typeof wordDraft>) {
    const n = d.no===undefined?"片段-"+reviewKey(JSON.stringify([d.rawLabel,d.page,
      "regions" in d?d.regions:undefined,d.fromLine,d.toLine,d.stem,d.blocks,d.brief])).slice(0,10):String(d.no);
    const plan=prepareBlocks(d.stem,d.blocks,d.optionNotes);
    const imageOnly=!plan.text && !d.options?.length;
    const draftText=plan.text || (imageOnly?"[原图]":d.shared?.trim()?"":"[题干待核]");
    const notes=plan.warnings;
    if(!plan.text && !imageOnly && !d.shared)notes.push("题干待核，选项已保存");
    if(d.optionNotes?.length && d.optionNotes.length!==d.options?.length)notes.push("选项说明数量与题目不同，请按原件核对");
    check(!meta.intake?.agentPaper?.archiveNote, "已仅归档。需要收题时先用 review 登记新的 expected");
    if(d.brief||d.keywords||d.issue)check(permittedFields([d.brief,d.keywords,d.issue]),"请移除简述中的个人信息");
    check(
      isSafeNo(n) &&
        permittedFields(d) &&
        !unsafeStudentText([d.shared, draftText, ...(d.options ?? [])].join("\n")),
      "请分离题面、答案及个人资料后重交",
    );
    check(Boolean(d.fromLine) === Boolean(d.toLine), "请同时给出起止段号");
    const wordLines: [number,number] | undefined = d.fromLine && d.toLine ? [d.fromLine,d.toLine] : undefined;
    let diagramRefs: string[] = [];
    if (wordLines) {
      check(!paragraphs || seen.has(1), "请先用 paper 读取 Word 原文");
      const refs = new Set(imageRefs(wordText(...wordLines)));
      diagramRefs = [...new Set(imageRefs([d.shared,draftText,...(d.options??[])].join("\n")))];
      diagramRefs = diagramRefs.filter(r=>/^docx-img-\d+$/.test(r) && refs.has(r) && meta.embeddedImageAssetMap[r]);
    }
    const loose=d.page!==undefined && (!("regions" in d)||!d.regions?.length);
    if(loose)notes.push("按页保留，题面范围待核");
    check(wordLines||loose||"regions" in d&&d.regions?.length,"请提供来源页码、原题范围或 Word 段号。题框不清时只填 page 即可。");
    const regions = (loose?[{page:d.page!,top:0,bottom:1000,left:0,right:1000}]:"regions" in d ? d.regions??[] : []).map((r) => {
      const p = meta.pages[r.page - 1],
        left = r.left ?? 0,
        right = r.right ?? 1000;
      check(
        p && seen.has(r.page) && right > left && r.bottom > r.top,
        "先读原页，确认框的上下左右顺序。坐标为 0 到 1000",
      );
      return {
        page: r.page,
        x: (p.width * left) / 1000,
        y: (p.height * r.top) / 1000,
        w: (p.width * (right - left)) / 1000,
        h: (p.height * (r.bottom - r.top)) / 1000,
      };
    });
    const pageStart = regions[0]?.page ?? 1,
      pageEnd = regions.at(-1)?.page ?? 1;
    check(
      regions.every((r, i) => !i || r.page >= regions[i - 1].page),
      "跨页题请按页码顺序交回",
    );
    const prior = find(n);
    const q: ParsedQuestionCandidate = {
      ...((d.points??prior?.printedPoints)!==undefined ? {printedPoints:d.points??prior?.printedPoints}:{}),
      ...(d.questionType||prior?.questionType ? {questionType:d.questionType||prior?.questionType}:{}),
      qSeq: prior?.qSeq ?? meta.questions.length + 1,
      questionNo: n,
      rawLabel: d.rawLabel ?? prior?.rawLabel ?? n,
      sectionIdx: prior?.sectionIdx ?? 0,
      sectionTitle: d.sectionTitle ?? prior?.sectionTitle ?? null,
      stemText: draftText,
      ...(plan.outline?{outline:plan.outline}:{}),
      sharedStemText: d.shared || null,
      hasSharedStem: !!d.shared,
      options: d.options ?? [],
      pageStart,
      pageEnd,
      hasCrossPage: pageEnd > pageStart,
      regions,
      ...(wordLines ? { wordLines } : {}),
      diagramRefs,
      visualCount: diagramRefs.length || (d.figure ? 1 : 0),
      hasLeakMarkers: false,
      reviewRequired: true,
      ...(loose?{requiresManualCrop:true}:{}),
      answerText: null,
      analysisText: null,
      analysisStatus: "pending_supplement",
    };
    check(!prior || !d.revision || d.revision === version(prior), "已有更新版本，请先 review");
    if(imageOnly && wordLines && !regions.length) {
      q.stemText=wordText(...wordLines).replace(/^\[\d+\] /gm,"").trim()||"[缺图]";
      check(!unsafeStudentText(q.stemText),"请将题面与答案分开");
      q.diagramRefs=imageRefs(q.stemText).filter(r=>/^docx-img-\d+$/.test(r)&&meta.embeddedImageAssetMap[r]);
    }
    const bindings=await saveIntakeFigures(meta,q,"figures" in d?d.figures??[]:[],prior,answerStart,imageOnly&&!!regions.length,notes);
    if(!q.outline && prior?.outline && q.stemText===prior.stemText &&
       JSON.stringify(q.options)===JSON.stringify(prior.options))q.outline=prior.outline;
    for(const part of namedAsks(q))if(part.incomplete)notes.push("第 "+part.part+" 问的材料待核，暂时保留整题");
    const issue=[d.issue,...notes].filter(Boolean).join(" · ");
    const brief=d.brief|| (imageOnly?"原图题 · "+(d.rawLabel??n):undefined);
    // Repositioning a figure must not erase an already transcribed answer or
    // authorize it for a different prompt. Changed text is reviewed separately.
    const wording = (v:ParsedQuestionCandidate) => JSON.stringify(
      [v.sharedStemText ?? "", v.stemText, ...v.options].map(s => s.replace(/!\[[^\]]*\]\([^)]+\)/g,"").replace(/\s/g,"")));
    const sameQuestion = prior && d.revision && wording(prior) === wording(q) &&
      JSON.stringify(prior.wordLines) === JSON.stringify(q.wordLines) &&
      JSON.stringify(prior.regions.map(r=>draftBox(meta,r,prior.pageStart))) ===
      JSON.stringify(q.regions.map(r=>draftBox(meta,r,q.pageStart)));
    if (prior && sameQuestion) {
      q.answerText = prior.answerText;
      q.analysisText = prior.analysisText;
      q.analysisStatus = prior.analysisStatus;
      if (prior.answerLine) q.answerLine = prior.answerLine;
      if (prior.answerPages) q.answerPages = prior.answerPages;
      if (prior.requiresManualCrop) q.requiresManualCrop = true;
    }
    // A repeated passage may be intentional. Save the draft and return the observation.
    let warning: string | undefined;
    if(d.brief){
      const normal=(item:ParsedQuestionCandidate)=>[item.sharedStemText,item.stemText,...item.options].join("").normalize("NFKC")
        .replace(/\s/g,"").replace(/△/g,"Δ").replace(/[。，,]/g,"");
      const signature=normal(q);
      const repeated=signature.length>=20&&meta.questions.find(old=>old.questionNo!==n&&normal(old)===signature);
      if(repeated) warning="与已录的 "+repeated.questionNo+" 同文，请核对是否刻意重复。";
    }
    if (
      prior &&
      version(prior) === version(q) &&
      !d.revision &&
      (!d.brief||d.brief===meta.intake?.briefs?.[n]?.text) &&
      JSON.stringify(meta.intake?.solutions?.[n]?.draft) ===
        JSON.stringify(d.solution) &&
      meta.intake?.solutions?.[n]?.held?.[0]?.reason === d.doubt
    )
      return [text({ no: n, revision: version(prior), questionRevision: version(prior), unchanged: true })];
    check(
      !prior || d.revision === version(prior),
      "同号题已有草稿，先 review，再用 revision 修正本题",
    );
    phase("收取第 " + n + " 题草稿");
    await change([n], (next, a) => {
      Object.assign(next.embeddedImageAssetMap, bindings);
      next.questions = next.questions
        .filter((v) => v.questionNo !== n)
        .concat(q);
      a.delivered = a.delivered.filter((s) => s !== n);
      if(!a.expected.includes(n)&&!a.unlisted?.includes(n))(a.unlisted??=[]).push(n);
      const intake = next.intake!;
      if (intake.briefs && !sameQuestion) delete intake.briefs[n];
      if(brief||issue||d.keywords?.length||sameQuestion&&intake.briefs?.[n]){
        const old=intake.briefs?.[n];
        (intake.briefs??={})[n]={text:brief??old?.text??"",keywords:d.keywords??old?.keywords??[],issue:issue||undefined};
      }
      if (intake.suggestions&&!sameQuestion) delete intake.suggestions[n];
      if (intake.solutions&&!sameQuestion) delete intake.solutions[n];
      if (d.solution || d.doubt)
        (intake.solutions ??= {})[n] = {
          questionHash: "",
          draft: d.solution,
          held: d.doubt
            ? [{ ref: "T1", part: "", reason: d.doubt }]
            : undefined,
        };
    });
    return [
      text({
        no: n,
        revision: version(find(n)!), questionRevision: version(find(n)!),
        received: true,
        warning, notes,
        figures: draftFigures(meta,q),
        check: q.visualCount ? q.diagramRefs.length ? "请用 preview 复核原题和配图位置" : "题面尚未绑定局部图，请用 figures 指明图框和位置" : undefined,
      }),
    ];
  }
  // Only the editor uses review. Every successful change replaces meta;
  // a new session or a changed question therefore receives the full sheet.
  let lastReview: Paper | undefined;
  async function inspect(expected?: string[], full = false, groups?: QuestionGroup[], nos?: (string|number)[]) {
    if(groups || (expected && meta.groups)){
      for(const c of groups?.flatMap(g=>g.context)??[]){
        if(c.page)check(seen.has(c.page),"请先查看共同材料所在页");
        const refs=imageRefs(c.text);
        if(refs.length){
          const wordRefs = c.wordLines && (!paragraphs || seen.has(1))
            ? new Set(imageRefs(wordText(...c.wordLines))) : new Set<string>();
          const members = groups?.find(g=>g.context.includes(c))?.members ?? [];
          const sourceOf = (ref:string) => members.some(m => {
            const q=find(m.no), rect=q?.figureRegions?.[ref];
            return rect && q?.diagramRefs.includes(ref) && rect.page===c.page;
          });
          check(refs.every(r=>(wordRefs.has(r)||sourceOf(r))&&meta.embeddedImageAssetMap[r]),
            "共用图须来自所标段落或本组成员已绑定的同页局部图。");
        }
      }
      const problem=groupIssue(groups??meta.groups??[],expected??meta.intake?.agentPaper?.expected??[]);
      check(!problem,problem??"请核对题组");
    }
    if(groups && JSON.stringify(groups)!==JSON.stringify(meta.groups??[])){
      check(expected||meta.intake?.agentPaper?.expected.length,"请先提供 expected");
      check(!expected||expected.every(isSafeNo)&&new Set(expected).size===expected.length&&meta.questions.every(q=>expected.includes(q.questionNo)),"题组清单需覆盖全部已有标识");
      await change([], (next,a)=>{
        if(expected){a.expected=expected;delete a.unlisted;}
        next.groups=groups;
        delete a.archiveNote;
      });
    }
    if (
      expected &&
      JSON.stringify(expected) !==
        JSON.stringify(meta.intake?.agentPaper?.expected)
    ) {
      check(
        expected.every(isSafeNo) &&
          new Set(expected).size === expected.length &&
          meta.questions.every((q) => expected.includes(q.questionNo)),
        "条目标识需唯一并覆盖已有草稿。不同章节的印刷题号可重复，请给它们不同标识",
      );
      await change([], (_, a) => {
        delete a.archiveNote;
        a.expected = expected;
        delete a.unlisted;
      });
    }
    const a = meta.intake?.agentPaper;
    if (!nos && !full && lastReview === meta) {
      return [
        text({
          ...status(),
          unchanged: true,
          read: [...seen],
          answerPagesRead: [...keys],
          note: "草稿无变化。需要重读可传 full:true。",
        }),
      ];
    }
    if (!nos) lastReview = meta;
    const selected=nos && new Set(nos.map(String));
    const compact=!full && !selected && meta.questions.length>20;
    return [
      text({
        ...status(),
        pages: meta.pages.length,
        answerPages: peer?.pages.length ?? 0,
        expected: a?.expected,
        groups: meta.groups,
        read: [...seen],
        ...(compact?{note:"按需用 review.nos 取指定草稿。missing 包含未写和已写未交的条目，已有草稿可直接 deliver。"}:{}),
        questions: meta.questions.filter(q=>!selected||selected.has(q.questionNo)).map((q) => compact
          ? {no:q.questionNo,page:q.pageStart,delivered:a?.delivered.includes(q.questionNo)??false}
          : ({
          no: q.questionNo,
          group:membership(meta.groups,q.questionNo),
          rawLabel: q.rawLabel,points:q.printedPoints,questionType:q.questionType,
          sectionTitle: q.sectionTitle,
          revision: version(q), questionRevision: version(q),
          wordLines:q.wordLines,answerLine:q.answerLine,
          regions: q.regions.map(r => draftBox(meta,r,q.pageStart)),
          figures:draftFigures(meta,q),
          checks:promptConcerns([q.sharedStemText,q.stemText].join("\n"),q.options),
          blocks: q.outline?originalBlocks(q):undefined,
          optionNotes:q.outline?.optionNotes,
          stem: q.stemText,
          options: q.options,
          shared: q.sharedStemText,
          tasks: intakeTasks(q),
          brief:meta.intake?.briefs?.[q.questionNo],
          trial: meta.intake?.solutions?.[q.questionNo]?.draft,
          doubts: meta.intake?.solutions?.[q.questionNo]?.held,
          printed: q.answerText, printedAnalysis:q.analysisText, answerPages:q.answerPages,
          tags: meta.intake?.suggestions?.[q.questionNo]?.labels.map(
            (t) => t.tag,
          ),
        })),
      }),
    ];
  }
  async function finish(items: (z.infer<typeof row> & {answerLine?:number})[]) {
    const nos = items.map((i) => String(i.no));
    check(new Set(nos).size === nos.length, "重复题号，请每题一行");
    const notes:string[]=[];
    phase("核对答案与标注");
    await change(nos, (next, a) => {
      for (const item of items) {
        const n = String(item.no),
          q = next.questions.find((v) => v.questionNo === n);
        if(!q){notes.push("尚未保存第 "+n+" 题，跳过此项");continue;}
        if(!a.expected.includes(n)){
          if(!a.unlisted?.includes(n))(a.unlisted??=[]).push(n);
          notes.push("第 "+n+" 题先按片段保留，原卷目录待核");
        }
        check(permittedFields(item), "请移除个人信息");
        if (item.printed || item.printedAnalysis) {
          q.answerText = item.printed ?? null;
          q.analysisText = item.printedAnalysis ?? null;
          q.analysisStatus =
            q.answerText && q.analysisText ? "complete" : "pending_supplement";
          if (paragraphs) {
            check(item.answerLine && item.answerLine <= paragraphs.length && seen.has(1),
              "请先读取 Word 并提供原卷答案所在段号 answerLine");
            q.answerLine = item.answerLine;
          } else {
            const p = item.answerPage;
            check(
              p && (peer ? keys : seen).has(p),
              "第 " +
                n +
                " 题请先读取印刷答案所在页并填写 answerPage，试解请放 draft",
            );
            q.answerPages = [p, p];
            if (!peer && p >= q.pageStart && p <= q.pageEnd)
              q.requiresManualCrop = true;
          }
        }
        if(item.brief || item.issue || item.keywords){
          const previous=next.intake!.briefs?.[n];
          (next.intake!.briefs??={})[n]={text:item.brief??previous?.text??"",keywords:item.keywords??previous?.keywords??[],
            issue:item.issue??previous?.issue};
        }
        if(!item.parts&&!item.labels){
          if(!a.delivered.includes(n))a.delivered.push(n);
          continue;
        }
        const tasks = intakeTasks(q);
        const labels: IntakeLabel[] = [];
        const groups =
          item.parts ??
          (tasks.length === 1 && item.labels
            ? [{ ref: tasks[0].ref, labels: item.labels }]
            : []);
        if(!groups.length)notes.push("第 "+n+" 题有多问，可按自定标识另补标签");
        for (const part of groups) {
          const task = tasks.find(t => t.id===part.ref) ?? tasks.find(t=>t.ref===part.ref) ?? tasks.find(t=>t.part===part.ref);
          if(!task){notes.push("第 "+n+" 题标注未定位："+part.ref);continue;}
          for (const [dimension, values] of Object.entries(part.labels)) {
            if(!Object.hasOwn(dimensions, dimension)){notes.push("第 "+n+" 题未识别标注维度 "+dimension);continue;}
            for (const value of values) {
              const tag = aliases.get(termKey(dimension, value)) ?? value;
              if (
                !labels.some(
                  (l) =>
                    l.part === task.part &&
                    l.dimension === dimension &&
                    l.tag === tag,
                )
              )
                labels.push({
                  dimension,
                  tag,
                  part: task.part,
                  evidence: task.text,
                });
            }
          }
        }
        if(labels.length){
          const current=next.intake!.suggestions?.[n];
          const earlier=current?.labels??[];
          const delta=labels.filter(l=>!earlier.some(e=>e.part===l.part&&e.tag===l.tag&&e.dimension===l.dimension));
          (next.intake!.suggestions ??= {})[n] = {...current,labels:[...earlier,...delta]};
        }
        if (!a.delivered.includes(n)) a.delivered.push(n);
      }
    });
    return [text({ ...status(), saved: nos.filter(n=>!!find(n)), notes, coverage:intakeCoverage(meta), formalWrites: 0 })];
  }
  async function call(
    name: string,
    args: unknown,
  ) {
    try {
      if (name === "paper" || name === "key") {
        if (word && name === "paper" && (paragraphs ||
            args && typeof args === "object" && "view" in args && args.view === "word")) {
          const { image: ref, fromLine, toLine, reread } = wordRead.parse(args);
          if (reread) {
            check(hints.rereadWord,"仅在本卷录入委托中可重读原件");
            const current = await hints.rereadWord();
            const lines = wordText(fromLine ?? 1, toLine ?? current.lines.length, copyWordLines(current));
            if (ref) return {content:[await embedded(ref, lines)]};
            const sameCount = current.lines.length === word.length;
            if (paragraphs && sameCount) seen.add(1);
            return {content:[text({lines, paragraphs:current.lines.length, reread:true,
              unsupported:current.unsupported, storedParagraphs:word.length,
              hint:"刚从原件重读，已保存正文不变。"+(sameCount
                ?"修正前请核对原段号和图号。"
                :"原件段落数有变化，需对照原有段号再交回。")})]};
          }
          const lines = wordText(fromLine ?? 1, toLine ?? word.length);
          if(ref) return {content:[await embedded(ref, lines)]};
          if (paragraphs) seen.add(1);
          return {content:[text({lines, paragraphs:word.length, previewWarning:meta.word?.previewWarning,
            hint:"段号用于定位，不代表页码。旧公式预览仅供核对，缺字或出现 [FORMULA] 可传 reread=true 重读原件。"})]};
        }
        const input = pageArgs.parse(args);
        if(input.box){
          const pageNo=input.page??1,isKey=name==="key";
          const {info,id}=locate(pageNo,isKey);
          nativePage(info);
          const {top,bottom,left=0,right=1000}=input.box;
          check(right>left&&bottom>top,"请检查裁图边界");
          const crop=await studentCrop(await readIntakePage(id),{page:pageNo,x:info.width*left/1000,y:info.height*top/1000,
            w:info.width*(right-left)/1000,h:info.height*(bottom-top)/1000},
            info.textLines.flatMap(l=>l.overprints?.map(o=>o.rect)??[]));
          (isKey?keys:seen).add(pageNo);
          return {content:[await image(crop.data)]};
        }
        return {
          content: await read(
            input.page ?? 1,
            name === "key",
            input.view === "image",
          ),
        };
      }
      if (name === "draft") return { content: await submit(draftArgs.parse(args)) };
      if (name === "review") {
        const r = review.parse(args);
        if (r.archiveNote) {
          check(!r.expected && !r.groups && !meta.questions.length && !meta.intake?.agentPaper?.delivered.length,
            "仅归档不清空已交回的草稿。请先核对已有内容。");
          check(seen.size === meta.pages.length && !!seen.size, "请先通读原件再说明归档用途");
          check(permittedIntakeText(r.archiveNote), "说明中不能包含个人信息");
          await change([], (next,a) => {
            a.archiveNote=r.archiveNote;
            a.expected=[];
            next.manualRegionReason="仅归档 · "+r.archiveNote;
          });
        }
        return { content: await inspect(r.expected?.map(String), r.full,r.groups,r.nos) };
      }
      if (name === "deliver")
        return { content: await finish((paragraphs ? wordDeliver : deliver).parse(args).items) };
      if (name === "proof") {
        const input=proof.parse(args);
        const result=await intakeProof(meta,String(input.no),input.part);
        const page=input.page??1;
        const output=result.pages[page-1];
        check(output,"校样共 "+result.pages.length+" 页");
        return {content:[text({no:input.no,part:input.part,page,pages:result.pages.length,
          checks:result.checks,figures:result.figures,source:"student_print"}),await image(output)]};
      }
      if (name === "preview") {
        const q = find(String(preview.parse(args).no));
        check(q, "请先用 draft 交回这道题");
        const content = [
          text({ no: q.questionNo, revision: version(q), questionRevision: version(q) }),
        ] as Array<ReturnType<typeof text> | Awaited<ReturnType<typeof image>>>;
        if (q.wordLines) {
          const lines = wordText(...q.wordLines);
          content.push(text({lines}));
          for (const ref of q.diagramRefs.filter(r => r.startsWith("docx-"))) content.push(await embedded(ref, lines));
        }
        for (const r of q.regions) {
          const p = (r.page ?? q.pageStart) - 1;
          const masks = meta.pages[p].textLines.flatMap(
            (l) => l.overprints?.map((a) => a.rect) ?? [],
          );
          content.push(
            await image(
              (
                await studentCrop(
                  await readIntakePage(meta.pageRasterAssetIds[p]),
                  r,
                  masks,
                )
              ).data,
            ),
          );
        }
        for (const ref of Object.keys(q.figureRegions ?? {})) {
          if (!q.diagramRefs.includes(ref)) continue;
          const asset = await readQuestionAsset(meta.embeddedImageAssetMap[ref]);
          check(["diagram_crop","question_crop"].includes(asset.asset.assetKind), "请核对单题配图");
          content.push(text({figure:ref}),await image(asset.buffer));
        }
        return { content };
      }
      throw new Correction("请使用当前试卷的工具");
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof Correction || error instanceof ServiceError))
        throw error;
      const message =
        error instanceof z.ZodError
          ? error.issues
              .map((i) => i.path.join(".") + " " + i.message)
              .join("，")
          : error.message;
      return { isError: true, content: [text({ retry: message })] };
    }
  }
  return {
    tools,
    call,
    status,
    assignment: (paragraphs
      ? "Word 原文共 " + paragraphs.length + " 段。paper 直接读，paper({image:图号}) 看图。用 fromLine、toLine 代替坐标，保留题面图片引用。原答案用 answerLine 定位。"
      : "原卷 " +
      meta.pages.length +
      " 页，配套答案卷 " +
      (peer?.pages.length ?? 0) +
      " 页。局部配图在原位写 ![图](fig-A)，draft.figures 绑定题框内的图框，preview 对照原题。") +
      (meta.word ? "分页外保留 Word 原文。paper 传 view=word 看段落，带 image 取嵌图；draft 附 fromLine、toLine 可按原位引用。"+(meta.word.previewWarning??"") : "") +
      (state ? "本次续接，保留已交条目和题号。先 review 查缺口，已有草稿按需取 nos，能直接 deliver 就不重新誊写。分批交回，不等全卷结束。" : ""),
  };
}
export type PaperDesk = ReturnType<typeof paperDesk>;
