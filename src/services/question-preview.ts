import type { Prisma } from "@/generated/prisma/client";
import type { ParsedQuestionCandidate as Candidate } from "@/lib/question-bank/paper-parser";
import { appearanceImages, imageRefs, imageRoles } from "@/lib/question-bank/paper-images";
import { displayOption } from "@/lib/question-bank/prompt-layout";
import { exposedSolution } from "@/lib/question-bank/prompt-safety";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { canReadBank } from "./bank-search-entries";
import { evidenceImages, permittedImages } from "./evidence-images";
import { cropSource, promptCrop } from "./prompt-crops";
import { parseStoredMaterialMeta, type StoredMaterialPagesMeta as Paper } from "./material-meta";
import { ServiceError } from "./service-error";

type DB = Prisma.TransactionClient;
type Image = { id: string; locations: string[] };
type Tool = "preview" | "answer_preview" | "review";
const revoked = () => new ServiceError("题目版本或共享范围有变，请重新检索", 409);

function positions(question: Candidate, aliases: Map<string, string>) {
  const locations = new Map<string, string[]>();
  function record(text: string | null, location: string) {
    for (const ref of imageRefs(text ?? "")) {
      const id = aliases.get(ref);
      if (id) locations.set(id, [...new Set([...(locations.get(id) ?? []), location])]);
    }
  }
  record(question.sharedStemText, "共用材料");
  record(question.stemText, "题干");
  question.options.forEach((o, n) => record(o, "选项 " + displayOption(o, n).key));
  record(question.answerText, "答案");
  record(question.analysisText, "解析");
  return locations;
}

const indexOf = (images: Image[]) => images.map(({ locations }, n) => ({ index: n + 1, locations }));
function unavailable(reason: string, tool?: Tool) {
  if (tool === "preview" || tool === "answer_preview") throw new ServiceError(reason, 403);
  return { canPreview: false, canPreviewAnswer: false, previewReason: reason, previewIndex: [],
    content: undefined, notice: reason };
}

// The candidate and the exact subquestion have already been selected by inspect.
// Only independently recorded assets of the current, readable version are eligible.
export async function previewBank(db: DB, questionId: string, versionId: string, materialId: string,
  q: Candidate, tool?: Tool) {
  if (!canReadBank()) return unavailable("题库访问未开启。", tool);
  const where = { id: versionId, questionId, question: { currentVersionId: versionId, reviewState: "recorded" } };
  const version = await db.questionVersion.findFirst({ where });
  if (!version) throw revoked();
  // The same blank paper may also have grading batches. Only independently
  // recorded version assets are eligible here, never the source or batch images.
  const material = materialId === questionId ? null : await db.sourceMaterial.findFirst({
    where: { id: materialId, usageScope: "private_teaching" },
    select: { pagesJson: true, appearances: { where: { questionId, questionNo: q.questionNo }, select: { imagesJson: true } } },
  });
  if (materialId !== questionId) {
    if (!material?.appearances.length) return unavailable("本题来源没有可共享的题图。", tool);
    try { JSON.parse(material.pagesJson); } catch { return unavailable("原件绑定损坏，请教师核对。", tool); }
    const review = parseStoredMaterialMeta(material.pagesJson).review;
    if (review?.excludeAgentSearch || review?.shareCrops === false || review?.shared && !review.shareCrops ||
      review?.sequence && !review.sequence.includes(q.questionNo)) return unavailable("本题的图片不在当前共享范围内。", tool);
  }
  const refs = appearanceImages(material?.appearances ?? []);
  const roles = imageRoles(version, refs);
  if (roles.conflict || exposedSolution(roles.text)) return unavailable("图文归属或题面边界待核，请教师检查原件。", tool);
  const aliases = new Map<string, string>();
  for (const [id, keys] of roles.refsById) for (const k of keys) aliases.set(k, id);
  const locations = positions(q, aliases);
  const original = version.originalImageAssetId;
  const prompts = [...new Set([...roles.student, ...(original && !roles.teacher.includes(original) ? [original] : [])])];
  const allowed = await permittedImages(db, [...prompts, ...roles.teacher]);
  // Do not advertise an incomplete set as a complete preview or substitute
  // an unrelated original for a missing labelled figure.
  const promptReady = prompts.every(id=>allowed.has(id));
  const answerReady = roles.teacher.every(id=>allowed.has(id));
  const student = (promptReady ? prompts : []).map(id => ({ id, locations: locations.get(id)?.filter(s => s !== "解析" && s !== "答案") ??
    [id === original ? "整题原图" : "题面配图"] }));
  const solution = (answerReady ? roles.teacher : []).map(id => ({ id, locations: locations.get(id) ?? ["解析"] }));
  const images = tool === "answer_preview" ? solution : student;
  const reason = promptReady ? "本题当前版本没有已绑定的题图，请按出处核对原件。" : "题图不在可读范围或格式不支持，请教师核对原件。";
  if (tool === "answer_preview" && !solution.length) return unavailable("本题没有独立的答案或解析图。", tool);
  if ((!student.length && !solution.length) || (tool === "preview" && !images.length)) return unavailable(reason, tool);
  const content = tool ? await evidenceImages(images.map(i => i.id)) : undefined;
  if (content && (!canReadBank() || !await db.questionVersion.count({ where }) ||
    material && !await db.sourceMaterial.count({ where: { id: materialId, usageScope: "private_teaching", pagesJson: material.pagesJson } })))
    throw revoked();
  return {
    canPreview: !!student.length, canPreviewAnswer: !!solution.length,
    previewReason: student.length ? undefined : reason, previewIndex: indexOf(images), content,
    notice: (student.length ? "用 inspect 的 preview 查看题图，顺序见 previewIndex。" : reason)
      + (solution.length ? "答案与解析图另用 answer_preview，不用于学生题面。" : ""),
  };
}

