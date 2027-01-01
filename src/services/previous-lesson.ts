import {previousGrading} from "./sheet-review";
import { readTranscriptFacts, TranscriptAnalysisSchema } from "@/lib/classroom-transcript";
import { prisma } from "@/lib/prisma";
import { getSessionGroupProgress } from "./group-lesson-service";

// A scheduled lesson, a shared plan or a shortlist alone does not show what a class did.
export async function previousLesson(
  scope: { semesterId: string; classId: string },
  cutoff: { before?: string; asOf?: string; beforeNumber?: number },
) {
  const occurredAt = { lt: cutoff.before, lte: cutoff.asOf && cutoff.asOf + "T23:59:59.999Z" };
  const row = await prisma.classSession.findFirst({
    where: {
      ...scope, type: "REGULAR", date: { lt: cutoff.before, lte: cutoff.asOf },
      ...(cutoff.beforeNumber ? { lessonNumber: { lt: cutoff.beforeNumber } } : {}),
      class: { deletedAt: null }, semester: { deletedAt: null },
      OR: [
        { transcriptFactsSnapshot: { not: null } },
        { recordings: { some: { receivedSegments: { gt: 0 } } } },
        { questionResponses: { some: { submissionStatus: "submitted", occurredAt } } },
        { questionUsageRecords: { some: { usageKind: "taught", occurredAt } } },
        { events: { some: {} } }, { sessionMetrics: { some: {} } },
        { attendances: { some: {} } }, { stepElementEncounters: { some: { deletedAt: null } } },
      ],
    },
    orderBy: [{ date: "desc" }, { code: "desc" }],
    select: {
      id: true, code: true, date: true, lessonNumber: true, displayLabel: true, transcriptFactsSnapshot: true,
      recordings: { select: { id: true, status: true } },
    },
  });
  if (!row) return null;

  const confirmed = readTranscriptFacts(row.transcriptFactsSnapshot);
  const [draft, group] = await Promise.all([
    confirmed ? null : prisma.draftRecord.findFirst({
      where: { sessionCode: row.code, kind: "classroom_transcript", status: "pending" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, parsedResult: true },
    }),
    getSessionGroupProgress(row.id),
  ]);
  let pending;
  if (draft) {
    try {
      const parsed = TranscriptAnalysisSchema.safeParse(JSON.parse(draft.parsedResult));
      if (parsed.success && parsed.data.state === "ready") pending = parsed.data;
    } catch { /* A legacy draft may have no usable analysis. Keep the recording reference. */ }
  }
  const facts = (confirmed ?? pending)?.lessonFacts.filter(f => f.selected) ?? [];
  const lesson = group?.lesson;
  const material = lesson?.confirmedMaterial ?? lesson?.draftMaterial;
  return {
    sessionId: row.id, lesson: row.lessonNumber, date: row.date, title: row.displayLabel,
    source: confirmed ? "confirmed" : pending ? "pending" : "no_transcript_facts",
    draftId: confirmed?.draftId ?? draft?.id,
    lessonFacts: facts.slice(-12).map(({ id, kind, text }) => ({ id, kind, text: text.slice(0, 240) })),
    truncated: facts.length > 12 || facts.some(f => f.text.length > 240),
    recordings: row.recordings,
    grading: await previousGrading(prisma,row.id,scope.classId),
    sharedPlan: material && {
      title: lesson?.title, source: lesson?.confirmedMaterial ? "confirmed" : "draft",
      topics: material.classroomContent, focus: material.assessmentFocus,
    },
    note: "只按本班课次接续。pending 是待核线索，sharedPlan 是共同材料，均不代表已确认进度或学生掌握。按需查本课 get_transcript_workspace 和 get_question_matrix。",
  };
}
