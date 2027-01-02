import { createHash } from "node:crypto";
import sharp from "sharp";
import { spawn } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import { isImageBasedPrompt } from "@/lib/question-bank/semantic-ir";
import { promptLayout, wholePromptImage } from "@/lib/question-bank/prompt-layout";
import { typeset } from "@/lib/question-bank/typeset";
import { appearanceImages, imageRoles, optionLines } from "@/lib/question-bank/paper-images";
import type { PaperReview } from "@/lib/contracts/paper-catalog";
import { exposedSolution, promptConcerns } from "@/lib/question-bank/prompt-safety";
import { prisma } from "@/lib/prisma";
import {
  ensureBmpDisplayDerivative,
  findDisplayDerivativeForAsset,
  isBmpMimeType,
  QuestionAssetFileMissingError,
  QuestionAssetNotFoundError,
  readQuestionAsset,
} from "./question-asset-storage";
import { getSessionQuestionShortlist } from "./session-question-shortlist";
import { ServiceError } from "./service-error";

const PdfTargetSchema = z.object({
  questionId: z.string(),
  versionId: z.string().nullable().optional(),
});

const BankPdfTargetsSchema = z.object({
  mode: z.enum(["teacher", "student"]),
  targets: z.array(PdfTargetSchema).min(1).max(100),
  paperTitle: z.string().trim().min(1).max(200).optional(),
  lesson: z.object({
    title: z.string().trim().min(1),
    goal: z.string().trim().min(1),
    walkMinutes: z.number().int().nonnegative().optional(),
    carryMinutes: z.number().int().nonnegative().optional(),
    activities: z.array(z.object({
      role: z.string().trim().min(1),
      minutes: z.number().int().positive(),
      instruction: z.string().trim(),
    })).max(100),
  }).optional(),
}).refine(
  ({ targets, lesson }) => !lesson || targets.length === lesson.activities.length,
  { message: "教学环节必须与导出题目逐一对应", path: ["lesson", "activities"] },
);

const DISALLOWED_STUDENT_PROMPT_ASSET_KINDS = new Set([
  "response_crop",
  "page_raster",
  "source_material",
]);
const UNRESOLVED_FORMULA_PLACEHOLDER_RE = /\[(?:FORMULA|UNRECOVERABLE_FORMULA)\]/i;
const UNRESOLVED_STUDENT_IMAGE_PLACEHOLDER_RE = /\[(?:IMAGE|原图|SEE_IMAGE|OCR待补|待识别|缺图|配图待补|图缺失)\]/i;

function matchesAssetImageTarget(
  targetPart: string | null,
  assetId: string,
  isOriginal: boolean,
  totalAssetCount: number,
): boolean {
  return (
    targetPart === assetId ||
    (isOriginal && targetPart === "original_image") ||
    (totalAssetCount === 1 && !targetPart)
  );
}

function assertVerifiedStudentPromptOriginalAsset(params: {
  assetId: string;
  assetRecord: { id: string; assetKind: string; mimeType: string } | undefined;
  activeImageAnns: Array<{
    targetPart: string | null;
    source: string;
    tag: string;
    description: string | null;
  }>;
  isOriginal: boolean;
  totalAssetCount: number;
}): void {
  const { assetId, assetRecord, activeImageAnns, isOriginal, totalAssetCount } = params;
  if (!assetRecord) {
    throw new ServiceError(`缺少或无效的题图资产: ${assetId}`, 400);
  }
  if (DISALLOWED_STUDENT_PROMPT_ASSET_KINDS.has(assetRecord.assetKind)) {
    throw new ServiceError(
      `学生讲义禁止直接嵌入原卷整页或作答裁剪资产 (${assetRecord.assetKind}): ${assetId}`,
      400,
    );
  }
  const teacherAnns = activeImageAnns.filter(
    (a) =>
      a.source === "teacher" &&
      matchesAssetImageTarget(a.targetPart, assetId, isOriginal, totalAssetCount),
  );
  const picked = teacherAnns[teacherAnns.length - 1] ?? null;
  if (!picked) {
    throw new ServiceError(
      `学生讲义所需题图缺少教师核验的图意标注: ${assetId}`,
      400,
    );
  }
  if (picked.tag === "unreadable_diagram") {
    throw new ServiceError(
      `题图被标记为不可辨识，无法导出学生讲义: ${assetId}`,
      400,
    );
  }
  if (picked.tag === "verified_diagram") {
    if (!picked.description?.trim()) {
      throw new ServiceError(
        `教师已核验题图缺少图意描述，无法导出学生讲义: ${assetId}`,
        400,
      );
    }
    return;
  }
  if (picked.tag !== "decorative_diagram") {
    throw new ServiceError(
      `学生讲义所需题图标注状态无效 (${picked.tag}): ${assetId}`,
      400,
    );
  }
}

