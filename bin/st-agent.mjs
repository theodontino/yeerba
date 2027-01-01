#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { intakeTool, handleIntake } from "./st-intake.mjs";
const intakeClient=randomBytes(32).toString("hex");
import { createRequire } from "node:module";
import { researchTool, skillTools, skillOperation, scopeTool, sandboxOperation } from "./st-skill-tools.mjs";
import { uri, mimeType, html } from "./st-report-app.mjs";
import { createInterface } from "node:readline";

import {available, permitted} from "./st-mcp-policy.mjs";
const primary = process.env.STUDENT_TRACK_MCP_PROFILE === "primary";
const synthetic = process.env.STUDENT_TRACK_MCP_PROFILE === "synthetic";
const endpoint = (() => {
  const url = new URL(process.env.STUDENT_TRACK_AGENT_URL || "http://127.0.0.1:3000/api/agent/v1");
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname !== "/api/agent/v1" || url.username || url.password || url.search || url.hash) {
    throw new Error("Agent URL 必须是本机回环的 /api/agent/v1 HTTP 入口");
  }
  return url;
})();

function token() {
  const value = process.env.STUDENT_TRACK_AGENT_TOKEN;
  if (!value || value.length < 32) throw new Error("请在环境变量 STUDENT_TRACK_AGENT_TOKEN 中配置 Agent Token");
  return value;
}

async function request(method, body, timeoutMs = 60_000) {
  if (method === "POST" && process.env.STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED !== "1") {
    throw new Error("先向教师说明学生数据可能进入外部模型；完成说明后设置 STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED=1");
  }
  const delivery=body instanceof FormData;
  if (synthetic && method === "POST" && !permitted(delivery?{operation:"work_question_intake"}:body)) {
    return {ok:false,status:403,data:{error:{code:"not_allowed",message:"合成演练仅开放查询、合成收题、提交待审标注、教案预览及技能运行。"}}};
  }
  const response = await fetch(endpoint, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      ...(method === "POST" ? { ...(delivery?{}:{"Content-Type":"application/json"}), "X-ST-Agent-Data-Disclosure": "acknowledged" } : {}),
      ...(delivery||body?.operation==="work_question_intake"?{"X-ST-Intake-Client":intakeClient}:{}),
    },
    ...(body === undefined ? {} : { body: delivery?body:JSON.stringify(body) }),
    redirect:"error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json();
  return { ok: response.ok, status: response.status, data };
}

// Optional task filters only narrow the current server/profile intersection.
const taskRoutes={
  grading:["grade_papers"],
  papers:["get_question_collection","paper_draft","get_question_detail"],
  intake:["work_question_intake","get_question_collection","submit_intake_annotations"],
  annotations:["get_annotation_guide","find_annotation_terms","read_annotation_batch","submit_annotation_candidates","submit_question_relations"],
  feedback:["get_collection_status","list_teacher_tasks","get_teacher_task","list_plans","get_plan","get_feedback_items","submit_feedback_drafts","get_plan_item","create_plan","get_intake","prepare_intake","list_work"],
  classroom:["list_sessions","list_teacher_tasks","list_checkpoints","get_checkpoint","save_checkpoint","list_step_inbox_sessions","get_step_session_bundle","get_card_history","list_session_recordings","get_session_recording","process_session_recording","read_recording_chunk","submit_recording_analysis","get_transcript_workspace","parse_classroom_text","analyze_transcript","get_teaching_summary","list_session_facts"],
  research:["get_research_context","get_research_dataset","get_lesson_context","get_question_matrix","get_fixed_report","research_question_bank","query_questions","compare_question_budget","submit_question_selection"],
};
async function catalog(name,task,compact=false) {
  const found = await request("GET");
  if (!found.ok) return found;
  if (synthetic) {
    found.data.operations = found.data.operations.filter(op=>available(op.name));
    const plan = found.data.operations.find(op=>op.name==="plan_lesson");
    if(plan) {
      plan.effect="仅允许读取和预览教案";
      plan.input={...plan.input,action:"read | preview"};
    }
    if (name && !available(name)) return {ok:false,status:403,data:{error:{code:"not_allowed"}}};
  }
  if(task!==undefined){
    if(typeof task!=="string"||!Object.hasOwn(taskRoutes,task))return {ok:false,status:400,data:{error:{code:"invalid_request",message:"未知任务类型"}}};
    const allowed=taskRoutes[task];
    found.data.operations=found.data.operations.filter(op=>allowed.includes(op.name))
      .sort((a,b)=>allowed.indexOf(a.name)-allowed.indexOf(b.name));
  }
  if (!name) return { ok: true, status: 200, data: {
    ...(task?{task}:{}),builtinFallback:found.data.builtinFallback,
    version: found.data.version, productVersion: found.data.productVersion,
    dataDisclosure: found.data.dataDisclosure,
    operations: found.data.operations.map(({ name, effect }) => ({ name, effect })),
  } };
  const operation = found.data.operations.find((item) => item.name === name);
  const schema = found.data.requestSchema.oneOf.find((item) => item.properties?.operation?.const === name);
  if(synthetic && name==="plan_lesson" && schema?.properties?.action)
    schema.properties.action={type:"string",enum:["read","preview"]};
  if(!operation||!schema)return {ok:false,status:404,data:{error:{code:"not_found",message:"未找到该 Agent 操作"}}};
  const data={...operation,requestSchema:schema};
  // Some operations already derive the entire input from the same schema.
  // Keep distinct short hints and the CLI contract; avoid sending the schema twice to a model.
  if(compact&&JSON.stringify(data.input)===JSON.stringify(schema.properties))delete data.input;
  return {ok:true,status:200,data};
}

