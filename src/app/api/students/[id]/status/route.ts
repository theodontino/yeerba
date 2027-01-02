import { NextRequest, NextResponse } from "next/server";
import { apiErrorBody, safeApiError } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { changeRosterStatus } from "@/services/student-roster-write-service";
import { requireSemesterId } from "@/services/student-enrollment-service";
import { ServiceError } from "@/services/service-error";

const STATUS_MAP = { active: "ACTIVE", inactive: "INACTIVE" } as const;

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const body = await request.json() as { status?: unknown; semesterId?: unknown; expectedStatusEffectiveAt?: unknown };
    const requested = typeof body.status === "string" && Object.hasOwn(STATUS_MAP,body.status)
      ? STATUS_MAP[body.status as keyof typeof STATUS_MAP]
      : undefined;
    if (!requested) return NextResponse.json({ error: "状态必须是 active 或 inactive" }, { status: 400 });
    const semesterId = await requireSemesterId(prisma, typeof body.semesterId === "string" ? body.semesterId : undefined);
    if (body.expectedStatusEffectiveAt !== undefined && typeof body.expectedStatusEffectiveAt !== "string")
      return NextResponse.json({error:"请刷新后核对状态生效时间"}, {status:400});
    const transition = await changeRosterStatus({
      studentId:id,semesterId,status:requested,expectedStatusEffectiveAt:body.expectedStatusEffectiveAt,
    }, "teacher");
    return NextResponse.json({
      id,
      semesterId,
      rosterStatus: transition.enrollment.rosterStatus,
      statusEffectiveAt: transition.enrollment.statusEffectiveAt,
      changed: !transition.duplicate,
    });
  } catch (error) {
    if (error instanceof ServiceError && error.status < 500) return NextResponse.json({ error: error.message }, { status: error.status });
    const failure = safeApiError(error, "更新学生状态失败");
    return NextResponse.json(apiErrorBody(failure), { status: failure.status });
  }
}
