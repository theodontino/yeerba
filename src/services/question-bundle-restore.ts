import { promises as fs } from "node:fs";
import path from "node:path";
import { ServiceError } from "@/services/service-error";
import { studentMediaRoot } from "@/services/student-media-storage";
import {
  type QuestionBankBundleRecords,
  type RestoreBundleInput,
  type RestoreBundleResult,
  QuestionBankBundleVerificationError,
  resolvePrismaClient,
  resolveSafeBundleAssetPath,
  resolveMediaAssetPath,
  writeFileAtomic,
  remapMaterialPagesJson,
  parseDiagramAssetIds,
} from "./question-bundle-format";
import {
  loadAndVerifyBundle,
} from "./question-bundle-verification";

function sortTopologically<T extends { id: string }>(
  items: T[],
  getParentId: (item: T) => string | null | undefined,
  cycleMessage: string,
): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered: T[] = [];
  const placed = new Set<string>();
  let remaining = [...items];

  while (remaining.length > 0) {
    let progressed = false;
    const deferred: T[] = [];
    for (const item of remaining) {
      const parentId = getParentId(item);
      if (!parentId || placed.has(parentId) || !byId.has(parentId)) {
        // Mark placed immediately so subsequent siblings in the same pass preserve original order.
        placed.add(item.id);
        ordered.push(item);
        progressed = true;
      } else {
        deferred.push(item);
      }
    }
    if (!progressed) {
      throw new ServiceError(cycleMessage, 400);
    }
    remaining = deferred;
  }
  return ordered;
}

function sortQuestionsTopologically(
  questions: QuestionBankBundleRecords["questions"],
): QuestionBankBundleRecords["questions"] {
  return sortTopologically(
    questions,
    (q) => q.parentQuestionId,
    "Cycle detected in Question.parentQuestionId lineage",
  );
}

function sortAnnotationsTopologically(
  annotations: QuestionBankBundleRecords["questionAnnotations"],
): QuestionBankBundleRecords["questionAnnotations"] {
  return sortTopologically(
    annotations,
    (a) => a.supersedesId,
    "Cycle detected in QuestionAnnotation.supersedesId chain",
  );
}

