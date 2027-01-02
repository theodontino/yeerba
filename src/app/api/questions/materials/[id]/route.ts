import {readMaterialMeta, recorded} from "@/services/source-questions";
import { blockProgramIntake } from "@/services/intake-policy";
import { agentCanFindMaterial } from "@/services/bank-search-entries";
import { docx, intakeSheet, changeIntake, publishReviewed } from "@/services/question-intake";
import { requireB5Actor } from "@/lib/b5-teacher-access";
import { companions, originalWordParagraphs, reviewKey, updateReview } from "@/services/material-review";
import { NextResponse } from "next/server";
import { findLocalIntake, readIntakeProgress, offerIntake, pauseIntakeWork, intakeActivity } from "@/services/intake-work";
import { prisma } from "@/lib/prisma";
import { questionBankRouteError } from "@/lib/question-bank/route-helpers";
import { parseStoredMaterialMeta } from "@/services/question-capture-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if(new URL(_request.url).searchParams.get("preview")==="structure")
      blockProgramIntake();
    const p=new URL(_request.url).searchParams;
    if (p.get("view") === "word") {
      if (_request.headers.has("authorization") || _request.headers.get("x-st-caller-kind") === "agent")
        return NextResponse.json({error:"原段落仅供教师本机核对"},{status:403});
      return NextResponse.json(await originalWordParagraphs(id,p.get("revision")), {
        headers:{"Cache-Control":"no-store"},
      });
    }
    if(p.has("find")){
      if(_request.headers.has("authorization")||_request.headers.get("x-st-caller-kind")==="agent")return NextResponse.json({error:"请用收题工具查询"},{status:403});
      const offset=Number(p.get("offset"));
      return NextResponse.json(await findLocalIntake(id,(p.get("find")??"").slice(0,100),Number.isSafeInteger(offset)&&offset>0?offset:0),{headers:{"Cache-Control":"no-store"}});
    }
    if(new URL(_request.url).searchParams.get("work")==="1")
      return NextResponse.json(await readIntakeProgress(id),{headers:{"Cache-Control":"no-store"}});
    const material = await prisma.sourceMaterial.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        fileAssetId: true,
        pageCount: true,
        sourceKind: true,
        mimeType: true,
        pagesJson: true,
        usageScope:true, _count:{select:{paperIntakeBatches:true}},
      },
    });
    if (!material) return NextResponse.json({ error: "来源材料不存在" }, { status: 404 });
    const appearances = await prisma.questionSourceAppearance.findMany({
      where: { materialId: id,...recorded },
      select: { questionNo: true, questionId: true, question: { select: { currentVersionId: true } } },
    });
    const parsed = await readMaterialMeta(material.pagesJson);
    const ids = appearances.flatMap((a) => (a.question.currentVersionId ? [a.question.currentVersionId] : []));
    const versions = ids.length
      ? await prisma.questionVersion.findMany({
          where: { id: { in: ids } },
          select: { id: true, questionId: true, versionNumber: true, sharedStemText: true, stemText: true },
        })
      : [];
    const captured = appearances.flatMap((a) => {
      const v = versions.find((v) => v.id === a.question.currentVersionId && v.questionId === a.questionId);
      return v
        ? [
            {
              no: a.questionNo,
              questionId: a.questionId,
              versionId: v.id,
              versionNumber: v.versionNumber,
              stem: [v.sharedStemText, v.stemText].filter(Boolean).join("\n"),
            },
          ]
        : [];
    });
    const answer = parsed.review?.companion
      ? await prisma.sourceMaterial.findUnique({
          where: { id: parsed.review.companion.id },
          select: { sha256: true, pagesJson: true },
        })
      : null;
    return NextResponse.json(
      {
        captured,
        intake: await intakeSheet(
          material,
          parsed,
          appearances.map((a) => a.questionNo),
        ),
        answerRasters:
          answer && answer.sha256 === parsed.review?.companion?.sha256
            ? parseStoredMaterialMeta(answer.pagesJson).pageRasterAssetIds
            : [],
        material: {
          id: material.id,
          title: material.title,
          fileAssetId: material.fileAssetId,
          pageCount: material.pageCount,
          sourceKind: material.sourceKind,
        },
        revision: reviewKey(material.pagesJson),
        review: parsed.review?.checks?.length ? {
          ...parsed.review,
          checks:parsed.review.checks.map(check=>{
            const q=parsed.questions.find(q=>q.questionNo===check.target.no);
            return {...check,outdated:!q||reviewKey(JSON.stringify(q))!==check.questionHash};
          }),
        }:parsed.review,
        agentCanSearch:agentCanFindMaterial(material.usageScope==="private_teaching" && !material._count.paperIntakeBatches,parsed.review),
        layoutPending: parsed.layoutPending,
        pdf: material.mimeType === "application/pdf",
        docx: docx(material),
        companions:
          material.mimeType === "application/pdf" && !parsed.review?.companion
            ? await companions(material.title, material.id)
            : [],
        groups: parsed.groups,
        questions: parsed.questions,
        pages: parsed.pages.map((page) => ({
          pageNumber: page.pageNumber,
          width: page.width,
          height: page.height,
        })),
        pageRasterAssetIds: parsed.pageRasterAssetIds,
        needsManualRegion: parsed.needsManualRegion,
        manualRegionReason: parsed.manualRegionReason,
        capturedQuestionNos: appearances.map((item) => item.questionNo),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return questionBankRouteError(error, "读取收题候选失败");
  }
}

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (_request.headers.has("authorization") || _request.headers.get("x-st-caller-kind") === "agent")
      return NextResponse.json({ error: "请在题库核对页面操作" }, { status: 403 });
    if (_request.headers.get("content-type")?.includes("application/json")) {
      const body = await _request.json().catch(() => null);
      if(body?.action==="pauseWork"||body?.action==="offer"){
        const origin=_request.headers.get("origin");
        if(!origin||!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(origin)||
           new URL(origin).host!==_request.headers.get("host")||_request.headers.get("x-st-material-source")!=="local")
          return NextResponse.json({error:"请从本机 叶儿粑 题库发起整理"},{status:403});
        if(body.action==="offer"){
          await requireB5Actor(_request.headers);
          return NextResponse.json(await offerIntake(id,body.revision),{headers:{"Cache-Control":"no-store"}});
        }
        pauseIntakeWork(id);
        return NextResponse.json(intakeActivity(id),{headers:{"Cache-Control":"no-store"}});
      }
      if (body?.action === "publish") {
        await requireB5Actor(_request.headers);
        return NextResponse.json(await publishReviewed(id, body), { headers: { "Cache-Control": "no-store" } });
      }
      if (["annotate", "locate", "merge", "source", "combineSuggestions"].includes(body?.action))
        return NextResponse.json(await changeIntake(id, body), { headers: { "Cache-Control": "no-store" } });
      if (body?.action === "share") await requireB5Actor(_request.headers);
      return NextResponse.json(await updateReview(id, body), { headers: { "Cache-Control": "no-store" } });
    }
    return blockProgramIntake();
  } catch (error) {
    return questionBankRouteError(error, "重新识别来源材料失败");
  }
}
