import { verifyPinnedLessonActivities } from "./pinned-questions";
import { currentPolicy } from "./evaluation/teaching-decisions";
import { prisma } from "@/lib/prisma";
import { renderBankDocument } from "./bank-pdf";
import {
  planLesson,
  conflict,
} from "./lesson-planning";
export {
  planLesson,
} from "./lesson-planning";

export { verifyPinnedLessonActivities, hasExcludedTag } from "./pinned-questions";
export async function exportLesson(
  targetSessionId: string,
  mode: "student" | "teacher",
  revision?: number,
) {
  const { lesson, revision: savedRevision } = await planLesson({
    operation: "plan_lesson",
    action: "read",
    targetSessionId,
    revision,
  });
  const session = await prisma.classSession.findUniqueOrThrow({where:{id:targetSessionId},select:{date:true}});
  const active = await currentPolicy(prisma,lesson.classId,session.date);
  if(JSON.stringify(active)!==JSON.stringify(lesson.teachingPolicy??null)) conflict("政策已变化，请重新预演并审批");
  if(active){
    const decision=await prisma.teachingDecision.findFirst({where:{kind:"lesson",scopeKey:targetSessionId},orderBy:{revision:"desc"}});
    if(!decision||JSON.parse(decision.factsJson).request.revision!==savedRevision) conflict("请先审批当前教案版本");
  }
  const brief = {...lesson.brief,excludedKnowledgeTags:[...new Set([...(lesson.brief.excludedKnowledgeTags??[]),...(active?.excluded??[])])]};
  const pinnedCheck = await verifyPinnedLessonActivities(
    lesson.activities,
    brief,
  );
  if (pinnedCheck.slotConflicts.length > 0) {
    conflict(
      `第 ${pinnedCheck.slotConflicts.map((c) => c.number).join("、")} 题槽位版本或先备核查已失效，不能导出交付打印件`,
      ["重新规划或替换冲突槽位后再导出", "核对题目先备核查与图意标注"],
      {
        deliverable: false,
        slotConflicts: pinnedCheck.slotConflicts,
      },
    );
  }
  const explicitPrerequisiteScope = Boolean(
    brief?.coveredPrerequisites !== undefined ||
      brief?.progressByStudent !== undefined,
  );
  const isSync = (brief?.lessonMode ?? "sync") === "sync";
  const requiredPrerequisites = [
    ...new Set(
      lesson.activities.flatMap(
        (a) =>
          pinnedCheck.verifiedPrerequisitesByKey.get(
            `${a.questionId}:${a.versionId}`,
          ) ?? [],
      ),
    ),
  ];
  const unconfirmedSync =
    isSync && !explicitPrerequisiteScope && requiredPrerequisites.length > 0;
  if (
    unconfirmedSync ||
    (isSync &&
      !explicitPrerequisiteScope &&
      lesson.issues?.includes("prerequisite_scope_unconfirmed"))
  ) {
    conflict(
      "同步授课教案尚未确认已学前置知识范围，不能导出交付打印件",
      [
        "补充 coveredPrerequisites 或 progressByStudent 重新规划保存",
        "改用 lessonMode: \"preview\" 保存后导出",
      ],
      {
        deliverable: false,
        unconfirmedPrerequisites: requiredPrerequisites,
      },
    );
  }
  return renderBankDocument({
    mode,
    lesson: {
      title: lesson.title,
      goal: [lesson.brief.semesterGoal,lesson.teachingPolicy?.goal,lesson.teachingPolicy?.constraint,lesson.teachingPolicy?.method].filter(Boolean).join(" · "),
      walkMinutes: lesson.walkMinutes,
      carryMinutes: lesson.carryMinutes,
      activities: lesson.activities.map(({ role, minutes, instruction }) => ({
        role,
        minutes,
        instruction,
      })),
    },
    targets: lesson.activities.map(({ questionId, versionId }) => ({
      questionId,
      versionId,
    })),
  });
}
