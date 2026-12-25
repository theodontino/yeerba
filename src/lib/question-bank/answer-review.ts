import type { IntakeSolution } from "../contracts/question-intake";
import type { ParsedQuestionCandidate } from "./paper-parser";
import type { IntakeTask } from "./intake-tasks";
import { likelyFigure, missingEquationGlyphs } from "./intake-analysis";

// These rules apply to generating an answer, never to finding a question.
// A diagram on a multi-part question must not silence independent text questions.
export function holdReason(q: ParsedQuestionCandidate, task: IntakeTask) {
  const ask = task.text.replace(/\s+/g, "");
  if (q.requiresManualCrop) return "题面范围待重划";
  if (missingEquationGlyphs(ask) || /\[(?:UNRECOVERABLE_)?FORMULA\]/i.test(ask)) return "反应式或符号缺失";
  if (/缺[失少]?图|图[片像]?缺[失少]|图待补/.test(ask)) return "所需配图缺失";
  if (!likelyFigure(q)) return;
  if (/(?:实验|仪器|滴定|读数)操作.{0,10}(?:正确|规范|错误)|(?:图示|下列).{0,12}操作.{0,6}(?:正确|规范|错误)/.test(ask))
    return "操作图需核对手势、视线或仪器连接";
  if (/晶胞|晶格|掺[入杂]|占位|晶体结构|区域[A-Z].{0,16}离子/.test(ask))
    return "晶体图需核对图例和占位";
  if (/衍射|谱图|谱峰/.test(ask)) return "需按原图核对谱峰归属";
  if (/图[甲乙丙丁戊\d]|图示|图中|曲线/.test(ask) && /转化率|选择性|读数|纵轴|坐标|拐点|曲线|图示综合/.test(ask))
    return "需核对图轴、读数及条件";
  if (/同分异构体|结构简式|合成路线流程图/.test(ask)) return "需核对结构图中的连接和取代位置";
}

export function answerFlags(missing: boolean, review: boolean, unreliable: boolean) {
  return [
    ...(missing ? ["答案暂缺"] : []),
    ...(unreliable ? ["目前仍不可靠"] : []),
    ...(review || missing || unreliable ? ["需要复核"] : []),
  ];
}

// Draft prose stays on the teacher's machine. These states may accompany a shared hit.
export function answerHint(solution?: Pick<IntakeSolution, "draft" | "held">) {
  if (!solution) return;
  return {
    draft: !!solution.draft,
    caution: !!solution.draft?.caution,
    withheld: solution.held?.map(h => h.ref) ?? [],
  };
}
