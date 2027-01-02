import {renderPdfPageJpeg} from "@/lib/question-bank/paper-parser";
import { stat } from "node:fs/promises";
import {
  pageLocator, parseTextbookLocator, textbookEditions, textbookVolumes, textbookShare,
  type OutlineQuery, type TextbookContentsEntry, type TextbookLocator,
} from "@/lib/contracts/teaching-documents";
import { searchText } from "@/lib/question-bank/task-search";
import { prisma } from "@/lib/prisma";
import { resolveSafeAssetPath } from "./question-asset-storage";
import { ServiceError } from "./service-error";
import { latestTeachingSections } from "./teaching-section-queries";

const pageSize = 40;
type PageRef = {
  sectionId: string;
  documentId: string;
  pdfPage: number;
  printedPage?: number;
  locator: string;
};
type Ancestry = { depth: number; title: string; id: string };
type PageItem = PageRef & {
  documentTitle: string;
  title: string;
  ancestry: Ancestry[];
  edition: TextbookLocator["edition"];
  volume: TextbookLocator["volume"];
  textSource: TextbookLocator["textSource"];
  share: boolean;
  revision: number;
  excerpt?: string;
};
type BookItem = {
  documentId: string;
  title: string;
  edition: TextbookLocator["edition"];
  volume: TextbookLocator["volume"];
  role: (typeof textbookEditions)[keyof typeof textbookEditions];
  firstPage: PageRef;
  visiblePages: number;
  imageOnlyPages: number;
  pageCount?: number;
  sharedPages?: number;
};
type ContentsItem = PageRef & TextbookContentsEntry;
export type TextbookResult = {
  view: NonNullable<OutlineQuery["view"]>;
  books?: BookItem[];
  contents?: ContentsItem[];
  sections?: PageItem[];
  total?: number;
  nextOffset?: number | null;
  expandedTerms?: string[];
  page?: PageItem & {
    body: string;
    previous: PageRef | null;
    next: PageRef | null;
  };
  content?: [{ type: "image"; mimeType: "image/jpeg"; data: string }];
};

function pageReference(documentId: string, sectionId: string, meta: TextbookLocator): PageRef {
  return { documentId, sectionId, pdfPage: meta.pdfPage, printedPage: meta.printedPage, locator: pageLocator(meta) };
}

function excerpt(body: string, terms: string[]) {
  if (!terms.length) return undefined;
  const lines = body.split("\n");
  const index = lines.findIndex((line) => terms.some((term) => searchText(line).includes(term)));
  return lines.slice(Math.max(0, index - 1), Math.max(0, index) + 3).join("\n").trim().slice(0, 340) || undefined;
}

function bookOrder(a: BookItem, b: BookItem) {
  const editions = Object.keys(textbookEditions);
  const volumes = Object.keys(textbookVolumes);
  return editions.indexOf(a.edition) - editions.indexOf(b.edition) ||
    volumes.indexOf(a.volume) - volumes.indexOf(b.volume) || a.title.localeCompare(b.title, "zh-CN");
}

