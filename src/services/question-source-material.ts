import { readMaterialMeta } from "./source-questions";
import { parseStoredMaterialMeta, type StoredMaterialPagesMeta } from "./material-meta";
import { createHash } from "node:crypto";
import { type SourceKind } from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import {
  detectStudentAnswerLeakMarkers,
  inferSourceKindFromMime,
  parseSourceMaterial,
  type ParsedSourceMaterial,
} from "@/lib/question-bank/paper-parser";
import { ServiceError } from "./service-error";
import { storeQuestionAsset } from "@/services/question-asset-storage";

export class StudentAnswerLeakError extends Error {
  readonly markers: string[];

  constructor(message: string, markers: string[] = []) {
    super(message);
    this.name = "StudentAnswerLeakError";
    this.markers = markers;
  }
}

// Word paragraphs can be cited without page coordinates. Never treat a
// damaged PDF, or a filename alone, as a native document.
export function hasIntakeSource(meta: StoredMaterialPagesMeta, mimeType: string) {
  if (meta.pageRasterAssetIds.length) return true;
  return mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    && meta.pages.length === 1 && meta.pages[0].textLines.some(l => l.text.trim());
}

export interface IngestSourceMaterialInput {
  title: string;
  sourceKind?: SourceKind;
  mimeType: string;
  buffer: Buffer;
  pageImages?: Buffer[];
  originNote?: string;
  usageScope?: string;
}

export interface IngestSourceMaterialResult {
  material: {
    id: string;
    sha256: string;
    title: string;
    sourceKind: SourceKind;
    fileAssetId: string;
    mimeType: string;
    pageCount: number | null;
    usageScope: string;
    originNote: string | null;
    createdAt: string;
  };
  parsed: Omit<ParsedSourceMaterial, "pageCount" | "generatedPageImages"> & { pageCount: number | null };
  pageRasterAssetIds: string[];
  embeddedImageAssetMap: Record<string, string>;
  deduplicated: boolean;
}

export function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function detectImageMime(buffer: Buffer): string {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buffer.toString("utf8", 0, 256).includes("<svg")) return "image/svg+xml";
  return "image/png";
}

