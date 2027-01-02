import { NextRequest, NextResponse } from "next/server";
import { ApiError, apiErrorBody, safeApiError } from "@/lib/api-errors";
import {
  QuestionAssetFileMissingError,
  QuestionAssetNotFoundError,
  openTeacherAsset,
} from "@/services/question-asset-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const trimmedId = id.trim();
    if (!trimmedId) {
      return NextResponse.json(
        apiErrorBody(new ApiError("资源 ID 不能为空", 400, "invalid_request", false)),
        { status: 400 },
      );
    }

    if (request.headers.has("authorization") || request.headers.get("x-st-caller-kind")==="agent")
      return NextResponse.json({error:"助教请使用已授权的查题或原答入口"},{status:403,headers:{"Cache-Control":"no-store"}});
    const { asset, stream, download, privateContent } = await openTeacherAsset(trimmedId, new URL(request.url).searchParams);
    const headers: Record<string, string> = {
      "Content-Type": asset.mimeType,
      "Content-Length": String(asset.sizeBytes),
      "Cache-Control": privateContent?"private, no-store":"private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": download?"attachment":"inline",
    };
    if (asset.mimeType.toLowerCase().includes("svg")) {
      headers["Content-Security-Policy"] = "sandbox";
    }

    return new NextResponse(stream, { status: 200, headers });
  } catch (error) {
    if (error instanceof QuestionAssetNotFoundError || error instanceof QuestionAssetFileMissingError) {
      return NextResponse.json(
        apiErrorBody(new ApiError("题目资源不存在", 404, "not_found", false)),
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }
    const failure = safeApiError(error, "读取题目资源失败");
    return NextResponse.json(apiErrorBody(failure), {
      status: failure.status,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
