import type { IntakeLabel } from "../contracts/question-intake";

type Mark = Omit<IntakeLabel, "evidence">;
export type IntakeComparison = {
  no: string;
  positions: string[];
  before: Mark[];
  after: Mark[];
  rules: Mark[];
};

// Model candidates only. Current default rules are shown separately: they
// are computed on read, so applying them retroactively would shift the control.
export function summarizeComparison(rows: IntakeComparison[]) {
  function measure(side: "before" | "after") {
    const byName = new Map<string, Set<number>>();
    let patterns = 0,
      onPart = 0,
      parts = 0,
      withPattern = 0;
    rows.forEach((row, index) => {
      const labels = row[side].filter((v) => v.dimension === "exam_pattern");
      const numbers = row.positions.filter(Boolean);
      parts += numbers.length;
      withPattern += numbers.filter((part) => labels.some((m) => m.part === part)).length;
      for (const { tag, part } of labels) {
        patterns++;
        if (numbers.includes(part)) onPart++;
        const set = byName.get(tag) ?? new Set<number>();
        set.add(index);
        byName.set(tag, set);
      }
    });
    return {
      patterns,
      distinctPatterns: byName.size,
      reusedPatterns: [...byName.values()].filter((ids) => ids.size > 1).length,
      patternsOnNumberedParts: onPart,
      numberedParts: parts,
      numberedPartsWithPattern: withPattern,
    };
  }
  return { questions: rows.length, before: measure("before"), after: measure("after") };
}
