import { it, expect, vi } from "vitest";
import sharp from "sharp";
import { paperDesk, nativePage } from "@/services/paper-desk";
import type { StoredMaterialPagesMeta as Paper } from "@/services/question-capture-service";
import * as reader from "@/services/qwen-intake-runner";

function sheet(texts: string[]): Paper {
  return {
    version: 1,
    questions: [],
    needsManualRegion: false,
    manualRegionReason: null,
    embeddedImageAssetMap: {},
    pageRasterAssetIds: texts.map((_, i) => "test-page-" + i),
    pages: texts.map((text, i) => ({
      pageNumber: i + 1,
      width: 1000,
      height: 1000,
      diagramHints: [],
      hasText: !!text,
      textLines: [{ page: i + 1, x: 20, y: 60, width: 800, height: 400, text }],
    })),
  } as Paper;
}
const row = (no: number, p: number) => ({
  no,
  regions: [{ page: p, top: 60, bottom: 480 }],
  stem: "合成示例第" + no + "题，求指定量。",
  solution: { answer: "待核试解", explanation: "仅作对照" },
});
it("原生文字保留坐标，水印扫描页按需取图，隐私拦截仍在", async () => {
  const paper = sheet([
    "第一题 合成的纯文字材料。",
    "{#{QQabcdef01020304=}#}",
    "学生作答：某选项",
  ]);
  const get = vi.spyOn(reader, "readIntakePage").mockResolvedValue(
    await sharp({
      create: { width: 24, height: 24, channels: 3, background: "white" },
    })
      .png()
      .toBuffer(),
  );
  try {
    const desk = paperDesk(
      paper,
      undefined,
      undefined,
      new Map(),
      async () => {},
      () => {},
    );
    const body = await desk.call("paper", { page: 1 });
    expect(body.content[0].type).toBe("text");
    expect(JSON.stringify(body)).toContain("[60-460]");
    expect(get).not.toHaveBeenCalled();
    expect(
      (await desk.call("paper", { page: 1, view: "image" })).content[0].type,
    ).toBe("image");
    expect((await desk.call("paper", { page: 2 })).content[0].type).toBe(
      "image",
    );
    expect(await desk.call("paper", { page: 3 })).toHaveProperty(
      "isError",
      true,
    );
    expect(get).toHaveBeenCalledTimes(2);
    expect(() => nativePage(paper.pages[2])).toThrow();
  } finally {
    get.mockRestore();
  }
});
it("助教决定选项分栏，保留原顺序、原文与原有标记", async () => {
  const src = sheet(["原题含选择题和多个小问的合成化学试卷"]);
  let current = src;
  const desk = paperDesk(
    src,
    undefined,
    undefined,
    new Map(),
    async (s) => {
      current = s;
    },
    () => {},
  );
  await desk.call("paper", { page: 1 });
  const options = "A. 甲\nB. 乙\nC. 丙\nD. 丁";
  await desk.call("draft", {
    ...row(1, 1),
    stem: "选择合成示例。", options: options.split("\n"),
  });
  expect(current.questions[0].options).toEqual([
    "A. 甲",
    "B. 乙",
    "C. 丙",
    "D. 丁",
  ]);
  expect(current.questions[0].stemText).toBe("选择合成示例。");
  const stem = "（1）选择合成示例。\n" + options + "\n（2）写出理由。";
  await desk.call("draft", { ...row(2, 1), stem });
  expect(current.questions[1].stemText).toBe(stem);
});

it("轻量录入缺答案可检索，发现串题会请求复核，核实后保留疑点",async()=>{
 const {intakeCoverage}=await import("@/lib/question-bank/intake-coverage");
 let saved=sheet(["合成文字材料题干条件与选项一二三四。"]);
 const desk=paperDesk(saved,undefined,undefined,new Map(),async next=>{saved=next},()=>{});
 await desk.call("paper",{page:1});
 await desk.call("review",{expected:[1,2]});
 for (const no of [1,2]) {
   const payload={no,regions:[{page:1,top:50,bottom:200}],stem:"合成材料中的两种气体混合反应，根据实验现象计算摩尔质量。",brief:"根据气体混合物计算摩尔质量",keywords:["气体计算"]};
   const first=await desk.call("draft",payload);
   if(no===2){
     const part=first.content[0];
     if(!("text" in part))throw Error("missing receipt");
     const receipt=JSON.parse(part.text);
     expect(receipt).toMatchObject({received:true,warning:expect.stringContaining("同文")});
     await desk.call("draft",{...payload,revision:receipt.revision,issue:"原卷确有重印"});
   }
 }
 expect(desk.tools.map(t=>t.name)).not.toContain("catalog");
 expect(saved.intake?.briefs?.["1"].keywords).toEqual(["气体计算"]);
 expect(saved.intake?.solutions).toBeUndefined();
 expect(saved.questions.every(q=>!q.answerText)).toBe(true);
 expect(intakeCoverage(saved).repairs).toHaveLength(2);
});
