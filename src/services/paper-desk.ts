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
import { studentCrop } from "./question-asset-storage";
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
const directory = z.strictObject({
  pages: z
    .array(
      z.strictObject({
        page,
        questions: z.array(no).optional(),
        answers: z.array(no).optional(),
      }),
    )
    .nonempty(),
});
export type ReadingHints = {
  coordinator?:boolean;
  batch?:boolean;
  host?: { read: Set<number>; keys: Set<number> };
  answerStart?: number;
  // Local, source-matched page numbers may repair a completely empty index.
  checkedNumbers?: string[][];
  inspectPages?: number[];
  rasterPages?: number[];
};
export type PageEntry = { questions: string[]; answers: string[] };
export function pageKey(index: number, peer: boolean) {
  return (peer ? "k" : "p") + index;
}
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
  const keyOnly = (page: number, peerPage: boolean) =>
    peerPage || (answerStart !== undefined && page >= answerStart);
  const asKey = (v: PageEntry): PageEntry => ({
    questions: [],
    answers: [...new Set([...v.answers, ...v.questions])],
  });
  const inspectPages = new Set(state?.inspectPages ?? hints.inspectPages ?? []);
  const raster = new Set(state?.rasterPages ?? hints.rasterPages ?? []);
  const seen = hints.host?.read ?? new Set(state?.read);
  const keys = hints.host?.keys ?? new Set(state?.sourcePages);
  let delegated = state?.delegated ?? 0;
  const tools = [
    tool(
      "paper",
      "原卷。默认读文字和纵坐标，无可用文字看图。view=image 看原图",
      pageArgs,
    ),
    tool(
      "catalog",
      "交回当前页的题号目录。questions 为题面题号，answers 为印刷答案题号，跨页重复列号。",
      directory,
    ),
    ...(peer
      ? [tool("key", "配套答案卷，默认读文字，view=image 看原图", pageArgs)]
      : []),
    tool("draft", "交回或修订一道大题。题目、试解分开，疑点可留空", draft),
    tool("preview", "回看某题实际裁图，核对边界与公式", preview),
    tool(
      "review",
      "查看草稿、版本和缺件。用 expected 登记自主确定的条目标识顺序",
      review,
    ),
    tool(
      "deliver",
      "总编交回 brief 与原答案。原答案需给页码。可选标签维度 " +
        JSON.stringify(dimensions),
      deliver,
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
        (!a.catalog ||
          Object.keys(a.catalog).length ===
            meta.pages.length + (peer?.pages.length ?? 0)) &&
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
      if (a.catalog)
        for (let i = answerStart; i <= meta.pages.length; i++) {
          const k = pageKey(i, false);
          if (a.catalog[k]) a.catalog[k] = asKey(a.catalog[k]);
        }
    }
    if (inspectPages.size) a.inspectPages = [...inspectPages];
    if (raster.size) a.rasterPages = [...raster];
    delete next.layoutPending;
    delete next.pageDraft;
    edit(next, a);
    next.questions.sort((q, r) =>
      a.expected.length &&
      a.expected.includes(q.questionNo) &&
      a.expected.includes(r.questionNo)
        ? a.expected.indexOf(q.questionNo) - a.expected.indexOf(r.questionNo)
        : q.pageStart - r.pageStart ||
          q.regions[0].y - r.regions[0].y ||
          q.questionNo.localeCompare(r.questionNo, "zh", { numeric: true }),
    );
    for (const [i, q] of next.questions.entries()) {
      q.qSeq = i + 1;
      const solution = intake.solutions?.[q.questionNo];
      if (solution) solution.questionHash = reviewKey(JSON.stringify(q));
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
  const describe = (index: number, answer: boolean) =>
    nativePage(locate(index, answer).info);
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
        ? text({ page: index, lines: body })
        : await image(await readIntakePage(id));
    (answer ? keys : seen).add(index);
    return [data];
  }
  async function saveIndex(raw: unknown, answer: boolean, allowed: number[], recovering = false) {
    const { pages } = directory.parse(raw);
    const changes: Record<string, PageEntry> = {};
    for (const r of pages) {
      check(allowed.includes(r.page), "仅登记本次分到的页面");
      const k = pageKey(r.page, answer);
      check(
        !changes[k] && (recovering || !meta.intake?.agentPaper?.catalog?.[k]),
        "此页已有目录，请只交缺页",
      );
      check((answer ? keys : seen).has(r.page), "请先读取该页");
      const qs = [...new Set((r.questions ?? []).map(String))],
        ans = [...new Set((r.answers ?? []).map(String))];
      check(
        qs.every(isSafeNo) && ans.every(isSafeNo),
        "只写题号，不含个人信息",
      );
      const entry = { questions: qs, answers: ans };
      changes[k] = keyOnly(r.page, answer) ? asKey(entry) : entry;
    }
    await change([], (_next, a) => {
      a.catalogSize = meta.pages.length + (peer?.pages.length ?? 0);
      Object.assign((a.catalog ??= {}), changes);
      const indexed = meta.pages.flatMap(
        (_, i) => a.catalog?.[pageKey(i + 1, false)]?.questions ?? [],
      );
      a.expected = [
        ...new Set([
          ...indexed,
          ...a.expected,
          ...meta.questions.map((q) => q.questionNo),
        ]),
      ];
    });
    return [text({ saved: pages.map((p) => p.page) })];
  }
  async function submit(d: z.infer<typeof draft>) {
    const n = String(d.no);
    check(!meta.intake?.agentPaper?.archiveNote, "已仅归档。需要收题时先用 review 登记新的 expected");
    if(d.brief||d.keywords||d.issue)check(permittedIntakeText(JSON.stringify([d.brief,d.keywords,d.issue])),"请移除简述中的个人信息");
    check(
      isSafeNo(n) &&
        permittedIntakeText(JSON.stringify(d)) &&
        !unsafeStudentText([d.shared, d.stem, ...(d.options ?? [])].join("\n")),
      "请分离题面、答案及个人资料后重交",
    );
    const regions = d.regions.map((r) => {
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
    const pageStart = regions[0].page,
      pageEnd = regions.at(-1)!.page;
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
      diagramRefs: [],
      visualCount: d.figure ? 1 : 0,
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
      const absent=meta.pages.flatMap((_,ix)=>{
        const rec=meta.intake?.agentPaper?.catalog?.[pageKey(ix+1,false)];
        return rec?.questions.includes(n)&&!rec.answers.includes(n)&&!regions.some(r=>r.page===ix+1)?[ix+1]:[];
      });
      if(repeated) warning="与已录的 "+repeated.questionNo+" 同文，请核对是否刻意重复。";
      else if(absent.length) warning="旧目录另列第 "+absent.join("、")+" 页，请按原件判断是否属于本条。";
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
        const needsKey=Object.values(a.catalog??{}).some(entry=>entry.answers.includes(n));
        if(!hints.coordinator&&!needsKey&&!peer&&!a.delivered.includes(n))a.delivered.push(n);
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
        check: d.figure ? "请用 preview 复核裁图" : undefined,
      }),
    ];
  }
  // Only the editor uses review. Every successful change replaces meta;
  // a new session or a changed question therefore receives the full sheet.
  let lastReview: Paper | undefined;
  async function inspect(expected?: string[], full = false) {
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
    if (!full && lastReview === meta) {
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
    lastReview = meta;
    return [
      text({
        ...status(),
        pages: meta.pages.length,
        answerPages: peer?.pages.length ?? 0,
        expected: a?.expected,
        read: [...seen],
        questions: meta.questions.map((q) => ({
          no: q.questionNo,
          rawLabel: q.rawLabel,
          sectionTitle: q.sectionTitle,
          revision: version(q),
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
  async function finish(items: z.infer<typeof row>[]) {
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
          const p = item.answerPage;
          check(
            p && (peer ? keys : seen).has(p),
            "第 " +
              n +
              " 题请先读取印刷答案所在页并填写 answerPage，试解请放 draft",
          );
          q.answerText = item.printed ?? null;
          q.analysisText = item.printedAnalysis ?? null;
          q.answerPages = [p, p];
          q.analysisStatus =
            q.answerText && q.analysisText ? "complete" : "pending_supplement";
          if (!peer && p >= q.pageStart && p <= q.pageEnd)
            q.requiresManualCrop = true;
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
    scope?: { answer: boolean; pages: number[] },
  ) {
    try {
      if (name === "paper" || name === "key") {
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
      if (name === "catalog" && scope && !hints.coordinator)
        return { content: await saveIndex(args, scope.answer, scope.pages) };
      if (name === "draft") return { content: await submit(draft.parse(args)) };
      if (name === "review") {
        const r = review.parse(args);
        if (r.archiveNote) {
          check(!r.expected && !meta.questions.length && !meta.intake?.agentPaper?.delivered.length,
            "仅归档不清空已交回的草稿。请先核对已有内容。");
          check(seen.size === meta.pages.length && !!seen.size, "请先通读原件再说明归档用途");
          check(permittedIntakeText(r.archiveNote), "说明中不能包含个人信息");
          await change([], (next,a) => {
            a.archiveNote=r.archiveNote;
            a.expected=[];
            next.manualRegionReason="仅归档 · "+r.archiveNote;
          });
        }
        return { content: await inspect(r.expected?.map(String), r.full) };
      }
      if (name === "deliver")
        return { content: await finish(deliver.parse(args).items) };
      if (name === "preview") {
        const q = find(String(preview.parse(args).no));
        check(q, "请先用 draft 交回这道题");
        const content = [
          text({ no: q.questionNo, revision: version(q) }),
        ] as Array<ReturnType<typeof text> | Awaited<ReturnType<typeof image>>>;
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
    coordinator:hints.coordinator,
    batch: hints.batch === true,
    tools:hints.coordinator ? tools.filter(t=>t.name!=="catalog") : tools,
    async recoverEmptyIndex() {
      const numbers = hints.checkedNumbers;
      const current = meta.intake?.agentPaper;
      if (!numbers || !current || peer || answerStart || meta.questions.length ||
          current.expected.length || current.delivered.length || !current.catalog ||
          numbers.length !== meta.pages.length ||
          !numbers.every((qs, i) => {
            const page = current.catalog?.[pageKey(i + 1, false)];
            return page && !page.questions.length && !page.answers.length &&
              seen.has(i + 1) && qs.length;
          })) return;
      const pages = numbers.map((questions, i) => ({ page: i + 1, questions }));
      await saveIndex({ pages }, false, pages.map((p) => p.page), true);
    },
    describe,
    visualHint: (i: number, answer: boolean) => {
      if (answer) return "";
      if (inspectPages.has(i))
        return "（本页文字提取有缺口，遇到残缺题干、公式或选项请用 view=image 复核）";
      if (raster.has(i) || meta.pages[i - 1]?.diagramHints.length)
        return "（本页有配图线索，涉及图示时查看原图）";
      return "";
    },
    pages: (answer: boolean) => (answer ? peer : meta)?.pages.length ?? 0,
    keyOnly,
    index: (page: number, answer: boolean) => {
      const entry = meta.intake?.agentPaper?.catalog?.[pageKey(page, answer)];
      return entry && keyOnly(page, answer) ? asKey(entry) : entry;
    },
    // Only small snapshots cross a session boundary. Never share model context.
    plan: () => ({
      expected: meta.intake?.agentPaper?.expected ?? [],
      received: meta.questions.map((q) => q.questionNo),
      delivered: meta.intake?.agentPaper?.delivered ?? [],
    }),
    summary: (nos: string[]) =>
      meta.questions
        .filter((q) => nos.includes(q.questionNo))
        .map((q) => ({
          no: q.questionNo,
          stem: q.stemText,
          shared: q.sharedStemText,
          options: q.options,
          tasks: intakeTasks(q).map((t) => ({ ref: t.ref, part: t.part })),
          brief:meta.intake?.briefs?.[q.questionNo]?.text,
          trial: meta.intake?.solutions?.[q.questionNo]?.draft?.answer,
          printed: q.answerText,
        })),
    vocabulary: () =>
      Array.from(
        new Set(
          Object.values(meta.intake?.suggestions ?? {}).flatMap((s) =>
            s.labels.map((l) => l.dimension + "=" + l.tag),
          ),
        ),
      ),
    reviewUnchanged: () => lastReview === meta,
    call,
    status,
    delegated: () => {
      delegated++;
    },
    assignment:
      "原卷 " +
      meta.pages.length +
      " 页，配套答案卷 " +
      (peer?.pages.length ?? 0) +
      " 页。" +
      (state ? "本次续接，先 review，保留已完成题目。" : ""),
  };
}
export type PaperDesk = ReturnType<typeof paperDesk>;
