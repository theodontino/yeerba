import { describe, it, expect } from "vitest";
import { explicitAliases, intakeAliases, termKey, vocabularyFor } from "@/lib/question-bank/annotation-terms";
import { intakeTasks, parseTaskAnnotations } from "@/lib/question-bank/intake-tasks";
import { hasReactionSkeleton, initialNote } from "@/lib/question-bank/intake-analysis";
import { filterIntakeLabels, intakeBlock } from "@/services/question-intake";
import type { IntakeRow } from "@/lib/contracts/question-intake";
import type { ParsedQuestionCandidate } from "@/lib/question-bank/paper-parser";

const marks = (stemText: string) =>
  initialNote({ stemText, options: [] } as unknown as ParsedQuestionCandidate, new Map()).labels;

describe("按真实作答位置标注", () => {
  it("首版词表只在同维度归并，保护教师用词和歧义",()=>{
    const d="exam_pattern";
    const terms=[
      {dimension:d,tag:"说法正误辨析",aliases:["命题正误判断"]},
      {dimension:d,tag:"我的判断",aliases:["命题正误判断","选项正误判断"]},
    ];
    const aliases=intakeAliases(terms);
    expect(aliases.get(termKey(d,"选项正误辨析"))).toBe("我的判断");
    expect(aliases.has(termKey(d,"命题正误判断"))).toBe(false);
    expect(aliases.has(termKey(d,"说法正误辨析"))).toBe(false);
    expect(aliases.has(termKey("capability","选项正误辨析"))).toBe(false);
    const vocab=vocabularyFor("反应物和离子方程式",[],intakeAliases([]));
    expect(vocab.base.exam_pattern).toContain("离子方程式正误判断");
    expect(vocab.patterns.map(t=>t[0])).toContain("根据反应条件写离子方程式");
  });
  it("候选标签按引用定位，程序不据化学关键词代替教师否决", () => {
    const stemText =
      "（1）MnO₄⁻ + Fe²⁺ + □ → Mn²⁺ + Fe³⁺ + □。" +
      "原文条件".repeat(88) +
      "请配平。\n（2）按现象写出离子方程式。\n（3）写出阴极反应式。";
    const q = { stemText, options: [], answerText: "H₂ + Cl₂ = 2HCl" } as unknown as ParsedQuestionCandidate;
    const tasks = intakeTasks(q);
    expect(tasks[0].text).not.toContain("MnO");
    const items = tasks.map((t) => ({
      ref: t.ref,
      labels: { exam_pattern: ["补足缺失微粒"], solution_method: ["按介质补氢氧"] },
    }));
    const result = parseTaskAnnotations(JSON.stringify({ items }), tasks);
    const aliases = new Map([[termKey("exam_pattern", "缺项配平"), "补足缺失微粒"]]);
    const row = { note: { labels: [] } } as unknown as IntakeRow;
    const check = filterIntakeLabels(q, row, result, aliases, () => {}, undefined);
    expect(check.labels.filter((t) => t.dimension === "exam_pattern").map((t) => t.part)).toEqual(["（1）","（2）","（3）"]);
    expect(check.labels.filter((t) => t.dimension === "solution_method")).toHaveLength(3);
    expect([...check.pending]).toEqual([]);
    expect(hasReactionSkeleton("只填系数 H₂ + O₂ → H₂O")).toBe(false);
    expect(hasReactionSkeleton("写出电极反应式，已知 Zn → Zn²⁺ + 2e⁻")).toBe(false);
    expect(hasReactionSkeleton("从头写出方程式______2H₂+O₂=2H₂O")).toBe(false);
  });

  it("重复交回同个引用的互相矛盾结果，留待核对，不影响其余小问", () => {
    const tasks = intakeTasks({ stemText: "（1）写反应式。\n（2）指出产物。", options: [] });
    const items = [
      { ref: "T1", labels: { exam_pattern: ["系数配平"] } },
      { ref: "T1", labels: { exam_pattern: ["缺项配平"] } },
      { ref: "T2", labels: { response_format: ["物质名称"] } },
    ];
    const reply = parseTaskAnnotations(JSON.stringify({ items }), tasks);
    expect(reply.uncertainFields).toEqual(["T1"]);
    expect(reply.annotations.map((a) => a.taskRef)).toEqual(["T2"]);
  });

  it("不把选择题的已知实验、反应序号当成学生要交的三个答案", () => {
    const stemText = "已知以下三个实验：①实验甲。\n②实验乙。\n③实验丙。下列判断正确的是";
    expect(intakeTasks({ stemText, options: ["甲", "乙"] })).toEqual([
      { part: "", ref: "T1", text: stemText },
    ]);
    expect(
      intakeTasks({ stemText: "①写出名称____。\n②计算质量____。", options: [] }).map((t) => t.part),
    ).toEqual(["①", "②"]);
  });
  it("保留父问上下文、子问编号、同号多项任务与跳号", () => {
    const stemText =
      "（1）某流程如图：①写出离子方程式____。\n②指出氧化剂____。\n（4）写出化学方程式____，并比较两者的氧化性。";
    const tasks = intakeTasks({ stemText, options: [] });
    expect(tasks.map((t) => t.part)).toEqual(["（1）①", "（1）②", "（4）", "（4）"]);
    expect(tasks.every((t) => stemText.includes(t.text))).toBe(true);
    const output = parseTaskAnnotations(
      JSON.stringify({
        items: [
          { ref: "T3", labels: { response_format: ["化学方程式"] } },
          { ref: "T4", labels: { exam_pattern: ["氧化性还原性比较"] } },
          { ref: "T5", labels: { knowledge_point: ["虚构"] } },
        ],
        unresolved: ["T2"],
      }),
      tasks,
    );
    expect(output.annotations.map((a) => a.targetPart)).toEqual(["（4）", "（4）"]);
    expect(output.annotations[0].evidence).not.toContain("比较");
    expect(output.annotations[1].evidence).toContain("比较");
    expect(output.rejectedReasons).toContain("unknown_task");
    expect(output.evidenceGaps).toEqual(["T1"]);
    expect(output.uncertainFields).toEqual(["T2"]);
  });
  it("不采纳未知维度、代签或模型提供的伪造引文", () => {
    const tasks = intakeTasks({ stemText: "求转移电子数。", options: [] });
    const r = parseTaskAnnotations(
      JSON.stringify({
        items: [
          {
            ref: "T1",
            targetPart: "②",
            evidence: "其他题面",
            labels: {
              knowledge_point: ["氧化还原反应"],
              exam_pattern: "随意文字",
              prerequisite_check: ["checked_none"],
              response_format: ["", 15],
            },
          },
        ],
      }),
      tasks,
    );
    expect(r.annotations).toMatchObject([{ evidence: "求转移电子数。", targetPart: null }]);
    expect(r.rejectedReasons).toEqual(["invalid_tags", "invalid_dimension", "invalid_tag", "invalid_tag"]);
    expect(parseTaskAnnotations("bad", tasks).rejectedReasons).toEqual(["invalid_response"]);
  });
  it("同一引用允许多个待核考法，不用词表代替判断", () => {
    const tasks = intakeTasks({ stemText: "配平反应。", options: [] });
    const output = parseTaskAnnotations(
      JSON.stringify({
        items: [
          {
            ref: "T1",
            labels: {
              exam_pattern: ["缺项配平", "给定微粒归位配平"],
              response_format: ["离子方程式"],
            },
          },
        ],
      }),
      tasks,
    );
    expect(output.annotations.map((t) => t.tag)).toEqual(["缺项配平", "给定微粒归位配平", "离子方程式"]);
    expect(output.rejectedReasons).toEqual([]);
  });
  it("背景提到氧化剂不自动判为设问，补齐系数不算补物种", () => {
    const choice = initialNote({
      stemText: "已知甲 + 乙 → 丙（未配平），下列说法正确的是",
      options: ["甲", "乙"],
    } as unknown as ParsedQuestionCandidate, new Map());
    expect(choice.labels.some(label => label.tag.includes("配平"))).toBe(false);
    expect(marks("离子方程式为 MnO₄⁻ + Fe²⁺ + □ → Mn²⁺ + Fe³⁺ + □。").map((m) => m.tag))
      .not.toContain("根据反应条件写离子方程式");
    expect(marks("已知甲是一种氧化剂，写出反应的离子方程式。").map((m) => m.tag)).not.toContain(
      "氧化剂与还原剂判断",
    );
    expect(marks("给定所有物质，补齐系数完成化学方程式。").map((m) => m.tag)).not.toContain("缺项配平");
    expect(marks("指出反应中的氧化剂____。").map((m) => m.tag)).toContain("氧化剂与还原剂判断");
  });
});

