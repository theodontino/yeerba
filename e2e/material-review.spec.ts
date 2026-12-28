import { execFileSync } from "node:child_process";
import { TEST_TEACHER_CONFIRMATION } from "../scripts/test-fixture-data";
import { test, expect } from "@playwright/test";
import { assertSafeTestDatabaseUrl } from "../scripts/test-environment";
import { buildTestPdf } from "../src/tests/synthetic-paper";

// Each call starts a fresh stdio client with no history from the browser.
function mcp(base: string, name: string, args: object) {
  assertSafeTestDatabaseUrl();
  const url = new URL("/api/agent/v1", base);
  if (url.hostname !== "127.0.0.1") throw Error("local test server required");
  const input =
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n";
  const output = execFileSync(process.execPath, ["bin/st-agent.mjs", "mcp"], {
    input,
    encoding: "utf8",
    timeout: 15000,
    env: {
      NODE_ENV: "test",
      STUDENT_TRACK_MCP_PROFILE: "synthetic",
      STUDENT_TRACK_AGENT_URL: url.href,
      STUDENT_TRACK_AGENT_TOKEN: process.env.STUDENT_TRACK_AGENT_TOKEN,
      STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED: "1",
    },
  });
  const result = JSON.parse(output).result;
  expect(result.isError, result.content[0].text).toBe(false);
  return JSON.parse(result.content[0].text);
}
test("选用原卷中的一道小问，保存顺序后从空白窗口搜回并继续修改", async ({ page, browser, baseURL }, info) => {
  assertSafeTestDatabaseUrl();
  const label = "合成备课练习" + info.project.name;
  const prompt = [
    "1 填空题",
    "合成甲" + info.project.name,
    "(1) 请写出判断",
    "(2) 请说明理由",
    "2 解答题",
    "合成乙",
  ].map((text, i) => ({ x: 60, y: 740 - i * 30, text }));
  const key = [
    "答案解析",
    "1 填空题",
    "答案",
    "合成甲解",
    "解析",
    "合成理由甲",
    "2 解答题",
    "答案",
    "合成乙解",
    "解析",
    "合成理由乙",
  ].map((text, i) => ({ x: 60, y: 740 - i * 30, text }));
  const start = "/questions/library?view=maintenance&tab=materials";
  await page.goto(start);
  const qwen = page.getByRole("button", { name: "千问自主录卷", exact: true });
  if (process.env.NEXT_PUBLIC_STUDENT_TRACK_EDITION !== "core") {
    await expect(qwen).toHaveAttribute("aria-pressed", "true");
    const basic = page.getByRole("button", { name: "基础识别", exact: true });
    await basic.click();
    await expect(basic).toHaveAttribute("aria-pressed", "true");
  }
  await page
    .locator('input[type="file"][accept*=".pdf"]')
    .first()
    .setInputFiles([
      { name: label + "-题目版.pdf", mimeType: "application/pdf", buffer: buildTestPdf([prompt]) },
      { name: label + "-解析版.pdf", mimeType: "application/pdf", buffer: buildTestPdf([prompt, key]) },
    ]);
  await page.getByRole("button", { name: "匹配解析并拆题" }).click({ timeout: 20000 });
  await expect(page.locator('textarea[name="answer"]')).toHaveValue("合成甲解");
  await page.getByText("备课选题与助教共享", { exact: false }).first().click();
  const two = page.getByRole("navigation", { name: "题目候选" }).getByRole("button").nth(1);
  await two.click();
  await page.getByRole("button", { name: "上移", exact: true }).click();
  await page.getByRole("button", { name: "保存题序" }).click();
  await expect(page.locator('input[name="focus"]')).toBeEditable();
  await page.locator('input[name="focus"]').fill("缺项练习" + info.project.name);
  await page.locator('textarea[name="stem"]').fill("合成乙修订");
  await page.getByRole("button", { name: "保存本题修改" }).click();
  await expect(page.getByText("第 2 题修改已保存", { exact: false })).toBeVisible();
  await page.close();

  const next = await browser.newPage({ baseURL });
  try {
    await next.goto(start);
    await next.getByRole("searchbox", { name: "搜索材料" }).fill("缺项练习" + info.project.name);
    await next
      .locator("article")
      .filter({ hasText: label + "-题目版" })
      .getByRole("button", { name: "核对收题候选" })
      .click();
    await expect(
      next.getByRole("navigation", { name: "题目候选" }).getByRole("button").first(),
    ).toHaveAttribute("aria-current", "true");
    await expect(next.locator('textarea[name="stem"]')).toHaveValue("合成乙修订");
    await expect(next.locator('textarea[name="answer"]')).toHaveValue("合成乙解");
    await next.locator('textarea[name="analysis"]').fill("合成解析修订");
    await next.getByRole("button", { name: "保存本题修改" }).click();
    await expect(next.getByText("第 2 题修改已保存", { exact: false })).toBeVisible();
    await next.reload();
    await expect(next.locator('textarea[name="analysis"]')).toHaveValue("合成解析修订");
    await expect(next.getByText("0 道已收题", { exact: false })).toBeVisible();
    await next.getByText("备课选题与助教共享", { exact: false }).first().click();
    await next.getByText("仅本机 · 共享给助教").click();
    await next.getByLabel("共享确认凭据").fill(TEST_TEACHER_CONFIRMATION);
    await next.getByRole("button", { name: "确认共享选题" }).click();
    await expect(next.getByRole("button", { name: "查收助教建议" })).toBeVisible();
    const host = (request: object) => mcp(baseURL!, "student_track_call", { request }).resource;
    expect(mcp(baseURL!, "student_track_catalog", { name: "get_question_collection" }).name).toBe(
      "get_question_collection",
    );
    const find = () =>
      host({ operation: "get_question_collection", search: "缺项练习" + info.project.name }).items;
    const materialId = find()[0].id;
    const got = host({ operation: "get_question_collection", materialId });
    expect(got.sequence).toEqual(["2", "1"]);
    expect(got.questions[0].analysis).toBe("合成解析修订");
    expect(
      host({
        operation: "submit_question_selection",
        materialId,
        revision: got.revision,
        items: [{ no: "1", focus: "合成小问一", reason: "合成理由" }],
      }).state,
    ).toBe("pending");
    await next.getByRole("button", { name: "查收助教建议" }).click();
    await expect(next.getByText("本次选用 2 / 2")).toBeVisible();
    await next.getByRole("button", { name: "采用选题与顺序" }).click();
    await expect(next.getByText("本次选用 1 / 2")).toBeVisible();
    await next.reload();
    await expect(next.getByText("本次选用 1 / 2")).toBeVisible();
    expect(find()).toEqual([]);
    await expect(next.getByText("0 道已收题", { exact: false })).toBeVisible();
  } finally {
    await next.close();
  }
});

