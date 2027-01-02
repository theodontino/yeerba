import {saveMaterialQuestions, readMaterialMeta} from "@/services/source-questions";
import {importQuestion} from "@/services/import-question";
import {expect,it,afterEach,vi} from "vitest";
import {prisma} from "@/lib/prisma";
import {agentPaperWorkflow,teacherBasket,readDraft,approveDraft,exportComposedPaper} from "@/services/editable-paper-service";
import {readTray,changeTray} from "@/services/live-basket";
import {excerptText} from "@/services/picked-candidates";
import {searchSharedTasks} from "@/services/shared-candidate-search";
import {AgentOperationSchema} from "@/lib/agent-operations";
import type {Tray} from "@/lib/contracts/live-basket";
import {execFileSync} from "node:child_process";
const prefix="test-tray-";
const v=prefix+"v",q=prefix+"q";
const id=prefix+"src";
const request=(action:string,args:object={})=>agentPaperWorkflow(prisma,AgentOperationSchema.parse({operation:"paper_draft",action,...args}));
afterEach(async()=>{
  vi.unstubAllEnvs();
  const revisions=await prisma.questionBasketRevision.findMany({where:{OR:[{ownerKey:"local_teacher:tray",requestKey:{contains:prefix}},{ownerKey:"local_teacher:source-pin",selectionJson:{contains:prefix}},{requestKey:{startsWith:"paper:teacher:tray-"+prefix}}]}});
  const filter={in:revisions.map(x=>x.id)};
  await prisma.paperSetRevision.deleteMany({where:{basketRevisionId:filter}});
  await prisma.questionBasketRevision.deleteMany({where:{id:filter}});
  await prisma.question.deleteMany({where:{OR:[{id:q},{versions:{some:{stemText:{contains:prefix}}}}]}});
  await prisma.question.deleteMany({where:{appearances:{some:{materialId:id}}}});
  await prisma.sourceMaterial.deleteMany({where:{id}});
  await prisma.questionAsset.deleteMany({where:{id}});
});
async function setup(sharedStemText="合成公共条件"){
 vi.stubEnv("YEERBA_AGENT_BANK_READ","1");
 await prisma.question.create({data:{id:q,subject:"chemistry",currentVersionId:v,versions:{create:{
   id:v,versionNumber:1,stemText:prefix+"正式题",answerText:"教师专有答案甲",createdBy:"teacher",changeKind:"initial_capture"}}}});
 await prisma.questionAsset.create({data:{id,assetKind:"source_material",mimeType:"application/pdf",sha256:id,sizeBytes:1,relativeLocator:"question-assets/"+id+".pdf"}});
 const stemText=prefix+"（1）计算样品质量。\n（2）写出指定反应的离子方程式。";
 const question={questionNo:"1",rawLabel:"1",qSeq:1,sectionIdx:0,sharedStemText,stemText,options:[],answerText:null,analysisText:null,
  hasSharedStem:true,hasCrossPage:false,hasLeakMarkers:false,pageStart:1,pageEnd:1,regions:[],diagramRefs:[],visualCount:0};
 const material=await prisma.sourceMaterial.create({data:{id,sourceKind:"pdf",fileAssetId:id,title:prefix,mimeType:"application/pdf",sha256:id,pageCount:1,
  pagesJson:JSON.stringify({questions:[question],pages:[],intake:{briefs:{"1":{text:"合成流程独立设问",keywords:["沉淀分离"]}}}})}});
 await saveMaterialQuestions(material,await readMaterialMeta(material.pagesJson),"teacher");
 const result=await searchSharedTasks("计算样品质量",0,20,undefined,id);
 return result.items[0].target;
}
it("同篮推荐、换手、冲突、默认清空、恢复与正式双版输出",async()=>{
 const target=await setup();
 expect((await searchSharedTasks("沉淀分离",0,20,undefined,id)).items[0].description).toContain("合成流程");
 const req={requestKey:prefix+"rec",expectedRevision:0,title:prefix,picks:[{target,reason:"课堂开场"},{questionId:q,versionId:v}]};
 const r=await request("recommend",req);
 expect(r).toMatchObject({basket:{total:2,revision:1}});
 expect(await request("recommend",req)).toMatchObject({reused:true});
 const b=await readTray(prisma,"teacher")as Tray;
 expect(b.items[0].warning).toContain("答案待补");
 const edit={action:"arrange",expectedRevision:1,order:b.items.map(x=>x.key).reverse(),requestKey:prefix+"ord"};
 await teacherBasket(prisma,edit);
 await expect(request("recommend",{...req,requestKey:prefix+"old"})).rejects.toThrow();
 const make={action:"generate",expectedRevision:2,requestKey:prefix+"make"};
 const h=await teacherBasket(prisma,make);expect(h.basket.items).toHaveLength(0);
 expect((await teacherBasket(prisma,make)).draftId).toEqual(h.draftId);
 const d=await readDraft(prisma,h.draftId!,"teacher");
 expect(d.body.items.map(i=>i.kind)).toEqual(["bank","candidate"]);
 expect(d.initial?.recommended[0].reason).toBe("课堂开场");
 expect(await request("read",{draftId:d.draftId})).toMatchObject({revision:1,selectedAtCreation:[2,1]});
 expect(d.issues.flatMap(i=>i.blockers)).toEqual([]);
 expect((await teacherBasket(prisma,{action:"restore",expectedRevision:3,requestKey:prefix+"restore"})).basket.items).toHaveLength(2);
 const approve={draftId:d.draftId,expectedRevision:1,digest:d.digest,collect:[d.body.items[1].itemId],requestKey:prefix+"approve"};
 const a=await approveDraft(prisma,approve,{actorId:"local_teacher",role:"teacher"});
 for(const mode of ["teacher","student"]as const){
   const data=await exportComposedPaper(prisma,{paperId:a.id,mode},{role:"teacher",actorId:"local_teacher"});
   expect(data.subarray(0,4).toString()).toBe("%PDF");
   if(process.platform!=="darwin")continue;
   const text=execFileSync("pdftotext",["-","-"],{input:data}).toString().replace(/\s/g,"");
   expect(text).toContain("合成公共条件");
   expect(text.includes("教师专有答案甲")).toBe(mode==="teacher");
 }
},50000);
it("教师私有篮不允许覆盖，撤回原卷后生成失败仍留篮",async()=>{
 const target=await setup();
 await changeTray(prisma,{action:"add",picks:[{target}],expectedRevision:0,requestKey:prefix+"one"},"teacher");
 await expect(request("recommend",{requestKey:prefix+"two",expectedRevision:1,picks:[{target}]})).rejects.toThrow();
 await prisma.sourceMaterial.update({where:{id},data:{pagesJson:"{}"}});
 await expect(teacherBasket(prisma,{action:"generate",expectedRevision:1,requestKey:prefix+"gen"})).rejects.toThrow();
 expect((await readTray(prisma,"teacher") as Tray).items).toHaveLength(1);
});

