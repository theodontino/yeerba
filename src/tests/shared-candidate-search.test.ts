import {saveMaterialQuestions,readMaterialMeta} from "@/services/source-questions";
import {importQuestion} from "@/services/import-question";
import { createServer } from "node:http";
import { linkedTask, locateTask, taskOffset } from "@/lib/question-bank/candidate-link";
import { spawn } from "node:child_process";
import { NextRequest } from "next/server";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/agent/v1/route";
import { prisma } from "@/lib/prisma";
import { assertSheetDrafts } from "./assert-sheet-drafts";
import { readCollection, updateReview } from "@/services/material-review";
import { workQuestionIntake } from "@/services/intake-work";
import { assertSafeTestDatabaseUrl } from "../../scripts/test-environment";
import type { ParsedQuestionCandidate } from "@/lib/question-bank/paper-parser";

const prefix = "test-shared-find-";
it("相同问法重复出现时定位到指定小问", () => {
  const ask = "写出离子方程式。";
  const stem = "（1）" + ask + "\n（2）" + ask;
  expect(taskOffset(stem, [], "T2", ask)).toBe(stem.lastIndexOf(ask));
  expect(taskOffset(stem, [], "T1", "另一道题")).toBe(-1);
});
const operation = "get_question_collection";
const token = "test-only-shared-materials-intake-2026";
const query = "电极反应式书写";
const q = (no: string, stem: string, answer: string | null): ParsedQuestionCandidate => ({
  questionNo: no,
  rawLabel: no,
  qSeq: Number(no),
  sectionIdx: 0,
  sectionTitle: null,
  sharedStemText: "合成公共条件",
  stemText: stem,
  options: [],
  answerText: answer,
  analysisText: "合成解析",
  analysisStatus: "complete",
  hasSharedStem: true,
  hasCrossPage: true,
  hasLeakMarkers: false,
  pageStart: 1,
  pageEnd: 2,
  answerPages: [4, 5],
  regions: [],
  diagramRefs: [],
  visualCount: 0,
});
async function makePaper(suffix: string, shared: boolean) {
  const id = prefix + suffix;
  const questions = [
    q("1", "（1）标注合成材料中的元素价态。\n（2）取另一烧杯，写出离子方程式。", "(1) 甲\n(2) 乙"),
    q("2", "（4）根据图示回答。\n①注明电极材料。\n②判断电极类别。\n③写出电极反应式。", "(4) 甲、乙、丙"),
    q("3", "（4）③写出电极反应式。合成未选中内容", "不应返回"),
    q("4", "（1）写出电极反应式。", null),
    { ...q("5", "下列电极反应式判断正确的是", "A"), options: ["A.写出电极反应式", "B.合成干扰"] },
  ];
  const label = { part: "（4）③", dimension: "exam_pattern", tag: "合成待核考法", evidence: "写出电极反应式" };
  const pagesJson = JSON.stringify({
    questions,
    pages: [],
    pageRasterAssetIds: ["private-raster-id"],
    intake: {
      suggestions: { "2": { labels: [label, { ...label, tag: "串问的标签", evidence: "判断电极类别" }] } },
      notes: {
        "1": {
          labels: [{ dimension: "knowledge_point", part: "（2）", tag: "教师保留词", evidence: "取另一烧杯" }],
          imageNotes: ["教师私有图注"],
        },
      },
    },
    review: {
      sequence: ["4", "1", "2", "5"],
      shared,
      saved: ["1", "2"],
      focus: { "2": "合成选用备注", "3": "未选中的私有备注" },
    },
  });
  await prisma.questionAsset.create({
    data: {
      id,
      assetKind: "source_material",
      mimeType: "application/pdf",
      sha256: id,
      sizeBytes: 1,
      relativeLocator: "question-assets/" + id + ".pdf",
    },
  });
  await prisma.sourceMaterial.create({
    data: {
      id,
      sourceKind: "pdf",
      fileAssetId: id,
      title: "合成试卷" + suffix,
      mimeType: "application/pdf",
      sha256: id,
      pagesJson,
    },
  });
  await saveMaterialQuestions({id,pagesJson},await readMaterialMeta(pagesJson),"teacher");
  return id;
}
const search = async (term = query, extra: Record<string, unknown> = {}) => {
  const res = await readCollection({ operation, query: term, ...extra });
  if (!("matches" in res)) throw Error("不是设问结果");
  return res;
};
beforeEach(async () => {
  assertSafeTestDatabaseUrl();
  vi.stubEnv("STUDENT_TRACK_AGENT_ENABLED", "1");
  vi.stubEnv("STUDENT_TRACK_AGENT_TOKEN", token);
  await makePaper("A", true);
  await makePaper("B", true);
  await makePaper("private", false);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await prisma.question.deleteMany({where:{appearances:{some:{materialId:{startsWith:prefix}}}}});
  await prisma.sourceMaterial.deleteMany({ where: { id: { startsWith: prefix } } });
  await prisma.questionAsset.deleteMany({ where: { id: { startsWith: prefix } } });
});