test("教师只收选定的一题，重开后继续放入现有题篮", async ({ page, request }, info) => {
  assertSafeTestDatabaseUrl();
  const { default: sharp } = await import("sharp");
  const label = "合成题篮衔接" + info.project.name;
  const rows = ["1 填空题", label + "甲", "2 解答题", label + "乙，请补全缺项并配平离子方程式。"];
  const buffer = buildTestPdf([rows.map((text, i) => ({ x: 60, y: 740 - 32 * i, text }))]);
  const raster = await sharp(
    Buffer.from(
      '<svg width="612" height="792" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/>' +
        rows
          .map((line, i) => '<text x="60" y="' + (52 + 32 * i) + '" font-size="12">' + line + "</text>")
          .join("") +
        "</svg>",
    ),
  )
    .png()
    .toBuffer();
  const src = await request.post("/api/questions/materials", {
    multipart: {
      file: { name: label + ".pdf", mimeType: "application/pdf", buffer },
      pageImages: { name: "page.png", mimeType: "image/png", buffer: raster },
    },
  });
  expect(src.ok()).toBe(true);
  const { material } = await src.json();
  await page.goto("/questions/library?view=maintenance&tab=materials&material=" + material.id);
  await page.getByRole("navigation", { name: "题目候选" }).getByRole("button").nth(1).click();
  await page.locator('textarea[name="answer"]').fill("合成答案乙");
  await page.locator('textarea[name="analysis"]').fill("合成解释");
  await page.getByRole("button", { name: "保存本题修改" }).click();
  await expect(page.getByText("第 2 题修改已保存", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "核对入库清单" }).click();
  await page.getByLabel("入库第 2 题").check();
  await page.getByLabel("已逐题核对原件、内容、标签和先备").check();
  await page.getByLabel("入库确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await page.getByRole("button", { name: "确认入库 1 题" }).click();
  await expect(page.getByText("1 道已收题", { exact: false })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "已收题加入题篮（1）" }).click();
  const panel = page.locator("#independent-paper-basket");
  await expect(panel.getByText(label + "乙", { exact: false })).toBeVisible();
  await expect(panel.getByText(label + "甲", { exact: true })).toHaveCount(0);
});

