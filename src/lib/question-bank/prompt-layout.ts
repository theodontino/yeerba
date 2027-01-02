/**
 * A projection of an immutable question for the reader. Never write this back to
 * the source. A letter in a paragraph is not evidence that an option was printed.
 */
export function imageRefs(text: string) {
  return Array.from(text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g), match => match[1]);
}

export type DisplayOption = { key: string; text: string };

const labelled = /^\s*([A-Za-z])\s*[.．、)）][ \t]*([\s\S]*)$/u;

export function displayOption(line: string, index: number): DisplayOption {
  const match = labelled.exec(line);
  if (match) return { key: match[1], text: match[2] };
  return { key: index < 26 ? String.fromCharCode(65 + index) : "", text: line };
}

export function optionText({ key, text }: DisplayOption) {
  return key ? key + ". " + text : text;
}

// Keep decimal quantities, numbered lists and chemical expressions intact. Only
// remove a leading printed ordinal with an unambiguous boundary in a numbered view.
function withoutOrdinal(text: string) {
  return text.replace(/^[ \t]*[1-9]\d{0,2}(?:[．、]|\.(?=[ \t]))(?![ \t]*[\d０-９])[ \t]*/u, "");
}

function withoutRepeatedChoices(stem: string, choices: string[]) {
  if (choices.length < 2) return stem;
  // Word often uses a tab between two choices on the same physical line.
  const lines: Array<{ text: string; start: number }> = [];
  let start = 0;
  for (const boundary of stem.matchAll(/\r?\n|\t+(?=[ ]*[A-Za-z]\s*[.．、)）])/gu)) {
    lines.push({ text: stem.slice(start, boundary.index), start });
    start = boundary.index! + boundary[0].length;
  }
  lines.push({ text: stem.slice(start), start });
  const printed = choices.map(s => labelled.exec(s));
  if (printed.some(m => !m || !m[2].trim() || /[\r\n]/.test(m[2]))) return stem;
  if (new Set(printed.map(m => m![1])).size !== choices.length) return stem;
  // Only fold the complete trailing group when every label AND its full content
  // match in order, including references and script position. Never drop a choice.
  let end = lines.length;
  for (let i = choices.length - 1; i >= 0; i--) {
    while (end && !lines[end - 1].text.trim()) end--;
    const row = end ? labelled.exec(lines[--end].text) : null;
    const option = printed[i]!;
    if (!row || row[1] !== option[1] || row[2].trim() !== option[2].trim()) return stem;
  }
  // Slice the original instead of rejoining fields: tabs in the question itself
  // can be meaningful. Only the trailing choices may disappear from the stem.
  const prefix = stem.slice(0, lines[end].start).trimEnd();
  return prefix || stem;
}

export function promptLayout(stem: string, choices: string[], numbered = false) {
  const text = withoutRepeatedChoices(stem, choices);
  return { stem: numbered ? withoutOrdinal(text) : text, options: choices.map(displayOption) };
}

export function promptText(stem: string, choices: string[]) {
  const layout = promptLayout(stem, choices);
  return [layout.stem, ...layout.options.map(optionText)].filter(Boolean).join("\n");
}

export const scanCaptureNote = "按原卷整题裁图呈现";

// Historical captures could mark the same full-question crop as both the
// original and a diagram. Only that explicit combination means "use the scan".
export function wholePromptImage(version: {
  originalImageAssetId: string | null; diagramAssetIds: string[]; changeKind: string; changeNote?: string | null;
  stemText: string; options: string[]; sharedStemText?: string | null;
}) {
  const id = version.originalImageAssetId;
  if (version.changeKind !== "initial_capture" && version.changeNote !== scanCaptureNote) return;
  if (!id || version.diagramAssetIds.length !== 1 || version.diagramAssetIds[0] !== id) return;
  if (/!\[[^\]]*\]\(/.test([version.sharedStemText, version.stemText, ...version.options].join("\n"))) return;
  return [version.sharedStemText, "![](" + id + ")"].filter(Boolean).join("\n");
}

export function optionIssues(choices: string[]) {
  const parsed = choices.map(line => labelled.exec(line.trim()));
  const empty = parsed.filter(m => m && !m[2].trim()).map(m => m![1]);
  const combined = parsed.filter(m => m && /(?:^|\s)[A-Z][.．)]\s+\S/u.test(m[2]));
  return {
    empty,
    // Imported side-by-side choices sometimes occupy one field. The original
    // layout, not a guessed split or an assumed four-letter count, decides it.
    checkLayout: combined.length >= 2 || new Set(parsed.flatMap(m => m ? [m[1]] : [])).size < parsed.filter(Boolean).length,
  };
}
