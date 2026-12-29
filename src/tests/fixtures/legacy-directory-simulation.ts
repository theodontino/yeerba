// Historical synthetic cases only. The application has no program-led dispatcher.
import { assertSafeTestDatabaseUrl } from "../../../scripts/test-environment";
import type { PaperDesk } from "@/services/paper-desk";

import type { Session } from "@/services/paper-sessions";

type Source = { answer: boolean; pages: number[] };
type Receipt = Awaited<ReturnType<PaperDesk["call"]>>;
export type SessionRunner = (session: Session) => Promise<void>;
function retry(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ retry: message }) }],
  };
}

// A fresh CLI and a restricted tool list per assignment. Only the desk persists.
// Native text goes in the initial message. A scan is fetched as an image by the
// assigned worker. The editor never inherits any reader's screenshots.
export async function simulateLegacyDirectory(
  desk: PaperDesk,
  signal: AbortSignal,
  run: SessionRunner,
  onStep?: (
    role: Session["role"],
    native: number,
    scan: number,
    ok?: boolean,
  ) => void,
  readers: 1 | 2 = 2,
) {
  assertSafeTestDatabaseUrl();
  let pending = Promise.resolve();
  let fatal: unknown;
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = pending.then(async () => {
      signal.throwIfAborted();
      if (fatal) throw fatal;
      return fn();
    });
    pending = result.then(
      () => {},
      (e) => {
        fatal = e;
      },
    );
    return result;
  }
  async function task(
    role: Session["role"],
    instructions: string,
    source: Source,
    nos: string[],
  ) {
    signal.throwIfAborted();
    if (fatal) throw fatal;
    const { pages, answer } = source;
    const read = answer ? "key" : "paper";
    const save =
      role === "reader" ? "draft" : role === "editor" ? "deliver" : "catalog";
    const pageText: string[] = [];
    const viewed = new Set<number>();
    let native = 0;
    for (const page of pages) {
      const lines = desk.describe(page, answer);
      if (lines) {
        // Mark only the page actually put in this request. Native lines have
        // already passed exactly the same privacy check as a visual page.
        await desk.call(read, { page });
        viewed.add(page);
        pageText.push(
          "第" +
            page +
            "页 [纵坐标0–1000]" +
            (lines.includes("\0")
              ? "（文字层有缺字，题号或题文不清请用 view=image 核对原页）"
              : role === "catalog" ? "" : desk.visualHint(page, answer)) +
            "\n" +
            lines.replaceAll("\0", "〔缺字〕"),
        );
        native++;
      } else
        pageText.push(
          "第" + page + "页无有效文字，调用 " + read + " 看该页图。",
        );
    }
    const prompt = [instructions, ...pageText].join("\n\n");
    const done = () => {
      if (role === "catalog") return pages.every((p) => desk.index(p, answer));
      const current = desk.plan();
      return nos.every((no) =>
        (role === "reader" ? current.received : current.delivered).includes(no),
      );
    };
    const tools = desk.tools.filter(
      (t) => t.name === save || (pages.length && t.name === read),
    );
    const call = async (name: string, args: Record<string, unknown>) => {
      if (done()) return retry("本任务已保存。");
      if (name === read && pages.length) {
        const page = Number(args.page ?? pages[0]);
        if (
          role === "reader" &&
          (desk.keyOnly(page, answer) ||
            (!pages.includes(page) &&
              desk.index(page, false)?.answers.includes(nos[0])))
        )
          return retry("此页属于答案区，不能作题面。");
        if (!pages.some((p) => Math.abs(page - p) <= 1))
          return retry("请查本题所在页或紧邻页。");
        const reply = await desk.call(read, { ...args, page });
        if (!("isError" in reply)) viewed.add(page);
        return reply;
      }
      if (name !== save) return retry("请使用当前任务提供的工具。");
      if (role === "reader") {
        if (String(args.no) !== nos[0]) return retry("只提交原题号 " + nos[0]);
        if (
          Array.isArray(args.regions) &&
          args.regions.some((r) => !viewed.has(r?.page))
        )
          return retry("请先用 paper 查看题面所在页再交回。");
      }
      if (
        role === "catalog" &&
        Array.isArray(args.pages) &&
        args.pages.some((r) => !viewed.has(r?.page))
      )
        return retry("无文字页请先调用 " + read + " 看图。");
      if (role === "editor" && Array.isArray(args.items)) {
        if (
          args.items.some(
            (x) =>
              (x?.printed || x?.printedAnalysis) && !viewed.has(x?.answerPage),
          )
        )
          return retry("须核对本组印刷答案所在页；试解不填入原答案。");
        const delivered = desk.plan().delivered;
        if (
          args.items.some(
            (x) =>
              !nos.includes(String(x?.no)) || delivered.includes(String(x?.no)),
          )
        )
          return retry(
            "只交未保存的题号 " +
              nos.filter((n) => !delivered.includes(n)).join("、"),
          );
      }
      return serialize(() => desk.call(save, args, source));
    };
    onStep?.(role, native, pages.length - native);
    try {
      await run({ role, prompt, tools, call, done });
    } finally {
      onStep?.(role, native, pages.length - native, done());
    }
    if (fatal) throw fatal;
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
  await desk.recoverEmptyIndex();
  // Keep catalog windows small, and checkpoint them separately. The page
  // numbers are original absolute numbers, including across window boundaries.
  for (const answer of [false, true]) {
    const count = desk.pages(answer);
    for (let i = 1; i <= count;) {
      if (desk.index(i, answer)) {
        i++;
        continue;
      }
      const pages: number[] = [];
      let chars = 0;
      while (i <= count && !desk.index(i, answer) && pages.length < 4) {
        if (
          pages.length &&
          desk.keyOnly(i, answer) !== desk.keyOnly(pages[0], answer)
        )
          break;
        const size = desk.describe(i, answer).length;
        if (pages.length && (!size || chars + size > 6500)) break;
        pages.push(i++);
        chars += size;
        if (!size) break;
      }
      const before = desk.index(pages[0] - 1, answer);
      const numbers = desk.keyOnly(pages[0], answer)
        ? desk.plan().expected
        : [];
      await task(
        "catalog",
        [
          "只编页码目录，无需分析或解答化学题。" +
            (desk.keyOnly(pages[0], answer)
              ? "这是印刷答案区，不含题面，题号只填 answers，questions 留空。"
              : "这是原卷。只给解析或答案的页面，不要把题号填到 questions。") +
            "数字丢失或题号与版式不符时请先查看原图，禁止用序号猜题。调用 catalog 逐页列出本页涉及的大题号 questions 与印刷答案题号 answers。只用原题号，忽略小问、页脚及选项号；跨页题每页列同号，页首续文沿用上页末题号。题目与解析混排时可同时填写。无题的页写空数组。不要解题。",
          ...(numbers.length
            ? [
                "原卷已有题号 " +
                  JSON.stringify(numbers) +
                  "，不能用行坐标充当题号。",
              ]
            : []),
          "本组页码 " +
            pages.join("、") +
            "。上页目录 " +
            JSON.stringify(before ?? {}) +
            "。",
        ].join("\n"),
        { answer, pages },
        [],
      );
    }
  }
  function locate(n: string, answers: boolean) {
    const pageInKey = answers && desk.pages(true) > 0;
    const result: number[] = [];
    for (let p = 1; p <= desk.pages(pageInKey); p++) {
      const m = desk.index(p, pageInKey);
      if (m && (answers ? m.answers : m.questions).includes(n)) result.push(p);
    }
    // In a combined file the answer section can cite the same question
    // number again. Keep genuinely inline material if no separate stem exists.
    if (!answers) {
      const separate = result.filter(
        (p) => !desk.index(p, false)?.answers.includes(n),
      );
      if (separate.length) return separate;
    }
    return result;
  }
  const plan = desk.plan();
  const todo = plan.expected.filter(
    (n) => !plan.received.includes(n) && locate(n, false).length,
  );
  async function reader() {
    while (todo.length) {
      signal.throwIfAborted();
      const n = todo.shift()!;
      const pages = locate(n, false);
      desk.delegated();
      await task(
        "reader",
        "独立处理原题号 " +
          n +
          "，只用 draft 交回这一道大题，含全部小问。题面在第 " +
          pages.join("、") +
          " 页。按题号定位，跨页要保留每页区域。缺字、重号、图表和选项边界不清时用 paper 的 view=image 看原页，box 可预览裁图。原文不得带入印刷解答。单选题选项放 options。只收题，不做题。用 brief 简述条件和各问要做什么，keywords 放检索词，issue 只报影响题目的缺口。",
        { answer: false, pages },
        [n],
      );
    }
  }
  // Independent conversations, two active readers at most. Close each
  // conversation on acknowledged hand-in before giving that slot a new task.
  const result = await Promise.allSettled(
    Array.from({ length: Math.min(readers, todo.length) }, () => reader()),
  );
  for (const r of result) if (r.status === "rejected") throw r.reason;
  const current = desk.plan();
  const missing = current.expected.filter(
    (n) => current.received.includes(n) && !current.delivered.includes(n),
  );
  // Use one shared method vocabulary and compact whole-paper context. Do not
  // deprive completed drafts of labels because another task failed to submit.
  const outline = desk
    .summary(current.received)
    .map((q) => [q.no, q.stem.slice(0, 52)]);
  while (missing.length) {
    const nos = [missing.shift()!];
    const pages = new Set(locate(nos[0], true));
    while (missing.length && nos.length < 4) {
      const add = locate(missing[0], true);
      if (new Set([...pages, ...add]).size > 3) break;
      nos.push(missing.shift()!);
      add.forEach((p) => pages.add(p));
    }
    const answer = desk.pages(true) > 0;
    await task(
      "editor",
      [
        "按题号用 deliver 交回。只抄能确认的原答案并标出 answerPage。未找到则略去，禁止自行求解。若已有 brief 就沿用，否则用 brief 简述各问的已知条件及学生要做什么，可补 keywords。无需深度标签。",
        "全卷题目摘要 " + JSON.stringify(outline),
        "已用词 " + JSON.stringify(desk.vocabulary()),
        "本次限定 " + JSON.stringify(desk.summary(nos)),
        "印刷答案位置 " + JSON.stringify(nos.map((n) => [n, locate(n, true)])),
      ].join("\n"),
      { answer, pages: [...pages].sort((a, b) => a - b) },
      nos,
    );
  }
}
