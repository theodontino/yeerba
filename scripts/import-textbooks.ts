import { execFile } from "node:child_process";
import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  textbookEdition, textbookVolume, textbookVolumes,
  type TextbookContentsEntry, type TextbookLocator,
} from "@/lib/contracts/teaching-documents";
import { storeTextbookOriginal } from "@/services/textbook-original-storage";
import { prisma } from "@/lib/prisma";

const exec = promisify(execFile);
const maxOutput = 24 * 1024 * 1024;
const chineseOrdinal = "[一二三四五六七八九十百0-9]+";
const chapterStart = new RegExp(`^第\\s*${chineseOrdinal}\\s*章`);
const unitStart = new RegExp(`^第\\s*${chineseOrdinal}\\s*(?:节|单元)`);
const topicStart = /^专题\s*([0-9]+)(?:\s+(\d+))?\s*$/;
const tocHeader = /^(?:CONTENTS\s*)?目\s*录$/i;
const appendixStart = /^(?:附\s*录|[ⅠⅡⅢⅣⅤⅥ]|[IVX]{1,4}(?=\s))/;
const noText = (text: string) => (text.match(/[\p{L}]/gu) ?? []).length < 12;

type Book = Pick<TextbookLocator, "edition" | "volume">;
type Contents = TextbookContentsEntry & { printedPage: number };
const contentsOverrides = z.record(z.string(), z.array(z.strictObject({
  title: z.string().trim().min(1).max(200), depth: z.int().min(1).max(6), printedPage: z.int().positive(),
})));
const clean = (line: string) => line.replace(/[\0-\x08\x0e-\x1f\uFFFD]/g, "").trim();
const linesOf = (text: string) => text.split(/\r?\n/).map(clean).filter(Boolean);
const titleOf = (line: string) => line.replace(/\s{2,}/g, " ").replace(/第\s*([0-9一二三四五六七八九十]+)\s*(章|节|单元)/g, "第$1$2").trim();

function printedPages(pages: string[]) {
  const offsets = new Map<number, number[]>();
  for (const [i, page] of pages.entries()) {
    const last = linesOf(page).at(-1) ?? "";
    const candidates = [last.match(/^(\d{1,3})(?=\s|$)/), last.match(/(?:^|\s)(\d{1,3})$/)];
    for (const number of new Set(candidates.flatMap((candidate) => candidate ? [Number(candidate[1])] : []))) {
      const offset = i + 1 - number;
      if (number < 1 || offset < 0 || offset > 32) continue;
      const group = offsets.get(offset) ?? [];
      group.push(i + 1);
      offsets.set(offset, group);
    }
  }
  const best = [...offsets].sort((a, b) => b[1].length - a[1].length)[0];
  if (!best || best[1].length < Math.max(5, pages.length * 0.4)) throw new Error("无法从印刷页脚确认页码");
  const [offset, matches] = best;
  const afterword = pages.findIndex((page, i) => i >= pages.length * 0.8 && /^后\s*记$/.test(linesOf(page)[0] ?? ""));
  return { offset, lastPrinted: Math.min((matches.at(-1) ?? 0) - offset, afterword < 0 ? Infinity : afterword - offset) };
}

function printedReference(line: string) {
  const match = /(?:\s|[.…/／])([0-9]{1,3})\s*$/.exec(line);
  if (!match) return;
  const title = line.slice(0, match.index).split(/[.…]{2,}|…/)[0].replace(/[.…/／\s]+$/, "");
  return { title, printedPage: Number(match[1]) };
}

function sujiaoContents(lines: string[]): Contents[] {
  const result: Contents[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const topic = topicStart.exec(line);
    if (topic) {
      const titleParts = [];
      let printedPage = Number(topic[2]) || undefined;
      while (i + 1 < lines.length && !unitStart.test(lines[i+1]) && !topicStart.test(lines[i+1]) && !appendixStart.test(lines[i+1])) {
        const next = lines[++i];
        if (/^\d{1,3}$/.test(next)) printedPage = Number(next);
        else {
          const parsed = printedReference(next);
          if (parsed?.title) printedPage = parsed.printedPage;
          titleParts.push(parsed?.title || next);
        }
      }
      if (printedPage && titleParts.length) result.push({ title: titleOf(`专题${topic[1]} ${titleParts.join("")}`), printedPage, depth: 1 });
      continue;
    }
    if (!unitStart.test(line) && !appendixStart.test(line)) continue;
    const parsed = printedReference(line);
    if (parsed?.title) result.push({ ...parsed, title: titleOf(parsed.title), depth: unitStart.test(line) ? 2 : 1 });
  }
  return result;
}

