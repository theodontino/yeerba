import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { requireB5Actor } from "@/lib/b5-teacher-access";
import { ApiError, safeApiError } from "@/lib/api-errors";
import { ZodError } from "zod";
import { outlineOperation } from "@/lib/contracts/teaching-documents";
import { questionBankRouteError } from "@/lib/question-bank/route-helpers";
import { importTeachingFile, saveSection, teachingOutline, sectionHistory } from "@/services/teaching-documents";
import { readTextbooks, setTextbookSharing, textbookOriginal, textbookPageJpeg } from "@/services/textbook-reader";
import { ServiceError } from "@/services/service-error";

const privateResponse = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function routeError(error: unknown, fallback: string) {
  const safe = error instanceof ApiError || error instanceof ServiceError || error instanceof ZodError
    ? error : safeApiError(error, fallback);
  const response = questionBankRouteError(safe, fallback);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

async function originalResponse(req: Request, documentId: string) {
  const original = await textbookOriginal(documentId);
  const headers = new Headers({
    ...privateResponse,
    "Accept-Ranges": "bytes",
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(original.title + ".pdf")}`,
  });
  const range = req.headers.get("range");
  let start = 0, end = original.size - 1;
  if (range) {
    const parsed = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (parsed?.[1]) {
      start = Number(parsed[1]);
      if (parsed[2]) end = Math.min(end, Number(parsed[2]));
    } else if (parsed?.[2]) {
      start = Math.max(0, original.size - Number(parsed[2]));
    }
    if (!parsed || (!parsed[1] && !parsed[2]) || !Number.isSafeInteger(start) || start > end) {
      headers.set("Content-Range", `bytes */${original.size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${original.size}`);
  }
  headers.set("Content-Length", String(end - start + 1));
  const stream = Readable.toWeb(createReadStream(original.filename, { start, end }));
  return new Response(stream as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers });
}

export async function GET(req: Request) {
  try {
    if (req.headers.has("authorization") || req.headers.get("x-st-caller-kind")?.trim() === "agent") {
      throw new ServiceError("助教请从教学资料工具读取已共享内容", 403);
    }
    const p = new URL(req.url).searchParams;
    const original = p.get("original");
    if (original) return await originalResponse(req, original);
    const pageImage = p.get("pageImage");
    if (pageImage) {
      const pdfPage = Number(p.get("pdfPage"));
      await readTextbooks({ operation: "get_teaching_outline", kind: "textbook", view: "page", documentId: pageImage, pdfPage }, true);
      const image = await textbookPageJpeg(pageImage, pdfPage);
      return new Response(new Uint8Array(image), { headers: { ...privateResponse, "Content-Type": "image/jpeg" } });
    }
    const sectionId = p.get("sectionId");
    if (sectionId && p.get("kind") !== "textbook") {
      const [history, outline] = await Promise.all([
        sectionHistory(sectionId), teachingOutline({ operation: "get_teaching_outline", sectionId }, true),
      ]);
      return Response.json({ ...history, section: outline.sections[0] }, { headers: privateResponse });
    }
    const result = await teachingOutline(outlineOperation.parse({
          operation: "get_teaching_outline",
          kind: p.get("kind") || undefined,
          view: p.get("view") || undefined,
          edition: p.get("edition") || undefined,
          volume: p.get("volume") || undefined,
          documentId: p.get("documentId") || undefined,
          sectionId: sectionId || undefined,
          offset: Number(p.get("offset") || 0),
          search: p.get("search") || undefined,
          pdfPage: p.has("pdfPage") ? Number(p.get("pdfPage")) : undefined,
          printedPage: p.has("printedPage") ? Number(p.get("printedPage")) : undefined,
        }), true);
    return Response.json(result, { headers: privateResponse });
  } catch (e) {
    return routeError(e, "无法读取教学目录");
  }
}

export async function POST(req: Request) {
  try {
    await requireB5Actor(req.headers);
    if (req.headers.get("content-type")?.includes("multipart/form-data")) {
      const form = await req.formData(), file = form.get("file");
      if (!(file instanceof File)) return Response.json({ error: "请选择文件" }, { status: 400 });
      return Response.json(await importTeachingFile(file.name, Buffer.from(await file.arrayBuffer()), form.get("kind")));
    }
    const raw = await req.json();
    if (raw?.action === "set_textbook_sharing") return Response.json(await setTextbookSharing(raw), { headers: privateResponse });
    return Response.json(await saveSection(raw));
  } catch (e) {
    return routeError(e, "无法保存，请核对文件格式或刷新版本");
  }
}
