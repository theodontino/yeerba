import { mapVersionDto as toQuestionVersionDto, mapAnnotationDto as toQuestionAnnotationDto } from "@/lib/question-bank/version-view";
import { optionLines, sourceImages } from "@/lib/question-bank/paper-images";
import { scanCaptureNote, wholePromptImage } from "@/lib/question-bank/prompt-layout";
import { readMaterialMeta } from "./source-questions";
import { type StoredMaterialPagesMeta } from "./material-meta";
import { type Prisma } from "@/generated/prisma/client";
import {
  QuestionAnalysisStatusSchema,
  QuestionChangeKindSchema,
  QuestionCreatedBySchema,
  QuestionDetailDtoSchema,
  RegionRectSchema,
  type QuestionAnalysisStatus,
  type QuestionChangeKind,
  type QuestionCreatedBy,
  type QuestionDetailDto,
  type QuestionSourceAppearanceDto,
  type QuestionVersionDto,
  type RegionRect,
  type SourceKind,
} from "@/lib/contracts/question-bank";
import { prisma } from "@/lib/prisma";
import { intakeContentIssue } from "@/lib/question-bank/intake-analysis";
import { normalizeQuestionNo, type ParsedPageInfo, type ParsedQuestionCandidate } from "@/lib/question-bank/paper-parser";
import { ServiceError } from "./service-error";
import { probeImageDimensions, readQuestionAsset, cropRegion, stitchVertical } from "@/services/question-asset-storage";
import {
  assertCleanPrompt,
  StudentAnswerLeakError,
  parseJsonArray,
  sha256Hex,
} from "./question-source-material";
export {
  StudentAnswerLeakError,
  hasIntakeSource,
  type IngestSourceMaterialInput,
  type IngestSourceMaterialResult,
  ingestSourceMaterial,
} from "./question-source-material";
export {
  type AddQuestionAnnotationInput,
  addQuestionAnnotation,
  type BatchAnnotateQuestionItemInput,
  type BatchAnnotateQuestionReceipt,
  type BatchAnnotateQuestionsResult,
  batchAnnotateQuestions,
  type ConfirmQuestionAnnotationInput,
  confirmQuestionAnnotation,
  type ListQuestionAnnotationsInput,
  listQuestionAnnotations,
} from "./question-annotations";

export { toQuestionVersionDto, toQuestionAnnotationDto };
export { parseStoredMaterialMeta, type StoredMaterialPagesMeta } from "./material-meta";

export type StudentAnswerLeakCheckFn = (payload: {
  sharedStemText: string | null;
  stemText: string;
  answerText: string | null;
  analysisText: string | null;
}) => void;

export interface CaptureQuestionFromMaterialInput {
  materialRevision?: string;
  materialId: string;
  questionNo?: string;
  region?: RegionRect;
  regions?: RegionRect[];
  forceManualRegion?: boolean;
  targetQuestionId?: string;
  subject?: string;
  level?: string;
  sectionTitle?: string;
  maxScore?: number;
  sharedStemOverride?: string | null;
  stemOverride?: string;
  optionsOverride?: string[];
  answerOverride?: string | null;
  analysisOverride?: string | null;
  diagramAssetIds?: string[];
  createdBy?: QuestionCreatedBy;
  studentAnswerLeakCheck?: StudentAnswerLeakCheckFn;
}

export type CaptureQuestionResult =
  | {
      status: "needs_manual_region";
      integrity: "incomplete";
      draftId: string;
      materialId: string;
      questionNo: string;
      reason: string;
      pages: ParsedPageInfo[];
    }
  | {
      status: "captured";
      integrity: "complete";
      deduplicated: boolean;
      question: QuestionDetailDto;
      version: QuestionVersionDto;
      appearance: QuestionSourceAppearanceDto;
    };

