import {readIntakeProgress,startIntakeWork,workQuestionIntake} from "@/services/intake-work";
import {acceptDelivery} from "@/services/intake-delivery";
import { readIntakePage } from "@/services/qwen-intake-runner";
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
import { submitIntakeAnnotations } from "@/services/question-intake";
import { parseAndValidateAnnotationOutput } from "@/lib/question-bank/annotation-validator";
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
  const m = await prisma.sourceMaterial.findUniqueOrThrow({where:{id:doc.material.id}});
  const meta=JSON.parse(m.pagesJson);
  expect(meta.questions).toEqual([]);
  delete meta.layoutPending;
  meta.questions=["（5分）合成氧化还原反应，补全缺项并配平离子方程式。","合成第二题\n（1）配平离子方程式。\n（2）说明理由。","根据缺失图推断产物。"].map((stemText,i)=>({
    stemText,questionNo:String(i+1),rawLabel:String(i+1),qSeq:i+1,sectionIdx:0,sectionTitle:null,
    hasSharedStem:false,sharedStemText:null,options:[],answerText:"合成答案"+(i+1),analysisText:["合成解析1","合成解析2","说明"][i],analysisStatus:"complete",
    pageStart:1,pageEnd:1,hasCrossPage:false,regions:[{page:1,x:45,y:63+i*60,w:430,h:i===1?83:34}],diagramRefs:[],visualCount:0,hasLeakMarkers:false,
  }));
  await prisma.sourceMaterial.update({where:{id:m.id},data:{pagesJson:JSON.stringify(meta)}});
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
it("WCG 交接只返回白名单元数据，校验失败不入库", async () => {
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
    await expect(wcgQuestions({...receive,reader:"basic"},command)).rejects.toMatchObject({name:"ZodError"});
    expect(await wcgQuestions(receive, command)).toMatchObject({ deduplicated: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
    await post(b,(await fetchView(b)).revision,{action:"share",shared:true},teacher);
    const op={operation:"work_question_intake" as const,materialId:b};
    const task=await workQuestionIntake({...op,action:"take"});
    if(!("ticket" in task))throw Error("未领取");
    expect(JSON.stringify(task.questions)).toContain(tag);
    await workQuestionIntake({...op,action:"submit",ticket:task.ticket,results:[{
      no:"2",items:[
        {ref:"T1",labels:{solution_method:[alias],knowledge_point:["合成知识"],exam_pattern:["合成考法"],prerequisite_knowledge:["合成先备"]}},
        {ref:"T2",labels:{capability:["合成解释能力"]}},
      ],
    }]});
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

it("基础和旧本地派工在收文件前拒绝，不能用一次同意打开下一次", async()=>{
  for (const mode of ["basic","local","basic"]) {
    const f=new FormData();
    f.set("mode",mode);
    f.set("file",new File([new Uint8Array(make("blocked"))],"合成禁用.pdf",{type:"application/pdf"}));
    await expect(acceptDelivery(f,{client:"owner"})).rejects.toMatchObject({status:403});
  }
  expect(await prisma.sourceMaterial.count({where:{title:"合成禁用.pdf"}})).toBe(0);
  await expect(startIntakeWork("never", "stale", {coordinator:false})).rejects.toMatchObject({status:403});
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
    expect(run.mock.calls[0][0].tools.map(t=>t.name)).not.toContain("catalog");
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
    await (await startIntakeWork(id,initial.revision,{coordinator:true}))();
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
    await (await startIntakeWork(id,partial.revision,{coordinator:true}))();
    const saved=await fetchView(id);
    expect(saved.questions).toMatchObject([{answerText:"A",answerPages:[1,1]},{answerText:"B",answerPages:[1,1]}]);
    expect(saved.intake.rows[0].solution).toBeUndefined();
    expect((await readIntakeProgress(id)).completed).toEqual(["1","2"]);
    expect(saved.capturedQuestionNos).toEqual([]);
    await expect(workQuestionIntake({operation:"work_question_intake",materialId:id,action:"find",query:"合成概念判断"},context)).resolves.toMatchObject({matches:2});
  } finally {
    bin.mockRestore(); run.mockRestore();
  }
});

it("单张图片复用原件时可以直接读图，不依赖文字层", async () => {
  const raster = await sharp({create:{width:413,height:521,channels:3,background:"#fafaf9"}}).png().toBuffer();
  const { material, pageRasterAssetIds } = await ingestSourceMaterial({
    title: prefix + "single.png", buffer: raster, mimeType:"image/png",
  });
  documents.push(material.id);
  expect(pageRasterAssetIds).toEqual([material.fileAssetId]);
  expect(await readIntakePage(pageRasterAssetIds[0])).toEqual(raster);
  expect((await readIntakeProgress(material.id)).layout).toBeTruthy();
});
