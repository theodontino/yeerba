import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { ASSISTANT_ROSTER_RAW_TEXT_PREFIX } from "@/lib/classroom-import-source";
import {
  STEP_BRIDGE_RECEIPT_V1,
  STEP_CLASSROOM_PRESET_V1,
  STEP_CLASSROOM_RESULT_V1,
  StepClassroomPresetV1Schema,
  StepClassroomResultV1Schema,
} from "@/lib/contracts/step-direct-bridge";
import { STEP_CLASSROOM_HEADER_V2 } from "@/lib/step-classroom-format";
import {
  STEP_INTERPRETATION_PROMPT_V2,
  STEP_PROMPT_VERSION_V2,
} from "@/services/step-classroom-import-service";
import {
  getNextQueuedStepPreset,
  getStepBridgeInboxSummary,
  getStepBridgeReceipt,
  getStepClassroomPresetPreview,
  markStepPresetDelivered,
  queueStepClassroomPreset,
  receiveStepClassroomResult,
} from "@/services/step-direct-bridge-service";
import { runAgentStepInboxOperation } from "@/services/agent-step-inbox-service";
import { runAgentSessionFactOperation } from "@/services/agent-session-fact-service";
import { processDraftReview } from "@/services/review-service";

let counter = 0;
let fixture: Awaited<ReturnType<typeof createFixture>>;

async function createFixture() {
  counter += 1;
  const suffix = `${Date.now()}-${counter}-${randomUUID().slice(0, 8)}`;
  const semester = await prisma.semester.create({
    data: { name: `STEP 合成学期 ${suffix}`, startDate: "2099-01-01", endDate: "2099-12-31" },
  });
  const klass = await prisma.class.create({
    data: { semesterId: semester.id, code: `BR-${counter}`, name: "STEP 合成班" },
  });
  const students = await Promise.all([
    prisma.student.create({ data: { studentId: `bridge-${suffix}-1`, name: "测试甲", gender: "未知" } }),
    prisma.student.create({ data: { studentId: `bridge-${suffix}-2`, name: "测试乙", gender: "未知" } }),
  ]);
  await prisma.studentClassEnrollment.createMany({
    data: students.map((student) => ({ studentId: student.id, semesterId: semester.id, classId: klass.id })),
  });
  const session = await prisma.classSession.create({
    data: {
      code: `209912${String(counter).padStart(4, "0")}`,
      semesterId: semester.id,
      semesterNumber: counter,
      lessonNumber: counter,
      date: "2099-12-01",
      classId: klass.id,
    },
  });
  return { semester, klass, students, session };
}

function classroomExport(stepSessionId: string, observation = "掌握充分", includeCoordinates = false) {
  const payload = {
    class: { code: fixture.klass.code, name: fixture.klass.name },
    stepSessionId,
    title: "STEP 合成课堂",
    startedAt: "2099-12-01T09:00:00+08:00",
    completedAt: "2099-12-01T10:00:00+08:00",
    knowledgePointCount: 1,
    students: fixture.students.map((student, index) => ({
      studentId: student.studentId,
      name: student.name,
      present: index === 0,
      scores: { A: 4, B: 3, C: 2 },
      observations: [{
        knowledgePointID: "00000000-0000-0000-0000-000000000011",
        knowledgePointNameSnapshot: "物质的量",
        recordScope: "knowledgePoint",
        semanticModelVersion: 1,
        ...(includeCoordinates ? { rawNormalizedPoint: { x: 0.2, y: -0.3 } } : {}),
        legacySemanticAnchor: "fastIndependent",
        legacyFollowUpAction: null,
        recordedAt: "2099-12-01T09:20:00+08:00",
      }],
      notes: index === 0
        ? [{ knowledgePointID: null, knowledgePointNameSnapshot: null, recordScope: "session", text: observation, recordedAt: "2099-12-01T09:30:00+08:00" }]
        : [],
    })),
  };
  return `${STEP_CLASSROOM_HEADER_V2}\nPROMPT_VERSION: ${STEP_PROMPT_VERSION_V2}\n\n=== DATA BEGIN ===\n${JSON.stringify(payload)}\n=== DATA END ===\n=== PROMPT BEGIN ===\n${STEP_INTERPRETATION_PROMPT_V2}\n=== PROMPT END ===`;
}

