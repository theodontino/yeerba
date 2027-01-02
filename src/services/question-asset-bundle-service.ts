import { promises as fs } from "node:fs";
import path from "node:path";
import { ServiceError } from "@/services/service-error";
import { studentMediaRoot } from "@/services/student-media-storage";
import {
  type ExportBundleInput,
  type ExportBundleResult,
  resolvePrismaClient,
  normalizeIdList,
  type BundlePrivacyMode,
  type HeldForManualReviewSummary,
  SHAREABLE_USAGE_SCOPES,
  type HeldQuestionReviewItem,
  ShareableExportBlockedError,
  extractMaterialAssetIds,
  parseDiagramAssetIds,
  type QuestionBankBundleRecords,
  STUDENT_ASSET_KINDS,
  NON_STUDENT_ASSET_KINDS,
  SHAREABLE_ASSET_KINDS,
  resolveMediaAssetPath,
  sha256Hex,
  toBundleAssetRelativePath,
  resolveSafeBundleAssetPath,
  writeFileAtomic,
  subsetPages,
  type QuestionBankBundleCounts,
  SHAREABLE_MANUAL_REVIEW_NOTICE,
  type QuestionBankBundleManifest,
  QUESTION_BANK_BUNDLE_FORMAT,
} from "./question-bundle-format";
export {
  QUESTION_BANK_BUNDLE_FORMAT,
  type BundlePrivacyMode,
  SHAREABLE_USAGE_SCOPES,
  SHAREABLE_MANUAL_REVIEW_NOTICE,
  type QuestionBankBundleManifest,
  type QuestionBankBundleRecords,
  type QuestionBankBundleCounts,
  type MissingBundleFile,
  type BundlePolicyViolation,
  type HeldMaterialReviewItem,
  type HeldQuestionReviewItem,
  type HeldForManualReviewSummary,
  ShareableExportBlockedError,
  QuestionBankBundleVerificationError,
  type ExportBundleInput,
  type ExportBundleResult,
  type VerifyBundleResult,
  type RestoreBundleInput,
  type RestoreBundleResult,
} from "./question-bundle-format";
export {
  verifyQuestionBankBundle,
} from "./question-bundle-verification";
export {
  restoreQuestionBankBundle,
} from "./question-bundle-restore";

async function assertEmptyOrMissingTargetDir(targetDir: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    stat = await fs.stat(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!stat.isDirectory()) {
    throw new ServiceError("导出目标路径不是目录", 400);
  }
  const entries = await fs.readdir(targetDir);
  if (entries.length > 0) {
    throw new ServiceError("导出目标目录非空，请指定全新或空目录以避免旧文件残留", 409);
  }
}