function textbookContents(edition: Book["edition"], lines: string[]): Contents[] {
  if (edition === "苏教版") return sujiaoContents(lines);
  const result: Contents[] = [];
  let pending: { title: string; depth: number } | undefined;
  for (let line of lines) {
    if (/^\d{1,3}$/.test(line) || tocHeader.test(line) || /^—+$/.test(line)) continue;
    // In one layout the TOC shares its left column with molecule artwork.
    const pepHeading = /第\s*[一二三四五六七八九十]+\s*[章节]/.exec(line);
    if (edition === "人教版" && pepHeading && pepHeading.index > 0) line = line.slice(pepHeading.index);
    const chapter = chapterStart.test(line);
    const startsSection = unitStart.test(line) || /^\d{1,2}\.\d{1,2}\s/.test(line) ||
      /^(?:整理与提升|实验活动|本章复习|项目学习活动|微项目|本章自我评价)/.test(line);
    const startsAppendix = appendixStart.test(line) || /^(?:元素周期表|\d[.、]\s)/.test(line);
    const intro = /^(?:绪\s*言|引\s*言)/.test(line);
    const parsed = printedReference(line);
    if (edition === "鲁科版" && chapter) {
      pending = { title: titleOf(line), depth: 1 };
      continue;
    }
    if (chapter || startsSection || startsAppendix || intro) {
      if (edition === "鲁科版" && startsSection && pending?.depth === 1 && parsed) {
        result.push({ ...pending, printedPage: Math.max(1, parsed.printedPage - 1) });
      }
      const depth = startsSection ? 2 : 1;
      if (parsed?.title) {
        result.push({ ...parsed, title: titleOf(parsed.title), depth });
        pending = undefined;
      } else {
        pending = { title: titleOf(line), depth };
      }
    } else if (pending && /^\p{Script=Han}|^[—–-]/u.test(line) && line.length < 120) {
      if (parsed?.title) {
        result.push({ title: titleOf(pending.title + " " + parsed.title), depth: pending.depth, printedPage: parsed.printedPage });
        pending = undefined;
      } else if (edition === "鲁科版") {
        pending.title = titleOf(pending.title + " " + line);
      }
    }
    if (edition === "人教版" && /^●/.test(line)) break;
  }
  return result;
}

function buildSections(book: Book, pages: string[], manualContents?: Contents[]) {
  const { offset, lastPrinted } = printedPages(pages);
  const pageLines = pages.map(linesOf);
  const heading = pageLines.findIndex((lines, i) => i < 12 && lines.some((line) => tocHeader.test(line)));
  if (!manualContents && heading < 0 && book.edition !== "苏教版") throw new Error("找不到教材目录页");
  const start = book.edition === "苏教版" ? offset - 2 : heading;
  const end = book.edition === "人教版" ? Math.max(heading + 1, offset) + Number(book.volume === "必修第一册") : offset;
  const ordered = (manualContents ?? textbookContents(book.edition, pageLines.slice(start, end).flat())).sort((a, b) => a.printedPage - b.printedPage);
  if (ordered.filter((entry) => entry.depth === 1).length < 3 || ordered.filter((entry) => entry.depth === 2).length < 5) {
    throw new Error(`${book.edition} ${book.volume} 的目录不完整（${ordered.length} 条）。请对照原件，用 --contents-overrides 补入已核对的目录。`);
  }
  if (ordered.some((entry) => entry.printedPage + offset > pages.length)) throw new Error("目录页码超出教材总页数");
  const last = Math.max(lastPrinted, ordered.at(-1)?.printedPage ?? 0);
  return pages.map((native, index) => {
    const pdfPage = index + 1;
    const printed = pdfPage - offset;
    const printedPage = printed > 0 && printed <= last ? printed : undefined;
    const contents = ordered.filter((entry) => entry.printedPage === printedPage).map(({ title, depth }) => ({ title, depth }));
    const textSource: TextbookLocator["textSource"] = noText(native) ? "image" : "pdf_text";
    const body = native.replace(/\0/g, "").trim();
    const locator: TextbookLocator = { ...book, pdfPage, printedPage, textSource, contents: contents.length ? contents : undefined };
    return { locator, body, title: contents[0]?.title ?? (pdfPage === 1 ? "封面" : printedPage ? `印刷页 ${printedPage}` : `PDF 第 ${pdfPage} 页`) };
  });
}

