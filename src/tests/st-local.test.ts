import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Run the launcher against a disposable installation. No real listener, GUI, HTTP or host.
const probe = `
  import child from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  Object.defineProperty(process, "platform", { value: "darwin" });
  let running = false;
  child.spawn = (_cmd, _args, { env }) => {
    running = true;
    console.log("server", env.STUDENT_TRACK_AGENT_ENABLED, env.YEERBA_AGENT_BANK_READ,
      env.STUDENT_TRACK_AGENT_TOKEN === "" ? "empty" : "present");
    return { pid: 777, unref() {} };
  };
  child.execFileSync = (cmd, args) => {
    if (cmd === "/usr/bin/open") return console.log("open", args[0]);
    if (cmd !== "/usr/sbin/lsof") throw Error("unexpected executable");
    if (args.includes("cwd")) return "n" + process.cwd();
    return running ? "777" : "";
  };
  syncBuiltinESMExports();
  globalThis.fetch = async () => ({ ok: true, json: async () => ({product:"student-track", status:"ok"}) });
`;

const token = "test-agent-token-0123456789abcdef0123456789";
function launch(command: string, settings: string, shell: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "test-yeerba-launch-"));
  try {
    for (const dir of ["bin", ".next", "Library/Application Support/Yeerba/student-media"]) {
      mkdirSync(join(root, dir), {recursive:true});
    }
    copyFileSync(join(process.cwd(), "bin/st-local.mjs"), join(root, "bin/st-local.mjs"));
    writeFileSync(join(root, "bin/st-agent.mjs"), 'console.log("agent", process.env.STUDENT_TRACK_MCP_PROFILE)');
    writeFileSync(join(root, "probe.mjs"), probe);
    writeFileSync(join(root, ".env"), "DATABASE_URL=file:./dev.db\n" + settings);
    writeFileSync(join(root, "dev.db"), "test-placeholder");
    writeFileSync(join(root, ".next/BUILD_ID"), "test-build");
    return spawnSync(process.execPath, ["--import", "./probe.mjs", "bin/st-local.mjs", command], {
      cwd: root, env: {HOME:root, NODE_ENV:"test", ...shell}, encoding: "utf8", timeout: 3000,
    });
  } finally {
    rmSync(root, {recursive:true, force:true});
  }
}

it.each(["open", "start"])("allows %s with the agent disabled and no credentials", command => {
  const result = launch(command, "STUDENT_TRACK_AGENT_ENABLED=0");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("server 0 0 empty");
  expect(result.stdout.includes("open http://127.0.0.1:3000/")).toBe(command === "open");
});

it("keeps an unused token out of the server and rejects the host before startup", () => {
  const settings = "STUDENT_TRACK_AGENT_ENABLED=0\nSTUDENT_TRACK_AGENT_TOKEN=" + token;
  const shell = {STUDENT_TRACK_AGENT_ENABLED:"1"};
  expect(launch("start", settings, shell).stdout).toContain("server 0 0 empty");
  const denied = launch("student-track", settings, shell);
  expect(denied.status).toBe(1);
  expect(denied.stdout).toBe("");
  expect(denied.stderr).toContain("助教入口已停用");
});

it("requires explicit opt-in and a valid token and respects a process-level opt-out", () => {
  const settings = "STUDENT_TRACK_AGENT_ENABLED=1\nSTUDENT_TRACK_AGENT_TOKEN=";
  expect(launch("student-track", "STUDENT_TRACK_AGENT_TOKEN=" + token).status).toBe(1);
  expect(launch("student-track", settings + "test-short").status).toBe(1);
  expect(launch("start", settings + token, {STUDENT_TRACK_AGENT_ENABLED:"0"}).stdout).toContain("server 0 0 empty");
  const enabled = launch("student-track", settings + token);
  expect(enabled.status).toBe(0);
  expect(enabled.stdout).toContain("server 1 1 present");
  expect(enabled.stdout).toContain("agent primary");
  expect(enabled.stdout + enabled.stderr).not.toContain(token);
});

it("rejects an old restricted installation before activating any service", () => {
  for (const options of [
    launch("open", "STUDENT_TRACK_EDITION=core"),
    launch("start", "", { NEXT_PUBLIC_STUDENT_TRACK_EDITION: "core" }),
  ]) {
    expect(options.status).toBe(1);
    expect(options.stdout).toBe("");
    expect(options.stderr).toContain("旧版发行配置");
  }
});
