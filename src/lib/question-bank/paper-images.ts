import { isImageBasedPrompt } from "./semantic-ir";
import { imageRefs, wholePromptImage } from "./prompt-layout";
export { imageRefs } from "./prompt-layout";

// Role is determined by the exact reference in this version, not by import order.
export type ImportedImage = { id: string; ref: string };
// A question may have more than one source or an older, pinned crop.
// Keep all aliases. imageRoles limits them to assets of the selected version
// and detects competing mappings before either presentation or export.
export function appearanceImages(rows: readonly { imagesJson: string }[]): ImportedImage[] {
  return rows.flatMap(row => JSON.parse(row.imagesJson || "[]") as ImportedImage[]);
}

export function sourceImages(
  map: Record<string,string>, question: {diagramRefs:string[]; stemText:string; sharedStemText?:string|null;
    options:string[]; answerText:string|null; analysisText:string|null},
) {
  const prompt = [question.sharedStemText,question.stemText,...question.options].join("\n");
  const teacher = [question.answerText,question.analysisText].join("\n");
  const refs = [...new Set([...question.diagramRefs, ...imageRefs(prompt),
    ...imageRefs(teacher).filter(key => /^docx-img-\d+$/.test(key))])];
  return refs.flatMap(ref => Object.hasOwn(map,ref) && map[ref] ? [{ref,id:map[ref]}] : []);
}

export function optionLines(raw: string) {
  let items: unknown;
  try { items = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(items)) return [];
  return items.map((o: unknown): string => {
    if (typeof o === "string") return o;
    if (o && typeof o === "object" && "text" in o && typeof o.text === "string")
      return ("key" in o && typeof o.key === "string" && o.key ? o.key + ". " : "") + o.text;
    return "";
  });
}
export function imageRoles(v: {
  stemText: string; sharedStemText: string | null; optionsJson: string;
  answerText: string | null; analysisText: string | null; originalImageAssetId: string | null;
  diagramAssetIdsJson: string; analysisStatus: string;
}, refs: ImportedImage[]) {
  const text = [v.sharedStemText, v.stemText, ...optionLines(v.optionsJson)].filter(Boolean).join("\n");
  const promptRefs = new Set(imageRefs(text));
  const solutionRefs = new Set(imageRefs([v.answerText,v.analysisText].join("\n")));
  const diagrams = new Set<string>(JSON.parse(v.diagramAssetIdsJson));
  const ids = new Set([...(v.originalImageAssetId ? [v.originalImageAssetId] : []), ...diagrams]);
  const student: string[] = [], teacher: string[] = [];
  const refsById = new Map<string, string[]>();
  const originalRequired = isImageBasedPrompt(v) || !v.stemText.trim() || /\[(?:原图|IMAGE|SEE_IMAGE|图片题|OCR待补)\]/i.test(v.stemText)
    || /^(?:见图|见原图|图片题|图题|待识别)$/i.test(v.stemText.trim());
  const unmatched = new Set(promptRefs);
  const seen = new Map<string,string>();
  let conflict = false;
  for (const id of ids) {
    const keys = [...new Set(refs.filter(r => r.id === id).map(r => r.ref))];
    if (!keys.includes(id) && (promptRefs.has(id) || solutionRefs.has(id))) keys.push(id);
    refsById.set(id, keys);
    for (const k of keys) {
      if (seen.has(k) && seen.get(k)!==id && (promptRefs.has(k)||solutionRefs.has(k))) conflict=true;
      seen.set(k,id);
      unmatched.delete(k);
    }
    if (keys.some(k => promptRefs.has(k))) student.push(id);
    else if (keys.some(k => solutionRefs.has(k))) teacher.push(id);
    else if (!keys.length && (diagrams.has(id) || originalRequired)) student.push(id);
  }
  const missingAnswerRefs = [...solutionRefs].filter(ref => !seen.has(ref));
  // An unknown solution reference and an unbound crop cannot safely be matched by order.
  if (missingAnswerRefs.length && student.some(id=>!refsById.get(id)?.length)) conflict=true;
  return {text, student, teacher, refsById, unmatched, conflict, originalRequired, missingAnswerRefs};
}

export type BoundContent = {
  shared: string;
  stem: string;
  options: string[];
  answer: string;
  analysis: string;
  images: string[];
  answerImages: string[];
  // Separate display override for a verified source identity. Editable text is retained.
  scan?: string;
};

export function bindVersionImages(
  version: Parameters<typeof imageRoles>[0] & { changeKind: string; changeNote?:string|null }, refs: ImportedImage[],
): BoundContent {
  const roles = imageRoles(version, refs);
  const aliases = new Map<string, string>();
  if (!roles.conflict) for (const [id, keys] of roles.refsById) {
    for (const key of keys) aliases.set(key, id);
  }
  const bind = (text: string, solution = false) =>
    text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, label, key) => {
      const id = aliases.get(key);
      if (!id || !(roles.student.includes(id) || solution && roles.teacher.includes(id))) {
        return solution ? "〔解析图待核〕" : "[缺图]";
      }
      return "![" + label + "](" + id + ")";
    });
  const options = optionLines(version.optionsJson);
  const scan = wholePromptImage({
    ...version, options, diagramAssetIds: JSON.parse(version.diagramAssetIdsJson),
  });
  return {
    shared: bind(version.sharedStemText ?? ""), stem: bind(version.stemText),
    options: options.map(s => bind(s)), answer: bind(version.answerText ?? "", true),
    analysis: bind(version.analysisText ?? "", true),
    images: roles.student, answerImages: roles.teacher,
    ...(scan && roles.student.includes(version.originalImageAssetId!) ? { scan } : {}),
  };
}
