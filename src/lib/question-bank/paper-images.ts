import { isImageBasedPrompt } from "./semantic-ir";

// Role is determined by the exact reference in this version, not by import order.
export type ImportedImage = { id: string; ref: string };
export function imageRefs(text: string) {
  return Array.from(text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g), match => match[1]);
}
export function optionLines(raw: string) {
  const items: Array<string | { key: string; text: string }> = JSON.parse(raw);
  return items.map(o => typeof o === "string" ? o : o.key + ". " + o.text);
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
