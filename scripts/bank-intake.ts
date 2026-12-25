// Trusted local batch entry. Manifests stay outside the repository. An Agent
// cannot supply these paths over the HTTP interface.
import "dotenv/config";
import { readFile, realpath, lstat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "../src/lib/prisma";
import { receiveIntakeFile } from "../src/services/intake-delivery";
import { readIntakeProgress, startIntakeWork } from "../src/services/intake-work";
import { reviewKey, updateReview } from "../src/services/material-review";
import { parseStoredMaterialMeta } from "../src/services/question-capture-service";
import { proposeStructure, useStructure } from "../src/services/paper-structure";
import { intakeModelPath } from "../src/services/qwen-intake-runner";

const source = z.object({ path: z.string().min(1), sha: z.string().regex(/^[a-f0-9]{64}$/) });
const manifest = z
  .array(z.object({ number: z.int().positive(), files: z.array(source).min(1).max(2) }))
  .min(1)
  .max(500);
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const qwenPages = args.includes("--qwen-pages");
function report(number: number, state: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ number, state, ...fields }));
}
async function run() {
  const inputs = args.filter((v) => v !== "--apply" && v !== "--qwen-pages");
  if (inputs.length !== 2 || inputs.some((s) => s.startsWith("--"))) throw Error("usage");
  const root = await realpath(inputs[0]);
  if (root === path.parse(root).root) throw Error("root");
  const jobs = manifest.parse(JSON.parse(await readFile(inputs[1], "utf8")));
  if (new Set(jobs.map((t) => t.number)).size !== jobs.length) throw Error("numbers");
  if (apply && !intakeModelPath()) throw Error("local");
  const seen = new Set<string>();
  const pending: Promise<void>[] = [];
  for (const { number, files } of jobs) {
    let stage = "verify";
    try {
      if (files.some((x) => seen.has(x.sha)) || new Set(files.map((x) => x.sha)).size !== files.length) {
        report(number, "duplicate");
        continue;
      }
      const docs: File[] = [];
      for (const f of files) {
        const full = path.resolve(root, f.path);
        const stat = await lstat(full);
        if (
          !full.startsWith(root + path.sep) ||
          !stat.isFile() ||
          stat.size > 67108864 ||
          (await realpath(full)).normalize("NFC") !== full.normalize("NFC") ||
          !/\.(?:pdf|docx|png|jpe?g)$/i.test(full) ||
          (files.length > 1 && !/\.pdf$/i.test(full))
        )
          throw Error("source");
        const bytes = await readFile(full);
        if (createHash("sha256").update(bytes).digest("hex") !== f.sha) throw Error("changed");
        docs.push(new File([new Uint8Array(bytes)], path.basename(full)));
      }
      files.forEach((f) => seen.add(f.sha));
      if (!apply) {
        report(number, "verified", { files: files.length });
        continue;
      }
      stage = "receive";
      const paper = await receiveIntakeFile(docs[0], files[0].sha);
      if (!paper.fresh) {
        report(number, "protected");
        continue;
      }
      const id = paper.id;
      let state = await readIntakeProgress(id);
      if (docs[1]) {
        stage = "pair";
        const answer = await receiveIntakeFile(docs[1], files[1].sha);
        if (!answer.fresh) {
          report(number, "check_pair", { id });
          continue;
        }
        try {
          await updateReview(id, { action: "prepare", revision: state.revision, answerId: answer.id });
          state = await readIntakeProgress(id);
        } catch {
          report(number, "check_pair", { id, peer: answer.id, questions: state.total });
          continue;
        }
      }
      let structure;
      if (qwenPages) {
        stage = "structure";
        const pages = async (id: string) =>
          (await prisma.sourceMaterial.findUniqueOrThrow({ where: { id }, select: { pagesJson: true } })).pagesJson;
        const raw = await pages(id);
        if (reviewKey(raw) !== state.revision) throw Error("changed");
        const original = parseStoredMaterialMeta(raw);
        const peer = original.review?.companion ? await pages(original.review.companion.id) : null;
        const plan = await proposeStructure(original, peer ? parseStoredMaterialMeta(peer) : undefined);
        structure = await useStructure(id, state.revision, plan, true, peer ? reviewKey(peer) : undefined);
        state = await readIntakeProgress(id);
      }
      report(number, "prepared", {
        id,
        files: files.length,
        ...structure,
        questions: state.total,
        held: state.held.length,
        missing: state.review.answer.length,
        figures: state.review.figure.length,
      });
      if (!state.remaining.length && !state.review.pendingSolutions?.length) continue;
      stage = "model";
      const execute = await startIntakeWork(id, state.revision, state.total);
      pending.push(
        execute()
          .then(async () => {
            const now = await readIntakeProgress(id);
            report(number, "processed", {
              id,
              questions: now.total,
              completed: now.completed.length,
              partial: now.partial.length,
              remaining: now.remaining.length,
              answerDrafts: now.review.drafts?.length ?? 0,
              withheld: now.review.withheld?.length ?? 0,
              pendingSolutions: now.review.pendingSolutions?.length ?? 0,
              held: now.held.length,
            });
          })
          .catch(() => report(number, "attention", { id, stage: "model" })),
      );
    } catch {
      report(number, "attention", { stage });
    }
  }
  await Promise.all(pending);
  report(0, apply ? "finished" : "checked", { files: seen.size, formalWrites: 0 });
}
run()
  .catch(() => {
    console.error(
      "请检查本地目录、批次清单和 Qwen 运行环境。用法 bank:intake -- 根目录 清单路径 [--apply] [--qwen-pages]",
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