export async function restoreQuestionBankBundle(input: RestoreBundleInput): Promise<RestoreBundleResult> {
  const bundleDir = path.resolve(input.bundleDir);
  const { verification, manifest, records } = await loadAndVerifyBundle(bundleDir);
  if (!verification.ok) {
    throw new QuestionBankBundleVerificationError(verification.missingFiles, verification.policyViolations);
  }

  const mediaRoot = path.resolve(input.mediaRoot ?? studentMediaRoot());
  const db = await resolvePrismaClient(input.prismaClient);
  const destRelativeLocatorByAssetId = new Map<string, string>();

  for (const entry of manifest.assets) {
    const srcPath = resolveSafeBundleAssetPath(bundleDir, entry.relativePath);
    if (!srcPath) {
      throw new QuestionBankBundleVerificationError([{
        assetId: entry.assetId,
        relativePath: entry.relativePath,
        expectedSha256: entry.sha256,
        reason: "invalid_path",
      }]);
    }
    const bytes = await fs.readFile(srcPath);
    const subPath = entry.relativePath.slice("assets/".length);
    const relativeLocator = path.posix.join("question-assets", subPath);
    const destPath = resolveMediaAssetPath(mediaRoot, relativeLocator);
    await writeFileAtomic(destPath, bytes, entry.sha256);
    destRelativeLocatorByAssetId.set(entry.assetId, relativeLocator);
  }

  await db.$transaction(async (tx) => {
    const orderedAssets = sortTopologically(
      records.assets,
      (a) => a.derivedFromAssetId,
      "Cycle detected in QuestionAsset.derivedFromAssetId",
    );
    const assetIdMap = new Map<string, string>();
    for (const a of orderedAssets) {
      const existing = await tx.questionAsset.findFirst({
        where: { OR: [{ id: a.id }, { sha256: a.sha256 }] },
      });
      if (existing) {
        assetIdMap.set(a.id, existing.id);
      } else {
        await tx.questionAsset.create({
          data: {
            id: a.id,
            assetKind: a.assetKind,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
            width: a.width,
            height: a.height,
            sha256: a.sha256,
            relativeLocator: destRelativeLocatorByAssetId.get(a.id) ?? a.relativeLocator,
            derivedFromAssetId: a.derivedFromAssetId
              ? (assetIdMap.get(a.derivedFromAssetId) ?? a.derivedFromAssetId)
              : null,
            derivationMetaJson: a.derivationMetaJson ?? null,
            createdAt: new Date(a.createdAt),
          },
        });
        assetIdMap.set(a.id, a.id);
      }
    }

    const local=manifest.privacyMode==="private_local_backup";
    const newMaterials=new Set<string>();
    const materialIdMap = new Map<string, string>();
    for (const m of records.sourceMaterials) {
      const existing = await tx.sourceMaterial.findFirst({
        where: { OR: [{ id: m.id }, { sha256: m.sha256 }] },
      });
      if (existing) {
        materialIdMap.set(m.id, existing.id);
      } else {
        newMaterials.add(m.id);
        await tx.sourceMaterial.create({
          data: {
            id: m.id,
            sha256: m.sha256,
            title: m.title,
            sourceKind: m.sourceKind,
            fileAssetId: assetIdMap.get(m.fileAssetId) ?? m.fileAssetId,
            mimeType: m.mimeType,
            pageCount: m.pageCount,
            usageScope: m.usageScope,
            originNote: m.originNote,
            pagesJson: remapMaterialPagesJson(m.pagesJson, assetIdMap),
            createdAt: new Date(m.createdAt),
          },
        });
        materialIdMap.set(m.id, m.id);
      }
    }

    const orderedQuestions = sortQuestionsTopologically(records.questions);
    const existingQuestions=new Set<string>();
    const questionIdMap = new Map<string, string>();
    for (const q of orderedQuestions) {
      const existing = await tx.question.findUnique({ where: { id: q.id } });
      if (!existing) {
        await tx.question.create({
          data: {
            id: q.id,
            subject: q.subject,
            reviewState:local?q.reviewState:"recorded",
            level: q.level,
            currentVersionId: null,
            parentQuestionId: q.parentQuestionId ? (questionIdMap.get(q.parentQuestionId) ?? q.parentQuestionId) : null,
            analysisStatus: q.analysisStatus,
            createdAt: new Date(q.createdAt),
            updatedAt: new Date(q.updatedAt),
          },
        });
      }
      if(existing)existingQuestions.add(q.id);
      questionIdMap.set(q.id, q.id);
    }

    const versionIdMap = new Map<string, string>();
    for (const v of records.questionVersions) {
      const mappedQuestionId = questionIdMap.get(v.questionId) ?? v.questionId;
      const existing = await tx.questionVersion.findFirst({
        where: { OR: [{ id: v.id }, { questionId: mappedQuestionId, versionNumber: v.versionNumber }] },
      });
      if (existing) {
        versionIdMap.set(v.id, existing.id);
      } else {
        const remappedDiagrams = parseDiagramAssetIds(v.diagramAssetIdsJson).map(
          (id) => assetIdMap.get(id) ?? id,
        );
        await tx.questionVersion.create({
          data: {
            id: v.id,
            questionId: mappedQuestionId,
            versionNumber: v.versionNumber,
            changeKind: v.changeKind,
            sharedStemText: v.sharedStemText,
            stemText: v.stemText, outlineJson:v.outlineJson,
            optionsJson: v.optionsJson,
            answerText: v.answerText,
            analysisText: v.analysisText,
            analysisStatus: v.analysisStatus,
            originalImageAssetId: v.originalImageAssetId
              ? (assetIdMap.get(v.originalImageAssetId) ?? v.originalImageAssetId)
              : null,
            diagramAssetIdsJson: JSON.stringify(remappedDiagrams),
            createdBy: v.createdBy,
            changeNote: v.changeNote,
            createdAt: new Date(v.createdAt),
          },
        });
        versionIdMap.set(v.id, v.id);
      }
    }

    for (const q of orderedQuestions) {
      if (!q.currentVersionId || existingQuestions.has(q.id)) continue;
      const mappedQuestionId = questionIdMap.get(q.id) ?? q.id;
      const mappedVersionId = versionIdMap.get(q.currentVersionId) ?? q.currentVersionId;
      await tx.question.update({
        where: { id: mappedQuestionId },
        data: { currentVersionId: mappedVersionId },
      });
    }

    // A version can have a different ID after deduplication. Never reset
    // the current version or working metadata of a teacher's existing item.
    for(const m of records.sourceMaterials){
      if(!newMaterials.has(m.id)||!m.pagesJson.includes("versionRef"))continue;
      const pages=JSON.parse(remapMaterialPagesJson(m.pagesJson,assetIdMap));
      for(const row of pages.questions??[]){
        if(!row.versionRef)continue;
        const mapped=versionIdMap.get(row.versionRef);
        if(!mapped)throw new ServiceError("备份中的题目引用缺少版本",409);
        row.versionRef=mapped;
      }
      await tx.sourceMaterial.update({where:{id:m.id},data:{pagesJson:JSON.stringify(pages)}});
    }
    const appearanceIdMap = new Map<string, string>();
    for (const app of records.questionSourceAppearances) {
      const mappedMaterialId = materialIdMap.get(app.materialId) ?? app.materialId;
      const mappedQuestionId = questionIdMap.get(app.questionId) ?? app.questionId;
      const existing = await tx.questionSourceAppearance.findFirst({
        where: {
          OR: [
            { id: app.id },
            { materialId: mappedMaterialId, locatorFingerprint: app.locatorFingerprint },
          ],
        },
      });
      if (existing) {
        appearanceIdMap.set(app.id, existing.id);
      } else {
        await tx.questionSourceAppearance.create({
          data: {
            id: app.id,
            materialId: mappedMaterialId,
            questionId: mappedQuestionId,
            locatorFingerprint: app.locatorFingerprint,
            ...(local?{
              origin:app.origin,position:app.position,importId:app.importId,issues:app.issues,revision:app.revision,originalJson:app.originalJson,
              imagesJson:JSON.stringify((JSON.parse(app.imagesJson??"[]") as {id:string}[]).map(i=>({...i,id:assetIdMap.get(i.id)??i.id})))
            }:{}),
            questionNo: app.questionNo,
            sectionTitle: app.sectionTitle,
            pageStart: app.pageStart,
            pageEnd: app.pageEnd,
            hasCrossPage: app.hasCrossPage,
            hasSharedStem: app.hasSharedStem,
            regionsJson: app.regionsJson,
            maxScore: app.maxScore,
            createdAt: new Date(app.createdAt),
          },
        });
        appearanceIdMap.set(app.id, app.id);
      }
    }

    const orderedAnnotations = sortAnnotationsTopologically(records.questionAnnotations);
    const annotationIdMap = new Map<string, string>();
    for (const ann of orderedAnnotations) {
      const existing = await tx.questionAnnotation.findUnique({ where: { id: ann.id } });
      if (!existing) {
        await tx.questionAnnotation.create({
          data: {
            id: ann.id,
            questionId: questionIdMap.get(ann.questionId) ?? ann.questionId,
            questionVersionId: ann.questionVersionId
              ? (versionIdMap.get(ann.questionVersionId) ?? ann.questionVersionId)
              : null,
            dimension: ann.dimension,
            tag: ann.tag,
            description: ann.description,
            evidence: ann.evidence,
            targetPart: ann.targetPart,
            source: ann.source,
            supersedesId: ann.supersedesId ? (annotationIdMap.get(ann.supersedesId) ?? ann.supersedesId) : null,
            isActive: ann.isActive,
            createdAt: new Date(ann.createdAt),
          },
        });
      }
      annotationIdMap.set(ann.id, ann.id);
    }

    const sessionIdMap = new Map<string, string>();
    const classIdMap = new Map<string, string>();
    const studentIdMap = new Map<string, string>();

    if (manifest.privacyMode === "authorized_student_subset") {
      const semesterIdMap = new Map<string, string>();
      for (const sem of records.semesters) {
        const existing = await tx.semester.findUnique({ where: { id: sem.id } });
        if (!existing) {
          await tx.semester.create({
            data: {
              id: sem.id,
              name: sem.name,
              startDate: sem.startDate,
              endDate: sem.endDate,
              createdAt: new Date(sem.createdAt),
              deletedAt: sem.deletedAt ? new Date(sem.deletedAt) : null,
              nextSchoolLessonNumber: sem.nextSchoolLessonNumber,
            },
          });
        }
        semesterIdMap.set(sem.id, sem.id);
      }

      for (const cls of records.classes) {
        const mappedSemesterId = semesterIdMap.get(cls.semesterId) ?? cls.semesterId;
        const existing = await tx.class.findFirst({
          where: { OR: [{ id: cls.id }, { semesterId: mappedSemesterId, code: cls.code }] },
        });
        if (existing) {
          classIdMap.set(cls.id, existing.id);
        } else {
          await tx.class.create({
            data: {
              id: cls.id,
              semesterId: mappedSemesterId,
              code: cls.code,
              name: cls.name,
              deletedAt: cls.deletedAt ? new Date(cls.deletedAt) : null,
              nextLessonNumber: cls.nextLessonNumber,
            },
          });
          classIdMap.set(cls.id, cls.id);
        }
      }

      for (const stu of records.students) {
        const existing = await tx.student.findFirst({
          where: { OR: [{ id: stu.id }, { studentId: stu.studentId }] },
        });
        if (existing) {
          studentIdMap.set(stu.id, existing.id);
        } else {
          await tx.student.create({
            data: {
              id: stu.id,
              name: stu.name,
              studentId: stu.studentId,
              gender: stu.gender,
              createdAt: new Date(stu.createdAt),
              updatedAt: new Date(stu.updatedAt),
            },
          });
          studentIdMap.set(stu.id, stu.id);
        }
      }

      for (const enr of records.studentClassEnrollments) {
        const mappedStudentId = studentIdMap.get(enr.studentId) ?? enr.studentId;
        const mappedSemesterId = semesterIdMap.get(enr.semesterId) ?? enr.semesterId;
        const mappedClassId = classIdMap.get(enr.classId) ?? enr.classId;
        const existing = await tx.studentClassEnrollment.findFirst({
          where: { OR: [{ id: enr.id }, { studentId: mappedStudentId, semesterId: mappedSemesterId }] },
        });
        if (!existing) {
          await tx.studentClassEnrollment.create({
            data: {
              id: enr.id,
              studentId: mappedStudentId,
              semesterId: mappedSemesterId,
              classId: mappedClassId,
              rosterStatus: enr.rosterStatus,
              statusEffectiveAt: new Date(enr.statusEffectiveAt),
              createdAt: new Date(enr.createdAt),
              updatedAt: new Date(enr.updatedAt),
            },
          });
        }
      }

      for (const sess of records.classSessions) {
        const mappedSemesterId = semesterIdMap.get(sess.semesterId) ?? sess.semesterId;
        const mappedClassId = sess.classId ? (classIdMap.get(sess.classId) ?? sess.classId) : null;
        const existing = await tx.classSession.findFirst({
          where: { OR: [{ id: sess.id }, { code: sess.code }] },
        });
        if (existing) {
          sessionIdMap.set(sess.id, existing.id);
        } else {
          await tx.classSession.create({
            data: {
              id: sess.id,
              code: sess.code,
              semesterId: mappedSemesterId,
              semesterNumber: sess.semesterNumber,
              type: sess.type,
              lessonNumber: sess.lessonNumber,
              displayLabel: sess.displayLabel,
              disabledMetrics: sess.disabledMetrics,
              metricDescriptors: sess.metricDescriptors,
              date: sess.date,
              classId: mappedClassId,
              createdAt: new Date(sess.createdAt),
            },
          });
          sessionIdMap.set(sess.id, sess.id);
        }
      }
    }

    for (const usage of records.questionUsageRecords) {
      const existing = await tx.questionUsageRecord.findUnique({ where: { id: usage.id } });
      if (!existing) {
        await tx.questionUsageRecord.create({
          data: {
            id: usage.id,
            questionId: questionIdMap.get(usage.questionId) ?? usage.questionId,
            questionVersionId: usage.questionVersionId
              ? (versionIdMap.get(usage.questionVersionId) ?? usage.questionVersionId)
              : null,
            sessionId: usage.sessionId ? (sessionIdMap.get(usage.sessionId) ?? null) : null,
            usageKind: usage.usageKind,
            occurredAt: usage.occurredAt,
            createdAt: new Date(usage.createdAt),
          },
        });
      }
    }

    if (manifest.privacyMode === "authorized_student_subset") {
      for (const resp of records.studentQuestionResponses) {
        const existing = await tx.studentQuestionResponse.findFirst({
          where: { OR: [{ id: resp.id }, { idempotencyKey: resp.idempotencyKey }] },
        });
        if (!existing) {
          await tx.studentQuestionResponse.create({
            data: {
              id: resp.id,
              requestHash: resp.requestHash,
              idempotencyKey: resp.idempotencyKey,
              questionId: questionIdMap.get(resp.questionId) ?? resp.questionId,
              questionVersionId: versionIdMap.get(resp.questionVersionId) ?? resp.questionVersionId,
              sourceAppearanceId: resp.sourceAppearanceId
                ? (appearanceIdMap.get(resp.sourceAppearanceId) ?? resp.sourceAppearanceId)
                : null,
              studentId: studentIdMap.get(resp.studentId) ?? resp.studentId,
              classId: resp.classId ? (classIdMap.get(resp.classId) ?? resp.classId) : null,
              sessionId: resp.sessionId ? (sessionIdMap.get(resp.sessionId) ?? resp.sessionId) : null,
              occurredAt: resp.occurredAt,
              submissionStatus: resp.submissionStatus,
              assistLevel: resp.assistLevel,
              outcome: resp.outcome,
              classification: resp.classification,
              initialAnswerText: resp.initialAnswerText,
              initialImageAssetId: resp.initialImageAssetId
                ? (assetIdMap.get(resp.initialImageAssetId) ?? resp.initialImageAssetId)
                : null,
              initialLocatorJson: resp.initialLocatorJson,
              promptsJson: resp.promptsJson,
              revisedAnswerText: resp.revisedAnswerText,
              revisedImageAssetId: resp.revisedImageAssetId
                ? (assetIdMap.get(resp.revisedImageAssetId) ?? resp.revisedImageAssetId)
                : null,
              score: resp.score,
              maxScore: resp.maxScore,
              aiDiagnosisJson: resp.aiDiagnosisJson,
              teacherComment: resp.teacherComment,
              createdAt: new Date(resp.createdAt),
              updatedAt: new Date(resp.updatedAt),
            },
          });
        }
      }

      for (const item of records.lessonQuestionShortlistItems) {
        const mappedSessionId = sessionIdMap.get(item.targetSessionId) ?? item.targetSessionId;
        const mappedQuestionId = questionIdMap.get(item.questionId) ?? item.questionId;
        const existing = await tx.lessonQuestionShortlistItem.findFirst({
          where: { OR: [{ id: item.id }, { targetSessionId: mappedSessionId, questionId: mappedQuestionId }] },
        });
        if (!existing) {
          await tx.lessonQuestionShortlistItem.create({
            data: {
              id: item.id,
              targetSessionId: mappedSessionId,
              questionId: mappedQuestionId,
              pinnedVersionId: item.pinnedVersionId
                ? (versionIdMap.get(item.pinnedVersionId) ?? item.pinnedVersionId)
                : null,
              status: item.status,
              sortOrder: item.sortOrder,
              selectionReason: item.selectionReason,
              selectionSourceRef: item.selectionSourceRef,
              createdAt: new Date(item.createdAt),
              updatedAt: new Date(item.updatedAt),
            },
          });
        }
      }
    }
  }, { timeout: 60_000 });

  return {
    bundleDir,
    mediaRoot,
    privacyMode: manifest.privacyMode,
    counts: manifest.counts,
  };
}
