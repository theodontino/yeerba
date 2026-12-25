import { scryptSync } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { parseWorksheet } from "@/lib/question-bank/worksheet";
import { sanitizeStudentAnswerLeak, type ParsedPageInfo } from "@/lib/question-bank/paper-parser";
import { GET, POST } from "@/app/api/questions/materials/[id]/route";
import { POST as agentPost } from "@/app/api/agent/v1/route";
import { pairQuestions, updateReview, reviewKey, readCollection } from "@/services/material-review";
import { libraryList } from "@/services/bank-library";
import { reparsePdfSourceMaterial } from "@/services/question-capture-service";
import { assertSafeTestDatabaseUrl } from "../../scripts/test-environment";

const id = "test-review-synthetic";
const ctx = { params: Promise.resolve({ id }) };
const url = "http://localhost/api/questions/materials/" + id;
const operation = "get_question_collection";
const mimeType = "application/pdf";
const secret = "test-material-teacher";
const token = "test-material-synthetic-agent-000000";
const salt = Buffer.alloc(16, 2);
function page(n: number, ...lines: string[]): ParsedPageInfo {
  return {
    pageNumber: n,
    hasText: true,
    width: 240,
    height: 600,
    diagramHints: [],
    textLines: lines.map((text, i) => ({ text, page: n, x: 20, y: 20 + i * 32, width: 170, height: 18 })),
  };
}
const base = [
  page(
    1,
    "一、填空题",
    "1 填空题 23次作答 正确率 80%",
    "合成第一题 CO₂",
    "(1) 甲",
    "(2) 乙",
    "2 解答题",
    "合成第二题",
  ),
  page(2, "第二题后半部分", "3 计算题", "合成第三题"),
];
const key = [
  page(
    3,
    "答案解析",
    "1 填空题",
    "答案",
    "解一",
    "解析",
    "理由一",
    "2 解答题",
    "答案",
    "解二",
    "解析",
    "理由二",
  ),
  page(4, "续上页", "3 计算题", "答案", "解三", "解析", "理由三"),
];
const split = (s: ParsedPageInfo[]) => parseWorksheet(s, sanitizeStudentAnswerLeak)!.questions;
const questions = split(base);
const answers = split([...base, ...key]);
async function fixture() {
  assertSafeTestDatabaseUrl();
  for (const [suffix, rows, pages] of [
    ["", questions, base],
    ["-key", answers, [...base, ...key]],
  ] as const) {
    const ref = id + suffix;
    await prisma.questionAsset.create({
      data: {
        id: ref,
        sha256: ref,
        assetKind: "source_material",
        mimeType,
        relativeLocator: "question-assets/" + ref + ".pdf",
        sizeBytes: 1,
      },
    });
    await prisma.sourceMaterial.create({
      data: {
        id: ref,
        sha256: ref,
        title: "合成练习-" + (suffix ? "解析版" : "题目版") + ".pdf",
        fileAssetId: ref,
        sourceKind: "chem_qb_import",
        mimeType,
        pagesJson: JSON.stringify({ questions: rows, pages }),
      },
    });
  }
  return reviewKey(JSON.stringify({ questions, pages: base }));
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await prisma.sourceMaterial.deleteMany({ where: { id: { startsWith: id } } });
  await prisma.questionAsset.deleteMany({ where: { id: { startsWith: id } } });
});
it("按大题保留小问与原页，跨页解答单独配对，不因题号相同串卷", () => {
  expect(questions).toHaveLength(3);
  expect(questions[0].stemText).toBe("合成第一题 CO₂\n(1) 甲\n(2) 乙");
  expect(questions[1].regions.map((r) => r.page)).toEqual([1, 2]);
  const merged = pairQuestions(questions, answers);
  expect(merged[1]).toMatchObject({
    answerText: "解二",
    answerPages: [3, 4],
    analysisText: "理由二\n续上页",
    reviewRequired: true,
  });
  expect(merged[2].stemText).not.toContain("答案");
  expect(questions[0].answerText).toBeNull();
  expect(() => pairQuestions(questions, answers.slice(1))).toThrow();
  expect(() =>
    pairQuestions(questions, [
      { ...answers[0], stemText: answers[0].stemText.replace("₂", "²") },
      ...answers.slice(1),
    ]),
  ).toThrow();
  expect(() =>
    pairQuestions(questions, [{ ...answers[0], options: ["不同选项"] }, ...answers.slice(1)]),
  ).toThrow();
  expect(split([...base, key[0]]).every((q) => q.answerText === null)).toBe(true);
});
it("教师可继续选题和修改，未授权的助教无权分享或读取，旧窗口不能覆盖新草稿", async () => {
  const initial = await fixture();
  const data = async () => await (await GET(new Request(url), ctx)).json();
  const info = await data();
  expect(info.companions[0].id).toBe(id + "-key");
  const pair = await updateReview(id, { action: "prepare", revision: initial, answerId: id + "-key" });
  await expect(
    updateReview(id, { action: "prepare", revision: pair.revision, answerId: id + "-key" }),
  ).resolves.toMatchObject({ revision: pair.revision, count: 3 });
  const items = [
    {
      questionNo: "2",
      stemText: "合成修正",
      focus: "选小问甲，合成缺项练习",
      options: [],
      answerText: "修正二",
      analysisText: null,
    },
  ];
  const saved = await updateReview(id, { action: "edit", items, revision: pair.revision });
  await expect(updateReview(id, { action: "edit", items, revision: pair.revision })).rejects.toThrow(
    "材料已变更",
  );
  await expect(reparsePdfSourceMaterial(id)).rejects.toThrow("已有修订");
  await expect(
    updateReview(id, { action: "sequence", sequence: ["1", "1"], revision: saved.revision }),
  ).rejects.toThrow();
  const seq = await updateReview(id, { action: "sequence", sequence: ["2", "1"], revision: saved.revision });
  expect((await data()).review).toMatchObject({ sequence: ["2", "1"], saved: ["2"], shared: false });
  const list = await libraryList("materials", "合成缺项", 0);
  expect(list.items).toMatchObject([{ id, candidates: 3, captured: 0, saved: 1 }]);
  await expect(readCollection({ operation, materialId: id })).rejects.toThrow("未向助教共享");
  expect(await readCollection({ operation, search: "合成缺项" })).toMatchObject({ items: [] });
  vi.stubEnv(
    "STUDENT_TRACK_TEACHER_CONFIRMATION_VERIFIER",
    "scrypt-v1$" + salt.toString("hex") + "$" + scryptSync(secret, salt, 32).toString("hex"),
  );
  const share = (h: Record<string, string>) =>
    POST(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...h },
        body: JSON.stringify({ action: "share", shared: true, revision: seq.revision }),
      }),
      ctx,
    );
  expect((await share({})).status).toBe(403);
  expect((await share({ authorization: "Bearer " + token })).status).toBe(403);
  const published = await share({ "x-st-teacher-confirmation": secret });
  expect(published.status).toBe(200);
  const { revision } = await published.json();
  vi.stubEnv("STUDENT_TRACK_AGENT_TOKEN", token);
  vi.stubEnv("STUDENT_TRACK_AGENT_ENABLED", "1");
  const call = async (body: object) =>
    (
      await agentPost(
        new NextRequest("http://localhost/api/agent/v1", {
          method: "POST",
          headers: { authorization: "Bearer " + token, "x-st-agent-data-disclosure": "acknowledged" },
          body: JSON.stringify({ operation, ...body }),
        }),
      )
    ).json();
  expect((await call({ search: "合成缺项" })).resource).toMatchObject({ items: [{ id, count: 2 }] });
  const detail = (await call({ materialId: id, limit: 1 })).resource;
  expect(detail).toMatchObject({
    revision,
    sequence: ["2", "1"],
    status: "review_only",
    questions: [{ no: "2", answer: "修正二", pages: [1, 2] }],
    nextOffset: 1,
  });
  expect(JSON.stringify(detail)).not.toContain("fileAssetId");
  expect(
    (await call({ materialId: id, offset: 1 })).resource.questions.map((q: { no: string }) => q.no),
  ).toEqual(["1"]);
  const proposal = {
    operation: "submit_question_selection",
    materialId: id,
    revision,
    items: [{ no: "1", focus: "合成选择", reason: "优先识别条件" }],
  };
  expect((await call({ ...proposal, items: [{ ...proposal.items[0], no: "3" }] })).state).toBe("blocked");
  expect((await call(proposal)).resource).toMatchObject({ state: "pending", deduplicated: false });
  expect((await call(proposal)).resource).toMatchObject({ state: "pending", deduplicated: true });
  expect((await call({ materialId: id, revision, offset: 1 })).state).toBe("blocked");
  const pending = await data();
  expect(pending.review.sequence).toEqual(["2", "1"]);
  expect(pending.review.proposal.items).toEqual(proposal.items);
  const adopted = await updateReview(id, { action: "decide", adopt: true, revision: pending.revision });
  expect((await data()).review).toMatchObject({
    sequence: ["1"],
    shared: false,
    focus: { "2": "选小问甲，合成缺项练习" },
  });
  await updateReview(id, { action: "edit", revision: adopted.revision, items });
  await expect(readCollection({ operation, materialId: id })).rejects.toThrow("未向助教共享");
  expect(await prisma.questionSourceAppearance.count({ where: { materialId: id } })).toBe(0);
});