test("整卷标注确认后，新会话和工作台按考法找到同一题，待补题留在来源中", async ({
  page,
  baseURL,
  browser,
}, info) => {
  assertSafeTestDatabaseUrl();
  const name = "合成月考" + info.project.name;
  const lines = [
    "1 填空题",
    // Provide the reaction itself. A prompt mentioning 缺项 without a skeleton is insufficient.
    name + "（5分）氧化还原反应，补全缺项并配平离子方程式：Fe2+ + MnO4- + ____ = Fe3+ + Mn2+ + H2O。",
    "2 简答题",
    "根据缺失图判断现象。",
    "答案解析",
    "1 填空题",
    "答案",
    "5Fe2+ + MnO4- + 8H+ = 5Fe3+ + Mn2+ + 4H2O",
    "解析",
    "以电子守恒配平。",
    "2 简答题",
    "答案",
    "合成答案乙",
    "解析",
    "合成说明。",
  ];
  await page.goto("/questions/library?view=maintenance&tab=materials");
  if (process.env.NEXT_PUBLIC_STUDENT_TRACK_EDITION !== "core")
    await page.getByRole("button", { name: "基础识别", exact: true }).click();
  await page
    .locator('input[type="file"][accept*=".pdf"]')
    .first()
    .setInputFiles({
      name: name + ".pdf",
      mimeType: "application/pdf",
      buffer: buildTestPdf([lines.map((text, i) => ({ x: 60, y: 758 - i * 35, text }))]),
    });
  await expect(page.getByText("标注与入库", { exact: true })).toBeVisible({ timeout: 12000 });
  await page.getByText("备课选题与助教共享", { exact: false }).first().click();
  await page.getByText("仅本机 · 共享给助教").click();
  await page.getByLabel("共享确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await page.getByRole("button", { name: "确认共享选题" }).click();
  await expect(page.getByRole("button", { name: "查收助教建议" })).toBeVisible();
  const request = (body: object) => mcp(baseURL!, "student_track_call", { request: body }).resource;
  const [{ id: materialId }] = request({ operation: "get_question_collection", search: name }).items;
  const { revision } = request({ operation: "get_question_collection", materialId });
  expect(
    request({
      operation: "submit_intake_annotations",
      materialId,
      revision,
      items: [
        {
          no: "1",
          labels: [{ dimension: "solution_method", tag: "合成守恒法", part: "", evidence: "电子守恒" }],
        },
      ],
    }),
  ).toMatchObject({ state: "pending", formalWrites: 0 });
  await page.reload();
  await page.getByRole("button", { name: "加入待核标注" }).click();
  await page.getByRole("button", { name: "保存标注", exact: true }).click();
  await expect(page.getByText("第 1 题标注已保存", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "核对入库清单" }).click();
  const review = page.getByRole("region", { name: "入库清单" });
  await expect(review.getByText("缺项配平", { exact: false }).first()).toBeVisible();
  await expect(review.getByText("缺图", { exact: false }).first()).toBeVisible();
  await review.getByRole("button", { name: "勾选可入库题" }).click();
  await review.getByLabel("已逐题核对原件、内容、标签和先备").check();
  await review.getByLabel("入库确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await review.getByRole("button", { name: "确认入库 1 题" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^新增 1 题 · 复用 0 题 · 已入库 0 题 · 失败 0 题/ })).toBeVisible();
  const result = mcp(baseURL!, "student_track_call", {
    request: {
      operation: "research_question_bank",
      terms: [{ dimension: "exam_pattern", tag: "缺项配平" }],
      teacherOnly: true,
    },
  }).resource;
  const matched = result.evidence.filter((q: { sources: { title: string }[] }) =>
    q.sources.some((s) => s.title.includes(name)),
  );
  expect(matched).toHaveLength(1);
  expect(matched[0].tags).toContainEqual(
    expect.objectContaining({ dimension: "solution_method", tag: "合成守恒法", source: "teacher" }),
  );
  await page.getByRole("button", { name: "查看本卷已入库题" }).click();
  await expect(page.locator("article").filter({ hasText: name })).toHaveCount(1);
  const next = await browser.newPage({ baseURL });
  try {
    await next.goto("/questions/library");
    await next.getByRole("searchbox", { name: "搜索题库" }).fill("缺项配平");
    const article = next.locator("article").filter({ hasText: name });
    await expect(article).toHaveCount(1);
    await expect(article).toHaveAttribute("data-question-id", matched[0].questionId);
    await expect(article).toHaveAttribute("data-version-id", matched[0].versionId);
    await expect(article.getByText("可组卷 · 出卷时核对", { exact: true })).toBeVisible();
    await next.getByText("教学筛选", { exact: true }).click();
    await next.getByLabel("已核对先备范围").check();
    await next.getByLabel("已学先备标签").fill("离子反应，化合价");
    await next.getByLabel("已学先备标签").blur();
    await next.getByText("教学筛选", { exact: true }).click();
    await expect(article.getByText("范围可用", { exact: true })).toBeVisible();
    await article.getByRole("button", { name: "加入题篮" }).click();
    await expect(
      next.locator("#independent-paper-basket").getByText(name, { exact: false }).first(),
    ).toBeVisible();
  } finally {
    await next.close();
  }
});

test("默认千问自主录卷，服务离线时只保留原件，选择基础识别后再处理", async ({page},info) => {
  test.skip(process.env.NEXT_PUBLIC_STUDENT_TRACK_EDITION === "core");
  assertSafeTestDatabaseUrl();
  await page.goto("/questions/library?view=maintenance&tab=materials");
  await expect(page.getByRole("button",{name:"千问自主录卷",exact:true})).toHaveAttribute("aria-pressed","true");
  let local = 0;
  await page.route("**/api/questions/materials/*", route => {
    const req = route.request();
    if (req.method() === "POST" && req.postData()?.includes("runLocal")) {
      local++;
      return route.fulfill({status:409,json:{error:"合成测试 · 模型离线"}});
    }
    return route.continue();
  });
  await page.locator('input[type="file"][accept*=".pdf"]').first().setInputFiles({
    name:"合成读卷暂停.pdf", mimeType:"application/pdf",
    buffer:buildTestPdf([[{text:"1. 合成材料，写出产物。"+info.project.name, x:45,y:730}]]),
  });
  await expect(page.getByText("等待本机 Qwen 读取原件",{exact:true})).toBeVisible();
  await expect(page.getByText("标注与入库",{exact:true})).toHaveCount(0);
  await page.getByRole("group",{name:"试卷录入方式"}).getByRole("button",{name:"基础识别"}).click();
  await page.getByRole("button",{name:"用基础识别重新拆题"}).click();
  await expect(page.getByText("标注与入库",{exact:true})).toBeVisible();
  expect(local).toBe(1);
});
