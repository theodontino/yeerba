import { it, expect, vi } from "vitest";
import sharp from "sharp";
import { paperDesk, nativePage } from "@/services/paper-desk";
import { simulateLegacyDirectory } from "./fixtures/legacy-directory-simulation";
import { runPaperSessions, type Session } from "@/services/paper-sessions";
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
const labels = { exam_pattern: ["合成题判断"] };
const signal = new AbortController().signal;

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
it("原件读目录、跨页题独立并行、答案另读，重开仅补缺项", async () => {
  let saved = sheet([
    "第1题，合成的题干开始。",
    "第1题续文和第2题。",
    "第3题合成题干内容。",
  ]);
  const key = sheet(["全卷印刷答案一甲二乙三丙。"]);
  const desk = () =>
    paperDesk(
      saved,
      key,
      "k1",
      new Map(),
      async (next) => {
        saved = structuredClone(next);
      },
      () => {},
    );
  const first = desk();
  let count = 0,
    peak = 0;
  await simulateLegacyDirectory(first, signal, async (s: Session) => {
    if (s.role === "catalog") {
      if (s.tools.some((t) => t.name === "key")) {
        expect(s.prompt).not.toContain("题干开始");
        await s.call("catalog", { pages: [{ page: 1, answers: [1, 2, 3] }] });
      } else
        await s.call("catalog", {
          pages: [
            { page: 1, questions: [1] },
            { page: 2, questions: [1, 2] },
            { page: 3, questions: [3] },
          ],
        });
    } else if (s.role === "reader") {
      count++;
      peak = Math.max(count, peak);
      expect(s.prompt).not.toContain("全卷印刷答案");
      const n = Number(s.prompt.match(/原题号 (\d+)/)?.[1]);
      if (n === 1) expect(s.prompt).toContain("续文");
      expect(await s.call("draft", row(77, 1))).toHaveProperty("isError", true);
      await new Promise((r) => setTimeout(r, 4));
      if (n !== 2) await s.call("draft", row(n, n));
      count--;
    } else {
      expect(s.prompt).toContain("全卷印刷答案");
      expect(
        await s.call("deliver", {
          items: [{ no: 3, printed: "甲", answerPage: 5, labels }],
        }),
      ).toHaveProperty("isError", true);
      await s.call("deliver", {
        items: [{ no: 1, printed: "甲", answerPage: 1, labels }],
      });
    }
  });
  expect(peak).toBe(2);
  expect(first.status().complete).toBe(false);
  expect(saved.questions.map((q) => q.questionNo)).toEqual(["1", "3"]);
  expect(saved.questions[0].answerText).toBe("甲");
  const kept = structuredClone(saved.questions[0]);
  const roles: string[] = [];
  const second = desk();
  await simulateLegacyDirectory(second, signal, async (s) => {
    roles.push(s.role);
    if (s.role === "reader") {
      expect(s.prompt).toContain("原题号 2");
      expect(s.prompt).not.toContain("合成的题干开始");
      await s.call("draft", row(2, 2));
    } else if (s.role === "editor") {
      expect(s.prompt).toContain("合成题判断");
      await s.call("deliver", {
        items: [
          { no: 2, labels },
          { no: 3, labels },
        ],
      });
    }
  });
  expect(roles).toEqual(["reader", "editor"]);
  expect(saved.questions[0]).toEqual(kept);
  expect(second.status().complete).toBe(true);
  expect(saved.questions[1].answerText).toBeNull();
  await simulateLegacyDirectory(desk(), signal, async () => {
    throw Error("不应重复运行");
  });
});
it("少交一页也不能算完整，下次只交缺页，旧标签保留", async () => {
  let saved = sheet(["合成卷第一页第一题完整文字", "第二页附录没有任何试题"]);
  const desk = () =>
    paperDesk(
      saved,
      undefined,
      undefined,
      new Map(),
      async (n) => {
        saved = n;
      },
      () => {},
    );
  const a = desk();
  await simulateLegacyDirectory(a, signal, async (s) => {
    if (s.role === "catalog")
      await s.call("catalog", { pages: [{ page: 1, questions: [1] }] });
    if (s.role === "reader") await s.call("draft", row(1, 1));
    if (s.role === "editor")
      await s.call("deliver", { items: [{ no: 1, labels }] });
  });
  expect(a.status().complete).toBe(false);
  const b = desk();
  await simulateLegacyDirectory(b, signal, async (s) => {
    expect(s.role).toBe("catalog");
    expect(s.prompt).not.toContain("合成卷第一页");
    await s.call("catalog", { pages: [{ page: 2, questions: [] }] });
  });
  expect(b.status().complete).toBe(true);
});