it("摘问保留未知图片的缺口，不把外来路径或其他材料 ID 当成授权图",async()=>{
 const target=await setup("合成公共条件 ![未核图](assets/foreign.png)");
 const req={requestKey:prefix+"img",expectedRevision:0,picks:[{target,excerpt:true,reason:"核对这一步"}]};
 await request("recommend",req);
 const b=await readTray(prisma,"teacher") as Tray;
 expect(b.items[0].stem).toContain("[缺图]");
 expect(b.items[0].stem).not.toContain("foreign");
 expect(b.items[0].images).toEqual([]);
 expect(b.items[0].warning).toContain("原图待核");
 const draft=await teacherBasket(prisma,{action:"generate",expectedRevision:1,requestKey:prefix+"picture"});
 expect(JSON.stringify((await readDraft(prisma,draft.draftId!,"teacher")).issues)).toContain("题图缺失");
});

it("同一批接收 20 项推荐，包含旧收件箱、正式题与材料摘问，随后能接续",async()=>{
 const target=await setup();
 for(let i=0;i<18;i++)await prisma.$transaction(tx=>importQuestion(tx,{
   id:prefix+"legacy"+i,materialId:id,fingerprint:prefix+"legacy"+i,imagesJson:"[]",issues:"[]",
   originalJson:JSON.stringify({q_num:String(i+3),stem:"合成混选题"+i+"，写出离子方程式。",options_json:"[]"})
 }));
 const legacy=(await searchSharedTasks("合成混选题",0,20,undefined,id)).items;
 expect(legacy).toHaveLength(18);
 const req={requestKey:prefix+"legacy-mix",title:prefix,expectedRevision:0,picks:[
   {target,excerpt:true},{questionId:q,versionId:v},...legacy.map(x=>({target:x.target}))]};
 expect(await request("recommend",req)).toMatchObject({basket:{total:20,revision:1}});
 expect(await request("basket")).toMatchObject({basket:{total:20,revision:1}});
 const draft=await teacherBasket(prisma,{action:"generate",expectedRevision:1,requestKey:prefix+"gen-mix"});
 expect((await readDraft(prisma,draft.draftId!,"teacher")).body.items).toHaveLength(20);
},45000);

