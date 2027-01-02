import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { type PrismaClient } from "@/generated/prisma/client";
import { ServiceError } from "@/services/service-error";

export const QUESTION_BANK_BUNDLE_FORMAT = "st.question-bank-bundle.v1" as const;

export type BundlePrivacyMode =
  | "shareable_approved"
  | "private_local_backup"
  | "authorized_student_subset";

export const SHAREABLE_USAGE_SCOPES = new Set([
  "shareable",
  "public",
  "open_teaching",
  "team_shared",
]);

export const SHAREABLE_ASSET_KINDS = new Set([
  "source_material",
  "question_crop",
  "diagram_crop",
  "display_derivative",
]);

export const NON_STUDENT_ASSET_KINDS = new Set([
  "source_material",
  "page_raster",
  "question_crop",
  "diagram_crop",
  "display_derivative",
]);

export const STUDENT_ASSET_KINDS = new Set(["response_crop"]);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const isoDateSchema = z.string().min(1);

const ManifestAssetSchema = z.object({
  assetId: z.string().min(1),
  assetKind: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  sha256: sha256Schema,
  relativePath: z.string().min(1),
});

const BundleCountsSchema = z.object({
  assets: z.number().int().nonnegative(),
  sourceMaterials: z.number().int().nonnegative(),
  questions: z.number().int().nonnegative(),
  questionVersions: z.number().int().nonnegative(),
  questionSourceAppearances: z.number().int().nonnegative(),
  questionAnnotations: z.number().int().nonnegative(),
  questionUsageRecords: z.number().int().nonnegative(),
  semesters: z.number().int().nonnegative(),
  classes: z.number().int().nonnegative(),
  students: z.number().int().nonnegative(),
  studentClassEnrollments: z.number().int().nonnegative(),
  classSessions: z.number().int().nonnegative(),
  studentQuestionResponses: z.number().int().nonnegative(),
  lessonQuestionShortlistItems: z.number().int().nonnegative(),
});

export const SHAREABLE_MANUAL_REVIEW_NOTICE =
  "shareable_approved mode performs scope-filtering (not automatic anonymization). Manually review free-text fields (title, description, evidence, stem/analysis) and bundled assets before external sharing.";

export const ManifestSchema = z.object({
  format: z.literal(QUESTION_BANK_BUNDLE_FORMAT),
  privacyMode: z.enum(["shareable_approved", "private_local_backup", "authorized_student_subset"]),
  exportedAt: isoDateSchema,
  manualReviewNotice: z.string().nullable().optional(),
  counts: BundleCountsSchema,
  assets: z.array(ManifestAssetSchema),
});