export async function readTextbooks(query: OutlineQuery, local = false): Promise<TextbookResult> {
  const view = query.view ?? (query.sectionId || query.pdfPage || query.printedPage ? "page" : query.search || query.tag || query.questionId ? "pages" : query.documentId ? "contents" : "catalog");
  if (["page", "page_image"].includes(view)) {
    const byNumber = Number(query.pdfPage !== undefined) + Number(query.printedPage !== undefined);
    if (query.sectionId ? byNumber > 0 : !query.documentId || byNumber !== 1) {
      throw new ServiceError("请指定教材和一项页码，或指定单页 sectionId", 400);
    }
  }
  if (view === "contents" && !query.documentId) throw new ServiceError("请指定要查看目录的教材", 400);
  let documentId = query.documentId;
  if (query.sectionId && !documentId) {
    const section = await prisma.teachingSection.findUnique({
      where: { id: query.sectionId }, select: { documentId: true },
    });
    if (!section) throw new ServiceError("教材页不存在或未共享", 404);
    documentId = section.documentId;
  }
  const rows = await latestTeachingSections({ documentId, textbook: true,
    includeBody: view === "pages" || view === "page", includeLinks: !!(query.tag || query.questionId) });
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    const pages = grouped.get(row.documentId);
    if (pages) pages.push(row);
    else grouped.set(row.documentId, [row]);
  }
  const terms = query.search?.split(/\s+/).map(searchText).filter(Boolean) ?? [];
  const books: BookItem[] = [];
  const sections: PageItem[] = [];
  const related: PageItem[] = [];
  const scores = new Map<string,number>();
  const expanded = terms.length===1 && terms[0].length>=4 && /^\p{Script=Han}+$/u.test(terms[0])
    ? [...new Set(Array.from(new Intl.Segmenter("zh-CN",{granularity:"word"}).segment(terms[0]),m=>m.segment).filter(w=>w.length>=2))] : [];

  const contents: ContentsItem[] = [];
  let current: TextbookResult["page"];
  for (const [id, document] of grouped) {
    const first = parseTextbookLocator(document[0].locator);
    const title = document[0].documentTitle;
    if (!first || (query.edition && first.edition !== query.edition) || (query.volume && first.volume !== query.volume)) continue;
    const visiblePages: PageRef[] = [];
    let sharedPages = 0, imageOnlyPages = 0;
    let ancestry: Ancestry[] = [];
    let selected: { item: PageItem; body: string } | undefined;
    for (const r of document) {
      const meta = parseTextbookLocator(r.locator);
      if (!meta) continue;
      const shared = r.status === "shared";
      if (shared) sharedPages++;
      const visible = local || shared;
      const ref = pageReference(id, r.sectionId, meta);
      for (const entry of meta.contents ?? []) {
        // Crossing a private heading clears the previous branch without projecting the private title.
        ancestry = ancestry.filter((parent) => parent.depth < entry.depth);
        if (visible) {
          ancestry = [...ancestry, { ...entry, id: r.sectionId }];
          if (view === "contents") contents.push({ ...ref, ...entry });
        }
      }
      if (!visible) continue;
      visiblePages.push(ref);
      if(meta.textSource==="image")imageOnlyPages++;
      if (view !== "pages" && view !== "page" && view !== "page_image") continue;
      const item: PageItem = {
        ...ref, documentTitle: title, edition: meta.edition, volume: meta.volume,
        textSource: meta.textSource, title: r.title, ancestry, share: shared, revision: r.revision,
      };
      if (view === "page" || view === "page_image") {
        if (query.sectionId ? query.sectionId === r.sectionId : query.pdfPage ? query.pdfPage === meta.pdfPage : query.printedPage === meta.printedPage) {
          selected = { item, body: r.body ?? "" };
        }
        continue;
      }
      if (query.tag && !(JSON.parse(r.tagsJson ?? "[]") as string[]).includes(query.tag)) continue;
      if (query.questionId && !(JSON.parse(r.questionsJson ?? "[]") as { questionId: string }[]).some(q => q.questionId === query.questionId)) continue;
      const fields = [title, r.title, ...ancestry.map((entry) => entry.title), r.body ?? ""].map(searchText);
      const matches=(words:string[])=>words.every(word=>fields.some(field=>field.includes(word)));
      const exact=matches(terms);
      if (!exact && (!expanded.length || !matches(expanded))) continue;
      const words=exact?terms:expanded;
      const body=fields[fields.length-1];
      // Repeated discussion and actual section starts outrank isolated mentions
      // in a contents page or an inherited chapter title.
      const score=words.reduce((n,w)=>n+Math.min(18,body.split(w).length-1)
        +(fields[1].includes(w)?6:0)+(body.slice(0,75).includes(w)?2:0),0);
      scores.set(item.sectionId,score-(item.printedPage?0:12));
      (exact?sections:related).push({ ...item, excerpt: excerpt(r.body ?? "", words) });
    }
    if (!visiblePages.length) continue;
    const { edition, volume } = first;
    books.push({ documentId: id, title, edition, volume,
      role: textbookEditions[edition], firstPage: visiblePages[0], visiblePages: visiblePages.length, imageOnlyPages,
      pageCount: local ? document.length : undefined, sharedPages: local ? sharedPages : undefined,
    });
    if (selected) {
      const n = selected.item.pdfPage;
      current = { ...selected.item, body: selected.body,
        previous: visiblePages.find(p => p.pdfPage === n - 1) ?? null,
        next: visiblePages.find(p => p.pdfPage === n + 1) ?? null,
      };
    }
  }
  if (view === "page" || view === "page_image") {
    if (!current) throw new ServiceError("教材页不存在或未共享", 404);
    if (view === "page") return { view, page: current };
    const jpeg = await textbookPageJpeg(current.documentId, current.pdfPage);
    if (!local) {
      const latest = await prisma.teachingSectionRevision.findFirst({
        where: { sectionId: current.sectionId }, orderBy: { revision: "desc" }, select: { status: true, revision: true },
      });
      if (latest?.status !== "shared" || latest.revision !== current.revision) throw new ServiceError("教材页共享状态已更新，请刷新", 409);
    }
    return { view, page: current, content: [{ type: "image", mimeType: "image/jpeg", data: jpeg.toString("base64") }] };
  }
  if (view === "catalog") return { view, books: books.sort(bookOrder) };
  if (view === "contents") return { view, books, contents };
  const order = new Map(books.sort(bookOrder).map((book, index) => [book.documentId, index]));
  const matches=sections.length ? sections : related;
  matches.sort((a,b) => (scores.get(b.sectionId)??0)-(scores.get(a.sectionId)??0)
    || (order.get(a.documentId)??0)-(order.get(b.documentId)??0) || a.pdfPage-b.pdfPage);
  const first = new Set<string>();
  // A cross-edition query should not require paging through all of one publisher.
  if (terms.length && !query.edition && !documentId) {
    for (const edition of Object.keys(textbookEditions)){
      const hit=matches.find(p=>p.edition===edition);
      if(hit)first.add(hit.sectionId);
    }
  }
  const priority = new Map([...first].map((id,i)=>[id,i]));
  matches.sort((a,b)=>(priority.get(a.sectionId)??9)-(priority.get(b.sectionId)??9));
  const offset = query.offset ?? 0;
  return { view, sections: matches.slice(offset, offset + pageSize), total: matches.length,
    expandedTerms:!sections.length&&matches.length?expanded:undefined,
    nextOffset: offset + pageSize < matches.length ? offset + pageSize : null };
}