it("已确认的答案起始页优先，答案里重复出现的题号不能污染题面", async () => {
  let saved = sheet(["原题第一道文字材料及题干", "印刷答案专属内容，仅供标注"]);
  const desk = paperDesk(
    saved,
    undefined,
    undefined,
    new Map(),
    async (s) => {
      saved = s;
    },
    () => {},
    { answerStart: 2 },
  );
  await simulateLegacyDirectory(desk, signal, async (s) => {
    if (s.role === "catalog") {
      const p = s.prompt.includes("印刷答案专属内容") ? 2 : 1;
      await s.call("catalog", {
        pages: [{ page: p, questions: [1], answers: p === 2 ? [1] : [] }],
      });
    }
    if (s.role === "reader") {
      expect(s.prompt).not.toContain("印刷答案专属内容");
      expect(await s.call("paper", { page: 2 })).toHaveProperty(
        "isError",
        true,
      );
      await s.call("draft", row(1, 1));
    }
    if (s.role === "editor") {
      expect(s.prompt).toContain("印刷答案专属内容");
      await s.call("deliver", {
        items: [{ no: 1, printed: "合成答案", answerPage: 2, labels }],
      });
    }
  });
  expect(desk.status().complete).toBe(true);
  expect(saved.intake?.agentPaper?.catalog?.p2).toEqual({
    questions: [],
    answers: ["1"],
  });
  expect(saved.questions[0].answerText).toEqual("合成答案");
  expect(saved.questions[0].stemText).not.toContain("印刷答案");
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

it("无预设页序时，单独答案页上的重号不能让读题助手看见原解", async () => {
  const src = sheet(["合成题面与作答要求第1题", "合成参考答案，严禁当作题面"]);
  const desk = paperDesk(
    src,
    undefined,
    undefined,
    new Map(),
    async () => {},
    () => {},
  );
  await simulateLegacyDirectory(desk, signal, async (s) => {
    if (s.role === "catalog")
      await s.call("catalog", {
        pages: [
          { page: 1, questions: [1] },
          { page: 2, questions: [1], answers: [1] },
        ],
      });
    if (s.role === "reader") {
      expect(s.prompt).not.toContain("合成参考答案");
      expect(await s.call("paper", { page: 2, view: "text" })).toHaveProperty(
        "isError",
        true,
      );
      await s.call("draft", row(1, 1));
    }
    if (s.role === "editor") {
      expect(s.prompt).toContain("合成参考答案");
      await s.call("deliver", {
        items: [{ no: 1, labels, printed: "甲", answerPage: 2 }],
      });
    }
  });
  expect(desk.status().complete).toBe(true);
});

it("只有未开始生成的内存拒收才补发一次，已交题或有输出不重放", async () => {
  const { memoryAwareRunner } = await import("@/services/local-paper-agent");
  const request = { done: () => false } as Session;
  const start = vi
    .fn()
    .mockResolvedValueOnce("empty-prefill")
    .mockResolvedValueOnce("memory")
    .mockResolvedValueOnce("done");
  const schedule = memoryAwareRunner(start, signal, 1);
  await schedule(request);
  expect(start).toHaveBeenCalledTimes(2);
  await schedule({ ...request, done: () => true });
  expect(start).toHaveBeenCalledTimes(2);
  const partial = vi.fn().mockResolvedValue("memory");
  await memoryAwareRunner(partial, signal, 1)(request);
  expect(partial).toHaveBeenCalledTimes(1);
  const blocked = vi.fn().mockResolvedValue("empty-prefill");
  await memoryAwareRunner(blocked, signal, 1)(request);
  expect(blocked).toHaveBeenCalledTimes(2);
});

it("两卷共用两个读题名额，各自的草稿和确认进度相互独立", async () => {
  let inFlight = 0, peak = 0;
  const run = async (name: string) => {
    let current = sheet([name + "这是合成的两道选择题"]);
    const desk = paperDesk(current, undefined, undefined, new Map(), async n => { current = n; }, () => {});
    let owned = 0;
    await simulateLegacyDirectory(desk, signal, async s => {
      if (s.role === "catalog") {
        await s.call("catalog", { pages: [{page: 1, questions: [1, 2]}] });
      } else if (s.role === "reader") {
        expect(++owned).toBe(1);
        peak = Math.max(peak, ++inFlight);
        expect(s.prompt).toContain(name);
        const no = Number(s.prompt.match(/原题号 (\d+)/)?.[1]);
        await new Promise(resolve => setTimeout(resolve, 8));
        await s.call("draft", {...row(no, 1), stem: name + "合成题" + no});
        inFlight--;
        owned--;
      } else {
        await s.call("deliver", {items:[{no: 1, labels}, {no: 2, labels}]});
      }
    }, undefined, 1);
    expect(desk.status().complete).toBe(true);
    expect(current.questions.map(q=>q.stemText)).toEqual([name+"合成题1",name+"合成题2"]);
  };
  await Promise.all([run("示例甲卷"),run("示例乙卷")]);
  expect(peak).toBe(2);
});

it("漏字的空目录可用核过的页号补缺，保留跨页与已记录结果", async () => {
  let saved = sheet(["\0 合成测试的第一题题干。", "续文和下一题的题干。"]);
  const desk = (checkedNumbers?: string[][]) =>
    paperDesk(saved, undefined, undefined, new Map(), async (next) => {
      saved = structuredClone(next);
    }, () => {}, {checkedNumbers});
  const empty = desk();
  await simulateLegacyDirectory(empty, signal, async (s) => {
    expect(s.prompt).toContain("view=image");
    expect(s.prompt).not.toContain("\0");
    await s.call("catalog", {pages:[{page:1,questions:[]},{page:2,questions:[]}]});
  });
  expect(empty.plan().expected).toEqual([]);
  const repair = desk([["1"],["1","2"]]);
  const read: number[] = [];
  await simulateLegacyDirectory(repair, signal, async (s) => {
    expect(s.role).toBe("reader");
    const n = Number(s.prompt.match(/原题号 (\d+)/)?.[1]);
    if (n === 1) expect(s.prompt).toContain("续文");
    read.push(n);
  });
  expect(read.sort()).toEqual([1,2]);
  const again = desk([["8"],["9"]]);
  await again.recoverEmptyIndex();
  expect(again.plan().expected).toEqual(["1","2"]);
  expect(again.index(2,false)?.questions).toEqual(["1","2"]);
});

it("轻量录入缺答案可检索，发现串题会请求复核，核实后保留疑点",async()=>{
 const {intakeCoverage}=await import("@/lib/question-bank/intake-coverage");
 let saved=sheet(["合成文字材料题干条件与选项一二三四。"]);
 const desk=paperDesk(saved,undefined,undefined,new Map(),async next=>{saved=next},()=>{});
 const roles:string[]=[];
 await simulateLegacyDirectory(desk,signal,async s=>{
   roles.push(s.role);
   if(s.role==="catalog"){await s.call("catalog",{pages:[{page:1,questions:[1,2]}]});return}
   const no=Number(s.prompt.match(/原题号 (\d+)/)?.[1]);
   const payload={no,regions:[{page:1,top:50,bottom:200}],stem:"合成材料中的两种气体混合反应，根据实验现象计算摩尔质量。",brief:"根据气体混合物计算摩尔质量",keywords:["气体计算"]};
   const first=await s.call("draft",payload);
   if(no===2){
     const part=first.content[0];
     if(!("text" in part))throw Error("missing receipt");
     const receipt=JSON.parse(part.text);
     expect(receipt).toMatchObject({received:true,warning:expect.stringContaining("同文")});
     await s.call("draft",{...payload,revision:receipt.revision,issue:"原卷确有重印"});
   }
 },undefined,1);
 expect(roles).toEqual(["catalog","reader","reader"]);
 expect(saved.intake?.briefs?.["1"].keywords).toEqual(["气体计算"]);
 expect(saved.intake?.solutions).toBeUndefined();
 expect(saved.questions.every(q=>!q.answerText)).toBe(true);
 expect(intakeCoverage(saved).repairs).toHaveLength(2);
});

it("已停用的调度入口不启动任何模型", async () => {
  const start=vi.fn();
  await expect(runPaperSessions({},signal,start)).rejects.toMatchObject({status:403});
  expect(start).not.toHaveBeenCalled();
});
