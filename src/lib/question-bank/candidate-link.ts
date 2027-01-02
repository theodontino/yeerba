import { sharedTaskTarget, type SharedTaskTarget } from "@/lib/contracts/material-review";
import { intakeTasks } from "./intake-tasks";

// No question or answer content in the URL. A reference is a locator, never an access grant.
export function candidatePath(target: SharedTaskTarget) {
  const params = new URLSearchParams({
    view: "maintenance",
    tab: "materials",
    material: target.materialId,
    checkNo: target.no,
    checkPart: target.part,
    checkRef: target.ref,
    checkVersion: target.revision,
  });
  return "/questions/library?" + params.toString();
}

export function linkedTask(params: URLSearchParams) {
  const value = sharedTaskTarget.safeParse({
    materialId: params.get("material"),
    revision: params.get("checkVersion"),
    no: params.get("checkNo"),
    part: params.get("checkPart"),
    ref: params.get("checkRef"),
  });
  return value.success ? value.data : undefined;
}

export function locateTask(
  target: SharedTaskTarget,
  materialId: string,
  revision: string,
  questions: Array<{ questionNo: string; stemText: string; options: string[] }>,
) {
  if (target.materialId !== materialId || target.revision !== revision) return;
  const question = questions.find((q) => q.questionNo === target.no);
  if (!question) return;
  const task = intakeTasks(question, true).find((t) => t.ref === target.ref && t.part === target.part);
  if (task) return { no: question.questionNo, quote: task.text };
}

// A repeated request such as “写出离子方程式” may occur in several
// subparts. Walk the source in task order instead of picking its first copy.
export function taskOffset(stemText: string, options: string[], ref: string, quote: string, outline?:import("./prompt-outline").Outline) {
  let cursor = 0;
  for (const task of intakeTasks({ stemText, options, outline }, true)) {
    const i = stemText.indexOf(task.text, cursor);
    if (i < 0) return -1;
    if (task.ref === ref) return task.text.startsWith(quote) ? i : -1;
    cursor = i + task.text.length;
  }
  return -1;
}