export async function textbookOriginal(documentId: string) {
  const document = await prisma.teachingDocument.findFirst({
    where: { id: documentId, kind: "textbook" },
    select: { title: true, sha256: true, originalAssetId: true },
  });
  if (!document) throw new ServiceError("未找到教材", 404);
  const asset = await prisma.questionAsset.findFirst({
    where: { id: document.originalAssetId, sha256: document.sha256, mimeType: "application/pdf" },
    select: { relativeLocator: true, sizeBytes: true },
  });
  if (!asset) throw new ServiceError("未找到教材原件", 404);
  const filename = resolveSafeAssetPath(asset.relativeLocator);
  const file = await stat(filename).catch(() => undefined);
  if (!file?.isFile() || file.size !== asset.sizeBytes) throw new ServiceError("教材原件缺失或不完整", 404);
  return { filename, size: file.size, title: document.title };
}

export async function textbookPageJpeg(documentId: string, pdfPage: number) {
  if (!Number.isSafeInteger(pdfPage) || pdfPage < 1) throw new ServiceError("教材 PDF 页码无效", 400);
  const source = await textbookOriginal(documentId);
  const image = await renderPdfPageJpeg(source.filename,pdfPage).catch(()=>undefined);
  if (!image?.length || image[0] !== 0xff || image[1] !== 0xd8) throw new ServiceError("暂时无法生成教材页图，请打开原件核对", 422);
  return image;
}

export async function setTextbookSharing(raw: unknown) {
  const { documentId, sectionId, share } = textbookShare.parse(raw);
  return prisma.$transaction(async (tx) => {
    const pages = await tx.teachingSection.findMany({
      where: { documentId, id: sectionId, document: { kind: "textbook" } },
      select: { id: true, revisions: { orderBy: { revision: "desc" }, take: 1 } },
    });
    if (!pages.length) throw new ServiceError("找不到教材或指定页", 404);
    const status = share ? "shared" : "private";
    const updates = pages.flatMap(({ id, revisions: [latest] }) => !latest || latest.status === status ? [] : [{
      sectionId: id, status, revision: latest.revision + 1, title: latest.title, body: latest.body,
      depth: latest.depth, tagsJson: latest.tagsJson, questionsJson: latest.questionsJson,
    }]);
    if (updates.length) await tx.teachingSectionRevision.createMany({ data: updates });
    return { changed: updates.length };
  });
}
