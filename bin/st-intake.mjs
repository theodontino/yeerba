// Files stay on this machine. Only the bridge sees local paths and file bytes.
import { constants } from "node:fs";
import { mkdtemp, open, readdir, realpath, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

const formats={pdf:"application/pdf",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg"};
export const intakeTool={
  name:"student_track_intake",
  description:"已作答扫描件只用 sheets + batchId + paths，勿用 import。批量收题与按小问核对。跨会话找题先用 find + query 统一查授权的正式题、未核候选和旧收件箱，翻页带 revision。将命中的 target 原样传给 inspect，核对原题、答案和缺口。限定单卷用 find + materialId + query。只有正式题可直接用 questionId 和 versionId。已授权目录或 WCG file-stage 已选附件直接 import，其他附件先放副本到 inbox。试卷与解析卷一起交。默认和 mode=agent 均由本机千问自主读卷、分题试解、配原答案、统一标注。可带单独答案 PDF。仅教师选择基础识别时用 mode=basic。status 不传编号查本次整批，take 领余题，submit 按 ticket 交回，release 归还，local 续跑，pause 暂停。只到教师待审。",
  inputSchema:{type:"object",additionalProperties:false,required:["action"],properties:{
    batchId:{type:"string",description:"已共享的收卷批次 ID。先用 grade_papers list 查看。"},
    action:{type:"string",enum:["inbox","sheets","import","status","take","submit","release","local","pause","find","inspect","suggest"]},
    suggestion:{type:"object",additionalProperties:false,required:["field","reason","proposedText"],description:"教师明确委托时，suggest 连同 target 提交待核意见，原题和答案不变。",properties:{
      field:{type:"string",enum:["stem","answer","diagram","tag"]},reason:{type:"string",minLength:1,maxLength:500},proposedText:{type:"string",minLength:1,maxLength:3000}
    }},
    paths:{type:"array",minItems:1,maxItems:100,items:{type:"string"},description:"授权文件、文件夹（仅当前层）或交接目录中的相对路径，最多 100 份"},
    answer:{type:"string",description:"指定一份 PDF 原卷单独对应的解析卷"},
    mode:{type:"string",enum:["agent","local","basic"]},materialId:{type:"string"},ticket:{type:"string"},
    query:{type:"string",description:"find 按小问找原题，例如缺项配平、电极反应式书写、离子方程式书写"},offset:{type:"integer",minimum:0},
    revision:{type:"string",description:"跨卷 find 翻页带上首次结果的 revision"},
    target:{type:"object",additionalProperties:false,required:["materialId","revision","no","part","ref"],description:"inspect 传回命中项的完整 target",properties:{
      origin:{type:"string",enum:["bank","inbox"]},recordId:{type:"string"},materialId:{type:"string"},revision:{type:"string"},no:{type:"string"},part:{type:"string"},ref:{type:"string"}
    }},
    limit:{type:"integer",minimum:1,maximum:500,description:"take 默认3题，最多5题。自主录卷按整卷交接。"},
    results:{type:"array",maxItems:5,items:{type:"object",required:["no","items"],properties:{
      no:{type:"string"},items:{type:"array",items:{type:"object",required:["ref","labels"],properties:{
        ref:{type:"string"},labels:{type:"object",additionalProperties:{type:"array",items:{type:"string"}}}
      }}},unresolved:{type:"array",items:{type:"string"}}}}}
  }}
};

const ext=file=>path.extname(file).slice(1).toLowerCase();
const supported=file=>Object.hasOwn(formats,ext(file))&&!path.basename(file).startsWith(".");
const error=()=>new Error("请由宿主将指定的附件复制到 inbox 的交接目录，或使用已授权目录内的普通文件。");
let inbox;
let latest=[];
async function deliveryFolder(){
  inbox??=realpath(os.tmpdir()).then(tmp=>mkdtemp(path.join(tmp,"st-attachments-")));
  return inbox;
}
async function checked(raw){
  if(typeof raw!=="string"||!raw.trim())throw error();
  const folder=await deliveryFolder();
  const full=path.resolve(folder,raw);
  const dir=path.dirname(full);
  const staged=path.basename(path.dirname(dir))==="agent-staged"&&path.basename(path.dirname(path.dirname(dir)))==="exports"&&/^[a-f0-9]{64}$/.test(path.basename(dir));
  const roots=[folder,...(process.env.STUDENT_TRACK_INTAKE_ROOTS??"").split(path.delimiter).filter(v=>path.isAbsolute(v)&&v!==path.parse(v).root)];
  const absolute=await realpath(full);
  if(absolute.normalize("NFC")!==full.normalize("NFC"))throw error();
  const stat=await lstat(full);
  const allowed=roots.some(root=>{const rel=path.relative(path.resolve(root),full);return !path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep)});
  if(!allowed&&!(staged&&stat.isFile()))throw error();
  if(stat.isSymbolicLink()||(!stat.isFile()&&!stat.isDirectory()))throw error();
  return {full,folder:stat.isDirectory(),staged:staged?path.basename(dir):null};
}
async function read(file){
  const {full,staged,folder}=await checked(file);
  if(folder||!supported(full))throw error();
  const h=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const stat=await h.stat();
    if(!stat.isFile()||stat.size<=0||stat.size>64*1024*1024)throw error();
    const bytes=await h.readFile();
    if(bytes.length!==stat.size||(staged&&createHash("sha256").update(bytes).digest("hex")!==staged))throw error();
    return new File([bytes],path.basename(full),{type:formats[ext(full)]});
  } finally {await h.close()}
}
const solution=f=>/解析|答案|详解|教师版/.test(path.basename(f));
const pairKey=f=>path.basename(f).replace(/\.pdf$/i,"").replace(/含答案|答案解析|原卷版|题目版|学生版|解析版|教师版|详解|解析|答案|原卷|试题版|[\s()（）_—-]/g,"").normalize("NFC");
export async function handleIntake(args,request){
  if(!args||typeof args!=="object"||(args.operation&&args.operation!=="work_question_intake"))throw error();
  if(args.action==="sheets"){
    if(!args.batchId||!Array.isArray(args.paths)||!args.paths.length||args.paths.length>100)throw error();
    const receipts=[];
    for(const file of args.paths){
      const form=new FormData();
      form.append("kind","answer-sheets");form.append("batchId",args.batchId);form.append("file",await read(file));
      const res=await request("POST",form,180000);
      if(!res.ok)return res;
      receipts.push(res.data.resource);
    }
    return {ok:true,data:{batchId:args.batchId,receipts,next:"grade_papers read"}};
  }
  if(args.action==="inbox")return {ok:true,data:{directory:await deliveryFolder(),instruction:"请宿主自行放入本次用户指定的材料副本，勿复制无关资料。用 import 传相对文件名或目录名。"}};
  if(args.action==="inspect"){
    if(!args.target||Object.keys(args).some(k=>k!=="action"&&k!=="target"))throw new Error("核对时请原样传回一条命中的 target");
    return request("POST",{operation:"get_question_collection",target:args.target});
  }
  if(args.action==="suggest"){
    if(!args.target?.materialId||!args.suggestion||Object.keys(args).some(k=>!["action","target","suggestion"].includes(k)))
      throw new Error("请使用检查结果中的 target 与待核意见 suggestion");
    return request("POST",{operation:"work_question_intake",materialId:args.target.materialId,...args});
  }
  if(args.action==="find"&&args.materialId===undefined){
    if(typeof args.query!=="string"||!args.query.trim())throw new Error("请填写要查找的设问或考法");
    const {query,offset,limit,revision}=args;
    return request("POST",{operation:"get_question_collection",query,offset,limit,revision});
  }
  if(args.action!=="import"){
    if(args.action==="status"&&!args.materialId){
      const materials=[];
      for(const entry of latest){
        const r=await request("POST",{operation:"work_question_intake",action:"status",materialId:entry.materialId});
        const s=r.data?.resource;
        materials.push(r.ok&&s?{...entry,total:s.total,completed:s.completed.length,remaining:s.remaining.length,
          busy:s.busy,layout:s.layout,locating:s.running?.locating,partial:s.partial,held:s.held,review:s.review,notice:s.notice}:{...entry,state:"needs_attention"});
      }
      return {ok:true,data:{materials,formalWrites:0,next:materials.length?"用 materialId 查详情或领取，保留未处理项。":"旧材料请用 get_question_collection 读取已共享列表。"}};
    }
    return request("POST",{...args,operation:"work_question_intake"});
  }
  const mode=args.mode??"local";
  if(!Array.isArray(args.paths)||!args.paths.length||args.paths.length>100||!["agent","local","basic"].includes(mode))throw error();
  const files=new Set(),receipts=[];
  for(const [i,value] of args.paths.entries()){
    try{
      const entry=await checked(value);
      if(entry.folder){
        const children=await readdir(entry.full,{withFileTypes:true});
        const paths=children.filter(c=>c.isFile()&&supported(c.name)).map(c=>path.join(entry.full,c.name)).sort();
        if(!paths.length)throw error();
        paths.forEach(p=>files.add(p));
      }else if(supported(entry.full))files.add(entry.full);
      else throw error();
    }catch{receipts.push({input:i+1,state:"not_read",directory:await deliveryFolder(),notice:error().message})}
  }
  if(files.size>100)throw Error("目录超过100份，请分批提交。");
  if(args.answer&&(args.paths.length!==1||files.size!==1))throw Error("单独指定解析卷时，请只选一份原卷。");
  const all=[...files],pairs=new Map();
  if(args.answer)pairs.set(all[0],args.answer);
  else for(const f of all.filter(f=>ext(f)==="pdf"&&!solution(f))){
    const key=pairKey(f);
    const group=all.filter(g=>ext(g)==="pdf"&&pairKey(g)===key);
    if(key&&group.length===2&&group.some(solution))pairs.set(f,group.find(solution));
  }
  const paired=new Set(pairs.values());
  for(const f of all){
    if(paired.has(f))continue;
    const filename=path.basename(f);
    try{
      const form=new FormData();
      form.set("file",await read(f));
      if(pairs.has(f))form.set("answer",await read(pairs.get(f)));
      form.set("mode",mode);
      const reply=await request("POST",form,300000);
      receipts.push({filename,answer:pairs.has(f)?path.basename(pairs.get(f)):undefined,
        ...(reply.ok?reply.data.resource:{state:"not_saved",notice:"请检查 叶儿粑 收题权限、格式或文件大小。"})});
    }catch{receipts.push({filename,state:"check_status",notice:"文件或连接异常。请检查来源材料，已完成部分保留。"})}
  }
  latest=receipts.filter(r=>r.materialId&&r.state!=="duplicate").map(({filename,materialId,reviewPath})=>({filename,materialId,reviewPath}));
  return {ok:receipts.some(r=>!!r.materialId),data:{receipts,formalWrites:0,next:"用 status 查整批进度，或按 materialId 领题。已收文件不用再传。"}};
}
