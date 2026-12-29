import {findLocalIntake,readIntakeProgress,startIntakeWork,workQuestionIntake} from "@/services/intake-work";
import {acceptDelivery} from "@/services/intake-delivery";
import { IntakeTimeout, readLocalResult, readIntakePage } from "@/services/qwen-intake-runner";
import { it, expect, beforeEach, afterEach, vi } from "vitest";
import { scryptSync, createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { assertSafeTestDatabaseUrl } from "../../scripts/test-environment";
import { buildTestPdf } from "./synthetic-paper";
import { prisma } from "@/lib/prisma";
import { GET, POST } from "@/app/api/questions/materials/[id]/route";
import { ingestSourceMaterial } from "@/services/question-capture-service";
import { cleanText, partsOf } from "@/lib/question-bank/intake-analysis";
import { wcgQuestions } from "@/services/wcg-question-import";
import { editNetwork, network, researchBank } from "@/services/question-network";
import { annotateLocalIntake, submitIntakeAnnotations } from "@/services/question-intake";
import { intakeReasoning, parseAnnotateArgs } from "../../scripts/bank-annotate";
import { parseAndValidateAnnotationOutput } from "@/lib/question-bank/annotation-validator";
import { parseTaskAnnotations } from "@/lib/question-bank/intake-tasks";
import { readCollection } from "@/services/material-review";
import type { IntakeSheet } from "@/lib/contracts/question-intake";

const salt = Buffer.alloc(16, 5),
  secret = "test-synthetic-confirm-intake";
const teacher = { "x-st-teacher-confirmation": secret };
const prefix = "test-intake-flow-";
const verify = "scrypt-v1$" + salt.toString("hex") + "$" + scryptSync(secret, salt, 32).toString("hex");
const url = "http://localhost/api/questions/materials/";
const documents: string[] = [];
beforeEach(() => {
  assertSafeTestDatabaseUrl();
  vi.stubEnv("STUDENT_TRACK_TEACHER_CONFIRMATION_VERIFIER", verify);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  const refs = await prisma.questionSourceAppearance.findMany({ where: { materialId: { in: documents } } });
  const ids = refs.map((r) => r.questionId);
  for (const id of ids)
    await prisma.questionResearchLink.deleteMany({ where: { leftKey: { contains: id } } });
  await prisma.sourceMaterial.deleteMany({ where: { id: { in: documents } } });
  await prisma.question.deleteMany({ where: { id: { in: ids } } });
  documents.length = 0;
});
const make = (name: string) =>
  buildTestPdf([
    [
      prefix + name,
      "1 填空题",
      "（5分）合成氧化还原反应，补全缺项并配平离⼦⽅程式。",
      "2 解答题",
      "合成第二题",
      "（1）配平离子方程式。",
      "（2）说明理由。",
      "3 实验题",
      "根据缺失图推断产物。",
      "答案解析",
      "1 填空题",
      "答案",
      "合成答案1",
      "解析",
      "合成解析1",
      "2 解答题",
      "答案",
      "合成答案2",
      "解析",
      "合成解析2",
      "3 实验题",
      "答案",
      "合成答案3",
      "解析",
      "说明",
    ].map((text, i) => ({ text, y: 758 - i * 29, x: 45 })),
  ]);
async function fixture(name = "base") {
  const raster = await sharp({ create: { width: 612, height: 792, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  const doc = await ingestSourceMaterial({
    title: prefix + name + ".pdf",
    buffer: make(name),
    mimeType: "application/pdf",
    pageImages: [raster],
  });
  documents.push(doc.material.id);
  return doc.material.id;
}
type View = {
  intake: IntakeSheet;
  revision: string;
  capturedQuestionNos: string[];
  questions: { stemText: string }[];
};
const fetchView = async (id: string): Promise<View> =>
  (await GET(new Request(url + id), { params: Promise.resolve({ id }) })).json();
function post(id: string, revision: string, input: object, headers: Record<string, string> = {}) {
  return POST(
    new Request(url + id, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ ...input, revision }),
    }),
    { params: Promise.resolve({ id }) },
  );
}
function publish(view: View, which: string[]) {
  return {
    action: "publish",
    confirmed: true,
    selected: view.intake.rows.filter((r) => which.includes(r.no)).map((r) => ({ no: r.no, stamp: r.stamp })),
  };
}
it("清洗字形不改离子与分数，子问可以独立标注", () => {
  expect(cleanText("离⼦⽅程式  MnO₄⁻  Fe²⁺ ①")).toBe("离子方程式 MnO₄⁻ Fe²⁺ ①");
  expect(partsOf("背景。\n（1）一\n（2）二\n①子问\n②次问").map((p) => p.part)).toEqual([
    "（1）",
    "（2）",
    "（2）①",
    "（2）②",
  ]);
});
it("缺图不混入正式题；旧窗口、非教师、伪造核对、重复请求均不能多入一题", async () => {
  const id = await fixture(),
    view = await fetchView(id);
  const [one, two, three] = view.intake.rows;
  expect(one.note.score).toBe(5);
  expect(one.gaps).toEqual([]);
  expect(two.note.labels).toContainEqual(expect.objectContaining({ part: "（1）", tag: "离子方程式书写" }));
  expect(three.gaps).toContain("缺图");
  const body = publish(view, ["1", "3"]);
  expect((await post(id, view.revision, body)).status).toBe(403);
  expect(
    (await post(id, view.revision, body, { ...teacher, authorization: "Bearer test-agent" })).status,
  ).toBe(403);
  expect((await post(id, view.revision, { ...body, confirmed: false }, teacher)).status).toBe(400);
  const forged = { ...body, selected: [{ no: "1", stamp: "0".repeat(64) }] };
  expect(await (await post(id, view.revision, forged, teacher)).json()).toMatchObject({
    added: 0,
    failed: [{ no: "1" }],
  });
  expect((await fetchView(id)).capturedQuestionNos).toEqual([]);
  const result = await (await post(id, view.revision, body, teacher)).json();
  expect(result).toMatchObject({ added: 1, failed: [{ no: "3" }] });
  expect(await (await post(id, view.revision, body, teacher)).json()).toMatchObject({
    unchanged: 1,
    added: 0,
  });
  expect(await prisma.questionUsageRecord.count({ where: { questionId: result.ids[0] } })).toBe(0);
  expect(await prisma.studentQuestionResponse.count({ where: { questionId: result.ids[0] } })).toBe(0);
  const dup = await fixture("another");
  const dupView = await fetchView(dup),
    r = dupView.intake.rows[0];
  expect(r.duplicate?.questionId).toBe(result.ids[0]);
  expect(r.gaps).toContain("同题干待判断");
  await post(dup, dupView.revision, { action: "annotate", no: "1", note: { ...r.note, duplicate: "reuse" } });
  const updated = await fetchView(dup);
  expect((await post(dup, dupView.revision, body, teacher)).status).toBe(409);
  expect(await (await post(dup, updated.revision, publish(updated, ["1"]), teacher)).json()).toMatchObject({
    added: 0,
    reused: 1,
    ids: result.ids,
  });
  expect(await prisma.questionSourceAppearance.count({ where: { questionId: result.ids[0] } })).toBe(2);
});
it("考试出处与原题分值按来源写入，关联题按依赖顺序入库，小问检索可追到正式版", async () => {
  const id = await fixture("source");
  const view = await fetchView(id);
  const exam = { school: "合成中学", district: "合成地区", year: 2026, kind: "期中", paperKey: "合成期中A" };
  expect((await post(id, view.revision, { action: "source", exam })).status).toBe(200);
  const v2 = await fetchView(id);
  await post(id, v2.revision, {
    action: "annotate",
    no: "2",
    note: { ...v2.intake.rows[1].note, relation: { kind: "variant", peer: "1", reason: "合成设问变化" } },
  });
  const v3 = await fetchView(id);
  const payload = publish(v3, ["2", "1"]);
  payload.selected.reverse();
  const result = await (await post(id, v3.revision, payload, teacher)).json();
  expect(result).toMatchObject({ added: 2, failed: [] });
  const found = await researchBank({
    school: "合成中学",
    terms: [{ dimension: "capability", tag: "离子方程式书写" }],
    teacherOnly: true,
  });
  expect(found.evidence).toContainEqual(
    expect.objectContaining({
      tags: expect.arrayContaining([expect.objectContaining({ targetPart: "（1）", tag: "离子方程式书写" })]),
    }),
  );
  expect(found.evidence.flatMap((r) => r.sources)).toContainEqual(
    expect.objectContaining({ maxScore: 5, exam: expect.objectContaining(exam) }),
  );
  expect(
    await prisma.questionResearchLink.count({
      where: { leftKey: { contains: result.ids[1] }, kind: "variant" },
    }),
  ).toBe(1);
});
it("助教仅提交有原文依据的共享题，不能越过共享范围或自签核验", async () => {
  const id = await fixture("agent");
  let v = await fetchView(id);
  const suggest = (no: string, dimension = "exam_pattern", evidence = "离子方程式") =>
    submitIntakeAnnotations({
      operation: "submit_intake_annotations",
      revision: v.revision,
      materialId: id,
      items: [{ no, labels: [{ dimension, tag: "合成标注", part: "", evidence }] }],
    });
  await expect(suggest("1")).rejects.toThrow();
  await post(id, v.revision, { action: "sequence", sequence: ["1"] });
  v = await fetchView(id);
  await post(id, v.revision, { action: "share", shared: true }, teacher);
  v = await fetchView(id);
  await expect(suggest("2")).rejects.toThrow();
  await expect(suggest("1", "prerequisite_check")).rejects.toThrow();
  await expect(suggest("1", "exam_pattern", "没有出现过")).rejects.toThrow();
  await expect(suggest("1")).resolves.toMatchObject({ formalWrites: 0 });
  v = await fetchView(id);
  expect(v.intake.rows[0].gaps).toContain("助教标注待处理");
  expect(v.capturedQuestionNos).toEqual([]);
  await post(id, v.revision, { action: "annotate", no: "1", note: v.intake.rows[0].note });
  await expect(readCollection({ operation: "get_question_collection", materialId: id })).rejects.toThrow();
});
it("外部助教引用另一小问的真实片段也会被拒绝", async () => {
  const id = await fixture("anchor");
  const view = await fetchView(id);
  await post(id, view.revision, { action: "share", shared: true }, teacher);
  const shared = await fetchView(id);
  const suggest = (part: string) =>
    submitIntakeAnnotations({
      operation: "submit_intake_annotations",
      materialId: id,
      revision: shared.revision,
      items: [
        { no: "2", labels: [{ part, dimension: "exam_pattern", tag: "合成理由", evidence: "说明理由" }] },
      ],
    });
  await expect(suggest("（1）")).rejects.toThrow("对应的作答位置");
  await expect(suggest("（2）")).resolves.toMatchObject({ formalWrites: 0 });
});
it("WCG 交接只返回白名单元数据，校验失败不入库，Core 不调用本机程序", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "test-wcg-source-"));
  try {
    const bytes = make("wcg");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const dir = path.join(root, "exports", "agent-staged", hash);
    await mkdir(dir, { recursive: true });
    const selection = {
      id: "file:1234567890abcdef",
      title: "合成测试.pdf",
      modifiedAt: "test",
      sizeBytes: bytes.length,
    };
    const stagedPath = path.join(dir, selection.title);
    const command = vi.fn(async (args: string[]) =>
      args[0] === "files"
        ? { items: [{ file: { ...selection, path: stagedPath }, chatMatches: [{ content: "合成文本" }] }] }
        : { fileId: selection.id, title: selection.title, sizeBytes: selection.sizeBytes, stagedPath },
    );
    const input = { action: "wcgFind", query: "合成", extension: "pdf", offset: 0 };
    vi.stubEnv("NEXT_PUBLIC_STUDENT_TRACK_EDITION", "core");
    await expect(wcgQuestions(input, command)).rejects.toThrow();
    expect(command).not.toHaveBeenCalled();
    vi.stubEnv("NEXT_PUBLIC_STUDENT_TRACK_EDITION", "full");
    expect(await wcgQuestions(input, command)).toEqual({ files: [selection], more: false });
    const receive = { ...input, action: "wcgReceive", selection };
    await writeFile(stagedPath, Buffer.alloc(bytes.length));
    await expect(wcgQuestions(receive, command)).rejects.toThrow();
    await expect(wcgQuestions({ ...receive, stagedPath }, command)).rejects.toThrow();
    await writeFile(stagedPath, bytes);
    const received = await wcgQuestions(receive, command);
    if (!received.material) throw Error("not received");
    documents.push(received.material.id);
    expect(received).toMatchObject({ count: 0, deduplicated: false });
    expect((await fetchView(received.material.id)).questions).toEqual([]);
    await expect(wcgQuestions({...receive,reader:"basic"},command)).rejects.toMatchObject({status:403});
    expect(await wcgQuestions(receive, command)).toMatchObject({ deduplicated: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("本机材料初标只追加有原文依据的待核建议，预览和重跑不改正式库或共享状态", async () => {
  const id = await fixture("local");
  const before = await fetchView(id);
  const infer = vi.fn(async (text: string) => ({
    ok: true,
    uncertainFields: [],
    evidenceGaps: [],
    rejectedReasons: [],
    annotations: [
      {
        dimension: "solution_method",
        tag: "合成守恒配平",
        targetPart: null,
        description: null,
        evidence: text.includes("缺项") ? "缺项" : "原文未出现的依据",
      },
    ],
  }));
  await expect(annotateLocalIntake(id, 10, false, infer)).resolves.toMatchObject({
    pending: 1,
    labels: 1,
    skipped: 0,
    formalWrites: 0,
  });
  expect((await fetchView(id)).revision).toEqual(before.revision);
  await expect(annotateLocalIntake(id, 10, true, infer)).resolves.toMatchObject({
    pending: 1,
    formalWrites: 0,
  });
  const saved = await fetchView(id);
  expect(saved.intake.rows[0].suggested?.labels[0].tag).toBe("合成守恒配平");
  expect(saved.intake.rows[1].suggested).toBeUndefined();
  await expect(annotateLocalIntake(id, 10, true, infer)).resolves.toMatchObject({
    pending: 0,
    skipped: 1,
    formalWrites: 0,
  });
  expect((await fetchView(id)).revision).toEqual(saved.revision);
  await expect(readCollection({ operation: "get_question_collection", materialId: id })).rejects.toThrow();
  expect(await prisma.questionSourceAppearance.count({ where: { materialId: id } })).toBe(0);
});

it("本机补标保留原建议、只加对应小问的依据，重复提交不增加标签", async () => {
  const id = await fixture("extra");
  const base = { ok: true, uncertainFields: [], evidenceGaps: [], rejectedReasons: [] };
  const first = {
    dimension: "capability",
    tag: "合成能力",
    evidence: "说明理由",
    targetPart: "（2）",
    description: null,
  };
  const more = { ...first, dimension: "exam_pattern", tag: "合成理由辨析" };
  const infer = async (text: string) => ({
    ...base,
    annotations: text.includes("说明理由") ? [first] : [],
  });
  await annotateLocalIntake(id, 10, true, infer);
  const prev = await fetchView(id);
  const next = async (text: string) => ({
    ...base,
    annotations: text.includes("说明理由")
      ? [
          first,
          more,
          { ...more, tag: "错位", targetPart: "（1）" },
          { ...more, tag: "引用答案", evidence: "合成答案2" },
        ]
      : [],
  });
  const options = { supplement: true };
  await expect(annotateLocalIntake(id, 10, false, next, options)).resolves.toMatchObject({
    pending: 1,
    labels: 1,
    rejectedLabels: 2,
  });
  expect((await fetchView(id)).revision).toEqual(prev.revision);
  await annotateLocalIntake(id, 10, true, next, options);
  const updated = await fetchView(id);
  expect(updated.intake.rows[1].suggested?.labels.map((l) => l.tag)).toEqual(["合成能力", "合成理由辨析"]);
  await expect(annotateLocalIntake(id, 10, true, next, options)).resolves.toMatchObject({
    pending: 0,
    labels: 0,
    formalWrites: 0,
  });
  expect((await fetchView(id)).revision).toEqual(updated.revision);
});

it("材料补标限材料入口，最高思考参数只传给对应的本机 Qwen 模型", () => {
  expect(() => parseAnnotateArgs(["--supplement"])).toThrow();
  expect(parseAnnotateArgs(["--material-id", "test-material", "--supplement"])).toMatchObject({
    supplement: true,
    apply: false,
  });
  expect(intakeReasoning("other-model")).toBeUndefined();
  const config = intakeReasoning("Qwen4-35B-A3B-oQ6e-mtp")!;
  expect(JSON.parse(config.env.CLAUDE_CODE_EXTRA_BODY)).toMatchObject({
    thinking: { type: "enabled" },
    chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" },
  });
  expect(Number(config.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS)).toBeGreaterThan(
    Number(config.env.MAX_THINKING_TOKENS),
  );
});

it("独立对照不带入旧建议、不改变材料版本，按小问追踪新考法与拒绝原因", async () => {
  const id = await fixture("compare");
  for (const forbidden of [["--apply"], ["--supplement"]]) {
    expect(() => parseAnnotateArgs(["--material-id", id, "--compare", ...forbidden])).toThrow();
  }
  expect(() => parseAnnotateArgs(["--compare"])).toThrow();
  expect(parseAnnotateArgs(["--material-id", id, "--compare"])).toMatchObject({
    compare: true,
    apply: false,
  });
  await annotateLocalIntake(id, 10, true, async (_, _parts, { tasks }) =>
    parseTaskAnnotations(
      JSON.stringify({ items: [{ ref: "T1", labels: { exam_pattern: ["合成旧考法"] } }] }),
      tasks,
    ),
  );
  const before = await fetchView(id);
  const infer = vi.fn(async () => {
    throw new Error("不允许写入");
  });
  await expect(annotateLocalIntake(id, 10, true, infer, { compare: true })).rejects.toThrow();
  expect(infer).not.toHaveBeenCalled();
  const result = await annotateLocalIntake(
    id,
    10,
    false,
    async (text, _parts, plan) => {
      expect(text).not.toContain("合成旧考法");
      return parseTaskAnnotations(
        JSON.stringify({
          items: [
            { ref: "T1", labels: { exam_pattern: ["合成新考法"] } },
            { ref: "T2", labels: { exam_pattern: ["合成理由推断"] } },
            { ref: "T3", labels: { prerequisite_check: ["checked_none"] } },
          ],
        }),
        plan.tasks,
      );
    },
    { compare: true },
  );
  expect(result).toMatchObject({
    mode: "compare",
    attempted: 3,
    formalWrites: 0,
    diagnostics: { unknown_task: 5 },
  });
  const row = result.comparison?.[1];
  expect(row?.before.map((l) => l.tag)).toEqual(["合成旧考法"]);
  expect(row?.after.map((l) => [l.tag, l.part])).toEqual([
    ["合成新考法", "（1）"],
    ["合成理由推断", "（2）"],
  ]);
  expect(JSON.stringify(result)).not.toContain("合成答案");
  expect((await fetchView(id)).revision).toEqual(before.revision);
});

it("教师定义方法后另一卷能复用别名，只有经教师收题的小问能被正式检索", async () => {
  const dimension = "solution_method",
    tag = "合成法先守恒再验证",
    alias = "合成核对电荷";
  const a = await fixture("terms-first");
  const first = await fetchView(a);
  const note = first.intake.rows[0].note;
  note.labels.push({ dimension, tag, part: "", evidence: "补全缺项" });
  expect((await post(a, first.revision, { action: "annotate", no: "1", note })).status).toBe(200);
  const ready = await fetchView(a);
  const published = await (await post(a, ready.revision, publish(ready, ["1"]), teacher)).json();
  expect(published.added).toBe(1);
  try {
    await editNetwork({
      action: "define",
      dimension,
      tag,
      aliases: [alias],
      definition: "配平离子方程式时检查电荷",
      revision: 0,
    });
    const b = await fixture("terms-next");
    const prompts: string[] = [];
    const run = await annotateLocalIntake(b, 10, true, async (_, _parts, plan) => {
      prompts.push(JSON.stringify(plan.vocabulary.teacher));
      return parseTaskAnnotations(
        JSON.stringify({
          items: [
            { ref: "T1", labels: { solution_method: [alias], knowledge_point:["合成知识"], exam_pattern:["合成考法"], prerequisite_knowledge:["合成先备"] } },
            { ref: "T2", labels: { capability: ["合成解释能力"] } },
          ],
        }),
        plan.tasks,
      );
    });
    expect(run.pending).toBe(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(tag);
    const pending = await fetchView(b);
    expect(pending.intake.rows[1].suggested?.labels).toContainEqual(
      expect.objectContaining({ tag, part: "（1）", evidence: expect.stringContaining("配平离子方程式") }),
    );
    const query = { terms: [{ dimension, tag: alias }], match: "same_part" as const };
    expect((await network(query)).ids).toEqual(published.ids);
    await post(b, pending.revision, { action: "combineSuggestions" });
    const accepted = await fetchView(b);
    const next = await (await post(b, accepted.revision, publish(accepted, ["2"]), teacher)).json();
    expect(next.added).toBe(1);
    expect((await network(query)).total).toBe(2);
    const other = { dimension: "capability", tag: "合成解释能力" };
    expect((await network({ terms: [...query.terms, other] })).ids).toEqual(next.ids);
    expect((await network({ ...query, terms: [...query.terms, other] })).total).toBe(0);
  } finally {
    await prisma.questionConcept.deleteMany({ where: { dimension, tag } });
  }
});

it("材料模式与正式题库分开，证据不符或代签先备时只能保留可定位的候选", () => {
  expect(parseAnnotateArgs(["--material-id", "test-intake-1"]).apply).toBe(false);
  expect(() => parseAnnotateArgs(["--material-id", "test-intake-1", "--question-id", "test-q"])).toThrow();
  expect(() =>
    parseAnnotateArgs(["--material-id", "test-intake-1", "--material-id", "test-intake-2"]),
  ).toThrow();
  const source = "写出离子方程式";
  const raw = JSON.stringify({
    annotations: [
      { dimension: "capability", tag: "离子方程式书写", evidence: source },
      { dimension: "knowledge_point", tag: "合成标签", evidence: "原题中没有" },
      { dimension: "prerequisite_check", tag: "checked_none", evidence: source },
    ],
  });
  expect(parseAndValidateAnnotationOutput(raw, source).annotations).toEqual([]);
  const partial = parseAndValidateAnnotationOutput(raw, source, { allowValidSubset: true });
  expect(partial.ok).toBe(false);
  expect(partial.annotations.map((t) => t.tag)).toEqual(["离子方程式书写"]);
});

it("本机保留不同于规则推断的考法，并能在对应小问中检索", async () => {
  const id = await fixture("pattern-handoff");
  const view = await fetchView(id);
  const execute = await startIntakeWork(id, view.revision, 2, async (_, plan) => {
    const items = plan.tasks.map((task) => ({
      ref: task.ref,
      labels:
        task.part === "（1）"
          ? { exam_pattern: ["缺项配平"], solution_method: ["合成配平方法"] }
          : { capability: ["合成作答"] },
    }));
    return parseTaskAnnotations(JSON.stringify({ items }), plan.tasks);
  });
  await execute();
  const saved = await fetchView(id);
  expect(saved.intake.rows[1].suggested?.labels.map((t) => t.tag)).toContain("合成配平方法");
  expect(saved.intake.rows[1].suggested?.labels.map((t) => t.tag)).toContain("缺项配平");
  expect(saved.intake.rows[1].note.labels).toEqual([]);
  expect(saved.capturedQuestionNos).toEqual([]);
  const hit = await findLocalIntake(id, "缺项配平");
  expect(hit.items).toContainEqual(expect.objectContaining({ no:"2", part:"（1）", proposedTerms:expect.arrayContaining(["缺项配平"]) }));
});

it("没附答案才求解，候选重读可见且不替代原卷、核验或教师修订", async () => {
  const name = prefix + "solution";
  const buffer = buildTestPdf([[name, "1. 合成样品由固液混合物组成，分离操作是____。"]
    .map((text, i) => ({text, x:45, y:758 - 30*i}))]);
  const raster = await sharp({create:{width:612,height:792,channels:3,background:"white"}}).png().toBuffer();
  const { material: { id } } = await ingestSourceMaterial({
    title: name+".pdf", buffer, mimeType:"application/pdf", pageImages:[raster],
  });
  documents.push(id);
  const draft = {answer:"合成参考解答", explanation:"合成依据"};
  for (const [source,solve] of [[id,true],[await fixture("preserved-key"),false]] as const) {
    let calls = 0;
    const run = await startIntakeWork(source,(await fetchView(source)).revision,1,async (_,plan)=>{
      calls++;
      expect(!!plan.solve?.length).toBe(solve);
      const items=plan.tasks.map(t=>({ref:t.ref,labels:{exam_pattern:["合成操作选择"]},
        answer:draft.answer,reason:draft.explanation}));
      return readLocalResult(JSON.stringify({items}),plan);
    });
    await run();
    expect(calls).toBe(1);
    const view=await fetchView(source);
    expect(view.intake.rows[0].solution).toEqual(solve?draft:undefined);
    expect(view.questions[0]).toMatchObject({answerText:solve?null:"合成答案1"});
    expect(view.capturedQuestionNos).toEqual([]);
    if (solve) {
      expect(view.intake.rows[0].gaps).toContain("答案待补");
      expect((await readIntakeProgress(id)).review.drafts).toEqual(["1"]);
      expect((await post(id,view.revision,{action:"edit",items:[{questionNo:"1",stemText:"合成改题",options:[],answerText:null,analysisText:null}]})).ok).toBe(true);
      expect((await fetchView(id)).intake.rows[0].solution).toBeUndefined();
    }
  }
});

it("不完整回复只补试解，保留原有标签和题面，不重做有依据的部分", async () => {
  const name = prefix + "missing-reply";
  const bytes = buildTestPdf([[{ text: "1. 合成题，求甲。", x: 40, y: 710 }]]);
  const raster = await sharp({create:{width:612,height:792,channels:3,background:"white"}}).png().toBuffer();
  const {material:{id}}=await ingestSourceMaterial({title:name+".pdf",buffer:bytes,mimeType:"application/pdf",pageImages:[raster]});
  documents.push(id);
  const run = async (answer: boolean) => {
    const view = await readIntakeProgress(id);
    const execute = await startIntakeWork(id, view.revision, 1, async (_, plan) => {
      expect(plan.solve?.map(t => t.ref)).toEqual(["T1"]);
      expect(plan.tasks).toHaveLength(answer ? 0 : 1);
      return readLocalResult(JSON.stringify({ items: [{
        ref:"T1", labels:{exam_pattern:[answer ? "不要重标" : "合成推断"]},
        ...(answer && {answer:"甲",reason:"合成依据"}),
      }] }),plan);
    });
    await execute();
  };
  await run(false);
  const before = await fetchView(id);
  expect((await readIntakeProgress(id)).review.pendingSolutions).toEqual(["1"]);
  await run(true);
  const after = await fetchView(id);
  expect(after.intake.rows[0].suggested).toEqual(before.intake.rows[0].suggested);
  expect(after.questions).toEqual(before.questions);
  expect(after.intake.rows[0].solution?.answer).toBe("甲");
  expect((await readIntakeProgress(id)).review.pendingSolutions).toBeUndefined();
});

it("带图题全部交给本机判断，某问主动留空仍能找到，其他小问保留试解", async () => {
  const name = prefix + "partial";
  const buffer = buildTestPdf([[name,"1. 合成材料，结合图示回答下列问题。",
    "（1）计算给定常数的二倍。","（2）根据图甲写出晶胞的占位。"]
    .map((text, i) => ({text, x:45, y:758 - 30*i}))]);
  const raster = await sharp({create:{width:612,height:792,channels:3,background:"white"}}).png().toBuffer();
  const {material:{id}}=await ingestSourceMaterial({title:name+".pdf",buffer,mimeType:"application/pdf",pageImages:[raster]});
  documents.push(id);
  let refs: string[] = [];
  const run=await startIntakeWork(id,(await fetchView(id)).revision,1,async(_,plan)=>{
    refs=plan.solve!.map(t=>t.ref);
    const items=plan.tasks.map(t=>({ref:t.ref,labels:{exam_pattern:["合成标注"]},
      answer:t.ref==="T1"?"合成结果":null,reason:"合成依据"}));
    return readLocalResult(JSON.stringify({items}),plan);
  });
  await run();
  expect(refs).toEqual(["T1","T2"]);
  const view=await fetchView(id);
  expect(view.intake.rows[0].answerHolds).toMatchObject([{ref:"T2",part:"（2）"}]);
  expect(view.intake.rows[0].solution?.answer).toBe("（1） 合成结果");
  expect(view.questions[0]).toMatchObject({answerText:null});
  await post(id,view.revision,{action:"share",shared:true},teacher);
  const hit=await readCollection({operation:"get_question_collection",query:"晶胞",materialId:id});
  expect(hit).toMatchObject({matches:1,items:[{answerState:"missing",qualityFlags:expect.arrayContaining(["答案暂缺","目前仍不可靠","需要复核"])}]});
  if (!("matches" in hit)) throw Error("没有返回检索结果");
  const detail=await readCollection({operation:"get_question_collection",target:hit.items[0].target});
  expect(detail).toMatchObject({original:{answer:null},task:{part:"（2）",answer:null}});
  expect(JSON.stringify(detail)).not.toContain("合成结果");
});

it("慢题留待下轮，不中断同卷后续题目，含联系方式的解答不落库", async () => {
  const buffer = buildTestPdf([Array.from({length:5}, (_,i)=>({
    text: (i+1)+". 合成练习第"+(i+1)+"组的分离操作为____。", x:40, y:740-i*80,
  }))]);
  const raster = await sharp({create:{width:612,height:792,channels:3,background:"white"}}).png().toBuffer();
  const { material: { id } } = await ingestSourceMaterial({
    title: prefix+"timeout.pdf", buffer, mimeType:"application/pdf", pageImages:[raster],
  });
  documents.push(id);
  const run = await startIntakeWork(id,(await fetchView(id)).revision,5,async (text,plan)=>{
    if (text.includes("第1组")) throw new IntakeTimeout();
    const items=plan.tasks.map(t=>({ref:t.ref,labels:{exam_pattern:["合成标签"]}}));
    return {...parseTaskAnnotations(JSON.stringify({items}),plan.tasks),
      solution:{draft:{answer:"合成答案",explanation:"test@example.net"}}};
  });
  await run();
  const progress=await readIntakeProgress(id);
  expect(progress.remaining).toEqual(["1"]);
  expect(progress.completed).toEqual(["2","3","4","5"]);
  expect(progress.message).toContain("超时");
  expect(JSON.stringify(await fetchView(id))).not.toContain("test@example.net");
});

it("本机与 Agent 交接同一任务，跳过完成题，缺图可标注，未完成的引用交给下一位", async()=>{
 const id=await fixture("work");
 const before=await fetchView(id);
 const run=await startIntakeWork(id,before.revision,1,async (_,plan)=>parseTaskAnnotations(JSON.stringify({items:[{ref:plan.tasks[0].ref,labels:{exam_pattern:["合成核对"]}}]}),plan.tasks));
 await run();
 expect((await readIntakeProgress(id))).toMatchObject({completed:["1"],remaining:["2","3"],held:[]});
 const op={operation:"work_question_intake" as const,materialId:id};
 await expect(workQuestionIntake({...op,action:"take"})).rejects.toMatchObject({status:403});
 const current=await fetchView(id);
 await post(id,current.revision,{action:"share",shared:true},teacher);
 const review=await workQuestionIntake({...op,action:"find",query:"缺失图"});
 expect(review).toMatchObject({matches:1,items:[{no:"3",qualityFlags:expect.arrayContaining(["目前仍不可靠","需要复核"])}]});
 const take=await workQuestionIntake({...op,action:"take",limit:1});
 if(!("questions" in take))throw Error("未领取");
 expect(take.questions.map(q=>q.no)).toEqual(["2"]);
 expect(take.questions[0].tasks.map(t=>t.ref)).toEqual(["T1","T2"]);
 const second=await workQuestionIntake({...op,action:"take"});
 expect(second).toMatchObject({busy:true});
 expect(second).not.toHaveProperty("questions");
 const submit={...op,action:"submit" as const,ticket:take.ticket,results:[{no:"2",items:[
 {ref:"T1",labels:{exam_pattern:["合成第一问"]}},
 {ref:"T500",labels:{exam_pattern:["不在题中"]}},
 ],unresolved:["T2"]}]};
 await expect(workQuestionIntake(submit)).resolves.toMatchObject({formalWrites:0,receipts:[{no:"2",added:1,rejected:1,remaining:["T2"]}]});
 await expect(workQuestionIntake(submit)).resolves.toMatchObject({deduplicated:true});
 const saved=await fetchView(id);
 const final=await startIntakeWork(id,saved.revision,10,async (text,plan)=>{
   if (text.includes("缺失图")) return parseTaskAnnotations(JSON.stringify({items:[{ref:"T1",labels:{knowledge_point:["合成已知"]}}]}),plan.tasks);
   expect(plan.tasks.map(t=>t.ref)).toEqual(["T2"]);
   return parseTaskAnnotations(JSON.stringify({items:[{ref:"T2",labels:{solution_method:["合成第二问"]}}]}),plan.tasks);
 });
 await final();
 const after=await fetchView(id);
 expect(after.intake.rows[1].suggested?.labels.map(t=>[t.part,t.tag])).toEqual([["（1）","合成第一问"],["（2）","合成第二问"]]);
 expect((await readIntakeProgress(id))).toMatchObject({completed:["1","2","3"],remaining:[]});
 await expect(workQuestionIntake({...op,action:"status"})).rejects.toMatchObject({status:403});
 expect(after.capturedQuestionNos).toEqual([]);
});

it("共享题序限定领取，归还后旧回执无效，教师修改受保护",async()=>{
 const id=await fixture("leases");
 let view=await fetchView(id);
 await post(id,view.revision,{action:"sequence",sequence:["2"]});
 view=await fetchView(id);
 await post(id,view.revision,{action:"share",shared:true},teacher);
 const op={operation:"work_question_intake" as const,materialId:id};
 const a=await workQuestionIntake({...op,action:"take"});
 if(!("ticket" in a))throw Error("未领取");
 expect(a.questions.map(q=>q.no)).toEqual(["2"]);
 const submit={...op,action:"submit" as const,ticket:a.ticket,results:[{no:"1",items:[{ref:"T1",labels:{exam_pattern:["合成选项"]}}]}]};
 await expect(workQuestionIntake(submit)).rejects.toMatchObject({status:409});
 await workQuestionIntake({...op,action:"release",ticket:a.ticket});
 const b=await workQuestionIntake({...op,action:"take"});
 if(!("ticket" in b))throw Error("未重新领取");
 submit.results[0].no="2";
 await expect(workQuestionIntake(submit)).rejects.toMatchObject({status:409});
 view=await fetchView(id);
 await post(id,view.revision,{action:"annotate",no:"2",note:view.intake.rows[1].note});
 await expect(workQuestionIntake({...submit,ticket:b.ticket})).rejects.toMatchObject({status:403});
 const edited=await fetchView(id);
 expect(edited.intake.rows[1].suggested).toBeUndefined();
 expect(edited.intake.rows[1].hasEdits).toBe(true);
});

it("模型失败后保留已完成题，重开后可继续。迟到的结果不能覆盖教师修改",async()=>{
 const id=await fixture("resume");
 const view=await fetchView(id);
 const run=await startIntakeWork(id,view.revision,10,async(_,plan)=>{
   if(plan.tasks.length>1)throw Error("synthetic failure");
   return parseTaskAnnotations(JSON.stringify({items:[{ref:"T1",labels:{exam_pattern:["合成持久化"]}}]}),plan.tasks);
 });
 await run();
 const next=await readIntakeProgress(id);
 expect(next.completed).toEqual(["1","3"]);expect(next.remaining).toEqual(["2"]);
 const resume=await startIntakeWork(id,next.revision,1,async(_,plan)=>{
  const prior=await fetchView(id);
  await post(id,prior.revision,{action:"annotate",no:"2",note:prior.intake.rows[1].note});
  return parseTaskAnnotations(JSON.stringify({items:[{ref:"T1",labels:{exam_pattern:["合成迟到"]}}]}),plan.tasks);
 });
 await resume();
 const current=await fetchView(id);
 expect(current.intake.rows[1].hasEdits).toBe(true);
 expect(current.intake.rows[1].suggested).toBeUndefined();
 expect(current.capturedQuestionNos).toEqual([]);
});
it("基础和旧本地派工在收文件前拒绝，不能用一次同意打开下一次", async()=>{
  for (const mode of ["basic","local","basic"]) {
    const f=new FormData();
    f.set("mode",mode);
    f.set("file",new File([new Uint8Array(make("blocked"))],"合成禁用.pdf",{type:"application/pdf"}));
    await expect(acceptDelivery(f,{client:"owner"})).rejects.toMatchObject({status:403});
  }
  expect(await prisma.sourceMaterial.count({where:{title:"合成禁用.pdf"}})).toBe(0);
  await expect(startIntakeWork("never", "stale", 1, undefined, {coordinator:false})).rejects.toMatchObject({status:403});
});

it("外部助教通读后可把分节重号拆成独立条目，跨页保持同一条，禁止越权和旧版本覆盖",async()=>{
  const pdf=buildTestPdf(["钠及其化合物 2．合成钠与水反应。","续上页 补充条件。","铁及其化合物 2．合成铁与溴反应。"].map(text=>[{text,x:42,y:704}]));
  const f=new FormData();
  f.set("mode","self");
  f.set("file",new File([new Uint8Array(pdf)],"合成分节重号.pdf",{type:"application/pdf"}));
  const schedule=vi.fn();
  const holder={client:"holder",schedule};
  const res=await acceptDelivery(f,holder);
  const id=res.materialId;documents.push(id);
  const op={operation:"work_question_intake" as const,materialId:id,action:"desk" as const};
  expect(schedule).not.toHaveBeenCalled();
  expect((await acceptDelivery(f,{client:"other"})).state).toBe("duplicate");
  await expect(workQuestionIntake(op,{client:"other"})).rejects.toMatchObject({status:403});
  const initial=await fetchView(id);
  expect(initial.questions).toHaveLength(0);
  const call=async(tool:NonNullable<Parameters<typeof workQuestionIntake>[0]["tool"]>,params:Record<string,unknown>={},revision?:string)=>{
    const r=await workQuestionIntake({...op,tool,params,revision},holder);
    if(!("revision" in r))throw Error("missing revision");
    return r;
  };
  const help=await call("help");
  expect(JSON.stringify(help)).not.toContain('"name":"catalog"');
  await expect(call("review",{expected:["钠-2","铁-2"]})).rejects.toMatchObject({status:409});
  for(const page of [1,2,3])await call("paper",{page});
  const planned=await call("review",{expected:["钠-2","铁-2"]},initial.revision);
  const a={no:"钠-2",sectionTitle:"钠",rawLabel:"2",regions:[1,2].map(page=>({page,top:20,bottom:210})),stem:"合成钠与水反应。补充条件。",brief:"钠与水反应"};
  const b={no:"铁-2",sectionTitle:"铁",rawLabel:"2",regions:[{page:3,top:20,bottom:210}],stem:"合成铁与溴反应。",brief:"铁与溴反应"};
  const first=await call("draft",a,planned.revision);
  await expect(call("draft",b,planned.revision)).rejects.toMatchObject({status:409});
  const second=await call("draft",b,first.revision);
  expect(await call("deliver",{items:[{no:a.no},{no:b.no}]},second.revision)).toMatchObject({complete:true,delivered:2,formalWrites:0});
  const row=await prisma.sourceMaterial.findUniqueOrThrow({where:{id}});
  const m=JSON.parse(row.pagesJson);
  expect(m.questions).toMatchObject([{questionNo:a.no,rawLabel:"2",sectionTitle:"钠",hasCrossPage:true},{questionNo:b.no,rawLabel:"2",sectionTitle:"铁",hasCrossPage:false}]);
  expect(m.intake.layout.by).toBe("agent");
  expect(m.intake.agentPaper.catalog).toBeUndefined();
  const found=await workQuestionIntake({...op,action:"find",query:"铁与溴反应"},holder);
  expect(JSON.stringify(found)).not.toContain("钠与水反应");
  expect(await prisma.questionSourceAppearance.count({where:{materialId:id}})).toBe(0);
  const v=await fetchView(id);
  await post(id,v.revision,{action:"sequence",sequence:["铁-2"]});
  await expect(workQuestionIntake(op,holder)).rejects.toMatchObject({status:403});
});

it("交卷后按考法定位具体小问，查找不授予其他宿主读取权，也不登记使用",async()=>{
  const form=new FormData();
  const bytes=buildTestPdf([["1 解答题","合成材料甲","（1）写出离子方程式。","（2）写出电极反应式。",
    "答案解析","1 解答题","答案","（1）合成首问答案。","（2）合成次问答案。","解析","合成解析"
  ].map((text,i)=>({text,y:752-i*32,x:48}))]);
  form.set("file",new File([new Uint8Array(bytes)],"合成设问.pdf",{type:"application/pdf"}));
  form.set("mode","self");
  const {materialId}=await acceptDelivery(form,{client:"holder"});
  documents.push(materialId);
  const base={operation:"work_question_intake" as const,action:"desk" as const,materialId};
  const holder={client:"holder"};
  await workQuestionIntake({...base,tool:"paper",params:{page:1}},holder);
  const rev=async()=>(await fetchView(materialId)).revision;
  await workQuestionIntake({...base,tool:"review",params:{expected:[1]},revision:await rev()},holder);
  await workQuestionIntake({...base,tool:"draft",params:{no:1,stem:"合成材料甲\n（1）写出离子方程式。\n（2）写出电极反应式。",regions:[{page:1,top:5,bottom:180}],brief:"离子及电极反应式书写"},revision:await rev()},holder);
  await workQuestionIntake({...base,tool:"deliver",params:{items:[{no:1,printed:"（1）合成首问答案。\n（2）合成次问答案。",answerPage:1}]},revision:await rev()},holder);
  const op={operation:"work_question_intake" as const,action:"find" as const,query:"电极反应式书写",materialId};
  await expect(workQuestionIntake(op,{client:"second"})).rejects.toMatchObject({status:403});
  const r=await workQuestionIntake(op,holder);
  expect(r).toMatchObject({matches:1,items:[{no:"1",part:"（2）",answer:expect.stringContaining("次问")}]});
  expect(JSON.stringify(r)).not.toContain("首问答案");
  await expect(workQuestionIntake({...op,query:"缺项配平"},holder)).resolves.toMatchObject({matches:0});
  expect(await prisma.questionSourceAppearance.count({where:{materialId}})).toBe(0);
});


it("本机收卷直接读图并联读只有答案的卷子，失败保留原件待重试", async () => {
  const model = await import("@/services/qwen-intake-runner");
  const runner = await import("@/services/local-paper-agent");
  const bin = vi.spyOn(model, "intakeModelPath").mockReturnValue("local");
  const run = vi.spyOn(runner, "runPaperAgent");
  const infer = vi.spyOn(model, "runLocalIntakeModel");
  const form = new FormData();
  const file = (text: string) => new File([new Uint8Array(buildTestPdf([[{text,x:42,y:704}]]))],
    prefix + text + ".pdf", { type: "application/pdf" });
  form.set("file",file("合成编码"));
  form.set("answer",file("只有答案"));
  form.set("mode","qwen");
  const scheduled: Array<() => Promise<void>> = [];
  const context = {client:"local-test", schedule:(run:()=>Promise<void>)=>scheduled.push(run)};
  try {
    run.mockRejectedValueOnce(Error("offline"));
    const result = await acceptDelivery(form,context);
    const id=result.materialId;
    documents.push(id);
    expect(result.state).toEqual("local");
    const initial=await fetchView(id);
    const stored=await prisma.sourceMaterial.findUniqueOrThrow({where:{id}});
    documents.push(JSON.parse(stored.pagesJson).review.companion.id);
    await scheduled.shift()!();
    expect(run.mock.calls[0][0].coordinator).toBe(true);
    expect((await readIntakeProgress(id)).layout).toBeTruthy();
    expect((await fetchView(id)).questions).toEqual([]);
    const first={no:1,regions:[{page:1,top:50,bottom:200}],stem:"合成甲？",solution:{answer:"甲",explanation:"试解依据"}};
    const second={no:2,regions:[{page:1,top:220,bottom:360}],stem:"合成乙？",figure:true};
    const labels={exam_pattern:["合成概念判断"]};
    const results:unknown[]=[];
    run.mockImplementationOnce(async desk=>{
      await desk.call("paper",{});
      await desk.call("review",{expected:[1,2]});
      results.push(await desk.call("draft",{...first,stem:"合成甲？【答案】泄漏"}));
      results.push(await desk.call("draft",first));
      results.push(await desk.call("draft",first));
      results.push(await desk.call("draft",{...first,stem:"覆盖"}));
      results.push(await desk.call("deliver",{items:[{no:1,printed:"A",answerPage:1,labels}]}));
      throw Error("中断");
    });
    await (await startIntakeWork(id,initial.revision,2,undefined,{coordinator:true}))();
    expect(results).toMatchObject([{isError:true},{content:expect.any(Array)},{content:expect.any(Array)},{isError:true},{isError:true}]);
    const partial=await fetchView(id);
    expect(partial.questions).toMatchObject([{stemText:"合成甲？",answerText:null}]);
    expect(partial.intake.rows[0].solution?.answer).toBe("甲");
    expect((await readIntakeProgress(id)).layout).toBeTruthy();
    run.mockImplementationOnce(async desk=>{
      await desk.call("paper",{page:1});
      await desk.call("key",{page:1});
      await desk.call("draft",second);
      await desk.call("deliver",{items:[{no:1,printed:"A",answerPage:1,labels},{no:2,printed:"B",answerPage:1,labels}]});
    });
    await (await startIntakeWork(id,partial.revision,2,undefined,{coordinator:true}))();
    const saved=await fetchView(id);
    expect(saved.questions).toMatchObject([{answerText:"A",answerPages:[1,1]},{answerText:"B",answerPages:[1,1]}]);
    expect(saved.intake.rows[0].solution).toBeUndefined();
    expect((await readIntakeProgress(id)).completed).toEqual(["1","2"]);
    expect(infer).not.toHaveBeenCalled();
    expect(saved.capturedQuestionNos).toEqual([]);
    await expect(workQuestionIntake({operation:"work_question_intake",materialId:id,action:"find",query:"合成概念判断"},context)).resolves.toMatchObject({matches:2});
  } finally {
    bin.mockRestore(); run.mockRestore(); infer.mockRestore();
  }
});

it("单张图片复用原件时可以直接读图，不依赖文字层", async () => {
  const raster = await sharp({create:{width:413,height:521,channels:3,background:"#fafaf9"}}).png().toBuffer();
  const { material, pageRasterAssetIds } = await ingestSourceMaterial({
    title: prefix + "single.png", buffer: raster, mimeType:"image/png", ensureRasters:true, readWithQwen:true,
  });
  documents.push(material.id);
  expect(pageRasterAssetIds).toEqual([material.fileAssetId]);
  expect(await readIntakePage(pageRasterAssetIds[0])).toEqual(raster);
  expect((await readIntakeProgress(material.id)).layout).toBeTruthy();
});