export type PrintPicture = { mime: string; data: string; width: number; density?: number };

// Decode using the app's existing image library. A new Mac does not have to
// install a Python image package to print a worksheet or a blank answer card.
export async function printPicture(buffer: Buffer): Promise<PrintPicture> {
  try {
    const image = sharp(buffer, { limitInputPixels: 100_000_000, failOn: "warning" });
    const { format, width, density } = await image.metadata();
    if (!width || !["png","jpeg","webp","gif"].includes(format)) throw Error("unsupported");
    // Metadata alone can be valid for a truncated file. Force a bounded decode.
    await image.resize(1,1,{fit:"inside"}).raw().toBuffer();
    return { mime: "image/" + format, width, density, data: buffer.toString("base64") };
  } catch {
    throw new ServiceError("题图无法读取或格式不支持，请回到原题核对。",400);
  }
}

export async function loadQuestionImageAsset(assetId: string): Promise<Buffer> {
  try {
    const { asset, buffer } = await readQuestionAsset(assetId);
    if (
      asset.assetKind === "response_crop" ||
      !asset.mimeType.startsWith("image/") ||
      buffer.length !== asset.sizeBytes || createHash("sha256").update(buffer).digest("hex") !== asset.sha256
    ) {
      throw new ServiceError(`缺少或无效的题图资产: ${assetId}`, 400);
    }
    if (isBmpMimeType(asset.mimeType)) {
      const existingDeriv = await findDisplayDerivativeForAsset(assetId);
      if (existingDeriv) {
        return existingDeriv.buffer;
      }
      const derivResult = await ensureBmpDisplayDerivative(assetId);
      if (derivResult.status !== "ready") {
        throw new ServiceError(
          `BMP 题图转换失败，无法导出: ${assetId} (${derivResult.reason})`,
          400,
        );
      }
      const loaded = await readQuestionAsset(derivResult.derivativeAsset.id);
      return loaded.buffer;
    }
    return buffer;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if (
      error instanceof QuestionAssetNotFoundError ||
      error instanceof QuestionAssetFileMissingError
    ) {
      throw new ServiceError(`缺少或无效的题图资产: ${assetId}`, 400);
    }
    throw error;
  }
}

