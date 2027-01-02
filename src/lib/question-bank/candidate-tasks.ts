import type { IntakeLabel } from "@/lib/contracts/question-intake";
import type { ParsedQuestionCandidate } from "./paper-parser";
import { missingEquationGlyphs, partsOf, writingTask } from "./intake-analysis";
import { intakeTasks } from "./intake-tasks";
import { rankTask, searchFields, searchText as normalize, taskSearch } from "./task-search";
import { answerFlags, answerHint } from "./answer-review";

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
export function* candidateTasks(q: ParsedQuestionCandidate, context: Context, query = "", clauses = taskSearch(query)) {
  const key = normalize(query);
  const redox = /氧还|氧化还原/.test(key);
  const tasks = intakeTasks(q, true);
  if (!tasks.length && q.stemText.trim()) tasks.push({ref:"T1",part:"",text:q.stemText.trim()});
  const keys = partsOf(q.answerText ?? "");
  // Conditions and options are searchable, without turning them into a
  // request to write an equation or attributing them to another subpart.
  const brief=context.brief;
  const general = normalize([q.sharedStemText, tasks[0]?.part ? q.stemText.split(/[（(]\s*\d{1,2}\s*[）)]|[①-⑳]/u)[0] : ""].join(" "));
  const catalog = [brief?.text,...brief?.keywords??[],...context.catalogTerms??[],...q.options]
    .map(v=>normalize(v??""));
  // Some older materials have text not attached to a recognized part.
  // Keep it discoverable as a whole-question locator only. Never combine
  // two sibling asks into a multi-condition match.
  if (clauses.length === 1 && tasks[0]?.part && !/电极反应|缺项|配平|书写/.test(key))
    catalog.push(normalize(q.stemText));
  const heading = normalize(context.title ?? "");
  const candidates = [];
  for (const task of tasks) {
    const { part, ref } = task;
    const shared=task.id?normalize([q.sharedStemText,task.background].join(" ")):general;
    let kind = writingTask(task.text, (!part && q.options.length >= 2) || !!task.optionCount);
    const anchored = (label: IntakeLabel) =>
      label.part === part && !!label.evidence && task.text.includes(label.evidence.replace(/\u0000/g,"�"));
    const existing = context.labels.filter(anchored);
    const suggested = (context.suggested ?? []).filter(anchored);
    const terms = [...new Set([...existing, ...suggested].map((l) => l.tag))];
    const needsImage = missingEquationGlyphs(task.text);
    if (kind === "配平形式待核" && terms.includes("系数配平")) kind = "系数配平";
    const text = normalize([task.text, kind, ...terms].join(" "));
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
    if(task.incomplete)review.push("小问材料引用待核，保留整题");
    const withheld = context.solution?.withheld.includes(ref) ?? false;
    if (context.contentIssue) review.push(context.contentIssue);
    if (withheld) review.push("本问留空，请核对原题");
    else if (context.solution?.draft) review.push("本机有 AI 解答候选，未经教师核对");
    const qualityFlags = answerFlags(!q.answerText?.trim() && (!context.solution?.draft || withheld),
      true, Boolean(withheld || context.contentIssue || context.solution?.caution ||
        context.unresolved?.includes(ref) || needsImage || q.requiresManualCrop));
    const fields = searchFields(task.text, part ? [] : q.options);
    const scopedTags = q.outline?.optionNotes?.map(normalize)??[];
    const match = rankTask(clauses,{
      ...fields, kind:normalize(kind), shared, heading, catalog: [...catalog,...scopedTags], signal,
      verified:context.teacherLabels ? existing.map(l=>normalize(l.tag)) : [],
      proposed:(context.teacherLabels ? suggested : [...existing,...suggested]).map(l=>normalize(l.tag)),
      flags:[...qualityFlags.map(normalize),normalize("第"+q.questionNo+"题"),...(!q.answerText?["缺原答案"]:[]),...(context.solution?.draft?["有ai试解"]:[])],
    });
    if (!match) continue;
    const {direct,reasons,missed}=match;
    if (!direct) review.push("命中共用题干或整题信息，当前设问仅作定位");
    if (missed.length) review.push("未找到偏好依据："+missed.join("、"));
    if (fields.emptyChoices) review.push("选项冒号后疑似缺内容，请核对原图");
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
    candidates.push({
      score: match.score - (context.contentIssue || brief?.issue || q.requiresManualCrop || fields.emptyChoices ? 2 : 0),
      matchReasons:reasons,
      no: q.questionNo,
      part,
      ref,
      description:brief?.text,
      matchScope: direct ? "task" : "question",
      qualityFlags,
      kind: kind || undefined,
      quote: task.text,
      ...(task.id?{blockId:task.id,background:task.background,needsContextReview:task.incomplete}:{}),
      answer: direct ? answer || null : null,
      parentAnswer: direct ? parentAnswer : undefined,
      pages: q.wordLines ? undefined : [q.pageStart, q.pageEnd],
      wordLines: q.wordLines,
      answerPages: q.answerPages,
      review,
      terms: terms.slice(0, 8),
      proposedTerms: suggested.map((l) => l.tag).slice(0, 8),
      annotations: [
        ...existing.map((l) => ({ ...l, source: context.teacherLabels ? "teacher" : "rule" })),
        ...suggested.map((l) => ({ ...l, source: "proposal" })),
      ].map(({ source, dimension, tag, part, evidence }) => ({ source, dimension, tag, part, evidence })),
    });
  }
  const precise=candidates.filter(c=>c.matchScope==="task");
  yield* precise.length ? precise : candidates.slice(0,1);
}
