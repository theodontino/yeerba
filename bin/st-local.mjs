#!/usr/bin/env node
// One on-demand macOS source installation shared by the GUI and both stdio hosts.
// Never create, seed or migrate a database from a host handshake.
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseEnv } from "node:util";

const project = resolve(import.meta.dirname, "..");
const home = homedir();
const root = join(home, "Library", "Application Support", "Yeerba");
const pidFile = join(root, "primary.pid");
const verifierFile = join(root, "teacher.verifier");
const db = join(project, "dev.db");
const origin = "http://127.0.0.1:3000";
const command = process.argv[2];

function listener() {
  try {
    const lines = execFileSync("/usr/sbin/lsof", ["-nP","-t","-iTCP:3000","-sTCP:LISTEN"],{encoding:"utf8",stdio:["ignore","pipe","ignore"]});
    return lines.trim();
  } catch (e) {
    if (e.status === 1) return "";
    throw e;
  }
}

function owned(pid) {
  if (!pid || !/^\d+$/.test(pid) || !existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() !== pid) return false;
  const cwd = execFileSync("/usr/sbin/lsof", ["-a","-p",pid,"-d","cwd","-Fn"],{encoding:"utf8"});
  return cwd.split("\n").includes("n"+project);
}

async function health() {
  try {
    const r = await fetch(origin+"/api/v1/system/health", {redirect:"error",signal:AbortSignal.timeout(1200)});
    const body = await r.json();
    return r.ok && body.product === "student-track" && body.status === "ok";
  } catch { return false; }
}

async function ensureServer(token) {
  // Attach to the already running instance without writing to its data directory.
  const current = listener();
  if (current && owned(current) && await health()) return;
  const lock = join(root, "primary-start.lock");
  for (let i=0; i<60; i++) {
    let fd;
    try { fd = openSync(lock, "wx", 0o600); }
    catch (err) {
      if (err.code !== "EEXIST") throw err;
      await wait(200);
      continue;
    }
    try {
      const pid = listener();
      if (pid && !owned(pid)) throw Error("port");
      if (!pid) {
        const verifier = existsSync(verifierFile) ? readFileSync(verifierFile,"utf8").trim() : "";
        if (verifier && !/^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(verifier)) throw Error("verifier");
        const log = openSync(join(root,"primary.log"),"a",0o600);
        try {
          const server = spawn(process.execPath,["node_modules/next/dist/bin/next","start","--hostname","127.0.0.1","--port","3000"],{
            detached:true, cwd:project, stdio:["ignore",log,log],
            env:{
              HOME:home, PATH:join(home,".local/share/node/bin")+":/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
              LANG:process.env.LANG||"zh_CN.UTF-8", TMPDIR:process.env.TMPDIR,
              NODE_ENV:"production",NEXT_TELEMETRY_DISABLED:"1", DATABASE_URL:"file:"+db,
              STUDENT_TRACK_BASE_URL:origin,STUDENT_TRACK_MCP_HOST_HOME:home,
              // Set explicit off values so Next cannot reload a dormant token from .env.
              STUDENT_TRACK_AGENT_ENABLED:token?"1":"0", STUDENT_TRACK_AGENT_TOKEN:token,
              YEERBA_AGENT_BANK_READ:token?"1":"0",
              STUDENT_TRACK_TEACHER_CONFIRMATION_VERIFIER:verifier,
              ...(existsSync(join(root,"录卷","当前批次.jsonl"))
                ? {STUDENT_TRACK_INTAKE_RECEIPT:join(root,"录卷","当前批次.jsonl")} : {}),
              STUDENT_TRACK_MEDIA_ROOT:join(root,"student-media"),ST_PADDLE_HOME:join(root,"Tools/paddle-vl-1.8"),
              STUDENT_TRACK_RESET_SCHEDULER:"0",ST_DISABLE_WCG_INTAKE:"1",WECOMCATCH_API_TOKEN:"",
              WECOMCATCH_API_BASE_URL:"http://127.0.0.1:9",LLM_API_BASE_URL:"http://127.0.0.1:9",
              LLM_API_KEY:"", OPENAI_API_KEY:""
            },
          });
          if (!server.pid) throw Error("start");
          writeFileSync(pidFile,String(server.pid)+"\n",{mode:0o600});
          server.unref();
        } finally { closeSync(log); }
      }
      for (let n=0;n<50;n++) {
        if (await health() && owned(listener())) return;
        await wait(180);
      }
      throw Error("start");
    } finally { closeSync(fd); unlinkSync(lock); }
  }
  throw Error("busy");
}

async function main(){
  if(process.platform!=="darwin" || !["start","open","student-track"].includes(command)) throw Error("usage");
  const cfg=parseEnv(readFileSync(join(project,".env"),"utf8"));
  for(const key of ["STUDENT_TRACK_EDITION","NEXT_PUBLIC_STUDENT_TRACK_EDITION"]){
    if([cfg[key],process.env[key]].some(value=>value!==undefined&&value!=="full"))throw Error("legacy_edition");
  }
  const enabled=cfg.STUDENT_TRACK_AGENT_ENABLED==="1" && process.env.STUDENT_TRACK_AGENT_ENABLED!=="0";
  if(command==="student-track" && !enabled) throw Error("agent_disabled");
  const token=enabled ? cfg.STUDENT_TRACK_AGENT_TOKEN : "";
  if((enabled && (!token || token.length<32)) ||
    !["file:./dev.db","file:"+db].includes(cfg.DATABASE_URL) || !statSync(db).size ||
    !existsSync(join(project,".next/BUILD_ID")) || !existsSync(join(root,"student-media"))) throw Error("config");
  await ensureServer(token);
  if(command==="student-track"){
    delete process.env.STUDENT_TRACK_SKILLS_ONLY;
    process.env.STUDENT_TRACK_MCP_PROFILE="primary";
    process.env.STUDENT_TRACK_AGENT_URL=origin+"/api/agent/v1";
    process.env.STUDENT_TRACK_AGENT_TOKEN=token;
    process.env.STUDENT_TRACK_INTAKE_ROOTS=join(root,"收件");
    process.argv=[process.execPath,join(project,"bin/st-agent.mjs"),"mcp"];
    await import("./st-agent.mjs");
    return;
  }
  const page=command==="open" ? process.argv[3] : "";
  const route=page==="bank"?"/questions/library?view=maintenance&tab=materials":page==="assistants"?"/system/assistants":"/";
  if(command==="open")execFileSync("/usr/bin/open",[origin+route]);
  console.log("叶儿粑 · "+origin+route);
}
main().catch(error=>{
  if(error.message==="legacy_edition") console.error("叶儿粑仅支持 Mac 完整版。请检查旧版发行配置。");
  else if(error.message==="agent_disabled") console.error("叶儿粑 助教入口已停用。");
  else console.error(error.message==="port"?"叶儿粑 启动中止。3000 端口由其他实例占用，未停止该实例。":"叶儿粑 未能连接本机教学库。请检查统一启动入口、构建及本机设置。");
  process.exitCode=1;
});
