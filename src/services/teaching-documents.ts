import {decodeXmlEntities} from "@/lib/xml-text";
import path from "node:path";
import {searchText} from "@/lib/question-bank/task-search";
import { z } from "zod";
import * as XLSX from "xlsx";
import { prisma } from "@/lib/prisma";
import {
  extractZipEntries,
  readDocxBuffer,
} from "@/lib/question-bank/docx-reader";
import { fillMissingText, extractPdfPages } from "@/lib/question-bank/paper-parser";
import {
  documentKind,
  sectionEdit,
  outlineOperation,
} from "@/lib/contracts/teaching-documents";
import { storeQuestionAsset } from "./question-asset-storage";
import { ServiceError } from "./service-error";
import { readTextbooks, type TextbookResult } from "./textbook-reader";
import { latestTeachingSections } from "./teaching-section-queries";

const mime: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".md": "text/markdown",
  ".txt": "text/plain",
};
type Section = { title: string; body: string; locator: string; depth: number };
export async function parseTeachingFile(filename: string, bytes: Buffer) {
  const ext = path.extname(filename).toLowerCase();
  if (
    !Object.hasOwn(mime, ext) ||
    !bytes.length ||
    bytes.length > 64 * 1024 * 1024
  )
    throw new ServiceError(
      "请使用 64 MB 以内的 PDF、Word、Excel、PPTX、Markdown 或文本资料。",
      400,
    );
  const sections: Section[] = [];
  function push(locator: string, body: string, depth = 1, title?: string) {
    const name = title || body.trim().split("\n")[0] || locator;
    sections.push({
      locator,
      body: body.trim(),
      depth,
      title: name.slice(0, 140),
    });
  }
  if (ext === ".pdf") {
    const filled=await fillMissingText(bytes,await extractPdfPages(bytes));
    for (const page of filled.pages) {
      push(
        "第 " + page.pageNumber + " 页"+(page.textLines.some(l=>l.kind==="paddle_ocr")?" · OCR 待核":!page.hasText?" · 无文字待补":""),
        page.textLines.map((l) => l.text).join("\n"),
      );
    }
  } else if (ext === ".xlsx") {
    const book = XLSX.read(bytes, { type: "buffer", cellFormula: false });
    for (const name of book.SheetNames) {
      const sheet = book.Sheets[name];
      const range = XLSX.utils.decode_range(sheet["!ref"] ?? "A1");
      if (range.e.r > 5000 || range.e.c > 200)
        throw new ServiceError("请缩小大纲表格范围", 400);
      const rows = XLSX.utils.sheet_to_json<string[]>(sheet, {
        header: 1,
        raw: false,
        defval: "",
        blankrows: true,
      });
      let unit = "";
      for (const [i, row] of rows.entries()) {
        const cols = row.map((c) => String(c).trim());
        const body = cols.filter(Boolean).join(" · ");
        if (!body) continue;
        const lesson = /^\d+$/.test(cols[1] ?? "") && !!cols[3];
        if (!lesson) unit = "";
        if (lesson && cols[2] && unit !== cols[2]) {
          unit = cols[2];
          push(name + " · 第 " + (i + range.s.r + 1) + " 行专题", unit, 2);
        }
        push(
          name + " · 第 " + (i + range.s.r + 1) + " 行",
          body,
          lesson ? (unit ? 3 : 2) : 1,
          lesson ? "第 " + cols[1] + " 讲 · " + cols[3] : undefined,
        );
      }
    }
  } else if (ext === ".pptx") {
    const parts = extractZipEntries(bytes);
    const ids = [
      ...(parts.get("ppt/presentation.xml")?.toString() ?? "").matchAll(
        /<p:sldId\b[^>]*r:id="([^"]+)"/g,
      ),
    ];
    const rels = [
      ...(
        parts.get("ppt/_rels/presentation.xml.rels")?.toString() ?? ""
      ).matchAll(/<Relationship\s[^>]+>/g),
    ].map((m) => m[0]);
    if (!ids.length) throw new ServiceError("未识别到幻灯片顺序", 422);
    ids.forEach((id, i) => {
      const target = rels
        .find((r) => r.includes('Id="' + id[1] + '"'))
        ?.match(/Target="([^"]+)"/)?.[1];
      const xml =
        parts
          .get(target?.startsWith("/ppt/") ? target.slice(1) : "ppt/" + target)
          ?.toString() ?? "";
      push(
        "幻灯片 " + (i + 1),
        [...xml.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)]
          .map(m=>decodeXmlEntities(m[1]))
          .join("\n"),
      );
    });
  } else {
    const lines =
      ext === ".docx"
        ? readDocxBuffer(bytes).lines.map((l) => l.text)
        : new TextDecoder("utf-8", { fatal: true })
            .decode(bytes)
            .split(/\r?\n/);
    let start = 0,
      depth = 1;
    for (let i = 0; i <= lines.length; i++) {
      const heading = lines[i]?.match(
        /^(#{1,6})\s+|^(?:第.{1,8}[章节讲]|[一二三四五六七八九十]+、|知识点\s*\d+)/,
      );
      if (i === lines.length || heading || i - start >= 25) {
        const body = lines.slice(start, i).join("\n").trim();
        if (body) push("段落 " + (start + 1) + "–" + i, body, depth);
        start = i;
        depth =
          heading?.[1]?.length ?? (lines[i]?.startsWith("知识点") ? 2 : 1);
      }
    }
  }
  if (
    !sections.length ||
    sections.length > 800 ||
    sections.some((s) => s.body.length > 80000)
  )
    throw new ServiceError("无法生成可编辑目录，请检查资料结构或分册导入", 422);
  return { mimeType: mime[ext], sections };
}

