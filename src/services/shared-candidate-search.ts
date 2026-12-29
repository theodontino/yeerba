import { unsafeStudentText } from "@/lib/question-bank/student-answer-markers";
import {taskSearch} from "@/lib/question-bank/task-search";
import {intakeAliases} from "@/lib/question-bank/annotation-terms";
import {teacherTerms} from "./annotation-terms";
import {intakeCoverage} from "@/lib/question-bank/intake-coverage";
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { SharedTaskTarget, TaskSuggestion } from "@/lib/contracts/material-review";
import { candidatePath } from "@/lib/question-bank/candidate-link";
import { candidateTasks } from "@/lib/question-bank/candidate-tasks";
import { answerHint } from "@/lib/question-bank/answer-review";
import { initialNote, intakeContentIssue, likelyFigure, textFor } from "@/lib/question-bank/intake-analysis";
import { detectStudentAnswerLeakMarkers } from "@/lib/question-bank/student-answer-markers";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { parseStoredMaterialMeta } from "./question-capture-service";
import { bankEntries, canReadBank, agentCanFindMaterial } from "./bank-search-entries";
import { ServiceError } from "./service-error";

export function reviewKey(json: string) {
  return createHash("sha256").update(json).digest("hex");
}

const stale = () => new ServiceError("题目内容或题序已变化，请重新搜索后再核对", 409);
const denied = () => new ServiceError("设问不在当前授权范围，请重新搜索", 403);
type Source = { eligible?: number | bigint; id: string; title: string; pagesJson: string; taken: string };
const blankAliases = new Map<string, string>();

// Authorization is read from the material on every request. Never consult
// per-process upload grants here, or expand a teacher's selected sequence.
function* sharedQuestions(source: Source, only?: string, library = false) {
  const meta = parseStoredMaterialMeta(source.pagesJson);
  const review = meta.review ?? {};
  if (review.excludeAgentSearch || !permittedIntakeText(source.title)) return;
  if (!review.shared && !(library && agentCanFindMaterial(!!source.eligible, review))) return;
  const byNo = new Map(meta.questions.map((q) => [q.questionNo, q]));
  if (byNo.size !== meta.questions.length) return;
  const order = review.sequence ?? [...byNo.keys()];
  const issues=new Map(intakeCoverage(meta).repairs.map(v=>[v.no,v.reason]));
  const taken = new Set<string>(JSON.parse(source.taken));
  for (const no of order) {
    if ((only !== undefined && only !== no) || taken.has(no) || !permittedIntakeText(no)) continue;
    const original = byNo.get(no);
    if (
      !original?.stemText?.trim() ||
      original.hasLeakMarkers ||
      detectStudentAnswerLeakMarkers(textFor(original)).length
    )
      continue;
    // Scans sometimes include the identification strip in the middle of a
    // question. Omit the entire line from the read projection only.
    const stem = library
      ? original.stemText.replace(/^.*(?:姓名|学号)[ \t]*[:：].*$/gmu, "〔身份栏已隐藏〕")
      : original.stemText;
    const masked = stem !== original.stemText;
    const q = masked ? { ...original, stemText: stem } : original;
    if (!permittedIntakeText(textFor(q))) continue;
    const note = meta.intake?.notes?.[no];
    if (note?.excluded) continue;
    const focus = review.shared ? review.focus?.[no] : undefined;
    const answerSource = review.companion?.title;
    const saved = !!review.saved?.includes(no);
    const contentIssue = masked
      ? "已隐去身份栏，请核对题面范围"
      : meta.layoutPending
        ? "原卷题序待核对"
        : issues.get(no)??intakeContentIssue(q);
    const brief=meta.intake?.briefs?.[no];
    const solution = meta.intake?.solutions?.[no];
    yield {
      q,
      saved,
      contentIssue,
      focus: focus && permittedIntakeText(focus) ? focus : undefined,
      answerSource: answerSource && permittedIntakeText(answerSource) ? answerSource : undefined,
      context: {
        title: library ? source.title : undefined,
        brief:brief&&permittedIntakeText(JSON.stringify(brief))?brief:undefined,
        contentIssue: contentIssue || undefined,
        solution: solution?.questionHash === reviewKey(JSON.stringify(q)) ? answerHint(solution) : undefined,
        labels: (
          note ?? initialNote(q, blankAliases, !!(meta.intake?.layout || meta.intake?.work?.[no]))
        ).labels.filter((l) => permittedIntakeText(l.tag)),
        suggested: meta.intake?.suggestions?.[no]?.labels.filter((l) => permittedIntakeText(l.tag)),
        teacherLabels: !!note,
        hasImages: likelyFigure(q),
        unresolved: meta.intake?.work?.[no]?.remaining,
      },
    };
  }
}