export async function renderBankDocument(payload: unknown, approvedPaper?: PaperReview): Promise<Buffer> {
  const { mode, targets, lesson, paperTitle } = BankPdfTargetsSchema.parse(payload);
  if (lesson && paperTitle) throw new ServiceError("独立试卷不能携带伪课堂安排", 400);
  const items: Record<string, unknown>[] = [];
  let size = 0;
  // Batch metadata once per paper. Preserve order and repeated questions.
  const questions = await prisma.question.findMany({
    where: { id: { in: targets.map(t => t.questionId) } },
    select: { id: true, currentVersionId: true, appearances: {
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { origin: true, originalJson: true, imagesJson: true },
    } },
  });
  const byQuestion = new Map(questions.map(q => [q.id, q]));
  const selected = targets.map(({questionId,versionId}) => {
    const question = byQuestion.get(questionId);
    const id = versionId ?? question?.currentVersionId;
    if (!question || !id) throw new ServiceError("题目不存在", 404);
    return {question, id};
  });
  const versions = await prisma.questionVersion.findMany({
    where: { id: { in: selected.map(t => t.id) }, questionId: { in: [...byQuestion.keys()] } },
    include: { annotations: {
      where: { dimension: "image_semantics", isActive: true },
      orderBy: { createdAt: "asc" },
      select: { targetPart: true, source: true, tag: true, description: true },
    } },
  });
  const byVersion = new Map(versions.map(v => [v.id, v]));
  const assets = new Set<string>();
  for (const v of versions) {
    if (v.originalImageAssetId) assets.add(v.originalImageAssetId);
    for (const id of JSON.parse(v.diagramAssetIdsJson) as string[]) assets.add(id);
  }
  const assetRecords = assets.size ? await prisma.questionAsset.findMany({
    where: { id: { in: [...assets] } }, select: { id: true, assetKind: true, mimeType: true },
  }) : [];
  const assetRecordMap = new Map(assetRecords.map(a => [a.id, a]));
  for (const { question, id: versionId } of selected) {
    const questionId = question.id;
    const v = byVersion.get(versionId);
    if (!v || v.questionId !== questionId)
      throw new ServiceError("指定的题目版本不存在或不属于该题目", 404);
    const entry = question.appearances.find(a => a.origin === "import") ?? question.appearances[0];
    const raw = JSON.parse(entry?.originalJson || "{}");
    const diagrams: string[] = JSON.parse(v.diagramAssetIdsJson);
    const diagramSet = new Set(diagrams.filter(Boolean));
    const orderedAssetIds: string[] = [];
    const seenAssetIds = new Set<string>();
    for (const candidateId of [v.originalImageAssetId, ...diagrams]) {
      if (!candidateId || seenAssetIds.has(candidateId)) continue;
      seenAssetIds.add(candidateId);
      orderedAssetIds.push(candidateId);
    }
    const images: Record<string, PrintPicture> = Object.create(null);
    const refs = appearanceImages(question.appearances);
    let stem = [v.sharedStemText, v.stemText].filter(Boolean).join("\n");
    const parsedOptions = optionLines(v.optionsJson);
    const roles = imageRoles(v, refs);
    const concerns = promptConcerns(stem, parsedOptions);
    if (mode === "student" && concerns.blockers.includes("unsafe_student_text"))
      throw new ServiceError("学生材料疑含答案或私人批注，请检查原题",400);
    if (mode === "student" && concerns.empty.length)
      throw new ServiceError("选项 " + concerns.empty.join("、") + " 只有标号，请先恢复图文",400);
    const scan = wholePromptImage({...v, options: parsedOptions, diagramAssetIds: diagrams});
    if (scan && roles.student.includes(v.originalImageAssetId!)) stem = scan;
    const reviewed = paperTitle && approvedPaper?.items.find(i =>
      i.questionId === questionId && i.versionId === v.id && !i.blockers.length);
    if (roles.unmatched.size || roles.conflict) throw new ServiceError("学生题面有未对应的配图，请检查图文关系",400);
    const imagePrompt = isImageBasedPrompt(v);
    const activeImageAnns = v.annotations;
    for (const id of orderedAssetIds) {
      const keys = [...(roles.refsById.get(id) ?? [])];
      if (roles.teacher.includes(id) && mode === "student") continue;
      if (reviewed && !reviewed.images.includes(id) && !reviewed.answerImages.includes(id)) continue;
      if (keys.length && !roles.student.includes(id) && !roles.teacher.includes(id)) continue;
      const isRequiredDiagram = diagramSet.has(id);
      const isOriginal = id === v.originalImageAssetId;
      const keysReferencedInStem = roles.student.includes(id);
      if (isOriginal && !isRequiredDiagram && !imagePrompt && !keysReferencedInStem) {
        if (mode === "student") {
          continue;
        }
      } else if (mode === "student") {
        // image_semantics verifies diagram readability and clean prompt assets
        // (blocking response_crop/page_raster/source_material), not automated detection
        // of handwritten answers on raw scans — teachers verify clean crop quality on confirmation.
        const assetRecord = assetRecordMap.get(id);
        if (!assetRecord) {
          throw new ServiceError(`缺少或无效的题图资产: ${id}`, 400);
        }
        if (DISALLOWED_STUDENT_PROMPT_ASSET_KINDS.has(assetRecord.assetKind)) {
          throw new ServiceError(
            `学生讲义禁止直接嵌入原卷整页或作答裁剪资产 (${assetRecord.assetKind}): ${id}`,
            400,
          );
        }
        const matchingImageAnns = activeImageAnns.filter((a) =>
          matchesAssetImageTarget(
            a.targetPart,
            id,
            isOriginal,
            orderedAssetIds.length,
          ),
        );
        if (matchingImageAnns.some((a) => a.tag === "unreadable_diagram")) {
          throw new ServiceError(
            `题图被标记为不可辨识，无法导出学生讲义: ${id}`,
            400,
          );
        }
        if ((isOriginal || (lesson && assetRecord.assetKind === "question_crop")) &&
            !(reviewed && reviewed.images.includes(id) && assetRecord.assetKind === "question_crop")) {
          assertVerifiedStudentPromptOriginalAsset({
            assetId: id,
            assetRecord,
            activeImageAnns,
            isOriginal,
            totalAssetCount: orderedAssetIds.length,
          });
        }
      }
      if (!keys.length) {
        keys.push(id);
        if (!scan || stem !== scan) {
          const replaced = imagePrompt ? stem.replace(/\[(?:IMAGE|原图|SEE_IMAGE)\]/gi, "![](" + id + ")") : stem;
          stem = replaced !== stem ? replaced : stem + "\n![](" + id + ")";
        }
      }
      const buffer = await loadQuestionImageAsset(id);
      size += buffer.length * keys.length;
      if (size > 40000000) throw new ServiceError("请分批导出", 400);
      const picture = await printPicture(buffer);
      for (const key of keys) images[key] = picture;
    }
    const layout = promptLayout(stem, scan && stem === scan ? [] : parsedOptions, true);
    stem = layout.stem;
    const options = layout.options;
    const visibleStemAndOptions = [
      ...(lesson ? [lesson.title, ...(mode === "teacher" ? [lesson.goal] : [])] : paperTitle ? [paperTitle] : []),
      stem,
      ...options.map((o: { text: string }) => o.text),
    ].join("\n");
    if ((mode === "student" || lesson || paperTitle) && UNRESOLVED_FORMULA_PLACEHOLDER_RE.test(visibleStemAndOptions)) {
      throw new ServiceError("题目包含未识别公式占位符，无法导出 PDF", 400);
    }
    if (
      mode === "student" &&
      UNRESOLVED_STUDENT_IMAGE_PLACEHOLDER_RE.test(
        [lesson?.title || paperTitle || "", stem, ...options.map((o: { text: string }) => o.text)].join("\n"),
      )
    ) {
      throw new ServiceError("学生讲义仍含未解析图片或待补占位符，无法导出 PDF", 400);
    }
    if(mode==="student"){
      const visible=[lesson?.title??paperTitle??"",stem,...options.map((o:{text:string})=>o.text),raw.q_type||""].join("\n");
      if(exposedSolution(visible))throw new ServiceError("学生材料疑含答案或私人批注，请检查题面和标题",400);
    }
    const teacherText=(value:string|null) => reviewed && value
      ? value.replace(/!\[[^\]]*\]\(([^)\s]+)\)/g,(full,key)=>images[key]?full:"（答案配图待补）")
      : value;
    items.push({
      stem,
      options,
      images,
      q_type: raw.q_type || "练习",
      ...(mode === "teacher"
        ? { answer: teacherText(v.answerText), analysis: teacherText(v.analysisText) }
        : {}),
    });
  }
  const visibleLesson = lesson && mode === "student" ? { title: lesson.title } : lesson;
  return renderDocumentFile({mode,items,lesson:visibleLesson,paperTitle});
}

