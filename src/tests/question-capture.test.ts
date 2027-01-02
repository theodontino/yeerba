import { buildTestPdf } from "./synthetic-paper";
import { originalWordParagraphs, updateReview,reviewKey } from "@/services/material-review";
import { spawnSync } from "node:child_process";
import { assertSafeTestDatabaseUrl } from "../../scripts/test-environment";
import { getQuestionDetail as getImportedQuestion, queryQuestions } from "@/services/question-response-service";
import { studentMediaRoot } from "@/services/student-media-storage";
import { QuestionSourceAppearanceDtoSchema } from "@/lib/contracts/question-bank";
import { AgentOperationSchema } from "@/lib/agent-operations";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { buildMinimalZip } from "./synthetic-word";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { assertSheetDrafts } from "./assert-sheet-drafts";
import { parseSourceMaterial } from "@/lib/question-bank/paper-parser";
import { readQuestionAsset, storeQuestionAsset, studentCrop } from "@/services/question-asset-storage";
import { intakeContentIssue } from "@/lib/question-bank/intake-analysis";
import {
  StudentAnswerLeakError,
  addQuestionAnnotation,
  captureQuestionFromMaterial,
  confirmQuestionCaptureRegions,
  getQuestionDetail,
  ingestSourceMaterial,
  reviseQuestionVersion,
} from "@/services/question-capture-service";
import { importFromChemQb } from "../../scripts/import-from-chem-qb";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as {
  DatabaseSync: new (filePath: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...args: unknown[]): void };
    close(): void;
  };
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function makePng(width: number, height: number, color: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer();
}