export async function assertCleanQuestionContent(payload: {
  options?: string[];
  sharedStemText: string | null;
  stemText: string;
  answerText: string | null;
  analysisText: string | null;
  assetIds?: string[];
  customCheck?: StudentAnswerLeakCheckFn;
  assetClient?: Pick<typeof prisma, "questionAsset">;
}): Promise<void> {
  assertCleanPrompt(payload.sharedStemText,payload.stemText,payload.options);
  if (payload.customCheck) {
    payload.customCheck({
      sharedStemText: payload.sharedStemText,
      stemText: payload.stemText,
      answerText: payload.answerText,
      analysisText: payload.analysisText,
    });
  }
  const uniqueAssetIds = [...new Set((payload.assetIds ?? []).filter(Boolean))];
  if (uniqueAssetIds.length > 0) {
    const db = payload.assetClient ?? prisma;
    const assets = await db.questionAsset.findMany({
      where: { id: { in: uniqueAssetIds } },
      select: { id: true, assetKind: true },
    });
    const leaked = assets.filter((a) => a.assetKind === "response_crop");
    if (assets.length !== uniqueAssetIds.length) throw new ServiceError("引用的题图不存在", 400);
    if (leaked.length > 0) {
      throw new StudentAnswerLeakError("禁止将学生作答截图 (response_crop) 绑定为题目原图", leaked.map((a) => a.id));
    }
  }
}

