import { promptConcerns } from "@/lib/question-bank/prompt-safety";
import { appearanceImages, bindVersionImages } from "@/lib/question-bank/paper-images";
import { agentCanFindMaterial } from "./bank-search-entries";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { buildQuestionSemanticIR, evaluatePrerequisiteVerification, type SemanticAssetInfo } from "@/lib/question-bank/semantic-ir";
import {
  assertCleanQuestionContent,
  reviseQuestionVersion,
} from "./question-capture-service";
import { ServiceError } from "./service-error";
import { mapAnnotationDto, mapVersionDto } from "@/lib/question-bank/version-view";

export async function libraryList(view: string, text: string, offset: number, pageIds?: string[]) {
  const q = text.trim();
  const take = 30;
  const skip = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const counts = await Promise.all([
    prisma.question.count({where:{reviewState:{not:"withdrawn"}}}),
    prisma.question.count({where:{reviewState:"unreviewed"}}),
    prisma.sourceMaterial.count(),
  ]);
  if (view === "materials") {
    // Keep the full OCR pages and question text out of list responses.
    const tagged=q ? await prisma.$queryRaw<{id:string}[]>`
       SELECT id FROM SourceMaterial
       WHERE EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(pagesJson) THEN pagesJson ELSE '[]' END,'$.review.focus')
         WHERE instr(lower(value),lower(${q}))>0)` : [];
    const where:Prisma.SourceMaterialWhereInput={OR:[{title:{contains:q}},{id:{in:tagged.map(row=>row.id)}}]};
    const rows = await prisma.sourceMaterial.findMany({
      where, take, skip,
      orderBy: [{ title: "asc" }, { id: "asc" }],
      select: { id:true, title:true, fileAssetId:true, pageCount:true, sourceKind:true, usageScope:true, mimeType:true, _count:{select:{appearances:{where:{question:{reviewState:"recorded"}}},paperIntakeBatches:true}} },
    });
    const progress = rows.length?await prisma.$queryRaw<Array<{id:string; candidates:bigint; saved:bigint; paired:string|null; shared:bigint|null; excluded:bigint|null; processed:bigint;pending:string|null}>>`
      SELECT id, json_array_length(meta,'$.questions') candidates, json_array_length(meta,'$.review.saved') saved,
        json_extract(meta,'$.review.companion.title') paired, json_extract(meta,'$.review.shared') shared, json_extract(meta,'$.review.excludeAgentSearch') excluded,
        json_array_length(meta,'$.pages') processed, json_type(meta,'$.review.proposal') pending
      FROM (SELECT id, CASE WHEN json_valid(pagesJson) THEN pagesJson ELSE '[]' END meta FROM SourceMaterial
            WHERE id IN (SELECT value FROM json_each(${JSON.stringify(rows.map(row=>row.id))})))`:[];
    return {
      counts, total: await prisma.sourceMaterial.count({ where }),
      items: rows.map(({mimeType,_count,usageScope,...item})=>{
        const row=progress.find(p=>p.id===item.id);
        const agentCanSearch=!!row?.candidates && agentCanFindMaterial(usageScope==="private_teaching" && !_count.paperIntakeBatches,{
          shared:row.shared==null?undefined:!!row.shared,excludeAgentSearch:row.excluded==null?undefined:!!row.excluded,companion:row.paired
        });
        return {...item,agentCanSearch,pdf:mimeType==="application/pdf",captured:_count.appearances,processed:Boolean(row?.processed),
          candidates:Number(row?.candidates??0),saved:Number(row?.saved??0),paired:row?.paired,pendingSelection:!!row?.pending,sharedWithAgent:Boolean(row?.shared)};
      }),
    };
  }
  const variants = Array.from(new Set([q,q.normalize("NFKC"),q.replace(/[0-9]/g,d=>"₀₁₂₃₄₅₆₇₈₉"[Number(d)])]));
  const where:Prisma.QuestionWhereInput = pageIds!==undefined ? {id:{in:pageIds}} : q
    ? {
        OR: [
          {
            versions: {
              some: {
                OR: variants.flatMap(contains=>[
                  { stemText: { contains } },
                  { sharedStemText: { contains } },
                  { optionsJson: { contains } },
                  { analysisText: { contains } },
                  { answerText: { contains } },
                ]),
              },
            },
          },
          {
            appearances: {
              some: {
                OR: [
                  { material: { title: { contains: q } } },
                  { sectionTitle: { contains: q } },
                  { questionNo: { contains: q } },
                ],
              },
            },
          },
          { id:q },{appearances:{some:{OR:[{importId:q},{issues:{contains:q}}]}}},
          { annotations: { some: { tag: { contains: q }, isActive: true } } },
        ],
      }
    : {};
  where.reviewState=view==="pending"?"unreviewed":{not:"withdrawn"};
  const rows = await prisma.question.findMany({
    where,
    take,
    skip:pageIds===undefined?skip:0,
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    include: {
      versions: true,
      appearances: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: { material: { select: { title: true, fileAssetId: true, mimeType: true, sourceKind:true } } },
      },
      annotations: {
        where: { isActive: true },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          questionId: true,
          questionVersionId:true,
          dimension: true,
          tag: true,
          description: true,
          evidence: true,
          source: true,
          supersedesId: true,
          targetPart: true,
          isActive: true,
          createdAt: true,
        },
      },
    },
  });
  const currentVersions = new Map(rows.map((row) => [row.id, row.versions.find((version) => version.id === row.currentVersionId)]));
  const assetIds = pageIds ? [...new Set([...currentVersions.values()].flatMap((version) => version
    ? [version.originalImageAssetId, ...options(version.diagramAssetIdsJson)].filter((id): id is string => Boolean(id))
    : []))] : [];
  const assets = assetIds.length ? await prisma.questionAsset.findMany({
    where: { OR: [{ id: { in: assetIds } }, { derivedFromAssetId: { in: assetIds }, assetKind: "display_derivative" }] },
    select: { id: true, mimeType: true, assetKind: true, width: true, height: true, derivedFromAssetId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  }) : [];
  const derivatives = new Map(assets.filter((asset) => asset.assetKind === "display_derivative" && asset.derivedFromAssetId)
    .map((asset) => [asset.derivedFromAssetId, asset.id]));
  const semanticAssets: SemanticAssetInfo[] = assets.map((asset) => ({
    ...asset,
    displayDerivativeAssetId: derivatives.get(asset.id) ?? null,
    displayDerivativeReady: derivatives.has(asset.id),
  }));
  return {
    counts,
    total: await prisma.question.count({ where }),
    items: rows.map((r) => {
      const a = r.appearances.find(row => row.origin === "import") ?? r.appearances[0];
      const v = currentVersions.get(r.id);
      const display = v ? bindVersionImages(v, appearanceImages(r.appearances)) : undefined;
      const semanticInput = pageIds && v && display ? {
        questionId: r.id,
        currentVersion: {
          ...mapVersionDto(v), sharedStemText: display.scan ? null : display.shared,
          stemText: display.scan ?? display.stem, options: display.scan ? [] : display.options,
          answerText: display.answer, analysisText: display.analysis,
        },
        annotations: r.annotations.map(mapAnnotationDto),
        assets: semanticAssets,
      } : null;
      const semantic = semanticInput ? buildQuestionSemanticIR({ ...semanticInput, includeAnswerAnalysis: true }) : null;
      return {
        id: r.id,
        display,
        title: a?.material.title,
        reviewState:r.reviewState,
        materialId:a?.materialId,
        sourceKind:a?.material.sourceKind,
        pdf:a?.material.mimeType==="application/pdf",
        origin:a?.origin,
        ...((a?.origin==="import"&&r.reviewState==="unreviewed")?{revision:a.revision}:{}),
        raw:a?.importId?JSON.parse(a.originalJson).raw_text:undefined,
        issues: [...new Set<string>([...JSON.parse(a?.issues||"[]"),...(!v?.answerText?["MISSING_ANSWER"]:[])])],
        no: a?.questionNo,
        pageStart: a?.pageStart, pageEnd: a?.pageEnd,
        fileAssetId: a?.material.fileAssetId,
        version: v?.id,
        versionNumber: v?.versionNumber,
        ...(semantic && semanticInput ? {
          semantic: { blocks: semantic.blocks, contentGaps: semantic.contentGaps },
          verificationTier: evaluatePrerequisiteVerification({ ...semanticInput, verificationMode: "any_active" }).tier,
        } : {}),
        stem: v?.stemText,
        shared: v?.sharedStemText,
        options: options(v?.optionsJson),
        answer: v?.answerText,
        analysis: v?.analysisText,
        images: [
          v?.originalImageAssetId,
          ...JSON.parse(v?.diagramAssetIdsJson || "[]"),
        ]
          .filter(Boolean)
          .map((id) => ({ id })),
        annotations: r.annotations.filter(ann=>!ann.questionVersionId||ann.questionVersionId===v?.id).map((ann) => ({
          id: ann.id,
          dimension: ann.dimension,
          tag: ann.tag,
          description: ann.description,
          evidence: ann.evidence,
          source: ann.source,
          supersedesId: ann.supersedesId,
        })),
      };
    }),
  };
}

