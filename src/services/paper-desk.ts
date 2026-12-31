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
import type { StoredMaterialPagesMeta as Paper } from "./question-capture-service";
import { readIntakePage } from "./qwen-intake-runner";
import { imageRefs } from "@/lib/question-bank/paper-images";
import { readQuestionAsset, studentCrop } from "./question-asset-storage";
import { reviewKey } from "./shared-candidate-search";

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
  no,
  rawLabel: words.max(80).optional().describe("原件上的印刷编号，可重复"),
  sectionTitle: words.max(160).optional().describe("原件分节或专题名"),
  regions: z
    .array(region)
    .min(1)
    .describe("全页左上为原点，宽高均按1000，按阅读顺序，可跨页。缺省整行"),
  stem: words.describe(
    "原题含小问，各小问的选项和材料紧随对应设问保留，不含答案",
  ),
  shared: z.string().optional(),
  options: z
    .array(words)
    .optional()
    .describe("只放整道题共用的一组选项。多小问各自的选项放回 stem 中原处"),
  figure: z.boolean().optional(),
  solution: solutionDraft.optional().describe("仅教师另行要求试解时使用"),
  doubt: z.string().max(500).optional().describe("无法作答时注明原因"),
  revision: z
    .string()
    .optional()
    .describe("修订已有草稿时填 review 中的版本号"),
});
const wordDraft = draft.omit({ regions: true }).extend({
  fromLine: page.describe("题面在 Word 中的起始段号，从 1 开始"),
  toLine: page.describe("题面结束段号，含最后一段，不含答案解析"),
});
const wordRead = z.strictObject({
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
  reviewKey(JSON.stringify(q)).slice(0, 12);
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
  let delegated = state?.delegated ?? 0;
  // The caller allows text without rasters only for an original DOCX.
  const paragraphs = !meta.pageRasterAssetIds.length ? meta.pages[0]?.textLines : undefined;
  const tools = [
    tool(
      "paper",
      paragraphs ? "读 Word 全文和段号，按 image 引用取嵌图" : "原卷。默认读文字和纵坐标，无可用文字看图。view=image 看原图",
      paragraphs ? wordRead : pageArgs,
    ),
    ...(peer
      ? [tool("key", "配套答案卷，默认读文字，view=image 看原图", pageArgs)]
      : []),
    tool("draft", "交回或修订一道大题。题目、试解分开，疑点可留空", paragraphs ? wordDraft : draft),
    tool("preview", paragraphs ? "回看本题引用的 Word 段落和嵌图" : "回看某题实际裁图，核对边界与公式", preview),
    tool(
      "review",
      "查看草稿、版本和缺件。用 expected 登记自主确定的条目标识顺序",
      review,
    ),
    tool(
      "deliver",
      "总编交回 brief 与原答案。原答案需给" + (paragraphs ? "段号" : "页码") + "。可选标签维度 " +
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
        !!a?.expected.length &&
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
    intake.layout = { by: hints.host ? "agent" : "qwen", kind: "agent" };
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
  function wordText(from: number, to: number) {
    check(paragraphs && from <= to && to <= paragraphs.length, "请按原文段号核对范围");
    const lines = paragraphs.slice(from - 1, to).map((line, i) => "[" + (from+i) + "] " + line.text).join("\n");
    check(permittedIntakeText(lines), "材料含个人信息，请核对原件");
    return lines;
  }
  async function embedded(ref: string, source: string) {
    const id = meta.embeddedImageAssetMap[ref];
    check(/^docx-img-\d+$/.test(ref) && typeof id === "string" && imageRefs(source).includes(ref),
      "请使用原文段落中的图号");
    const {asset,buffer} = await readQuestionAsset(id);
    check(asset.assetKind === "diagram_crop" && asset.mimeType.startsWith("image/"), "请核对 Word 嵌图");
    return image(buffer);
  }
  async function submit(d: z.infer<typeof draft> | z.infer<typeof wordDraft>) {
    const n = String(d.no);
    check(!meta.intake?.agentPaper?.archiveNote, "已仅归档。需要收题时先用 review 登记新的 expected");
    if(d.brief||d.keywords||d.issue)check(permittedIntakeText(JSON.stringify([d.brief,d.keywords,d.issue])),"请移除简述中的个人信息");
    check(
      isSafeNo(n) &&
        permittedIntakeText(JSON.stringify(d)) &&
        !unsafeStudentText([d.shared, d.stem, ...(d.options ?? [])].join("\n")),
      "请分离题面、答案及个人资料后重交",
    );
    const wordLines: [number,number] | undefined = "fromLine" in d ? [d.fromLine,d.toLine] : undefined;
    let diagramRefs: string[] = [];
    if (wordLines) {
      check(seen.has(1), "请先用 paper 读取 Word 原文");
      const refs = new Set(imageRefs(wordText(...wordLines)));
      diagramRefs = [...new Set(imageRefs([d.shared,d.stem,...(d.options??[])].join("\n")))];
      check(diagramRefs.every(r=>/^docx-img-\d+$/.test(r) && refs.has(r) && meta.embeddedImageAssetMap[r]),
        "题图需取自选定段落，无法读取的图请标记为[缺图]");
    }
    const regions = ("regions" in d ? d.regions : []).map((r) => {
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
      qSeq: prior?.qSeq ?? meta.questions.length + 1,
      questionNo: n,
      rawLabel: d.rawLabel ?? prior?.rawLabel ?? n,
      sectionIdx: prior?.sectionIdx ?? 0,
      sectionTitle: d.sectionTitle ?? prior?.sectionTitle ?? null,
      stemText: d.stem,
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
      answerText: null,
      analysisText: null,
      analysisStatus: "pending_supplement",
    };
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
      return [text({ no: n, revision: version(prior), unchanged: true })];
    check(
      !prior || d.revision === version(prior),
      "同号题已有草稿，先 review，再用 revision 修正本题",
    );
    phase("收取第 " + n + " 题草稿");
    await change([n], (next, a) => {
      next.questions = next.questions
        .filter((v) => v.questionNo !== n)
        .concat(q);
      a.delivered = a.delivered.filter((s) => s !== n);
      const intake = next.intake!;
      if (intake.briefs) delete intake.briefs[n];
      if(d.brief){
        (intake.briefs??={})[n]={text:d.brief,keywords:d.keywords??[],issue:d.issue};
      }
      if (intake.suggestions) delete intake.suggestions[n];
      if (intake.solutions) delete intake.solutions[n];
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
        revision: version(q),
        received: true,
        warning,
        check: q.visualCount ? "请用 preview 复核配图" : undefined,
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
          check(c.wordLines&&seen.has(1),"共用嵌图请附上 Word 原文段落范围");
          const valid=new Set(imageRefs(wordText(...c.wordLines)));
          check(refs.every(r=>valid.has(r)&&meta.embeddedImageAssetMap[r]),"请核对共同材料的嵌图出处");
        }
      }
      const problem=groupIssue(groups??meta.groups??[],expected??meta.intake?.agentPaper?.expected??[]);
      check(!problem,problem??"请核对题组");
    }
    if(groups && JSON.stringify(groups)!==JSON.stringify(meta.groups??[])){
      check(expected||meta.intake?.agentPaper?.expected.length,"请先提供 expected");
      check(!expected||expected.every(isSafeNo)&&new Set(expected).size===expected.length&&meta.questions.every(q=>expected.includes(q.questionNo)),"题组清单需覆盖全部已有标识");
      await change([], (next,a)=>{
        if(expected)a.expected=expected;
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
          note: "草稿无变化。派出的任务会主动交回，等待通知即可。需要重读可传 full:true。",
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
          rawLabel: q.rawLabel,
          sectionTitle: q.sectionTitle,
          revision: version(q),
          wordLines:q.wordLines,answerLine:q.answerLine,
          regions: q.regions.map((r) => {
            const p = meta.pages[(r.page ?? q.pageStart) - 1];
            return {
              page: r.page,
              top: Math.round((r.y * 1000) / p.height),
              bottom: Math.round(((r.y + r.h) * 1000) / p.height),
              left: Math.round((r.x * 1000) / p.width),
              right: Math.round(((r.x + r.w) * 1000) / p.width),
            };
          }),
          stem: q.stemText,
          options: q.options,
          shared: q.sharedStemText,
          tasks: intakeTasks(q),
          brief:meta.intake?.briefs?.[q.questionNo],
          trial: meta.intake?.solutions?.[q.questionNo]?.draft,
          doubts: meta.intake?.solutions?.[q.questionNo]?.held,
          printed: q.answerText,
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
    phase("核对答案、统一全卷标签");
    await change(nos, (next, a) => {
      check(
        a.expected.length,
        "先用 review 登记全卷题号 expected，含未交回的题",
      );
      for (const item of items) {
        const n = String(item.no),
          q = next.questions.find((v) => v.questionNo === n);
        check(
          q && a.expected.includes(n),
          "第 " + n + " 题尚未交回或不在清单，先 review",
        );
        check(permittedIntakeText(JSON.stringify(item)), "请移除个人信息");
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
        if(item.brief)(next.intake!.briefs??={})[n]={text:item.brief,keywords:item.keywords??[],issue:item.issue};
        if(next.intake!.briefs?.[n]&&!item.parts&&!item.labels){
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
        check(
          groups.length > 0,
          "第 " +
            n +
            " 题请依 review 中的设问编号填写 parts，单问可直接填 labels",
        );
        for (const part of groups) {
          const task = tasks.find((t) => t.ref === part.ref);
          check(task, "第 " + n + " 题引用错误，请按 review 的 T 编号重交");
          for (const [dimension, values] of Object.entries(part.labels)) {
            check(
              Object.hasOwn(dimensions, dimension),
              "请用标签维度英文名 " + JSON.stringify(dimensions),
            );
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
        check(
          labels.length > 0 && labels.length <= 150,
          "第 " + n + " 题需要简短的可检索标签",
        );
        (next.intake!.suggestions ??= {})[n] = { labels };
        if (!a.delivered.includes(n)) a.delivered.push(n);
      }
    });
    return [text({ ...status(), saved: nos, formalWrites: 0 })];
  }
  async function call(
    name: string,
    args: unknown,
  ) {
    try {
      if (name === "paper" || name === "key") {
        if (paragraphs && name === "paper") {
          const { image: ref } = wordRead.parse(args);
          const lines = wordText(1, paragraphs.length);
          if(ref) return {content:[await embedded(ref, lines)]};
          seen.add(1);
          return {content:[text({lines, hint:"段号用于定位，不代表页码。旧公式预览仅供核对，[FORMULA] 表示未读出。"})]};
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
      if (name === "draft") return { content: await submit(paragraphs ? wordDraft.parse(args) : draft.parse(args)) };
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
      if (name === "preview") {
        const q = find(String(preview.parse(args).no));
        check(q, "请先用 draft 交回这道题");
        const content = [
          text({ no: q.questionNo, revision: version(q) }),
        ] as Array<ReturnType<typeof text> | Awaited<ReturnType<typeof image>>>;
        if (q.wordLines) {
          const lines = wordText(...q.wordLines);
          content.push(text({lines}));
          for (const ref of q.diagramRefs) content.push(await embedded(ref, lines));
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
        return { content };
      }
      throw new Correction("请使用当前试卷的工具");
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof Correction))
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
    batch: hints.batch === true,
    call,
    status,
    delegated: () => {
      delegated++;
    },
    assignment: (paragraphs
      ? "Word 原文共 " + paragraphs.length + " 段。paper 直接读，paper({image:图号}) 看图。用 fromLine、toLine 代替坐标，保留题面图片引用。原答案用 answerLine 定位。"
      : "原卷 " +
      meta.pages.length +
      " 页，配套答案卷 " +
      (peer?.pages.length ?? 0) +
      " 页。") +
      (state ? "本次续接，保留已交条目和题号。先 review 查缺口，已有草稿按需取 nos，能直接 deliver 就不重新誊写。分批交回，不等全卷结束。" : ""),
  };
}
export type PaperDesk = ReturnType<typeof paperDesk>;
