import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";

type Dict = Record<string, unknown>;
function obj(x: unknown): Dict {
  return x && typeof x === "object" ? (x as Dict) : {};
}
const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const key = (v: unknown) =>
  typeof v === "string"
    ? createHash("sha256").update(v).digest("hex").slice(0, 16)
    : undefined;
const no = (v: unknown) =>
  /^(?:第\d+处·)?\d{1,5}$/.test(String(v)) ? String(v) : undefined;
const tools = [
  "Agent",
  "catalog",
  "paper",
  "key",
  "draft",
  "preview",
  "review",
  "deliver",
];
const tool = (v: unknown) =>
  tools.find((t) => v === t || v === "mcp__sheet__" + t);
function scope(x: unknown) {
  const o = obj(x);
  return {
    no: no(o.no),
    page: num(o.page),
    revision: !!o.revision,
    numbers: Array.isArray(o.items)
      ? o.items.map((i) => no(obj(i).no)).filter(Boolean)
      : undefined,
  };
}

// Streaming aggregate only. A repeated span is a signal, never a stop condition.
// Keep the rolling window in RAM and never write model or document text.
class Meter {
  start = Date.now();
  chars = 0;
  repeated = 0;
  longest = 0;
  streak = 0;
  last = 0;
  private tail = "";
  private window = new Map<string, number>();
  add(s: string) {
    const t = this.tail + s;
    for (let i = this.tail.length; i < t.length; i++) {
      this.chars++;
      if (i < 47) continue;
      const span = t.slice(i - 47, i + 1);
      if (this.window.has(span)) {
        this.repeated++;
        this.longest = Math.max(this.longest, ++this.streak);
        this.window.delete(span);
      } else this.streak = 0;
      this.window.set(span, 1);
      if (this.window.size > 4096)
        this.window.delete(this.window.keys().next().value!);
    }
    this.tail = t.slice(-47);
  }
  stats() {
    return {
      ms: Date.now() - this.start,
      chars: this.chars,
      repeat48: this.repeated,
      longestRepeat: this.longest,
    };
  }
}

