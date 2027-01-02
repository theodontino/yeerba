import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { detectQuestionContentGaps } from "@/lib/question-bank/semantic-ir";
import { PREREQUISITE_CHECK_TAGS } from "@/lib/question-bank/annotation-validator";
import { mapAnnotationDto, mapVersionDto } from "@/lib/question-bank/version-view";
import { verifyPinnedLessonActivities } from "./pinned-questions";
import { ServiceError } from "./service-error";

const id = z.string().trim().min(1).max(200);
const schema = z.object({
  questionId: id,
  versionId: id,
  expectedAnnotationIds: z.array(id),
  check: z.enum(PREREQUISITE_CHECK_TAGS),
  prerequisites: z.array(id).max(100),
  images: z.array(z.object({
    assetId: id,
    description: z.string().trim().min(1, "请逐图填写关键图意").max(2000),
  }).strict()),
}).strict();

function sameIds(given: string[], expected: Set<string>) {
  return given.length === expected.size && new Set(given).size === given.length &&
    given.every(value => expected.has(value));
}

// The network route authenticates the teacher before reaching this transaction.
export async function verifyQuestionForPaper(raw: unknown) {
  const input = schema.parse(raw);
  const { questionId, versionId, check, images, prerequisites } = input;
  if ((check === "checked_none") !== (prerequisites.length === 0) ||
      new Set(prerequisites).size !== prerequisites.length) {
    throw new ServiceError("先备核查与标签不符，请核对先备知识", 400);
  }
  return prisma.$transaction(async tx => {
    const version = await tx.questionVersion.findFirst({
      where: { id: versionId, questionId, question: { currentVersionId: versionId } },
    });
    if (!version) throw new ServiceError("当前题面已变化，请重新读取", 409);
    const active = await tx.questionAnnotation.findMany({ where: {
      questionId, isActive: true, OR: [{ questionVersionId: versionId }, { questionVersionId: null }],
      dimension: { in: ["prerequisite_knowledge", "prerequisite_check", "image_semantics"] },
    } });
    if (!sameIds(input.expectedAnnotationIds, new Set(active.map(a => a.id)))) {
      throw new ServiceError("先备或图意标注已变化，请重新读取", 409);
    }
    if (active.some(a => a.dimension === "prerequisite_knowledge" && !prerequisites.includes(a.tag))) {
      throw new ServiceError("已有先备知识，不能略过或直接改为无先备", 409);
    }

    // Match the same diagram and image-based original references shown on the card.
    const { imageRefs } = detectQuestionContentGaps({
      currentVersion: mapVersionDto(version), annotations: active.map(mapAnnotationDto),
    });
    if (!sameIds(images.map(i => i.assetId), new Set(imageRefs.map(i => i.assetId)))) {
      throw new ServiceError("配图与当前题面不一致，请逐图核查", 409);
    }

    const bound = active.filter(a => a.questionVersionId === versionId);
    const rows = [
      { dimension: "prerequisite_check", tag: check, targetPart: null, description: null },
      ...prerequisites.flatMap(tag => {
        // Equal tags on different subquestions describe distinct teaching evidence.
        const parts = new Set(bound.filter(a => a.dimension === "prerequisite_knowledge" && a.tag === tag)
          .map(a => a.targetPart));
        if (!parts.size) parts.add(null);
        return [...parts].map(targetPart => ({ dimension: "prerequisite_knowledge", tag, targetPart, description: null }));
      }),
      ...images.map(i => ({ dimension: "image_semantics", tag: "verified_diagram", targetPart: i.assetId, description: i.description })),
    ];
    for (const row of rows) {
      const previous = bound.filter(a => {
        if (a.dimension !== row.dimension) return false;
        if (row.dimension === "prerequisite_knowledge") return a.tag === row.tag && a.targetPart === row.targetPart;
        if (row.dimension === "prerequisite_check") return true;
        return a.targetPart === row.targetPart || (!a.targetPart && imageRefs.length === 1) ||
          (a.targetPart === "original_image" && row.targetPart === version.originalImageAssetId);
      });
      const prior = previous.find(a => a.source === "teacher") ?? previous[0];
      if (previous.length === 1 && prior?.source === "teacher" && prior.tag === row.tag &&
          (row.dimension !== "image_semantics" ||
            (prior.targetPart === row.targetPart && prior.description === row.description))) continue;
      if (previous.length) await tx.questionAnnotation.updateMany({
        where: { id: { in: previous.map(a => a.id) } }, data: { isActive: false },
      });
      await tx.questionAnnotation.create({ data: {
        ...row, questionId, questionVersionId: versionId, source: "teacher", supersedesId: prior?.id,
        ...(row.dimension === "prerequisite_knowledge" && prior ? {
          description: prior.description, evidence: prior.evidence,
        } : {}),
      } });
    }
    const result = await verifyPinnedLessonActivities([{ questionId, versionId }],
      { verificationMode: "teacher_only", excludedKnowledgeTags: [] }, tx);
    if (result.slotConflicts.length) {
      throw new ServiceError("本版未通过正式核验，请检查公式、配图与先备标注", 409);
    }
    return { questionId, versionId, verified: true };
  });
}