function mcpResult(value) {
  // Keep the MCP image out of the JSON receipt, including for a scoped Skill step.
  const outer=value.data;
  const inner=outer?.operation==="step_skill_run" ? outer.resource?.result : outer;
  if(value.ok && ["get_question_matrix","get_question_collection","grade_papers"].includes(inner?.operation)
      && (inner!==outer || inner.operation!=="get_question_collection") && Array.isArray(inner.resource?.content)){
    const {content,...resource}=inner.resource;
    const data=inner===outer ? {...inner,resource} :
      {...outer,resource:{...outer.resource,result:{...inner,resource}}};
    return {content:[{type:"text",text:JSON.stringify(data)},...content],isError:false};
  }
  if(value.ok && ["work_question_intake","get_question_collection"].includes(value.data.operation) && Array.isArray(value.data.resource?.content)){
    const {content,isError,...receipt}=value.data.resource;
    return {content:[{type:"text",text:JSON.stringify(receipt)},...content],isError:!!isError};
  }
  if(value.ok && value.data.operation==="grade_papers" && typeof value.data.resource?.imageJpeg==="string"){
    const {imageJpeg,...resource}=value.data.resource;
    return {content:[{type:"text",text:JSON.stringify({...value.data,resource})},{type:"image",mimeType:"image/jpeg",data:imageJpeg}],isError:false};
  }
  return { content: [{ type: "text", text: JSON.stringify(value.data) }], isError: !value.ok };
}

async function discoverSkills() {
  if (process.env.STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED !== "1") return skillTools();
  try {
    const reply = await request("POST", { operation: "list_teaching_skills", directoryOnly:true }, 1500);
    const skills = reply.data?.resource?.skills;
    // Include only the count, not teacher-supplied names, prompts or identifiers.
    if (reply.ok && Array.isArray(skills)) return skillTools(skills.length);
  } catch { /* Offline or older ST. The next explicit invocation retries with normal timeout. */ }
  return skillTools();
}