export function parseJsonArray<T>(raw: string | null | undefined, fallback: T[] = []): T[] {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

export function assertCleanPrompt(shared: string | null, stem: string, choices: string[] = []) {
  const markers = [shared ?? "", stem, ...choices].flatMap(detectStudentAnswerLeakMarkers);
  if (markers.length)
    throw new StudentAnswerLeakError("题干、选项或共用题干包含疑似学生作答标记，禁止混入干净题面", markers);
}

export async function ingestSourceMaterial(
  input: IngestSourceMaterialInput,
): Promise<IngestSourceMaterialResult> {
  const kind = inferSourceKindFromMime(input.mimeType);
  if (input.sourceKind && input.sourceKind !== kind) throw new ServiceError("材料类型与原件格式不符", 400);
  const sha256 = sha256Hex(input.buffer);
  const existing = await prisma.sourceMaterial.findUnique({ where: { sha256 } });
  if (existing && existing.mimeType !== input.mimeType) throw new ServiceError("补录材料类型不一致", 409);
  const cached=existing?parseStoredMaterialMeta(existing.pagesJson):null;
  if (existing && !input.pageImages?.length && (cached?.intake||cached?.review ||
      !!cached?.questions.length || (kind === "pdf" &&
      typeof existing.pageCount === "number" && existing.pageCount > 0 &&
      parseStoredMaterialMeta(existing.pagesJson).pageRasterAssetIds.length >= existing.pageCount))) {
    const meta = await readMaterialMeta(existing.pagesJson);
    return {
      material: {
        id: existing.id,
        sha256: existing.sha256,
        title: existing.title,
        sourceKind: existing.sourceKind as SourceKind,
        fileAssetId: existing.fileAssetId,
        mimeType: existing.mimeType,
        pageCount: existing.pageCount,
        usageScope: existing.usageScope,
        originNote: existing.originNote,
        createdAt: existing.createdAt.toISOString(),
      },
      parsed: {
        title: existing.title,
        sourceKind: existing.sourceKind as SourceKind,
        pageCount: existing.pageCount,
        needsManualRegion: meta.needsManualRegion,
        manualRegionReason: meta.manualRegionReason,
        pages: meta.pages,
        questions: meta.questions,
        embeddedImages: [],
        leakedMarkersFound: [],
      },
      pageRasterAssetIds: meta.pageRasterAssetIds,
      embeddedImageAssetMap: meta.embeddedImageAssetMap,
      deduplicated: true,
    };
  }

  if(existing && (cached?.review||cached?.intake))throw new ServiceError("已有审核草稿，不能用新页图覆盖，请保留原件另存修订",409);
  const inferredKind = kind;
  const fileAsset = await storeQuestionAsset(input.buffer, "source_material", input.mimeType);
  const parsed = await parseSourceMaterial({
    buffer: input.buffer,
    mimeType: input.mimeType,
    title: input.title,
    pageImages: input.pageImages,
  });
  if (cached?.questions.length) throw new ServiceError("原件已有题目，请保留当前结果，不可覆盖。",409);
  const pageImages = input.pageImages?.length ? input.pageImages : parsed.generatedPageImages;

  const pageRasterAssetIds: string[] = [];
  if (pageImages && pageImages.length > 0) {
    for (const pageBuf of pageImages) {
      const rasterAsset = await storeQuestionAsset(pageBuf, "page_raster", detectImageMime(pageBuf));
      pageRasterAssetIds.push(rasterAsset.id);
    }
  } else if (inferredKind === "image") {
    pageRasterAssetIds.push(fileAsset.id);
  }

  if (existing) {
    const prior = parseStoredMaterialMeta(existing.pagesJson).pageRasterAssetIds;
    if (prior.some((id, index) => id && id !== pageRasterAssetIds[index])) {
      throw new ServiceError("补录须按页序提供完整页图，不能替换或丢弃已有页面", 409);
    }
  }
  const embeddedImageAssetMap: Record<string, string> = {};
  for (const img of parsed.embeddedImages) {
    const asset = await storeQuestionAsset(img.buffer, "diagram_crop", img.mimeType);
    embeddedImageAssetMap[img.key] = asset.id;
  }

  const pagesMeta: StoredMaterialPagesMeta = {
    version: 1,
    layoutPending: true,
    needsManualRegion: parsed.needsManualRegion,
    manualRegionReason: parsed.manualRegionReason,
    pageRasterAssetIds,
    embeddedImageAssetMap,
    pages: parsed.pages,
    ...(parsed.word ? { word: parsed.word } : {}),
    questions: parsed.questions,
  };

  if (existing) {
    const updated = await prisma.sourceMaterial.updateMany({
      where: { id: existing.id, pagesJson: existing.pagesJson },
      data: { pagesJson: JSON.stringify(pagesMeta), pageCount: Math.max(1, parsed.pageCount) },
    });
    if (!updated.count) throw new ServiceError("材料已更新，请重新读取", 409);
  }
  const created = await prisma.sourceMaterial.upsert({
    where: { sha256 },
    create: {
      sha256,
      title: input.title,
      sourceKind: inferredKind,
      fileAssetId: fileAsset.id,
      mimeType: input.mimeType,
      pageCount: Math.max(1, parsed.pageCount),
      usageScope: input.usageScope ?? "private_teaching",
      originNote: input.originNote ?? null,
      pagesJson: JSON.stringify(pagesMeta),
    },
    update: {},
  });

  const { generatedPageImages: _generatedPageImages, ...publicParsed } = parsed;
  void _generatedPageImages;
  return {
    material: {
      id: created.id,
      sha256: created.sha256,
      title: created.title,
      sourceKind: created.sourceKind as SourceKind,
      fileAssetId: created.fileAssetId,
      mimeType: created.mimeType,
      pageCount: created.pageCount,
      usageScope: created.usageScope,
      originNote: created.originNote,
      createdAt: created.createdAt.toISOString(),
    },
    parsed: publicParsed,
    pageRasterAssetIds,
    embeddedImageAssetMap,
    deduplicated: Boolean(existing),
  };
}
