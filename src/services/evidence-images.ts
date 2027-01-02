import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { readQuestionAsset } from "./question-asset-storage";
import { ServiceError } from "./service-error";

const denied = () => new ServiceError("该证据不在当前题目或作答范围内，请刷新后核对。", 403);

function imageScope(ids: string[], studentId?: string): Prisma.QuestionAssetWhereInput {
  return {
      id: { in: ids },
      assetKind: studentId ? "response_crop" : { in: ["question_crop", "diagram_crop"] },
      responseInitialImages: { none: studentId ? { studentId: { not: studentId } } : {} },
      responseRevisedImages: { none: studentId ? { studentId: { not: studentId } } : {} },
      sourceMaterials: { none: {} }, paperReceipts: { none: {} },
      mimeType: { in: ["image/png", "image/jpeg", "image/webp"] },
  };
}

// The discovery flag and the byte read must apply the same asset restrictions.
export async function permittedImages(db: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const allowed = await db.questionAsset.findMany({where:imageScope(ids),select:{id:true}});
  return new Set(allowed.map(a=>a.id));
}

// IDs are resolved from a checked version or a visible response, never supplied by the caller.
export async function evidenceImages(ids: string[], studentId?: string) {
  const assets = await prisma.questionAsset.findMany({
    where: imageScope(ids, studentId),
    select: { id: true, sha256: true, sizeBytes: true, mimeType: true },
  });
  if (assets.length !== ids.length) throw denied();
  const content = await Promise.all(ids.map(async id => {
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
  if (await prisma.questionAsset.count({where:imageScope(ids, studentId)}) !== ids.length) throw denied();
  return content;
}
