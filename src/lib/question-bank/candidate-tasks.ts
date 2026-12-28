import type { IntakeLabel } from "@/lib/contracts/question-intake";
import type { ParsedQuestionCandidate } from "./paper-parser";
import { missingEquationGlyphs, partsOf, writingTask } from "./intake-analysis";
import { intakeTasks } from "./intake-tasks";
import { answerFlags, answerHint } from "./answer-review";

const normalize = (s: string) => s.normalize("NFKC").replace(/\s/g, "").toLowerCase();
// Only normalize parentheses here. NFKC would turn ① into 1 and lose the subpart boundary.
const samePart = (s: string) => s.replace(/（/g, "(").replace(/）/g, ")").replace(/\s/g, "");
type Context = {
  labels: IntakeLabel[];
  catalogTerms?: string[];
  brief?:{text:string;keywords:string[];issue?:string};
  title?:string;
  suggested?: IntakeLabel[];
  hasImages: boolean;
  teacherLabels?: boolean;
  unresolved?: string[];
  solution?: ReturnType<typeof answerHint>;
  contentIssue?: string;
};

// Search and inspect use the same evidence. An inferred label is not evidence
// that a student was asked to write an equation, even if an option contains it.
export function* candidateTasks(q: ParsedQuestionCandidate, context: Context, query = "") {
  const key = normalize(query);
  const redox = /氧还|氧化还原/.test(key);
  const writing = /书写|写式|陌生氧还/.test(key);
  const tasks = intakeTasks(q, true);
  if (!tasks.length && q.stemText.trim()) tasks.push({ref:"T1",part:"",text:q.stemText.trim()});
  const keys = partsOf(q.answerText ?? "");
  // Conditions and options are searchable, without turning them into a
  // request to write an equation or attributing them to another subpart.
  const brief=context.brief;
  const catalogMatch = !!key && [context.title,brief?.text,...brief?.keywords??[], ...context.catalogTerms??[]].some(t=>t && normalize(t).includes(key));
  const inQuestion = catalogMatch || !!key && !redox && !writing && !/缺项|系数配平|电极反应/.test(key) &&
    (key === normalize("第" + q.questionNo + "题") ||
      [q.sharedStemText, q.stemText, ...q.options].some(s => s && normalize(s).includes(key)));
  const partMatched = tasks.some(t => normalize(t.text).includes(key));
  let returnedContext = false;
  for (const task of tasks) {
    const { part, ref } = task;
    let kind = writingTask(task.text, !part && q.options.length >= 2);
    const anchored = (label: IntakeLabel) =>
      label.part === part && !!label.evidence && task.text.includes(label.evidence);
    const existing = context.labels.filter(anchored);
    const suggested = (context.suggested ?? []).filter(anchored);
    const terms = [...new Set([...existing, ...suggested].map((l) => l.tag))];
    const needsImage = missingEquationGlyphs(task.text);
    if (kind === "配平形式待核" && terms.includes("系数配平")) kind = "系数配平";
    const text = normalize([task.text, kind, ...terms].join(" "));
    const tagged = terms.some(t => normalize(t).includes(key));
    if (!tagged && !catalogMatch) {
      if (writing && (!kind || kind === "选择或判断")) continue;
      if (key.includes("缺项") && kind !== "缺项配平") continue;
      if (key.includes("系数配平") && kind !== "系数配平") continue;
      if (key.includes("电极反应") && kind !== "电极反应式书写") continue;
      if (key.includes("离子方程式") && writing && kind !== "根据反应条件写离子方程式") continue;
    }
    const signal = /氧化|还原|变价|转移电子|得失电子|化合价|电极|电解/.test(text);
    const answers = keys.filter((p) => samePart(p.part) === samePart(part));
    const parent = part.replace(/[①-⑳]$/, "");
    const grouped = parent && parent !== part ? keys.filter((p) => samePart(p.part) === samePart(parent)) : [];
    const sole = tasks.filter((t) => t.part === part).length === 1;
    const answer =
      !part && tasks.length === 1 && !keys.length
        ? q.answerText
        : part && sole && answers.length === 1
          ? answers[0].text
          : null;
    const parentAnswer = !answer && grouped.length === 1 ? { part: parent, text: grouped[0].text } : undefined;
    const review: string[] = [];
    if(brief?.issue)review.push(brief.issue);
    const withheld = context.solution?.withheld.includes(ref) ?? false;
    if (context.contentIssue) review.push(context.contentIssue);
    if (withheld) review.push("本问留空，请核对原题");
    else if (context.solution?.draft) review.push("本机有 AI 解答候选，未经教师核对");
    const qualityFlags = answerFlags(!q.answerText?.trim() && (!context.solution?.draft || withheld),
      true, Boolean(withheld || context.contentIssue || context.solution?.caution ||
        context.unresolved?.includes(ref) || needsImage || q.requiresManualCrop));
    const direct = redox ? signal || writing : text.includes(key) || qualityFlags.includes(key) ||
      (key==="缺原答案" && !q.answerText) || (key==="有ai试解" && context.solution?.draft) ||
      ["方程式书写", "书写", "离子方程式书写"].includes(key);
    if (!direct && (!inQuestion || partMatched || returnedContext)) continue;
    if (!direct) {
      returnedContext = true;
      review.push(catalogMatch?"命中来源或整题标签，当前设问仅作定位":"命中整题题面或选项，当前设问仅作定位");
    }
    if (needsImage) review.push("原文可能漏了反应物或生成物，请核原图");
    if (!q.answerText) review.push("缺原答案");
    else if (parentAnswer) review.push("原卷合列答案，请核对小问位置");
    else if (!answer) review.push("需从大题核对答案位置");
    if (context.hasImages) review.push("原题带图，核对本问是否依赖配图");
    if (q.requiresManualCrop) review.push("需核对题图范围");
    if (q.numberByOrder) review.push("题号按两区顺序恢复");
    if (context.unresolved?.includes(ref)) review.push("本问预标注未完成");
    if (redox && !signal) review.push("是否变价待核");
    if (/陌生/.test(key)) review.push("是否课本已学反应待核");
    yield {
      no: q.questionNo,
      part,
      ref,
      description:brief?.text,
      matchScope: direct ? "task" : "question",
      qualityFlags,
      kind: kind || undefined,
      quote: task.text,
      answer: direct ? answer || null : null,
      parentAnswer: direct ? parentAnswer : undefined,
      pages: [q.pageStart, q.pageEnd],
      answerPages: q.answerPages,
      review,
      terms: terms.slice(0, 8),
      proposedTerms: suggested.map((l) => l.tag).slice(0, 8),
      annotations: [
        ...existing.map((l) => ({ ...l, source: context.teacherLabels ? "teacher" : "rule" })),
        ...suggested.map((l) => ({ ...l, source: "proposal" })),
      ].map(({ source, dimension, tag, part, evidence }) => ({ source, dimension, tag, part, evidence })),
    };
  }
}
