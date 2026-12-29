import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { AgentOperationSchema } from "@/lib/agent-operations";
import { prisma } from "@/lib/prisma";
import { runAgentOperation } from "@/services/agent-workflow-service";
import { createOrGetFeedbackIntakeRun, getFeedbackIntakeRun, resolveFeedbackIntakeRun } from "@/services/feedback-intake-service";
import { submitQuickScores } from "@/services/quick-score-service";

// Only the synthetic PDF reader is stubbed. No feedback plan, generator, sending or settlement.
vi.mock("@/services/assessment-pdf-service", () => ({
  parseAssessmentPdf: async () => ({
    reportStudentName: "张三", reportStudentId: "test-issue11-s",
    evidence: { reportTitle: "合成测评", reportDate: "2097-02-01", totalQuestions: 100, correctRate: 83,
      cohortAverageRate: 70, knowledgePoints: [], wrongItems: [], similarPracticeCount: 0 },
  }),
}));
const run = async (request: unknown) => (await runAgentOperation(AgentOperationSchema.parse(request))).resource;
const semesterId = "test-issue11-term", a = "test-issue11-classA", b = "test-issue11-classB";
const s = "test-issue11-id", p = "test-issue12-id", jobId = "test-issue12-job", sessionCode = "209702019911";
beforeAll(async () => {
  if (!/\/student-track-test-[^/]+\/test\.db$/.test(process.env.DATABASE_URL ?? "")) throw Error("isolated Vitest DB only");
  await prisma.semester.create({ data: { id: semesterId, name: semesterId, startDate: "2097-01-01", endDate: "2097-06-30" } });
  for (const id of [a,b]) await prisma.class.create({ data: { id, semesterId, code:id, name:id } });
  for (const [id,studentId,name] of [[s,"test-issue11-s","张三"],[p,"test-issue12-p","李四"]]) {
    await prisma.student.create({ data:{ id, studentId, name, gender:"未知", enrollments:{ create:{ semesterId, classId:a } } } });
  }
});
afterAll(async () => {
  if (!/\/student-track-test-[^/]+\/test\.db$/.test(process.env.DATABASE_URL ?? "")) return;
  await prisma.agentCheckpoint.deleteMany({ where:{ jobId } });
  await prisma.teachingCommitment.deleteMany({ where:{ studentId:p } });
  await prisma.draftRecord.deleteMany({ where:{ sessionCode } });
  await prisma.feedbackIntakeRun.deleteMany({ where:{ sessionCode } });
  await prisma.sessionMetricHistory.deleteMany({ where:{ studentId:s } });
  await prisma.classSession.deleteMany({ where:{ semesterId } });
  await prisma.student.deleteMany({ where:{ id:{ in:[s,p] } } });
  await prisma.class.deleteMany({ where:{ semesterId } });
  await prisma.semester.deleteMany({ where:{ id:semesterId } });
});

