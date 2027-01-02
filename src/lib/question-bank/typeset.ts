import { inlineContent, type InlineRun } from "./inline-content";
import { splitTextAndTables } from "./semantic-ir";

export type TypesetBlock =
  | { kind: "paragraph"; runs: InlineRun[] }
  | { kind: "table"; rows: InlineRun[][][] };

export function typeset(text: string): TypesetBlock[] {
  return splitTextAndTables(text, "stem").map(block => {
    if (block.kind === "text") return { kind: "paragraph", runs: inlineContent(block.text) };
    const rows = [block.headers, ...block.rows];
    const width = Math.max(...rows.map(row => row.length));
    return {
      kind: "table",
      rows: rows.map(row => Array.from({ length: width }, (_, i) => inlineContent(row[i] ?? ""))),
    };
  });
}
