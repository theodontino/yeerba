import { NextResponse } from "next/server";
import { ApiError, apiErrorBody } from "@/lib/api-errors";
import { getLocalToolsStatus } from "@/services/local-tool-status-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json(getLocalToolsStatus());
  } catch (error) {
    if (error instanceof ApiError) {
      return NextResponse.json(apiErrorBody(error), { status: error.status });
    }
    throw error;
  }
}
