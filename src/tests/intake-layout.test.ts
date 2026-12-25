import { describe, it, expect } from "vitest";
import { intakeContentIssue, writingTask, partsOf } from "@/lib/question-bank/intake-analysis";
import { buildRegionsForLines, presplitBlock, sanitizeStudentAnswerLeak, type ParsedPageInfo } from "@/lib/question-bank/paper-parser";
import { parseWorksheet } from "@/lib/question-bank/worksheet";
import { assembleStructure } from "@/services/paper-structure";

function page(lines: string[]): ParsedPageInfo {
  return {
    pageNumber: 1,
    width: 720,
    height: 1024,
    hasText: true,
    diagramHints: [],
    textLines: lines.map((text, i) => ({ text, page: 1, x: 52, y: 22 + i * 30, width: 400, height: 15 })),
  };
}
describe("从原卷恢复大题和作答要求", () => {
  it("跨页的页首图随题带入，单页新题和页脚不受影响", () => {
    const p = page(["合成题如图"]);
    const next = page(["图中代号表示什么？", "第二题"]);
    next.pageNumber = 2;
    next.textLines.forEach(line => { line.page = 2; line.y += 280; });
    next.diagramHints = [28, 880].map(y => ({ page: 2, label: "picture", rect: { page: 2, x: 78, y, w: 500, h: 120 } }));
    const [a,b] = next.textLines;
    const cross = buildRegionsForLines([p.textLines[0],a], [p,next])[1];
    expect(cross.y).toBeLessThanOrEqual(28);
    expect(cross.x + cross.w).toBeGreaterThanOrEqual(578);
    expect(cross.y + cross.h).toBeLessThan(880);
    expect(buildRegionsForLines([a], [next])[0].y).toBeGreaterThan(200);
    expect(buildRegionsForLines([p.textLines[0],b], [p,next])[1].y).toBeGreaterThan(200);
  });
  const left = ["一、填空题", "\0", "合成第一问。", "\0", "合成第二问。", "答案解析", "一、填空题"];
  const right = ["\0", "答案", "甲", "解析", "合成理由甲", "\0", "答案", "乙", "解析", "合成理由乙"];
  const parse = (key: string[]) =>
    parseWorksheet([page([...left, ...key])], sanitizeStudentAnswerLeak, presplitBlock);
  it("题号字形不可读时必须有结构一致的答案区，错位时不借用邻题答案", () => {
    const qs = parse(right)?.questions;
    expect(qs?.map((q) => [q.numberByOrder, q.stemText, q.answerText])).toEqual([
      [true, "合成第一问。", "甲"],
      [true, "合成第二问。", "乙"],
    ]);
    expect(parse(right.slice(0, 5))).toBeNull();
    expect(parse(right.map((l, i) => (i === 5 ? "\0\0" : l)))).toBeNull();
  });
  it("同页原有填答字母不混入文字和可直接使用的题图", () => {
    const lines = page(["1.下列合理的是( B)", "A. 甲", "B. 乙", "C. 丙", "D. 丁"]);
    const qs = assembleStructure(
      {
        version: 1,
        pages: [lines],
        pageRasterAssetIds: [],
        embeddedImageAssetMap: {},
        questions: [],
        needsManualRegion: false,
        manualRegionReason: null,
      },
      { kind: "practice", items: [["1", 1, 5, 0, 0, 0, 0, 0, 0]] },
    );
    expect(qs[0]).toMatchObject({ answerText: "B", requiresManualCrop: true });
    expect(qs[0].stemText).not.toContain("B");
    expect(presplitBlock("对照装置(A)说明理由。\nA. 甲\nB. 乙").answerText).toBeNull();
    expect(intakeContentIssue({ stemText: "下列合理的是( B)", options: ["A.甲", "B.乙"] })).toContain("已填答案");
  });
  it("将供选择的陈述留在父问，保留下一问的独立子问号", () => {
    const res = partsOf(
      "（1）哪项符合条件（填序号）。\n①甲不变\n②乙不变\n（2）另一反应。\n①写出离子方程式。\n②说明原因。",
    );
    expect(res.map((p) => p.part)).toEqual(["（1）", "（2）", "（2）①", "（2）②"]);
    expect(res[0].text).toContain("②乙不变");
  });
  it.each([
    ["MnO₄⁻ + Fe²⁺ + □ → Mn²⁺ + Fe³⁺ + □，补全并配平。", "缺项配平"],
    ["请补齐系数：□H₂ + □O₂ → □H₂O。", "系数配平"],
    ["给出反应条件，写出离子方程式。", "根据反应条件写离子方程式"],
    ["阴极的电极反应式为____。", "电极反应式书写"],
    ["关于下列化学方程式的判断正确的是", "选择或判断"],
    ["已知 pH=7，计算浓度。", ""],
  ])("只依据本小问判定 %s", (ask, kind) => expect(writingTask(ask)).toBe(kind));
});

it("文字层缺少微粒时留给本机原图判断，不从横线推断缺项", () => {
  expect(writingTask("给定条件，配平该化学方程式：\n___ + ___ = ___ + ___")).toBe("配平形式待核");
  expect(writingTask("反应原理为：A+B=C+D（未\n配平）。请写出计算过程。")).toBe("");
});

it("跨页重复标题可以续题，标题冲突时保留原文并指出位置",()=>{
 const stemText="【练习3-2】合成材料\n【练习3-2】继续作答";
 expect(intakeContentIssue({stemText,options:[]})).toBeUndefined();
 expect(intakeContentIssue({stemText:stemText+"\n练习3-3：下一问",options:[]})).toContain("练习3-2、练习3-3");
});
