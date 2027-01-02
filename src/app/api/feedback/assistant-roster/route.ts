import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createAssistantRosterDraft } from "@/services/assistant-roster-import-service";
import { ServiceError } from "@/services/service-error";
import { apiErrorBody, safeApiError } from "@/lib/api-errors";

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const sessionCode = String(formData.get("sessionCode") || "").trim();
    const uploaded = formData.getAll("files").filter((item): item is File => item instanceof File);

    if (!sessionCode) {
      return NextResponse.json({ error: "请选择课次" }, { status: 400 });
    }
    if (uploaded.length === 0) {
      return NextResponse.json({ error: "请上传助教 Excel 文件" }, { status: 400 });
    }

    const files = await Promise.all(uploaded.map(async (file) => {
      const extension = file.name.split(".").pop()?.toLowerCase();
      if (extension !== "xlsx") throw new ServiceError("仅支持 .xlsx 文件",400);
      return { name: file.name, buffer: await file.arrayBuffer() };
    }));

    return NextResponse.json(await createAssistantRosterDraft(prisma, { sessionCode, files }));
  } catch (error) {
    if (error instanceof ServiceError && error.status < 500) return NextResponse.json({error:error.message},{status:error.status});
    const safe = safeApiError(error,"助教表解析失败");
    return NextResponse.json(apiErrorBody(safe),{status:safe.status});
  }
}
