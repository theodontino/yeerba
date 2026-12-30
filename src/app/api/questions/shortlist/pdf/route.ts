import { z } from "zod";
import { questionBankRouteError } from "@/lib/question-bank/route-helpers";
import { exportSessionShortlistPdf } from "@/services/bank-pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ShortlistPdfBodySchema = z
  .object({
    sessionId: z.string().trim().min(1, "sessionId 不能为空"),
    mode: z.enum(["teacher", "student"]),
  })
  .strict();

export async function POST(req: Request) {
  try {
    if (!req.headers.get("content-type")?.includes("application/json")) {
      return new Response(null, { status: 415 });
    }
    const parsed = ShortlistPdfBodySchema.parse(await req.json().catch(() => null));
    const pdf = await exportSessionShortlistPdf(parsed.sessionId, parsed.mode);
    return new Response(new Uint8Array(pdf), {
      headers: {
        "Content-Type":
          "application/pdf",
        "Content-Disposition": `attachment; filename=shortlist-${parsed.mode}.pdf`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return questionBankRouteError(error, "导出失败");
  }
}
