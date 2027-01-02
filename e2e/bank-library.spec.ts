import { test, expect } from "@playwright/test";
import { createClient } from "@libsql/client";
import { assertSafeTestDatabaseUrl } from "../scripts/test-environment";

// The persistent selection, like the paper library, spans sessions. Each standalone
// paper scenario starts with its own empty selection in the isolated database.
test.beforeEach(async({request})=>{
  assertSafeTestDatabaseUrl();
  const tray=await (await request.get("/api/questions/paper-assets?tray=1")).json();
  if(tray.items?.length)expect((await request.post("/api/questions/paper-assets",{data:{
    action:"tray",payload:{action:"reset",expectedRevision:tray.revision,requestKey:"test-"+crypto.randomUUID()}
  }})).ok()).toBeTruthy();
});
test("题库手动录入、版本修订与待修复隔离", async ({ page }, info) => {
  assertSafeTestDatabaseUrl();
  const title = "合成管理测试" + info.project.name;
  const db = createClient({ url: process.env.DATABASE_URL! });
  await db.batch(
    [
      {
        sql: "INSERT INTO QuestionAsset(id,assetKind,mimeType,sizeBytes,sha256,relativeLocator) VALUES (?,'source_material','application/pdf',1,?,'question-assets/test.pdf')",
        args: [title, title],
      },
      {
        sql: "INSERT INTO SourceMaterial(id,sha256,title,sourceKind,fileAssetId,mimeType) VALUES (?,?,?,'pdf',?,'application/pdf')",
        args: [title, title, title, title],
      },
      {
        sql: "INSERT INTO Question(id,currentVersionId,reviewState,analysisStatus,updatedAt) VALUES (?,?,'unreviewed','pending_supplement',CURRENT_TIMESTAMP)",
        args: [title, title+"-v1"],
      },
      {
        sql: "INSERT INTO QuestionVersion(id,questionId,versionNumber,changeKind,stemText,analysisStatus,createdBy) VALUES (?,?,1,'initial_capture',?,'pending_supplement','import')",
        args: [title+"-v1",title,title+"[FORMULA]"],
      },
      {
        sql: `INSERT INTO QuestionSourceAppearance(id,materialId,questionId,locatorFingerprint,questionNo,origin,importId,originalJson,issues)
              VALUES (?,?,?,?,'4','import',?,?,'["FORMULA_PLACEHOLDER"]')`,
        args: [
          title,
          title,
          title,
          title,
          title,
          JSON.stringify({
            stem: title + "[FORMULA]",
            q_num: "4",
            options_json: "[]",
          }),
        ],
      },
    ],
    "write",
  );
  db.close();
  await page.goto("/questions/library");
  await page.getByRole("button", { name: "题库维护" }).click();
  await page.getByRole("button", { name: "录入题目" }).click();
  await page.getByLabel("题干").fill(title + "手工题");
  await page.getByLabel("答案").fill("A");
  await page.getByRole("button", { name: "保存题目" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已保存到题库" })).toBeVisible();
  await page.getByRole("button", { name: "浏览选题" }).click();
  const manual = page.locator("article").filter({ hasText: title + "手工题" });
  await expect(manual.getByText(title + "手工题", { exact: true })).toBeVisible();
  await manual.getByText("答案、解析与教学信息").click();
  await manual.getByRole("button", { name: "修订题目" }).click();
  await page.getByLabel("答案").fill("B");
  await page.getByRole("button", { name: "保存题目" }).click();
  await expect(manual.getByText(title + "手工题", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "题库维护" }).click();
  await page.getByRole("button", { name: /^待核对/ }).click();
  await page
    .locator("article")
    .filter({ hasText: title })
    .getByRole("button", { name: "修复题目", exact: true })
    .click();
  await page.getByLabel("题干").fill(title + "已修复");
  await page.getByLabel("答案").fill("C");
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(page.locator("article").getByText(title + "已修复", { exact: true })).toBeVisible();
  await page
    .locator("article")
    .filter({ hasText: title })
    .getByRole("button", { name: "修复题目", exact: true })
    .click();
  await page.getByRole("button", { name: "保存并标记已核对" }).click();
  await expect(page.getByText("已保存到题库")).toBeVisible();
  await page.getByRole("button", { name: "浏览选题" }).click();
  const repaired=page.locator('[data-question-id="'+title+'"]');
  await expect(repaired.getByText(title+"已修复",{exact:true})).toBeVisible();
  await expect(repaired.getByText("v3",{exact:true})).toBeVisible();
  await expect(repaired.getByText("使用时核验",{exact:true})).toHaveCount(0);
});

test("RC 独立题篮与固定试卷跨刷新并导出",async({page,request})=>{
  test.setTimeout(90000);
  const {TEST_TEACHER_CONFIRMATION}=await import("../scripts/test-fixture-data");
  const stem="合成固定资产题：铁与盐酸反应 "+test.info().project.name;
  const paperTitle="E2E 合成固定卷 "+test.info().project.name;
  const create=await request.post("/api/questions/library",{data:{action:"new",stem,answer:"合成答案",analysis:"合成解析",options:[]}});
  expect(create.ok()).toBe(true);
  const {id}=await create.json();
  for(const [dimension,tag] of [["knowledge_point","合成知识 > 合成离子反应"],["capability","合成能力推导"]]){
    const response=await request.post("/api/questions/"+id+"/annotations",{headers:{"x-st-teacher-confirmation":TEST_TEACHER_CONFIRMATION},data:{action:"add",dimension,tag,source:"teacher"}});
    expect(response.ok()).toBe(true);
  }
  await page.goto("/questions/library");
  await page.getByRole("searchbox", { name: "搜索题库" }).fill(stem);
  const article=page.locator("article").filter({hasText:stem});
  await article.getByText("核查先备与图意",{exact:true}).click();
  await article.getByLabel("无先备知识").check();
  await article.getByLabel("核查确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await article.getByRole("button",{name:"确认本版核查"}).click();
  await expect(article.getByText("范围可用",{exact:true})).toBeVisible();
  await page.getByRole("button", { name: /^合成离子反应\s+\d+$/ }).click();
  await page.getByLabel("能力标签", { exact: true }).selectOption("合成能力推导");
  await page.getByRole("checkbox", { name: "仅当前范围可用" }).check();
  await article.getByRole("button", { name: "加入题篮" }).click();
  await page.getByRole("button",{name:"固定卷存档"}).click();
  const panel=page.locator("#independent-paper-basket");
  await panel.getByText("选题条件与先备范围",{exact:true}).click();
  await panel.getByRole("button",{name:"采用当前检索与教学条件"}).click();
  await expect(panel.getByLabel("知识点覆盖")).toHaveValue("合成知识 > 合成离子反应");
  await expect(panel.getByLabel("能力标签覆盖")).toHaveValue("合成能力推导");
  await panel.getByLabel("题篮名称").fill("E2E 合成独立篮");
  await panel.getByRole("button", { name: "保存题篮修订", exact: true }).click();
  await panel.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await panel.locator("form").getByRole("button", { name: "保存题篮修订", exact: true }).click();
  await expect(panel.getByText("题篮修订已保存",{exact:false})).toBeVisible();
  await panel.getByLabel("正式试卷名称").fill(paperTitle);
  await panel.getByRole("checkbox", { name: "已核对题序、固定版本与选题条件" }).check();
  await panel.getByRole("button", { name: "冻结为正式试卷" }).click();
  await panel.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await panel.getByRole("button", { name: "冻结正式试卷", exact: true }).click();
  await expect(panel.getByText("正式试卷已冻结",{exact:false})).toBeVisible();
  await page.reload();
  await expect(panel.getByText(paperTitle, { exact: true })).toBeVisible();
  await expect(panel.getByText("r1 · 1 题", { exact: true })).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "搜索题库" })).toHaveValue(stem);
  await panel.getByRole("button", { name: "学生版 PDF", exact: true }).click();
  await panel.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  const [download]=await Promise.all([
    page.waitForEvent("download",{timeout:20000}),
    page.waitForResponse(r=>r.url().endsWith("/api/questions/paper-assets")&&r.request().method()==="POST").then(async r=>{
      expect(r.ok(),r.ok()?"PDF response":await r.text()).toBe(true);
    }),
    panel.getByRole("button", { name: "导出学生版 PDF", exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toContain("学生版.pdf");
  expect(await download.failure()).toBeNull();
});

test("未做逐题先备核查也能一次确认并取得同卷两版 PDF",async({page,request},info)=>{
  test.setTimeout(90000);
  const {TEST_TEACHER_CONFIRMATION}=await import("../scripts/test-fixture-data");
  const stem="合成待核练习"+info.project.name+" 写出氧化剂";
  const created=await request.post("/api/questions/library",{data:{
    action:"new",stem,answer:"合成参考",analysis:"合成说明",options:[],
  }});
  expect(created.ok()).toBe(true);
  const {id}=await created.json();
  await page.goto("/questions/library");
  await page.getByRole("searchbox",{name:"搜索题库"}).fill(stem);
  const article=page.locator('[data-question-id="'+id+'"]');
  await expect(article.getByText("可组卷 · 出卷时核对")).toBeVisible();
  await article.getByRole("button",{name:"加入题篮"}).click();
  await page.getByRole("button",{name:"固定卷存档"}).click();
  const panel=page.locator("#independent-paper-basket");
  await panel.getByRole("button",{name:"核对并出卷"}).click();
  await expect(panel.getByRole("region",{name:"本卷核对"})).toContainText("先备尚未核实");
  const freeze=panel.getByRole("button",{name:"冻结为正式试卷"});
  await expect(freeze).toBeDisabled();
  await panel.getByLabel("已核对题序、固定版本与选题条件").check();
  await freeze.click();
  await panel.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await panel.getByRole("button",{name:"冻结正式试卷",exact:true}).click();
  for(const name of ["学生版 PDF","教师版 PDF"]){
    const link=panel.getByRole("link",{name,exact:true});
    await expect(link).toHaveAttribute("href",/^blob:/,{timeout:45000});
    const [file]=await Promise.all([page.waitForEvent("download"),link.click()]);
    expect(file.suggestedFilename()).toContain(name.slice(0,3)+".pdf");
    const {readFile}=await import("node:fs/promises");
    expect((await readFile(await file.path())).subarray(0,5).toString()).toBe("%PDF-");
  }
  await page.reload();
  await expect(panel.getByText("r1 · 1 题",{exact:true})).toBeVisible();
  await expect(article.getByText("可组卷 · 出卷时核对")).toBeVisible();
  await panel.getByRole("button",{name:"学生版 PDF",exact:true}).click();
  await panel.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  const [again]=await Promise.all([page.waitForEvent("download"),panel.getByRole("button",{name:"导出学生版 PDF"}).click()]);
  expect(again.suggestedFilename()).toContain("学生版.pdf");
  expect(await again.failure()).toBeNull();
});

test("跨宿主组卷、按小问改编、保留教师手改并在确认后打印",async({page,request},info)=>{
  test.setTimeout(120000);
  const {TEST_TEACHER_CONFIRMATION}=await import("../scripts/test-fixture-data");
  const suffix="test-compose-"+info.project.name;
  const result=await request.post("/api/questions/library",{data:{action:"new",stem:"合成实验材料 "+suffix+"\n(1) 选用仪器。\n(2) 写出理由。",
    answer:"(1) 合成答案甲；(2) 合成答案乙",analysis:"(1) 原解析甲；(2) 原解析乙",options:[]}});
  const {id}=await result.json();
  async function agent(payload:Record<string,unknown>){
    const r=await request.post("/api/agent/v1",{headers:{authorization:"Bearer test-agent-token-0123456789abcdef0123456789",
      "x-st-agent-data-disclosure":"acknowledged"},data:{operation:"paper_draft",...payload}});
    expect(r.ok(),r.ok()?"ok":await r.text()).toBeTruthy();
    return (await r.json()).resource;
  }
  const results=await (await request.get("/api/questions/library?catalog=1&scope="+encodeURIComponent(JSON.stringify({searchText:suffix})))).json();
  const origin={questionId:id,versionId:results.items.find((i:{id:string})=>i.id===id).version};
  const doc=await agent({action:"create",requestKey:suffix,title:suffix,items:[
    {kind:"bank",sources:[origin],points:2},{kind:"original",stem:"第二道合成题",answer:"第二题答案",note:"内部教法"}]});
  await page.goto(doc.url);
  const dialog=page.getByRole("dialog",{name:"编辑试卷"});
  const button=(name:string)=>dialog.getByRole("button",{name,exact:true});
  await button("改编").click();
  await dialog.getByText("选取小问",{exact:false}).first().click();
  await dialog.getByLabel(/写出理由/).check();
  await button("保留选中的小问").click();
  await expect(dialog.getByLabel("答案",{exact:true})).toHaveValue(/合成答案乙/);
  await expect(dialog.getByLabel("答案",{exact:true})).not.toHaveValue(/合成答案甲/);
  await dialog.getByLabel("题干",{exact:true}).fill("教师修订的合成摘问 "+suffix);
  await button("插入到原题下方").click();
  await expect(dialog.locator("[data-item-id]")).toHaveCount(3);
  await button("保存草稿").click();
  await expect(dialog.getByText(/已保存 r2/)).toBeVisible();
  const fresh=(await agent({action:"list",search:suffix})).items[0];
  const latest=await agent({action:"read",draftId:fresh.draftId});
  expect(latest.body.items[1].stem).toContain("教师修订");
  const updated=await agent({action:"patch",draftId:fresh.draftId,expectedRevision:latest.revision,requestKey:suffix+"-edit",
    changes:[{action:"edit",itemId:latest.body.items[2].itemId,item:{stem:"新会话修改第三题",answer:"修正答案"}}]});
  await page.goto(updated.url);
  await page.reload();
  await expect(dialog.locator("[data-item-id]").nth(1)).toContainText("教师修订的合成摘问");
  await expect(dialog.locator("[data-item-id]").nth(2)).toContainText("新会话修改第三题");
  await button("学生版预览").click();
  await expect(dialog).not.toContainText("内部教法");
  await expect(dialog).not.toContainText("修正答案");
  await button("返回教师版").click();
  await button("核对出卷").click();
  await dialog.getByLabel("已核对本卷图文、分值和收录范围").check();
  await dialog.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await button("确认出卷并生成 PDF").click();
  for(const name of ["学生版 PDF","教师版 PDF"]){
    await expect(dialog.getByRole("link",{name,exact:true})).toHaveAttribute("href",/^blob:/,{timeout:46000});
  }
  await page.reload();
  await expect(button("下载 PDF")).toBeVisible();
});