export function toQuestionAppearanceDto(row: {
  id: string;
  materialId: string;
  questionId: string;
  locatorFingerprint: string;
  questionNo: string;
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  hasCrossPage: boolean;
  hasSharedStem: boolean;
  regionsJson: string;
  maxScore: number | null;
  createdAt: Date;
  material: { title: string; pageCount: number | null; sourceKind: string; usageScope: string };
}): QuestionSourceAppearanceDto {
  return {
    id: row.id,
    materialId: row.materialId,
    materialTitle: row.material.title,
    materialPageCount: row.material.pageCount,
    sourceKind: row.material.sourceKind as SourceKind,
    usageScope: row.material.usageScope,
    questionId: row.questionId,
    locatorFingerprint: row.locatorFingerprint,
    questionNo: row.questionNo,
    sectionTitle: row.sectionTitle,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    hasCrossPage: row.hasCrossPage,
    hasSharedStem: row.hasSharedStem,
    regions: parseJsonArray<RegionRect>(row.regionsJson),
    maxScore: row.maxScore,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getQuestionDetail(questionId: string): Promise<QuestionDetailDto | null> {
  const row = await prisma.question.findUnique({
    where: { id: questionId },
    include: {
      versions: { orderBy: { versionNumber: "asc" } },
      appearances: { include: { material: true }, orderBy: { createdAt: "asc" } },
      annotations: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!row) return null;
  const versions = row.versions.map(toQuestionVersionDto);
  const currentVersion = versions.find((v) => v.id === row.currentVersionId) ?? versions[versions.length - 1] ?? null;
  return QuestionDetailDtoSchema.parse({
    id: row.id,
    subject: row.subject,
    level: row.level,
    currentVersionId: row.currentVersionId,
    parentQuestionId: row.parentQuestionId,
    analysisStatus: QuestionAnalysisStatusSchema.parse(row.analysisStatus),
    currentVersion,
    versions,
    appearances: row.appearances.map(toQuestionAppearanceDto),
    annotations: row.annotations.map(toQuestionAnnotationDto),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function canonicalRegionsKey(regions: RegionRect[]): string {
  return regions
    .map((r) => `${r.page ?? 1}:${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`)
    .join("|");
}

async function cropAndStitchRegions(
  regions: RegionRect[],
  meta: StoredMaterialPagesMeta,
  defaultPage: number,
): Promise<string | null> {
  const {pageRasterAssetIds}=meta;
  if (regions.length === 0 || pageRasterAssetIds.length === 0) return null;
  const croppedIds: string[] = [];
  for (const rect of regions) {
    const pageNum = rect.page ?? defaultPage;
    const rasterId = pageRasterAssetIds[pageNum - 1];
    if (!rasterId) throw new ServiceError("缺少题目页图", 409);
    const lines=meta.pages.find(p=>p.pageNumber===pageNum)?.textLines ?? [];
    for (const line of lines) {
      if (line.x >= rect.x+rect.w || line.y >= rect.y+rect.h || line.x+line.width <= rect.x || line.y+line.height <= rect.y) continue;
      if (intakeContentIssue({stemText:line.text,options:[]})) {
        throw new ServiceError("原图可能含答案，请重新定位或拆题",409);
      }
    }
    const masks=lines.flatMap(line=>line.overprints?.map(item=>item.rect)??[]);
    const cropped = await cropRegion(rasterId, rect, "question_crop",masks);
    croppedIds.push(cropped.id);
  }
  if (croppedIds.length === 0) return null;
  if (croppedIds.length === 1) return croppedIds[0];
  const stitched = await stitchVertical(croppedIds, "question_crop");
  return stitched.id;
}

function findCandidate(questions: ParsedQuestionCandidate[], rawQuestionNo?: string): ParsedQuestionCandidate | null {
  if (!rawQuestionNo) return null;
  const exact=questions.find(q=>q.questionNo===rawQuestionNo.trim());
  if(exact)return exact;
  const target = normalizeQuestionNo(rawQuestionNo);
  const matches=questions.filter(q=>normalizeQuestionNo(q.questionNo)===target);
  if(matches.length>1)throw new ServiceError("有多个同号条目，请用卷内标识选择。",409);
  return matches[0]??null;
}

async function verifyQuestionImage(id: string) {
  const { asset, buffer } = await readQuestionAsset(id);
  const invalid = () => new ServiceError("题图无效或文件已损坏", 409);
  if (!asset.mimeType.startsWith("image/") || buffer.length !== asset.sizeBytes || sha256Hex(buffer) !== asset.sha256)
    throw invalid();
  // Early imports omitted the dimensions. Probe the verified file locally
  // without changing its receipt or assuming every legacy image is readable.
  if (!asset.width || !asset.height) {
    const size = await probeImageDimensions(buffer,asset.mimeType);
    if (!size.width || !size.height || asset.width && size.width!==asset.width ||
        asset.height && size.height!==asset.height) throw invalid();
  }
}

// Internal callback only. The capture route never constructs or accepts this object.
export interface IntakeCommit {
 useCropAsDiagram:boolean;
 commit:(tx:Prisma.TransactionClient,questionId:string,appearanceId:string)=>Promise<void>;
}
async function executeCapture(
  input: CaptureQuestionFromMaterialInput,
  material: { id: string; sourceKind: string; mimeType:string; pagesJson: string },
  meta: StoredMaterialPagesMeta,
  candidate: ParsedQuestionCandidate | null,
  finalRegions: RegionRect[],
  normalizedNo: string,
  draftId?: string,
  intake?: IntakeCommit,
): Promise<CaptureQuestionResult> {
  if (!intake && (meta.intake||meta.review) && input.createdBy!=="teacher")
    throw new ServiceError("此材料请在入库清单中由教师核对",403);
  async function incomplete(reason: string): Promise<CaptureQuestionResult> {
    if(intake)throw new ServiceError(reason,409);
    const { studentAnswerLeakCheck: _check, ...saved } = input;
    void _check;
    const data = { reason, candidateJson: JSON.stringify(saved), questionNo: normalizedNo || "unknown" };
    const draft = draftId
      ? await prisma.questionCaptureDraft.update({ where: { id: draftId, status: "needs_manual_region" }, data })
      : await prisma.questionCaptureDraft.create({ data: { ...data, materialId: material.id, status: "needs_manual_region" } });
    return { status: "needs_manual_region", integrity: "incomplete", draftId: draft.id, materialId: material.id,
      questionNo: draft.questionNo, reason, pages: meta.pages };
  }
  const validRegions = finalRegions.map((r) => RegionRectSchema.parse(r));
  const pageNums = validRegions.map((r) => r.page ?? candidate?.pageStart ?? 1);
  const pageStart = Math.min(candidate?.pageStart ?? pageNums[0] ?? 1, ...pageNums);
  const pageEnd = Math.max(candidate?.pageEnd ?? pageNums[0] ?? 1, ...pageNums);
  const hasExplicitRegions = Boolean(input.regions?.length || input.region);

  const locatorFingerprint = candidate && !hasExplicitRegions
    ? `q:${candidate.questionNo}:s${candidate.sectionIdx}:p${candidate.pageStart}-${candidate.pageEnd}`
    : normalizedNo && validRegions.length > 0
      ? `q:${normalizedNo}:r:${canonicalRegionsKey(validRegions)}`
      : normalizedNo
        ? `q:${normalizedNo}`
        : `r:${canonicalRegionsKey(validRegions)}`;

  const existingAppearance = await prisma.questionSourceAppearance.findUnique({
    where: { materialId_locatorFingerprint: { materialId: material.id, locatorFingerprint } },
    include: { material: true },
  });
  if (existingAppearance) {
    const question = await getQuestionDetail(existingAppearance.questionId);
    if (!question || !question.currentVersion) {
      throw new Error(`Existing appearance points to missing question: ${existingAppearance.questionId}`);
    }
    const version = question.currentVersion;
    if (candidate?.hasSharedStem && !version.sharedStemText?.trim()) return incomplete("已有题目缺少共用题干，请修订补齐");
    if (candidate?.diagramRefs.length && !hasExplicitRegions && !version.diagramAssetIds.length) {
      return incomplete("已有题目缺少图表，请修订补齐");
    }
    if ((material.sourceKind === "pdf" || material.sourceKind === "image") && !version.originalImageAssetId) {
      return incomplete("已有题面缺少原图，请补录页图后修订旧版本");
    }
    try {
      for (const id of [version.originalImageAssetId, ...version.diagramAssetIds]) if (id) await verifyQuestionImage(id);
    } catch { return incomplete("已有题图文件缺失，请补录"); }
    return {
      status: "captured", integrity: "complete",
      deduplicated: true,
      question,
      version: question.currentVersion,
      appearance: toQuestionAppearanceDto(existingAppearance),
    };
  }

  const sharedStemText = input.sharedStemOverride !== undefined
    ? input.sharedStemOverride
    : (candidate?.sharedStemText ?? null);
  const stemText = (input.stemOverride ?? candidate?.stemText ?? "").trim()
    || (validRegions.length > 0 ? `[图像题目 ${normalizedNo || locatorFingerprint}]` : "");
  const options = input.optionsOverride ?? candidate?.options ?? [];
  // A privacy violation must not be persisted as an incomplete capture.
  assertCleanPrompt(sharedStemText,stemText,options);
  const concern = intakeContentIssue({sharedStemText,stemText,options});
  if(concern) return incomplete(concern);
  const answerText = input.answerOverride !== undefined ? input.answerOverride : (candidate?.answerText ?? null);
  const analysisText = input.analysisOverride !== undefined ? input.analysisOverride : (candidate?.analysisText ?? null);
  const analysisStatus: QuestionAnalysisStatus = analysisText && analysisText.trim() ? "complete" : "pending_supplement";

  const imageMap = candidate ? sourceImages(meta.embeddedImageAssetMap,{...candidate,
    stemText,sharedStemText,options,answerText,analysisText}) : [];
  const mappedDiagrams = imageMap.map(i=>i.id);
  const diagramAssetIds = [...new Set([...(input.diagramAssetIds ?? []), ...mappedDiagrams])];
  const requiresRaster = material.mimeType !== "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || hasExplicitRegions;
  if (candidate?.requiresManualCrop && !hasExplicitRegions) {
    return incomplete("答案与题面处于同一行，需要人工圈定不含答案的题面范围");
  }
  if (candidate?.reviewRequired && !intake && input.createdBy !== "teacher") {
    return incomplete("混合讲义题目需要教师对照原页确认后才能入库");
  }
  if (candidate?.hasSharedStem && !sharedStemText?.trim()) return incomplete("缺少共用题干");
  if (!stemText || (!requiresRaster && !candidate && !input.stemOverride)) return incomplete("缺少题干");
  const unresolved = (candidate?.diagramRefs ?? []).filter(ref => !meta.embeddedImageAssetMap[ref]);
  if (unresolved.length > new Set(input.diagramAssetIds ?? []).size && !hasExplicitRegions && !intake?.useCropAsDiagram) {
    return incomplete("图表未定位，请补充配图或圈选含完整图表的区域");
  }
  if (requiresRaster) {
    if (!validRegions.length) return incomplete("缺少题面区域，请圈选题目");
    for (let page = pageStart; page <= pageEnd; page++) {
      if (!pageNums.includes(page) || !meta.pageRasterAssetIds[page - 1]) return incomplete(`第 ${page} 页缺少页图或裁剪区域`);
    }
  }
  let originalImageAssetId: string | null = null;
  try {
    if (requiresRaster) originalImageAssetId = await cropAndStitchRegions(validRegions, meta, pageStart);
    for (const id of diagramAssetIds) await verifyQuestionImage(id);
  } catch { return incomplete("题图读取、裁剪或拼接失败，请检查页图及区域"); }
  if (requiresRaster && !originalImageAssetId) return incomplete("未获得完整题面图");
  if(intake?.useCropAsDiagram && originalImageAssetId && !diagramAssetIds.length)diagramAssetIds.push(originalImageAssetId);


  await assertCleanQuestionContent({
    sharedStemText,
    stemText,
    answerText,
    analysisText,
    assetIds: [originalImageAssetId ?? "", ...diagramAssetIds],
    customCheck: input.studentAnswerLeakCheck,
  });

  const createdBy = QuestionCreatedBySchema.parse(input.createdBy ?? "agent");
  const hasCrossPage = pageEnd > pageStart;
  const hasSharedStem = Boolean(sharedStemText && sharedStemText.trim());
  const questionNoLabel = candidate?.questionNo || normalizedNo || `p${pageStart}`;

  const createdIds = await prisma.$transaction(async (tx) => {
    if(input.materialRevision && !await tx.sourceMaterial.count({where:{id:material.id,pagesJson:material.pagesJson}}))throw new ServiceError("候选已更新，请重新核对",409);
    // Reuse the original identity on review. Only the teacher's explicit
    // choice to reuse another question moves the appearance.
    const source=candidate?await tx.questionSourceAppearance.findFirst({
      where:{materialId:material.id,questionNo:candidate.questionNo,origin:"sheet"},
      select:{id:true,questionId:true,question:{select:{currentVersionId:true,reviewState:true}}}
    }):null;
    if(source && (source.question.reviewState!=="unreviewed"||createdBy!=="teacher"||
      !await tx.sourceMaterial.count({where:{id:material.id,pagesJson:material.pagesJson}})))
      throw new ServiceError("请重新核对当前题目版本",409);
    let targetQuestionId = input.targetQuestionId;
    if (targetQuestionId) {
      const existingQ = await tx.question.findUnique({ where: { id: targetQuestionId } });
      if(existingQ && existingQ.reviewState!=="recorded")throw new ServiceError("请核对复用的原题",409);
      if(source)await tx.question.update({where:{id:source.questionId,reviewState:"unreviewed"},data:{reviewState:"withdrawn"}});
      if (!existingQ) throw new Error(`Target question not found: ${targetQuestionId}`);
    } else {
      const prior=source?.question.currentVersionId?await tx.questionVersion.findUniqueOrThrow({
        where:{id:source.question.currentVersionId,questionId:source.questionId}
      }):null;
      const createdQ=source?{id:source.questionId}:await tx.question.create({
        data:{subject:input.subject??"chemistry",level:input.level??"L0",analysisStatus}
      });
      const outlineJson=candidate?.outline && candidate.stemText===stemText &&
        JSON.stringify(candidate.options)===JSON.stringify(options)?JSON.stringify(candidate.outline):null;
      const content={outlineJson,sharedStemText,stemText,optionsJson:JSON.stringify(options),answerText,analysisText,
        analysisStatus,originalImageAssetId,diagramAssetIdsJson:JSON.stringify(diagramAssetIds)};
      const same=prior && Object.entries(content).every(([k,v])=>prior[k as keyof typeof content]===v);
      const createdV=same?prior:await tx.questionVersion.create({data:{
        ...content,createdBy,questionId:createdQ.id,versionNumber:(prior?.versionNumber??0)+1,
        changeKind:prior?"content_revision":"initial_capture",
        ...(intake?.useCropAsDiagram && originalImageAssetId && diagramAssetIds.length===1 &&
          diagramAssetIds[0]===originalImageAssetId ? {changeNote:scanCaptureNote} : {}),
      }});
      await tx.question.update({where:{id:createdQ.id,currentVersionId:prior?.id??null},
        data:{currentVersionId:createdV.id,reviewState:"recorded",analysisStatus}});
      targetQuestionId = createdQ.id;
    }

    const location = {
        materialId: material.id,
        questionId: targetQuestionId,
        locatorFingerprint,
        questionNo: questionNoLabel,
        sectionTitle: input.sectionTitle ?? candidate?.sectionTitle ?? null,
        pageStart,
        pageEnd,
        hasCrossPage,
        hasSharedStem,
        regionsJson: JSON.stringify(validRegions),
        ...(!source && !input.targetQuestionId && imageMap.length ? {imagesJson:JSON.stringify(imageMap)} : {}),
        maxScore: input.maxScore ?? null,
    };
    const appearance=source?
      await tx.questionSourceAppearance.update({where:{id:source.id},data:location}):
      await tx.questionSourceAppearance.create({data:location});
    if(intake)await intake.commit(tx,targetQuestionId,appearance.id);
    return { questionId: targetQuestionId, appearanceId: appearance.id };
  });

  const question = await getQuestionDetail(createdIds.questionId);
  if (!question || !question.currentVersion) throw new Error("Failed to load created question");
  const appearance = question.appearances.find((a) => a.id === createdIds.appearanceId);
  if (!appearance) throw new Error("Failed to load created appearance");
  return { status: "captured", integrity: "complete", deduplicated: false, question, version: question.currentVersion, appearance };
}

export async function captureQuestionFromMaterial(
  input: CaptureQuestionFromMaterialInput,
  intake?:IntakeCommit,
): Promise<CaptureQuestionResult> {
  const material = await prisma.sourceMaterial.findUnique({ where: { id: input.materialId } });
  if (!material) throw new Error(`SourceMaterial not found: ${input.materialId}`);
  if(input.materialRevision && input.materialRevision!==sha256Hex(Buffer.from(material.pagesJson)))throw new ServiceError("候选已更新，请重新读取后再收题",409);
  const meta = await readMaterialMeta(material.pagesJson);
  const explicitRegions = input.regions ?? (input.region ? [input.region] : []);
  const normalizedNo = input.questionNo ? normalizeQuestionNo(input.questionNo) : "";
  const candidate = findCandidate(meta.questions, input.questionNo);

  const needsManual = explicitRegions.length === 0 && (
    Boolean(input.forceManualRegion)
    || (meta.needsManualRegion && !intake)
    || (!candidate && !input.stemOverride)
  );
  if (needsManual) {
    const reason = input.forceManualRegion
      ? "教师或调用方要求人工圈选区域"
      : (meta.manualRegionReason ?? `未自动定位到题号 ${normalizedNo || "(未指定)"}，请一次圈选题目区域`);
    const draft = await prisma.questionCaptureDraft.create({
      data: {
        materialId: material.id,
        questionNo: normalizedNo || "unknown",
        status: "needs_manual_region",
        reason,
        candidateJson: JSON.stringify({
          questionNo: normalizedNo,
          targetQuestionId: input.targetQuestionId ?? null,
          subject: input.subject,
          level: input.level,
          sectionTitle: input.sectionTitle,
          maxScore: input.maxScore,
          sharedStemOverride: input.sharedStemOverride,
          stemOverride: input.stemOverride,
          optionsOverride: input.optionsOverride,
          answerOverride: input.answerOverride,
          analysisOverride: input.analysisOverride,
          diagramAssetIds: input.diagramAssetIds,
          createdBy: input.createdBy ?? "agent",
        }),
      },
    });
    return {
      status: "needs_manual_region", integrity: "incomplete",
      draftId: draft.id,
      materialId: material.id,
      questionNo: normalizedNo || "unknown",
      reason,
      pages: meta.pages,
    };
  }

  const finalRegions = explicitRegions.length > 0 ? explicitRegions : (candidate?.regions ?? []);
  return executeCapture(input, material, meta, candidate, finalRegions, normalizedNo,undefined,intake);
}
export interface ConfirmQuestionCaptureRegionsInput {
  draftId: string;
  regions: RegionRect[];
  questionNo?: string;
  overrides?: {
    targetQuestionId?: string;
    subject?: string;
    level?: string;
    sectionTitle?: string;
    maxScore?: number;
    sharedStemText?: string | null;
    stemText?: string;
    options?: string[];
    answerText?: string | null;
    analysisText?: string | null;
    diagramAssetIds?: string[];
  };
  createdBy?: QuestionCreatedBy;
  studentAnswerLeakCheck?: StudentAnswerLeakCheckFn;
}

export async function confirmQuestionCaptureRegions(
  input: ConfirmQuestionCaptureRegionsInput,
): Promise<CaptureQuestionResult & { draftId: string }> {
  if (!input.regions || input.regions.length === 0) {
    throw new Error("confirmQuestionCaptureRegions requires at least one region");
  }
  const draft = await prisma.questionCaptureDraft.findUnique({ where: { id: input.draftId } });
  if (!draft) throw new Error(`QuestionCaptureDraft not found: ${input.draftId}`);
  if (draft.status !== "needs_manual_region") {
    throw new Error(`Draft ${input.draftId} is in status ${draft.status}, cannot confirm`);
  }
  const material = await prisma.sourceMaterial.findUnique({ where: { id: draft.materialId } });
  if (!material) throw new Error(`SourceMaterial not found: ${draft.materialId}`);

  const saved = JSON.parse(draft.candidateJson || "{}") as Record<string, unknown>;
  const resolvedNo = normalizeQuestionNo(input.questionNo ?? (typeof saved.questionNo === "string" ? saved.questionNo : draft.questionNo));
  const captureInput: CaptureQuestionFromMaterialInput = {
    materialId: material.id,
    questionNo: resolvedNo === "unknown" ? undefined : resolvedNo,
    regions: input.regions.map((r) => RegionRectSchema.parse(r)),
    targetQuestionId: input.overrides?.targetQuestionId ?? (typeof saved.targetQuestionId === "string" ? saved.targetQuestionId : undefined),
    subject: input.overrides?.subject ?? (typeof saved.subject === "string" ? saved.subject : undefined),
    level: input.overrides?.level ?? (typeof saved.level === "string" ? saved.level : undefined),
    sectionTitle: input.overrides?.sectionTitle ?? (typeof saved.sectionTitle === "string" ? saved.sectionTitle : undefined),
    maxScore: input.overrides?.maxScore ?? (typeof saved.maxScore === "number" ? saved.maxScore : undefined),
    sharedStemOverride: input.overrides?.sharedStemText !== undefined ? input.overrides.sharedStemText : (saved.sharedStemOverride as string | null | undefined),
    stemOverride: input.overrides?.stemText ?? (typeof saved.stemOverride === "string" ? saved.stemOverride : undefined),
    optionsOverride: input.overrides?.options ?? (Array.isArray(saved.optionsOverride) ? saved.optionsOverride as string[] : undefined),
    answerOverride: input.overrides?.answerText !== undefined ? input.overrides.answerText : (saved.answerOverride as string | null | undefined),
    analysisOverride: input.overrides?.analysisText !== undefined ? input.overrides.analysisText : (saved.analysisOverride as string | null | undefined),
    diagramAssetIds: input.overrides?.diagramAssetIds ?? (Array.isArray(saved.diagramAssetIds) ? saved.diagramAssetIds as string[] : undefined),
    createdBy: input.createdBy ?? (typeof saved.createdBy === "string" ? saved.createdBy as QuestionCreatedBy : "teacher"),
    studentAnswerLeakCheck: input.studentAnswerLeakCheck,
  };

  const meta = await readMaterialMeta(material.pagesJson);
  const candidate = captureInput.questionNo ? findCandidate(meta.questions, captureInput.questionNo) : null;
  const result = await executeCapture(
    captureInput,
    material,
    meta,
    candidate,
    captureInput.regions!,
    resolvedNo === "unknown" ? "" : resolvedNo,
    draft.id,
  );
  if (result.status !== "captured") {
    return result;
  }
  await prisma.questionCaptureDraft.update({
    where: { id: draft.id },
    data: {
      status: "confirmed",
      questionNo: resolvedNo || draft.questionNo,
      candidateJson: JSON.stringify({ ...saved, confirmedRegions: captureInput.regions, questionId: result.question.id }),
    },
  });
  return { ...result, draftId: draft.id };
}

export interface ReviseQuestionVersionInput {
  expectedVersionId: string;
  questionId: string;
  changeKind: QuestionChangeKind;
  stemText?: string;
  sharedStemText?: string | null;
  options?: string[];
  answerText?: string | null;
  analysisText?: string | null;
  analysisStatus?: QuestionAnalysisStatus;
  originalImageAssetId?: string | null;
  diagramAssetIds?: string[];
  changeNote?: string | null;
  createdBy?: QuestionCreatedBy;
  studentAnswerLeakCheck?: StudentAnswerLeakCheckFn;
}

export async function reviseQuestionVersion(
  input: ReviseQuestionVersionInput,
): Promise<{ question: QuestionDetailDto; version: QuestionVersionDto }> {
  const changeKind = QuestionChangeKindSchema.parse(input.changeKind);
  if (changeKind === "initial_capture") throw new ServiceError("修订不能标为初次收题", 400);
  const createdBy = QuestionCreatedBySchema.parse(input.createdBy ?? "teacher");

  for (const id of [input.originalImageAssetId, ...(input.diagramAssetIds ?? [])]) {
    if (id) await verifyQuestionImage(id);
  }
  const versionId = await prisma.$transaction(async (tx) => {
    const question = await tx.question.findUnique({
      where: { id: input.questionId },
      include: { versions: { orderBy: { versionNumber: "desc" } } },
    });
    if(!question||question.reviewState==="withdrawn")throw new ServiceError("题目不存在",404);
    if(question.reviewState!=="recorded")throw new ServiceError("请在原卷核对处修订待核题",409);
    if (!input.expectedVersionId || question.currentVersionId !== input.expectedVersionId) {
      throw new ServiceError("题目版本已变化，请读取当前版本后重新修订", 409);
    }
    const latest = question.versions.find(v => v.id === input.expectedVersionId);
    if (!latest) throw new Error(`Question ${input.questionId} has no versions`);

    const nextStem = input.stemText !== undefined ? input.stemText : latest.stemText;
    const nextShared = input.sharedStemText !== undefined ? input.sharedStemText : latest.sharedStemText;
    const nextOptions = input.options !== undefined ? input.options : optionLines(latest.optionsJson);
    const nextAnswer = input.answerText !== undefined ? input.answerText : latest.answerText;
    const nextAnalysis = input.analysisText !== undefined ? input.analysisText : latest.analysisText;
    const nextOrigImg = input.originalImageAssetId !== undefined ? input.originalImageAssetId : latest.originalImageAssetId;
    const previousDiagrams = parseJsonArray<string>(latest.diagramAssetIdsJson);
    const scan = wholePromptImage({...latest,diagramAssetIds:previousDiagrams,options:optionLines(latest.optionsJson)});
    const promptChanged = nextStem!==latest.stemText || nextShared!==latest.sharedStemText ||
      JSON.stringify(nextOptions)!==JSON.stringify(optionLines(latest.optionsJson)) || nextOrigImg!==latest.originalImageAssetId;
    // After a teacher edits the text, a former full scan remains reachable as
    // source evidence. Do not append the old question to the teacher's new one.
    const nextDiagrams = input.diagramAssetIds ?? (scan && promptChanged ? [] : previousDiagrams);
    const nextStatus = input.analysisStatus
      ? QuestionAnalysisStatusSchema.parse(input.analysisStatus)
      : (nextAnalysis && nextAnalysis.trim() ? "complete" : "pending_supplement");

    await assertCleanQuestionContent({
      sharedStemText: nextShared,
      stemText: nextStem,
      options: nextOptions,
      answerText: nextAnswer,
      analysisText: nextAnalysis,
      assetIds: [nextOrigImg ?? "", ...nextDiagrams],
      customCheck: input.studentAnswerLeakCheck,
      assetClient: tx,
    });

    const created = await tx.questionVersion.create({
      data: {
        questionId: question.id,
        versionNumber: latest.versionNumber + 1,
        changeKind,
        sharedStemText: nextShared,
        stemText: nextStem,
        outlineJson: nextStem===latest.stemText && JSON.stringify(nextOptions)===latest.optionsJson ? latest.outlineJson:null,
        optionsJson: JSON.stringify(nextOptions),
        answerText: nextAnswer,
        analysisText: nextAnalysis,
        analysisStatus: nextStatus,
        originalImageAssetId: nextOrigImg,
        diagramAssetIdsJson: JSON.stringify(nextDiagrams),
        createdBy,
        changeNote: input.changeNote ?? (scan && !promptChanged ? scanCaptureNote : null),
      },
    });
    const changed = await tx.question.updateMany({
      where: { id: question.id, currentVersionId: input.expectedVersionId },
      data: { currentVersionId: created.id, analysisStatus: nextStatus },
    });
    if (changed.count !== 1) throw new ServiceError("题目版本冲突", 409);
    return created.id;
  }).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && ["P2002", "P2034"].includes(String(error.code))) {
      throw new ServiceError("题目版本冲突", 409);
    }
    throw error;
  });

  const detail = await getQuestionDetail(input.questionId);
  if (!detail) throw new Error("Failed to reload revised question");
  const version = detail.versions.find((v) => v.id === versionId);
  if (!version) throw new Error("Failed to find revised version");
  return { question: detail, version };
}