// Only the selected version and question may supply text to a review. No
// raster IDs, local filenames, drawing regions or full source pages leave ST.
export async function inspectSharedTask(target: SharedTaskTarget, db: Prisma.TransactionClient = prisma, tool?: "preview"|"review") {
  if (target.origin || target.recordId) {
    if (tool || !target.origin || !target.recordId || !canReadBank()) throw denied();
    for await (const entry of bankEntries(target.materialId, target, db)) {
      const { q, context, origin, revision } = entry;
      if (entry.materialId !== target.materialId || q.questionNo !== target.no) throw denied();
      if (revision !== target.revision) throw stale();
      const task = Array.from(candidateTasks(q, context)).find(
        (t) => t.part === target.part && t.ref === target.ref,
      );
      if (!task) throw stale();
      return {
        status: "review_only",
        origin,
        target,
        title: entry.title,
        task,
        teacherPath: entry.teacherPath,
        questionId: origin === "bank" ? entry.id : undefined,
        versionId: entry.questionVersionId,
        original: {
          sharedStem: q.sharedStemText,
          stem: q.stemText,
          options: q.options,
          answer: q.answerText,
          analysis: q.analysisText,
        },
        catalogTerms: context.catalogTerms,
        needsVisualReview: !!context.hasImages || !!entry.contentIssue,
        contentIssue: entry.contentIssue,
        notice:
          origin === "bank"
            ? "正式题当前版本，选题时核对题图与适用范围。"
            : "旧收件箱待核题。未正式收录，原答案缺失时留空。",
      };
    }
    throw denied();
  }
  const row = await db.sourceMaterial.findUnique({
    where: { id: target.materialId },
    select: {
      id: true,
      title: true,
      pagesJson: true,
      sourceKind: true,
      usageScope: true,
      _count: { select: { paperIntakeBatches: true } },
      appearances: { select: { questionNo: true } },
    },
  });
  if (!row) throw denied();
  const [source] = sharedQuestions(
    {
      ...row,
      eligible: Number(
        row.usageScope === "private_teaching" &&
          !row._count.paperIntakeBatches &&
          ["pdf", "docx", "image", "webarchive", "chem_qb_import"].includes(row.sourceKind),
      ),
      taken: JSON.stringify(row.appearances.map((a) => a.questionNo)),
    },
    target.no,
    canReadBank(),
  );
  if (!source) throw denied();
  if (reviewKey(row.pagesJson) !== target.revision) throw stale();
  const { q, context, focus, saved, contentIssue, answerSource } = source;
  const hit = Array.from(candidateTasks(q, context)).find((t) => t.ref === target.ref && t.part === target.part);
  if (!hit) throw stale();
  const meta = parseStoredMaterialMeta(row.pagesJson);
  const permitted = !!meta.review?.shared && !!meta.review.shareCrops;
  if (tool && !meta.review?.shared) throw denied();
  const pending = tool==="review" ? (meta.review?.checks??[]).filter(c =>
      !c.outdated && c.questionHash===reviewKey(JSON.stringify(q)) && c.target.no===target.no &&
      c.target.part===target.part && c.target.ref===target.ref
    ).map(c=>c.suggestion).filter(s=>permittedIntakeText(JSON.stringify(s))) : undefined;
  const images = tool==="preview" ? await previewSharedQuestion(meta,q,permitted) : undefined;
  return {
    ...(images ? {content:images} : {}),
    ...(pending ? {pendingSuggestions:pending} : {}),
    canPreview: permitted && !!q.regions?.length && !q.requiresManualCrop && !q.hasLeakMarkers,
    canSuggest:!!meta.review?.shared,
    status: "review_only",
    origin: "candidate",
    target,
    title: row.title,
    teacherEdited: saved,
    focus,
    task: hit,
    original: {
      sharedStem: q.sharedStemText,
      stem: q.stemText,
      options: q.options,
      answer: q.answerText,
      analysis: q.analysisText,
      pages: hit.pages,
      answerPages: q.answerPages,
      answerSource,
    },
    needsVisualReview: context.hasImages || !!q.requiresManualCrop || !!contentIssue,
    contentIssue,
    teacherPath: candidatePath(target),
    notice: permitted ? "已允许按题核图。用 inspect 带 tool=preview 取裁图，tool=review 查待核建议。建议不等于教师确认。" :
      "保留原文和教师修订。合列答案仅供查证，不直接视为该小问的答案。需看图时请教师在本机核对。未确认入库。",
  };
}