export function paperTrace(
  materialId?: string,
  root = process.env.STUDENT_TRACK_RUNTIME_ROOT,
) {
  if (!root || !materialId) return;
  try {
    const dir = path.join(root, "录卷", "运行记录");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const run = randomUUID(),
      start = Date.now();
    const file = createWriteStream(
      path.join(dir, start + "-" + run + ".jsonl"),
      { flags: "wx", mode: 0o600 },
    );
    let failed = false;
    file.on("error", () => {
      failed = true;
    });
    function log(event: string, fields: Dict = {}) {
      if (!failed && !file.destroyed)
        file.write(JSON.stringify({ at: Date.now(), event, ...fields }) + "\n");
    }
    const active = new Map<
      string,
      { id: string; meter: Meter; input?: number; output?: number }
    >();
    const childIds = new Map<string, string>();
    const ended = new Set<string>(),
      calls = new Set<string>();
    function message(raw: unknown) {
      try {
        const m = obj(raw),
          task = key(m.parent_tool_use_id) ?? "main";
        const e = obj(m.event),
          part = obj(e.delta);
        const msg = obj(m.type === "stream_event" ? e.message : m.message);
        const usage = obj(e.usage ?? msg.usage);
        const id = key(msg.id) ?? active.get(task)?.id;
        // CLI readers may only emit completed blocks and task notifications.
        // Never interpret an unavailable token count as a zero-cost reader.
        if (
          m.type === "system" &&
          ["task_started", "task_progress", "task_notification"].includes(
            String(m.subtype),
          )
        ) {
          const childId = key(m.task_id);
          const child =
            key(m.tool_use_id) ?? (childId ? childIds.get(childId) : undefined);
          if (child && childId) childIds.set(childId, child);
          const stats = obj(m.usage);
          log("reader", {
            task: child,
            childId,
            stage: m.subtype,
            total: num(stats.total_tokens),
            ms: num(stats.duration_ms),
            tools: num(stats.tool_uses),
          });
        }
        if (m.type === "user" && Array.isArray(msg.content)) {
          const result = obj(m.tool_use_result);
          for (const item of msg.content) {
            const b = obj(item);
            if (b.type !== "tool_result") continue;
            const call = key(b.tool_use_id);
            if (call && calls.has(call))
              log("return", {
                task,
                call,
                failed: b.is_error === true,
                ms: num(result.totalDurationMs),
                total: num(result.totalTokens),
                output: num(obj(result.usage).output_tokens) || undefined,
              });
          }
        }
        if (e.type === "message_start" && id) {
          active.set(task, {
            id,
            meter: new Meter(),
            input: num(usage.input_tokens) || undefined,
          });
          log("start", {
            task,
            id,
            input: num(usage.input_tokens) || undefined,
          });
        }
        const curr = active.get(task);
        if (curr && e.type === "content_block_delta") {
          const data = part.text ?? part.thinking ?? part.partial_json;
          if (typeof data === "string") curr.meter.add(data);
          if (curr.meter.chars - curr.meter.last >= 4096) {
            curr.meter.last = curr.meter.chars;
            log("progress", { task, id, ...curr.meter.stats() });
          }
        }
        if (curr && num(usage.output_tokens) != null)
          curr.output = num(usage.output_tokens);
        if (m.type === "assistant" && Array.isArray(msg.content))
          for (const block of msg.content) {
            const b = obj(block),
              name = tool(b.name),
              call = key(b.id);
            if (!name || !call || b.type !== "tool_use" || calls.has(call))
              continue;
            calls.add(call);
            const input = obj(b.input);
            const hint =
              name === "Agent"
                ? String(input.prompt ?? "").match(/第\s*(\d{1,5})\s*题/)?.[1]
                : undefined;
            log("call", { task, id, call, name, hint, ...scope(input) });
          }
        const reason = part.stop_reason ?? msg.stop_reason;
        if (id && !ended.has(id) && (reason || e.type === "message_stop")) {
          ended.add(id);
          log("end", {
            task,
            id,
            reason: [
              "end_turn",
              "tool_use",
              "max_tokens",
              "stop_sequence",
              "refusal",
            ].includes(String(reason))
              ? reason
              : "unknown",
            input: num(usage.input_tokens) || curr?.input || undefined,
            output: num(usage.output_tokens) ?? curr?.output,
            ...curr?.meter.stats(),
          });
          active.delete(task);
        }
        if (
          m.type === "assistant" &&
          id &&
          !curr &&
          task !== "main" &&
          Array.isArray(msg.content)
        ) {
          for (const block of msg.content) {
            const b = obj(block);
            const data = b.thinking ?? b.text;
            if (typeof data !== "string" || !data.length) continue;
            const measure = new Meter();
            measure.add(data);
            log("block", {
              task,
              id,
              chars: measure.chars,
              repeat48: measure.repeated,
              longestRepeat: measure.longest,
            });
          }
          if (!reason && num(usage.output_tokens))
            log("usage", { task, id, output: num(usage.output_tokens) });
        }
        if (m.type === "result")
          log("cli", {
            output: num(obj(m.usage).output_tokens),
            turns: num(m.num_turns),
            error: !!m.is_error,
          });
      } catch {
        /* telemetry never changes a receipt */
      }
    }
    log("run", { run, material: key(materialId) });
    return {
      message,
      stage(role: string, native: number, scan: number, ok?: boolean) {
        log(ok === undefined ? "session_start" : "session_finish", {
          role,
          native,
          scan,
          ok,
        });
      },
      pressure(role: string, noOutput: boolean) {
        log("memory_pressure", { role, noOutput });
      },
      failure(role: string) {
        log("session_error", { role });
      },
      receipt(
        name: unknown,
        args: unknown,
        ok: boolean,
        ms: number,
        reviewBytes?: number,
        format?: "image" | "text",
      ) {
        try {
          log("receipt", {
            name: tool(name),
            ...scope(args),
            ok,
            ms,
            format,
            reviewBytes: num(reviewBytes),
          });
        } catch {
          /* optional */
        }
      },
      close(state: string) {
        for (const [task, c] of active)
          log("unfinished", { task, id: c.id, ...c.meter.stats() });
        log("close", { state, ms: Date.now() - start });
        file.end();
      },
    };
  } catch {
    return;
  }
}
