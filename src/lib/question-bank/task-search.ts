import { intakeAliases } from "./annotation-terms";

export const normalizeQuestionText = (s: string) =>
  s.normalize("NFKC").replace(/[−–]/g, "-").replace(/\s+/g, " ").trim();
export const searchText = (s: string) => normalizeQuestionText(s).toLowerCase().replace(/\s/g, "");
const defaults = intakeAliases([]);
type Clause = { label: string; mode: "must" | "prefer" | "exclude"; alternatives: string[] };

// One small syntax shared by the tray, the agent and single-paper lookup.
// Split before normalization so the signs inside formulae remain literal.
export function taskSearch(query: string, aliases: ReadonlyMap<string, string> = defaults) {
  const clauses: Clause[] = [];
  for (const raw of query.trim().split(/\s+/)) {
    if (!raw) continue;
    const mode = raw.length > 1 && raw.startsWith("-") ? "exclude" :
      raw.length > 1 && raw.startsWith("?") ? "prefer" : "must";
    const label = mode === "must" ? raw : raw.slice(1);
    const alternatives = label.split(/[|｜]/).map(searchText).filter(Boolean);
    if (alternatives.length) clauses.push({mode,label,alternatives});
  }
  // Expand only an unambiguous, explicit spelling. A parent concept or a
  // previously rejected label does not become a synonym.
  const lookup = new Map<string,Set<string>>();
  for (const [key,value] of aliases) {
    const name = searchText(key.split("\0")[1] ?? "");
    if (!name) continue;
    if (!lookup.has(name)) lookup.set(name,new Set());
    lookup.get(name)!.add(searchText(value));
  }
  for (const c of clauses) {
    const names = new Set(c.alternatives);
    for (const word of c.alternatives) {
      const targets=lookup.get(word);
      if (targets?.size===1) names.add([...targets][0]);
    }
    for (const [name,targets] of lookup) if (targets.size===1 && names.has([...targets][0])) names.add(name);
    c.alternatives=[...names];
  }
  return clauses;
}

// Locate existing evidence for ranking only. Do not change the quoted task,
// its references, or its answer. Older imports may include A/B in the stem.
export function searchFields(raw: string, options: string[]) {
  const a = raw.search(/(?:^|\s)A[．.、 \t]/u);
  const start = a >= 0 && /\sB[．.、 \t]/u.test(raw.slice(a)) ? a : -1;
  const main = start < 0 ? raw : raw.slice(0,start);
  const choices = start < 0 ? options : [...options, raw.slice(start)];
  const text = searchText(main);
  // Keep each response slot separate so a preceding given value doesn't
  // look like the requested quantity. Absence of a slot never filters a hit.
  const prompts = choices.length ? [] : text.split(/[，,。；;？?!！]/u).filter(s =>
    /_{2,}|▲|□|\((?:填|用|写|保留)|写出|判断|指出|说明|求出|计算|比较|(?:为|是|有|等于|填空|:)$/.test(s)
  );
  const emptyChoices = choices.some(s=>/[:：]\s*(?:[B-J][．.、]|$)/u.test(s));
  return {text, prompts, choices: choices.map(searchText), emptyChoices};
}

type Evidence = {
  text: string; prompts: string[]; choices: string[]; kind: string; shared: string; heading: string; catalog: string[];
  verified: string[]; proposed: string[]; flags: string[]; signal: boolean;
};
function strength(word: string, e: Evidence, preferChoice: boolean): [number,string] | undefined {
  if (e.flags.includes(word)) return [6,"状态"];
  const written = e.kind && e.kind !== "选择或判断";
  const redox = /^(?:陌生)?(?:氧还|氧化还原(?:反应)?)(?:书写)?$/.test(word);
  if (redox) {
    if ((word.startsWith("陌生") || word.endsWith("书写")) && !written) return;
    if (e.signal) return [6,"氧还线索"];
    if (written && word.startsWith("陌生")) return [1,"仅书写线索"];
  }
  if (e.kind==="选择或判断" && /书写|写式|缺项配平|系数配平|^电极反应(?:式)?$/.test(word)) return;
  if (word==="选项" && e.choices.length) return [8,"有选项"];
  if (word==="排序" && e.prompts.some(s=>/大小关系|顺序|[从由][大小高低强弱]到[大小高低强弱]/.test(s)))
    return [9,"排序线索"];
  if (e.prompts.some(s=>s.includes(word))) return [10,"作答处"];
  if (e.choices.some(s=>s.includes(word)) && (preferChoice || !e.text.includes(word)))
    return [preferChoice ? 10 : 7,"选项"];
  if (e.text.includes(word)) return [8,e.choices.length ? "选择题干" : "题干"];
  if (e.kind.includes(word)) return [5,"题型线索"];
  if (written && (word==="书写" || word==="写式" ||
      (word.endsWith("书写") && e.kind.includes(word.slice(0,-2))))) return [6,"题型线索"];
  if (e.verified.some(t=>t.includes(word))) return [6,"教师标注"];
  if (e.shared.includes(word)) return [5,"共用题干"];
  if (e.proposed.some(t=>t.includes(word))) return [2,"待核标签"];
  if (e.catalog.some(t=>t.includes(word))) return [2,"整题信息"];
  if (e.heading.includes(word)) return [1,"来源标题"];
}

export function rankTask(clauses: Clause[], e: Evidence) {
  const reasons: string[] = [], missed: string[] = [];
  let score = 0, direct = clauses.length === 0;
  let hasPromptEvidence = false;
  const preferChoice = clauses.some(c=>c.mode!=="exclude" && c.alternatives.includes("选项"));
  for (const { alternatives, label, mode } of clauses) {
    let best: ReturnType<typeof strength>;
    for (const word of alternatives) {
      const hit = strength(word,e,preferChoice);
      if (hit && (!best || hit[0]>best[0])) best=hit;
    }
    if (mode==="exclude") {
      if (best && best[1]!=="来源标题" && best[1]!=="仅书写线索") return;
      continue;
    }
    if (!best) {
      if (mode==="must") return;
      missed.push(label);
      continue;
    }
    const [points,via] = best;
    // A preference breaks ties. It must not make a weak tag beat the actual question.
    score+= mode==="prefer" ? points / (clauses.length * 10) : points;
    if(mode==="must" && (via==="题干" || via==="作答处" || via==="选择题干")) hasPromptEvidence=true;
    reasons.push(label+" · "+via);
    if (via!=="共用题干" && via!=="整题信息" && via!=="来源标题") direct=true;
  }
  if (clauses.length && !reasons.length) return;
  // A stack of inferred labels should not outrank a literal prompt by itself.
  // Preserve optional-only and single-condition searches, including choice lookup.
  if(hasPromptEvidence && !preferChoice && clauses.filter(c=>c.mode==="must").length>1) score+=3;
  return {score,direct,reasons,missed};
}