function buildSampleDocx(pngBuffer: Buffer): Buffer {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    <w:p><w:r><w:t>1. 实验室用浓 </w:t></w:r>
      <w:r><w:t>H</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>2</w:t></w:r>
      <w:r><w:t>SO</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r>
      <w:r><w:t> 制备 </w:t></w:r>
      <w:m><m:oMath><m:sSub><m:e><m:r><m:t>SO</m:t></m:r></m:e><m:sub><m:r><m:t>2</m:t></m:r></m:sub></m:sSub></m:oMath></w:m>
      <w:r><w:t>，检测 </w:t></w:r>
      <w:r><w:t>SO</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2-</w:t></w:r>
      <w:r><w:t> 如图1所示。</w:t></w:r>
    </w:p>
    <w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
    <w:p><w:r><w:t>A. 紫色石蕊变红</w:t></w:r></w:p>
    <w:p><w:r><w:t>B. 品红溶液褪色</w:t></w:r></w:p>
    <w:p><w:r><w:t>【学生作答】我选A（不应混入干净题面）</w:t></w:r></w:p>
    <w:p><w:r><w:t>【答案】B</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig1.png"/>
</Relationships>`;

  return buildMinimalZip([
    { name: "word/document.xml", data: Buffer.from(docXml, "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(relsXml, "utf8") },
    { name: "word/media/fig1.png", data: pngBuffer },
  ]);
}
describe("question-capture & chem-qb import", () => {
  it("教师版横线上的答案从题面和学生裁图中移除，不改原图", async()=>{
    const buffer=buildTestPdf([[
      {x:32,y:750,text:"1. 补写完整反应式"},
      {x:30,y:690,text:"_____________________"},
      {x:40,y:690,text:"2H2+O2=2H2O"},
      {x:30,y:610,text:"2. 配平 H2+O2=H2O"},
    ]]);
    const {questions,pages}=await parseSourceMaterial({title:"test-overlay",buffer,mimeType:"application/pdf",pageImages:[await makePng(612,792,{r:0,g:0,b:0})]});
    expect(questions).toEqual([]);
    expect(intakeContentIssue({options:[],stemText:"填空_____2H2+O2=2H2O"})).toContain("现成答案");
    for (const stemText of ["量甲_____M（填 >、= 或 <）","_____AB + _____C = _____D + _____E"]){
      expect(intakeContentIssue({options:[],stemText})).toBeUndefined();
    }
    const mask=pages[0].textLines.flatMap(l=>l.overprints??[])[0].rect;
    const source=await makePng(612,792,{r:0,g:0,b:0});
    const digest=createHash("sha256").update(source).digest("hex");
    const result=await studentCrop(source,{x:20,y:10,w:500,h:320,page:1},[mask]);
    const pixels=await sharp(result.data).greyscale().raw().toBuffer();
    expect(pixels[0]).toBe(0);
    expect(pixels[Math.ceil(mask.y+1-10)*500+Math.ceil(mask.x+1-20)]).toBe(255);
    expect(createHash("sha256").update(source).digest("hex")).toEqual(digest);
  });
  it("旧 PDF 只恢复原页，助教提交后保留来源并防止重复导入清空教师修订",async()=>{
    assertSafeTestDatabaseUrl();
    const buffer=buildTestPdf([["1 填空题","合成旧卷校验","2 解答题","第二题测试"].map((text,i)=>({x:60,y:740-32*i,text}))]);
    const mimeType="application/pdf";
    const file=await storeQuestionAsset(buffer,"source_material",mimeType);
    const row=await prisma.sourceMaterial.create({data:{fileAssetId:file.id,title:"合成旧资料",mimeType,sha256:file.sha256,sourceKind:"chem_qb_import"}});
    const initial=await updateReview(row.id,{action:"prepare",revision:reviewKey("[]")});
    expect(initial.count).toBe(0);
    const {registerDelivery,workQuestionIntake}=await import("@/services/intake-work");
    registerDelivery(row.id,"test-recovery",initial.revision,{});
    const desk={operation:"work_question_intake" as const,materialId:row.id,action:"desk" as const};
    const self={client:"test-recovery"};
    await workQuestionIntake({...desk,tool:"paper",params:{page:1}},self);
    const receipt=await workQuestionIntake({...desk,tool:"draft",revision:initial.revision,params:{
      no:"1",stem:"合成旧卷校验",regions:[{page:1,top:20,bottom:130}],brief:"合成条件"
    }},self);
    if (!("revision" in receipt)) throw Error("missing agent receipt");
    await updateReview(row.id,{action:"edit",revision:receipt.revision,items:[{questionNo:"1",stemText:"合成旧卷校验修订",answerText:null,analysisText:null,options:[]}]});
    const reopened=await ingestSourceMaterial({title:"合成副本",mimeType,buffer});
    expect(reopened.material).toMatchObject({id:row.id,sourceKind:"chem_qb_import",fileAssetId:file.id});
    expect(reopened.parsed.questions[0].stemText).toBe("合成旧卷校验修订");
    await assertSheetDrafts(row.id, 1);
  });
  it("parses PDF with shared stem, cross-page Q3 stitching, missing analysis status, and SHA-256 deduplication", async () => {
    const pdfBuffer = buildTestPdf([
      [
        { x: 60, y: 740, text: "1. 下列气体中属于酸性氧化物的是 CO₂" },
        { x: 60, y: 690, text: "【阅读】阅读下列材料回答第 2-3 题：实验室制取氯气并探究其性质。" },
        { x: 60, y: 650, text: "2. 实验室常用浓盐酸与二氧化锰共热制备氯气。" },
        { x: 60, y: 180, text: "第 3 题：将氯气通入紫色石蕊试液中，如图1所示观察现象。" },
        { x: 60, y: 140, text: "(1) 描述试液颜色变化。" },
      ],
      [
        { x: 60, y: 740, text: "(2) 写出氯气与水反应的化学方程式。" },
        { x: 60, y: 700, text: "【答案】先变红后褪色；Cl₂ + H₂O ⇌ HCl + HClO" },
      ],
    ]);
    const page1Png = await makePng(1200, 1600, { r: 245, g: 248, b: 255 });
    const page2Png = await makePng(1200, 1600, { r: 255, g: 248, b: 245 });

    const ing1 = await ingestSourceMaterial({
      title: "合成化学试卷A",
      mimeType: "application/pdf",
      buffer: pdfBuffer,
      pageImages: [page1Png, page2Png],
      originNote: "测试合成试卷",
    });
    expect(ing1.deduplicated).toBe(false);
    expect(ing1.pageRasterAssetIds).toHaveLength(2);

    expect(ing1.parsed.questions).toEqual([]);
    const id=ing1.material.id;
    const meta=JSON.parse((await prisma.sourceMaterial.findUniqueOrThrow({where:{id}})).pagesJson);
    delete meta.layoutPending;
    meta.questions=[{questionNo:"3",rawLabel:"第 3 题",qSeq:3,sectionIdx:0,sectionTitle:null,
      stemText:"将氯气通入紫色石蕊试液中，如图1所示观察现象。\n(1) 描述试液颜色变化。\n(2) 写出氯气与水反应的化学方程式。",
      sharedStemText:"实验室制取氯气并探究其性质。",hasSharedStem:true,options:[],answerText:"先变红后褪色；Cl₂ + H₂O ⇌ HCl + HClO",analysisText:null,
      analysisStatus:"pending_supplement",pageStart:1,pageEnd:2,hasCrossPage:true,
      regions:[{page:1,x:60,y:161,w:960,h:53},{page:1,x:60,y:1180,w:960,h:166},{page:2,x:60,y:50,w:960,h:69}],
      diagramRefs:["图1"],visualCount:1,hasLeakMarkers:false}];
    await prisma.sourceMaterial.update({where:{id},data:{pagesJson:JSON.stringify(meta)}});
    // Repeat ingest is idempotent by SHA-256
    const ingDup = await ingestSourceMaterial({
      title: "合成化学试卷A-重复",
      mimeType: "application/pdf",
      buffer: pdfBuffer,
    });
    expect(ingDup.deduplicated).toBe(true);
    expect(ingDup.material.id).toBe(ing1.material.id);

    expect(await captureQuestionFromMaterial({ materialId: ing1.material.id, questionNo: "3" }))
      .toMatchObject({ integrity: "incomplete" });
    const diagram = await storeQuestionAsset(page1Png, "diagram_crop", "image/png");
    // Capture Q3 -> stitched cross-page image & pending_supplement
    const cap1 = await captureQuestionFromMaterial({
      materialId: ing1.material.id, diagramAssetIds: [diagram.id],
      questionNo: "第 3 题",
    });
    expect(cap1.status).toBe("captured");
    if (cap1.status !== "captured") return;
    expect(cap1.deduplicated).toBe(false);
    expect(cap1.appearance.hasCrossPage).toBe(true);
    expect(cap1.appearance.hasSharedStem).toBe(true);
    expect(cap1.version.analysisStatus).toBe("pending_supplement");
    expect(cap1.version.originalImageAssetId).toBeTruthy();

    const stitched = await readQuestionAsset(cap1.version.originalImageAssetId!);
    expect(stitched.asset.height).toBeGreaterThan(80);

    // Repeat capture on same material + questionNo is idempotent
    const capDup = await captureQuestionFromMaterial({
      materialId: ing1.material.id,
      questionNo: "3",
    });
    expect(capDup.status).toBe("captured");
    if (capDup.status === "captured") {
      expect(capDup.deduplicated).toBe(true);
      expect(capDup.question.id).toBe(cap1.question.id);
    }

    // Separate paper with similar text does NOT silently merge; targetQuestionId shares explicitly
    const pdfB = buildTestPdf([[{ x: 60, y: 740, text: "1. 将氯气通入紫色石蕊试液中，观察现象。" }]]);
    const ingB = await ingestSourceMaterial({ title: "试卷B", mimeType: "application/pdf", buffer: pdfB });
    const capSimilar = await captureQuestionFromMaterial({ materialId: ingB.material.id, questionNo: "1" });
    expect(capSimilar).toMatchObject({ status: "needs_manual_region", integrity: "incomplete" });
    const repaired = await captureQuestionFromMaterial({materialId:ingB.material.id,questionNo:"1",
      stemOverride:"将氯气通入紫色石蕊试液中，观察现象。",region:{page:1,x:20,y:40,w:400,h:100}});
    expect(repaired.status).toBe("captured");
    if (repaired.status === "captured") {
      expect(repaired.question.id).not.toBe(cap1.question.id);
    }

    const pdfC = buildTestPdf([[{ x: 60, y: 740, text: "5. 氯气通入石蕊试液（复用题）。" }]]);
    const ingC = await ingestSourceMaterial({ title: "试卷C", mimeType: "application/pdf", buffer: pdfC, pageImages: [page1Png] });
    const capShared = await captureQuestionFromMaterial({
      materialId: ingC.material.id,
      questionNo: "5", region:{page:1,x:20,y:40,w:400,h:100},
      targetQuestionId: cap1.question.id,
      maxScore: 6,
    });
    expect(capShared.status).toBe("captured");
    if (capShared.status === "captured") {
      expect(capShared.question.id).toBe(cap1.question.id);
      expect(capShared.question.appearances).toHaveLength(2);
      expect(capShared.appearance.questionNo).toBe("5");
      expect(capShared.appearance.maxScore).toBe(6);
    }
  });

  it("Word 图形层沿用公式预览，文本框只读一次，表格按原行列保留", async()=>{
    const {readDocxBuffer}=await import("@/lib/question-bank/docx-reader");
    const caption="<w:txbxContent><w:p><w:r><w:t>合成图注</w:t></w:r></w:p></w:txbxContent>";
    const cell=(v:string)=>"<w:tc><w:p><w:r><w:t>"+v+"</w:t></w:r></w:p></w:tc>";
    const xml="<w:document><w:body><w:p><w:r><w:t>甲</w:t>"+
      '<w:drawing><a:blip r:embed="rId2"/></w:drawing><w:t>乙</w:t></w:r></w:p>'+
      "<w:p><mc:AlternateContent><mc:Choice><w:drawing>"+caption+"</w:drawing></mc:Choice>"+
      "<mc:Fallback><w:pict>"+caption+"</w:pict></mc:Fallback></mc:AlternateContent></w:p>"+
      "<w:tbl><w:tr>"+cell("试剂")+cell("读数")+"</w:tr><w:tr>"+cell("A|B")+cell("0.30 mL")+"</w:tr></w:tbl>"+
      '<w:p><w:drawing><a:blip r:link="rId3"/></w:drawing></w:p></w:body></w:document>';
    const source=buildMinimalZip([
      {name:"word/document.xml",data:Buffer.from(xml)},
      {name:"word/_rels/document.xml.rels",data:Buffer.from('<Relationships><Relationship Id="rId2" Target="media/e.wmf"/>'+
        '<Relationship Id="rId3" TargetMode="External" Target="https://example.invalid/figure.png"/></Relationships>')},
      {name:"word/media/e.wmf",data:Buffer.from("MathType synthetic marker")},
    ]);
    const doc=readDocxBuffer(source,id=>id==="rId2"?"与":"[FORMULA]");
    expect(doc.lines.map(l=>l.text.trim())).toEqual(["甲与乙","合成图注","| 试剂 | 读数 |\n| A\\|B | 0.30 mL |","![缺图](docx-missing-rId3)"]);
    expect(doc.embeddedImages).toEqual([]);
  });

  it("extracts DOCX chemical subscripts/superscripts & OMML without [FORMULA], embeds diagrams, and rejects student answer leaks", async () => {
    const diagramPng = await makePng(180, 120, { r: 220, g: 240, b: 220 });
    const docxBuf = buildSampleDocx(diagramPng);
    const parsed = await parseSourceMaterial({ buffer: docxBuf, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", title: "化学DOCX卷" });

    const ing = await ingestSourceMaterial({
      title: "化学DOCX卷",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: docxBuf,
    });
    expect(parsed.questions).toEqual([]);
    const {readDocxBuffer}=await import("@/lib/question-bank/docx-reader");
    const raw=readDocxBuffer(docxBuf).lines.map(line=>line.text).join("\n");
    for(const formula of ["H₂SO₄","SO₂","SO₄²⁻"]) expect(raw).toContain(formula);
    expect(raw).not.toContain("[FORMULA]");
    const material=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:ing.material.id}});
    const revision=reviewKey(material.pagesJson);
    const word=await originalWordParagraphs(material.id,revision);
    expect(word.lines.join("\n")).toContain("H₂SO₄");
    expect(word.images).toEqual([{ref:"docx-img-1",storedRef:"docx-img-1",id:ing.embeddedImageAssetMap["docx-img-1"]}]);
    await expect(originalWordParagraphs(material.id,"old")).rejects.toMatchObject({status:409});
    const {GET}=await import("@/app/api/questions/materials/[id]/route");
    const url="http://localhost/api/questions/materials/"+material.id+"?view=word&revision="+revision;
    for(const headers of [new Headers({authorization:"Bearer synthetic"}),new Headers({"x-st-caller-kind":"agent"})]){
      const result=await GET(new Request(url,{headers}),{params:Promise.resolve({id:material.id})});
      expect(result.status).toBe(403);
    }
    const meta=JSON.parse(material.pagesJson);
    delete meta.layoutPending;
    meta.needsManualRegion=false;
    meta.questions=[{questionNo:"1",rawLabel:"1",qSeq:1,sectionIdx:0,sectionTitle:null,
      stemText:"H₂SO₄ 和 SO₂",sharedStemText:null,hasSharedStem:false,options:[],answerText:null,
      analysisText:null,analysisStatus:"pending_supplement",pageStart:1,pageEnd:1,hasCrossPage:false,
      regions:[],diagramRefs:Object.keys(ing.embeddedImageAssetMap),visualCount:1,hasLeakMarkers:false}];
    await prisma.sourceMaterial.update({where:{id:material.id},data:{pagesJson:JSON.stringify(meta)}});
    const diagram = {id:ing.embeddedImageAssetMap["docx-img-1"]};
    await prisma.questionAsset.update({where:diagram,data:{width:null,height:null}});
    const cap = await captureQuestionFromMaterial({ materialId: ing.material.id, questionNo: "1" });
    expect(cap.status).toBe("captured");
    if (cap.status !== "captured") return;
    expect(cap.version.diagramAssetIds).toHaveLength(1);
    expect(await prisma.questionAsset.findUniqueOrThrow({where:diagram})).toMatchObject({width:null,height:null});
    const appearance=await prisma.questionSourceAppearance.findUniqueOrThrow({where:{id:cap.appearance.id}});
    expect(JSON.parse(appearance.imagesJson)).toEqual([{ref:"docx-img-1",id:cap.version.diagramAssetIds[0]}]);

    // Explicit leak override or response_crop asset must be rejected
    await expect(captureQuestionFromMaterial({
      materialId: ing.material.id,
      questionNo: "2",
      stemOverride: "学生作答：选A",
    })).rejects.toThrow(StudentAnswerLeakError);

    const respCrop = await storeQuestionAsset(await makePng(50, 50, { r: 10, g: 10, b: 10 }), "response_crop", "image/png");
    await expect(reviseQuestionVersion({
      questionId: cap.question.id, expectedVersionId: cap.version.id,
      changeKind: "ocr_correction",
      originalImageAssetId: respCrop.id,
    })).rejects.toThrow(StudentAnswerLeakError);

    // SVG ingestion smoke check
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"><rect width="100" height="80"/></svg>', "utf8");
    const svgIng = await ingestSourceMaterial({ title: "SVG装置图", mimeType: "image/svg+xml", buffer: svgBuf });
    expect(svgIng.parsed.questions).toEqual([]);
  });

  it("handles image fallback -> needs_manual_region -> confirmQuestionCaptureRegions -> OCR v2 revision -> AI/teacher annotations", async () => {
    const imgBuf = await makePng(800, 1000, { r: 250, g: 250, b: 240 });
    const ing = await ingestSourceMaterial({ title: "拍照卷", mimeType: "image/png", buffer: imgBuf });
    expect(ing.parsed.questions).toEqual([]);

    const pending = await captureQuestionFromMaterial({ materialId: ing.material.id, questionNo: "4" });
    expect(pending.status).toBe("needs_manual_region");
    if (pending.status !== "needs_manual_region") return;

    const confirmed = await confirmQuestionCaptureRegions({
      draftId: pending.draftId,
      regions: [{ page: 1, x: 20, y: 40, w: 400, h: 220 }],
      overrides: { stemText: "初始OCR：H2O2 分解", answerText: "2H₂O₂ = 2H₂O + O₂↑" },
    });
    expect(confirmed.status).toBe("captured");
    if (confirmed.status !== "captured") return;
    expect(confirmed.version.versionNumber).toBe(1);
    expect(confirmed.version.analysisStatus).toBe("pending_supplement");
    expect(confirmed.version.originalImageAssetId).toBeTruthy();

    const draftRow = await prisma.questionCaptureDraft.findUnique({ where: { id: pending.draftId } });
    expect(draftRow?.status).toBe("confirmed");

    // OCR correction creates v2 while preserving v1 immutably
    const revised = await reviseQuestionVersion({
      questionId: confirmed.question.id, expectedVersionId: confirmed.version.id,
      changeKind: "ocr_correction",
      stemText: "纠错后：2H₂O₂ 在 MnO₂ 催化下分解",
      analysisText: "MnO₂ 作催化剂加快反应速率。",
      changeNote: "修正分子式下标并补解析",
    });
    const stale = { questionId: confirmed.question.id, expectedVersionId: confirmed.version.id,
      changeKind: "ocr_correction" as const, stemText: "过期修订" };
    await expect(reviseQuestionVersion(stale)).rejects.toThrow(/版本已变化/);
    expect(AgentOperationSchema.safeParse({ ...stale, operation: "revise_question_version", createdBy: "teacher" }).success).toBe(false);
    expect(revised.version.versionNumber).toBe(2);
    expect(revised.version.changeKind).toBe("ocr_correction");
    expect(revised.question.currentVersionId).toBe(revised.version.id);
    expect(revised.question.analysisStatus).toBe("complete");
    expect(revised.question.versions).toHaveLength(2);
    expect(revised.question.versions[0].stemText).toBe("初始OCR：H2O2 分解");

    // Annotations: AI candidate vs Teacher confirmation superseding it
    const aiAnn = await addQuestionAnnotation({
      questionId: confirmed.question.id,
      dimension: "认知要求",
      tag: "基础记忆",
      description: "AI初标",
      source: "ai",
    });
    const teacherAnn = await addQuestionAnnotation({
      questionId: confirmed.question.id,
      dimension: "认知要求",
      tag: "实验原理分析",
      description: "教师确认标签",
      source: "teacher",
      supersedesId: aiAnn.id,
    });
    expect(teacherAnn.isActive).toBe(true);
    const detail = await getQuestionDetail(confirmed.question.id);
    expect(detail?.annotations.find((a) => a.id === aiAnn.id)?.isActive).toBe(false);
    expect(detail?.annotations.find((a) => a.id === teacherAnn.id)?.isActive).toBe(true);
  });

  // QB-02A-R2 兼容性重写：原「db_py 幂等导入」用例断言的写入 API（importedSources/
  // importedQuestions/deduplicatedSources…）已随 P1-4 删除（旧实现保留在 git 历史，
  // QB-02B 重新设计后再接线）。本用例改为验证：db_py schema 被显式拒绝、
  // 计划构建对源库与目标路径零写入。不再假装旧功能仍支持。
  it("rejects db_py schema and writes nothing to source db or target path", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chem-qb-import-test-"));
    tempDirs.push(tmpDir);
    const archiveDir = path.join(tmpDir, "archive");
    fs.mkdirSync(path.join(archiveDir, "assets"), { recursive: true });

    const srcBytes = Buffer.from("%PDF-1.4\n%synthetic-chem-qb-source\n", "utf8");
    const srcSha = createHash("sha256").update(srcBytes).digest("hex");
    fs.writeFileSync(path.join(archiveDir, "paper1.pdf"), srcBytes);
    const cropPng = await makePng(160, 90, { r: 235, g: 240, b: 250 });
    fs.writeFileSync(path.join(archiveDir, "assets", "q1.png"), cropPng);

    const dbPath = path.join(tmpDir, "chem_qb.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sources (id TEXT PRIMARY KEY, sha256 TEXT UNIQUE, original_path TEXT, original_name TEXT, folder_hints_json TEXT, ext TEXT, file_size INTEGER, archive_path TEXT, created_at TEXT);
      CREATE TABLE assets (id TEXT PRIMARY KEY, source_id TEXT, asset_type TEXT, file_path TEXT, page_num INTEGER, created_at TEXT);
      CREATE TABLE questions (id TEXT PRIMARY KEY, source_id TEXT, primary_asset_id TEXT, level TEXT, grade TEXT, question_type TEXT, knowledge_points_json TEXT, prerequisites_json TEXT, original_number TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE revisions (id TEXT PRIMARY KEY, question_id TEXT, version INTEGER, content_json TEXT, source TEXT, model_name TEXT, created_at TEXT);
      CREATE TABLE annotations (id TEXT PRIMARY KEY, question_id TEXT, dimension TEXT, tag TEXT, description TEXT, evidence TEXT, target_part TEXT, source TEXT, model_name TEXT, supersedes_id TEXT, is_active INTEGER, created_at TEXT);
    `);
    db.prepare("INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "src_1", srcSha, "/fake/paper1.pdf", "合成chem-qb试卷.pdf", "[]", ".pdf", srcBytes.length, "archive/paper1.pdf", "2026-12-01T00:00:00Z",
    );
    db.prepare("INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?)").run(
      "ast_1", "src_1", "crop", "assets/q1.png", 1, "2026-12-01T00:00:00Z",
    );
    db.prepare("INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?)").run(
      "ast_missing", "src_1", "crop", "assets/does_not_exist.png", 1, "2026-12-01T00:00:00Z",
    );
    db.prepare("INSERT INTO questions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "q_chem_1", "src_1", "ast_1", "L2", "高一", "实验题", '["离子检验"]', '["酸碱盐"]', "7", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z",
    );
    db.prepare("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "rev_1", "q_chem_1", 1, JSON.stringify({ stem: "检验 SO₄²⁻ 的离子反应", parts: [], raw_answer: "Ba²⁺ + SO₄²⁻ = BaSO₄↓", raw_analysis: "" }), "ai", "qwen", "2026-12-01T00:00:00Z",
    );
    db.prepare("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "rev_2", "q_chem_1", 2, JSON.stringify({ stem: "检验 SO₄²⁻ 的规范步骤与离子方程式", parts: [], raw_answer: "先加稀盐酸无现象，再加 BaCl₂", raw_analysis: "排除 CO₃²⁻、Ag⁺ 干扰" }), "teacher", "", "2026-12-01T00:01:00Z",
    );
    db.prepare("INSERT INTO annotations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "ann_1", "q_chem_1", "易错点", "未酸化直接加钡盐", "干扰离子检验", "先加稀盐酸", "all", "teacher", "", null, 1, "2026-12-01T00:02:00Z",
    );
    db.close();

    // 拒绝 + 零写入验证（合成目标路径不得被创建；源库字节不得变化）
    const targetDb = path.join(tmpDir, "target-not-created.db");
    const dbBytesBefore = fs.readFileSync(dbPath);
    const res = await importFromChemQb({ dbPath, archiveDir, targetDbPath: targetDb });
    expect(res.schemaKind).toBe("unsupported");
    expect(res.schemaErrors.some((e) => e.startsWith("SCHEMA_UNSUPPORTED"))).toBe(true);
    expect(res.applyAllowed).toBe(false);
    expect(res.questions).toHaveLength(0);
    expect(res.counts.total).toBe(0);
    expect(fs.existsSync(targetDb)).toBe(false);
    expect(fs.readFileSync(dbPath)).toEqual(dbBytesBefore);
  });
});

