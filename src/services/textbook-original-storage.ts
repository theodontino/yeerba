import { createHash, randomUUID } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import { chmod, copyFile, link, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { resolveSafeAssetPath } from "./question-asset-storage";

async function digestFile(filename: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

// Only the local textbook importer calls this path. Interactive uploads retain their original limit.
export async function storeTextbookOriginal(filename: string) {
  const { size } = await stat(filename);
  if (!size || size > 1024 ** 3) throw new Error("教材 PDF 必须在 1 GB 以内");
  const sha256 = await digestFile(filename);
  const existing = await prisma.questionAsset.findUnique({ where: { sha256 } });
  const relativeLocator = existing?.relativeLocator ??
    path.posix.join("question-assets", sha256.slice(0, 2), `${sha256}.pdf`);
  const destination = resolveSafeAssetPath(relativeLocator);
  const existingFile = await stat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existingFile) {
    if (existingFile.size !== size || await digestFile(destination) !== sha256) {
      throw new Error("媒体库教材原件与指纹不一致，请从备份核对");
    }
  } else {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temp = `${destination}.tmp-${randomUUID()}`;
    try {
      await copyFile(filename, temp, constants.COPYFILE_EXCL);
      await chmod(temp, 0o600);
      if (await digestFile(temp) !== sha256) throw new Error("教材原件在导入期间发生变化");
      // Publish a complete file without replacing a concurrent import.
      await link(temp, destination).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST" || await digestFile(destination) !== sha256) throw error;
      });
    } finally {
      await rm(temp, { force: true });
    }
  }
  return prisma.questionAsset.upsert({
    where: { sha256 },
    create: { assetKind: "source_material", mimeType: "application/pdf", sizeBytes: size, sha256, relativeLocator },
    update: {},
    select: { id: true, sha256: true },
  });
}
