import { bankPdf } from "@/services/bank-pdf";
import { questionBankRouteError } from "@/lib/question-bank/route-helpers";
export async function POST(req: Request) {
  try {
    if (!req.headers.get("content-type")?.includes("application/json"))
      return new Response(null, { status: 415 });
    return new Response(new Uint8Array(await bankPdf(await req.json())), {
      headers: {
        "Content-Type":
          "application/pdf",
        "Content-Disposition": "attachment; filename=practice.pdf",
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    return questionBankRouteError(e, "导出失败");
  }
}