export async function previewCandidate(db: DB, source: {id:string; pagesJson:string; usageScope:string; _count:{paperIntakeBatches:number}}, meta: Paper,
  q: Candidate, tool?: Tool) {
  if (source.usageScope !== "private_teaching" || source._count.paperIntakeBatches)
    return unavailable("材料含作答批次或不属于可共享原题。", tool);
  if (!meta.review?.shared || !meta.review.shareCrops)
    return unavailable("当前只提供文字。请教师从 teacherPath 核对原题，在材料共享时另选允许按题查看裁图。", tool);
  if (tool === "answer_preview") return unavailable("候选只共享已核对的题面裁图。", tool);
  const visible = [q.sharedStemText, q.stemText, ...q.options].join("\n");
  if (q.hasLeakMarkers || q.requiresManualCrop || !permittedIntakeText(visible) || exposedSolution(visible) ||
    visible.includes("〔身份栏已隐藏〕")) return unavailable("题面含身份信息、答案或题框待核，需要教师检查。", tool);
  const refs = [...new Set(imageRefs(visible))];
  const aliases = new Map<string,string>();
  for (const ref of refs) {
    const id = meta.embeddedImageAssetMap[ref];
    if (typeof id !== "string" || !q.diagramRefs.includes(ref))
      return unavailable("有配图尚未绑定到当前题面，请从原卷核对。", tool);
    aliases.set(ref, id);
  }
  const locations = positions(q, aliases);
  const bound = [...locations].map(([id, locations]) => ({ id, locations: locations.filter(s => s !== "答案" && s !== "解析") }));
  if (bound.length && (await permittedImages(db, bound.map(i=>i.id))).size !== bound.length)
    return unavailable("有配图不在共享范围或格式不支持，请教师核对原件。", tool);
  if (!bound.length && (!q.regions?.length || !q.regions.every(r => cropSource(meta,q,r))))
    return unavailable("原页、题框或答案边界待核，暂不能取到本题裁图。", tool);
  const previewIndex = bound.length ? indexOf(bound) : q.regions.map((r, n) =>
    ({ index: n + 1, locations: ["整题原图 · 第 " + (r.page ?? q.pageStart) + " 页"] }));
  const content = tool !== "preview" ? undefined : bound.length
    ? await evidenceImages(bound.map(i => i.id))
    : await Promise.all(q.regions.map(async r => ({type:"image" as const,mimeType:"image/png",
      data:(await promptCrop(meta,q,r)).data.toString("base64")})));
  if (content && !await db.sourceMaterial.count({where:{id:source.id,pagesJson:source.pagesJson,
    usageScope:"private_teaching",paperIntakeBatches:{none:{}}}})) throw revoked();
  return { canPreview: true, canPreviewAnswer: false, previewIndex, content, previewReason: undefined,
    notice: "本题可用 inspect 的 preview 核图，顺序见 previewIndex。核对意见用 review。" };
}