it("imports one source atomically, retries with shared diagrams and opens search results", async () => {
  const target = assertSafeTestDatabaseUrl();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chem-source-"));
  tempDirs.push(root);
  const mediaRoot = studentMediaRoot();
  fs.mkdirSync(mediaRoot, { recursive: true });
  const png = await makePng(61, 42, { r: 11, g: 58, b: 130 });
  const doc = buildSampleDocx(png);
  const sha = createHash("sha256").update(doc).digest("hex");
  fs.writeFileSync(path.join(root, "figure.png"), png);
  fs.writeFileSync(path.join(root, "sample.docx"), doc);
  const file = path.join(root, "source.db");
  const source = new DatabaseSync(file);
  source.exec(`
    CREATE TABLE documents(sha256 TEXT PRIMARY KEY,name TEXT,rel_path TEXT,has_answer TEXT);
    CREATE TABLE questions(id TEXT PRIMARY KEY,doc_sha256 TEXT,q_seq INTEGER,q_num TEXT,stem TEXT,raw_text TEXT,
      options_json TEXT,answer TEXT,analysis TEXT,knowledge_tags TEXT,has_image INTEGER,images_json TEXT,has_formula INTEGER,split_status TEXT);
    INSERT INTO documents VALUES('${sha}','合成检索样本','sample.docx','解析版');
  `);
  for (const n of [1,2]) source.prepare(`INSERT INTO questions VALUES(?,?,?,?,?,?,'[]','A','示例解析','[]',1,'["figure.png"]',0,'done')`)
    .run("sample"+n, sha, n, n === 1 ? "3(甲)" : "", "合成检索样本"+n+" ![](figure.png)", "合成题 ![](figure.png)");
  source.close();
  const run = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/import-from-chem-qb.ts",
    "--db", file, "--archive", root, "--target-db", target, "--media-root", mediaRoot, "--apply"], { encoding: "utf8" });
  const db = new DatabaseSync(target);
  db.exec(`CREATE TRIGGER test_qb_abort BEFORE INSERT ON QuestionVersion WHEN NEW.stemText LIKE '合成检索样本2%'
    BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;`);
  try {
    expect(run().stderr).toContain("synthetic rollback");
    expect(await prisma.sourceMaterial.findUnique({ where: { sha256: sha } })).toBeNull();
    expect(await prisma.questionVersion.count({ where: { stemText: { startsWith: "合成检索样本1" } } })).toBe(0);
  } finally { db.exec("DROP TRIGGER test_qb_abort"); db.close(); }
  const result = run();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(JSON.parse(result.stdout).inserted).toBe(2);
  expect(JSON.parse(run().stdout).planned.skip_duplicate).toBe(2);
  const found = await queryQuestions({ searchText: "合成检索样本1" });
  expect(found.total).toBe(1);
  const detail = await getImportedQuestion(found.items[0].questionId);
  expect(detail.currentVersion?.answerText).toBe("A");
  expect(detail.appearances[0]).toMatchObject({ questionNo: "3(甲)", pageStart: null, pageEnd: null, materialPageCount: null });
  expect(QuestionSourceAppearanceDtoSchema.safeParse(detail.appearances[0]).success).toBe(true);
  for (const pages of [[null,2],[1,null],[3,2],[0,1]]) {
    expect(QuestionSourceAppearanceDtoSchema.safeParse({ ...detail.appearances[0], pageStart: pages[0], pageEnd: pages[1] }).success).toBe(false);
  }
  expect(await readQuestionAsset(detail.currentVersion!.diagramAssetIds[0])).toMatchObject({ buffer: png });
  const changed = new DatabaseSync(file);
  changed.exec("UPDATE questions SET answer='B' WHERE q_seq=1");
  changed.close();
  const conflict = run();
  expect(conflict.status).toBe(2);
  expect(JSON.parse(conflict.stdout).planned.conflict).toBe(1);
  expect((await getImportedQuestion(found.items[0].questionId)).currentVersion?.answerText).toBe("A");
  const roles = new DatabaseSync(file);
  roles.exec("UPDATE questions SET answer='A'; UPDATE documents SET has_answer='原卷'");
  roles.prepare("INSERT INTO questions VALUES(?,?,?,?,?,?,'[]','','','[]',0,'[]',0,'done')")
    .run("sample3", sha, 3, "", "合成无答案", "合成无答案");
  roles.close();
  const missing = run();
  expect(missing.status).toBe(2);
  expect(JSON.parse(missing.stdout).missingAnswer).toBe(1);
  expect((await queryQuestions({ searchText: "合成无答案" })).total).toBe(0);
  const answers = new DatabaseSync(file);
  answers.exec("UPDATE documents SET has_answer='仅答案'; UPDATE questions SET answer='C' WHERE q_seq=3");
  answers.close();
  const pending = run();
  expect(pending.status, pending.stderr).toBe(0);
  const item = (await queryQuestions({ searchText: "合成无答案" })).items[0];
  expect(item.analysisStatus).toBe("pending_supplement");
  expect(item.appearances[0].questionNo).toBe("q3");
  const unsafe = new DatabaseSync(file);
  unsafe.prepare("INSERT INTO questions VALUES(?,?,?,?,?,?,'[]','C','','[]',0,'[]',0,'done')")
    .run("sample4", sha, 4, "", "【学生作答】合成内容", "合成内容");
  unsafe.close();
  expect(run().stderr).toContain("STUDENT_RESPONSE_REFUSED");
}, 30000);
