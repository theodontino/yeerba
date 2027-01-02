import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { buildFeedbackPlanBatchExportWorkbook } from "@/services/feedback-export-service";
import {
  archiveFeedbackPlanBatch,
  getFeedbackPlanBatch,
  renameFeedbackPlanBatch,
  unarchiveFeedbackPlanBatch,
} from "@/services/feedback-plan-batch-service";
const marker = "VITEST-FEEDBACK-BATCH";
let semesterId = "";
let classIds: string[] = [];
let sessionIds: string[] = [];
let studentIds: string[] = [];
beforeAll(async () => {
  const semester = await prisma.semester.create({ data: { name: marker, startDate: "2098-01-01", endDate: "2098-06-30" } });
  semesterId = semester.id;
  const classes = await Promise.all([1, 2].map((number) => prisma.class.create({ data: { semesterId, code: `${marker}-${number}`, name: `合成${number}班` } })));
  classIds = classes.map((item) => item.id);
  const sessions = await Promise.all(classes.map((item, index) => prisma.classSession.create({ data: { semesterId, classId: item.id, code: `2098010${index + 1}01`, date: `2098-01-0${index + 1}`, semesterNumber: index + 1 } })));
  sessionIds = sessions.map((item) => item.id);
  const students = await Promise.all(classes.map((item, index) => prisma.student.create({
    data: { name: `合成学生${index + 1}`, studentId: `${marker}-S${index + 1}`, gender: index ? "女" : "男", enrollments: { create: { semesterId, classId: item.id } } },
  })));
  studentIds = students.map((item) => item.id);
});

async function seedHistory(key:string){
  return prisma.feedbackPlanBatch.create({data:{requestKey:marker+"-"+key,semesterId,type:"event_micro",outputRequirement:"合成历史",
    plans:{create:classIds.map((classId,i)=>({semesterId,classId,sessionId:sessionIds[i],batchOrder:i+1,inputFingerprint:marker+key+i,
      type:"event_micro",outputRequirement:"合成历史",items:{create:{studentId:studentIds[i],classId,sessionId:sessionIds[i]}}}))}}});
}

afterAll(async () => {
  await prisma.feedbackPlan.deleteMany({ where: { semesterId } });
  await prisma.feedbackPlanBatch.deleteMany({ where: { semesterId } });
  await prisma.classSession.deleteMany({ where: { semesterId } });
  await prisma.student.deleteMany({ where: { id: { in: [...studentIds] } } });
  await prisma.class.deleteMany({ where: { id: { in: classIds } } });
  await prisma.semester.deleteMany({ where: { id: semesterId } });
});

