import {fillBodies, readMaterialMeta, recorded} from "./source-questions";
import {membership} from "@/lib/question-bank/question-groups";
import type {RecordRow} from "./bank-search-entries";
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
import { bankCrops, evidenceImages } from "./agent-evidence";

export function reviewKey(json: string) {
  return createHash("sha256").update(json).digest("hex");
}

const stale = () => new ServiceError("题目内容或题序已变化，请重新搜索后再核对", 409);
const denied = () => new ServiceError("设问不在当前授权范围，请重新搜索", 403);
type Source = { eligible?: number | bigint; id: string; title: string; pagesJson: string; taken: string };
const blankAliases = new Map<string, string>();

// Authorization is read from the material on every request. Never consult
// per-process upload grants here, or expand a teacher's selected sequence.
function* sharedQuestions(source: Source, meta:ReturnType<typeof parseStoredMaterialMeta>, only?: string, library = false) {
  const review = meta.review ?? {};
  if (review.excludeAgentSearch || !permittedIntakeText(source.title)) return;
  if (!review.shared && !(library && agentCanFindMaterial(!!source.eligible, review))) return;
  const byNo = new Map(meta.questions.map((q) => [q.questionNo, q]));
  const ambiguous=new Set<string>();
  const found=new Set<string>();
  for(const q of meta.questions){
    if(found.has(q.questionNo))ambiguous.add(q.questionNo);
    found.add(q.questionNo);
  }
  const order = review.sequence ?? [...byNo.keys()];
  const issues=new Map(intakeCoverage(meta).repairs.map(v=>[v.no,v.reason]));
  const taken = new Set<string>(JSON.parse(source.taken));
  // If a prerequisite is outside the shared portion, the dependent
  // question would disclose its text, even if its own number was shared.
  const hidden=new Set<string>();
  for(const g of meta.groups??[])for(const m of g.members){
    const q=byNo.get(m.no);
    if(!order.includes(m.no)||meta.intake?.notes?.[m.no]?.excluded||q?.hasLeakMarkers||
        m.dependsOn?.some(no=>hidden.has(no)))hidden.add(m.no);
  }
  for (const no of order) {
    if ((only !== undefined && only !== no) || taken.has(no) || !permittedIntakeText(no)) continue;
    const group=membership(meta.groups,no);
    if(ambiguous.has(no)||hidden.has(no))continue;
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
      group,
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

// Resolve a saved question ID back into the same scoped read used by find.
// Never infer a sub-question number or expose unfiltered import payloads.
export async function pendingTarget(db:Prisma.TransactionClient,questionId:string,versionId?:string){
  const a=await db.questionSourceAppearance.findFirst({
    where:{questionId,question:{reviewState:"unreviewed",currentVersionId:versionId}},
    select:{materialId:true,questionNo:true,importId:true,material:{select:{pagesJson:true,title:true,sourceKind:true,
      usageScope:true,_count:{select:{paperIntakeBatches:true}}}}}
  });
  if(!a)return;
  const {materialId,material}=a;
  if(a.importId){
    for await(const e of bankEntries(materialId,undefined,db)){
      if(e.origin!=="inbox"||e.id!==a.importId)continue;
      const task=candidateTasks(e.q,e.context).next().value;
      if(task)return {materialId,no:e.q.questionNo,origin:"inbox" as const,recordId:e.id,revision:e.revision,part:task.part,ref:task.ref};
    }
  }else{
    const eligible=Number(material.usageScope==="private_teaching"&&!material._count.paperIntakeBatches&&
      ["pdf","docx","image","webarchive","chem_qb_import"].includes(material.sourceKind));
    const [source]=sharedQuestions({...material,id:materialId,eligible,taken:"[]"},
      await readMaterialMeta(material.pagesJson,db),a.questionNo,canReadBank());
    if(!source)return;
    const task=candidateTasks(source.q,source.context).next().value;
    if(task)return {materialId,no:a.questionNo,revision:reviewKey(material.pagesJson),part:task.part,ref:task.ref};
  }
}

// Only the selected version and question may supply text to a review. No
// raster IDs, local filenames, drawing regions or full source pages leave ST.
// Suggestions follow the same version and access checks as the original question.
// Recheck the other end of a relation as it may have been updated or unshared.
export async function readableVersions(db:Prisma.TransactionClient,ids:string[]){
  const rows=await db.question.findMany({where:{id:{in:[...new Set(ids)]},reviewState:{not:"withdrawn"}},
    select:{id:true,currentVersionId:true,reviewState:true}});
  const allowed=new Map<string,string>();
  for(const q of rows){
    const v=q.currentVersionId;
    if(v && (q.reviewState==="recorded" || (canReadBank() && await pendingTarget(db,q.id,v))))allowed.set(q.id,v);
  }
  return allowed;
}

export async function pendingAdvice(db:Prisma.TransactionClient,versionId?:string|null){
  if(!versionId || !canReadBank())return [];
  const notes=await db.questionTagProposal.findMany({where:{status:"pending",OR:[{versionId},{peerVersionId:versionId}]},
    select:{dimension:true,tag:true,part:true,evidence:true,questionId:true,versionId:true,peerQuestionId:true,peerVersionId:true},
    orderBy:{createdAt:"desc"}});
  const peers=notes.flatMap(n=>n.peerQuestionId?[n.versionId===versionId?n.peerQuestionId:n.questionId]:[]);
  const visible=peers.length?await readableVersions(db,peers):new Map<string,string>();
  return notes.filter(n=>permittedIntakeText(JSON.stringify(n)) && (!n.peerQuestionId ||
    (n.versionId===versionId?visible.get(n.peerQuestionId)===n.peerVersionId:visible.get(n.questionId)===n.versionId)));
}

const selectionUsage = "已保存的题可检索、进篮、组卷。使用时核验，无需先逐题审批。定稿由教师确认。";

export async function inspectSharedTask(target: SharedTaskTarget, db: Prisma.TransactionClient = prisma, tool?: "preview"|"review") {
  if (target.origin || target.recordId) {
    if ((tool && (tool !== "preview" || target.origin !== "bank")) || !target.origin || !target.recordId || !canReadBank()) throw denied();
    for await (const entry of bankEntries(target.materialId, target, db)) {
      if(entry.origin==="candidate")continue;
      const { q, context, origin, revision } = entry;
      if (entry.materialId !== target.materialId || q.questionNo !== target.no) throw denied();
      if (revision !== target.revision) throw stale();
      const task = Array.from(candidateTasks(q, context)).find(
        (t) => t.part === target.part && t.ref === target.ref,
      );
      if (!task) throw stale();
      const crops = origin === "bank" && entry.questionVersionId
        ? await bankCrops(db, entry.questionId, entry.questionVersionId, entry.materialId, target.no)
        : [];
      if (tool === "preview" && !crops.length) throw new ServiceError("本题没有可共享的裁图，可在题库核对原件。", 403);
      return {
        canPreview: crops.length > 0,
        ...(tool === "preview" ? { content: await evidenceImages(crops) } : {}),
        status: "question_detail",
        usage: selectionUsage,
        origin,
        target,
        title: entry.title,
        task,
        teacherPath: entry.teacherPath,
        pendingAdvice:await pendingAdvice(db,entry.questionVersionId),
        questionId:entry.questionId,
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
          crops.length ? "已收录题当前版本。需要看图时，原样传回 target，使用 inspect 和 tool=preview。" : origin === "bank"
            ? "已收录题当前版本，暂无可分享的裁图。"
            : "已入库，来自旧导入记录，原答案缺失时留空。",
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
      appearances: { select: { questionNo: true,questionId:true,origin:true,question:{select:{currentVersionId:true,reviewState:true}} } },
    },
  });
  if (!row) throw denied();
  const meta=await readMaterialMeta(row.pagesJson,db);
  const [source] = sharedQuestions(
    {
      ...row,
      eligible: Number(
        row.usageScope === "private_teaching" &&
          !row._count.paperIntakeBatches &&
          ["pdf", "docx", "image", "webarchive", "chem_qb_import"].includes(row.sourceKind),
      ),
      taken: JSON.stringify(row.appearances.filter(a=>a.question.reviewState!=="unreviewed" && a.origin!=="import").map((a) => a.questionNo)),
    },
    meta,target.no,
    canReadBank(),
  );
  if (!source) throw denied();
  if (reviewKey(row.pagesJson) !== target.revision) throw stale();
  const { q, context, focus, saved, contentIssue, answerSource } = source;
  const hit = Array.from(candidateTasks(q, context)).find((t) => t.ref === target.ref && t.part === target.part);
  if (!hit) throw stale();
  const link=row.appearances.find(a=>a.origin==="sheet"&&a.questionNo===target.no);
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
    pendingAdvice:await pendingAdvice(db,link?.question.currentVersionId),
    questionId:link?.questionId,versionId:link?.question.currentVersionId??undefined,group:source.group,
    canPreview: permitted && !!q.regions?.length && !q.requiresManualCrop && !q.hasLeakMarkers,
    canSuggest:!!meta.review?.shared,
    status: "question_detail",
    usage: selectionUsage,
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
      wordLines:q.wordLines,
      answerLine:q.answerLine,
      answerPages: q.answerPages,
      answerSource,
    },
    needsVisualReview: context.hasImages || !!q.requiresManualCrop || !!contentIssue,
    contentIssue,
    teacherPath: candidatePath(target),
    notice: permitted ? "已允许按题核图。用 inspect 带 tool=preview 取裁图，tool=review 查待核建议。建议不等于教师确认。" :
      "保留原文和教师修订。合列答案仅供查证，不直接视为该小问的答案。已入库，需看图时请教师在本机核对。",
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
    select: { id: true, title: true, pagesJson: true, appearances: { select: { questionNo: true,questionId:true,origin:true,question:{select:{currentVersionId:true,reviewState:true}} } } },
  });
  if (!row) throw denied();
  const meta=await readMaterialMeta(row.pagesJson);
  const [source] = sharedQuestions(
    { ...row, taken: JSON.stringify(row.appearances.filter(a=>a.question.reviewState!=="unreviewed" && a.origin!=="import").map((a) => a.questionNo)) },
    meta,target.no,
  );
  if (!source) throw denied();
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
    where: { id: row.id, pagesJson: row.pagesJson, appearances: { none: { questionNo: target.no, ...recorded,origin:{not:"import"} } } },
    data: { pagesJson },
  });
  if (!changed.count) throw stale();
  return receipt(reviewKey(pagesJson), false);
}

