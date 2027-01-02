import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

type LatestTeachingSection = {
  documentId: string;
  documentTitle: string;
  kind: string;
  assetId: string;
  sectionId: string;
  ordinal: number;
  locator: string;
  revision: number;
  title: string;
  body: string;
  depth: number;
  status: string;
  tagsJson: string;
  questionsJson: string;
};

export function latestTeachingSections({ documentId, textbook, includeBody = true, includeLinks = true }: {
  documentId?: string; textbook: boolean; includeBody?: boolean; includeLinks?: boolean;
}) {
  // Join the indexed latest revision rather than generating an IN list for every page in the library.
  return prisma.$queryRaw<LatestTeachingSection[]>(Prisma.sql`
    SELECT d.id AS documentId, d.title AS documentTitle, d.kind, d.originalAssetId AS assetId,
      s.id AS sectionId, s.ordinal, s.locator, r.revision, r.title, r.depth, r.status,
      ${includeBody ? Prisma.sql`r.body` : Prisma.sql`''`} AS body,
      ${includeLinks ? Prisma.sql`r.tagsJson` : Prisma.sql`'[]'`} AS tagsJson,
      ${includeLinks ? Prisma.sql`r.questionsJson` : Prisma.sql`'[]'`} AS questionsJson
    FROM TeachingDocument d
    JOIN TeachingSection s ON s.documentId = d.id
    JOIN TeachingSectionRevision r ON r.id = (
      SELECT latest.id FROM TeachingSectionRevision latest
      WHERE latest.sectionId = s.id ORDER BY latest.revision DESC LIMIT 1
    )
    WHERE ${textbook ? Prisma.sql`d.kind = 'textbook'` : Prisma.sql`d.kind <> 'textbook'`}
      ${documentId ? Prisma.sql`AND d.id = ${documentId}` : Prisma.empty}
    ORDER BY d.id, s.ordinal
  `);
}
