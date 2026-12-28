import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { paperTrace } from "@/services/paper-trace";

const dirs: string[] = [];
afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("录卷指标区分交错任务、长文本重复与生成结束，不保留题面或模型正文", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "trace-"));
  dirs.push(root);
  const t = paperTrace("sensitive-material", root)!;
  const event = (id: string, body: object) =>
    t.message({ type: "stream_event", parent_tool_use_id: id, event: body });
  for (const n of [1, 2]) {
    t.message({
      type: "assistant",
      message: {
        id: "parent",
        content: [
          { id: "child" + n, type: "tool_use", name: "Agent", input: { prompt: "负责第" + n + "题 sensitive" } },
        ],
      },
    });
    event("child" + n, { type: "message_start", message: { id: "request" + n, usage: { input_tokens: 2000 } } });
  }
  event("child1", { type: "content_block_delta", delta: { text: "sensitive".repeat(700) } });
  event("child2", { type: "content_block_delta", delta: { partial_json: "sensitive" } });
  event("child1", {
    type: "message_delta",
    delta: { stop_reason: "max_tokens" },
    usage: { output_tokens: 32000 },
  });
  event("child1", { type: "message_stop" });
  t.receipt("draft", { no: 2, stem: "sensitive" }, false, 9);
  t.message({
    type: "assistant",
    parent_tool_use_id: "childWithoutStreaming",
    message: { id: "sub", usage: { output_tokens: 0 }, content: [{ type: "text", text: "sensitive".repeat(40) }] },
  });
  t.message({
    type: "system",
    subtype: "task_notification",
    tool_use_id: "child2",
    usage: { total_tokens: 3456, duration_ms: 12000 },
    summary: "sensitive",
  });
  t.close("incomplete");
  const directory = path.join(root, "录卷", "运行记录");
  await expect.poll(() => readdirSync(directory).length).toBe(1);
  const read = () => readFileSync(path.join(directory, readdirSync(directory)[0]), "utf8");
  await expect.poll(read).toContain('"close"');
  expect(read()).not.toContain("sensitive");
  const rows = read()
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const ends = rows.filter((r) => r.event === "end");
  expect(ends).toHaveLength(1);
  expect(rows.find((r) => r.event === "reader")).toMatchObject({ total: 3456, ms: 12000 });
  expect(rows.find((r) => r.event === "block").repeat48).toBeGreaterThan(0);
  expect(ends[0]).toMatchObject({ task: rows[1].call, output: 32000, reason: "max_tokens" });
  expect(ends[0].longestRepeat).toBeGreaterThan(6000);
  expect(rows.find((r) => r.event === "unfinished")).toMatchObject({ task: rows[3].call, chars: 9, repeat48: 0 });
  expect(rows.find((r) => r.event === "receipt")).toMatchObject({ no: "2", ok: false });
  expect(paperTrace("test", path.join(directory, readdirSync(directory)[0]))).toBeUndefined();
});

it("总编重复查询时只返进度，仍能随时取完整原稿，修改和重开后第一次自动返回全文", async () => {
  const { paperDesk } = await import("@/services/paper-desk");
  const make = () =>
    paperDesk(
      {
        version: 1,
        pages: [],
        questions: [],
        needsManualRegion: false,
        manualRegionReason: null,
        pageRasterAssetIds: [],
        embeddedImageAssetMap: {},
      },
      undefined,
      undefined,
      new Map(),
      async () => {
        writes++;
      },
      () => {},
    );
  let writes = 0;
  const desk = make();
  async function read(args: object, ctx = desk) {
    const out = await ctx.call("review", args);
    const item = out.content[0];
    if (!("text" in item)) throw Error("expected review");
    return JSON.parse(item.text);
  }
  const first = await read({ expected: [1, 2] });
  expect(first.questions).toEqual([]);
  expect(await read({ expected: [1, 2] })).toMatchObject({ unchanged: true, missing: ["1", "2"] });
  expect(writes).toBe(1);
  expect(await read({ full: true })).toEqual(first);
  expect(await read({ expected: [1, 2, 3] })).toMatchObject({ expected: ["1", "2", "3"], questions: [] });
  expect(writes).toBe(2);
  expect(await read({}, make())).toMatchObject({ questions: [] });
});

it("等待时交回即唤醒，重复查询有心跳，结束后无残留计时器", async () => {
  const { readerProgress } = await import("@/services/reader-progress");
  const { vi } = await import("vitest");
  vi.useFakeTimers();
  try {
    const queue = readerProgress();
    const wake = vi.fn();
    expect(queue.defer(wake)).toBe(false);
    queue.started("a");
    expect(queue.defer(wake)).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(wake).not.toHaveBeenCalled();
    queue.changed();
    expect(wake).toHaveBeenCalledTimes(1);
    queue.defer(wake);
    vi.advanceTimersByTime(20000);
    expect(wake).toHaveBeenCalledTimes(2);
    queue.defer(wake);
    queue.finished("a");
    expect(wake).toHaveBeenCalledTimes(3);
    expect(queue.defer(wake)).toBe(false);
    queue.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