describe("feedback plan batch service", () => {
  it("allows an archived legacy batch to receive a display name without changing its history", async () => {
    const batch=await seedHistory("ARCHIVED-RENAME");
    await archiveFeedbackPlanBatch(batch.id);
    const archived = await prisma.feedbackPlanBatch.findUniqueOrThrow({ where: { id: batch.id } });
    const renamed = await renameFeedbackPlanBatch(batch.id, {
      action: "rename",
      displayName: "补记的历史计划名",
      expectedPlanRevision: archived.planRevision,
    });
    expect(renamed).toMatchObject({ displayName: "补记的历史计划名", status: "archived" });
    expect(renamed.archivedAt).not.toBeNull();
    await expect(prisma.feedbackPlan.count({ where: { batchId: batch.id, archivedAt: { not: null } } })).resolves.toBe(classIds.length);

    const restored = await unarchiveFeedbackPlanBatch(batch.id);
    expect(restored).toMatchObject({ displayName: "补记的历史计划名", status: "draft", archivedAt: null });
    await expect(prisma.feedbackPlan.count({ where: { batchId: batch.id, archivedAt: null } })).resolves.toBe(classIds.length);
  });

  it("downloads historical approved student items without updating export records", async () => {
    await seedHistory("CREATE");
    const batch = await prisma.feedbackPlanBatch.findUniqueOrThrow({ where: { requestKey: `${marker}-CREATE` }, include: { plans: { orderBy: { batchOrder: "asc" }, include: { items: true } } } });
    for (const [index, plan] of batch.plans.entries()) {
      const item = plan.items[0]!;
      const finalText = `合成${index + 1}班最终反馈`;
      await prisma.feedbackPlanItem.update({ where: { id: item.id }, data: { status: index === 0 ? "exported" : "approved", finalText, finalTextHash: createHash("sha256").update(finalText).digest("hex"), approvedAt: new Date(), ...(index === 0 ? { exportedAt: new Date() } : {}) } });
    }
    const firstPlan = batch.plans[0]!;
    const firstItem = firstPlan.items[0]!;
    const secondPlan = batch.plans[1]!;
    const secondItem = secondPlan.items[0]!;
    await prisma.feedbackExportRun.create({ data: { planId: firstPlan.id, mode: "approved_only", itemManifest: JSON.stringify([{ itemId: firstItem.id, finalTextHash: "single" }]), manifestHash: "single-plan-export" } });
    expect((await getFeedbackPlanBatch(batch.id))?.progress.exported).toBe(0);

    const missingAttachment = await prisma.feedbackAttachment.create({
      data: {
        planId: secondPlan.id,
        planItemId: secondItem.id,
        displayName: "missing.pdf",
        mimeType: "application/pdf",
        sizeBytes: 10,
        sha256: "0".repeat(64),
        relativeLocator: `feedback-attachments/${secondPlan.id}/missing.pdf`,
        status: "missing",
      },
    });
    await expect(buildFeedbackPlanBatchExportWorkbook(prisma, batch.id, "approved_only")).rejects.toMatchObject({ code: "conflict" });
    await expect(prisma.feedbackPlanBatchExportRun.count({ where: { batchId: batch.id } })).resolves.toBe(0);
    await prisma.feedbackAttachment.delete({ where: { id: missingAttachment.id } });

    const buffer = await buildFeedbackPlanBatchExportWorkbook(prisma, batch.id, "approved_only");
    const workbook = XLSX.read(buffer, { type: "array" });
    const uploadRows = XLSX.utils.sheet_to_json<Record<string, string>>(workbook.Sheets["课后反馈"], { range: 1, defval: "" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(workbook.Sheets["反馈明细"], { defval: "" });
    expect(uploadRows).toHaveLength(2);
    expect(uploadRows.map((row) => row.学生姓名)).toEqual(expect.arrayContaining([expect.any(String), expect.any(String)]));
    expect(uploadRows.every((row) => Boolean(row.学员号) && Boolean(row["*文本1"]))).toBe(true);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.班级编号)).toEqual([`${marker}-1`, `${marker}-2`]);
    expect(Object.keys(rows[0]!)).toEqual(expect.arrayContaining(["班级编号", "班级名称", "最终反馈"]));
    for (const sheetName of ["反馈明细", "教师内部研判", "教师待办", "附件清单"]) {
      const header = XLSX.utils.sheet_to_json<Array<string>>(workbook.Sheets[sheetName], { header: 1, defval: "" })[0];
      expect(header).toEqual(expect.arrayContaining(["班级编号", "班级名称"]));
    }
    await expect(prisma.feedbackPlanBatchExportRun.count({ where: { batchId: batch.id } })).resolves.toBe(0);
    await expect(prisma.feedbackExportRun.count({ where: { batchExportRunId: { not: null }, planId: { in: batch.plans.map((plan) => plan.id) } } })).resolves.toBe(0);
    await expect(buildFeedbackPlanBatchExportWorkbook(prisma, batch.id, "complete")).resolves.toBeInstanceOf(Uint8Array);
    await expect(buildFeedbackPlanBatchExportWorkbook(prisma, batch.id, "complete", { allowRepeat: true })).resolves.toBeInstanceOf(Uint8Array);
    const refreshed = await getFeedbackPlanBatch(batch.id);
    expect(refreshed?.progress.exported).toBe(0);
  });
});