// Agent selection uses the same permission checks and ranking as find.
// Collapse after ranking, before paging, retaining the best matching subquestion.
export async function selectionByQuestion(query = "", materialId?:string, sharedIds?:Set<string>) {
  if (!canReadBank()) return undefined;
  const {items}=await searchSharedTasks(query,0,Number.MAX_SAFE_INTEGER,undefined,materialId,sharedIds);
  const result=new Map<string,{versionId:string;target:SharedTaskTarget;rank:number;pending:boolean}>();
  for(const hit of items){
    if(hit.questionId && hit.versionId && !result.has(hit.questionId))
      result.set(hit.questionId,{versionId:hit.versionId,target:hit.target,rank:result.size,pending:hit.origin!=="bank"});
  }
  return result;
}
export type AgentSelection = NonNullable<Awaited<ReturnType<typeof selectionByQuestion>>>;

export async function searchSharedTasks(
  query: string,
  offset: number,
  limit: number,
  revision?: string,
  materialId?: string,
  sharedIds?: Set<string>,
) {
  // Read and discard one small group of materials at a time. This avoids
  // building a complete intake sheet and running duplicate checks per paper.
  const library = canReadBank();
  // A proposed term is only a search hint. candidateTasks checks its exact part and quotation.
  const hints=new Map<string,import("@/lib/contracts/question-intake").IntakeLabel[]>();
  if(library && query.trim()){
    const notes=await prisma.questionTagProposal.findMany({where:{status:"pending",peerQuestionId:null},
      select:{versionId:true,dimension:true,tag:true,part:true,evidence:true}});
    for(const {versionId,dimension,tag,part,evidence} of notes){
      if(!permittedIntakeText(JSON.stringify([tag,part,evidence])))continue;
      const group=hints.get(versionId)??[];
      group.push({dimension,tag,part:part??"",evidence});
      hints.set(versionId,group);
    }
  }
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
    extra: { group?:ReturnType<typeof membership>;teacherPath?: string; questionId?: string; versionId?: string; catalogTerms?: string[] },
  ) {
    return {
      origin: target.origin ?? "candidate",
      teacherPath: extra.teacherPath ?? candidatePath(target),
      target,
      title,
      teacherEdited: saved,
      ...extra,
      pages: target.origin === "inbox" ? undefined : hit.pages,
      wordLines:hit.wordLines,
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
  async function* sources() {
    // Read question bodies exactly once. Fetch the intake notes only for
    // materials represented by these rows, never search the OCR text.
    const sheets=new Map<string,RecordRow[]>();
    for await(const entry of bankEntries(materialId)){
      if(entry.origin!=="candidate"){yield entry;continue;}
      const items=sheets.get(entry.row.materialId)??[];
      items.push(entry.row);sheets.set(entry.row.materialId,items);
    }
    const ids=[...sheets.keys()].sort();
    for(let i=0;i<ids.length;i+=24){
      const materials=await prisma.sourceMaterial.findMany({where:{id:{in:ids.slice(i,i+24)}},
        select:{id:true,title:true,pagesJson:true},orderBy:{id:"asc"}});
      for(const m of materials){
        const rows=sheets.get(m.id)!;
        const byNo=new Map(rows.map(v=>[v.no,v]));
        const meta=parseStoredMaterialMeta(m.pagesJson);
        const versions=new Map(rows.map(v=>[v.versionId!,{id:v.versionId!,stemText:v.stem,optionsJson:v.options,
          answerText:v.answer,analysisText:v.analysis,sharedStemText:v.shared}]));
        meta.questions=meta.questions.filter(q=>byNo.has(q.questionNo));
        fillBodies(meta,versions);
        const revision=reviewKey(m.pagesJson);
        for(const entry of sharedQuestions({...m,taken:"[]",eligible:1},meta,undefined,library)){
          const version=byNo.get(entry.q.questionNo)!;
          yield {...entry,origin:"candidate" as const,materialId:m.id,title:m.title,revision,
            questionId:version.id,questionVersionId:version.versionId!};
        }
      }
    }
  }
  for await (const entry of sources()) {
    const { q, context, origin, saved, revision: version, materialId: id, title } = entry;
    if(entry.questionId)sharedIds?.add(entry.questionId);
    totals[origin]++;
    let counted = false;
    const advice=entry.questionVersionId && hints.get(entry.questionVersionId);
    const scoped=advice?{...context,suggested:[...("suggested" in context?context.suggested??[]:[]),...advice]}:context;
    for (const hit of candidateTasks(q, scoped, query, clauses)) {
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
          questionId:entry.questionId, versionId:entry.questionVersionId,
          ...(entry.origin==="candidate"?{group:entry.group}:{}),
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
    status: "search_results",
    usage: selectionUsage,
    ...(library?{questionCount:new Set(ranked.map(h=>h.questionId).filter(Boolean)).size}:{}),
    matches,
    materials: matchedMaterials.size,
    ...(library ? { totals, matched } : {}),
    items,
    revision: version,
    nextOffset: offset + items.length < matches ? offset + items.length : null,
    notice: library
      ? "统一检索已授权题目。totals 和 matched 按题目记录计，matches 按设问计，questionCount 是按题目 ID 去重后的命中数。同卷不同拆法可能重叠。各来源均返回同一题库的稳定 ID。bank 已收录，candidate 和 inbox 为使用时核验的来源。推荐用 paper_draft.recommend 传原样 target。用 target 核对原文，翻页带 revision。"
      : "只查教师已共享的候选，命中按设问计。按原样传回 target 查看原题和对应答案。翻页带上本次 revision。未命中不代表私有材料中没有。",
  };
}