export async function importTeachingFile(
  filename: string,
  bytes: Buffer,
  kindInput: unknown,
) {
  const kind = documentKind.parse(kindInput);
  const { mimeType, sections } = await parseTeachingFile(filename, bytes);
  const asset = await storeQuestionAsset(bytes, "source_material", mimeType);
  const existing = await prisma.teachingDocument.findUnique({
    where: { sha256_kind: { sha256: asset.sha256, kind } },
  });
  if (existing) return { id: existing.id, reused: true };
  const doc = await prisma.$transaction(tx=>tx.teachingDocument.create({
    data: {
      title: path.basename(filename).slice(0, 200),
      kind,
      sha256: asset.sha256,
      originalAssetId: asset.id,
      sections: {
        create: sections.map(({ locator, depth, title, body }, i) => ({
          ordinal: i + 1,
          locator,
          originalText: body,
          revisions: {
            create: {
              revision: 1,
              title,
              depth,
              body,
              status: "private",
              tagsJson: "[]",
              questionsJson: "[]",
            },
          },
        })),
      },
    },
  }), {timeout:30_000});
  return { id: doc.id, reused: false };
}

function view(r: {
  revision: number;
  title: string;
  body: string;
  depth: number;
  tagsJson: string;
  questionsJson: string;
  status: string;
}) {
  return {
    revision: r.revision,
    title: r.title,
    body: r.body,
    depth: r.depth,
    share: r.status === "shared",
    tags: JSON.parse(r.tagsJson) as string[],
    questions: JSON.parse(r.questionsJson) as {
      questionId: string;
      versionId: string;
    }[],
  };
}
export async function saveSection(raw: unknown) {
  const { sectionId, revision, title, body, depth, tags, questions, share } =
    sectionEdit.parse(raw);
  return prisma.$transaction(async (tx) => {
    const latest = await tx.teachingSectionRevision.findFirst({
      where: { sectionId },
      orderBy: { revision: "desc" },
    });
    if (latest?.revision !== revision)
      throw new ServiceError("此段已有更新，请刷新再修改", 409);
    if (new Set(questions.map((q) => q.questionId)).size !== questions.length)
      throw new ServiceError("同一段落只能引用一道题的一个版本", 400);
    if (
      questions.length &&
      (await tx.questionVersion.count({
        where: {
          OR: questions.map((q) => ({
            id: q.versionId,
            questionId: q.questionId,
          })),
        },
      })) !== questions.length
    )
      throw new ServiceError("引用题目重复或版本不匹配", 400);
    await tx.teachingSectionRevision.create({
      data: {
        sectionId,
        revision: revision + 1,
        title,
        body,
        depth,
        tagsJson: JSON.stringify([...new Set(tags)]),
        questionsJson: JSON.stringify(questions),
        status: share ? "shared" : "private",
      },
    });
    return { revision: revision + 1 };
  });
}
export async function teachingDocumentSections(
  query: z.infer<typeof outlineOperation>,
  local = false,
) {
  const { documentId, sectionId, search, tag, questionId, offset = 0 } = query;
  const rows = await latestTeachingSections({ documentId, textbook: false });
  const terms = search?.trim().split(/\s+/).map(searchText).filter(Boolean) ?? [];
  let currentDocument = "";
  let parents: { depth: number; title: string; id: string }[] = [];
  const list = rows.flatMap((r) => {
    if (r.documentId !== currentDocument) {
      parents = [];
      currentDocument = r.documentId;
    }
    parents = parents.filter((p) => p.depth < r.depth);
    if (!local && r.status !== "shared") return [];
    const ancestry = parents;
    parents = [...parents, { depth: r.depth, title: r.title, id: r.sectionId }];
    if (sectionId && sectionId !== r.sectionId) return [];
    const current = view(r);
    if (
      (tag && !current.tags.includes(tag)) ||
      (questionId &&
        !current.questions.some((q) => q.questionId === questionId))
    )
      return [];
    if (terms.length) {
      // Require all terms within one authorized section, including its visible ancestry.
      const fields = [
        r.documentTitle, ...ancestry.map(a=>a.title), current.title, current.body, ...current.tags,
      ].map(searchText);
      if (!terms.every(t=>fields.some(f=>f.includes(t)))) return [];
    }
    return [
      {
        documentId: r.documentId,
        documentTitle: r.documentTitle,
        ancestry,
        kind: r.kind,
        sectionId: r.sectionId,
        ordinal: r.ordinal,
        locator: r.locator,
        ...current,
        body: sectionId ? current.body : undefined,
        needsText: !current.body,
        assetId: local ? r.assetId : undefined,
      },
    ];
  });
  return {
    total: list.length,
    sections: list.slice(offset, offset + 40),
    nextOffset: offset + 40 < list.length ? offset + 40 : null,
  };
}
type OutlineQuery = z.infer<typeof outlineOperation>;
type TextbookFilter = "kind" | "view" | "edition" | "volume" | "pdfPage" | "printedPage";
type LegacyOutlineQuery = Omit<OutlineQuery, TextbookFilter> & Partial<Record<TextbookFilter, never>>;
export function teachingOutline(query: LegacyOutlineQuery, local?: boolean): ReturnType<typeof teachingDocumentSections>;
export function teachingOutline(query: OutlineQuery & { kind: "textbook" }, local?: boolean): Promise<TextbookResult>;
export function teachingOutline(query: OutlineQuery, local?: boolean): Promise<TextbookResult | Awaited<ReturnType<typeof teachingDocumentSections>>>;
export async function teachingOutline(query: OutlineQuery, local = false) {
  if (query.kind === "textbook" || query.view || query.edition || query.volume || query.pdfPage || query.printedPage) {
    return readTextbooks(query, local);
  }
  return teachingDocumentSections(query, local);
}

export async function sectionHistory(sectionId: string) {
  const s = await prisma.teachingSection.findFirst({
    where: { id: sectionId, document: { kind: { not: "textbook" } } },
    include: { revisions: { orderBy: { revision: "desc" } } },
  });
  if (!s) throw new ServiceError("没有找到此节教学资料", 404);
  return { original: s.originalText, revisions: s.revisions.map(view) };
}