export async function exportQuestionBankBundle(input: ExportBundleInput): Promise<ExportBundleResult> {
  const db = await resolvePrismaClient(input.prismaClient);
  const mediaRoot = path.resolve(input.mediaRoot ?? studentMediaRoot());
  const targetDir = path.resolve(input.targetDir);
  const authorizedStudentIds = normalizeIdList(input.authorizedStudentIds);
  const shortlistSessionIds = normalizeIdList(input.includeShortlistSessionIds);
  const requestedQuestionIds = normalizeIdList(input.questionIds);

  let privacyMode: BundlePrivacyMode;
  if (input.mode !== undefined) {
    if (input.mode === "shareable_approved" && input.includeStudentData === true) {
      throw new ServiceError("shareable_approved mode cannot include student data", 400);
    }
    if (input.mode === "private_local_backup" && input.includeStudentData === true) {
      throw new ServiceError("private_local_backup mode redacts student responses/photos; use authorized_student_subset instead", 400);
    }
    privacyMode = input.mode;
  } else {
    privacyMode = input.includeStudentData ? "authorized_student_subset" : "shareable_approved";
  }

  const includeStudentData = privacyMode === "authorized_student_subset";

  if (!includeStudentData && shortlistSessionIds.length > 0) {
    throw new ServiceError("includeShortlistSessionIds requires authorized_student_subset mode with authorizedStudentIds", 400);
  }
  if (!includeStudentData && authorizedStudentIds.length > 0) {
    throw new ServiceError("authorizedStudentIds requires authorized_student_subset mode", 400);
  }
  if (includeStudentData && authorizedStudentIds.length === 0) {
    throw new ServiceError("Authorized export (authorized_student_subset) requires non-empty authorizedStudentIds", 400);
  }

  await assertEmptyOrMissingTargetDir(targetDir);

  const local=privacyMode==="private_local_backup";
  let questionRows = await db.question.findMany({
    where:{...(requestedQuestionIds.length?{id:{in:requestedQuestionIds}}:{}),...(local?{}:{reviewState:"recorded"})},
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  if (requestedQuestionIds.length > 0 && questionRows.length > 0) {
    const seen = new Set(questionRows.map((q) => q.id));
    let pendingParentIds = questionRows
      .map((q) => q.parentQuestionId)
      .filter((id): id is string => Boolean(id && !seen.has(id)));
    while (pendingParentIds.length > 0) {
      const parents = await db.question.findMany({ where: { id: { in: pendingParentIds },...(local?{}:{reviewState:"recorded"}) } });
      pendingParentIds = [];
      for (const p of parents) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          questionRows.push(p);
          if (p.parentQuestionId && !seen.has(p.parentQuestionId)) {
            pendingParentIds.push(p.parentQuestionId);
          }
        }
      }
    }
    questionRows = questionRows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  }

  const candidateQuestionIds = questionRows.map((q) => q.id);

  let [versions, appearances, annotations, rawUsageRecords] = candidateQuestionIds.length > 0
    ? await Promise.all([
      db.questionVersion.findMany({ where: { questionId: { in: candidateQuestionIds } }, orderBy: [{ questionId: "asc" }, { versionNumber: "asc" }] }),
      db.questionSourceAppearance.findMany({ where: { questionId: { in: candidateQuestionIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      db.questionAnnotation.findMany({ where: { questionId: { in: candidateQuestionIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      db.questionUsageRecord.findMany({ where: { questionId: { in: candidateQuestionIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    ])
    : [[], [], [], []];

  const referencedMaterialIds = Array.from(new Set(appearances.map((a) => a.materialId)));
  let sourceMaterials = requestedQuestionIds.length > 0
    ? (referencedMaterialIds.length > 0
      ? await db.sourceMaterial.findMany({ where: { id: { in: referencedMaterialIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
      : [])
    : await db.sourceMaterial.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

  const heldForManualReview: HeldForManualReviewSummary = {
    materials: [],
    questions: [],
  };

  if (privacyMode === "shareable_approved") {
    const approvedMaterials: typeof sourceMaterials = [];
    for (const m of sourceMaterials) {
      if (SHAREABLE_USAGE_SCOPES.has(m.usageScope)) {
        approvedMaterials.push(m);
      } else {
        heldForManualReview.materials.push({
          id: m.id,
          title: m.title,
          usageScope: m.usageScope,
          reason: "unapproved_usage_scope",
        });
      }
    }
    const approvedMaterialIds = new Set(approvedMaterials.map((m) => m.id));

    const appearancesByQuestionId = new Map<string, typeof appearances>();
    for (const app of appearances) {
      const list = appearancesByQuestionId.get(app.questionId) ?? [];
      list.push(app);
      appearancesByQuestionId.set(app.questionId, list);
    }

    const eligibleQuestionIds = new Set<string>();
    const heldQuestionReasonById = new Map<string, HeldQuestionReviewItem["reason"]>();

    for (const q of questionRows) {
      const qApps = appearancesByQuestionId.get(q.id) ?? [];
      if (qApps.length === 0) {
        heldQuestionReasonById.set(q.id, "no_approved_appearance");
        continue;
      }
      if (qApps.some((a) => !approvedMaterialIds.has(a.materialId))) {
        heldQuestionReasonById.set(q.id, "mixed_or_unapproved_material_appearance");
        continue;
      }
      eligibleQuestionIds.add(q.id);
    }

    let pruned = true;
    while (pruned) {
      pruned = false;
      for (const q of questionRows) {
        if (!eligibleQuestionIds.has(q.id)) continue;
        if (q.parentQuestionId && !eligibleQuestionIds.has(q.parentQuestionId)) {
          eligibleQuestionIds.delete(q.id);
          heldQuestionReasonById.set(q.id, "unapproved_parent_question");
          pruned = true;
        }
      }
    }

    for (const q of questionRows) {
      const reason = heldQuestionReasonById.get(q.id);
      if (!reason) continue;
      const qApps = appearancesByQuestionId.get(q.id) ?? [];
      heldForManualReview.questions.push({
        id: q.id,
        reason,
        materialIds: Array.from(new Set(qApps.map((a) => a.materialId))),
      });
    }

    questionRows = questionRows.filter((q) => eligibleQuestionIds.has(q.id));
    versions = versions.filter((v) => eligibleQuestionIds.has(v.questionId));
    appearances = appearances.filter((a) => eligibleQuestionIds.has(a.questionId));
    annotations = annotations.filter((a) => eligibleQuestionIds.has(a.questionId));
    rawUsageRecords = rawUsageRecords.filter((u) => eligibleQuestionIds.has(u.questionId));

    const remainingMaterialIds = new Set(appearances.map((a) => a.materialId));
    sourceMaterials = requestedQuestionIds.length > 0
      ? approvedMaterials.filter((m) => remainingMaterialIds.has(m.id))
      : approvedMaterials;

    if (sourceMaterials.length === 0 || questionRows.length === 0) {
      throw new ShareableExportBlockedError(
        "没有明确核准可分享的材料或题目；未核准或私教材料已挂起待人工复核",
        heldForManualReview,
      );
    }
  }

  const exportedQuestionIds = questionRows.map((q) => q.id);

  const questionAssetIds = new Set<string>();
  for (const m of sourceMaterials) {
    if (privacyMode === "shareable_approved") {
      questionAssetIds.add(m.fileAssetId);
    } else {
      for (const assetId of extractMaterialAssetIds(m)) questionAssetIds.add(assetId);
    }
  }
  for (const v of versions) {
    if (v.originalImageAssetId) questionAssetIds.add(v.originalImageAssetId);
    for (const assetId of parseDiagramAssetIds(v.diagramAssetIdsJson)) questionAssetIds.add(assetId);
  }
  const initialQuestionAssetIds = Array.from(questionAssetIds);
  if (initialQuestionAssetIds.length > 0) {
    const derivedAssets = await db.questionAsset.findMany({
      where: {
        derivedFromAssetId: { in: initialQuestionAssetIds },
        assetKind: "display_derivative",
      },
      select: { id: true },
    });
    for (const d of derivedAssets) {
      questionAssetIds.add(d.id);
    }
  }

  let semesters: QuestionBankBundleRecords["semesters"] = [];
  let classes: QuestionBankBundleRecords["classes"] = [];
  let students: QuestionBankBundleRecords["students"] = [];
  let studentClassEnrollments: QuestionBankBundleRecords["studentClassEnrollments"] = [];
  let classSessions: QuestionBankBundleRecords["classSessions"] = [];
  let studentQuestionResponses: QuestionBankBundleRecords["studentQuestionResponses"] = [];
  let lessonQuestionShortlistItems: QuestionBankBundleRecords["lessonQuestionShortlistItems"] = [];
  const responseAssetIds = new Set<string>();
  const exportedSessionIds = new Set<string>();

  if (includeStudentData) {
    const [authStudents, authResponses, shortlistRows] = await Promise.all([
      db.student.findMany({
        where: { id: { in: authorizedStudentIds } },
        select: { id: true, name: true, studentId: true, gender: true, createdAt: true, updatedAt: true },
        orderBy: [{ id: "asc" }],
      }),
      exportedQuestionIds.length > 0
        ? db.studentQuestionResponse.findMany({
          where: { studentId: { in: authorizedStudentIds }, questionId: { in: exportedQuestionIds } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
        : Promise.resolve([]),
      shortlistSessionIds.length > 0 && exportedQuestionIds.length > 0
        ? db.lessonQuestionShortlistItem.findMany({
          where: { targetSessionId: { in: shortlistSessionIds }, questionId: { in: exportedQuestionIds }, status: "shortlisted" },
          orderBy: [{ targetSessionId: "asc" }, { sortOrder: "asc" }, { id: "asc" }],
        })
        : Promise.resolve([]),
    ]);

    students = authStudents.map((s) => ({
      id: s.id,
      name: s.name,
      studentId: s.studentId,
      gender: s.gender,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    }));
    const foundStudentIds = new Set(students.map((s) => s.id));
    studentQuestionResponses = authResponses
      .filter((r) => foundStudentIds.has(r.studentId))
      .map((r) => {
        if (r.initialImageAssetId) responseAssetIds.add(r.initialImageAssetId);
        if (r.revisedImageAssetId) responseAssetIds.add(r.revisedImageAssetId);
        if (r.sessionId) exportedSessionIds.add(r.sessionId);
        return {
          id: r.id,
          requestHash: r.requestHash,
          idempotencyKey: r.idempotencyKey,
          questionId: r.questionId,
          questionVersionId: r.questionVersionId,
          sourceAppearanceId: r.sourceAppearanceId,
          studentId: r.studentId,
          classId: r.classId,
          sessionId: r.sessionId,
          occurredAt: r.occurredAt,
          submissionStatus: r.submissionStatus,
          assistLevel: r.assistLevel,
          outcome: r.outcome,
          classification: r.classification,
          initialAnswerText: r.initialAnswerText,
          initialImageAssetId: r.initialImageAssetId,
          initialLocatorJson: r.initialLocatorJson,
          promptsJson: r.promptsJson,
          revisedAnswerText: r.revisedAnswerText,
          revisedImageAssetId: r.revisedImageAssetId,
          score: r.score,
          maxScore: r.maxScore,
          aiDiagnosisJson: r.aiDiagnosisJson,
          teacherComment: r.teacherComment,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        };
      });

    lessonQuestionShortlistItems = shortlistRows.map((item) => {
      exportedSessionIds.add(item.targetSessionId);
      return {
        id: item.id,
        targetSessionId: item.targetSessionId,
        questionId: item.questionId,
        pinnedVersionId: item.pinnedVersionId,
        status: item.status,
        sortOrder: item.sortOrder,
        selectionReason: item.selectionReason,
        selectionSourceRef: item.selectionSourceRef,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      };
    });

    const sessionIdList = Array.from(exportedSessionIds);
    const sessionRows = sessionIdList.length > 0
      ? await db.classSession.findMany({ where: { id: { in: sessionIdList } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
      : [];
    classSessions = sessionRows.map((s) => ({
      id: s.id,
      code: s.code,
      semesterId: s.semesterId,
      semesterNumber: s.semesterNumber,
      type: s.type,
      lessonNumber: s.lessonNumber,
      displayLabel: s.displayLabel,
      disabledMetrics: s.disabledMetrics,
      metricDescriptors: s.metricDescriptors,
      date: s.date,
      classId: s.classId,
      createdAt: s.createdAt.toISOString(),
    }));

    const classIdSet = new Set<string>();
    for (const r of studentQuestionResponses) if (r.classId) classIdSet.add(r.classId);
    for (const s of classSessions) if (s.classId) classIdSet.add(s.classId);
    const classRows = classIdSet.size > 0
      ? await db.class.findMany({ where: { id: { in: Array.from(classIdSet) } }, orderBy: [{ id: "asc" }] })
      : [];
    classes = classRows.map((c) => ({
      id: c.id,
      semesterId: c.semesterId,
      code: c.code,
      name: c.name,
      deletedAt: c.deletedAt ? c.deletedAt.toISOString() : null,
      nextLessonNumber: c.nextLessonNumber,
    }));

    const semesterIdSet = new Set<string>();
    for (const c of classes) semesterIdSet.add(c.semesterId);
    for (const s of classSessions) semesterIdSet.add(s.semesterId);
    const semesterRows = semesterIdSet.size > 0
      ? await db.semester.findMany({ where: { id: { in: Array.from(semesterIdSet) } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
      : [];
    semesters = semesterRows.map((sem) => ({
      id: sem.id,
      name: sem.name,
      startDate: sem.startDate,
      endDate: sem.endDate,
      createdAt: sem.createdAt.toISOString(),
      deletedAt: sem.deletedAt ? sem.deletedAt.toISOString() : null,
      nextSchoolLessonNumber: sem.nextSchoolLessonNumber,
    }));

    if (students.length > 0 && classes.length > 0 && semesters.length > 0) {
      const enrollmentRows = await db.studentClassEnrollment.findMany({
        where: {
          studentId: { in: students.map((s) => s.id) },
          classId: { in: classes.map((c) => c.id) },
          semesterId: { in: semesters.map((s) => s.id) },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      studentClassEnrollments = enrollmentRows.map((e) => ({
        id: e.id,
        studentId: e.studentId,
        semesterId: e.semesterId,
        classId: e.classId,
        rosterStatus: e.rosterStatus,
        statusEffectiveAt: e.statusEffectiveAt.toISOString(),
        createdAt: e.createdAt.toISOString(),
        updatedAt: e.updatedAt.toISOString(),
      }));
    }
  }

  const allAssetIds = Array.from(new Set([...questionAssetIds, ...responseAssetIds]));
  const assetRows = allAssetIds.length > 0
    ? await db.questionAsset.findMany({ where: { id: { in: allAssetIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
    : [];
  const assetRowById = new Map(assetRows.map((row) => [row.id, row]));

  for (const id of allAssetIds) {
    const asset = assetRowById.get(id);
    if (!asset) {
      throw new ServiceError(`Referenced QuestionAsset not found: ${id}`, 404);
    }
    if (questionAssetIds.has(id) && (STUDENT_ASSET_KINDS.has(asset.assetKind) || !NON_STUDENT_ASSET_KINDS.has(asset.assetKind))) {
      throw new ServiceError(`Refusing to export non-question asset (${asset.id}, kind=${asset.assetKind}) as question/material asset`, 400);
    }
    if (!includeStudentData && (STUDENT_ASSET_KINDS.has(asset.assetKind) || !NON_STUDENT_ASSET_KINDS.has(asset.assetKind))) {
      throw new ServiceError(`Refusing to export student asset (${asset.id}, kind=${asset.assetKind}) in ${privacyMode} bundle`, 400);
    }
    if (privacyMode === "shareable_approved" && !SHAREABLE_ASSET_KINDS.has(asset.assetKind)) {
      throw new ServiceError(`Refusing to export non-shareable asset (${asset.id}, kind=${asset.assetKind}) in shareable_approved bundle`, 400);
    }
  }

  const assetPayloads: Array<{ row: (typeof assetRows)[number]; relativePath: string; bytes: Buffer }> = [];
  for (const asset of assetRows) {
    const srcPath = resolveMediaAssetPath(mediaRoot, asset.relativeLocator);
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(srcPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ServiceError(`Source QuestionAsset file missing on disk: ${asset.id} (${asset.relativeLocator})`, 404);
      }
      throw error;
    }
    const actualSha256 = sha256Hex(bytes);
    if (actualSha256 !== asset.sha256) {
      throw new ServiceError(`Source QuestionAsset SHA-256 mismatch for ${asset.id}: expected ${asset.sha256}, got ${actualSha256}`, 409);
    }
    assetPayloads.push({
      row: asset,
      relativePath: toBundleAssetRelativePath(asset.relativeLocator),
      bytes,
    });
  }

  await assertEmptyOrMissingTargetDir(targetDir);
  await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
  for (const payload of assetPayloads) {
    const destPath = resolveSafeBundleAssetPath(targetDir, payload.relativePath);
    if (!destPath) {
      throw new ServiceError(`Invalid bundle asset relativePath: ${payload.relativePath}`, 400);
    }
    await writeFileAtomic(destPath, payload.bytes, payload.row.sha256);
  }

  const questionUsageRecords: QuestionBankBundleRecords["questionUsageRecords"] = rawUsageRecords.map((u) => ({
    id: u.id,
    questionId: u.questionId,
    questionVersionId: u.questionVersionId,
    sessionId: includeStudentData && u.sessionId && exportedSessionIds.has(u.sessionId) ? u.sessionId : null,
    usageKind: u.usageKind,
    occurredAt: u.occurredAt,
    createdAt: u.createdAt.toISOString(),
  }));

  const exportedVersions=new Set(versions.map(v=>v.id));
  const records: QuestionBankBundleRecords = {
    assets: assetRows.map((a) => ({
      id: a.id,
      assetKind: a.assetKind,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      width: a.width,
      height: a.height,
      sha256: a.sha256,
      relativeLocator: a.relativeLocator,
      derivedFromAssetId: a.derivedFromAssetId ?? null,
      derivationMetaJson: a.derivationMetaJson ?? null,
      createdAt: a.createdAt.toISOString(),
    })),
    sourceMaterials: sourceMaterials.map((m) => ({
      id: m.id,
      sha256: m.sha256,
      title: m.title,
      sourceKind: m.sourceKind,
      fileAssetId: m.fileAssetId,
      mimeType: m.mimeType,
      pageCount: m.pageCount,
      usageScope: m.usageScope,
      originNote: privacyMode === "shareable_approved" ? null : m.originNote,
      pagesJson: privacyMode === "shareable_approved" ? "[]" :
        !local||requestedQuestionIds.length?subsetPages(m.pagesJson,exportedVersions):m.pagesJson,
      createdAt: m.createdAt.toISOString(),
    })),
    questions: questionRows.map((q) => ({
      id: q.id,
      subject: q.subject,
      ...(local?{reviewState:q.reviewState as "recorded"|"unreviewed"|"withdrawn"}:{}),
      level: q.level,
      currentVersionId: q.currentVersionId,
      parentQuestionId: q.parentQuestionId,
      analysisStatus: q.analysisStatus,
      createdAt: q.createdAt.toISOString(),
      updatedAt: q.updatedAt.toISOString(),
    })),
    questionVersions: versions.map((v) => ({
      id: v.id,
      questionId: v.questionId,
      versionNumber: v.versionNumber,
      changeKind: v.changeKind,
      sharedStemText: v.sharedStemText,
      stemText: v.stemText, outlineJson:v.outlineJson,
      optionsJson: v.optionsJson,
      answerText: v.answerText,
      analysisText: v.analysisText,
      analysisStatus: v.analysisStatus,
      originalImageAssetId: v.originalImageAssetId,
      diagramAssetIdsJson: v.diagramAssetIdsJson,
      createdBy: v.createdBy,
      changeNote: privacyMode === "shareable_approved" ? null : v.changeNote,
      createdAt: v.createdAt.toISOString(),
    })),
    questionSourceAppearances: appearances.map((a) => ({
      id: a.id,
      materialId: a.materialId,
      questionId: a.questionId,
      locatorFingerprint: a.locatorFingerprint,
      ...(local?{origin:a.origin as "sheet"|"import"|"bank",position:a.position,importId:a.importId,originalJson:a.originalJson,
        imagesJson:a.imagesJson,issues:a.issues,revision:a.revision}:{}),
      questionNo: a.questionNo,
      sectionTitle: a.sectionTitle,
      pageStart: a.pageStart,
      pageEnd: a.pageEnd,
      hasCrossPage: a.hasCrossPage,
      hasSharedStem: a.hasSharedStem,
      regionsJson: a.regionsJson,
      maxScore: a.maxScore,
      createdAt: a.createdAt.toISOString(),
    })),
    questionAnnotations: annotations.map((a) => ({
      id: a.id,
      questionId: a.questionId,
      questionVersionId: a.questionVersionId ?? null,
      dimension: a.dimension,
      tag: a.tag,
      description: a.description,
      evidence: a.evidence,
      targetPart: a.targetPart,
      source: a.source,
      supersedesId: a.supersedesId,
      isActive: a.isActive,
      createdAt: a.createdAt.toISOString(),
    })),
    questionUsageRecords,
    semesters,
    classes,
    students,
    studentClassEnrollments,
    classSessions,
    studentQuestionResponses,
    lessonQuestionShortlistItems,
  };

  const counts: QuestionBankBundleCounts = {
    assets: records.assets.length,
    sourceMaterials: records.sourceMaterials.length,
    questions: records.questions.length,
    questionVersions: records.questionVersions.length,
    questionSourceAppearances: records.questionSourceAppearances.length,
    questionAnnotations: records.questionAnnotations.length,
    questionUsageRecords: records.questionUsageRecords.length,
    semesters: records.semesters.length,
    classes: records.classes.length,
    students: records.students.length,
    studentClassEnrollments: records.studentClassEnrollments.length,
    classSessions: records.classSessions.length,
    studentQuestionResponses: records.studentQuestionResponses.length,
    lessonQuestionShortlistItems: records.lessonQuestionShortlistItems.length,
  };

  const manualReviewNotice = privacyMode === "shareable_approved" ? SHAREABLE_MANUAL_REVIEW_NOTICE : null;
  const manifest: QuestionBankBundleManifest = {
    format: QUESTION_BANK_BUNDLE_FORMAT,
    privacyMode,
    exportedAt: new Date().toISOString(),
    ...(manualReviewNotice ? { manualReviewNotice } : {}),
    counts,
    assets: assetPayloads.map(({ row, relativePath }) => ({
      assetId: row.id,
      assetKind: row.assetKind,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      sha256: row.sha256,
      relativePath,
    })),
  };

  await fs.writeFile(path.join(targetDir, "records.json"), JSON.stringify(records, null, 2), { mode: 0o600 });
  await fs.writeFile(path.join(targetDir, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });

  return {
    targetDir,
    manifest,
    heldForManualReview,
    ...(manualReviewNotice ? { manualReviewNotice } : {}),
  };
}
