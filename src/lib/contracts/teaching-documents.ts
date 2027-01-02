import { z } from "zod";

export const documentKinds = {
  outline: "教学大纲",
  lecture: "讲稿",
  handout: "教材讲义",
  slides: "课件",
};
export const documentKind = z.enum(["outline", "lecture", "handout", "slides"]);
export const textbookEditions = {
  苏教版: "主教材",
  人教版: "主教材",
  鲁科版: "补充",
  沪科版: "对照",
} as const;
export const textbookVolumes = {
  必修第一册: "必修第一册",
  必修第二册: "必修第二册",
  选择性必修1: "选择性必修1 · 化学反应原理",
  选择性必修2: "选择性必修2 · 物质结构与性质",
  选择性必修3: "选择性必修3 · 有机化学基础",
} as const;
export const textbookEdition = z.enum(Object.keys(textbookEditions) as [keyof typeof textbookEditions]);
export const textbookVolume = z.enum(Object.keys(textbookVolumes) as [keyof typeof textbookVolumes]);
const id = z.string().trim().min(1).max(200);
export const sectionEdit = z.strictObject({
  sectionId: id,
  revision: z.int().positive(),
  title: id,
  body: z.string().max(80000),
  depth: z.int().min(1).max(6),
  tags: z.array(id).max(40),
  questions: z
    .array(z.strictObject({ questionId: id, versionId: id }))
    .max(100),
  share: z.boolean(),
});
export const outlineOperation = z.strictObject({
  operation: z.literal("get_teaching_outline"),
  search: id.optional(),
  documentId: id.optional(),
  sectionId: id.optional(),
  tag: id.optional(),
  questionId: id.optional(),
  offset: z.int().nonnegative().optional(),
  kind: z.literal("textbook").optional(),
  edition: textbookEdition.optional(),
  volume: textbookVolume.optional(),
  view: z.enum(["catalog", "contents", "pages", "page", "page_image"]).optional(),
  pdfPage: z.int().positive().optional(),
  printedPage: z.int().positive().optional(),
});
export type OutlineQuery = z.infer<typeof outlineOperation>;

export const textbookShare = z.strictObject({
  action: z.literal("set_textbook_sharing"),
  documentId: id,
  sectionId: id.optional(),
  share: z.boolean(),
});
const textbookContentsEntry = z.object({ title: id, depth: z.int().min(1).max(6) });
const textbookLocator = z.object({
  edition: textbookEdition,
  volume: textbookVolume,
  pdfPage: z.int().positive(),
  printedPage: z.int().positive().optional(),
  textSource: z.enum(["pdf_text", "local_ocr", "image"]),
  contents: z.array(textbookContentsEntry).optional(),
});
export type TextbookLocator = z.infer<typeof textbookLocator>;
export type TextbookContentsEntry = z.infer<typeof textbookContentsEntry>;

export function parseTextbookLocator(locator: string): TextbookLocator | undefined {
  try {
    const parsed = textbookLocator.safeParse(JSON.parse(locator));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function pageLocator(page: Pick<TextbookLocator, "printedPage" | "pdfPage">) {
  return [page.printedPage === undefined ? "" : `印刷页 ${page.printedPage}`, `PDF 第 ${page.pdfPage} 页`]
    .filter(Boolean).join(" · ");
}

export function textbookResearchLocator(documentId: string, locator: string) {
  const page = parseTextbookLocator(locator);
  const link = `/questions/library?textbook=${encodeURIComponent(documentId)}${page ? `&pdfPage=${page.pdfPage}` : ""}`;
  return { locator: page ? pageLocator(page) : locator, link };
}