async function parseBook(filename: string, book: Book, manualContents?: Contents[]) {
  const { stdout } = await exec("pdftotext", ["-layout", "-enc", "UTF-8", filename, "-"], { maxBuffer: maxOutput, timeout: 120_000 });
  const pages = stdout.split("\f");
  if (!pages.at(-1)?.trim()) pages.pop();
  if (!pages.length) throw new Error("没有读到教材页");
  return buildSections(book, pages, manualContents);
}

async function main() {
  const { values } = parseArgs({ options: { directory: { type: "string" }, share: { type: "boolean" }, "contents-overrides": { type: "string" } } });
  if (!values.directory || !process.env.DATABASE_URL?.startsWith("file:") || !process.env.STUDENT_TRACK_MEDIA_ROOT) {
    throw new Error("用法：显式设置 DATABASE_URL=file:/…、STUDENT_TRACK_MEDIA_ROOT 后，运行 node --import tsx scripts/import-textbooks.ts --directory <教材总目录> [--share] [--contents-overrides <目录 JSON>]");
  }
  const root = await realpath(values.directory);
  const overrides = values["contents-overrides"]
    ? contentsOverrides.parse(JSON.parse(await readFile(values["contents-overrides"], "utf8"))) : {};
  const items: (Book & { filename: string })[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const edition = textbookEdition.safeParse(e.name);
    if (!e.isDirectory() || !edition.success) continue;
    const directory = path.join(root, e.name);
    for (const f of await readdir(directory, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.toLowerCase().endsWith(".pdf")) continue;
      const name = f.name.replace(/\s+/g, "");
      const volume = textbookVolume.options.find((volume) => name.includes(volume));
      if (!volume) throw new Error(`无法从文件名识别 ${e.name} 教材册次`);
      items.push({ edition: edition.data, volume, filename: path.join(directory, f.name) });
    }
  }
  if (!items.length) throw new Error("没有找到按版本目录和册次命名的 PDF 教材");
  if (new Set(items.map(({ edition, volume }) => `${edition}/${volume}`)).size !== items.length) {
    throw new Error("同一版本册次含多份 PDF，请先选择要导入的文件");
  }
  for (const { filename, ...book } of items) {
    const asset = await storeTextbookOriginal(filename);
    const existing = await prisma.teachingDocument.findUnique({
      where: { sha256_kind: { sha256: asset.sha256, kind: "textbook" } },
      select: { id: true, _count: { select: { sections: true } } },
    });
    const title = `${book.edition} · ${textbookVolumes[book.volume]}`;
    if (existing) {
      console.log(`${title} · 保留已有 ${existing._count.sections} 页及共享状态`);
      continue;
    }
    const sections = await parseBook(filename, book, overrides[`${book.edition}/${book.volume}`]);
    await prisma.teachingDocument.create({
      data: {
        kind: "textbook", title, sha256: asset.sha256, originalAssetId: asset.id,
        sections: { create: sections.map(({ locator, title, body }) => ({
          ordinal: locator.pdfPage, locator: JSON.stringify(locator), originalText: body,
          revisions: { create: { revision: 1, title, body, depth: 1,
            status: values.share ? "shared" : "private", tagsJson: "[]", questionsJson: "[]" } },
        })) },
      },
    });
    console.log(`${title} · ${sections.length} 页 · ${sections.reduce((n, s) => n + (s.locator.contents?.length ?? 0), 0)} 个目录定位 · ${sections.filter(s => s.locator.textSource === "image").length} 页仅原图`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "教材导入失败");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