it("按卷和教师选定的顺序翻页，未共享材料、题外标签和选择题选项不命中", async () => {
  const first = await search(query, { limit: 2 });
  expect(first).toMatchObject({
    materials: 2,
    matches: 4,
    nextOffset: 2,
    items: [
      { target: { no: "4", materialId: prefix + "A" }, answerState: "missing" },
      {
        target: { no: "2", part: "（4）③", materialId: prefix + "A" },
        answerState: "grouped",
        teacherEdited: true,
      },
    ],
  });
  const page = await search(query, { limit: 2, offset: first.nextOffset, revision: first.revision });
  expect(page).toMatchObject({
    matches: 4,
    nextOffset: null,
    items: [{ title: "合成试卷B" }, { title: "合成试卷B" }],
  });
  expect(JSON.stringify(first)).not.toMatch(/private|未选中|私有备注|教师私有图注|合成解析/);
  expect((await search("合成待核考法")).matches).toBe(2);
  expect((await search("串问的标签")).matches).toBe(0);
  expect((await search("合成未选中内容")).matches).toBe(0);
  const common = await search("合成公共条件", {limit:20});
  expect(common.matches).toBe(8);
  expect(common.items.every(t=>t.matchScope==="question")).toBe(true);
  const missing = await search("答案暂缺");
  expect(missing.matches).toBe(2);
  expect(missing.items[0].qualityFlags).toContain("需要复核");
  expect((await search("第4题")).matches).toBe(2);
  const saved = await search("教师保留词");
  expect(saved.matches).toBe(2);
  const inspected = await readCollection({ operation, target: saved.items[0].target });
  expect(inspected).toMatchObject({
    task: { part: "（2）", answer: "乙", annotations: [{ source: "teacher", tag: "教师保留词" }] },
  });
  expect(JSON.stringify(inspected)).not.toContain("教师私有图注");
  const single = await workQuestionIntake({
    operation: "work_question_intake",
    action: "find",
    materialId: prefix + "A",
    query: "教师保留词",
  });
  expect(single).toMatchObject({ matches: 1, items: [{ part: "（2）", answer: "乙" }] });
});

it("跨卷旧链接与翻页游标在教师修订或停止共享后失效，不能伪造题号或小问", async () => {
  const first = await search();
  const target = first.items[1].target;
  const inspect = (patch: object = {}) => readCollection({ operation, target: { ...target, ...patch } });
  for (const patch of [{ no: "3" }, { materialId: prefix + "private" }, { ref: "T999" }, { part: "（4）①" }])
    await expect(inspect(patch)).rejects.toMatchObject({ status: expect.any(Number) });
  await expect(readCollection({ operation, query, target })).rejects.toMatchObject({ status: 400 });
  await updateReview(target.materialId, {
    action: "edit",
    revision: target.revision,
    items: [
      {
        questionNo: "2",
        stemText: "教师改写后的新问题",
        options: [],
        answerText: "教师新答案",
        analysisText: null,
      },
    ],
  });
  await expect(inspect()).rejects.toMatchObject({ status: 403 });
  await expect(search(query, { offset: 2, revision: first.revision })).rejects.toMatchObject({ status: 409 });
  expect(await search()).toMatchObject({ materials: 1, matches: 2 });
  const changed = await prisma.sourceMaterial.findUniqueOrThrow({ where: { id: target.materialId } });
  expect((await readMaterialMeta(changed.pagesJson)).questions[1].answerText).toBe("教师新答案");
  await assertSheetDrafts(target.materialId, 5);
});

it("超过一批的共享卷不会丢页或重复，跨卷也可按单卷限定", async () => {
  for (let n = 0; n < 11; n++) await makePaper("more-" + n, true);
  const first = await search(query, { limit: 20 });
  const last = await search(query, { offset: first.nextOffset, revision: first.revision, limit: 20 });
  expect(first.matches).toBe(26);
  expect(last.nextOffset).toBeNull();
  expect(new Set([...first.items, ...last.items].map((i) => JSON.stringify(i.target))).size).toBe(26);
  const scoped = await search(query, { materialId: prefix + "B" });
  expect(scoped).toMatchObject({ matches: 2, materials: 1 });
});

