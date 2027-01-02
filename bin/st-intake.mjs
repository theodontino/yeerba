// Files stay on this machine. Only the bridge sees local paths and file bytes.
import { constants } from "node:fs";
import { mkdtemp, open, readdir, realpath, lstat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

const formats={pdf:"application/pdf",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg"};
const batchSkill = async () => (await readFile(new URL("../skills/yeerba-batch-intake/SKILL.md",import.meta.url),"utf8")).replace(/^---[\s\S]*?---\s*/, "");
export const intakeTool={
  name:"student_track_intake",
  description:"已存题可直接进篮和组卷，使用时核验。formalWrites 为零不代表未存题。找题用 find + query，可带 materialId 限定单卷。inspect 原样传回 target，canPreview 时用 tool=preview 核对题面图，按 previewIndex 对位。canPreviewAnswer 时另用 answer_preview 取解析图，推荐到试题篮用 paper_draft.recommend。空白试卷用 import，默认 self 自主整理。批量先读 guide。已作答扫描件只走 sheets + batchId + paths。教师报告用 sheet_report + batchId + 单份 PDF paths + params（expectedRevision、reviewRevision、recap）。",
  inputSchema:{type:"object",additionalProperties:false,required:["action"],properties:{
    batchId:{type:"string",description:"已共享的收卷批次 ID。先用 grade_papers list 查看。"},
    action:{type:"string",enum:["guide","inbox","sheets","sheet_report","import","status","take","submit","release","find","inspect","suggest","desk"]},
    suggestion:{type:"object",additionalProperties:false,required:["field","reason","proposedText"],description:"教师明确委托时，suggest 连同 target 提交待核意见，原题和答案不变。",properties:{
      field:{type:"string",enum:["stem","answer","diagram","tag"]},reason:{type:"string",minLength:1,maxLength:500},proposedText:{type:"string",minLength:1,maxLength:3000}
    }},
    paths:{type:"array",minItems:1,maxItems:100,items:{type:"string"},description:"授权文件、文件夹（仅当前层）或 inbox 交接目录中的相对路径，最多 100 份"},
    answer:{type:"string",description:"指定一份 PDF 原卷单独对应的解析卷"},
    mode:{type:"string",enum:["self"],description:"self 用 desk 的 help 获取原件工具。用 status 查进度。"},
    batch:{type:"boolean",description:"多卷分次提交时传 true；三套起自动提示批量 Skill。"},
    tool:{type:"string",enum:["help","paper","key","draft","preview","proof","answer_preview","review","deliver"]},
    params:{type:"object",description:"按 desk 的 help 返回的参数操作。proof 查看已保存的学生校样。review 可交 expected 和 groups，组内用 no、uses、dependsOn 表达顺序、材料和前问。保存时外层 revision 填 materialRevision。改题时 params.revision 填 questionRevision。"},materialId:{type:"string"},ticket:{type:"string"},
    query:{type:"string",description:"find 按小问找原题。空格同时满足，| 表示同组任选，? 优先，- 排除。例如：陌生氧还 离子方程式 ?酸性 -电极。未知学情请另核对。"},offset:{type:"integer",minimum:0},
    revision:{type:"string",description:"desk 写入填 materialRevision。跨卷 find 翻页带上首次结果的 revision"},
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
export async function handleIntake(args,request){
  if(!args||typeof args!=="object"||(args.operation&&args.operation!=="work_question_intake"))throw error();
  if(args.action==="guide")return {ok:true,data:{name:"yeerba-batch-intake",guide:await batchSkill()}};
  if(args.action==="sheets"||args.action==="sheet_report"){
    const report=args.action==="sheet_report";
    if(report&&(!args.params||args.paths?.length!==1))throw error();
    if(!args.batchId||!Array.isArray(args.paths)||!args.paths.length||args.paths.length>100)throw error();
    const receipts=[];
    for(const file of args.paths){
      const form=new FormData();
      if(report)form.append("params",JSON.stringify({...args.params,operation:"grade_papers",action:"recap",batchId:args.batchId}));
      form.append("kind",report?"sheet-report":"answer-sheets");form.append("batchId",args.batchId);form.append("file",await read(file));
      const res=await request("POST",form,180000);
      if(!res.ok)return res;
      receipts.push(res.data.resource);
    }
    return {ok:true,data:{batchId:args.batchId,receipts,next:"grade_papers read"}};
  }
  if(args.action==="inbox")return {ok:true,data:{directory:await deliveryFolder(),instruction:"请宿主自行放入本次用户指定的材料副本，勿复制无关资料。用 import 传相对文件名或目录名。"}};
  if(args.action==="inspect"){
    if(!args.target||Object.keys(args).some(k=>!["action","target","tool"].includes(k))||(args.tool&&!["preview","answer_preview","review"].includes(args.tool)))throw new Error("核对时请原样传回一条命中的 target");
    return request("POST",{operation:"get_question_collection",target:args.target,tool:args.tool});
  }
  if(args.action==="suggest"){
    if(!args.target?.materialId||!args.suggestion||Object.keys(args).some(k=>!["action","target","suggestion"].includes(k)))
      throw new Error("请使用检查结果中的 target 与待核意见 suggestion");
    return request("POST",{operation:"work_question_intake",materialId:args.target.materialId,...args});
  }
  if(args.action==="find"&&args.materialId===undefined){
    if(typeof args.query!=="string"||!args.query.trim())throw new Error("请填写要查找的设问或考法");
    const {query,offset,revision}=args;const limit=args.limit==null?undefined:Math.min(args.limit,20);
    return request("POST",{operation:"get_question_collection",query,offset,limit,revision});
  }
  if(args.action!=="import"){
    if(args.action==="status"&&!args.materialId){
      const materials=[];
      for(const entry of latest){
        const r=await request("POST",{operation:"work_question_intake",action:"status",materialId:entry.materialId});
        const s=r.data?.resource;
        materials.push(r.ok&&s?{...entry,total:s.total,completed:s.completed.length,remaining:s.remaining.length,
          busy:s.busy,layout:s.layout,archiveNote:s.archiveNote,locating:s.running?.locating,partial:s.partial,held:s.held,review:s.review,notice:s.notice}:{...entry,state:"needs_attention"});
      }
      return {ok:true,data:{materials,formalWrites:0,next:materials.length?"用 materialId 查详情或领取，保留未处理项。":"旧材料请用 get_question_collection 读取已共享列表。"}};
    }
    return request("POST",{...args,operation:"work_question_intake"});
  }
  const mode=args.mode??"self";
  if(mode!=="self")throw new Error("请用 self 自主整理原卷。");
  if(!Array.isArray(args.paths)||!args.paths.length||args.paths.length>100)throw error();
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
  const all=[...files];
  const batch=args.batch===true || all.length>2;
  const guide=batch?await batchSkill():undefined;
  for(const f of all){
    const filename=path.basename(f);
    try{
      const form=new FormData();
      form.set("file",await read(f));
      if(args.answer)form.set("answer",await read(args.answer));
      form.set("mode",mode);
      if(batch)form.set("batch","1");
      const reply=await request("POST",form,300000);
      receipts.push({filename,answer:args.answer?path.basename(args.answer):undefined,
        ...(reply.ok?reply.data.resource:{state:"not_saved",notice:"请检查 叶儿粑 收题权限、格式或文件大小。"})});
    }catch{receipts.push({filename,state:"check_status",notice:"文件或连接异常。请检查来源材料，已完成部分保留。"})}
  }
  latest=receipts.filter(r=>r.materialId&&r.state!=="duplicate").map(({filename,materialId,reviewPath})=>({filename,materialId,reviewPath}));
  return {ok:receipts.some(r=>!!r.materialId),data:{receipts,formalWrites:0,...(batch?{skill:"yeerba-batch-intake",guide}:{}),next:"self 用 desk 查工具并自主交稿。用 status 查进度。已收文件不用再传。"}};
}
