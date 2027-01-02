import {readMaterialMeta, recorded, saveMaterialQuestions} from "./source-questions";
import { bindDraftFigures } from "./paper-figures";
import { imageRefs } from "@/lib/question-bank/paper-images";
import {membership,memberships,groupIssue} from "@/lib/question-bank/question-groups";
import { answerNumbers } from "@/lib/question-bank/intake-analysis";
import { createHash } from "node:crypto";
import { inspectSharedTask, searchSharedTasks, reviewKey } from "./shared-candidate-search";
export {reviewKey} from "./shared-candidate-search";
import { prisma } from "@/lib/prisma";
import { collectionOp, reviewAction, selectionOp } from "@/lib/contracts/material-review";
import { detectStudentAnswerLeakMarkers } from "@/lib/question-bank/paper-parser";
import { readWordText } from "@/lib/question-bank/word-pages";
import { readQuestionAsset } from "./question-asset-storage";
import {
  hasIntakeSource,
  ingestSourceMaterial,
  parseStoredMaterialMeta,
  type StoredMaterialPagesMeta,
} from "./question-capture-service";
import { ServiceError } from "./service-error";

const stale = () => new ServiceError("材料已变更，请重新读取后继续", 409);
async function load(id: string) {
  const row = await prisma.sourceMaterial.findUnique({ where: { id } });
  if (!row) throw new ServiceError("未找到来源材料", 404);
  return row;
}
// Re-read the archived document on explicit local request. Native paragraph
// numbers belong to this view, never to a PDF produced by a different renderer.
export async function originalWordParagraphs(id: string, revision: string | null) {
  const row = await load(id);
  if (reviewKey(row.pagesJson) !== revision) throw stale();
  if (row.mimeType !== "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
      row.usageScope !== "private_teaching" || await prisma.paperIntakeBatch.count({where:{sourceMaterialId:id}}))
    throw new ServiceError("仅可查看本人教学原卷的 Word 段落。",403);
  const {buffer} = await readQuestionAsset(row.fileAssetId);
  if (createHash("sha256").update(buffer).digest("hex") !== row.sha256)
    throw new ServiceError("原件校验失败，请核对文件",409);
  const doc = await readWordText(buffer);
  const existing = parseStoredMaterialMeta(row.pagesJson).embeddedImageAssetMap;
  const ids = Object.values(existing);
  const assets = await prisma.questionAsset.findMany({where:{id:{in:ids},assetKind:"diagram_crop"},
    select:{id:true,sha256:true}});
  const byHash = new Map(assets.map(a=>[a.sha256,a.id]));
  // A newer reader may number the same DOCX pictures differently. When
  // copying a paragraph to an older draft use only a verified source alias.
  const stored = new Map(Object.entries(existing).filter(([k])=>/^docx-img-\d+$/.test(k)).map(([k,id])=>[id,k]));
  const images = doc.embeddedImages.map(a=>{
    const id=byHash.get(createHash("sha256").update(a.buffer).digest("hex")) ?? "missing";
    return {ref:a.key,id,storedRef:stored.get(id)};
  });
  return { lines:doc.lines.map(l=>l.text), images, unsupported:doc.unsupportedMedia.length };
}

const clean = (s: string) => s.normalize("NFC").replace(/\s+/g, "");
const titleKey = (title: string) =>
  clean(title)
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(
      /(含答案|答案解析|题目版|试题版|解析版|原卷版|学生版|教师版|补救|参考答案|详解|答案|解析|[()【】_—-])/g,
      "",
    );
export async function companions(title: string, id: string) {
  const key = titleKey(title);
  if (key.length < 3) return [];
  const rows = await prisma.sourceMaterial.findMany({
    where: { mimeType: "application/pdf", id: { not: id } },
    select: { id: true, title: true, pageCount: true },
    orderBy: { title: "asc" },
  });
  return rows.filter((x) => titleKey(x.title) === key && /解析|答案|详解|教师版/.test(x.title)).slice(0, 20);
}