function options(s?: string): string[] {
  try {
    return JSON.parse(s || "[]").map(
      (o: string | { key: string; text: string }) =>
        typeof o === "string" ? o : o.key + ". " + o.text,
    );
  } catch {
    return [];
  }
}

const edit = z
  .object({
    action: z.enum(["save", "publish", "new", "revise"]),
    id: z.string().optional(),
    revision: z.number().int().optional(),
    version: z.string().optional(),
    stem: z.string().max(30000),
    options: z.array(z.string().max(5000)).max(50),
    answer: z.string().max(20000),
    analysis: z.string().max(50000),
  })
  .strict();

export async function libraryWrite(body: unknown, recovery?: {source:string;objects:(number|null)[]}) {
  const { action, id, version, revision, ...fields } = edit.parse(body);
  const { stem, answer, analysis, options } = fields;
  const stale = () => new ServiceError("内容已变更，请刷新后重试", 409);
  if(!stem.trim())throw new ServiceError("请保留可识别的题干",400);
  if (action === "publish") {
    const issues = promptConcerns(stem, options);
    if (issues.blockers.includes("missing_diagram_asset") || issues.empty.length)
      throw new ServiceError("题面或选项还缺图文，可先保存待核版本。", 400);
    if (issues.blockers.includes("unsafe_student_text"))
      throw new ServiceError("题面含答案、解析或私人批注，请先分开。", 400);
  }
  const analysisStatus = analysis.trim() && answer.trim() ? "complete" : "pending_supplement";
  if (action === "revise") {
    if (!id || !version) throw stale();
    const result = await reviseQuestionVersion({
      questionId: id,
      expectedVersionId: version,
      changeKind: "content_revision",
      stemText: stem,
      answerText: answer,
      analysisText: analysis || null,
      analysisStatus,
      options,
      createdBy: "teacher",
    });
    return { id: result.question.id };
  }
  return prisma.$transaction(async (tx) => {
    const entry = action!=="new"&&id ? await tx.questionSourceAppearance.findFirst({
      where:{origin:"import",OR:[{questionId:id},{importId:id}],question:{reviewState:"unreviewed"}},
      include:{question:{select:{currentVersionId:true}}},
    }):null;
    if(action!=="new"&&(!entry||entry.revision!==revision||(version&&entry.question.currentVersionId!==version)))throw stale();
    const images: Array<{ id: string; ref: string }> = JSON.parse(
      entry?.imagesJson || "[]",
    );
    const refs = Object.values(fields)
      .flat()
      .flatMap((t) =>
        Array.from(t.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g), (m) => m[1]),
      );
    if (refs.some((ref) => !images.some((i) => i.ref === ref)))
      throw new ServiceError("仍有无法对应的图片引用，请核对原件", 400);
    const ids = images.map((i) => i.id);
    await assertCleanQuestionContent({
      sharedStemText: null,
      stemText: [stem, ...options].join("\n"),
      answerText: answer,
      analysisText: analysis,
      assetIds: ids,
      assetClient: tx,
    });
    const question = entry ? {id:entry.questionId} : await tx.question.create({ data: { analysisStatus } });
    const prior=entry?.question.currentVersionId?await tx.questionVersion.findUniqueOrThrow({where:{id:entry.question.currentVersionId}}):null;
    const v = await tx.questionVersion.create({
      data: {
        questionId: question.id,
        versionNumber: (prior?.versionNumber??0)+1,
        changeKind: prior?"content_revision":"initial_capture",
        createdBy: recovery ? "import" : "teacher",
        changeNote: recovery ? JSON.stringify({chemqb:{formulaCheck:"MTEF+WMF",...recovery}}) : null,
        stemText: stem,
        optionsJson: JSON.stringify(options),
        answerText: answer,
        analysisText: analysis || null,
        analysisStatus,
        diagramAssetIdsJson: JSON.stringify(ids),
      },
    });
    if(!(await tx.question.updateMany({
      where: { id:question.id,currentVersionId:prior?.id??null },
      data: { currentVersionId:v.id,analysisStatus,...(action==="publish"?{reviewState:"recorded"}:{}) },
    })).count)throw stale();
    if(entry){
      const raw=JSON.parse(entry.originalJson);
      if(action==="publish"&&raw.web&&Array.isArray(raw.labels)){
        for(const [dimension,tag] of raw.labels) {
          if(!["knowledge_point","difficulty","response_format"].includes(dimension))continue;
          await tx.questionAnnotation.create({data:{questionId:question.id,questionVersionId:v.id,dimension,tag,
            source:"ai",evidence:"网页原标记，待教师核实"}});
        }
      }
      const updated = await tx.questionSourceAppearance.updateMany({
        where: { id: entry.id, revision },
        data: { revision: { increment: 1 } },
      });
      if (!updated.count) throw stale();
    }
    return { id: question.id };
  });
}