// No second parser in the print process. Formatting and order come from the
// same typed text runs the browser displays. Answer sheets are already SVG.
export function printLayout(data: Record<string, unknown>) {
  if (data.mode === "sheets") return data;
  const items = (data.items as Array<Record<string, unknown> & {
    stem: string; options: Array<{key: string; text: string}>;
  }>).map(item => {
    const fields: Record<string, unknown> = { ...item, stem: typeset(item.stem),
      options: item.options.map(o => ({ key: o.key, text: typeset(o.text) })) };
    for (const key of ["answer", "analysis", "topNote", "note"]) {
      if (data.mode !== "teacher") delete fields[key];
      else if (typeof item[key] === "string") fields[key] = typeset(item[key]);
    }
    return fields;
  });
  return { ...data, items, instructions: data.instructions ? typeset(String(data.instructions)) : undefined };
}

export function renderDocumentFile(data:Record<string,unknown>):Promise<Buffer>{
  const prepared=printLayout(data);
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      "python3",
      ["-B", "-s", path.join(process.cwd(), "scripts/bank-pdf.py")],
      { timeout: 60000, stdio: ["pipe", "pipe", "pipe"] },
    );
    const buffers: Buffer[] = [];
    const errBuffers: Buffer[] = [];
    child.stdout.on("data", (b) => buffers.push(b));
    child.stderr.on("data", (b) => errBuffers.push(b));
    child.on("error", (error: NodeJS.ErrnoException) => reject(new ServiceError(
      error.code==="ENOENT" ? "未找到 Python 3，请先检查本机打印工具。" : "本机打印进程未能启动，试卷已保留。", 400)));
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") reject(err);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(buffers));
        return;
      }
      const rawErr = Buffer.concat(errBuffers).toString("utf8").trim();
      const stderrSummary =
        rawErr.split(/\r?\n/).filter(Boolean).pop()?.slice(0, 300) ||
        `exit=${code ?? "unknown"}`;
      reject(new ServiceError(`PDF 导出失败（不可交付）: ${stderrSummary}`, 400));
    });
    child.stdin.end(JSON.stringify(prepared));
  });
}

export async function bankPdf(payload: unknown) {
  const { mode, ids } = z
    .object({
      mode: z.enum(["teacher", "student"]),
      ids: z.array(z.string()).min(1).max(100),
    })
    .parse(payload);
  return renderBankDocument({
    mode,
    targets: ids.map((id) => ({ questionId: id, versionId: null })),
  });
}

const ShortlistPdfInputSchema = z.object({
  targetSessionId: z.string().trim().min(1, "课次 ID 不能为空"),
  mode: z.enum(["teacher", "student"]),
});

/** Export active shortlisted questions for a session in exact shortlist order. */
export async function exportSessionShortlistPdf(
  targetSessionId: string,
  mode: "student" | "teacher",
): Promise<Buffer> {
  const parsed = ShortlistPdfInputSchema.parse({ targetSessionId, mode });
  const shortlist = await getSessionQuestionShortlist(parsed.targetSessionId);
  if (shortlist.items.length === 0) {
    throw new ServiceError("该课次备选清单为空，无法导出 PDF", 400);
  }
  return renderBankDocument({
    mode: parsed.mode,
    targets: shortlist.items.map((entry) => ({
      questionId: entry.item.questionId,
      versionId: entry.item.pinnedVersionId,
    })),
  });
}
