import { afterEach, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { assertSafeTestDatabaseUrl } from "../../scripts/test-environment";
import { prisma } from "@/lib/prisma";
import { storeQuestionAsset } from "@/services/question-asset-storage";
import { ingestSourceMaterial, reviseQuestionVersion } from "@/services/question-capture-service";
import { registerDelivery, workQuestionIntake } from "@/services/intake-work";
import { readCollection, updateReview } from "@/services/material-review";
import { readMaterialMeta } from "@/services/source-questions";
import { reviewKey, searchSharedTasks } from "@/services/shared-candidate-search";
import { materializePick } from "@/services/live-basket";
import { pickItem } from "@/lib/contracts/editable-paper";
import { prepareTeacherDraft } from "@/services/editable-paper-service";
import { readPaperCatalog } from "@/services/paper-catalog-service";
import { appearanceImages, bindVersionImages } from "@/lib/question-bank/paper-images";
import { paperDesk } from "@/services/paper-desk";
import { buildTestPdf } from "./synthetic-paper";

const test = "test-question-figures-";
const documents: string[] = [], assets: string[] = [], pins: string[] = [];
const picture = (width:number, color:string) =>
  sharp({create:{width,height:300,channels:3,background:color}}).png().toBuffer();
const call = { operation: "get_question_collection" };
beforeEach(() => {
  assertSafeTestDatabaseUrl();
  vi.stubEnv("YEERBA_AGENT_BANK_READ","1");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await prisma.questionBasketRevision.deleteMany({where:{requestKey:{in:pins.map(id=>"pin:"+id)}}});
  await prisma.question.deleteMany({where:{appearances:{some:{materialId:{in:documents}}}}});
  await prisma.sourceMaterial.deleteMany({where:{id:{in:documents}}});
  await prisma.questionAsset.deleteMany({where:{id:{in:assets}}});
  documents.length=assets.length=pins.length=0;
});

it("按题绑定局部图，选项与版本可找回；文字权限、裁图权限和整卷读取相互独立", async () => {
  const buffer=buildTestPdf([[{x:50,y:730,text:"合成图示测试样例"}]]);
  const ing=await ingestSourceMaterial({title:test+"diagram",mimeType:"application/pdf",buffer,
    pageImages:[await picture(500,"#628b90")]});
  const id=ing.material.id;
  documents.push(id);assets.push(...ing.pageRasterAssetIds,ing.material.fileAssetId);
  const row=async()=>prisma.sourceMaterial.findUniqueOrThrow({where:{id}});
  const revision=async()=>reviewKey((await row()).pagesJson);
  registerDelivery(id,test,await revision(),{});
  const run=async(tool:"paper"|"draft"|"review"|"preview",params:Record<string,unknown>)=>
    workQuestionIntake({operation:"work_question_intake",materialId:id,action:"desk",tool,params,revision:await revision()},{client:test});
  await run("paper",{page:1});
  await run("review",{expected:["组甲-2"]});
  const regions=[{page:1,top:50,bottom:900,left:50,right:950}];
  const fig={page:1,top:300,bottom:500,left:100,right:400,ref:"fig-B"};
  const input={no:"组甲-2",rawLabel:"2",stem:"选择合成图示测试样例。",regions,
    options:["A. 甲","B. 比较 ![图](fig-B) 的两端","C. 丙"],figures:[fig],brief:"合成图示测试"};
  let previous:string|undefined;
  for(const figures of [[{...fig,left:0}], [{...fig,ref:"fig-A"}], [fig,fig], [{...fig,...regions[0]}], [{...fig,top:-1}]]) {
    const loose=await run("draft",{...input,figures,revision:previous});
    expect(loose).toMatchObject({received:1});
    if(!("content" in loose)||!loose.content||!("text" in loose.content[0]))throw Error("未收到局部疑点");
    const receipt=JSON.parse(loose.content[0].text);
    expect(receipt.notes.length).toBeGreaterThan(0);
    previous=receipt.questionRevision;
    const saved=(await readMaterialMeta((await row()).pagesJson)).questions[0];
    expect(saved.diagramRefs).toEqual([]);
    expect(saved.options).toEqual(["A. 甲","B. 比较 [缺图] 的两端","C. 丙"]);
  }
  expect(await run("draft",{...input,revision:previous})).toMatchObject({received:1});
  const meta=await readMaterialMeta((await row()).pagesJson);
  const q=meta.questions[0],ref=q.diagramRefs[0],asset=meta.embeddedImageAssetMap[ref];
  assets.push(asset);
  expect(q.options[1]).toContain("("+ref+")");
  expect(q.figureRegions?.[ref]).toMatchObject({page:1,w:150,h:60});
  const archived=await prisma.question.findFirstOrThrow({where:{appearances:{some:{materialId:id}}},include:{versions:{orderBy:{versionNumber:"asc"}}}});
  const version=archived.versions.find(v=>v.id===archived.currentVersionId)!;
  expect(archived.versions[0].optionsJson).toContain("[缺图]");
  expect(JSON.parse(archived.versions[0].diagramAssetIdsJson)).toEqual([]);
  expect(version.versionNumber).toBeGreaterThan(1);
  expect(JSON.parse(version.diagramAssetIdsJson)).toEqual([asset]);
  const preview=await run("preview",{no:q.questionNo});
  if (!("content" in preview) || !Array.isArray(preview.content)) throw Error("no preview");
  expect(preview.content.map(c=>c.type)).toEqual(["text","image","text","image"]);
  const latest=async()=>(await searchSharedTasks("合成图示测试",0,10,undefined,id)).items[0].target;
  const before=await latest();
  expect(await readCollection({...call,target:before})).toMatchObject({canPreview:false,previewReason:expect.stringContaining("文字")});
  await expect(readCollection({...call,target:before,tool:"preview"})).rejects.toMatchObject({status:403});
  await updateReview(id,{action:"share",shared:true,shareCrops:true,revision:before.revision});
  const target=await latest();
  const current=await readCollection({...call,target,tool:"preview"});
  expect(current).toMatchObject({canPreview:true,versionId:version.id,previewIndex:[{index:1,locations:["选项 B"]}]});
  if (!("content" in current) || !current.content) throw Error("image missing");
  const got=await sharp(Buffer.from(current.content[0].data,"base64")).metadata();
  expect([got.width,got.height]).toEqual([150,60]);
  await expect(readCollection({...call,target,tool:"answer_preview"})).rejects.toMatchObject({status:403});
  const tray=await materializePick(prisma,{target},"agent");
  pins.push(tray.candidateRef!);
  expect(tray.options[1]).toContain("("+asset+")");
  expect(tray.images).toEqual([asset]);
  const view=await prepareTeacherDraft(prisma,{title:test,items:[pickItem(tray)]});
  expect(view.issues[0].blockers).toEqual([]);
  expect(view.body.items[0].options[1]).toBe(tray.options[1]);
  const catalog=await readPaperCatalog({searchText:"合成图示测试"},0);
  const found=catalog.items.find(i=>i.id===version.questionId);
  expect(found && "display" in found && found.display?.options[1]).toContain("("+asset+")");
  await updateReview(id,{action:"share",shared:false,revision:target.revision});
  await expect(readCollection({...call,target,tool:"preview"})).rejects.toMatchObject({status:403});
  await expect(run("draft",input)).rejects.toMatchObject({status:403});
  expect(await prisma.questionVersion.count({where:{questionId:version.questionId}})).toBe(2);
});

it("教师无需给助教开权限就能在自己的题篮核对图题，混页内容不自动整张印出",async()=>{
  const buffer=buildTestPdf([[{x:40,y:706,text:"合成示意表"}]]);
  const ing=await ingestSourceMaterial({title:test+"local",mimeType:"application/pdf",buffer,
    pageImages:[await picture(600,"#375f88")]});
  const materialId=ing.material.id;
  documents.push(materialId);assets.push(...ing.pageRasterAssetIds,ing.material.fileAssetId);
  const row=async()=>prisma.sourceMaterial.findUniqueOrThrow({where:{id:materialId}});
  const revision=async()=>reviewKey((await row()).pagesJson);
  registerDelivery(materialId,test,await revision(),{});
  const run=async(tool:"paper"|"draft"|"review",params:Record<string,unknown>)=>
    workQuestionIntake({operation:"work_question_intake",materialId,action:"desk",tool,params,revision:await revision()},{client:test});
  await run("paper",{page:1,view:"image"});
  await run("review",{expected:[1,2]});
  await run("draft",{no:1,stem:"查看合成表。",figure:true,regions:[{page:1,top:40,bottom:450}],options:["A. 甲","B. 乙"]});
  await run("draft",{no:2,stem:"1. 比较图示\n2. 另一题\n3. 第三题",figure:true,regions:[{page:1,top:455,bottom:950}]});
  vi.stubEnv("YEERBA_AGENT_BANK_READ","0");
  const saved=await prisma.questionSourceAppearance.findMany({where:{materialId},orderBy:{position:"asc"},
    select:{questionId:true,question:{select:{currentVersionId:true}}}});
  expect(saved).toHaveLength(2);
  for(const [n,s] of saved.entries()){
    const item={questionId:s.questionId,versionId:s.question.currentVersionId!};
    await expect(materializePick(prisma,item,"agent")).rejects.toMatchObject({status:403});
    const local=await materializePick(prisma,item,"teacher");
    pins.push(local.candidateRef!);assets.push(...local.images);
    if(n===0){
      expect(local.scan).toBe("![]("+local.images[0]+")");
      expect(pickItem(local)).toMatchObject({stem:local.scan,options:[]});
    } else {
      expect(local.scan).toBeUndefined();
      expect(local.images).toHaveLength(0);
      expect(local.warning).toContain("核对");
    }
  }
  expect((await readMaterialMeta((await row()).pagesJson)).review?.shared).toBeFalsy();
});

it("改图仍保留原卷答案，重开后可按同一坐标再改，历史版本使用自己的图",async()=>{
  const buffer=buildTestPdf([[{x:46,y:716,text:"合成实验两图比较。"}],[{x:50,y:720,text:"合成答案"}]]);
  const ing=await ingestSourceMaterial({title:test+"correct",mimeType:"application/pdf",buffer,
    pageImages:[await picture(520,"#776699"),await picture(520,"#ff9abb")]});
  const materialId=ing.material.id;
  documents.push(materialId);assets.push(...ing.pageRasterAssetIds,ing.material.fileAssetId);
  const row=async()=>prisma.sourceMaterial.findUniqueOrThrow({where:{id:materialId}});
  const revision=async()=>reviewKey((await row()).pagesJson);
  registerDelivery(materialId,test,await revision(),{});
  async function desk(tool:"paper"|"draft"|"review"|"deliver",params:Record<string,unknown>){
    const result=await workQuestionIntake({operation:"work_question_intake",materialId,action:"desk",
      tool,params,revision:await revision()},{client:test});
    if(!("content" in result)||!result.content || (("isError" in result) && result.isError))
      throw Error(JSON.stringify("content" in result ? result.content : result));
    if (tool==="paper") {
      expect(result.content.some(c=>c.type==="image")).toBe(true);
      return;
    }
    const first=result.content.find(c=>c.type==="text");
    if(!first || !("text" in first)) throw Error(tool);
    return JSON.parse(first.text);
  }
  await desk("paper",{page:1,view:"image"});await desk("paper",{page:2,view:"image"});
  await desk("review",{expected:[1]});
  const fig={ref:"fig-A",page:1,left:100,right:320,top:300,bottom:500};
  const input={no:1,regions:[{page:1,top:25,bottom:950}],stem:"观察合成实验 ![图](fig-A) 的现象。",
    figures:[fig],brief:"合成实验"};
  await desk("draft",input);
  await desk("deliver",{items:[{no:1,printed:"合成答案",answerPage:2,printedAnalysis:"合成解析"}]});
  const review=async()=>(await desk("review",{nos:[1]})).questions[0];
  const first=await review();
  expect(first.figures).toEqual([{...fig,ref:expect.stringMatching(/^crop-/)}]);
  expect(first.printed).toBe("合成答案");
  const edit={...input,revision:first.revision,stem:first.stem,figures:[{...first.figures[0],right:420}]};
  await desk("draft",edit);
  const next=await review();
  expect(next).toMatchObject({printed:"合成答案",printedAnalysis:"合成解析",answerPages:[2,2]});
  expect(next.figures[0].ref).not.toBe(first.figures[0].ref);
  expect(next.figures[0].right).toEqual(420);
  const appearance=await prisma.questionSourceAppearance.findFirstOrThrow({where:{materialId}});
  const versions=await prisma.questionVersion.findMany({where:{questionId:appearance.questionId},orderBy:{versionNumber:"asc"}});
  const bindings=appearanceImages([appearance]);
  assets.push(...bindings.map(i=>i.id));
  expect(new Set(bindings.map(i=>i.id)).size).toBe(2);
  for(const version of versions){
    const [id]=JSON.parse(version.diagramAssetIdsJson);
    expect(bindVersionImages(version,bindings).stem).toContain("("+id+")");
  }
  await desk("draft",{...input,stem:"另一道合成问题。",figures:[],revision:next.revision});
  expect((await review()).printed).toBeNull();
});

it("已收录图按题面与解析分开请求，不把教师图串入学生卷",async()=>{
  const a=await storeQuestionAsset(await picture(111,"#336699"),"diagram_crop","image/png");
  const b=await storeQuestionAsset(await picture(150,"#993366"),"diagram_crop","image/png");
  assets.push(a.id,b.id);
  const id=test+"bank",versionId=id+"-v";
  const opts=["A. ![图]("+a.id+")","B. 测试二"];
  const analysis="![解析]("+b.id+")";
  await prisma.question.create({data:{id,currentVersionId:versionId,reviewState:"recorded",versions:{create:{
    id:versionId,stemText:test,versionNumber:1,createdBy:"teacher",changeKind:"initial_capture",
    optionsJson:JSON.stringify(opts),analysisText:analysis,diagramAssetIdsJson:JSON.stringify([b.id,a.id])}}}});
  try{
    const [hit]=(await searchSharedTasks(test+"",0,100)).items.filter(i=>i.questionId===id);
    expect(hit).toBeDefined();
    const {target}=hit;
    const preview=await readCollection({...call,target,tool:"preview"});
    const answer=await readCollection({...call,target,tool:"answer_preview"});
    expect(preview).toMatchObject({canPreviewAnswer:true,previewIndex:[{index:1,locations:["选项 A"]}]});
    expect(answer).toMatchObject({previewIndex:[{index:1,locations:["解析"]}]});
    for(const [index,result] of [preview,answer].entries()){
      if (!("content" in result) || !result.content) throw Error("image missing");
      expect(result.content).toHaveLength(1);
      expect((await sharp(Buffer.from(result.content[0].data,"base64")).metadata()).width).toBe(index?150:111);
    }
    await prisma.questionAsset.update({where:{id:a.id},data:{assetKind:"response_crop"}});
    expect(await readCollection({...call,target})).toMatchObject({canPreview:false,canPreviewAnswer:true});
    await expect(readCollection({...call,target,tool:"preview"})).rejects.toMatchObject({status:403});
    vi.stubEnv("YEERBA_AGENT_BANK_READ","0");
    await expect(readCollection({...call,target,tool:"preview"})).rejects.toMatchObject({status:403});
  }finally{await prisma.question.delete({where:{id}})}
});

it("已收录的独立题图继续可查，原卷下的作答批次和整页不会随题传出", async()=>{
  const ing=await ingestSourceMaterial({title:test+"recorded",mimeType:"application/pdf",
    buffer:buildTestPdf([[{x:48,y:733,text:"合成无作答原件"}]]),pageImages:[await picture(480,"#112277")]});
  const materialId=ing.material.id;
  const crop=await storeQuestionAsset(await picture(102,"#765433"),"question_crop","image/png");
  documents.push(materialId);assets.push(crop.id,...ing.pageRasterAssetIds,ing.material.fileAssetId);
  const id=test+"with-batch",versionId=id+"-v";
  await prisma.question.create({data:{id,currentVersionId:versionId,reviewState:"recorded",versions:{create:{
    id:versionId,stemText:"合成已收题照片",versionNumber:1,createdBy:"teacher",changeKind:"initial_capture",
    originalImageAssetId:crop.id,diagramAssetIdsJson:JSON.stringify([crop.id])}},
    appearances:{create:{materialId,questionNo:"1",locatorFingerprint:id}}}});
  const b=await prisma.paperIntakeBatch.create({data:{sourceMaterialId:materialId,idempotencyKey:id,title:"合成批次"}});
  try{
    const [hit]=(await searchSharedTasks("合成已收题照片",0,10,undefined,materialId)).items;
    const args={...call,target:hit.target,tool:"preview"};
    const opened=await readCollection(args);
    expect(opened).toMatchObject({canPreview:true,previewIndex:[{locations:["整题原图"]}]});
    if(!("content" in opened)||!opened.content)throw Error("no preview");
    expect(opened.content).toHaveLength(1);
    expect((await sharp(Buffer.from(opened.content[0].data,"base64")).metadata()).width).toBe(102);
    const source=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:materialId}});
    const updated=JSON.stringify({...JSON.parse(source.pagesJson),review:{excludeAgentSearch:true}});
    await prisma.sourceMaterial.update({where:{id:materialId},data:{pagesJson:updated}});
    await expect(readCollection(args)).rejects.toMatchObject({status:403});
    const answerOnly=await reviseQuestionVersion({questionId:id,expectedVersionId:versionId,
      changeKind:"content_revision",createdBy:"teacher",answerText:"合成解答"});
    const sourceVersion=await prisma.questionVersion.findUniqueOrThrow({where:{id:answerOnly.version.id}});
    expect(bindVersionImages(sourceVersion,[]).scan).toBe("![]("+crop.id+")");
    const fixed=await reviseQuestionVersion({questionId:id,expectedVersionId:answerOnly.version.id,
      changeKind:"content_revision",createdBy:"teacher",stemText:"教师修订后的合成新题"});
    expect(fixed.version.originalImageAssetId).toBe(crop.id);
    expect(fixed.version.diagramAssetIds).toEqual([]);
    expect(fixed.version.answerText).toBe("合成解答");
    const prev=await prisma.questionVersion.findUniqueOrThrow({where:{id:versionId}});
    expect(bindVersionImages(prev,[]).scan).toBe("![]("+crop.id+")");
  }finally{await prisma.paperIntakeBatch.delete({where:{id:b.id}})}
});

