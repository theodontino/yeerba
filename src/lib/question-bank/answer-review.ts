import type { IntakeSolution } from "../contracts/question-intake";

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
