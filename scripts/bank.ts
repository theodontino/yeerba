import "dotenv/config";
import { exportLesson } from "../src/services/lesson-plan-service";
import { readFileSync, writeFileSync } from "node:fs";
import { libraryList, libraryWrite } from "../src/services/bank-library";
import { bankPdf, exportSessionShortlistPdf } from "../src/services/bank-pdf";
import { prisma } from "../src/lib/prisma";
async function main() {
  const [op, arg, text, offset] = process.argv.slice(2);
  // Trusted local file only. Imported sections stay private until shared.
  if (op === "document" && arg && text && process.argv.length === 5) {
    const { importTeachingFile } = await import("../src/services/teaching-documents");
    const { basename } = await import("node:path");
    return importTeachingFile(basename(text), readFileSync(text), arg);
  }
  if (["ready", "pending", "materials"].includes(op))
    return libraryList(op, arg || "", Number(text || 0));
  if (op === "write" && arg === "--apply")
    return libraryWrite(JSON.parse(readFileSync(0, "utf8")));
  if (op === "pdf" && arg && text && offset) {
    writeFileSync(
      text,
      await bankPdf({ mode: arg, ids: process.argv.slice(5) }),
      { flag: "wx", mode: 0o600 },
    );
    return { saved: true };
  }
  if(op==="lesson-pdf" && (arg==="teacher"||arg==="student") && text && offset && [6,7].includes(process.argv.length)){
    const revision=process.argv[6]===undefined?undefined:Number(process.argv[6]);
    if(revision!==undefined&&(!Number.isSafeInteger(revision)||revision<1))throw Error("invalid revision");
    writeFileSync(text,await exportLesson(offset,arg,revision),{flag:"wx",mode:0o600});
    return {saved:true};
  }
  if (op === "shortlist-pdf" && arg && text && offset && process.argv.length === 6) {
    if (arg !== "student" && arg !== "teacher") {
      throw Error("mode must be student or teacher");
    }
    writeFileSync(
      text,
      await exportSessionShortlistPdf(offset, arg),
      { flag: "wx", mode: 0o600 },
    );
    return { saved: true };
  }
  throw Error(
    "bank document slides <file> / ready|pending|materials [query] [offset] / write --apply < edit.json / pdf student|teacher output.pdf id ... / lesson-pdf student|teacher output.pdf sessionId [revision] / shortlist-pdf student|teacher output.pdf sessionId",
  );
}
main()
  .then((x) => console.log(JSON.stringify(x)))
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