it("#11 queries both sides of a transfer, retains the 83% source and prevents old confirmations from replacing later manual edits", async () => {
  const read = () => run({ operation:"get_student", semesterId, studentId:s });
  expect(await read()).toMatchObject({ enrollment:{ classId:a } });
  const session = await prisma.classSession.create({ data:{ semesterId, classId:a, code:sessionCode, date:"2097-02-01", semesterNumber:1, lessonNumber:1 } });
  await submitQuickScores({ sessionCode, scores:[{ studentId:s, scoreA:2, scoreB:4, scoreC:3 }] });
  const where = { studentId:s, sessionId:session.id };
  const current = () => prisma.sessionMetric.findFirstOrThrow({ where, include:{ session:{ select:{ classId:true } } } });
  const { run:intake } = await createOrGetFeedbackIntakeRun({ sessionCode, files:[
    { name:"张三-83.pdf", buffer:new TextEncoder().encode("%PDF test-issue11").buffer, source:"upload" },
  ] });
  const conflict = intake.issues.find(i => i.code === "score_conflict")!;
  expect(conflict.scoreConflict).toMatchObject({ dimension:"A", candidates:expect.arrayContaining([
    expect.objectContaining({ sourceKind:"current_metric", score:2 }),
    expect.objectContaining({ sourceKind:"assessment_pdf", score:4.2 }),
  ]) });
  expect(await current()).toMatchObject({ scoreA:2, scoreB:4, scoreC:3 });
  const candidateId = conflict.scoreConflict!.candidates.find(c => c.sourceKind === "assessment_pdf")!.id;
  const confirm = () => resolveFeedbackIntakeRun(intake.id, { action:"confirm", decisions:[{ issueId:conflict.id, action:"use_score_candidate", candidateId }] });
  const receipt = await confirm();
  expect(receipt.appliedSummary).toMatchObject({ assessmentEvidence:{ [s]:{ correctRate:83 } } });
  expect(await current()).toMatchObject({ scoreA:4.2, scoreB:4, scoreC:3 });
  await confirm();
  expect(await prisma.sessionMetricHistory.findMany({ where })).toMatchObject([{ scoreA:2, changeType:"update" }]);
  const transfer = { operation:"transfer_student", studentId:s, semesterId, expectedClassId:a, classId:b };
  expect(await run(transfer)).toMatchObject({ duplicate:false });
  expect(await run(transfer)).toMatchObject({ duplicate:true });
  expect(await read()).toMatchObject({ enrollment:{ classId:b } });
  await submitQuickScores({ sessionCode, scores:[{ studentId:s, scoreA:4.8 }] });
  await confirm();
  expect(await current()).toMatchObject({ session:{ classId:a }, scoreA:4.8, scoreB:4, scoreC:3 });
  expect((await prisma.sessionMetricHistory.findMany({ where })).map(r => r.scoreA).sort()).toEqual([2,4.2]);
  expect(await prisma.draftRecord.count({ where:{ intakeRunId:intake.id } })).toBe(1);
  expect((await getFeedbackIntakeRun(intake.id))?.appliedSummary).toEqual(receipt.appliedSummary);
});

it("#12 keeps delivered practice outstanding until a separate answer receipt, with source, handoff and stale-write protection", async () => {
  const input = { operation:"record_commitment", sourceKey:"test-issue12-origin", studentId:p, dueDate:"2097-02-02", action:"补两道题" };
  const { id } = await run(input) as { id:string };
  expect(await run(input)).toMatchObject({ id });
  const list = () => run({ operation:"list_commitments", studentId:p }) as Promise<Array<{ milestones:{stage:string; reference:string}[] }>>;
  const due = () => run({ operation:"list_due_commitments", classId:a, through:input.dueDate });
  const record = (stage:string,reference:string) => run({ operation:"record_commitment_stage", commitmentId:id, studentId:p, stage, reference });
  expect(await list()).toMatchObject([{ id, sourceKey:input.sourceKey, milestones:[] }]);
  await record("generated","test-paper-v2");
  expect(await list()).toMatchObject([{ milestones:[{ stage:"generated", reference:"test-paper-v2" }] }]);
  await record("delivered","test-proof-v2");
  await record("delivered","test-proof-v2");
  expect((await list())[0].milestones.map(m => m.stage).sort()).toEqual(["delivered","generated"]);
  expect(await due()).toMatchObject([{ id }]);
  const save = { operation:"save_checkpoint", jobId, requestKey:"test-receipt-1", expectedRevision:0,
    snapshot:{ goal:"核对收回", studentIds:[p], sessionIds:[], planIds:[], questions:["作答是否收到"], next:["核对作答凭据"],
      results:[{ kind:"commitment", ref:id, version:"2", status:"verify_receipt" }] } };
  await run(save);
  expect(await run({ operation:"get_checkpoint", jobId })).toMatchObject({ revision:1, snapshot:save.snapshot, verifyBeforeRetry:[id],
    reconciliation:[{ current:{ id, milestones:expect.arrayContaining([expect.objectContaining({ stage:"delivered", reference:"test-proof-v2" })]) } }] });
  await expect(run({ ...save, requestKey:"test-obsolete" })).rejects.toMatchObject({ status:409 });
  await expect(run({ ...input, action:"旧版练习" })).rejects.toMatchObject({ status:409 });
  await expect(record("delivered","test-proof-v1")).rejects.toMatchObject({ status:409 });
  await record("answered","test-return-v2");
  expect(await due()).toEqual([]);
  expect((await list())[0].milestones.map(m => m.reference).sort()).toEqual(["test-paper-v2","test-proof-v2","test-return-v2"]);
  expect(await prisma.studentQuestionResponse.count({ where:{ studentId:p } })).toBe(0);
  expect(await prisma.sessionMetric.count({ where:{ studentId:p } })).toBe(0);
});