it("摘取子问时保留该组条件，去掉无关的空序号",()=>{
 const original="合成总题。\n(1)第一组条件。\n①写出物质甲。\n②求浓度。\n(2)另给乙为两份。\n①计算体积。";
 const text=excerptText("",original,[],"(2)①","计算体积。");
 expect(text).toContain("另给乙为两份");
 expect(text).not.toContain("物质甲");
 expect(text).not.toContain("①");
});

it("共享篮的一条来源失效时保留其余推荐，隐藏失效项，教师仍可核对",async()=>{
 const target=await setup();
 await request("recommend",{expectedRevision:0,requestKey:prefix+"two-picks",picks:[
   {target,reason:"不应回传已撤回理由"},{questionId:q,versionId:v,reason:"测试保留"}]});
 await prisma.sourceMaterial.update({where:{id},data:{pagesJson:"{}"}});
 const {basket}=await request("basket") as {basket:unknown};
 expect(basket).toMatchObject({total:2,unavailablePositions:[1],
   items:[{position:2,initialPosition:2,reason:"测试保留"}]});
 expect(JSON.stringify(basket)).not.toMatch(/撤回理由|计算样品|合成公共条件/);
 vi.stubEnv("YEERBA_AGENT_BANK_READ","0");
 const revoked=await request("basket");
 expect(revoked).toMatchObject({basket:{items:[],unavailablePositions:[1,2]}});
 expect(JSON.stringify(revoked)).not.toMatch(/测试保留|正式题|撤回理由/);
 vi.stubEnv("YEERBA_AGENT_BANK_READ","1");
 const teacher=await readTray(prisma,"teacher") as Tray;
 expect(teacher.items[0].warning).toContain("来源有变化");
 await expect(teacherBasket(prisma,{action:"generate",expectedRevision:1,requestKey:prefix+"invalid"})).rejects.toThrow();
 expect((await readTray(prisma,"teacher") as Tray).items).toHaveLength(2);
});

it("按序号回答时带回同组备选，不把下一问混进来",()=>{
 const stem="合成材料。\n(1)现有：①甲；②乙；③丙；其中可用的是____（填序号）。\n(2)请解释原因。";
 const text=excerptText("",stem,[],"(1)③","丙；其中可用的是____（填序号）。");
 expect(text).toContain("①甲；②乙；③丙");
 expect(text).not.toContain("解释原因");
 expect(text.match(/①甲/g)).toHaveLength(1);
});
