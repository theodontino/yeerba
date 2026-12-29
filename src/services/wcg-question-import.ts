import { blockProgramIntake } from "@/services/intake-policy";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { assertProductCapability } from "@/lib/product-capability-guard";
import { ingestSourceMaterial } from "./question-capture-service";
import { ServiceError } from "./service-error";

// Experimental Mac-only adapter. Use the installed, identity-checking WCG
// client; never accept an executable, directory or URL from the browser.
const program = "/Applications/WCGApp.app/Contents/MacOS/wcg-agent";
const execute = promisify(execFile);
const kinds = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};
const search = z.strictObject({
  query: z.string().trim().min(1).max(100),
  extension: z.enum(["pdf", "docx", "png", "jpg", "jpeg"]),
  offset: z.int().min(0).max(100000),
});
const file = z.object({
  id: z.string().regex(/^file:[a-f0-9]{16}$/),
  title: z.string().min(1).max(320),
  sizeBytes: z.int().positive(),
  modifiedAt: z.string().max(64),
});
const request = z.discriminatedUnion("action", [
  search.extend({ action: z.literal("wcgFind") }),
  search.extend({ action: z.literal("wcgReceive"), selection: file.strict(), reader: z.enum(["qwen","basic"]).optional() }),
]);
const fail = () => new ServiceError("WCG 文件不可用或已变化，请重新搜索后选择", 409);
const maxSize = 64 * 1024 * 1024;
export type WcgCommand = (args: string[]) => Promise<unknown>;

async function call(args: string[]) {
  const url = new URL(process.env.WECOMCATCH_API_BASE_URL || "http://127.0.0.1:3210");
  if (
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new ServiceError("实验桥仅支持本机 WCG", 400);
  if (
    process.platform !== "darwin" ||
    process.env.NODE_ENV === "test" ||
    process.env.E2E_APP_DIR ||
    process.env.ST_DISABLE_WCG_INTAKE === "1"
  )
    throw new ServiceError("当前环境未开启 WCG 文件实验桥", 403);
  try {
    const { stdout } = await execute(program, ["--port", url.port || "80", ...args], {
      timeout: 35000,
      maxBuffer: 6 * 1024 * 1024,
      encoding: "utf8",
      env: {
        NODE_ENV: process.env.NODE_ENV,
        HOME: process.env.HOME,
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
      },
    });
    const reply = JSON.parse(stdout);
    if (reply.ok !== true) throw fail();
    return reply.data;
  } catch {
    throw new ServiceError("WCG 没有返回可用文件，请检查本机应用、授权和附件缓存。", 503);
  }
}
export async function wcgQuestions(raw: unknown, command: WcgCommand = call) {
  assertProductCapability("wecomIntegration");
  const input = request.parse(raw);
  if (input.action==="wcgReceive" && input.reader==="basic") blockProgramIntake();
  const listed = z
    .object({
      items: z.array(z.object({ file: z.unknown() })).max(250),
      total: z.number().optional(),
      accessible: z.boolean().optional(),
    })
    .safeParse(
      await command([
        "files",
        "--redact",
        "--query=" + input.query,
        "--extension",
        input.extension,
        "--limit",
        "30",
        "--offset",
        String(input.offset),
      ]),
    );
  if (!listed.success || listed.data.accessible === false) throw fail();
  const files = listed.data.items.flatMap((entry) => {
    const v = file.safeParse(entry.file);
    if (
      !v.success ||
      v.data.sizeBytes > maxSize ||
      path.basename(v.data.title) !== v.data.title ||
      !v.data.title.toLowerCase().endsWith("." + input.extension) ||
      !v.data.title.toLowerCase().includes(input.query.toLowerCase())
    )
      return [];
    return [v.data];
  });
  if (input.action === "wcgFind")
    return {
      files,
      more:
        listed.data.total !== undefined
          ? listed.data.total > input.offset + 30
          : listed.data.items.length === 30,
    };
  // Recheck identity and timestamp before materialising a selected file.
  const chosen = files.find(
    (x) =>
      x.id === input.selection.id &&
      x.title === input.selection.title &&
      x.sizeBytes === input.selection.sizeBytes &&
      x.modifiedAt === input.selection.modifiedAt,
  );
  if (!chosen) throw fail();
  const result = z
    .object({
      fileId: z.literal(chosen.id),
      title: z.literal(chosen.title),
      sizeBytes: z.literal(chosen.sizeBytes),
      stagedPath: z.string(),
    })
    .safeParse(await command(["file-stage", chosen.id]));
  if (!result.success) throw fail();
  const filename = result.data.stagedPath,
    folder = path.dirname(filename),
    digest = path.basename(folder);
  if (
    !path.isAbsolute(filename) ||
    path.basename(path.dirname(folder)) !== "agent-staged" ||
    path.basename(path.dirname(path.dirname(folder))) !== "exports" ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    path.extname(filename).toLowerCase() !== "." + input.extension
  )
    throw fail();
  let buffer: Buffer;
  try {
    const base = await realpath(path.dirname(path.dirname(folder)));
    if (
      (await realpath(filename)).normalize("NFC") !==
      path.join(base, "agent-staged", digest, path.basename(filename)).normalize("NFC")
    )
      throw fail();
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== chosen.sizeBytes) throw fail();
      buffer = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    throw fail();
  }
  if (buffer.length !== chosen.sizeBytes || createHash("sha256").update(buffer).digest("hex") !== digest)
    throw fail();
  const mimeType = kinds[input.extension];
  const saved = await ingestSourceMaterial({
    title: chosen.title,
    mimeType,
    buffer,
    ensureRasters: true,
    readWithQwen: true,
    originNote: "WCG 本机实验桥 · 教师选取",
  });
  return {
    material: { id: saved.material.id, title: saved.material.title },
    deduplicated: saved.deduplicated,
    count: saved.parsed.questions.length,
  };
}