// Use stored regions only. Do not accept a page, asset id or coordinates from a search client.
async function previewSharedQuestion(
  meta: ReturnType<typeof parseStoredMaterialMeta>, q: Parameters<typeof candidateTasks>[0], enabled:boolean
) {
  if (!enabled) throw new ServiceError("教师尚未允许助教查看本卷裁图。可从核对页管理共享。",403);
  if (q.hasLeakMarkers || q.requiresManualCrop || !q.regions?.length ||
      !permittedIntakeText(textFor(q)) || unsafeStudentText(q.stemText) || q.stemText.includes("〔身份栏已隐藏〕")) throw denied();
  const { studentCrop } = await import("./question-asset-storage");
  const { readIntakePage } = await import("./qwen-intake-runner");
  const images = [];
  for (const rect of q.regions) {
    const page = rect.page ?? q.pageStart, pg = meta.pages[page-1], id=meta.pageRasterAssetIds[page-1];
    if (!pg || !id || rect.w<=0 || rect.h<=0 || (rect.w>=pg.width && rect.h>=pg.height) ||
        (!meta.review?.companion && q.answerPages?.includes(page)) ||
        meta.intake?.agentPaper?.catalog?.["p"+page]?.answers.length ||
        pg.textLines.some(l=>l.y+l.height>rect.y && l.y<rect.y+rect.h && (!permittedIntakeText(l.text)||unsafeStudentText(l.text)))) throw denied();
    const masks=pg.textLines.flatMap(l=>l.overprints?.map(o=>o.rect)??[]);
    const img=await studentCrop(await readIntakePage(id),rect,masks);
    images.push({type:"image" as const,mimeType:"image/png",data:img.data.toString("base64")});
  }
  return images;
}

