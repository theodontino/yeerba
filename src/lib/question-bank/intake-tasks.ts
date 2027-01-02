import {namedAsks} from "./prompt-outline";
import { answerSections } from "./intake-analysis";
import { dimensions } from "../contracts/question-network";
import { stripMarkdownJsonFence, type AnnotationValidationResult } from "./annotation-validator";
import type { ParsedQuestionCandidate } from "./paper-parser";

export type IntakeTask = { ref: string; part: string; text: string; id?:string; excerpt?:string; background?:string; incomplete?:boolean; optionCount?:number };

// References live only for this request. Two outputs of the same numbered
// part retain that number; each gets its own original passage as evidence.
export function intakeTasks(
  q: Pick<ParsedQuestionCandidate, "stemText" | "options" | "outline">,
  fullEvidence = false,
): IntakeTask[] {
  const named=namedAsks(q);
  if(named.length)return named.map((v,i)=>fullEvidence ? {...v,ref:"T"+(i+1)} :
    {ref:"T"+(i+1),id:v.id,part:v.part,text:v.text.slice(-300),incomplete:v.incomplete});
  const tasks: IntakeTask[] = [];
  for (const { part, text } of answerSections(q)) {
    const clauses = text.split(
      /(?<=[。？！；;，,])(?=\s*(?:并|再|同时|然后|另)?(?:写出|指出|说明|比较|判断|推测|猜测|计算|解释|给出|画出|标出|提出|填入|回答|[^。，；！？\n]{1,25}(?:为|是|填|氧化性|还原性)\s*_{2,}))/u,
    );
    const asks: string[] = [];
    let buffer = "";
    // Split only at an explicit request after another answer, not at a
    // comma in conditions or a list of reactants.
    for (const clause of clauses) {
      if (
        /_{2,}|[？?]|(?:写出|说明|比较|判断|计算|解释|标出|提出)[^。；，]*[。；，,;]$/.test(
          buffer.trimEnd(),
        ) &&
        !(q.options.length && !part)
      ) {
        asks.push(buffer);
        buffer = "";
      }
      buffer += clause;
    }
    if (buffer.trim()) asks.push(buffer);
    for (const ask of asks) {
      // Quote from the actual source, preserving OCR typography and whitespace.
      const source = ask.trim();
      if (!source) continue;
      tasks.push({ ref: "T" + (tasks.length + 1), part, text: fullEvidence ? source : source.slice(-300) });
    }
  }
  return tasks;
}

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function parseTaskAnnotations(raw: string, tasks: IntakeTask[]): AnnotationValidationResult {
  const result: AnnotationValidationResult = {
    ok: false,
    annotations: [],
    rejectedReasons: [],
    uncertainFields: [],
    evidenceGaps: [],
  };
  let value: unknown;
  try {
    value = JSON.parse(stripMarkdownJsonFence(raw));
  } catch {
    value = null;
  }
  if (!record(value) || !Array.isArray(value.items)) {
    result.rejectedReasons.push("invalid_response");
    return result;
  }
  const allowed = new Map(tasks.map((t) => [t.ref, t]));
  const unresolved = new Set(Array.isArray(value.unresolved) ? value.unresolved : []);
  const submitted = new Set<string>();
  for (const item of value.items) {
    if (!record(item) || typeof item.ref !== "string" || !allowed.has(item.ref)) continue;
    if (submitted.has(item.ref)) {
      unresolved.add(item.ref);
      result.rejectedReasons.push("duplicate_task");
    }
    submitted.add(item.ref);
  }
  const seen = new Set<string>();
  for (const item of value.items) {
    const task = record(item) && typeof item.ref === "string" && allowed.get(item.ref);
    if (!task || !record(item) || !record(item.labels)) {
      result.rejectedReasons.push("unknown_task");
      continue;
    }
    if (unresolved.has(task.ref)) continue;
    const seenBefore = result.annotations.length;
    for (const [dimension, tags] of Object.entries(item.labels)) {
      if (!Object.hasOwn(dimensions, dimension)) {
        result.rejectedReasons.push("invalid_dimension");
        continue;
      }
      if (!Array.isArray(tags)) {
        result.rejectedReasons.push("invalid_tags");
        continue;
      }
      for (const tag of tags) {
        if (typeof tag !== "string" || !tag.trim() || tag.trim().length > 120 || /[\r\n]/.test(tag)) {
          result.rejectedReasons.push("invalid_tag");
          continue;
        }
        result.annotations.push({
          taskRef: task.ref,
          dimension,
          tag: tag.trim(),
          description: null,
          targetPart: task.part || null,
          evidence: task.text,
        });
      }
    }
    if (result.annotations.length > seenBefore) seen.add(task.ref);
  }
  for (const task of tasks) {
    if (unresolved.has(task.ref)) result.uncertainFields.push(task.ref);
    else if (!seen.has(task.ref)) result.evidenceGaps.push(task.ref);
  }
  result.ok = result.annotations.length > 0 && !result.rejectedReasons.length && !result.evidenceGaps.length;
  return result;
}
