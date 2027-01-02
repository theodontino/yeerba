import type { RegionRect } from "@/lib/contracts/question-bank";
import type { ParsedQuestionCandidate as Candidate } from "@/lib/question-bank/paper-parser";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { exposedSolution } from "@/lib/question-bank/prompt-safety";
import type { StoredMaterialPagesMeta as Paper } from "./material-meta";
import { readIntakePage } from "./intake-page";
import { studentCrop } from "./question-asset-storage";
import { ServiceError } from "./service-error";

// Authorization, the selected question and revision are checked by the caller.
// A source region is never accepted as a whole page or a box on an answer page.
export function cropSource(meta: Paper, q: Candidate, rect: RegionRect) {
  const page = rect.page ?? q.pageStart;
  const pg = meta.pages[page - 1], id = meta.pageRasterAssetIds[page - 1];
  if (!pg || !id || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) ||
    rect.x < 0 || rect.y < 0 || rect.w <= 0 || rect.h <= 0 ||
    rect.x + rect.w > pg.width + 0.01 || rect.y + rect.h > pg.height + 0.01 ||
    (Math.round(rect.w) >= pg.width && Math.round(rect.h) >= pg.height) ||
    (!meta.review?.companion && q.answerPages && page >= q.answerPages[0] && page <= q.answerPages[1]) ||
    meta.intake?.agentPaper?.catalog?.["p" + page]?.answers.length ||
    meta.intake?.agentPaper?.answerStart && page >= meta.intake.agentPaper.answerStart) return;
  const lines = pg.textLines.filter(l => l.y + Math.max(l.height || 0, 1) > rect.y && l.y < rect.y + rect.h);
  const text = lines.map(l => l.text).join("\n");
  if (!permittedIntakeText(text) || exposedSolution(text) || /(?:姓名|学号)\s*[:：]/u.test(text)) return;
  return { id, masks: pg.textLines.flatMap(l => l.overprints?.map(o => o.rect) ?? []) };
}

export async function promptCrop(meta: Paper, q: Candidate, rect: RegionRect) {
  const source = cropSource(meta, q, rect);
  if (!source) throw new ServiceError("题图范围含整页、答案或身份信息，或页图不可用。请对照原页缩小题框。", 409);
  return studentCrop(await readIntakePage(source.id), rect, source.masks);
}
