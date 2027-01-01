import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import {sheetEvidence} from "./grading";
import { prisma } from "@/lib/prisma";
import { canReadBank } from "./bank-search-entries";
import { readQuestionAsset } from "./question-asset-storage";
import type { QuestionResponseMatrixResult } from "./question-matrix-service";
import { ServiceError } from "./service-error";

const denied = () => new ServiceError("该证据不在当前题目或作答范围内，请刷新后核对。", 403);

// IDs are resolved from a checked version or a visible response, never supplied by the caller.
export async function evidenceImages(ids: string[], studentId?: string) {
  const assets = await prisma.questionAsset.findMany({
    where: {
      id: { in: ids },
      assetKind: studentId ? "response_crop" : { in: ["question_crop", "diagram_crop"] },
      responseInitialImages: { none: studentId ? { studentId: { not: studentId } } : {} },
      responseRevisedImages: { none: studentId ? { studentId: { not: studentId } } : {} },
      sourceMaterials: { none: {} }, paperReceipts: { none: {} },
      mimeType: { in: ["image/png", "image/jpeg", "image/webp"] },
    },
    select: { id: true, sha256: true, sizeBytes: true, mimeType: true },
  });
  if (assets.length !== ids.length) throw denied();
  return Promise.all(ids.map(async id => {
    const a = assets.find(item => item.id === id)!;
    const { buffer } = await readQuestionAsset(id).catch(() => {
      throw new ServiceError("找不到本题的图片文件，仍可查看文字。", 404);
    });
    if (createHash("sha256").update(buffer).digest("hex") !== a.sha256)
      throw new ServiceError("图片与原记录不一致，请核对。", 409);
    // Keep large phone scans usable without returning full camera resolution.
    if (a.sizeBytes > 4 * 1024 * 1024) {
      const { default: sharp } = await import("sharp");
      const view = await sharp(buffer).rotate().resize(2200, 2200, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "white" }).jpeg({ quality: 92 }).toBuffer();
      return { type: "image" as const, mimeType: "image/jpeg", data: view.toString("base64") };
    }
    return { type: "image" as const, mimeType: a.mimeType, data: buffer.toString("base64") };
  }));
}

// Called only after inspect has checked the exact search result, revision, and subquestion.
export async function bankCrops(db: Prisma.TransactionClient, questionId: string, versionId: string,
  materialId: string, no: string) {
  if (!canReadBank()) return [];
  const version = await db.questionVersion.findFirst({
    where: { id: versionId, questionId, question: { currentVersionId: versionId, reviewState: "recorded" } },
    select: { originalImageAssetId: true, diagramAssetIdsJson: true },
  });
  if (!version) throw new ServiceError("题目版本变化，请重新检索。", 409);
  if (!version.originalImageAssetId && version.diagramAssetIdsJson === "[]") return [];
  if (materialId !== questionId) {
    // The same blank paper can have answer batches. Never fall back to the
    // source page or batch. Only use the independently recorded version's crops.
    const material = await db.sourceMaterial.findFirst({
      where: { id: materialId, usageScope: "private_teaching",
        appearances: { some: { questionId, questionNo: no } } },
      select: { pagesJson: true },
    });
    if (!material) return [];
    let review;
    try { review = JSON.parse(material.pagesJson)?.review; } catch { return []; }
    if (review?.excludeAgentSearch || review?.shareCrops === false ||
        (review?.shared && !review.shareCrops) || (review?.sequence && !review.sequence.includes(no))) return [];
  }
  let diagrams: unknown;
  try { diagrams = JSON.parse(version.diagramAssetIdsJson || "[]"); } catch { diagrams = []; }
  const ids = [version.originalImageAssetId, ...(Array.isArray(diagrams) ? diagrams : [])];
  return [...new Set(ids.filter((v): v is string => typeof v === "string" && !!v))];
}

export async function answerEvidence(matrix: QuestionResponseMatrixResult,
  choice: { responseId: string; attempt: "initial" | "revised" }) {
  for (const row of matrix.rows) {
    const cell = Object.values(row.cells).find(c => c.responseId === choice.responseId);
    if (!cell || cell.submissionStatus !== "submitted") continue;
    const original = cell.originalLayer;
    const revised = choice.attempt === "revised";
    const id = revised ? original.revisedImageAssetId : original.initialImageAssetId;
    const sheet=!revised&&!id?await sheetEvidence(prisma,choice.responseId,true):null;
    const answerText = revised ? original.revisedAnswerText : original.initialAnswerText;
    return {
      ...choice, questionId: cell.questionId, versionId: cell.questionVersionId,
      sessionId: cell.sessionId, answerText, assistLevel: cell.assistLevel,
      prompts: original.prompts, grading: cell.gradingLayer,
      ...(id ? { content: await evidenceImages([id], row.studentId) } : sheet ? {
        sheet:sheet.info,content:[{type:"image" as const,mimeType:"image/jpeg",data:(await sheet.image()).toString("base64")}],
      } : {}),
      note: "仅返回选定作答，判分属于整条记录。仅有选项不能推断解题过程。",
    };
  }
  throw denied();
}