// Two independent stdio clients, a real agent route and an isolated SQLite
// database. No reused process grant, user credentials or live server.
it("新 MCP 进程能用上一会话的引用核对小问，原始合列答案不变", async () => {
  const server = createServer(async (req, res) => {
    try {
      let text = "";
      for await (const chunk of req) text += chunk;
      const response = await POST(
        new NextRequest("http://localhost/api/agent/v1", {
          method: "POST",
          headers: req.headers as Record<string, string>,
          body: text,
        }),
      );
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(await response.text());
    } catch {
      res.writeHead(500);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("test port");
  const port = addr.port;
  async function invoke(args: object) {
    const child = spawn(process.execPath, ["bin/st-agent.mjs", "mcp"], {
      env: {
        ...process.env,
        STUDENT_TRACK_AGENT_URL: "http://127.0.0.1:" + port + "/api/agent/v1",
        STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED: "1",
        STUDENT_TRACK_MCP_PROFILE: "synthetic",
        STUDENT_TRACK_SKILLS_ONLY: "0",
      },
    });
    const text = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(Error("MCP exit " + code))));
      child.stdin.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "student_track_intake", arguments: args },
        }) + "\n",
      );
    });
    const result = JSON.parse(text).result;
    return JSON.parse(result.content[0].text);
  }
  try {
    const row = await prisma.sourceMaterial.findUniqueOrThrow({ where: { id: prefix + "A" } });
    const find = await invoke({ action: "find", query });
    expect(find.resource).toMatchObject({ status:"search_results", usage:expect.stringContaining("使用时核验"), materials: 2, matches: 4 });
    const { target } = find.resource.items[1];
    const detail = await invoke({ action: "inspect", target });
    expect(detail.resource).toMatchObject({
      status: "question_detail",
      title: row.title,
      focus: "合成选用备注",
      task: {
        no: "2",
        part: "（4）③",
        answer: null,
        parentAnswer: { part: "（4）", text: "甲、乙、丙" },
        quote: "写出电极反应式。",
        proposedTerms: ["合成待核考法"],
      },
      needsVisualReview: true,
    });
    expect(JSON.stringify(detail)).not.toMatch(/fileAssetId|private-raster-id|未选中|不应返回/);
    expect(await prisma.sourceMaterial.findUnique({ where: { id: row.id } })).toEqual(row);
    const link = new URL(detail.resource.teacherPath, "http://localhost");
    expect(linkedTask(link.searchParams)).toEqual(target);
    const saved = JSON.parse(row.pagesJson);
    const {questions}=await readMaterialMeta(row.pagesJson);
    expect(locateTask(target, row.id, target.revision, questions)).toEqual({
      no: "2",
      quote: "写出电极反应式。",
    });
    const suggestion = { field: "answer", reason: "合成核对理由", proposedText: "仅供教师核对的建议内容" };
    const reply = await invoke({ action: "suggest", target, suggestion });
    expect(reply).toMatchObject({
      state: "needs_attention",
      resource: { state: "pending", formalWrites: 0, deduplicated: false },
    });
    expect((await invoke({ action: "suggest", target, suggestion })).resource.deduplicated).toBe(true);
    const latest = reply.resource.target;
    expect(locateTask(target, row.id, latest.revision, questions)).toBeUndefined();
    expect((await invoke({ action: "inspect", target })).state).toBe("blocked");
    const verified = await invoke({ action: "inspect", target: latest });
    expect(verified.resource.original.answer).toBe("(4) 甲、乙、丙");
    expect(JSON.stringify(verified)).not.toContain(suggestion.proposedText);
    const checked = await invoke({action:"inspect",target:latest,tool:"review"});
    expect(checked.resource.pendingSuggestions).toEqual([suggestion]);
    expect((await invoke({action:"inspect",target:latest,tool:"preview"})).state).toBe("blocked");
    expect(
      (await invoke({ action: "suggest", target: latest, suggestion: { ...suggestion, reason: "冲突说明" } }))
        .state,
    ).toBe("blocked");
    const next = JSON.parse((await prisma.sourceMaterial.findUniqueOrThrow({ where: { id: row.id } })).pagesJson);
    expect(next.review.checks).toMatchObject([{ target, suggestion }]);
    delete next.review.checks;
    expect(next).toEqual(saved);
    expect((await search(suggestion.proposedText)).matches).toBe(0);
    await expect(
      updateReview(row.id, { action: "closeCheck", index: 0, revision: target.revision }),
    ).rejects.toMatchObject({ status: 409 });
    await updateReview(row.id, { action: "closeCheck", index: 0, revision: latest.revision });
    const closed = JSON.parse(
      (await prisma.sourceMaterial.findUniqueOrThrow({ where: { id: row.id } })).pagesJson,
    );
    expect(closed.review).toEqual({ ...saved.review, checks: [] });
    expect(closed.questions).toEqual(saved.questions);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15000);

