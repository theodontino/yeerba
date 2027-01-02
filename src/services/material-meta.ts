import type { QuestionGroup } from "@/lib/question-bank/question-groups";
import type { ParsedPageInfo, ParsedQuestionCandidate } from "@/lib/question-bank/paper-parser";

export interface StoredMaterialPagesMeta {
  groups?:QuestionGroup[];
  word?: { paragraphs: string[]; previewWarning?: string };
  layoutPending?: boolean;
  pageDraft?: { original: ParsedPageInfo[]; answers: ParsedPageInfo[]; peerRevision?: string };
  intake?: import("@/lib/contracts/question-intake").IntakeState;
  review?: import("@/lib/contracts/material-review").MaterialReview;
  version: number;
  needsManualRegion: boolean;
  manualRegionReason: string | null;
  pageRasterAssetIds: string[];
  embeddedImageAssetMap: Record<string, string>;
  pages: ParsedPageInfo[];
  questions: ParsedQuestionCandidate[];
}

export function parseStoredMaterialMeta(pagesJson: string): StoredMaterialPagesMeta {
  try {
    const parsed = JSON.parse(pagesJson) as Partial<StoredMaterialPagesMeta>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return {
        version: parsed.version ?? 1,
        ...(parsed.layoutPending === true ? {layoutPending:true, pageDraft:parsed.pageDraft} : {}),
        groups: parsed.groups,
        ...(Array.isArray(parsed.word?.paragraphs) ? { word: parsed.word } : {}),
        review: parsed.review,
        intake:parsed.intake,
        needsManualRegion: Boolean(parsed.needsManualRegion),
        manualRegionReason: parsed.manualRegionReason ?? null,
        pageRasterAssetIds: Array.isArray(parsed.pageRasterAssetIds) ? parsed.pageRasterAssetIds : [],
        embeddedImageAssetMap: parsed.embeddedImageAssetMap && typeof parsed.embeddedImageAssetMap === "object" ? parsed.embeddedImageAssetMap : {},
        pages: Array.isArray(parsed.pages) ? parsed.pages : [],
        questions: Array.isArray(parsed.questions) ? parsed.questions : [],
      };
    }
  } catch {
    // ignore malformed json
  }
  return { version: 1, needsManualRegion: false, manualRegionReason: null, pageRasterAssetIds: [], embeddedImageAssetMap: {}, pages: [], questions: [] };
}