it("教师词优先，区分别名、同名跨维度、冲突词和历史纠正", () => {
  const terms = [
    {
      dimension: "exam_pattern",
      tag: "补足缺失微粒",
      aliases: ["缺项配平", "共用名"],
      correctedFrom: ["旧判断"],
      definition: "需补物种",
    },
    { dimension: "exam_pattern", tag: "别的考法", aliases: ["共用名"], correctedFrom: [], definition: "" },
    { dimension: "capability", tag: "配平能力", aliases: ["共用名"], correctedFrom: [], definition: "" },
  ];
  const aliases = explicitAliases(terms);
  expect(aliases.get(termKey("exam_pattern", "缺项配平"))).toBe("补足缺失微粒");
  expect(aliases.has(termKey("exam_pattern", "旧判断"))).toBe(false);
  expect(aliases.has(termKey("exam_pattern", "共用名"))).toBe(false);
  expect(aliases.get(termKey("capability", "共用名"))).toBe("配平能力");
  const vocabulary = vocabularyFor("旧判断，配平方程式", terms, aliases);
  expect(vocabulary.teacher[0][1]).toBe("补足缺失微粒");
  expect(vocabulary.patterns.map(([name]) => name)).toContain("补足缺失微粒");
});

it("本机可以给题面存疑的转录提建议，仍保护隐私和教师手改", () => {
  const q = {stemText:"填空_____2H2+O2=2H2O",options:[]} as unknown as ParsedQuestionCandidate;
  const row = {note:{excluded:false},gaps:[]} as unknown as IntakeRow;
  expect(intakeBlock({...q,stemText:'比较大小，甲_____B（选“>”或“=”）。'},row)).toBeUndefined();
  expect(intakeBlock(q, row)).toContain("作答横线");
  expect(intakeBlock(q, row, "local")).toBeUndefined();
  expect(intakeBlock(q, {...row, hasEdits:true}, "local")).toContain("手工标注");
  expect(intakeBlock({...q, hasLeakMarkers:true}, row, "local")).toContain("个人信息");
});