it("检查和修正均拒绝串问、隐私内容、旧版本和未共享材料", async () => {
  const { target } = (await search()).items[1];
  const action = {
    operation: "work_question_intake" as const,
    action: "suggest" as const,
    materialId: target.materialId,
    suggestion: { field: "answer" as const, reason: "核对小问", proposedText: "建议答案" },
    target,
  };
  await expect(workQuestionIntake({ ...action, target: { ...target, ref: "T500" } })).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    workQuestionIntake({ ...action, suggestion: { ...action.suggestion, reason: "学生作答：合成测试" } }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    workQuestionIntake({ ...action, target: { ...target, revision: "a".repeat(64) } }),
  ).rejects.toMatchObject({ status: 409 });
  const hidden = prefix + "private";
  await expect(
    workQuestionIntake({ ...action, materialId: hidden, target: { ...target, materialId: hidden } }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(workQuestionIntake({ ...action, target: { ...target, no: "3" } })).rejects.toMatchObject({
    status: 403,
  });
  const raw = await prisma.sourceMaterial.findUniqueOrThrow({ where: { id: target.materialId } });
  expect(JSON.parse(raw.pagesJson).review.checks).toBeUndefined();
});

it("本机统一检索按题只读，区分当前正式版本、未审拆题、旧收件箱，教师可随时关闭",async()=>{
  const mid=await makePaper("Unified",false);
  const questionId=mid+"-bank", versionId=mid+"-v2";
  const paper={questions:[
    q("1","统一测试 已正式收录",null),
    q("2","姓名：合成隐私\n统一测试 候选第二问",null),
    {...q("3","统一测试 识别出作答",null),hasLeakMarkers:true},
    q("4","统一测试 教师排除",null),
  ],pages:[],review:{focus:{"2":"仅限教师的备注"}},intake:{notes:{"4":{excluded:true}}}};
  const original=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:mid}});
  await prisma.question.deleteMany({where:{appearances:{some:{materialId:mid}}}});
  const clean=await prisma.sourceMaterial.update({where:{id:mid,pagesJson:original.pagesJson},data:{pagesJson:"{}"}});
  await saveMaterialQuestions(clean,await readMaterialMeta(JSON.stringify(paper)),"teacher");
  try {
    await prisma.question.create({data:{id:questionId,currentVersionId:versionId,
      versions:{create:[{id:versionId,versionNumber:2,changeKind:"content_revision",stemText:"统一测试 正式修订",answerText:"乙",createdBy:"teacher"},
        {id:mid+"-v1",versionNumber:1,changeKind:"initial_capture",stemText:"统一测试 废弃版本",createdBy:"teacher"}]},
      appearances:{create:{materialId:mid,questionNo:"1",locatorFingerprint:mid,regionsJson:"[]"}}
    }});
    await prisma.$transaction(tx=>importQuestion(tx,{id:mid,materialId:mid,fingerprint:mid+"-receipt",imagesJson:"[]",issues:'["FORMULA_PLACEHOLDER"]',
      originalJson:JSON.stringify({q_num:"7",stem:"统一测试 收件箱修订",raw_text:"旧提取全文",options_json:'["A. 甲"]'})}));
    expect((await search("统一测试")).matches).toBe(0);
    vi.stubEnv("YEERBA_AGENT_BANK_READ","1");
    const a=await search("统一测试",{limit:2});
    expect(a).toMatchObject({matches:3,matched:{bank:1,candidate:1,inbox:1},
      items:[{origin:"bank",questionId,versionId},{origin:"candidate",answerState:"missing"}]});
    const b=await search("统一测试",{limit:2,offset:2,revision:a.revision});
    expect(b.items[0]).toMatchObject({origin:"inbox",quote:"统一测试 收件箱修订"});
    const items=[...a.items,...b.items];
    for (const {target} of items) {
      const hit=await readCollection({operation,target});
      expect(hit).toMatchObject({status:"question_detail",target});
      expect(JSON.stringify(hit)).not.toMatch(/私有图注|合成隐私|仅限教师|旧提取全文|旧稿|废弃版本|教师排除|识别出作答/);
      await expect(workQuestionIntake({operation:"work_question_intake",action:"suggest",materialId:mid,target,
        suggestion:{field:"answer",reason:"合成",proposedText:"测试"}})).rejects.toMatchObject({status:403});
    }
    await expect(readCollection({operation,materialId:mid})).rejects.toMatchObject({status:403});
    await expect(workQuestionIntake({operation:"work_question_intake",materialId:mid,action:"take"})).rejects.toMatchObject({status:403});
    const target=a.items[1].target;
    await updateReview(mid,{action:"share",revision:target.revision,shared:false});
    await expect(readCollection({operation,target})).rejects.toMatchObject({status:403});
    await expect(readCollection({operation,target:b.items[0].target})).rejects.toMatchObject({status:403});
    expect((await search("统一测试")).matches).toBe(1);
    vi.stubEnv("YEERBA_AGENT_BANK_READ","0");
    await expect(readCollection({operation,target:a.items[0].target})).rejects.toMatchObject({status:403});
  } finally{
    await prisma.question.deleteMany({where:{id:questionId}});
  }
});