function resultEnvelope(transferId: string, revision: number, stepSessionId: string, observation?: string) {
  return {
    format: STEP_CLASSROOM_RESULT_V1,
    transferId,
    revision,
    semester: { id: fixture.semester.id, name: fixture.semester.name },
    session: {
      id: fixture.session.id,
      code: fixture.session.code,
      number: fixture.session.semesterNumber,
    },
    class: { id: fixture.klass.id, code: fixture.klass.code, name: fixture.klass.name ?? "" },
    stepSessionId,
    classroomExport: classroomExport(stepSessionId, observation),
  };
}

beforeEach(async () => {
  fixture = await createFixture();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await prisma.stepBridgeTransfer.deleteMany({ where: { sessionId: fixture.session.id } });
  await prisma.draftRecord.deleteMany({ where: { sessionCode: fixture.session.code } });
  await prisma.classSession.delete({ where: { id: fixture.session.id } });
  await prisma.studentClassEnrollment.deleteMany({ where: { semesterId: fixture.semester.id } });
  await prisma.class.delete({ where: { id: fixture.klass.id } });
  await prisma.semester.delete({ where: { id: fixture.semester.id } });
  await prisma.student.deleteMany({ where: { id: { in: fixture.students.map((student) => student.id) } } });
});

describe("STEP direct bridge contracts", () => {
  it("keeps the preset/result envelope small and rejects extra outer fields", async () => {
    const queued = await queueStepClassroomPreset(fixture.session.id);
    expect(queued.preset).toMatchObject({ format: STEP_CLASSROOM_PRESET_V1, revision: 1 });
    expect(() => StepClassroomPresetV1Schema.parse({ ...queued.preset, deviceName: "不应传输" })).toThrow();
    expect(() => StepClassroomResultV1Schema.parse({ ...resultEnvelope(randomUUID(), 1, randomUUID()), x: 0.1 })).toThrow();
  });
});

