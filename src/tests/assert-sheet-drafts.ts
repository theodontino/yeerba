import { expect } from "vitest";
import { prisma } from "@/lib/prisma";
import { assertSafeTestDatabaseUrl } from "../../scripts/test-environment";

// The unified bank stores a version and source anchor for every draft. Finding
// or changing a draft must never count as formal approval or use in class.
export async function assertSheetDrafts(materialId: string, count: number) {
  assertSafeTestDatabaseUrl();
  const rows = await prisma.questionSourceAppearance.findMany({
    where: { materialId },
    select: { origin: true, questionId: true, question: {
      select: { currentVersionId: true, reviewState: true, _count: { select: { usageRecords: true } } },
    } },
  });
  expect(rows).toHaveLength(count);
  expect(new Set(rows.map(r => r.questionId)).size).toBe(count);
  for (const row of rows) {
    expect(row.origin).toBe("sheet");
    expect(row.question.currentVersionId).toBeTruthy();
    expect(row.question.reviewState).toBe("unreviewed");
    expect(row.question._count.usageRecords).toBe(0);
  }
}