it("多条件先按设问证据排序再分页，教师撤回后旧链接和图均失效", async()=>{
  const id=prefix+"A";
  const row=await prisma.sourceMaterial.findUniqueOrThrow({where:{id}});
  const meta=await readMaterialMeta(row.pagesJson);
  const weak=q("1","硫与氧气发生反应，写出化学方程式。",null);
  const strong=q("2","补全方程式并配平。□MnO₄⁻ + □Fe²⁺ + □ → □Mn²⁺ + □Fe³⁺ + □H₂O",null);
  Object.assign(meta,{questions:[weak,strong],intake:{suggestions:{"1":{labels:[{part:"",dimension:"exam_pattern",tag:"缺项配平",evidence:weak.stemText}]}}},review:{sequence:["1","2"],shared:true}});
  await saveMaterialQuestions(row,meta,"teacher");
  const find=()=>search("缺项配平",{materialId:id,limit:1});
  const first=await find();
  expect(first).toMatchObject({matches:2,items:[{target:{no:"2"},answerState:"missing"}],nextOffset:1});
  const second=await search("缺项配平",{materialId:id,limit:1,offset:1,revision:first.revision});
  expect(second.items[0].target.no).toBe("1");
  expect(second.items[0].matchReasons.join()).toContain("待核标签");
  const {target}=first.items[0];
  await updateReview(id,{action:"share",shared:false,revision:target.revision});
  await expect(readCollection({operation,target,tool:"preview"})).rejects.toMatchObject({status:403});
});

it("只按教师单独开启的授权返回单题区域，不能看原页或注入坐标",async()=>{
  const sharp=(await import("sharp")).default;
  const {storeQuestionAsset}=await import("@/services/question-asset-storage");
  const data=await sharp({create:{width:300,height:200,channels:3,background:"#87aba2"}}).png().toBuffer();
  const asset=await storeQuestionAsset(data,"page_raster","image/png",{width:300,height:200});
  const id=prefix+"A";
  try{
    const row=await prisma.sourceMaterial.findUniqueOrThrow({where:{id}});
    const meta=await readMaterialMeta(row.pagesJson);
    meta.pages=[{pageNumber:1,width:300,height:200,hasText:false,textLines:[],diagramHints:[]}];
    meta.pageRasterAssetIds=[asset.id];
    meta.questions.find((s:{questionNo:string})=>s.questionNo==="4")!.regions=[{page:1,x:20,y:10,w:100,h:56}];
    await saveMaterialQuestions(row,meta,"teacher");
    const latest=async()=>(await search(query,{materialId:id})).items[0].target;
    const prev=await latest();
    await expect(readCollection({operation,target:prev,tool:"preview"})).rejects.toMatchObject({status:403});
    await updateReview(id,{action:"share",shared:true,shareCrops:true,revision:prev.revision});
    const target=await latest();
    const result=await readCollection({operation,target,tool:"preview"});
    if(!("content"in result)||!result.content)throw new Error("未取得已授权裁图");
    const img=await sharp(Buffer.from(result.content[0].data,"base64")).metadata();
    expect([img.width,img.height]).toEqual([100,56]);
    await expect(readCollection({operation,target,tool:"preview",page:1})).rejects.toThrow();
    await updateReview(id,{action:"share",shared:false,revision:target.revision});
    await expect(readCollection({operation,target,tool:"preview"})).rejects.toMatchObject({status:403});
  }finally{await prisma.questionAsset.delete({where:{id:asset.id}})}
});