describe("STEP direct bridge service", () => {
  it("routes by stable lesson number after timeline reorder and excludes checkpoints", async () => {
    await prisma.classSession.update({ where: { id: fixture.session.id }, data: { semesterNumber: 99 } });
    expect((await getStepClassroomPresetPreview(fixture.session.id)).session.number).toBe(fixture.session.lessonNumber);
    const receipt = await receiveStepClassroomResult(resultEnvelope(randomUUID(), 1, randomUUID()));
    expect(receipt.status).toBe("committed");
    await prisma.classSession.update({ where: { id: fixture.session.id }, data: { type: "CHECKPOINT", lessonNumber: null } });
    await expect(getStepClassroomPresetPreview(fixture.session.id)).rejects.toThrow("正常课");
  });
  it("previews, queues and confirms one real session preset", async () => {
    const preview = await getStepClassroomPresetPreview(fixture.session.id);
    expect(preview).toMatchObject({
      semester: { id: fixture.semester.id, name: fixture.semester.name },
      session: {
        id: fixture.session.id,
        code: fixture.session.code,
        number: fixture.session.semesterNumber,
      },
      class: { id: fixture.klass.id, code: fixture.klass.code },
    });
    expect(preview.students.map((student) => student.name)).toEqual(["测试甲", "测试乙"]);

    const queued = await queueStepClassroomPreset(fixture.session.id);
    const replayedQueue = await queueStepClassroomPreset(fixture.session.id);
    expect(replayedQueue).toEqual(queued);
    await expect(prisma.stepBridgeTransfer.count({
      where: { direction: "to_step", sessionId: fixture.session.id },
    })).resolves.toBe(1);
    await prisma.studentClassEnrollment.updateMany({
      where: { semesterId: fixture.semester.id, classId: fixture.klass.id },
      data: { rosterStatus: "INACTIVE" },
    });
    await expect(queueStepClassroomPreset(fixture.session.id)).resolves.toEqual(queued);
    await prisma.studentClassEnrollment.updateMany({
      where: { semesterId: fixture.semester.id, classId: fixture.klass.id },
      data: { rosterStatus: "ACTIVE" },
    });
    await prisma.student.update({
      where: { id: fixture.students[0]!.id },
      data: { name: "排队后改名" },
    });
    const next = await getNextQueuedStepPreset();
    expect(next?.transfer.id).toBe(queued.transfer.id);
    expect(next?.preset.students).toHaveLength(2);
    expect(next?.preset).toEqual(queued.preset);

    const delivered = await markStepPresetDelivered({
      transferId: queued.transfer.transferId,
      revision: queued.transfer.revision,
      pairId: "synthetic-pair",
    });
    expect(delivered).toMatchObject({ status: "sent", resultCode: "received_by_step" });
    expect(await getNextQueuedStepPreset()).toBeNull();

    const revised = await queueStepClassroomPreset(fixture.session.id);
    expect(revised.transfer).toMatchObject({
      transferId: queued.transfer.transferId,
      revision: 2,
      status: "pending_send",
    });
    expect(revised.preset).toMatchObject({
      transferId: queued.transfer.transferId,
      revision: 2,
    });
  });

  it("archives final attendance, one event per observation/note and complete scores, replaying without review", async () => {
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    const { id: sessionId } = fixture.session;
    const first = await receiveStepClassroomResult(input);
    expect(first).toEqual({ format: STEP_BRIDGE_RECEIPT_V1, transferId: input.transferId,
      revision: 1, status: "committed", studentCount: 2 });
    expect(await receiveStepClassroomResult(input)).toEqual(first);
    const transfer = await prisma.stepBridgeTransfer.findFirstOrThrow({ where: { sessionId }, include: { draft: true } });
    expect(transfer.draft?.status).toBe("archived");
    expect(transfer.committedAt).not.toBeNull();
    expect(transfer.draft?.rawText).not.toContain("rawNormalizedPoint");
    expect(await prisma.stepBridgeTransfer.count({ where: { sessionId } })).toBe(1);
    expect((await getStepBridgeInboxSummary()).pendingCount).toBe(0);
    expect(await getStepBridgeReceipt(input.transferId, 1)).toMatchObject({ status: "committed" });
    expect(await prisma.attendance.findMany({ where: { sessionId } })).toEqual(expect.arrayContaining(
      fixture.students.map((s, i) => expect.objectContaining({ studentId: s.id, present: i === 0 }))));
    const metrics = await prisma.sessionMetric.findMany({ where: { sessionId } });
    expect(metrics).toHaveLength(2);
    expect(metrics[0]).toMatchObject({ scoreA: 4, scoreB: 3, scoreC: 2, operator: "teacher" });
    const events = await prisma.event.findMany({ where: { sessionId } });
    expect(events).toHaveLength(3);
    expect(events.every((e) => !e.description.includes("待教师复核") && e.rawText === e.description)).toBe(true);
    expect(events.filter((e) => e.description.includes("掌握充分"))).toHaveLength(1);
    const conflict = await receiveStepClassroomResult(resultEnvelope(input.transferId, 1, input.stepSessionId, "改动备注"));
    expect(conflict.resultCode).toBe("revision_conflict");
    expect(await prisma.event.count({ where: { sessionId } })).toBe(3);
  });

  it("reads back just the device facts, leaving analysis and missing scores alone", async () => {
    const { id: sessionId, code: sessionCode } = fixture.session;
    const transcript = await prisma.draftRecord.create({ data: {
      kind: "classroom_transcript", rawText: "合成转写", parsedResult: JSON.stringify({ studentEvents: [{ text: "候选" }] }), sessionCode,
    } });
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    input.classroomExport = input.classroomExport.replaceAll('"A":4,"B":3,"C":2', '"A":null,"B":null,"C":null');
    expect(await receiveStepClassroomResult(input)).toMatchObject({ status: "committed" });
    const result = await runAgentStepInboxOperation({ operation: "get_step_session_bundle", sessionId });
    expect(result.next).toContain("list_session_facts");
    expect(result.next).not.toContain("get_draft");
    expect(result.resource).toMatchObject({ bundle: { events: expect.arrayContaining([
      expect.objectContaining({ description: expect.stringContaining("掌握充分") }),
    ]) } });
    const attendance = await runAgentSessionFactOperation({ operation: "list_session_facts", kind: "attendance", sessionId });
    expect(attendance.resource).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ present: true }), expect.objectContaining({ present: false }),
    ]) });
    expect(await prisma.sessionMetric.count({ where: { sessionId } })).toBe(0);
    expect(await prisma.event.count({ where: { sessionId, description: { contains: "候选" } } })).toBe(0);
    expect(await prisma.draftRecord.findUnique({ where: { id: transcript.id } })).toEqual(transcript);
  });

  it("keeps a legacy pending receipt on replay and protects teacher edits on replacement", async () => {
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    const { id: sessionId, code: sessionCode } = fixture.session;
    const { parseStepClassroomEnvelope } = await import("@/services/step-classroom-import-service");
    const old = await prisma.draftRecord.create({ data: { sessionCode,
      rawText: parseStepClassroomEnvelope(input.classroomExport).dataText, parsedResult: "{}" } });
    await prisma.stepBridgeTransfer.create({ data: {
      sessionId, draftId: old.id, stepSessionId: input.stepSessionId, transferId: input.transferId,
      studentCount: 2, revision: 1, direction: "from_step", status: "received_pending_action",
    } });
    expect(await receiveStepClassroomResult(input)).toMatchObject({ status: "received_pending_action" });
    expect(await prisma.attendance.count({ where: { sessionId } })).toBe(0);
    expect(await prisma.draftRecord.findUnique({ where: { id: old.id } })).toEqual(old);
    await receiveStepClassroomResult({ ...input, revision: 2 });
    await prisma.event.updateMany({ where: { sessionId, description: { contains: "掌握充分" } }, data: { description: "教师已订正" } });
    expect(await receiveStepClassroomResult({ ...input, revision: 3 })).toMatchObject({ status: "needs_attention", resultCode: "protected_step_events" });
    expect(await prisma.event.count({ where: { sessionId, description: "教师已订正" } })).toBe(1);
  });

  it.each(["confirm", "reject"] as const)("only reviews conflicting fields and retains the rest on %s", async (action) => {
    const { id: sessionId, date } = fixture.session;
    const studentId = fixture.students[0].id;
    await prisma.attendance.create({ data: { sessionId, studentId, present: false } });
    await prisma.sessionMetric.create({ data: { sessionId, studentId, date, scoreA: 0, operator: "teacher" } });
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    const first = await receiveStepClassroomResult(input);
    expect(first).toMatchObject({ status: "received_pending_action", resultCode: "step_fact_conflicts" });
    expect(await receiveStepClassroomResult(input)).toEqual(first);
    const draft = await prisma.draftRecord.findFirstOrThrow({ where: { sessionCode: fixture.session.code } });
    const pending = JSON.parse(draft.parsedResult).students;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ present: true, scores: { A: 4, B: null, C: null }, events: [] });
    const where = { sessionId, studentId };
    expect(await prisma.sessionMetric.findFirst({ where })).toMatchObject({ scoreA: 0, scoreB: 3, scoreC: 2 });
    expect(await prisma.attendance.findFirst({ where })).toMatchObject({ present: false });
    expect(await prisma.attendance.count({ where: { sessionId } })).toBe(2);
    expect(await prisma.event.count({ where: { sessionId } })).toBe(3);
    const edits = JSON.parse(draft.parsedResult);
    edits.students[0].scores.B = 0;
    await expect(processDraftReview({ draftId: draft.id, action: "confirm", edits })).rejects.toThrow("冲突范围");
    await processDraftReview({ draftId: draft.id, action });
    expect(await prisma.sessionMetric.findFirst({ where })).toMatchObject({ scoreA: action === "confirm" ? 4 : 0, scoreB: 3, scoreC: 2 });
    expect(await prisma.attendance.findFirst({ where })).toMatchObject({ present: action === "confirm" });
    expect(await prisma.event.count({ where: { sessionId } })).toBe(3);
    expect(await receiveStepClassroomResult(input)).toMatchObject({ status: "committed" });
  });

  it("does not overwrite a later teacher correction or apply disabled dimensions", async () => {
    const { id: sessionId, date } = fixture.session;
    const studentId = fixture.students[0].id;
    await prisma.classSession.update({ where: { id: sessionId }, data: { disabledMetrics: '["C","D"]' } });
    const metric = await prisma.sessionMetric.create({ data: { sessionId, studentId, date, scoreA: 2, operator: "teacher" } });
    await receiveStepClassroomResult(resultEnvelope(randomUUID(), 1, randomUUID()));
    const draft = await prisma.draftRecord.findFirstOrThrow({ where: { sessionCode: fixture.session.code } });
    await prisma.sessionMetric.update({ where: { id: metric.id }, data: { scoreA: 1 } });
    await expect(processDraftReview({ draftId: draft.id, action: "confirm" })).rejects.toThrow("变动");
    expect(await prisma.sessionMetric.findUnique({ where: { id: metric.id } })).toMatchObject({ scoreA: 1, scoreB: 3, scoreC: null });
    expect(await prisma.attendance.count({ where: { sessionId } })).toBe(0);
  });

  it("restores STEP scores and attendance when a pending assistant draft is rejected first", async () => {
    const assistantDraft = await prisma.draftRecord.create({
      data: {
        rawText: `${ASSISTANT_ROSTER_RAW_TEXT_PREFIX}合成助教表`,
        sessionCode: fixture.session.code,
        parsedResult: JSON.stringify({ students: [], alert_suggestion: "" }),
      },
    });
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    await receiveStepClassroomResult(input);
    const transfer = await prisma.stepBridgeTransfer.findUniqueOrThrow({
      where: {
        direction_transferId_revision: {
          direction: "from_step",
          transferId: input.transferId,
          revision: input.revision,
        },
      },
    });
    const stepDraft = await prisma.draftRecord.findUniqueOrThrow({ where: { id: transfer.draftId! } });
    expect(JSON.parse(stepDraft.parsedResult).students[0]).toMatchObject({
      scores: { A: 4, B: 3, C: 2 },
      present: true,
    });

    await processDraftReview({ draftId: assistantDraft.id, action: "reject" });
    await processDraftReview({
      draftId: stepDraft.id,
      action: "confirm",
      semesterId: fixture.semester.id,
    });

    await expect(prisma.sessionMetric.findUnique({
      where: {
        studentId_sessionId: {
          studentId: fixture.students[0]!.id,
          sessionId: fixture.session.id,
        },
      },
    })).resolves.toMatchObject({ scoreA: 4, scoreB: 3, scoreC: 2 });
    await expect(prisma.attendance.findUnique({
      where: {
        sessionId_studentId: {
          sessionId: fixture.session.id,
          studentId: fixture.students[0]!.id,
        },
      },
    })).resolves.toMatchObject({ present: true });
  });

  it("replays the same accepted revision even if the class session number changes later", async () => {
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    const first = await receiveStepClassroomResult(input);
    await prisma.classSession.update({
      where: { id: fixture.session.id },
      data: { semesterNumber: fixture.session.semesterNumber + 10 },
    });

    await expect(receiveStepClassroomResult(input)).resolves.toEqual(first);
    await expect(prisma.stepBridgeTransfer.count({
      where: { direction: "from_step", transferId: input.transferId, revision: input.revision },
    })).resolves.toBe(1);
  });

  it("rejects gesture coordinates on the nearby direct path", async () => {
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    input.classroomExport = classroomExport(input.stepSessionId, "坐标不应离开 STEP", true);

    await expect(receiveStepClassroomResult(input)).rejects.toThrow("不能包含坐标");
    await expect(prisma.stepBridgeTransfer.count({ where: { sessionId: fixture.session.id } })).resolves.toBe(0);
    await expect(prisma.draftRecord.count({ where: { sessionCode: fixture.session.code } })).resolves.toBe(0);
  });

  it("supersedes an unconfirmed older revision and refuses a late revision", async () => {
    const transferId = randomUUID();
    const stepSessionId = randomUUID();
    for (const revision of [1, 2]) {
      const packet = resultEnvelope(transferId, revision, stepSessionId);
      packet.classroomExport = packet.classroomExport.replace("2099-12-01T09", "2099-11-30T09");
      await expect(receiveStepClassroomResult(packet)).resolves.toMatchObject({ resultCode: "check_session_time" });
    }
    expect(await prisma.event.count({ where: { sessionId: fixture.session.id } })).toBe(0);

    const revisions = await prisma.stepBridgeTransfer.findMany({
      where: { direction: "from_step", transferId },
      orderBy: { revision: "asc" },
      include: { draft: true },
    });
    expect(revisions).toHaveLength(2);
    expect(revisions[0]).toMatchObject({ status: "needs_attention", resultCode: "superseded_by_new_revision" });
    expect(revisions[0]?.draft?.status).toBe("superseded");
    expect(revisions[1]).toMatchObject({ status: "received_pending_action" });
    expect(revisions[1]?.draft).toMatchObject({ status: "pending", kind: "replacement", supersedesDraftId: revisions[0]?.draftId });

    const stale = await receiveStepClassroomResult(resultEnvelope(randomUUID(), 1, stepSessionId, "迟到版本"));
    expect(stale).toMatchObject({ status: "needs_attention", resultCode: "stale_revision" });
  });

  it("replaces only events contributed by the same STEP classroom after an earlier revision was archived", async () => {
    const transferId = randomUUID();
    const stepSessionId = randomUUID();
    await receiveStepClassroomResult(resultEnvelope(transferId, 1, stepSessionId, "第一版"));
    await prisma.event.create({
      data: {
        studentId: fixture.students[0]!.id,
        sessionId: fixture.session.id,
        type: "课堂表现",
        description: "教师人工保留事件",
        rawText: "固定合成数据",
      },
    });

    await receiveStepClassroomResult(resultEnvelope(transferId, 2, stepSessionId, "第二版"));
    const events = await prisma.event.findMany({ where: { sessionId: fixture.session.id } });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ description: "教师人工保留事件", stepBridgeSessionId: null }),
    ]));
    const bridgeEvents = events.filter((event) => event.stepBridgeSessionId === stepSessionId);
    expect(bridgeEvents.length).toBeGreaterThan(0);
    expect(bridgeEvents.find((e) => e.description.includes("第二版"))?.stepBridgeRevision).toBe(2);
    expect(bridgeEvents.some((event) => event.description.includes("第一版"))).toBe(false);
    expect(bridgeEvents.some((event) => event.description.includes("第二版"))).toBe(true);
  });

  it("does not create a draft when the stable class binding is wrong", async () => {
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    input.class.id = "another-class";
    await expect(receiveStepClassroomResult(input)).rejects.toMatchObject({ status: 409 });
    await expect(prisma.stepBridgeTransfer.count({ where: { sessionId: fixture.session.id } })).resolves.toBe(0);
    await expect(prisma.draftRecord.count({ where: { sessionCode: fixture.session.code } })).resolves.toBe(0);
  });

  it("resolves the target by semester, class and shared session number", async () => {
    const input = resultEnvelope(randomUUID(), 1, randomUUID());
    input.session.number += 1;

    await expect(receiveStepClassroomResult(input)).rejects.toThrow(`找不到稳定授课编号 #${input.session.number}`);
    await expect(prisma.stepBridgeTransfer.count({ where: { sessionId: fixture.session.id } })).resolves.toBe(0);
    await expect(prisma.draftRecord.count({ where: { sessionCode: fixture.session.code } })).resolves.toBe(0);
  });

  it("does not bind one ST session to two different STEP classrooms", async () => {
    const first = resultEnvelope(randomUUID(), 1, randomUUID(), "第一间 STEP 课堂");
    await expect(receiveStepClassroomResult(first)).resolves.toMatchObject({
      status: "committed",
    });

    const second = resultEnvelope(randomUUID(), 1, randomUUID(), "重复建立的 STEP 课堂");
    await expect(receiveStepClassroomResult(second)).resolves.toMatchObject({
      status: "needs_attention",
      resultCode: "session_bound_to_another_step_classroom",
    });
    await expect(prisma.draftRecord.count({
      where: { sessionCode: fixture.session.code },
    })).resolves.toBe(1);
  });
});
