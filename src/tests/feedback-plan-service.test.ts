import { afterEach, describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { addFeedbackAttachment, approveFeedbackPlanItems, archiveFeedbackPlan, cloneFeedbackPlanDraft, createFeedbackPlan, createPreferenceCandidate, createTeacherTask, deleteFeedbackPlan, getFeedbackPlan, invalidateFeedbackPlans, listFeedbackPlans, listTeacherTasks, patchFeedbackPlanItem, removeFeedbackAttachment, renameFeedbackPlan, resolvePreferenceCandidate, retainStaleFeedbackPlanItems, saveFeedbackPlanAs, toFeedbackPlanDetail, unarchiveFeedbackPlan, updateFeedbackPlanDraft } from "@/services/feedback-plan-service";
import { buildFeedbackPlanExportWorkbook, buildWeComDraftPackage } from "@/services/feedback-export-service";

const suffix = "PLAN-SERVICE";
const classCode = `TEST-${suffix}`;
const semesterName = `TEST-${suffix}`;
const studentNumber = `TEST-${suffix}`;
const sessionCode = `TEST-${suffix}`;
const rangeSessionCodes = [`TEST-${suffix}-1`, `TEST-${suffix}-2`, `TEST-${suffix}-3`, `TEST-${suffix}-4`];
const attachmentRoots: string[] = [];

function queueControlComposition(evidenceBundle: { teachingEvidence: Array<{ id: string; content: string }> }) {
  const evidence = evidenceBundle.teachingEvidence[0] ?? { id: "synthetic-evidence", content: "固定课堂事实" };
  const composition = {
    version: 1 as const,
    closureType: "positive_recognition" as const,
    needParentAction: false,
    parentAction: null,
    modules: [
      { key: "observed_moment", content: evidence.content, evidenceRefs: [evidence.id], status: "included" as const, reason: "调度测试" },
      { key: "teacher_interpretation", content: "已完成本轮练习", evidenceRefs: [evidence.id], status: "included" as const, reason: "调度测试" },
    ],
    evidenceCoverage: [{ evidenceId: evidence.id, statement: evidence.content }],
    draftFeedback: `${evidence.content}，已完成本轮练习。`,
  };
  return { draftComposition: composition, composition };
}

async function createQueueControlPlan(studentCount: number) {
  const semester = await prisma.semester.create({
    data: { name: `${semesterName}-QUEUE`, startDate: "2099-01-01", endDate: "2099-12-31" },
  });
  const classRecord = await prisma.class.create({
    data: { semesterId: semester.id, code: `${classCode}-QUEUE`, name: "生成调度测试班" },
  });
  const students = await Promise.all(Array.from({ length: studentCount }, (_, index) => prisma.student.create({
    data: {
      name: studentCount===27 ? "合成学员"+String(index+1).padStart(2,"0") : `调度学生${index + 1}`,
      studentId: `${studentNumber}-QUEUE-${index + 1}`,
      gender: index % 2 ? "女" : "男",
      enrollments: { create: { semesterId: semester.id, classId: classRecord.id } },
    },
  })));
  const session = await prisma.classSession.create({
    data: { code: `${sessionCode}-QUEUE`, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id },
  });
  await Promise.all(students.map((student) => prisma.event.create({
    data: {
      studentId: student.id,
      sessionId: session.id,
      type: "课堂表现",
      description: `${student.name}完成固定课堂练习`,
      rawText: "固定调度测试",
    },
  })));
  const plan = await createFeedbackPlan({
    type: "event_micro",
    outputRequirement: "测试队列生成",
    semesterId: semester.id,
    classId: classRecord.id,
    sessionId: session.id,
    rangeEndSessionId: session.id,
    studentIds: students.map((student) => student.id),
  });
  return { plan, students };
}

afterEach(async () => {
  delete process.env.STUDENT_TRACK_FEEDBACK_ATTACHMENTS_ROOT;
  await Promise.all(attachmentRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  await prisma.feedbackPlan.deleteMany({ where: { class: { code: { startsWith: classCode } } } });
  await prisma.feedbackPlan.deleteMany({ where: { outputRequirement: "测试事件反馈" } });
  await prisma.feedbackPlan.deleteMany({ where: { outputRequirement: "突出本课已经确认的进步" } });
  await prisma.feedbackPlan.deleteMany({ where: { outputRequirement: "测试阶段范围" } });
  await prisma.feedbackPlan.deleteMany({ where: { outputRequirement: "测试队列生成" } });
  await prisma.classSession.deleteMany({ where: { code: sessionCode } });
  await prisma.classSession.deleteMany({ where: { code: `${sessionCode}-WCG` } });
  await prisma.classSession.deleteMany({ where: { code: `${sessionCode}-QUEUE` } });
  await prisma.classSession.deleteMany({ where: { code: { in: rangeSessionCodes } } });
  await prisma.student.deleteMany({ where: { studentId: `${studentNumber}-RANGE` } });
  await prisma.student.deleteMany({ where: { studentId: studentNumber } });
  await prisma.student.deleteMany({ where: { studentId: `${studentNumber}-OVERRIDE` } });
  await prisma.student.deleteMany({ where: { studentId: `${studentNumber}-WCG` } });
  await prisma.student.deleteMany({ where: { studentId: `${studentNumber}-OTHER` } });
  await prisma.student.deleteMany({ where: { studentId: { startsWith: `${studentNumber}-QUEUE-` } } });
  await prisma.class.deleteMany({ where: { code: `${classCode}-RANGE` } });
  await prisma.class.deleteMany({ where: { code: classCode } });
  await prisma.class.deleteMany({ where: { code: `${classCode}-WCG` } });
  await prisma.class.deleteMany({ where: { code: `${classCode}-QUEUE` } });
  await prisma.semester.deleteMany({ where: { name: `${semesterName}-RANGE` } });
  await prisma.semester.deleteMany({ where: { name: semesterName } });
  await prisma.semester.deleteMany({ where: { name: `${semesterName}-WCG` } });
  await prisma.semester.deleteMany({ where: { name: `${semesterName}-QUEUE` } });
});

describe("feedback plan service", () => {
  it("keeps pending teacher tasks ahead of a bounded history tail", async () => {
    const pending = [{ id: "pending-task", status: "pending" }];
    const history = [{ id: "completed-task", status: "completed" }];
    const findMany = vi.fn()
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(history);
    const db = { teacherTask: { findMany } } as unknown as PrismaClient;

    await expect(listTeacherTasks({ semesterId: "semester-test" }, db)).resolves.toEqual([...pending, ...history]);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0]![0]).toMatchObject({ where: { plan: { semesterId: "semester-test" }, status: "pending" } });
    expect(findMany.mock.calls[1]![0]).toMatchObject({ where: { plan: { semesterId: "semester-test" }, status: { not: "pending" } }, take: 200 });
  });

  it("names new plans and snapshots the same confirmed intake run for independent plans", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "计划快照测试班" } });
    const student = await prisma.student.create({ data: { name: "快照学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "已确认的冻结事实", rawText: "合成测试" } });
    const intake = await prisma.feedbackIntakeRun.create({
      data: {
        sessionCode: session.code,
        sourceFingerprint: `${session.code}-named-plan-intake`,
        status: "applied",
        sourceManifest: JSON.stringify([{ name: "助教表.xlsx", kind: "assistant_roster", source: "upload", size: 128 }]),
        appliedSummary: JSON.stringify({ sourceCount: 1, recognizedCount: 1, ignoredCount: 0, scopeConfirmation: { classId: classRecord.id, sessionCode: session.code, studentIds: [student.id], confirmedAt: "2099-01-01T08:00:00.000Z" } }),
        issues: JSON.stringify([{ id: "notice-1", code: "date_normalized", message: "日期已归一", severity: "requires_teacher" }]),
      },
    });
    const input = {
      type: "event_micro" as const,
      outputRequirement: "测试事件反馈",
      semesterId: semester.id,
      classId: classRecord.id,
      sessionId: session.id,
      studentIds: [student.id],
      intakeRunIds: [intake.id],
    };

    const first = await createFeedbackPlan(input);
    const second = await createFeedbackPlan(input);
    const keyedInput = { ...input, requestKey: `${session.code}-draft-request` };
    const keyed = await createFeedbackPlan(keyedInput);
    const repeatedKeyed = await createFeedbackPlan(keyedInput);
    expect(first.displayName).toBe("初版计划");
    expect(second.displayName).toBe("初版计划 2");
    expect(first.id).not.toBe(second.id);
    expect(repeatedKeyed.id).toBe(keyed.id);
    expect(JSON.parse(keyed.inputSnapshot)).toMatchObject({ draftRequestKey: keyedInput.requestKey });
    const snapshot = JSON.parse(first.inputSnapshot) as {
      version: number;
      factSnapshot: { items: Array<{ studentId: string; studentName?: string; studentNumber?: string; evidence: { teachingEvidence: Array<{ content: string }> } }> };
      intakeSources: Array<{ intakeRunId: string; confirmedAt: string; sourceCount: number; issueCount: number; sources: Array<{ name: string }> }>;
    };
    expect(snapshot.version).toBe(2);
    expect(snapshot.factSnapshot.items[0]).toMatchObject({ studentId: student.id, studentName: "快照学生", studentNumber });
    expect(snapshot.factSnapshot.items[0]?.evidence.teachingEvidence).toContainEqual(expect.objectContaining({ content: "已确认的冻结事实" }));
    expect(snapshot.intakeSources).toEqual([expect.objectContaining({
      intakeRunId: intake.id,
      confirmedAt: "2099-01-01T08:00:00.000Z",
      sourceCount: 1,
      issueCount: 1,
      sources: [expect.objectContaining({ name: "助教表.xlsx" })],
    })]);
  });

  it("freezes session labels and metric semantics in new plan evidence", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "课次配置冻结班" } });
    const student = await prisma.student.create({ data: { name: "课次配置学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({
      data: {
        code: sessionCode,
        semesterId: semester.id,
        semesterNumber: 1,
        lessonNumber: 1,
        date: "2099-01-01",
        classId: classRecord.id,
        displayLabel: "第一次月测",
        disabledMetrics: JSON.stringify(["C", "D"]),
        metricDescriptors: JSON.stringify({ A: "出门测", B: "课堂状态", C: "作业完成", D: "出勤" }),
      },
    });
    await prisma.sessionMetric.create({ data: { studentId: student.id, sessionId: session.id, date: session.date, scoreA: 4, scoreB: 3, scoreC: 5, scoreD: 5, operator: "teacher" } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "已确认的配置冻结事实", rawText: "合成测试" } });

    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, studentIds: [student.id] });
    const initialSnapshot = JSON.parse(plan.inputSnapshot) as {
      factSnapshot: { items: Array<{ context: { session: { displayLabel: string; disabledMetrics: string[]; metricDescriptors: Record<string, string> } } }> };
    };
    const initialEvidence = JSON.parse(plan.items[0]!.evidenceSnapshot) as { teachingEvidence: Array<{ content: string }> };
    expect(initialSnapshot.factSnapshot.items[0]?.context.session).toMatchObject({
      displayLabel: "第一次月测",
      disabledMetrics: ["C", "D"],
      metricDescriptors: { A: "出门测", B: "课堂状态" },
    });
    expect(initialEvidence.teachingEvidence.map((entry) => entry.content)).toEqual(expect.arrayContaining([
      "本次出门测 4 分",
      "本次课堂状态 3 分",
    ]));
    expect(initialEvidence.teachingEvidence.map((entry) => entry.content).join(" ")).not.toContain("作业完成");

    await prisma.classSession.update({
      where: { id: session.id },
      data: {
        displayLabel: "第二次月测",
        disabledMetrics: JSON.stringify([]),
        metricDescriptors: JSON.stringify({ A: "新测验", B: "新状态", C: "新作业", D: "新出勤" }),
      },
    });
    const reread = await getFeedbackPlan(plan.id);
    const rereadSnapshot = JSON.parse(reread!.inputSnapshot) as typeof initialSnapshot;
    const rereadEvidence = JSON.parse(reread!.items[0]!.evidenceSnapshot) as typeof initialEvidence;
    expect(rereadSnapshot.factSnapshot.items[0]?.context.session).toMatchObject({ displayLabel: "第一次月测", metricDescriptors: { A: "出门测" } });
    expect(rereadEvidence.teachingEvidence.map((entry) => entry.content)).toContain("本次出门测 4 分");
    expect(rereadEvidence.teachingEvidence.map((entry) => entry.content).join(" ")).not.toContain("新测验");
  });

  it("autosaves a mutable draft from frozen facts and freezes configuration after generation starts", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "草稿保存测试班" } });
    const students = await Promise.all([
      prisma.student.create({ data: { name: "草稿学生一", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } }),
      prisma.student.create({ data: { name: "草稿学生二", studentId: `${studentNumber}-OVERRIDE`, gender: "女", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } }),
    ]);
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await Promise.all(students.map((student) => prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: `${student.name}的冻结事实`, rawText: "合成测试" } })));
    const created = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, studentIds: students.map((student) => student.id) });
    const retainedItem = created.items.find((item) => item.studentId === students[0]!.id)!;

    const saved = await updateFeedbackPlanDraft(created.id, {
      displayName: "周末复盘",
      outputRequirement: "突出本课已经确认的进步",
      studentIds: [students[0]!.id],
      generationPreferences: { closureType: "positive_recognition", length: "short", tone: "gentle", moduleKeys: ["observed_moment"] },
      studentOverrides: [],
      expectedPlanRevision: created.planRevision,
    });
    expect(saved).toMatchObject({ displayName: "周末复盘", outputRequirement: "突出本课已经确认的进步", generationMode: "standard" });
    expect(saved.items).toHaveLength(1);
    expect(saved.items[0]?.id).toBe(retainedItem.id);
    expect(JSON.parse(saved.inputSnapshot)).toMatchObject({
      version: 2,
      selectedStudentIds: [students[0]!.id],
      generationPreferences: { length: "short", tone: "gentle", moduleKeys: ["observed_moment"] },
    });
    await expect(updateFeedbackPlanDraft(created.id, { displayName: "过期保存", expectedPlanRevision: created.planRevision }))
      .rejects.toThrow("已被其他操作更新");

    const expanded = await updateFeedbackPlanDraft(created.id, { studentIds: students.map((student) => student.id), expectedPlanRevision: saved.planRevision });
    expect(expanded.items).toHaveLength(2);
    expect(JSON.parse(expanded.items.find((item) => item.studentId === students[1]!.id)!.evidenceSnapshot).teachingEvidence)
      .toContainEqual(expect.objectContaining({ content: "草稿学生二的冻结事实" }));
    await prisma.feedbackPlan.update({ where: { id: created.id }, data: { generationStartedAt: new Date(), status: "in_review" } });
    await expect(updateFeedbackPlanDraft(created.id, { outputRequirement: "不应覆盖", expectedPlanRevision: expanded.planRevision })).rejects.toThrow("计划内容已冻结");
    const savedAs = await saveFeedbackPlanAs({
      planId: created.id,
      displayName: "周末复盘修订版",
      patch: {
        outputRequirement: "新计划采用页面修订要求",
        studentIds: [students[1]!.id],
        generationPreferences: { closureType: "positive_recognition", length: "detailed", tone: "professional", moduleKeys: ["observed_moment"] },
        studentOverrides: [],
        expectedPlanRevision: expanded.planRevision,
      },
    });
    expect(savedAs).toMatchObject({ displayName: "周末复盘修订版", basedOnPlanId: created.id, status: "draft", outputRequirement: "新计划采用页面修订要求" });
    expect(savedAs.items).toEqual([expect.objectContaining({ studentId: students[1]!.id, status: "evidence_ready", finalText: null, approvedAt: null, exportedAt: null })]);
    await expect(getFeedbackPlan(created.id)).resolves.toMatchObject({ outputRequirement: "突出本课已经确认的进步", status: "in_review" });
    await expect(renameFeedbackPlan(created.id, { displayName: "生成后的展示名" })).resolves.toMatchObject({ displayName: "生成后的展示名" });
    await archiveFeedbackPlan(created.id);
    const archived = await getFeedbackPlan(created.id);
    await expect(renameFeedbackPlan(created.id, {
      displayName: "归档后的展示名",
      expectedPlanRevision: archived!.planRevision,
    })).resolves.toMatchObject({ displayName: "归档后的展示名", archivedAt: expect.any(Date) });
  });

  it("treats historical generated output as frozen even when the old plan lacks a start timestamp", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "历史冻结测试班" } });
    const student = await prisma.student.create({ data: { name: "历史冻结学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "历史计划冻结事实", rawText: "合成测试" } });
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, studentIds: [student.id] });
    const snapshot = JSON.parse(plan.inputSnapshot);
    await prisma.feedbackPlan.update({
      where: { id: plan.id },
      data: {
        status: "in_review",
        generationStartedAt: null,
        inputSnapshot: JSON.stringify({
          version: 1,
          semesterId: snapshot.semesterId,
          classId: snapshot.classId,
          sessionId: snapshot.sessionId,
          sessionCode: snapshot.sessionCode,
          sourceFingerprint: snapshot.sourceFingerprint,
          lessonMaterial: snapshot.lessonMaterial,
          generationPreferences: snapshot.generationPreferences,
        }),
      },
    });
    await prisma.feedbackPlanItem.update({
      where: { id: plan.items[0]!.id },
      data: { status: "needs_review", finalText: "旧版本已经生成的正文" },
    });
    const historical = await getFeedbackPlan(plan.id);
    expect(historical?.generationStartedAt).toBeNull();

    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "后来录入的新事实", rawText: "合成测试" } });
    await expect(invalidateFeedbackPlans({ sessionId: session.id, studentIds: [student.id] })).resolves.toBe(0);
    await expect(prisma.feedbackPlanItem.findUniqueOrThrow({ where: { id: plan.items[0]!.id } })).resolves.toMatchObject({
      status: "needs_review",
      finalText: "旧版本已经生成的正文",
    });

    await expect(updateFeedbackPlanDraft(plan.id, {
      outputRequirement: "不应覆盖历史计划",
      expectedPlanRevision: historical!.planRevision,
    })).rejects.toThrow("计划内容已冻结");
    await expect(patchFeedbackPlanItem(plan.items[0]!.id, {
      generationConfig: {
        version: 1,
        type: "event_micro",
        outputRequirement: "不应覆盖历史配置",
        generationPreferences: { closureType: "positive_recognition", moduleKeys: ["observed_moment"] },
      },
    })).rejects.toThrow("生成启动后不能原位更换计划配置");
    await expect(renameFeedbackPlan(plan.id, { displayName: "补记历史名称" })).resolves.toMatchObject({ displayName: "补记历史名称" });
    await expect(cloneFeedbackPlanDraft({ planId: plan.id, displayName: "历史计划修正版" })).resolves.toMatchObject({
      displayName: "历史计划修正版",
      basedOnPlanId: plan.id,
      status: "draft",
    });
  });

  it("clones a historical V1 plan into an unnamed independent V2 draft without generated results", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "修正计划测试班" } });
    const student = await prisma.student.create({ data: { name: "修正学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "修正计划沿用的事实", rawText: "合成测试" } });
    const source = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, studentIds: [student.id] });
    const sourceSnapshot = JSON.parse(source.inputSnapshot);
    await prisma.feedbackPlan.update({
      where: { id: source.id },
      data: {
        status: "approved",
        generationStartedAt: new Date(),
        approvedAt: new Date(),
        inputSnapshot: JSON.stringify({
          version: 1,
          semesterId: sourceSnapshot.semesterId,
          classId: sourceSnapshot.classId,
          sessionId: sourceSnapshot.sessionId,
          sessionCode: sourceSnapshot.sessionCode,
          sourceFingerprint: sourceSnapshot.sourceFingerprint,
          lessonMaterial: sourceSnapshot.lessonMaterial,
          generationPreferences: sourceSnapshot.generationPreferences,
        }),
      },
    });
    await prisma.feedbackPlanItem.update({ where: { id: source.items[0]!.id }, data: { status: "approved", finalText: "旧计划最终正文", finalTextHash: "old-hash", approvedAt: new Date() } });
    await prisma.teacherTask.create({ data: { planId: source.id, planItemId: source.items[0]!.id, studentId: student.id, classId: classRecord.id, action: "旧计划任务", dueType: "date", dueDate: "2099-01-02" } });
    await prisma.feedbackExportRun.create({ data: { planId: source.id, mode: "approved_only", itemManifest: "[]", manifestHash: "old-export" } });

    const clone = await cloneFeedbackPlanDraft({ planId: source.id });
    expect(clone).toMatchObject({ displayName: null, basedOnPlanId: source.id, status: "draft", approvedAt: null, exportedAt: null });
    expect(clone.items).toHaveLength(1);
    expect(clone.items[0]).toMatchObject({ status: "evidence_ready", finalText: null, approvedAt: null, exportedAt: null, selectedGenerationId: null });
    expect(clone.items[0]?.id).not.toBe(source.items[0]?.id);
    expect(clone.tasks).toHaveLength(0);
    expect(clone.exportRuns).toHaveLength(0);
    expect(JSON.parse(clone.inputSnapshot)).toMatchObject({ version: 2, selectedStudentIds: [student.id], factSnapshot: { items: [expect.objectContaining({ studentId: student.id })] } });
    await expect(renameFeedbackPlan(clone.id, { displayName: "第二版计划" })).resolves.toMatchObject({ displayName: "第二版计划" });
  });

  it("creates a named revision from current facts while leaving the source snapshot unchanged", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "当前事实修订测试班" } });
    const student = await prisma.student.create({ data: { name: "当前事实学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "来源计划已有事实", rawText: "合成测试" } });
    const source = await createFeedbackPlan({
      type: "event_micro",
      outputRequirement: "测试事件反馈",
      semesterId: semester.id,
      classId: classRecord.id,
      sessionId: session.id,
      studentIds: [student.id],
    });
    const sourceSnapshot = source.inputSnapshot;
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "录入后新增的当前事实", rawText: "合成测试" } });

    const revision = await createFeedbackPlan({
      requestKey: `${session.code}-current-facts-revision`,
      displayName: "按当前事实修正版",
      basedOnPlanId: source.id,
      type: "event_micro",
      outputRequirement: "突出本课已经确认的进步",
      semesterId: semester.id,
      classId: classRecord.id,
      sessionId: session.id,
      studentIds: [student.id],
      generationPreferences: { closureType: "positive_recognition", length: "short", tone: "gentle", moduleKeys: ["observed_moment"] },
    });
    expect(revision).toMatchObject({ displayName: "按当前事实修正版", basedOnPlanId: source.id, status: "draft", generationMode: "standard" });
    expect(revision.items[0]?.evidenceSnapshot).toContain("录入后新增的当前事实");
    expect((await getFeedbackPlan(source.id))?.inputSnapshot).toBe(sourceSnapshot);
    expect(source.items[0]?.evidenceSnapshot).not.toContain("录入后新增的当前事实");

    const unnamedRevision = await createFeedbackPlan({
      requestKey: `${session.code}-current-facts-unnamed-revision`,
      basedOnPlanId: source.id,
      type: "event_micro",
      outputRequirement: "突出本课已经确认的进步",
      semesterId: semester.id,
      classId: classRecord.id,
      sessionId: session.id,
      studentIds: [student.id],
    });
    expect(unnamedRevision).toMatchObject({ displayName: null, basedOnPlanId: source.id, status: "draft" });
  });

  it("keeps the full frozen class identity set when editing and approving one selected student", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "跨学生审核测试班" } });
    const students = await Promise.all([
      prisma.student.create({ data: { name: "计划对象甲", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } }),
      prisma.student.create({ data: { name: "未入选同学乙", studentId: `${studentNumber}-OVERRIDE`, gender: "女", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } }),
    ]);
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await Promise.all(students.map((student) => prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: `${student.name}完成课堂练习`, rawText: "合成测试" } })));
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, studentIds: [students[0]!.id] });
    expect(JSON.parse(plan.inputSnapshot).factSnapshot.items.map((item: { studentName?: string }) => item.studentName)).toContain("未入选同学乙");
    const evidence = JSON.parse(plan.items[0]!.evidenceSnapshot).teachingEvidence[0] as { id: string; content: string };
    const finalText = `计划对象甲本节完成了练习，未入选同学乙也完成了练习。`;
    const patched = await patchFeedbackPlanItem(plan.items[0]!.id, {
      composition: {
        version: 1,
        closureType: "positive_recognition",
        needParentAction: false,
        parentAction: null,
        modules: [
          { key: "observed_moment", content: evidence.content, evidenceRefs: [evidence.id], status: "included", reason: "合成测试" },
          { key: "teacher_interpretation", content: "课堂练习完成", evidenceRefs: [evidence.id], status: "included", reason: "合成测试" },
        ],
        evidenceCoverage: [{ evidenceId: evidence.id, statement: evidence.content }],
        draftFeedback: finalText,
      },
      finalText,
    });
    expect(JSON.parse(patched.auditSnapshot).items).toContainEqual(expect.objectContaining({ code: "cross_student_content" }));
    await expect(approveFeedbackPlanItems({
      planId: plan.id,
      itemIds: [patched.id],
      expectedHashes: { [patched.id]: patched.finalTextHash! },
    })).rejects.toThrow("反馈文本出现其他学生姓名");
  });

  it("puts a partial teacher observation event into the feedback evidence basket", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "教师观察证据测试班" } });
    const student = await prisma.student.create({ data: { name: "测试学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({
      data: {
        studentId: student.id,
        sessionId: session.id,
        type: "教师处理",
        description: "观察问题：后半节开始漏看题目条件；证据：老师当场提醒",
        rawText: "合成测试",
      },
    });

    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    const evidence = JSON.parse(plan.items[0]!.evidenceSnapshot) as {
      teachingEvidence: Array<{ kind: string; content: string; sourceRefs: Array<{ type: string }> }>;
      executionConstraints: { teacherInterventionPresent: boolean };
    };
    expect(evidence.executionConstraints.teacherInterventionPresent).toBe(true);
    expect(evidence.teachingEvidence).toContainEqual(expect.objectContaining({
      kind: "teacher_judgment",
      content: "观察问题：后半节开始漏看题目条件；证据：老师当场提醒",
      sourceRefs: [expect.objectContaining({ type: "teacher-intervention" })],
    }));
  });

  it("stores and applies a student-specific generation plan while keeping the batch evidence shared", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "独立计划测试班" } });
    const students = await Promise.all([
      prisma.student.create({ data: { name: "公共配置学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } }),
      prisma.student.create({ data: { name: "独立配置学生", studentId: `${studentNumber}-OVERRIDE`, gender: "女", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } }),
    ]);
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await Promise.all(students.map((student) => prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: `${student.name}的已确认课堂事实`, rawText: "合成测试" } })));

    const plan = await createFeedbackPlan({
      type: "event_micro",
      outputRequirement: "测试事件反馈",
      semesterId: semester.id,
      classId: classRecord.id,
      sessionId: session.id,
      rangeEndSessionId: session.id,
      studentIds: students.map((student) => student.id),
      studentOverrides: [{
        studentId: students[1]!.id,
        generationConfig: {
          version: 1,
          type: "stage_trend",
          outputRequirement: "只写这位学生的阶段变化",
          generationPreferences: { closureType: "positive_recognition", moduleKeys: [] },
        },
      }],
    });
    const publicItem = plan.items.find((item) => item.studentId === students[0]!.id)!;
    const independentItem = plan.items.find((item) => item.studentId === students[1]!.id)!;
    expect(JSON.parse(publicItem.generationConfigSnapshot)).toEqual({});
    expect(JSON.parse(independentItem.generationConfigSnapshot)).toMatchObject({ type: "stage_trend", outputRequirement: "只写这位学生的阶段变化", generationPreferences: { moduleKeys: [] } });

    const rawView = await getFeedbackPlan(plan.id);
    const view = rawView ? toFeedbackPlanDetail(rawView) : null;
    const independentViewItem = view?.items.find((item) => item.id === independentItem.id) as { generationConfig?: unknown } | undefined;
    const publicViewItem = view?.items.find((item) => item.id === publicItem.id) as { generationConfig?: unknown } | undefined;
    expect(independentViewItem?.generationConfig).toMatchObject({ type: "stage_trend", outputRequirement: "只写这位学生的阶段变化" });
    expect(publicViewItem?.generationConfig).toBeNull();

  });

  it("can set, clear, and protect a student-specific plan configuration", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "独立计划修改测试班" } });
    const student = await prisma.student.create({ data: { name: "配置修改学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "配置修改的已确认事实", rawText: "合成测试" } });
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    const item = plan.items[0]!;

    const configured = await patchFeedbackPlanItem(item.id, {
      expectedItemRevision: item.itemRevision,
      generationConfig: {
        version: 1,
        type: "course_end",
        outputRequirement: "只保留结课阶段中的关键断点",
        generationPreferences: { closureType: "positive_recognition", moduleKeys: ["remaining_gap"] },
      },
    });
    expect(configured).toMatchObject({ status: "evidence_ready", finalText: null, reviewMode: "model" });
    expect(JSON.parse(configured.generationConfigSnapshot)).toMatchObject({ type: "course_end" });

    const restored = await patchFeedbackPlanItem(configured.id, { expectedItemRevision: configured.itemRevision, generationConfig: null });
    expect(restored).toMatchObject({ status: "evidence_ready", finalText: null, reviewMode: "model", generationConfigSnapshot: "{}" });

    await prisma.feedbackPlanItem.update({ where: { id: item.id }, data: { status: "generating" } });
    await expect(patchFeedbackPlanItem(item.id, { generationConfig: configured.generationConfigSnapshot ? JSON.parse(configured.generationConfigSnapshot) : null })).rejects.toMatchObject({ status: 409, message: "旧任务已停止，请另存新计划后再修改" });
  });

  it("stores versioned course material and history evidence, filters by student/date, and archives drafts", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "FeedbackPlan 历史测试班" } });
    const student = await prisma.student.create({ data: { name: "历史测试学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.sessionMetric.create({ data: { studentId: student.id, sessionId: session.id, date: session.date, scoreA: 5, scoreB: 4, scoreC: 3, scoreD: 2, operator: "teacher" } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "历史测试课堂事实", rawText: "合成测试" } });
    const lessonMaterial = {
      version: 1 as const,
      sessionCode: session.code,
      groupFeedbackRaw: "群反馈《氧化还原》",
      assessmentBriefRaw: "统一测评说明",
      lessonTitle: "氧化还原",
      classroomContent: ["电子转移"],
      classroomFocus: ["判断依据"],
      classroomExplanation: [],
      homework: ["完成订正"],
      assessmentFocus: ["氧化数"],
      correctionAdvice: ["标出依据"],
      otherNotes: [],
    };
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id], lessonMaterial });
    const inputSnapshot = JSON.parse(plan.inputSnapshot) as { version: number; sessionCode?: string; lessonMaterial: typeof lessonMaterial };
    const evidence = JSON.parse(plan.items[0]!.evidenceSnapshot) as { version: number; teachingBackground: string[]; historySnapshot: { current: { sessionId: string; scoreD: number | null } | null; recent: unknown[] } };
    expect(inputSnapshot).toMatchObject({ version: 2, semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, sessionCode: session.code, sourceFingerprint: expect.any(String), lessonMaterial: { lessonTitle: "氧化还原" } });
    expect(evidence).toMatchObject({ version: 2, teachingBackground: expect.arrayContaining(["课程标题：氧化还原"]), historySnapshot: { current: { sessionId: session.id, scoreD: 2 } } });

    const publicPlan = await createFeedbackPlan({ type: "class_update", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, lessonMaterial });
    const studentPlans = await listFeedbackPlans({ semesterId: semester.id, classId: classRecord.id, studentId: student.id, date: session.date });
    expect(studentPlans.map((item) => item.id)).toContain(plan.id);
    expect(studentPlans.map((item) => item.id)).not.toContain(publicPlan.id);

    await archiveFeedbackPlan(plan.id);
    expect((await listFeedbackPlans({ semesterId: semester.id, archived: false })).map((item) => item.id)).not.toContain(plan.id);
    expect((await listFeedbackPlans({ semesterId: semester.id, archived: true })).map((item) => item.id)).toContain(plan.id);
    await expect(patchFeedbackPlanItem(plan.items[0]!.id, { finalText: "归档后不应写入" })).rejects.toThrow("已归档反馈计划为只读");
    await expect(approveFeedbackPlanItems({ planId: plan.id, itemIds: [plan.items[0]!.id], expectedHashes: {} })).rejects.toThrow("已归档反馈计划为只读");
    await expect(addFeedbackAttachment({ planId: plan.id, planItemId: plan.items[0]!.id, fileName: "archived.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("blocked") })).rejects.toThrow("已归档反馈计划为只读");
    await unarchiveFeedbackPlan(plan.id);
    await deleteFeedbackPlan(plan.id);
    const auditRecord = await prisma.generationRecord.create({
      data: {
        taskType: "feedback",
        stage: "plan-review",
        sourceRefs: "[]",
        sourceFingerprint: "synthetic-delete-guard",
        promptVersion: "test-v1",
        modelName: "test-model",
        modelSettings: "{}",
        feedbackPlanItemId: publicPlan.items[0]!.id,
      },
    });
    await expect(deleteFeedbackPlan(publicPlan.id)).rejects.toThrow("只能归档，不能删除");
    await prisma.generationRecord.delete({ where: { id: auditRecord.id } });
    await deleteFeedbackPlan(publicPlan.id);
    expect(await getFeedbackPlan(plan.id)).toBeNull();
  });

  it("keeps generated text when a communication preference is confirmed and can recover legacy stale text without a model call", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "偏好确认测试班" } });
    const student = await prisma.student.create({ data: { name: "测试学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "课堂能独立完成练习", rawText: "合成测试" } });
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    const item = await patchFeedbackPlanItem(plan.items[0]!.id, {
      composition: { version: 1, closureType: "positive_recognition", needParentAction: false, parentAction: null, modules: [
        { key: "observed_moment", content: "课堂能独立完成练习", evidenceRefs: ["current-event-0"], status: "included", reason: "合成测试" },
        { key: "teacher_interpretation", content: "本节内容已经基本消化", evidenceRefs: ["current-event-0"], status: "included", reason: "合成测试" },
      ], evidenceCoverage: [{ evidenceId: "current-event-0", statement: "课堂能独立完成练习" }], draftFeedback: "课堂能独立完成练习，本节内容已经基本消化。" },
      finalText: "课堂能独立完成练习，本节内容已经基本消化。",
    });
    const candidate = await createPreferenceCandidate({
      studentId: student.id,
      sourceType: "teacher",
      preference: { version: 1, length: "detailed", deliveryChannel: "text", phoneContact: "accepted", evidence: "unknown", terminology: "unknown", familyParticipation: "unknown", frequency: "every_session" },
      evidence: { source: "teacher_manual" },
    });

    await resolvePreferenceCandidate(candidate.id, "confirmed");
    let refreshed = await getFeedbackPlan(plan.id);
    expect(refreshed!.items[0]).toMatchObject({ status: "needs_review", finalText: item.finalText });

    await prisma.feedbackPlanItem.update({ where: { id: item.id }, data: { status: "stale" } });
    await prisma.feedbackPlan.update({ where: { id: plan.id }, data: { status: "stale" } });
    await retainStaleFeedbackPlanItems({ planId: plan.id, itemIds: [item.id] });
    refreshed = await getFeedbackPlan(plan.id);
    expect(refreshed!.items[0]).toMatchObject({ status: "needs_review", reviewMode: "teacher_edited", finalText: item.finalText });
    expect(refreshed!.status).toBe("in_review");
  });

  it("keeps teacher-edited final text through approval and plan export", async () => {
    const semester = await prisma.semester.create({ data: { name: semesterName, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: classCode, name: "计划测试班" } });
    const student = await prisma.student.create({ data: { name: "测试学生", studentId: studentNumber, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: sessionCode, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.sessionMetric.create({ data: { studentId: student.id, sessionId: session.id, date: session.date, scoreA: 4, scoreB: 4, scoreC: 3, scoreD: 5, operator: "teacher" } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "第二道同类题能够独立完成", rawText: "测试课堂记录" } });

    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    expect(plan.items[0]?.student).toMatchObject({ id: student.id, name: "测试学生" });
    const item = plan.items[0]!;
    const patched = await patchFeedbackPlanItem(item.id, {
      composition: {
        version: 1,
        closureType: "informational",
        needParentAction: false,
        parentAction: null,
        modules: [
          { key: "observed_moment", content: "第二道同类题能够独立完成", evidenceRefs: ["current-event-0"], status: "included", reason: "课堂片段" },
          { key: "teacher_interpretation", content: "学习测验4分，课堂状态4分，方法正在稳定", evidenceRefs: ["current-event-0", "current-score-a", "current-score-b"], status: "included", reason: "教师判断" },
        ],
        evidenceCoverage: [
          { evidenceId: "current-event-0", statement: "第二道同类题能够独立完成" },
          { evidenceId: "current-score-a", statement: "学习测验4分" },
          { evidenceId: "current-score-b", statement: "课堂状态4分" },
        ],
        draftFeedback: "教师修改后的事件反馈：第二道同类题能够独立完成，学习测验4分，课堂状态4分。",
      },
      finalText: "教师修改后的事件反馈：第二道同类题能够独立完成，学习测验4分，课堂状态4分。",
      reviewMode: "teacher_edited",
    });
    expect(patched.status).toBe("needs_review");
    await approveFeedbackPlanItems({ planId: plan.id, itemIds: [item.id], expectedHashes: { [item.id]: patched.finalTextHash! } });
    await expect(patchFeedbackPlanItem(item.id, { finalText: "不应覆盖已批准文本", expectedItemRevision: patched.itemRevision })).rejects.toThrow("已批准或已导出的反馈不可原位修改");
    await expect(deleteFeedbackPlan(plan.id)).rejects.toThrow("只能归档，不能删除");
    expect((await getFeedbackPlan(plan.id))!.items[0]!.status).toBe("approved");
    const workbook = await buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete");
    const parsed = XLSX.read(workbook, { type: "array" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(parsed.Sheets["课后反馈"]!, { range: 1, defval: "" });
    expect(rows[0]).toMatchObject({ 学员号: expect.any(String), 学生姓名: "测试学生", "*文本1": "教师修改后的事件反馈：第二道同类题能够独立完成，学习测验4分，课堂状态4分。" });
    await expect(buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete")).rejects.toThrow("已经按相同文本导出过");
    await buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete", { allowRepeat: true });
    const exportRuns = await prisma.feedbackExportRun.findMany({ where: { planId: plan.id }, orderBy: { createdAt: "asc" } });
    expect(exportRuns.map((run) => run.isRepeat)).toEqual([false, true]);
    expect(JSON.parse(exportRuns[0]!.itemManifest)[0]).toEqual({ itemId: item.id, finalTextHash: patched.finalTextHash });
  });

  it("warns when the same selected export recurs after a different selection", async () => {
    const { plan } = await createQueueControlPlan(2);
    const [itemA, itemB] = plan.items;
    const textA = "调度学生1本讲已完成固定课堂练习。";
    const textB = "调度学生2本讲已完成固定课堂练习。";
    await Promise.all([
      prisma.feedbackPlanItem.update({
        where: { id: itemA!.id },
        data: { status: "approved", finalText: textA, finalTextHash: createHash("sha256").update(textA).digest("hex"), approvedAt: new Date() },
      }),
      prisma.feedbackPlanItem.update({
        where: { id: itemB!.id },
        data: { status: "approved", finalText: textB, finalTextHash: createHash("sha256").update(textB).digest("hex"), approvedAt: new Date() },
      }),
    ]);

    await buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete", { itemIds: [itemA!.id] });
    await buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete", { itemIds: [itemB!.id] });
    const runs = await prisma.feedbackExportRun.findMany({ where: { planId: plan.id } });
    const runA = runs.find((run) => JSON.parse(run.itemManifest)[0]?.itemId === itemA!.id)!;
    const runB = runs.find((run) => JSON.parse(run.itemManifest)[0]?.itemId === itemB!.id)!;
    await Promise.all([
      prisma.feedbackExportRun.update({ where: { id: runA.id }, data: { createdAt: new Date("2098-01-01T00:00:00.000Z") } }),
      prisma.feedbackExportRun.update({ where: { id: runB.id }, data: { createdAt: new Date("2099-01-01T00:00:00.000Z") } }),
    ]);

    await expect(buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete", { itemIds: [itemA!.id] }))
      .rejects.toMatchObject({ status: 409, code: "repeat_export" });
    await expect(buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete", { itemIds: [itemA!.id], allowRepeat: true }))
      .resolves.toBeInstanceOf(Uint8Array);
    await expect(prisma.feedbackExportRun.count({ where: { planId: plan.id, isRepeat: true } })).resolves.toBe(1);
  });

  it("keeps class-wide notes in the detail sheets but out of the teacher-genie student sheet", async () => {
    const semester = await prisma.semester.create({ data: { name: `${semesterName}-PUBLIC-EXPORT`, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: `${classCode}-PUBLIC-EXPORT`, name: "公共反馈导出测试班" } });
    await prisma.student.create({ data: { name: "公共反馈范围学生", studentId: `${studentNumber}-PUBLIC-EXPORT`, gender: "未知", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: `${sessionCode}-PUBLIC-EXPORT`, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    const plan = await createFeedbackPlan({ type: "class_update", outputRequirement: "测试班级公共反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id });
    const item = plan.items[0]!;
    const finalText = "这是只进入内部明细的班级公共反馈。";
    await prisma.feedbackPlanItem.update({
      where: { id: item.id },
      data: { status: "approved", finalText, finalTextHash: createHash("sha256").update(finalText).digest("hex"), approvedAt: new Date() },
    });

    const workbook = XLSX.read(await buildFeedbackPlanExportWorkbook(prisma, plan.id, "complete"), { type: "array" });
    const uploadRows = XLSX.utils.sheet_to_json<Record<string, string>>(workbook.Sheets["课后反馈"]!, { range: 1, defval: "" });
    const detailRows = XLSX.utils.sheet_to_json<Record<string, string>>(workbook.Sheets["反馈明细"]!, { defval: "" });
    expect(uploadRows).toEqual([]);
    expect(detailRows).toEqual(expect.arrayContaining([expect.objectContaining({ 姓名: "班级公共反馈", 最终反馈: finalText })]));
  });

  it("exports a stable no-send WCG package from teacher-approved personal feedback", async () => {
    const semester = await prisma.semester.create({ data: { name: `${semesterName}-WCG`, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: `${classCode}-WCG`, name: "企微草稿测试班" } });
    const student = await prisma.student.create({ data: { name: "张三", studentId: `${studentNumber}-WCG`, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: `${sessionCode}-WCG`, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "合成课堂证据", rawText: "合成测试" } });
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    const item = plan.items[0]!;
    const patched = await patchFeedbackPlanItem(item.id, {
      composition: { version: 1, closureType: "positive_recognition", needParentAction: false, parentAction: null, modules: [
        { key: "observed_moment", content: "合成课堂证据", evidenceRefs: ["current-event-0"], status: "included", reason: "合成测试" },
        { key: "teacher_interpretation", content: "方法逐步稳定", evidenceRefs: ["current-event-0"], status: "included", reason: "合成测试" },
      ], evidenceCoverage: [{ evidenceId: "current-event-0", statement: "合成课堂证据" }], draftFeedback: "模型草稿不应导出" },
      finalText: "  教师最终确认文本。  ",
      reviewMode: "teacher_edited",
    });
    await approveFeedbackPlanItems({ planId: plan.id, itemIds: [item.id], expectedHashes: { [item.id]: patched.finalTextHash! } });

    const first = await buildWeComDraftPackage(prisma, plan.id);
    const second = await buildWeComDraftPackage(prisma, plan.id);
    expect(first.packageId).toBe(second.packageId);
    expect(first.manifestSha256).toBe(second.manifestSha256);
    expect(first.items).toEqual([expect.objectContaining({
      itemId: item.id,
      studentRef: { id: student.id, businessId: `${studentNumber}-WCG`, displayName: "张三" },
      text: "教师最终确认文本。",
    })]);
    expect(first).not.toHaveProperty("messageSent");
  });

  it("uses the selected stage range and assigns follow-up tasks to the next class session", async () => {
    const semester = await prisma.semester.create({ data: { name: `${semesterName}-RANGE`, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: `${classCode}-RANGE`, name: "阶段范围测试班" } });
    const student = await prisma.student.create({ data: { name: "阶段测试学生", studentId: `${studentNumber}-RANGE`, gender: "女", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const sessions = [];
    for (const [index, code] of rangeSessionCodes.entries()) {
      sessions.push(await prisma.classSession.create({
        data: { code, semesterId: semester.id, semesterNumber: index + 1, date: `2099-01-0${index + 1}`, classId: classRecord.id },
      }));
    }
    for (const [index, session] of sessions.entries()) {
      await prisma.sessionMetric.create({ data: { studentId: student.id, sessionId: session.id, date: session.date, scoreA: index + 1, scoreB: 3, scoreC: 3, scoreD: 3, operator: "teacher" } });
    }
    const firstEvent = await prisma.event.create({ data: { studentId: student.id, sessionId: sessions[0]!.id, type: "课堂表现", description: "阶段起点需要提示", rawText: "阶段测试" } });
    await prisma.communication.create({ data: { studentId: student.id, sessionId: sessions[0]!.id, target: "母亲", summary: "家长希望了解阶段学习进步" } });
    await prisma.communication.create({ data: { studentId: student.id, sessionId: sessions[3]!.id, target: "母亲", summary: "范围外沟通不应进入本次学习反馈" } });

    const plan = await createFeedbackPlan({
      type: "stage_trend",
      outputRequirement: "测试阶段范围",
      semesterId: semester.id,
      classId: classRecord.id,
      sessionId: sessions[2]!.id,
      rangeStartSessionId: sessions[0]!.id,
      rangeEndSessionId: sessions[2]!.id,
      studentIds: [student.id],
    });
    expect(plan.rangeStartSessionId).toBe(sessions[0]!.id);
    expect(plan.rangeEndSessionId).toBe(sessions[2]!.id);
    const evidence = JSON.parse(plan.items[0]!.evidenceSnapshot) as { teachingEvidence: Array<{ sourceRefs: Array<{ id: string }> }>; communicationContext: Array<{ content: string }>; historySnapshot: { current: { sessionId: string }; previous: { sessionId: string } | null; recent: Array<{ sessionId: string }> ; semesterAverage: { A: number | null } } };
    expect(evidence.teachingEvidence.some((entry) => entry.sourceRefs.some((ref) => ref.id === firstEvent.id))).toBe(true);
    expect(evidence.communicationContext.map((entry) => entry.content).join(" ")).toContain("阶段学习进步");
    expect(evidence.communicationContext.map((entry) => entry.content).join(" ")).not.toContain("范围外沟通");
    expect(evidence.historySnapshot.current.sessionId).toBe(sessions[2]!.id);
    expect(evidence.historySnapshot.previous?.sessionId).not.toBe(sessions[2]!.id);
    expect(new Set([evidence.historySnapshot.current, ...evidence.historySnapshot.recent].map((metric) => metric.sessionId)).size).toBe(evidence.historySnapshot.recent.length + 1);
    expect(evidence.historySnapshot.semesterAverage.A).toBe(2);

    await prisma.feedbackPlan.update({ where: { id: plan.id }, data: { sessionId: sessions[0]!.id } });
    expect((await listFeedbackPlans({ sessionId: sessions[2]!.id })).map((item) => item.id)).toContain(plan.id);
    expect((await listFeedbackPlans({ date: sessions[2]!.date })).map((item) => item.id)).toContain(plan.id);
    expect((await listFeedbackPlans({ sessionId: sessions[0]!.id })).map((item) => item.id)).not.toContain(plan.id);
    expect((await listFeedbackPlans({ date: sessions[0]!.date })).map((item) => item.id)).not.toContain(plan.id);

    await prisma.feedbackPlanItem.update({ where: { id: plan.items[0]!.id }, data: { status: "needs_review" } });
    const task = await createTeacherTask({ planItemId: plan.items[0]!.id, action: "下次课复查阶段问题", dueType: "session" });
    expect(task.dueSessionId).toBe(sessions[3]!.id);
  });

  it("allows an inactive student to be explicitly included with historical evidence", async () => {
    const semester = await prisma.semester.create({ data: { name: `${semesterName}-INACTIVE`, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: `${classCode}-INACTIVE`, name: "停读学生测试班" } });
    const student = await prisma.student.create({ data: { name: "停读测试学生", studentId: `${studentNumber}-INACTIVE`, gender: "男", enrollments: { create: { semesterId: semester.id, classId: classRecord.id, rosterStatus: "INACTIVE" } } } });
    const session = await prisma.classSession.create({ data: { code: `${sessionCode}-INACTIVE`, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    const event = await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "历史范围内的已确认记录", rawText: "合成测试" } });

    const plan = await createFeedbackPlan({ type: "course_end", outputRequirement: "测试阶段范围", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeStartSessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    const evidence = JSON.parse(plan.items[0]!.evidenceSnapshot) as { sourceRefs: Array<{ id: string }> };
    expect(plan.items[0]?.student).toMatchObject({ id: student.id });
    expect(evidence.sourceRefs.some((ref) => ref.id === event.id)).toBe(true);
  });

  it("removes a managed attachment without leaving a database row or private file", async () => {
    const semester = await prisma.semester.create({ data: { name: `${semesterName}-ATTACHMENT`, startDate: "2099-01-01", endDate: "2099-12-31" } });
    const classRecord = await prisma.class.create({ data: { semesterId: semester.id, code: `${classCode}-ATTACHMENT`, name: "附件测试班" } });
    const student = await prisma.student.create({ data: { name: "附件测试学生", studentId: `${studentNumber}-ATTACHMENT`, gender: "女", enrollments: { create: { semesterId: semester.id, classId: classRecord.id } } } });
    const session = await prisma.classSession.create({ data: { code: `${sessionCode}-ATTACHMENT`, semesterId: semester.id, semesterNumber: 1, date: "2099-01-01", classId: classRecord.id } });
    await prisma.event.create({ data: { studentId: student.id, sessionId: session.id, type: "课堂表现", description: "附件测试记录", rawText: "合成测试" } });
    const plan = await createFeedbackPlan({ type: "event_micro", outputRequirement: "测试事件反馈", semesterId: semester.id, classId: classRecord.id, sessionId: session.id, rangeEndSessionId: session.id, studentIds: [student.id] });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "student-track-feedback-attachment-test-"));
    attachmentRoots.push(root);
    process.env.STUDENT_TRACK_FEEDBACK_ATTACHMENTS_ROOT = root;
    const attachment = await addFeedbackAttachment({ planId: plan.id, planItemId: plan.items[0]!.id, fileName: "test-note.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("synthetic attachment") });
    const storedPath = path.join(root, plan.id, path.basename(attachment.relativeLocator));
    await expect(fs.stat(storedPath)).resolves.toMatchObject({ size: 20 });

    await removeFeedbackAttachment({ planId: plan.id, attachmentId: attachment.id });
    await expect(fs.stat(storedPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await prisma.feedbackAttachment.findUnique({ where: { id: attachment.id } })).toBeNull();
  });
});

it("freezes 27 synthetic feedback items and approves only unchanged revisions exactly once",async()=>{
  const {freezePersistedApprovalBatch,decideApprovalBatch,executeApprovedBatch}=await import("@/services/evaluation/formal-approval-service");
  const {plan}=await createQueueControlPlan(27);
  const teacher={role:"teacher" as const,actorId:"test-teacher"};
  const items=[];
  for(const item of plan.items){
    const {composition}=queueControlComposition(JSON.parse(item.evidenceSnapshot));
    const patched=await patchFeedbackPlanItem(item.id,{composition,finalText:composition.draftFeedback});
    items.push({itemId:item.id,summary:"合成反馈",payload:{itemId:item.id,hash:patched.finalTextHash,revision:patched.itemRevision}});
  }
  const batch=await freezePersistedApprovalBatch(prisma,{batchType:"feedback_approval",title:"合成内部审批",items},teacher);
  const ref={batchId:batch.id,expectedBatchHash:batch.batchHash};
  const action={...ref,actor:{role:"agent" as const,actorId:"test-agent"},executionKey:"test-feedback-"+batch.id};
  await expect(executeApprovedBatch(prisma,action)).rejects.toThrow("尚未获教师批准");
  await decideApprovalBatch(prisma,{...ref,decision:"approve",actor:teacher});
  await prisma.feedbackPlanItem.update({where:{id:items[0]!.itemId},data:{itemRevision:{increment:1}}});
  const result=await executeApprovedBatch(prisma,action);
  expect(result.results.filter(i=>i.status==="invalidated")).toHaveLength(1);
  expect(await prisma.feedbackPlanItem.count({where:{planId:plan.id,status:"approved"}})).toBe(26);
  expect((await executeApprovedBatch(prisma,action)).idempotentReplay).toBe(true);
},60000);
