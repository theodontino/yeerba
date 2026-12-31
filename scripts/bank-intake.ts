// Trusted local batch entry. Manifests stay outside the repository. An Agent
// cannot supply these paths over the HTTP interface.
import "dotenv/config";
import { readFile, realpath, lstat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "../src/lib/prisma";
import { hasIntakeSource, parseStoredMaterialMeta } from "../src/services/question-capture-service";
import { receiveIntakeFile } from "../src/services/intake-delivery";
import { blockedIntakeMessage } from "../src/services/intake-policy";
import { readIntakeProgress, startIntakeWork } from "../src/services/intake-work";
import { updateReview } from "../src/services/material-review";
import { intakeModelPath } from "../src/services/qwen-intake-runner";

const source = z.object({ path: z.string().min(1), sha: z.string().regex(/^[a-f0-9]{64}$/) });
const manifest = z
  .array(z.object({ number: z.int().positive(), files: z.array(source).min(1).max(2), answerStart:z.int().min(2).optional(), inspectPages:z.array(z.int().positive()).optional(), rasterPages:z.array(z.int().positive()).optional() }))
  .min(1)
  .max(500);
const args = process.argv.slice(2);
const resume = args.includes("--resume");
const apply = args.includes("--apply");

function report(number: number, state: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ number, state, ...fields }));
}
async function run() {
  if (args.includes("--basic") || args.includes("--qwen-pages") || (apply && !args.includes("--agent"))) {
    console.error(blockedIntakeMessage + " 指定千问自主录卷时使用 --apply --agent。");
    process.exitCode = 1;
    return;
  }
  const inputs = args.filter(v => v !== "--apply" && v !== "--agent" && v !== "--resume");
  if (inputs.length !== 2 || inputs.some((s) => s.startsWith("--"))) throw Error("usage");
  const root = await realpath(inputs[0]);
  if (root === path.parse(root).root) throw Error("root");
  const jobs = manifest.parse(JSON.parse(await readFile(inputs[1], "utf8")));
  if (new Set(jobs.map((t) => t.number)).size !== jobs.length) throw Error("numbers");
  if (apply && !intakeModelPath()) throw Error("local");
  const seen = new Set<string>();
  for (const { number, files, ...hints } of jobs) {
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
      const paper = await receiveIntakeFile(docs[0], files[0].sha, true);
      if (!paper.fresh) {
        // Opt-in only for a local, version-matched work order. An identical file
        // sent by a client must never claim an old material or a teacher edit.
        const ticket=await readFile(path.join(root,"resume.json"),"utf8").catch(()=>"");
        if(!ticket||docs.length>1){report(number,"protected");continue}
        const pin=z.strictObject({sha:z.string(),revision:z.string(),materialId:z.string()}).parse(JSON.parse(ticket));
        const existing=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:paper.id},select:{
          pagesJson:true,mimeType:true,usageScope:true,_count:{select:{appearances:true,paperIntakeBatches:true}},
        }});
        const m=parseStoredMaterialMeta(existing.pagesJson);
        const saved=m.intake?.agentPaper;
        const continuing=resume && !!saved && !saved.catalog && !saved.archiveNote && !m.intake?.notes;
        const edited=continuing && await prisma.questionSourceAppearance.count({where:{
          materialId:paper.id,OR:[{origin:{not:"sheet"}},{question:{reviewState:{not:"unreviewed"}}},
            {question:{versions:{some:{createdBy:{not:"agent"}}}}}]
        }});
        if(pin.sha!==files[0].sha||pin.materialId!==paper.id||existing.usageScope!=="private_teaching"||
          pin.revision!==createHash("sha256").update(existing.pagesJson).digest("hex")||
          edited||existing._count.paperIntakeBatches||m.review||m.pageDraft||
          (!continuing && (existing._count.appearances||m.intake))||
          !hasIntakeSource(m,existing.mimeType)||m.questions.some(q=>q.hasLeakMarkers)){
          report(number,"protected");continue;
        }
      }
      const id = paper.id;
      let state = await readIntakeProgress(id);
      if(resume && state.agentPaper && !state.layout && !state.agentPaper.missing.length && state.agentPaper.expected===state.total && state.total>0){
        report(number,"already_delivered",{id,questions:state.total});continue;
      }
      if (docs[1]) {
        stage = "pair";
        const answer = await receiveIntakeFile(docs[1], files[1].sha, true);
        if (!answer.fresh) {
          report(number, "check_pair", { id });
          continue;
        }
        try {
          await updateReview(id, { action: "prepare", revision: state.revision, answerId: answer.id, reader: "qwen" });
          state = await readIntakeProgress(id);
        } catch {
          report(number, "check_pair", { id, peer: answer.id, questions: state.total });
          continue;
        }
      }
      const prepared = (current: typeof state) => report(number, "prepared", {
        id, files: files.length, questions: current.total, held: current.held.length,
        missing: current.review.answer.length, figures: current.review.figure.length,
      });
      stage = "model";
      const execute = await startIntakeWork(id, state.revision, { ...hints, coordinator: true, batch: resume || jobs.length > 2 });
      report(number, "reading", { id, files: files.length });
      await execute().then(async () => {
        const now = await readIntakeProgress(id);
        if (now.archiveNote) return report(number, "archived", { id, questions: 0, formalWrites: 0, notice: now.archiveNote });
        if (now.layout || now.coverage?.repairs.length || now.coverage?.missing.length || now.coverage?.unread.length) return report(number, "attention", { id, stage: "structure", questions:now.total, completed:now.completed.length, repairs:now.coverage?.repairs.length, notice: now.message });
        prepared(now);
        report(number, "processed", {
          id, questions: now.total, completed: now.completed.length, partial: now.partial.length,
          remaining: now.remaining.length, answerDrafts: now.review.drafts?.length ?? 0,
          withheld: now.review.withheld?.length ?? 0, pendingSolutions: now.review.pendingSolutions?.length ?? 0,
          held: now.held.length, notice: now.message,
        });
      }).catch(() => report(number, "attention", { id, stage: "model" }));
    } catch (e) {
      report(number, "attention", { stage, notice:e instanceof Error && /^[一-龥，。、 ]{1,80}$/u.test(e.message)?e.message:undefined });
    }
  }
  report(0, apply ? "finished" : "checked", { files: seen.size, formalWrites: 0 });
}
run()
  .catch(() => {
    console.error(
      "请检查本地目录、批次清单和 Qwen 运行环境。用法 bank:intake -- 根目录 清单路径 [--apply --agent]",
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
