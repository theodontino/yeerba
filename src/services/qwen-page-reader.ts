import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import type { ParsedPageInfo } from "@/lib/question-bank/paper-parser";
import { blockProgramIntake } from "./intake-policy";

export function transcribedPage(page: ParsedPageInfo, reply: string): ParsedPageInfo {
  const textLines: ParsedPageInfo["textLines"] = [];
  const diagramHints: ParsedPageInfo["diagramHints"] = [];
  const body = reply.trim().replace(/^```(?:text|plaintext|markdown)?\s*\n|\n```$/g, "").trim();
  const headers = [...body.matchAll(/^[ \t]*@\s*(\d+)\s*[,，]\s*(\d+)\s*[,，]\s*(\d+)\s*[,，]\s*(\d+)[ \t]+(text|figure|answer|analysis)[ \t]*\r?$/gm)];
  if (!headers.length || headers[0].index !== 0 || !permittedIntakeText(body))
    throw Error("原页文字或分块需核对");
  for (const [i, header] of headers.entries()) {
    const [left, top, right, bottom] = header.slice(1, 5).map(Number);
    const kind = header[5];
    const text = body.slice(header.index! + header[0].length, headers[i+1]?.index).trim();
    if (right <= left || bottom <= top || right > 1000 || bottom > 1000 || /^@/m.test(text))
      throw Error("原页位置需核对");
    if ((!text && kind !== "figure") || !permittedIntakeText(text)) throw Error("原页内容需核对");
    const rect = {
      page: page.pageNumber, x: page.width * left / 1000, y: page.height * top / 1000,
      w: page.width * (right - left) / 1000, h: page.height * (bottom - top) / 1000,
    };
    if (kind === "figure") diagramHints.push({page: page.pageNumber, label: "picture", rect});
    textLines.push({text: text || "〔见原图〕", page: rect.page, x:rect.x, y:rect.y, width:rect.w, height:rect.h, kind});
  }
  // Keep native answer masks attached to their own block, never another question.
  const masks = page.textLines.flatMap(line => line.overprints ?? []);
  for (const mask of masks) {
    const {x,y,w,h} = mask.rect;
    const matches = textLines.filter(l => x+w/2 >= l.x && x+w/2 <= l.x+l.width &&
      y+h/2 >= l.y && y+h/2 <= l.y+l.height);
    if (matches.length !== 1) throw Error("填答位置待核对");
    (matches[0].overprints ??= []).push(mask);
  }
  return { ...page, hasText: true, textLines, diagramHints };
}

export async function readOriginalPages(..._legacy: unknown[]): Promise<never> {
  return blockProgramIntake();
}
