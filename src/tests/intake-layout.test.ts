import { describe, it, expect } from "vitest";
import { intakeContentIssue, writingTask, partsOf } from "@/lib/question-bank/intake-analysis";
describe("从原卷恢复大题和作答要求", () => {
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