export const RecordsSchema = z.object({
  assets: z.array(z.object({
    id: z.string().min(1),
    assetKind: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: z.number().int().nonnegative(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    sha256: sha256Schema,
    relativeLocator: z.string().min(1),
    derivedFromAssetId: z.string().min(1).nullable().optional(),
    derivationMetaJson: z.string().nullable().optional(),
    createdAt: isoDateSchema,
  })),
  sourceMaterials: z.array(z.object({
    id: z.string().min(1),
    sha256: sha256Schema,
    title: z.string(),
    sourceKind: z.string().min(1),
    fileAssetId: z.string().min(1),
    mimeType: z.string().min(1),
    pageCount: z.number().int().nullable(),
    usageScope: z.string(),
    originNote: z.string().nullable(),
    pagesJson: z.string(),
    createdAt: isoDateSchema,
  })),
  questions: z.array(z.object({
    id: z.string().min(1),
    subject: z.string(),
    reviewState:z.enum(["recorded","unreviewed","withdrawn"]).optional(),
    level: z.string(),
    currentVersionId: z.string().nullable(),
    parentQuestionId: z.string().nullable(),
    analysisStatus: z.string(),
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
  })),
  questionVersions: z.array(z.object({
    id: z.string().min(1),
    questionId: z.string().min(1),
    versionNumber: z.number().int().min(1),
    changeKind: z.string(),
    sharedStemText: z.string().nullable(),
    stemText: z.string(),
    outlineJson: z.string().nullish(),
    optionsJson: z.string(),
    answerText: z.string().nullable(),
    analysisText: z.string().nullable(),
    analysisStatus: z.string(),
    originalImageAssetId: z.string().nullable(),
    diagramAssetIdsJson: z.string(),
    createdBy: z.string(),
    changeNote: z.string().nullable(),
    createdAt: isoDateSchema,
  })),
  questionSourceAppearances: z.array(z.object({
    id: z.string().min(1),
    materialId: z.string().min(1),
    questionId: z.string().min(1),
    locatorFingerprint: z.string(),
    origin:z.enum(["sheet","import","bank"]).optional(),
    position:z.number().int().nullable().optional(),
    importId:z.string().nullable().optional(),
    originalJson:z.string().optional(),
    imagesJson:z.string().optional(),
    issues:z.string().optional(),
    revision:z.number().int().optional(),
    questionNo: z.string(),
    sectionTitle: z.string().nullable(),
    pageStart: z.number().int().nullable(),
    pageEnd: z.number().int().nullable(),
    hasCrossPage: z.boolean(),
    hasSharedStem: z.boolean(),
    regionsJson: z.string(),
    maxScore: z.number().nullable(),
    createdAt: isoDateSchema,
  })),
  questionAnnotations: z.array(z.object({
    id: z.string().min(1),
    questionId: z.string().min(1),
    questionVersionId: z.string().min(1).nullable().optional(),
    dimension: z.string(),
    tag: z.string(),
    description: z.string().nullable(),
    evidence: z.string().nullable(),
    targetPart: z.string().nullable(),
    source: z.string(),
    supersedesId: z.string().nullable(),
    isActive: z.boolean(),
    createdAt: isoDateSchema,
  })),
  questionUsageRecords: z.array(z.object({
    id: z.string().min(1),
    questionId: z.string().min(1),
    questionVersionId: z.string().nullable(),
    sessionId: z.string().nullable(),
    usageKind: z.string(),
    occurredAt: z.string(),
    createdAt: isoDateSchema,
  })),
  semesters: z.array(z.object({
    id: z.string().min(1),
    name: z.string(),
    startDate: z.string(),
    endDate: z.string(),
    createdAt: isoDateSchema,
    deletedAt: isoDateSchema.nullable(),
    nextSchoolLessonNumber: z.number().int(),
  })),
  classes: z.array(z.object({
    id: z.string().min(1),
    semesterId: z.string().min(1),
    code: z.string(),
    name: z.string().nullable(),
    deletedAt: isoDateSchema.nullable(),
    nextLessonNumber: z.number().int(),
  })),
  students: z.array(z.object({
    id: z.string().min(1),
    name: z.string(),
    studentId: z.string().min(1),
    gender: z.string(),
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
  })),
  studentClassEnrollments: z.array(z.object({
    id: z.string().min(1),
    studentId: z.string().min(1),
    semesterId: z.string().min(1),
    classId: z.string().min(1),
    rosterStatus: z.enum(["ACTIVE", "INACTIVE"]),
    statusEffectiveAt: isoDateSchema,
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
  })),
  classSessions: z.array(z.object({
    id: z.string().min(1),
    code: z.string(),
    semesterId: z.string().min(1),
    semesterNumber: z.number().int(),
    type: z.enum(["REGULAR", "CHECKPOINT"]),
    lessonNumber: z.number().int().nullable(),
    displayLabel: z.string().nullable(),
    disabledMetrics: z.string(),
    metricDescriptors: z.string(),
    date: z.string(),
    classId: z.string().nullable(),
    createdAt: isoDateSchema,
  })),
  studentQuestionResponses: z.array(z.object({
    id: z.string().min(1),
    requestHash: z.string().nullable(),
    idempotencyKey: z.string().min(1),
    questionId: z.string().min(1),
    questionVersionId: z.string().min(1),
    sourceAppearanceId: z.string().nullable(),
    studentId: z.string().min(1),
    classId: z.string().nullable(),
    sessionId: z.string().nullable(),
    occurredAt: z.string(),
    submissionStatus: z.string(),
    assistLevel: z.string(),
    outcome: z.string(),
    classification: z.string(),
    initialAnswerText: z.string().nullable(),
    initialImageAssetId: z.string().nullable(),
    initialLocatorJson: z.string().nullable(),
    promptsJson: z.string(),
    revisedAnswerText: z.string().nullable(),
    revisedImageAssetId: z.string().nullable(),
    score: z.number().nullable(),
    maxScore: z.number().nullable(),
    aiDiagnosisJson: z.string().nullable(),
    teacherComment: z.string().nullable(),
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
  })),
  lessonQuestionShortlistItems: z.array(z.object({
    id: z.string().min(1),
    targetSessionId: z.string().min(1),
    questionId: z.string().min(1),
    pinnedVersionId: z.string().nullable(),
    status: z.string(),
    sortOrder: z.number().int(),
    selectionReason: z.string().nullable(),
    selectionSourceRef: z.string().nullable(),
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
  })),
});

export type QuestionBankBundleManifest = z.infer<typeof ManifestSchema>;
export type QuestionBankBundleRecords = z.infer<typeof RecordsSchema>;
export type QuestionBankBundleCounts = z.infer<typeof BundleCountsSchema>;

export interface MissingBundleFile {
  assetId: string;
  relativePath: string;
  expectedSha256: string;
  actualSha256?: string;
  reason: "invalid_path" | "missing" | "sha256_mismatch";
}

export interface BundlePolicyViolation {
  reason: string;
  detail: string;
}

export interface HeldMaterialReviewItem {
  id: string;
  title: string;
  usageScope: string;
  reason: "unapproved_usage_scope";
}

export interface HeldQuestionReviewItem {
  id: string;
  reason: "no_approved_appearance" | "mixed_or_unapproved_material_appearance" | "unapproved_parent_question";
  materialIds: string[];
}

export interface HeldForManualReviewSummary {
  materials: HeldMaterialReviewItem[];
  questions: HeldQuestionReviewItem[];
}

export class ShareableExportBlockedError extends ServiceError {
  readonly heldForManualReview: HeldForManualReviewSummary;

  constructor(message: string, heldForManualReview: HeldForManualReviewSummary) {
    super(message, 400);
    this.name = "ShareableExportBlockedError";
    this.heldForManualReview = heldForManualReview;
  }
}

export class QuestionBankBundleVerificationError extends Error {
  readonly missingFiles: MissingBundleFile[];
  readonly policyViolations: BundlePolicyViolation[];

  constructor(missingFiles: MissingBundleFile[], policyViolations: BundlePolicyViolation[] = []) {
    const fileSummary = missingFiles
      .map((item) => `${item.assetId} (${item.relativePath}: ${item.reason})`)
      .join("; ");
    const policySummary = policyViolations
      .map((item) => `${item.reason}: ${item.detail}`)
      .join("; ");
    const parts: string[] = [];
    if (missingFiles.length > 0) parts.push(`${missingFiles.length} file issue(s): ${fileSummary}`);
    if (policyViolations.length > 0) parts.push(`${policyViolations.length} policy violation(s): ${policySummary}`);
    super(`Question bank bundle verification failed (${parts.join(" | ") || "unknown"})`);
    this.name = "QuestionBankBundleVerificationError";
    this.missingFiles = missingFiles;
    this.policyViolations = policyViolations;
  }
}

export interface ExportBundleInput {
  targetDir: string;
  mode?: BundlePrivacyMode;
  questionIds?: string[];
  includeStudentData?: boolean;
  authorizedStudentIds?: string[];
  includeShortlistSessionIds?: string[];
  prismaClient?: PrismaClient;
  mediaRoot?: string;
}

export interface ExportBundleResult {
  targetDir: string;
  manifest: QuestionBankBundleManifest;
  heldForManualReview: HeldForManualReviewSummary;
  manualReviewNotice?: string | null;
}

export interface VerifyBundleResult {
  ok: boolean;
  format: typeof QUESTION_BANK_BUNDLE_FORMAT;
  privacyMode: BundlePrivacyMode;
  counts: QuestionBankBundleCounts;
  missingFiles: MissingBundleFile[];
  policyViolations: BundlePolicyViolation[];
}

export interface RestoreBundleInput {
  bundleDir: string;
  mediaRoot?: string;
  prismaClient?: PrismaClient;
}

export interface RestoreBundleResult {
  bundleDir: string;
  mediaRoot: string;
  privacyMode: BundlePrivacyMode;
  counts: QuestionBankBundleCounts;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function resolvePrismaClient(explicit?: PrismaClient): Promise<PrismaClient> {
  if (explicit) return explicit;
  const mod = await import("@/lib/prisma");
  return mod.prisma;
}

export function normalizeIdList(ids?: string[]): string[] {
  return Array.from(new Set((ids ?? []).map((id) => id.trim()).filter(Boolean)));
}

export function resolveMediaAssetPath(mediaRoot: string, relativeLocator: string): string {
  if (
    !relativeLocator.startsWith("question-assets/")
    || relativeLocator.includes("..")
    || relativeLocator.includes("\\")
    || path.posix.isAbsolute(relativeLocator)
  ) {
    throw new ServiceError(`Invalid question asset locator: ${relativeLocator}`, 400);
  }
  const root = path.resolve(mediaRoot);
  const destination = path.resolve(root, ...relativeLocator.split("/"));
  const rel = path.relative(root, destination);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ServiceError(`Question asset path escapes media root: ${relativeLocator}`, 400);
  }
  return destination;
}

export function resolveSafeBundleAssetPath(bundleDir: string, relativePath: string): string | null {
  if (
    !relativePath
    || !relativePath.startsWith("assets/")
    || relativePath.includes("..")
    || relativePath.includes("\\")
    || path.posix.isAbsolute(relativePath)
    || path.isAbsolute(relativePath)
  ) {
    return null;
  }
  const subPath = relativePath.slice("assets/".length);
  if (!subPath) return null;
  const assetsRoot = path.resolve(bundleDir, "assets");
  const destination = path.resolve(assetsRoot, ...subPath.split("/"));
  const rel = path.relative(assetsRoot, destination);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return destination;
}

export async function writeFileAtomic(destination: string, bytes: Uint8Array, expectedSha256: string): Promise<void> {
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  try {
    const existing = await fs.readFile(destination);
    if (sha256Hex(existing) === expectedSha256) {
      return;
    }
    throw new Error(`Asset hash collision on disk at ${destination}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const tempPath = `${destination}.tmp-${randomUUID()}`;
  const handle = await fs.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tempPath, destination);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

export function parseDiagramAssetIds(diagramAssetIdsJson: string): string[] {
  try {
    const parsed = JSON.parse(diagramAssetIdsJson || "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
  } catch {
    return [];
  }
}

export function extractMaterialAssetIds(material: { fileAssetId: string; pagesJson: string }): string[] {
  const ids = [material.fileAssetId];
  try {
    const parsed = JSON.parse(material.pagesJson || "{}") as {
      pageRasterAssetIds?: unknown;
      embeddedImageAssetMap?: unknown;
    };
    if (Array.isArray(parsed.pageRasterAssetIds)) {
      for (const id of parsed.pageRasterAssetIds) {
        if (typeof id === "string" && id) ids.push(id);
      }
    }
    if (parsed.embeddedImageAssetMap && typeof parsed.embeddedImageAssetMap === "object" && !Array.isArray(parsed.embeddedImageAssetMap)) {
      for (const id of Object.values(parsed.embeddedImageAssetMap as Record<string, unknown>)) {
        if (typeof id === "string" && id) ids.push(id);
      }
    }
  } catch {
    // ignore malformed pagesJson
  }
  return ids;
}

export function subsetPages(json:string,versions:Set<string>){
  const m=JSON.parse(json||"{}");
  if(!Array.isArray(m.questions))return json;
  m.questions=m.questions.filter((q:{versionRef?:string})=>q.versionRef && versions.has(q.versionRef));
  const keep=new Set(m.questions.map((q:{questionNo:string})=>q.questionNo));
  // Partial exports contain the pinned prompt and its own anchors only.
  // Omit other working notes, assignment state and original teacher decisions.
  delete m.review;delete m.intake;
  if(m.groups)m.groups=m.groups.filter((g:{members:{no:string}[]})=>g.members.every(i=>keep.has(i.no)));
  return JSON.stringify(m);
}
export function remapMaterialPagesJson(pagesJson: string, assetIdMap: Map<string, string>): string {
  try {
    const parsed = JSON.parse(pagesJson || "{}") as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return pagesJson;
    if (Array.isArray(parsed.pageRasterAssetIds)) {
      parsed.pageRasterAssetIds = parsed.pageRasterAssetIds.map((id) =>
        typeof id === "string" ? (assetIdMap.get(id) ?? id) : id,
      );
    }
    if (parsed.embeddedImageAssetMap && typeof parsed.embeddedImageAssetMap === "object" && !Array.isArray(parsed.embeddedImageAssetMap)) {
      const nextMap: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed.embeddedImageAssetMap as Record<string, unknown>)) {
        nextMap[k] = typeof v === "string" ? (assetIdMap.get(v) ?? v) : v;
      }
      parsed.embeddedImageAssetMap = nextMap;
    }
    return JSON.stringify(parsed);
  } catch {
    return pagesJson;
  }
}

export function toBundleAssetRelativePath(relativeLocator: string): string {
  const subPath = relativeLocator.startsWith("question-assets/")
    ? relativeLocator.slice("question-assets/".length)
    : relativeLocator;
  return path.posix.join("assets", subPath);
}