async function ensureParsed(row: Awaited<ReturnType<typeof load>>) {
  const prior = parseStoredMaterialMeta(row.pagesJson);
  if (!prior.pageRasterAssetIds.length && hasIntakeSource(prior,row.mimeType)) return row;
  if (prior.pages.length && prior.pages.length === prior.pageRasterAssetIds.length)
    return row;
  if (row.mimeType !== "application/pdf") throw new ServiceError("当前仅支持继续识别已归档的 PDF", 400);
  if (prior.review || prior.intake) throw stale();
  const { buffer } = await readQuestionAsset(row.fileAssetId);
  if (createHash("sha256").update(buffer).digest("hex") !== row.sha256)
    throw new ServiceError("原件校验失败，请核对文件", 409);
  const parsed = await ingestSourceMaterial({
    title: row.title,
    mimeType: row.mimeType,
    buffer,
  });
  if (parsed.material.id !== row.id) throw stale();
  const next = await load(row.id);
  return next;
}
function validateNos(meta: StoredMaterialPagesMeta) {
  const nos = meta.questions.map((q) => q.questionNo);
  if (!nos.length || new Set(nos).size !== nos.length)
    throw new ServiceError("题号缺失或重号，请重新识别后核对", 409);
  return nos;
}
export async function updateReview(id: string, raw: unknown) {
  const input = reviewAction.parse(raw);
  let row = await load(id);
  if (reviewKey(row.pagesJson) !== input.revision) throw stale();
  if (input.action === "prepare") {
    const old = parseStoredMaterialMeta(row.pagesJson);
    if (input.answerId && row.mimeType !== "application/pdf")
      throw new ServiceError("仅支持 PDF 解析卷配对", 400);
    if (input.answerId === id) throw new ServiceError("请选另一份材料作为解析", 400);
    if (input.answerId && old.review?.companion?.id === input.answerId)
      return { count: old.questions.length, revision: input.revision };
    if (input.answerId && (await prisma.questionSourceAppearance.count({ where: { materialId: id } })))
      throw new ServiceError("此材料已有正式题目，请在题库中核对答案", 409);
    if (input.answerId && (old.review?.saved?.length || old.review?.companion))
      throw new ServiceError("已有手工修订或解析配对，不能覆盖", 409);
    if (old.intake || old.review?.shared || old.review?.sequence || old.review?.proposal || old.review?.saved?.length ||
        await prisma.questionSourceAppearance.count({where:{materialId:id}}))
      throw new ServiceError("已有整理结果，请从当前进度继续", 409);
    row = await ensureParsed(row);
    const original = parseStoredMaterialMeta(row.pagesJson);
    if (!input.answerId) return { count: original.questions.length, revision: reviewKey(row.pagesJson) };
    const peer = await ensureParsed(await load(input.answerId));
    const paired = parseStoredMaterialMeta(peer.pagesJson);
    if (peer.mimeType !== "application/pdf" || paired.review?.saved?.length || paired.review?.companion)
      throw new ServiceError("请选择未经修改的配套 PDF", 409);
    // Register the user's choice only. The assistant matches the printed answers later.
    original.review = { ...original.review, companion: {
      id: peer.id, title: peer.title, sha256: peer.sha256, fileAssetId: peer.fileAssetId,
    } };
    original.layoutPending = true;
    const pagesJson = JSON.stringify(original);
    const result = await prisma.sourceMaterial.updateMany({
      where: { id, pagesJson: row.pagesJson, appearances: { none: {} } }, data: { pagesJson },
    });
    if (!result.count) throw stale();
    return { count: original.questions.length, revision: reviewKey(pagesJson) };
  }
  const meta = await readMaterialMeta(row.pagesJson);
  const nos = validateNos(meta);
  if(input.action==="closeCheck"){
    if(!meta.review?.checks?.[input.index])throw stale();
    const stored=JSON.parse(row.pagesJson);
    stored.review.checks.splice(input.index,1);
    const pagesJson=JSON.stringify(stored);
    const saved=await prisma.sourceMaterial.updateMany({where:{id,pagesJson:row.pagesJson},data:{pagesJson}});
    if(!saved.count)throw stale();
    return {count:nos.length,revision:reviewKey(pagesJson)};
  }
  const review = { ...meta.review, updatedAt: new Date().toISOString(), shared: false,
    excludeAgentSearch:meta.review?.excludeAgentSearch ?? (meta.review?.shared===false && !meta.review?.companion) };
  if (review.proposal && input.action !== "share" && input.action !== "decide") review.proposal.outdated = true;
  if (input.action === "decide") {
    if (!review.proposal) throw stale();
    if (input.adopt) {
      if (review.proposal.outdated) throw stale();
      review.sequence = review.proposal.items.map((i) => i.no);
      review.adopted = review.proposal.items;
    } else review.shared = !!meta.review?.shared;
    delete review.proposal;
  } else if (input.action === "edit") {
    const saved = new Set(review.saved);
    const taken = await prisma.questionSourceAppearance.findMany({
      where: { materialId: id,...recorded },
      select: { questionNo: true },
    });
    if (new Set(input.items.map((i) => i.questionNo)).size !== input.items.length)
      throw new ServiceError("同一题不能重复提交", 400);
    for (const { focus, materials, figures, ...item } of input.items) {
      const q = meta.questions.find((q) => q.questionNo === item.questionNo);
      if (!q || taken.some((t) => t.questionNo === item.questionNo)) throw stale();
      const member=membership(meta.groups,item.questionNo);
      if(member && item.sharedStemText!==undefined && item.sharedStemText!==q.sharedStemText)
        throw new ServiceError("请在题组材料中更正共享内容",409);
      if(materials?.length){
        const all=memberships(meta.groups,item.questionNo);
        for(const c of materials){
          const selected=all.find(g=>g.id===(c.groupId??member?.id));
          const group=meta.groups?.find(g=>g.id===selected?.id);
          if(!group||!selected)throw stale();
          const part=group.context.find(p=>p.id===c.id&&selected.uses.includes(p.id));
          if(!part)throw stale();
          if(part.text!==c.text)part.text=c.text;
        }
        const issue=groupIssue(meta.groups??[],meta.intake?.agentPaper?.expected??nos);
        if(issue)throw new ServiceError(issue,400);
      }
      if (
        detectStudentAnswerLeakMarkers(
          [focus, item.sharedStemText, item.stemText, ...item.options, item.answerText, item.analysisText].join(
            "\n",
          ),
        ).length
      )
        throw new ServiceError("候选含学生信息，请先移除", 400);
      const prior = structuredClone(q);
      const contentChanged =
        item.stemText !== q.stemText ||
        item.analysisText !== q.analysisText ||
        item.answerText !== q.answerText ||
        (item.sharedStemText !== undefined && item.sharedStemText !== q.sharedStemText) ||
        JSON.stringify(item.options) !== JSON.stringify(q.options);
      if (contentChanged && meta.intake?.work) delete meta.intake.work[item.questionNo];
      if (contentChanged && meta.intake?.briefs) delete meta.intake.briefs[item.questionNo];
      if (contentChanged && meta.intake?.suggestions) delete meta.intake.suggestions[item.questionNo];
      if (contentChanged && meta.intake?.notes?.[item.questionNo]) {
        const note = meta.intake.notes[item.questionNo];
        note.imageNotes = [];
        note.duplicate = null;
        if (!note.labels.some((t) => t.dimension === "prerequisite_knowledge")) note.noPrerequisites = false;
      }
      if (item.sharedStemText !== undefined) q.hasSharedStem = !!item.sharedStemText;
      Object.assign(q, item, {
        reviewRequired: true,
        analysisStatus: item.answerText && item.analysisText ? "complete" : "pending_supplement",
      });
      if(q.outline){
        // A note/answer edit keeps all anchors. Never keep an old map against
        // a rewritten stem or silently attach choice notes to reordered options.
        if(q.stemText!==prior.stemText)delete q.outline;
        else if(JSON.stringify(q.options)!==JSON.stringify(prior.options))q.outline={spans:q.outline.spans};
      }
      if (contentChanged || figures?.length || q.figureRegions) {
        const used = new Set(imageRefs([q.sharedStemText,q.stemText,...q.options].join("\n")));
        const previous = new Set(imageRefs([prior.sharedStemText,prior.stemText,...prior.options].join("\n")));
        // Removing an obsolete marker also removes its "missing" slot. Retain
        // unplaced legacy diagrams unless the teacher edited their reference.
        const kept = q.diagramRefs.filter(key=>used.has(key) || !previous.has(key) && !prior.figureRegions?.[key]);
        const word = [...used].filter(key=>/^docx-(?:img-\d+|missing(?:-.+)?)$/.test(key));
        q.diagramRefs = [...new Set([...kept,...word])];
        if (q.figureRegions) {
          q.figureRegions = Object.fromEntries(Object.entries(q.figureRegions).filter(([key])=>used.has(key)));
        }
        if (figures?.length) {
          if (q.hasLeakMarkers || q.requiresManualCrop || row.usageScope !== "private_teaching" ||
              await prisma.paperIntakeBatch.count({where:{sourceMaterialId:id}}))
            throw new ServiceError("请先核对原件、题面范围和答案边界。",409);
          Object.assign(meta.embeddedImageAssetMap, await bindDraftFigures(
            meta,q,figures,prior,meta.intake?.agentPaper?.answerStart));
        }
        q.visualCount = q.diagramRefs.length || (prior.visualCount ? 1 : 0);
      }
      if (focus !== undefined) review.focus = { ...review.focus, [item.questionNo]: focus };
      review.lastEdited = item.questionNo;
      saved.add(item.questionNo);
    }
    review.saved = [...saved];
  } else if (input.action === "sequence") {
    if (
      input.sequence.some((no) => !nos.includes(no)) ||
      new Set(input.sequence).size !== input.sequence.length
    )
      throw stale();
    review.sequence = input.sequence;
  } else if (input.action === "share") {
    if (
      input.shared &&
      (detectStudentAnswerLeakMarkers(
        [row.title, review.companion?.title, ...Object.values(review.focus ?? {})].join("\n"),
      ).length ||
        meta.questions.some(
          (q) =>
            q.hasLeakMarkers ||
            detectStudentAnswerLeakMarkers(
              [q.sharedStemText, q.stemText, ...q.options, q.answerText, q.analysisText].join("\n"),
            ).length,
        ))
    )
      throw new ServiceError("检测到学生信息，请勿共享此材料", 400);
    review.shared = input.shared;
    if (input.shared && input.shareCrops) review.shareCrops = true;
    else delete review.shareCrops;
    review.excludeAgentSearch = !input.shared;
  }
  if (!review.shared) delete review.shareCrops;
  const pagesJson = await saveMaterialQuestions(row,{...meta,review},"teacher");
  return { count: nos.length, revision: reviewKey(pagesJson) };
}