async function mcp() {
  const skillsOnly = !synthetic && process.env.STUDENT_TRACK_SKILLS_ONLY === "1";
  const sandboxGuide = "st-skills 独立合成技能库。仅用此连接发现技能、确认范围和执行步骤，不要与 st-trial 或其他实例交叉调用。";
  const isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
  const isStringArray = (value) => Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
  const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));
  const tools = [
    researchTool,
    intakeTool,
    { name: "student_track_catalog", description: "STEP 巡堂和录音复盘用 task=classroom，找题组卷用 task=papers，收题用 intake，精标用 annotations。已知操作名传 name 查参数，省略两者查完整目录。",
      inputSchema: { type: "object", properties: { name: { type: "string" },task:{type:"string",enum:Object.keys(taskRoutes)} } } },
    { name: "student_track_call", description: "调用教师已授权的业务操作。按教学任务查 student_track_catalog。批改 grade_papers、组卷 paper_draft、录音 read_recording_chunk。录卷和作答扫描件走 student_track_intake；反馈优先用专用读写工具。交回候选后保留教师审批。",
      inputSchema: { type: "object", properties: { request: { type: "object" } }, required: ["request"] } },
    { name: "student_track_get_feedback_items", description: "Check recent attendance, outstanding tasks and family context before drafting. Never send. Fetch deduplicated common materials, per-session teaching facts, and per-student evidence/revisions for a feedback plan so an external agent can draft feedback without calling 叶儿粑's internal LLM.",
      inputSchema: {
        type: "object",
        properties: {
          planId: { type: "string", minLength: 1 },
          itemIds: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
          statuses: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
          includeFinalText: { type: "boolean" },
        },
        required: ["planId"],
      } },
    { name: "student_track_submit_feedback_drafts", description: "Submit 1..200 external agent feedback drafts for one plan with per-item revision checks, teacher-edit protection, idempotent replay verification, and deterministic audit.",
      inputSchema: {
        type: "object",
        properties: {
          planId: { type: "string", minLength: 1 },
          requestKey: { type: "string", minLength: 8 },
          drafts: {
            type: "array",
            minItems: 1,
            maxItems: 200,
            items: { description: "Each draft supplies itemId, expectedItemRevision and finalText; composition and allowOverwriteTeacherEdit are optional. 叶儿粑 validates each draft separately." },
          },
        },
        required: ["planId", "requestKey", "drafts"],
      } },
  ];
  const reportTool={name:"student_track_report",description:"Read a scoped, deterministic 叶儿粑 report. No writes.",
    _meta:{ui:{resourceUri:uri}},inputSchema:{type:"object",additionalProperties:false,properties:{
      semesterId:{type:"string"},classId:{type:"string"},studentId:{type:"string"}},required:["semesterId","classId"]}};
  let apps=false;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (!message || typeof message !== "object" || !("id" in message)) continue;
    const respond = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    const fail = (code, text) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id,
      error: { code, message: text } })}\n`);
    try {
      if (message.method === "initialize") {
        apps=!skillsOnly && message.params?.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes?.includes(mimeType)===true;
        respond({ protocolVersion: "2025-06-18", capabilities: skillsOnly ? {tools:{}} : {tools:{},resources:{}},
        instructions: (primary ? "当前连接本机真实教学库，读取或交回内容可能进入宿主模型。每次教学委托先读 student_track_skills({}) 的 handoff，备课同步准备分班答题卡。家校“发吧”仅交接草稿，教师本人发送。按本次教师委托取用，保留教师审批。已存题可直接选用。按教师常设委托，每次实际用题都要核验，单独交回新增标签和关系建议并读回，显式只读除外。 " : skillsOnly ? sandboxGuide : synthetic ? "统一 叶儿粑 合成环境。仅查询、合成收题、提交待审标注、教案预览与技能运行，审批及正式写入留给教师。 " : "") + "For teacher-supplied exam files use student_track_intake directly without starting a class workflow. After handoff, for pre-class research use student_track_research instead of enumerating classes, sessions, students and schemas. For other 叶儿粑 teaching requests, discover current teacher workflows with student_track_skills({}) before choosing skills. Scope and verify each step; do not approve or send.",
        serverInfo: { name: skillsOnly ? "st-skills" : "student-track", version: createRequire(import.meta.url)("../package.json").version } });}
      else if(!skillsOnly && message.method==="resources/list")respond({resources:[{uri,mimeType,name:"教学报表"}]});
      else if(!skillsOnly && message.method==="resources/read"){
        if(message.params?.uri!==uri)fail(-32602,"Unknown resource");
        else respond({contents:[{uri,mimeType,text:html,_meta:{ui:{csp:{connectDomains:[],resourceDomains:[]}}}}]});
      }
      else if (message.method === "ping") respond({});
      else if (message.method === "tools/list") {
        const skills = await discoverSkills();
        const available = skillsOnly
          ? [scopeTool, ...skills.map(tool => ({...tool, description:sandboxGuide + tool.description}))]
          : synthetic ? [...tools.filter(t=>t.name!=="student_track_submit_feedback_drafts"),scopeTool,...skills]
          : primary ? [...tools, {...scopeTool,description:"本机教学库。先查学期，按学期和班级查名单、课次。"}, ...skills] : [...tools, ...skills];
        respond({ tools: apps ? [...available, reportTool] : available });
      }
      else if (message.method === "tools/call") {
        const { name, arguments: args = {} } = message.params || {};
        if (skillsOnly) {
          const allowed = sandboxOperation(name, args);
          if (!allowed) fail(-32602, "Operation unavailable in st-skills");
          else {
            const reply = await request("POST", allowed);
            if (name === scopeTool.name && reply.ok) reply.data.next = [];
            respond(mcpResult(reply));
          }
          continue;
        }
        if(name===intakeTool.name){
          if (process.env.STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED !== "1") throw Error("请先完成教师数据披露");
          respond(mcpResult(await handleIntake(args,request)));
          continue;
        }
        if(name===researchTool.name){
          if(!isPlainObject(args)||"operation" in args)fail(-32602,"Invalid research scope");
          else respond(mcpResult(await request("POST",{...args,operation:args.dataset?"get_research_dataset":"get_research_context"})));
          continue;
        }
        if ((synthetic || primary) && name === scopeTool.name) {
          const allowed = sandboxOperation(name,args);
          if(!allowed) fail(-32602,"Unknown scope operation");
          else respond(mcpResult(await request("POST",allowed)));
          continue;
        }
        const skill = skillOperation(name, args);
        if (skill === null) fail(-32602, "Invalid teaching skill operation");
        else if (skill) respond(mcpResult(await request("POST", skill)));
        else if(name===reportTool.name&&apps){
          const value=await request("POST",{semesterId:args.semesterId,classId:args.classId,studentId:args.studentId,operation:"rc_report"});
          if(!value.ok)respond(mcpResult(value));
          else {
            const {href,summary,task}=value.data.resource;
            const link=new URL(href,endpoint.origin).href;
            const surface={version:"1.0",createSurface:{surfaceId:"report",catalogId:"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
              components:[{id:"root",component:"Text",text:summary}]}};
            respond({structuredContent:{surface,link},content:[{type:"text",text:[summary,link,task].join("\n")}]});
          }
        }else if (name === "student_track_catalog") respond(mcpResult(await catalog(args.name,args.task,true)));
        else if (name === "student_track_call" && isPlainObject(args.request)) {
          respond(mcpResult(await request("POST", args.request)));
        } else if (
          name === "student_track_get_feedback_items"
          && isNonEmptyString(args.planId)
          && (args.itemIds === undefined || isStringArray(args.itemIds))
          && (args.statuses === undefined || isStringArray(args.statuses))
          && (args.includeFinalText === undefined || typeof args.includeFinalText === "boolean")
        ) {
          respond(mcpResult(await request("POST", {
            operation: "get_feedback_items",
            planId: args.planId.trim(),
            ...(args.itemIds ? { itemIds: args.itemIds.map((value) => value.trim()) } : {}),
            ...(args.statuses ? { statuses: args.statuses.map((value) => value.trim()) } : {}),
            ...(args.includeFinalText !== undefined ? { includeFinalText: args.includeFinalText } : {}),
          })));
        } else if (
          name === "student_track_submit_feedback_drafts"
          && isNonEmptyString(args.planId)
          && typeof args.requestKey === "string" && args.requestKey.trim().length >= 8
          && Array.isArray(args.drafts) && args.drafts.length > 0 && args.drafts.length <= 200
        ) {
          respond(mcpResult(await request("POST", {
            operation: "submit_feedback_drafts",
            planId: args.planId.trim(),
            requestKey: args.requestKey.trim(),
            drafts: args.drafts,
          })));
        } else fail(-32602, "Unknown tool or invalid request");
      } else fail(-32601, "Method not found");
    } catch (error) {
      respond(mcpResult({ ok: false, data: { error: { code: "transport_error",
        message: error instanceof Error ? error.message : "本机 Agent 入口不可用" } } }));
    }
  }
}

async function main() {
  const [command, argument] = process.argv.slice(2);
  if (command === "mcp") return mcp();
  if (command === "catalog") {
    const value = await catalog(argument);
    process.stdout.write(`${JSON.stringify(value.data)}\n`);
    if (!value.ok) process.exitCode = 1;
    return;
  }
  if (command === "call") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("stdin 须是一个 Agent 操作 JSON 对象");
    const value = await request("POST", body);
    process.stdout.write(`${JSON.stringify(value.data)}\n`);
    if (!value.ok) process.exitCode = 1;
    return;
  }
  throw new Error("用法：st-agent catalog [操作名] | call < request.json | mcp");
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : "叶儿粑 Agent CLI 失败"}\n`);
  process.exitCode = 1;
});
