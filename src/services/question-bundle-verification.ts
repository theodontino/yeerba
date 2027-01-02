import { promises as fs } from "node:fs";
import path from "node:path";
import { ServiceError } from "@/services/service-error";
import {
  type VerifyBundleResult,
  type QuestionBankBundleManifest,
  type QuestionBankBundleRecords,
  ManifestSchema,
  RecordsSchema,
  type BundlePolicyViolation,
  SHAREABLE_USAGE_SCOPES,
  SHAREABLE_ASSET_KINDS,
  STUDENT_ASSET_KINDS,
  type MissingBundleFile,
  toBundleAssetRelativePath,
  resolveSafeBundleAssetPath,
  sha256Hex,
} from "./question-bundle-format";

export async function loadAndVerifyBundle(bundleDir: string): Promise<{
  verification: VerifyBundleResult;
  manifest: QuestionBankBundleManifest;
  records: QuestionBankBundleRecords;
}> {
  const resolvedDir = path.resolve(bundleDir);
  const manifestRaw = await fs.readFile(path.join(resolvedDir, "manifest.json"), "utf8").catch(() => {
    throw new ServiceError(`Bundle manifest.json not found in ${resolvedDir}`, 404);
  });
  const recordsRaw = await fs.readFile(path.join(resolvedDir, "records.json"), "utf8").catch(() => {
    throw new ServiceError(`Bundle records.json not found in ${resolvedDir}`, 404);
  });

  const manifest = ManifestSchema.parse(JSON.parse(manifestRaw));
  const records = RecordsSchema.parse(JSON.parse(recordsRaw));

  const policyViolations: BundlePolicyViolation[] = [];

  if (manifest.privacyMode === "shareable_approved") {
    for (const m of records.sourceMaterials) {
      if (!SHAREABLE_USAGE_SCOPES.has(m.usageScope)) {
        policyViolations.push({
          reason: "unapproved_material_usage_scope",
          detail: `SourceMaterial ${m.id} has unapproved usageScope=${m.usageScope}`,
        });
      }
      if (m.originNote !== null) {
        policyViolations.push({
          reason: "non_null_origin_note",
          detail: `SourceMaterial ${m.id} retains non-null originNote`,
        });
      }
      if (m.pagesJson !== "[]") {
        policyViolations.push({
          reason: "non_empty_pages_json",
          detail: `SourceMaterial ${m.id} retains non-empty pagesJson`,
        });
      }
    }
    for (const v of records.questionVersions) {
      if (v.changeNote !== null) {
        policyViolations.push({
          reason: "non_null_change_note",
          detail: `QuestionVersion ${v.id} retains non-null changeNote`,
        });
      }
    }
    for (const a of records.assets) {
      if (a.assetKind === "response_crop") {
        policyViolations.push({
          reason: "student_response_asset",
          detail: `Record asset ${a.id} has assetKind=response_crop`,
        });
      } else if (!SHAREABLE_ASSET_KINDS.has(a.assetKind)) {
        policyViolations.push({
          reason: "disallowed_asset_kind_in_shareable",
          detail: `Record asset ${a.id} has disallowed assetKind=${a.assetKind}`,
        });
      }
    }
    for (const a of manifest.assets) {
      if (a.assetKind === "response_crop") {
        policyViolations.push({
          reason: "student_response_asset",
          detail: `Manifest asset ${a.assetId} has assetKind=response_crop`,
        });
      } else if (!SHAREABLE_ASSET_KINDS.has(a.assetKind)) {
        policyViolations.push({
          reason: "disallowed_asset_kind_in_shareable",
          detail: `Manifest asset ${a.assetId} has disallowed assetKind=${a.assetKind}`,
        });
      }
    }
    if (records.semesters.length > 0) {
      policyViolations.push({ reason: "semester_records_present", detail: `${records.semesters.length} semester record(s) present` });
    }
    if (records.classes.length > 0) {
      policyViolations.push({ reason: "class_records_present", detail: `${records.classes.length} class record(s) present` });
    }
    if (records.students.length > 0) {
      policyViolations.push({ reason: "student_records_present", detail: `${records.students.length} student record(s) present` });
    }
    if (records.studentClassEnrollments.length > 0) {
      policyViolations.push({ reason: "enrollment_records_present", detail: `${records.studentClassEnrollments.length} enrollment record(s) present` });
    }
    if (records.classSessions.length > 0) {
      policyViolations.push({ reason: "session_records_present", detail: `${records.classSessions.length} classSession record(s) present` });
    }
    if (records.studentQuestionResponses.length > 0) {
      policyViolations.push({ reason: "student_response_records_present", detail: `${records.studentQuestionResponses.length} studentQuestionResponse record(s) present` });
    }
    if (records.lessonQuestionShortlistItems.length > 0) {
      policyViolations.push({ reason: "shortlist_records_present", detail: `${records.lessonQuestionShortlistItems.length} shortlist item(s) present` });
    }
    for (const u of records.questionUsageRecords) {
      if (u.sessionId !== null) {
        policyViolations.push({
          reason: "usage_session_id_present",
          detail: `QuestionUsageRecord ${u.id} retains non-null sessionId`,
        });
      }
    }
  } else if (manifest.privacyMode === "private_local_backup") {
    for (const a of records.assets) {
      if (STUDENT_ASSET_KINDS.has(a.assetKind)) {
        policyViolations.push({
          reason: "student_response_asset",
          detail: `Record asset ${a.id} has assetKind=${a.assetKind} in private_local_backup`,
        });
      }
    }
    for (const a of manifest.assets) {
      if (STUDENT_ASSET_KINDS.has(a.assetKind)) {
        policyViolations.push({
          reason: "student_response_asset",
          detail: `Manifest asset ${a.assetId} has assetKind=${a.assetKind} in private_local_backup`,
        });
      }
    }
    if (records.students.length > 0 || records.studentQuestionResponses.length > 0 || records.lessonQuestionShortlistItems.length > 0) {
      policyViolations.push({
        reason: "student_records_present",
        detail: "private_local_backup must redact student/response/shortlist records",
      });
    }
  }

  const missingFiles: MissingBundleFile[] = [];
  const manifestAssetIds = new Set(manifest.assets.map((a) => a.assetId));
  for (const recAsset of records.assets) {
    if (!manifestAssetIds.has(recAsset.id)) {
      missingFiles.push({
        assetId: recAsset.id,
        relativePath: toBundleAssetRelativePath(recAsset.relativeLocator),
        expectedSha256: recAsset.sha256,
        reason: "missing",
      });
    }
  }

  const assetsRoot = path.resolve(resolvedDir, "assets");
  let realAssetsRoot: string | null = null;
  try {
    realAssetsRoot = await fs.realpath(assetsRoot);
  } catch {
    realAssetsRoot = null;
  }

  for (const entry of manifest.assets) {
    const candidate = resolveSafeBundleAssetPath(resolvedDir, entry.relativePath);
    if (!candidate) {
      missingFiles.push({
        assetId: entry.assetId,
        relativePath: entry.relativePath,
        expectedSha256: entry.sha256,
        reason: "invalid_path",
      });
      continue;
    }

    try {
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink()) {
        if (!realAssetsRoot) {
          missingFiles.push({
            assetId: entry.assetId,
            relativePath: entry.relativePath,
            expectedSha256: entry.sha256,
            reason: "invalid_path",
          });
          continue;
        }
        const realFile = await fs.realpath(candidate);
        const rel = path.relative(realAssetsRoot, realFile);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          missingFiles.push({
            assetId: entry.assetId,
            relativePath: entry.relativePath,
            expectedSha256: entry.sha256,
            reason: "invalid_path",
          });
          continue;
        }
      }
      const bytes = await fs.readFile(candidate);
      const actualSha256 = sha256Hex(bytes);
      if (actualSha256 !== entry.sha256) {
        missingFiles.push({
          assetId: entry.assetId,
          relativePath: entry.relativePath,
          expectedSha256: entry.sha256,
          actualSha256,
          reason: "sha256_mismatch",
        });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      missingFiles.push({
        assetId: entry.assetId,
        relativePath: entry.relativePath,
        expectedSha256: entry.sha256,
        reason: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "invalid_path",
      });
    }
  }

  const verification: VerifyBundleResult = {
    ok: missingFiles.length === 0 && policyViolations.length === 0,
    format: manifest.format,
    privacyMode: manifest.privacyMode,
    counts: manifest.counts,
    missingFiles,
    policyViolations,
  };

  return { verification, manifest, records };
}

export async function verifyQuestionBankBundle(bundleDir: string): Promise<VerifyBundleResult> {
  const { verification } = await loadAndVerifyBundle(bundleDir);
  return verification;
}