it("分页 Word 同时保留原文段号，不能用原文读取冒充已看过全部页图",async()=>{
  const p={pageNumber:1,width:600,height:800,textLines:[],diagramHints:[],hasText:false};
  const paper={version:1,questions:[],pages:[p],pageRasterAssetIds:["test-page"],needsManualRegion:false,
    manualRegionReason:null,embeddedImageAssetMap:{},word:{paragraphs:["合成用量 12.5%","合成配图说明"],previewWarning:"分页缺字"}};
  const desk=paperDesk(paper,undefined,undefined,new Map(),async()=>{},()=>{});
  const result=await desk.call("paper",{view:"word",fromLine:1,toLine:1});
  expect(JSON.stringify(result)).toContain("[1] 合成用量 12.5%");
  expect(JSON.stringify(result)).not.toContain("合成配图说明");
  expect(await desk.call("draft",{no:1,regions:[{page:1,top:100,bottom:400}],stem:"测试未见原页"}))
    .toMatchObject({isError:true});
});

it("自由分段随版本保存，可按自定标识交回，摘问只带必要原图、同问条件与选项",async()=>{
  const buffer=buildTestPdf([[{x:50,y:740,text:"合成材料，仅供图文分段。"}]]);
  const ing=await ingestSourceMaterial({title:test+"blocks",mimeType:"application/pdf",buffer,pageImages:[await picture(600,"#5b90ba")]});
  const materialId=ing.material.id;
  documents.push(materialId);assets.push(...ing.pageRasterAssetIds,ing.material.fileAssetId);
  const read=async()=>prisma.sourceMaterial.findUniqueOrThrow({where:{id:materialId}});
  const revision=async()=>reviewKey((await read()).pagesJson);
  registerDelivery(materialId,test,await revision(),{});
  const callDesk=async(tool:"draft"|"review"|"deliver"|"paper",params:Record<string,unknown>)=>
    workQuestionIntake({operation:"work_question_intake",materialId,action:"desk",tool,params,revision:await revision()},{client:test});
  await callDesk("paper",{page:1});
  await callDesk("review",{expected:["片段","合成","图题"]});
  const regions=[{page:1,top:10,bottom:900}];
  const blocks=[
    {id:"first",kind:"过程",text:"第一段 观察叶片。"},
    {id:"a",part:"甲",uses:["first"],text:"甲 画出示意图。"},
    {id:"second",text:"第二段 另一幅图。![图](fig-ab)"},
    {id:"b",part:"乙",text:"乙 从图中找点。",uses:["second"]},
    {id:"c",part:"丙",text:"丙 判断形状。",uses:[],dependsOn:["b"],options:["A. 圆","B. 方"]},
  ];
  await expect(callDesk("draft",{no:"合成",blocks,regions,brief:"合成图文题",
    figures:[{page:1,top:580,bottom:750,left:40,right:450,ref:"fig-ab"}]})).resolves.toMatchObject({received:1});
  const saved=await readMaterialMeta((await read()).pagesJson);
  assets.push(...Object.values(saved.embeddedImageAssetMap));
  expect(saved.questions[0].outline?.spans).toHaveLength(5);
  await expect(callDesk("draft",{no:"片段",regions,stem:"保留这段文字 ![待补](fig-abc)"})).resolves.toMatchObject({received:2});
  await expect(callDesk("draft",{no:"图题",regions:[{page:1,top:200,bottom:660}],brief:"原图归档"})).resolves.toMatchObject({received:3});
  const combined=await readMaterialMeta((await read()).pagesJson);
  expect(combined.questions.find(q=>q.questionNo==="片段")?.stemText).toContain("保留这段文字 [缺图]");
  expect(combined.questions.find(q=>q.questionNo==="图题")?.stemText).toMatch(/!\[原题\]\(crop-/);
  assets.push(...Object.values(combined.embeddedImageAssetMap));
  const done=await callDesk("deliver",{items:[{no:"合成",parts:[{ref:"c",labels:{exam_pattern:["判断图形"]}}]},{no:"片段"},{no:"图题"}]});
  expect(done).toMatchObject({complete:true,coverage:{repairs:expect.arrayContaining([expect.objectContaining({no:"片段"})])}});
  const final=await readMaterialMeta((await read()).pagesJson);
  expect(final.intake?.suggestions?.["合成"].labels[0].part).toBe("丙");
  const hit=await searchSharedTasks("判断形状",0,10,undefined,materialId);
  const target=hit.items[0].target;
  expect(target.part).toBe("丙");
  const selected=await materializePick(prisma,{target,excerpt:true},"agent");
  pins.push(selected.candidateRef!);
  expect(selected.stem).toContain("第二段");
  expect(selected.stem).toContain("乙 从图中找点");
  expect(selected.stem).toContain("B. 方");
  expect(selected.stem).not.toContain("叶片");
  expect(selected.images).toHaveLength(1);
  const single=await callDesk("review",{nos:["合成"]});
  if(!("content" in single)||!single.content||!("text" in single.content[0]))throw Error("未读回草稿");
  const row=JSON.parse(single.content[0].text).questions[0];
  await expect(callDesk("draft",{no:"合成",stem:row.stem,regions,revision:row.revision,brief:"同题补充条件"})).resolves.toMatchObject({received:3});
  expect((await readMaterialMeta((await read()).pagesJson)).questions.find(q=>q.questionNo==="合成")?.outline?.spans).toHaveLength(5);
});
