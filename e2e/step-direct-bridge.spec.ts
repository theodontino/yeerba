import { STEP_INTERPRETATION_PROMPT_V2, STEP_PROMPT_VERSION_V2 } from "../src/lib/step-classroom-format";
import { expect, test } from "@playwright/test";
import { COURSE_CYCLE_FIXTURE } from "../scripts/course-cycle-test-fixture-data";

const fixture = COURSE_CYCLE_FIXTURE;
const lesson = fixture.lessons[4];
const session = lesson.sessions[0];

test.describe("STEP nearby direct bridge", () => {
  test.skip(
    process.env.E2E_FIXTURE_PROFILE !== "course-cycle",
    "使用固定合成课程周期验证真实课次发送",
  );

  test("Full system center exposes the explicit local bridge boundary", async ({ page }) => {
    await page.goto("/system/integrations");

    await expect(page.getByRole("heading", { name: "STEP 直连" })).toBeVisible();
    await expect(page.getByText(/macOS Full 与 iPhone STEP/)).toBeVisible();
    await expect(page.getByText("直连宿主没有运行。", { exact: false })).toBeVisible();
    await expect(page.getByText(/不会经过云端，也不会后台同步/)).toBeVisible();
    await expect(page.getByText(/Android 通过 STEP V1\/V2 文件导入/)).toBeVisible();
    await expect(page.getByText(/课次录音进入叶儿粑建档和处理/)).toBeVisible();
    await expect(page.getByText(/学生照片可在 STEP 与叶儿粑间增量交换/)).toBeVisible();
  });

  test("queues one real class session with its shared session number", async ({ page, request }) => {
    const previewResponse = await request.get(
      `/api/step-bridge/sessions/${session.id}/preset`,
    );
    expect(previewResponse.ok()).toBeTruthy();
    expect(await previewResponse.json()).toMatchObject({
      semester: { id: fixture.semester.id },
      session: {
        id: session.id,
        code: session.code,
        number: session.semesterNumber,
      },
      class: {
        id: fixture.classes[0].id,
        code: fixture.classes[0].code,
      },
    });

    await page.goto(`/semesters/${fixture.semester.id}`);
    const sessionSection = page.locator("section.ui-section", {
      has: page.getByRole("heading", { name: "课次列表" }),
    });
    const row = sessionSection.locator("tr", { hasText: session.code });
    await expect(row).toContainText(fixture.classes[0].name);
    await expect(row).toContainText(`授课 #${session.semesterNumber}`);
    await row.getByRole("button", { name: "发送到 STEP" }).click();

    const dialog = page.getByRole("dialog", { name: "发送课次到 STEP" });
    await expect(dialog).toContainText(
      `${fixture.classes[0].name} · 稳定授课编号 #${session.semesterNumber}`,
    );
    await expect(dialog).toContainText("回传后课堂记录直接归档，冲突项单独核对");

    const queuedResponse = page.waitForResponse((response) =>
      response.url().endsWith(`/api/step-bridge/sessions/${session.id}/preset`)
        && response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "确认发送到 STEP" }).click();
    expect((await queuedResponse).status()).toBe(201);
    await expect(dialog).toContainText("已进入发送队列");
  });
});

test("STEP archives observations and offers only conflicts in the inbox", async ({ page, request }) => {
  test.skip(process.env.E2E_FIXTURE_PROFILE !== "course-cycle", "使用合成课程周期");
  test.setTimeout(100_000);
  const { name, studentId } = fixture.students[0];
  const klass = fixture.classes[0];
  const stepSessionId = "test-step-direct-inbox";
  const startedAt = lesson.date + "T09:00:00+08:00";
  async function send(revision: number, present: boolean) {
    const payload = {
      class: { code: klass.code, name: klass.name }, stepSessionId, title: lesson.topic, startedAt,
      completedAt: lesson.date + "T10:00:00+08:00", knowledgePointCount: 1,
      students: [{ name, studentId, present, scores: { A: null, B: null, C: null },
        observations: [], notes: [{ recordScope: "session", text: "合成课堂备注", recordedAt: startedAt }] }],
    };
    const response = await request.post("/api/step-bridge/host/results", {
      headers: { "x-student-track-step-bridge-token": process.env.STUDENT_TRACK_STEP_BRIDGE_TOKEN! },
      data: {
        format: "step.student-track-classroom-result.v1", transferId: "test-step-inbox", revision, stepSessionId,
        session: { id: session.id, code: session.code, number: session.semesterNumber },
        semester: { id: fixture.semester.id, name: fixture.semester.name },
        class: { id: klass.id, code: klass.code, name: klass.name },
        classroomExport: `STEP_CLASSROOM_EXPORT_V2\nPROMPT_VERSION: ${STEP_PROMPT_VERSION_V2}\n\n=== DATA BEGIN ===\n${JSON.stringify(payload)}\n=== DATA END ===\n=== PROMPT BEGIN ===\n${STEP_INTERPRETATION_PROMPT_V2}\n=== PROMPT END ===`,
      },
    });
    return response.json();
  }
  expect(await send(1, true)).toMatchObject({ status: "committed" });
  await page.goto("/step-inbox");
  await expect(page.getByText("已入库 · 1 人")).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "展开详情" }).first().click();
  await expect(page.getByText(/合成课堂备注/)).toHaveCount(1);
  expect(await send(2, false)).toMatchObject({ status: "received_pending_action" });
  await page.reload();
  await page.getByRole("link", { name: "核对冲突项" }).click();
  await expect(page.getByText(/考勤 到课 → 缺勤/)).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "全部保留原值" }).click();
  await expect(page.getByText("已保留原值，其余 STEP 记录不受影响。", { exact: true })).toBeVisible();
  expect(await send(2, false)).toMatchObject({ status: "committed", resultCode: "kept_existing" });
  await page.goto("/step-inbox");
  await expect(page.getByText("已入库 · 1 人")).toBeVisible();
  await expect(page.getByRole("link", { name: "核对冲突项" })).toHaveCount(0);
});