// Corrections never become question text, annotations, sharing settings or
// approvals. Keep them out of search so an unreviewed answer cannot become
// the source for another agent's verification.
export async function suggestSharedTask(target: SharedTaskTarget, suggestion: TaskSuggestion) {
  if (target.origin || target.recordId) throw denied();
  if (!permittedIntakeText(suggestion.proposedText) || !permittedIntakeText(suggestion.reason))
    throw new ServiceError("请移除学生信息和私人联系方式", 400);
  const row = await prisma.sourceMaterial.findUnique({
    where: { id: target.materialId },
    select: { id: true, title: true, pagesJson: true, appearances: { select: { questionNo: true } } },
  });
  if (!row) throw denied();
  const [source] = sharedQuestions(
    { ...row, taken: JSON.stringify(row.appearances.map((a) => a.questionNo)) },
    target.no,
  );
  if (!source) throw denied();
  const meta = parseStoredMaterialMeta(row.pagesJson);
  if (meta.review?.shared !== true) throw denied();
  const checks = meta.review.checks ?? [];
  const questionHash = reviewKey(JSON.stringify(source.q));
  const prior = checks.find(
    (c) =>
      c.target.no === target.no &&
      c.target.part === target.part &&
      c.target.ref === target.ref &&
      c.suggestion.field === suggestion.field &&
      c.questionHash === questionHash,
  );
  const receipt = (revision: string, deduplicated: boolean) => ({
    state: "pending",
    deduplicated,
    formalWrites: 0,
    target: { ...target, revision },
    teacherPath: candidatePath({ ...target, revision }),
  });
  const current = reviewKey(row.pagesJson);
  if (
    prior?.target.revision === target.revision &&
    JSON.stringify(prior.suggestion) === JSON.stringify(suggestion)
  )
    return receipt(current, true);
  if (target.revision !== current) throw stale();
  if (prior || checks.length >= 200) throw new ServiceError("已有待核意见或已达本卷上限，请先由教师核对", 409);
  const hit = Array.from(candidateTasks(source.q, source.context)).find(
    (t) => t.ref === target.ref && t.part === target.part,
  );
  if (!hit) throw stale();
  meta.review.checks = [...checks, { target, suggestion, quote: hit.quote.slice(0, 320), questionHash }];
  // Update only the review field. Retain opaque metadata and every original version.
  const pagesJson = JSON.stringify({ ...JSON.parse(row.pagesJson), review: meta.review });
  const changed = await prisma.sourceMaterial.updateMany({
    where: { id: row.id, pagesJson: row.pagesJson, appearances: { none: { questionNo: target.no } } },
    data: { pagesJson },
  });
  if (!changed.count) throw stale();
  return receipt(reviewKey(pagesJson), false);
}

