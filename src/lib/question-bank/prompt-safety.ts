import { optionIssues } from "./prompt-layout";
import { unsafeStudentText } from "./student-answer-markers";

// Narrow, structural evidence. A request to "explain an answer" and the word
// "解析" inside a normal sentence are not evidence that a key has been printed.
export function exposedSolution(text: string) {
  return unsafeStudentText(text) ||
    /(?:姓名|学号)[ \t]*[:：][ \t]*(?:[\p{Script=Han}]{2,}|[A-Za-z0-9]{2,})|〔身份栏已隐藏〕/u.test(text) ||
    /(?:^|\n)\s*(?:【\s*)?(?:参考答案(?:及评分标准|与解析)?|答案解析|答案|解析|详解)(?:\s*】)?\s*(?:[:：]|\n|$)/u.test(text) ||
    /(?:^|\n)[^\n]{0,40}(?:试卷|考试|化学)\s*参考答案(?:及评分标准|与解析)?(?:\s|$)/u.test(text) ||
    /(?:^|[。；，\n])\s*故选(?:择)?\s*[A-H](?:\s*[、,，]\s*[A-H])*\s*[。；.;]?\s*$/u.test(text) ||
    /(?:^|\n)\s*[A-D]{1,4}\s*\n\s*(?:解析|详解)(?:\s|$)/u.test(text);
}

// Check only fields that are shown to the student, including headings.
export function privateItemText(item: { section:string; title:string; stem:string; options:string[] }) {
  return exposedSolution([item.section,item.title,item.stem,...item.options].join("\n"));
}

export function promptConcerns(stem: string, options: string[]) {
  const issues = optionIssues(options);
  const text = [stem, ...options].join("\n");
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (exposedSolution(text)) blockers.push("unsafe_student_text");
  if (issues.empty.length) blockers.push("empty_option");
  if (/〔识别截断[^〕]*〕|\\chemfig\s*\{|[_^]\{[ \t]*\}/u.test(text)) warnings.push("check_notation");
  // Each explicit sub-question may have its own set of A, B, C, D.
  const repeated = stem.split(/^[ \t]*[（(]\d{1,3}[)）]/mu).some(part => {
    const labels = Array.from(part.matchAll(/^[ \t]*([A-Z])[.．)）][ \t]*\S/gmu), m => m[1]);
    return new Set(labels).size < labels.length;
  });
  if (issues.checkLayout || repeated)
    warnings.push("option_layout");
  // A pasted block may be an intended multi-part exercise. Flag the boundary,
  // never split, join or renumber it on the teacher's behalf.
  const starts = text.match(/^[ \t]*\d{1,3}[．、.](?!\d)\s*\S/gmu) ?? [];
  if (starts.length >= 3 || options.length > 10 || /^(?:考生须知|注意事项|作答选择题)[^\n]{0,160}答题卡/u.test(stem))
    warnings.push("check_question_boundaries");
  if (/([\u3400-\u9fff]{2,10})(?:\s*\1){9,}/u.test(text)) warnings.push("repeated_text");
  if (/\[(?:缺图|题干待核|配图待补|图缺失|OCR待补|待识别)\]/.test(text)) blockers.push("missing_diagram_asset");
  return { blockers, warnings, empty: issues.empty };
}