// Only the host submission path can create an unreviewed recommendation.
// It cannot change the teacher's chosen order or the question text.
export async function submitSelection(raw: unknown) {
  const input = selectionOp.parse(raw);
  const row = await load(input.materialId),
    meta = await readMaterialMeta(row.pagesJson);
  const review = meta.review;
  if (!review?.shared) throw new ServiceError("该材料未向助教共享", 403);
  const pending = review.proposal;
  if (
    pending?.fromRevision === input.revision &&
    !pending.outdated &&
    JSON.stringify(input.items) === JSON.stringify(pending.items)
  )
    return { state: "pending", count: input.items.length, deduplicated: true, materialId: row.id };
  if (input.revision !== reviewKey(row.pagesJson)) throw stale();
  if (pending) throw new ServiceError("已有一份待核对选题，请先由教师处理", 409);
  const allowed = new Set(review.sequence ?? validateNos(meta));
  for (const item of input.items) {
    if (!allowed.delete(item.no)) throw new ServiceError("只能选用已共享的原题号，每题限一次", 400);
    if (detectStudentAnswerLeakMarkers([item.focus, item.reason].join("\n")).length)
      throw new ServiceError("请移除学生信息", 400);
  }
  review.proposal = { items: input.items, fromRevision: input.revision };
  const changed = await prisma.sourceMaterial.updateMany({
    where: { id: row.id, pagesJson: row.pagesJson },
    data: { pagesJson: JSON.stringify({...JSON.parse(row.pagesJson),review}) },
  });
  if (!changed.count) throw stale();
  return { state: "pending", count: input.items.length, deduplicated: false, materialId: row.id };
}
export async function readCollection(raw: unknown) {
  const input = collectionOp.parse(raw);
  if (input.target) {
    if (input.search || input.query || input.materialId || input.revision || input.offset)
      throw new ServiceError("核对时只传回命中的 target，不混用其他查询条件", 400);
    return inspectSharedTask(input.target, prisma, input.tool);
  }
  if (input.tool) throw new ServiceError("请带回当前题目的 target", 400);
  if (input.query) {
    if (input.search) throw new ServiceError("查询设问用 query，查询材料名称用 search", 400);
    return searchSharedTasks(input.query,input.offset,input.limit,input.revision,input.materialId);
  }
  if (!input.materialId) {
    const rows = await prisma.$queryRaw<Array<{ id: string; title: string; count: bigint }>>`
   SELECT id,title,coalesce(json_array_length(pagesJson,'$.review.sequence'),json_array_length(pagesJson,'$.questions')) AS count FROM SourceMaterial
   WHERE CASE WHEN json_valid(pagesJson) THEN json_extract(pagesJson,'$.review.shared')=1 ELSE 0 END
     AND (instr(lower(title),lower(${input.search ?? ""}))>0 OR EXISTS (
       SELECT 1 FROM json_each(pagesJson,'$.review.focus') f
       WHERE instr(lower(f.value),lower(${input.search ?? ""}))>0 AND (json_type(pagesJson,'$.review.sequence') IS NULL
         OR f.key IN (SELECT value FROM json_each(pagesJson,'$.review.sequence')))))
   ORDER BY title,id LIMIT ${input.limit + 1} OFFSET ${input.offset}`;
    return {
      items: rows.slice(0, input.limit).map((r) => ({ ...r, count: Number(r.count) })),
      nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
    };
  }
  const row = await load(input.materialId),
    meta = await readMaterialMeta(row.pagesJson);
  if (!meta.review?.shared) throw new ServiceError("该材料未向助教共享", 403);
  if (input.revision && input.revision !== reviewKey(row.pagesJson)) throw stale();
  const byNo = new Map(meta.questions.map((q) => [q.questionNo, q]));
  const sequence = meta.review.sequence ?? validateNos(meta);
  const questions = sequence.slice(input.offset, input.offset + input.limit).map((no) => {
    const q = byNo.get(no);
    if (!q) throw stale();
    return {
      no,
      parts: answerNumbers(q),
      group:membership(meta.groups,no),
      focus: meta.review?.focus?.[no],
      annotationPending: Boolean(meta.intake?.suggestions?.[no]),
      stem: q.stemText,
      sharedStem: q.sharedStemText,
      options: q.options,
      answer: q.answerText,
      analysis: q.analysisText,
      pages: [q.pageStart, q.pageEnd],
      answerPages: q.answerPages,
      needsVisualReview: !!(q.visualCount || q.diagramRefs.length || q.requiresManualCrop),
      edited: meta.review?.saved?.includes(no) ?? false,
    };
  });
  return {
    materialId: row.id,
    title: row.title,
    revision: reviewKey(row.pagesJson),
    status: "material_detail",
    usage: "已保存的题可检索、进篮、组卷。使用时核验，无需先逐题审批。定稿由教师确认。",
    hasPendingSelection: !!meta.review.proposal,
    notice: "文字由原件提取，公式上下标、箭头及配图均需核对原页。选用小问为备课备注，不代表教师核验。",
    answerSource: meta.review.companion?.title,
    sequence,
    questions,
    nextOffset: input.offset + questions.length < sequence.length ? input.offset + questions.length : null,
  };
}