export async function searchSharedTasks(
  query: string,
  offset: number,
  limit: number,
  revision?: string,
  materialId?: string,
) {
  // Read and discard one small group of materials at a time. This avoids
  // building a complete intake sheet and running duplicate checks per paper.
  const library = canReadBank();
  const clauses = taskSearch(query, library
    ? intakeAliases((await teacherTerms()).filter(t=>permittedIntakeText(JSON.stringify([t.tag,t.aliases]))))
    : undefined);
  type Hit = ReturnType<typeof result>;
  const groups: Record<"bank" | "candidate" | "inbox", Hit[]> = { bank: [], candidate: [], inbox: [] };
  function result(
    hit: ReturnType<typeof candidateTasks> extends Generator<infer T> ? T : never,
    target: SharedTaskTarget,
    title: string,
    saved: boolean,
    hasAnswer: boolean,
    extra: { teacherPath?: string; questionId?: string; versionId?: string; catalogTerms?: string[] },
  ) {
    return {
      origin: target.origin ?? "candidate",
      teacherPath: extra.teacherPath ?? candidatePath(target),
      target,
      title,
      teacherEdited: saved,
      ...extra,
      pages: target.origin === "inbox" ? undefined : hit.pages,
      kind: hit.kind,
      description:hit.description,
      quote: hit.quote.length <= 300 ? hit.quote : hit.quote.slice(0, 96) + " … " + hit.quote.slice(-190),
      terms: hit.terms,
      proposedTerms: hit.proposedTerms,
      answerState: !hasAnswer
        ? "missing"
        : hit.answer
          ? "located"
          : hit.parentAnswer
            ? "grouped"
            : "check_parent",
      matchScope: hit.matchScope,
      score: hit.score, matchReasons:hit.matchReasons,
      qualityFlags: hit.qualityFlags,
      review: hit.review,
    };
  }
  const matchedMaterials = new Set<string>();
  const totals = { bank: 0, candidate: 0, inbox: 0 };
  const matched = { bank: 0, candidate: 0, inbox: 0 };
  let matches = 0;
  const snapshot = createHash("sha256").update(JSON.stringify([query, materialId, library]));
  // A captured candidate is already suppressed by its source appearance.
  // Collapse an older import only for the same original, number AND content.
  const indexed = new Set<string>();
  const fingerprint = (id: string, q: Parameters<typeof candidateTasks>[0]) =>
    reviewKey(
      JSON.stringify([id, q.questionNo, q.sharedStemText ?? "", q.stemText, ...q.options])
        .normalize("NFKC")
        .replace(/\s/g, ""),
    );
  let after = "";
  async function* sources() {
    for (;;) {
      const rows = await prisma.$queryRaw<Source[]>`
        SELECT m.id,m.title,m.pagesJson,
          (SELECT json_group_array(a.questionNo) FROM QuestionSourceAppearance a WHERE a.materialId=m.id) AS taken,
          (m.usageScope='private_teaching' AND m.sourceKind IN ('pdf','docx','image','chem_qb_import','webarchive')
           AND NOT EXISTS(SELECT 1 FROM PaperIntakeBatch p WHERE p.sourceMaterialId=m.id)) AS eligible
        FROM SourceMaterial m WHERE m.id>${after} AND (${materialId ?? null} IS NULL OR m.id=${materialId ?? null})
          AND CASE WHEN json_valid(m.pagesJson) THEN json_array_length(m.pagesJson,'$.questions')>0
            AND (${library ? 1 : 0}=1 OR json_type(m.pagesJson,'$.review.shared')='true') ELSE 0 END
        ORDER BY m.id LIMIT 12`;
      for (const row of rows) {
        const revision = reviewKey(row.pagesJson);
        for (const entry of sharedQuestions(row, undefined, library)) {
          if (library) indexed.add(fingerprint(row.id, entry.q));
          yield { ...entry, origin: "candidate" as const, materialId: row.id, title: row.title, revision };
        }
      }
      if (rows.length < 12) break;
      after = rows.at(-1)!.id;
    }
    if (library)
      for await (const entry of bankEntries(materialId)) {
        if (entry.origin === "inbox" && indexed.has(fingerprint(entry.materialId, entry.q))) continue;
        yield entry;
      }
  }
  for await (const entry of sources()) {
    const { q, context, origin, saved, revision: version, materialId: id, title } = entry;
    totals[origin]++;
    let counted = false;
    for (const hit of candidateTasks(q, context, query, clauses)) {
      if (!counted) {
        matched[origin]++;
        counted = true;
        matchedMaterials.add(id);
        snapshot.update(JSON.stringify([origin, id, title, version, hit.no]));
      }
      matches++;
      snapshot.update(JSON.stringify([hit.ref,hit.part,hit.score,hit.matchReasons]));
      const target: SharedTaskTarget = {
        materialId: id,
        revision: version,
        no: hit.no,
        part: hit.part,
        ref: hit.ref,
        ...(entry.origin !== "candidate" ? { origin: entry.origin, recordId: entry.id } : {}),
      };
      groups[origin].push(
        result(hit, target, title, saved, !!q.answerText, {
          ...(entry.origin === "bank" ? { questionId: entry.id, versionId: entry.questionVersionId } : {}),
          ...(entry.origin !== "candidate" ? { teacherPath:entry.teacherPath, catalogTerms: entry.context.catalogTerms.slice(0, 12) } : {}),
        }),
      );
    }
  }
  // Stable source order for equal scores, including pages beyond the first.
  const ranked: Hit[] = [];
  for (
    let i = 0;
    i < Math.max(groups.bank.length, groups.candidate.length, groups.inbox.length);
    i++
  ) {
    for (const group of Object.values(groups)) {
      if (group[i]) ranked.push(group[i]);
    }
  }
  // Rank before paginating.
  const items = ranked.sort((a,b)=>b.score-a.score).slice(offset,offset+limit);
  const version = snapshot.digest("hex");
  if (revision && version !== revision) throw stale();
  return {
    status: "review_only",
    matches,
    materials: matchedMaterials.size,
    ...(library ? { totals, matched } : {}),
    items,
    revision: version,
    nextOffset: offset + items.length < matches ? offset + items.length : null,
    notice: library
      ? "统一检索已授权题目。totals 和 matched 按题目记录计，matches 按设问计。同卷不同拆法可能重叠。bank 为正式题，candidate 为材料候选，inbox 为旧收件箱。用 target 核对原文，翻页带 revision。"
      : "只查教师已共享的候选，命中按设问计。按原样传回 target 查看原题和对应答案。翻页带上本次 revision。未命中不代表私有材料中没有。",
  };
}
