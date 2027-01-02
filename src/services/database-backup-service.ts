import { createClient } from "@libsql/client";
import { createReadStream } from "node:fs";
import { feedbackAttachmentRoot } from "./feedback-attachment-storage";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStudentTrackArchiveRoot } from "@/lib/runtime-paths";
import { sqliteFileUrl } from "@/lib/sqlite-file-url";
import { studentMediaRoot } from "@/services/student-media-storage";

const REQUIRED_TABLES = [
  "Class",
  "Student",
  "Semester",
  "ClassSession",
  "SessionMetric",
  "Attendance",
  "_prisma_migrations",
] as const;

const COUNTED_TABLES = ["Student", "Semester", "ClassSession", "SessionMetric", "Attendance"] as const;

export interface DatabaseVerification {
  integrity: "ok";
  tables: string[];
  rowCounts: Record<string, number>;
}

export interface DatabaseBackupManifest {
  formatVersion: 1 | 2;
  attachments?: DatabaseBackupManifest["media"];
  missingAttachmentLinks?: number;
  createdAt: string;
  databaseFile: string;
  sizeBytes: number;
  sha256: string;
  verification: DatabaseVerification;
  media?: {
    directory: string;
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
}

export interface DatabaseBackupResult {
  backupPath: string;
  manifestPath: string;
  manifest: DatabaseBackupManifest;
}

function databaseUrlForPath(databasePath: string) {
  return sqliteFileUrl(databasePath);
}

function escapeSqlString(value: string) {
  return value.replaceAll("'", "''");
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function sha256(filePath: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(/* turbopackIgnore: true */ filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function fileExists(path: string) {
  try { await stat(/* turbopackIgnore: true */ path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function mediaFiles(root: string, current = root): Promise<string[]> {
  if (!(await fileExists(root))) return [];
  const entries = await readdir(/* turbopackIgnore: true */ current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const target = join(current, entry.name);
    if (entry.isDirectory()) files.push(...await mediaFiles(root, target));
    else if (entry.isFile()) files.push(target);
    else throw new Error("备份目录中发现非普通文件，未跟随链接");
  }
  return files.sort();
}

async function copyMediaSnapshot(sourceRoot: string, destinationRoot: string) {
  await mkdir(/* turbopackIgnore: true */ destinationRoot, { mode: 0o700 });
  const files = await mediaFiles(sourceRoot);
  const manifest: Array<{ path: string; sizeBytes: number; sha256: string }> = [];
  for (const source of files) {
    const relativePath = relative(sourceRoot, source).split("\\").join("/");
    const destination = resolve(/* turbopackIgnore: true */ destinationRoot, ...relativePath.split("/"));
    await mkdir(/* turbopackIgnore: true */ dirname(destination), { recursive: true });
    await copyFile(/* turbopackIgnore: true */ source, destination);
    const info = await stat(/* turbopackIgnore: true */ destination);
    manifest.push({ path: relativePath, sizeBytes: info.size, sha256: await sha256(destination) });
  }
  return manifest;
}

async function verifyMediaSnapshot(root: string, expected: NonNullable<DatabaseBackupManifest["media"]>["files"]) {
  if (!await fileExists(root)) throw new Error("备份文件目录缺失");
  const actualFiles = await mediaFiles(root);
  const actualPaths = actualFiles.map((file) => relative(root, file).split("\\").join("/")).sort();
  const expectedPaths = expected.map((file) => file.path).sort();
  if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) throw new Error("媒体备份文件清单不匹配");
  for (const item of expected) {
    if (!item.path || item.path.split("/").includes("..") || isAbsolute(item.path)) throw new Error("媒体备份路径无效");
    const target = resolve(/* turbopackIgnore: true */ root, ...item.path.split("/"));
    const info = await stat(/* turbopackIgnore: true */ target);
    if (info.size !== item.sizeBytes || await sha256(target) !== item.sha256) {
      throw new Error(`媒体备份校验失败: ${item.path}`);
    }
  }
}

export function resolveDatabasePath(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl?.startsWith("file:")) {
    throw new Error("当前备份工具仅支持本地 SQLite file: DATABASE_URL");
  }
  if (databaseUrl.startsWith("file://")) return fileURLToPath(new URL(databaseUrl));
  const value = databaseUrl.slice("file:".length);
  return resolve(/* turbopackIgnore: true */ process.cwd(), value);
}

/**
 * Opens a SQLite database independently and verifies file integrity, required
 * schema tables, and a small set of row counts without modifying the database.
 */
export async function verifyDatabaseFile(databasePath: string): Promise<DatabaseVerification> {
  const absolutePath = resolve(/* turbopackIgnore: true */ databasePath);
  const client = createClient({ url: databaseUrlForPath(absolutePath) });
  try {
    const integrityResult = await client.execute("PRAGMA integrity_check");
    const integrityValues = integrityResult.rows.map((row) => String(row.integrity_check));
    if (integrityValues.length !== 1 || integrityValues[0] !== "ok") {
      throw new Error(`SQLite 完整性检查失败: ${integrityValues.join("; ") || "无结果"}`);
    }

    const tableResult = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
    const tables = tableResult.rows.map((row) => String(row.name)).sort();
    const missingTables = REQUIRED_TABLES.filter((table) => !tables.includes(table));
    if (missingTables.length > 0) {
      throw new Error(`备份缺少核心表: ${missingTables.join(", ")}`);
    }

    const rowCounts: Record<string, number> = {};
    for (const table of COUNTED_TABLES) {
      const result = await client.execute(`SELECT COUNT(*) AS count FROM "${table}"`);
      rowCounts[table] = Number(result.rows[0]?.count ?? 0);
    }

    return { integrity: "ok", tables, rowCounts };
  } finally {
    client.close();
  }
}

function snapshotRoots(options: { mediaRoot?: string; attachmentRoot?: string }, archive: string, database: string) {
  const mediaRoot = resolve(/* turbopackIgnore: true */ options.mediaRoot ?? studentMediaRoot());
  const attachmentRoot = resolve(/* turbopackIgnore: true */ options.attachmentRoot ??
    (options.mediaRoot ? join(dirname(mediaRoot), "feedback-attachments") : feedbackAttachmentRoot()));
  for (const [root, other] of [[mediaRoot, attachmentRoot], [attachmentRoot, mediaRoot]]) {
    for (const path of [archive, database, other]) {
      const rel = relative(root, path);
      if (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) throw new Error("媒体、附件和数据库备份目录不能重叠");
    }
  }
  return { mediaRoot, attachmentRoot };
}

async function missingAttachmentLinks(database: string, manifest: DatabaseBackupManifest) {
  if (!manifest.attachments || !manifest.verification.tables.includes("FeedbackAttachment")) return 0;
  const index = new Map(manifest.attachments.files.map(file => ["feedback-attachments/" + file.path, file]));
  const client = createClient({url:databaseUrlForPath(database)});
  try {
    const rows = await client.execute("SELECT relativeLocator,sizeBytes,sha256 FROM FeedbackAttachment WHERE status='available'");
    let missing=0;
    for (const row of rows.rows) {
      const file = index.get(String(row.relativeLocator));
      if (!file || file.sizeBytes !== Number(row.sizeBytes) || file.sha256 !== row.sha256)
        missing++;
    }
    return missing;
  } finally { client.close(); }
}

/**
 * Creates a consistent SQLite snapshot using VACUUM INTO, verifies it, and
 * writes a checksum manifest next to the database file.
 */
type SnapshotOptions = {
  databasePath?: string;
  archiveDir?: string;
  prefix?: string;
  mediaRoot?: string;
  attachmentRoot?: string;
};
export function createDatabaseBackup(options:SnapshotOptions={}) {
  return snapshotDatabase(options,false);
}

// A missing attachment must not prevent recovery from an intact copy. Preserve
// the incomplete pre-restore state and label it as such, never as a healthy backup.
async function snapshotDatabase(options:SnapshotOptions, recovery:boolean): Promise<DatabaseBackupResult> {
  const databasePath = resolve(/* turbopackIgnore: true */ options.databasePath ?? resolveDatabasePath());
  const archiveDir = resolve(/* turbopackIgnore: true */ options.archiveDir ?? resolveStudentTrackArchiveRoot());
  const prefix = options.prefix ?? "student-track";
  if (!await fileExists(databasePath)) throw new Error("数据库文件不存在");
  if(!prefix || basename(prefix)!==prefix)throw new Error("备份名称无效");
  await mkdir(/* turbopackIgnore: true */ archiveDir, { recursive: true });

  const backupPath = resolve(/* turbopackIgnore: true */ archiveDir, `${prefix}_${timestamp()}.db`);
  const manifestPath = `${backupPath}.json`;
  const { mediaRoot, attachmentRoot } = snapshotRoots(options, archiveDir, databasePath);
  const mediaPath = `${backupPath}.media`;
  const attachmentPath = `${backupPath}.attachments`;
  const client = createClient({ url: databaseUrlForPath(databasePath) });
  try {
    await client.execute(`VACUUM INTO '${escapeSqlString(backupPath)}'`);
  } finally {
    client.close();
  }

  const verification = await verifyDatabaseFile(backupPath);
  const mediaSnapshot = await copyMediaSnapshot(mediaRoot, mediaPath);
  const attachments = await copyMediaSnapshot(attachmentRoot, attachmentPath);
  const fileStat = await stat(/* turbopackIgnore: true */ backupPath);
  const manifest: DatabaseBackupManifest = {
    formatVersion: 2,
    createdAt: new Date().toISOString(),
    databaseFile: basename(backupPath),
    sizeBytes: fileStat.size,
    sha256: await sha256(backupPath),
    verification,
    media: { directory: basename(mediaPath), files: mediaSnapshot },
    attachments: { directory: basename(attachmentPath), files: attachments },
  };
  const missing=await missingAttachmentLinks(backupPath, manifest);
  if(missing)manifest.missingAttachmentLinks=missing;
  await writeFile(/* turbopackIgnore: true */ manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if(missing&&!recovery)throw new Error("可用反馈附件与库内记录不符，已保留不完整快照，未继续清理");
  return { backupPath, manifestPath, manifest };
}

/**
 * Verifies a backup and its checksum manifest. This is also the non-destructive
 * restore drill used in routine maintenance.
 */
export function verifyDatabaseBackup(backupPath:string){
  return checkSnapshot(backupPath,false);
}
async function checkSnapshot(backupPath: string,recovery:boolean): Promise<DatabaseBackupManifest> {
  const absolutePath = resolve(/* turbopackIgnore: true */ backupPath);
  const manifestPath = `${absolutePath}.json`;
  if(!await fileExists(absolutePath))throw new Error("备份文件不存在");
  let manifest: DatabaseBackupManifest;
  try {
    manifest = JSON.parse(await readFile(/* turbopackIgnore: true */ manifestPath, "utf8")) as DatabaseBackupManifest;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    if (await fileExists(absolutePath + ".attachments") || await fileExists(absolutePath + ".media")) throw new Error("有文件快照但缺少备份清单");
    const verification = await verifyDatabaseFile(absolutePath);
    const fileStat = await stat(/* turbopackIgnore: true */ absolutePath);
    manifest = {
      formatVersion: 1,
      createdAt: fileStat.mtime.toISOString(),
      databaseFile: basename(absolutePath),
      sizeBytes: fileStat.size,
      sha256: await sha256(absolutePath),
      verification,
    };
    await writeFile(/* turbopackIgnore: true */ manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return manifest;
  }
  if (![1,2].includes(manifest.formatVersion) || manifest.databaseFile !== basename(absolutePath)) {
    throw new Error("备份清单格式或文件名不匹配");
  }
  const checksum = await sha256(absolutePath);
  if (checksum !== manifest.sha256) throw new Error("备份校验和不匹配，文件可能已损坏");
  if (manifest.media) {
    if (manifest.media.directory !== basename(`${absolutePath}.media`)) throw new Error("媒体备份目录不匹配");
    await verifyMediaSnapshot(`${absolutePath}.media`, manifest.media.files);
  }

  if (manifest.formatVersion === 2 && (!manifest.media || !manifest.attachments)) throw new Error("备份缺少媒体或附件清单");
  if (manifest.attachments) {
    if (manifest.attachments.directory !== basename(absolutePath + ".attachments")) throw new Error("附件备份目录不匹配");
    await verifyMediaSnapshot(absolutePath + ".attachments", manifest.attachments.files);
  }
  const verification = await verifyDatabaseFile(absolutePath);
  const missing=await missingAttachmentLinks(absolutePath,{...manifest,verification});
  if(missing!== (manifest.missingAttachmentLinks??0) || missing && !recovery)
    throw new Error("备份中的可用反馈附件缺失或与数据库记录不符");
  return { ...manifest, verification };
}

/**
 * Restores a verified backup from the configured archives directory. The live
 * application must be stopped first. A pre-restore backup is created, and is
 * used to roll back automatically if post-restore verification fails.
 */
export async function restoreDatabaseBackup(options: {
  backupPath: string;
  databasePath?: string;
  archiveDir?: string;
  mediaRoot?: string;
  attachmentRoot?: string;
}) {
  const databasePath = resolve(/* turbopackIgnore: true */ options.databasePath ?? resolveDatabasePath());
  const archiveDir = resolve(/* turbopackIgnore: true */ options.archiveDir ?? resolveStudentTrackArchiveRoot());
  const backupPath = resolve(/* turbopackIgnore: true */ options.backupPath);
  const { mediaRoot, attachmentRoot } = snapshotRoots(options, archiveDir, databasePath);
  const relativeBackupPath = relative(archiveDir, backupPath);
  if (relativeBackupPath.startsWith("..") || isAbsolute(relativeBackupPath)) {
    throw new Error("只能恢复 archives 目录中的备份");
  }

  const restoredManifest = await verifyDatabaseBackup(backupPath);
  if(databasePath===backupPath)throw new Error("恢复目标不能是备份本身");
  const existing=await fileExists(databasePath);
  if(!existing){
    if((await mediaFiles(mediaRoot)).length || (await mediaFiles(attachmentRoot)).length ||
      await fileExists(databasePath+"-wal")||await fileExists(databasePath+"-journal")||await fileExists(databasePath+"-shm"))
      throw new Error("目标没有主库但仍有资料，请使用空目录恢复，现有文件未改动");
    await mkdir(/* turbopackIgnore: true */ dirname(databasePath),{recursive:true});
  }
  const preRestore = existing?await snapshotDatabase({
    databasePath,
    archiveDir,
    prefix: "pre-restore",
    mediaRoot, attachmentRoot,
  },true):null;
  if(preRestore)await checkSnapshot(preRestore.backupPath,true);
  const token = randomUUID();
  const temporaryPath = databasePath + ".restore-" + token;
  // An old backup without a manifest for a root says nothing about its contents.
  // New backups explicitly distinguish no files from an unknown snapshot.
  const preserved: string[] = [];
  const swaps = [
    {root:mediaRoot, key:"media", snapshot:restoredManifest.media},
    {root:attachmentRoot, key:"attachments", snapshot:restoredManifest.attachments},
  ].flatMap(({root,key,snapshot}) => {
    if (!snapshot) { preserved.push(key); return []; }
    return [{root, snapshot, from:backupPath+"."+key, temp:root+".restore-"+token,
      previous:root+".previous-"+token, moved:false, installed:false}];
  });
  async function clearSidecars() {
    for (const suffix of ["-wal","-shm","-journal"]) await rm(/* turbopackIgnore: true */ databasePath+suffix, {force:true});
  }
  let databaseChanged = false;
  try {
    await copyFile(/* turbopackIgnore: true */ backupPath, temporaryPath);
    if (await sha256(temporaryPath) !== restoredManifest.sha256) throw new Error("恢复文件校验失败");
    for (const s of swaps) {
      await mkdir(/* turbopackIgnore: true */ dirname(s.root), {recursive:true});
      await copyMediaSnapshot(s.from, s.temp);
      await verifyMediaSnapshot(s.temp, s.snapshot.files);
    }
    for (const s of swaps) {
      if (await fileExists(s.root)) {
        await rename(/* turbopackIgnore: true */ s.root,s.previous);
        s.moved = true;
      }
      await rename(/* turbopackIgnore: true */ s.temp,s.root);
      s.installed = true;
    }
    await rename(/* turbopackIgnore: true */ temporaryPath, databasePath);
    databaseChanged = true;
    await clearSidecars();
    const verification = await verifyDatabaseFile(databasePath);
    for (const s of swaps) await verifyMediaSnapshot(s.root,s.snapshot.files);
    // Cleanup failure cannot make a verified restore look unsuccessful.
    for (const s of swaps) if (s.moved) await rm(/* turbopackIgnore: true */ s.previous,{recursive:true,force:true}).catch(()=>undefined);
    return { restoredManifest, preRestore, verification, preserved };
  } catch (error) {
    const failures:unknown[] = [];
    for (const s of swaps.reverse()) {
      try {
        if (s.installed) await rename(/* turbopackIgnore: true */ s.root,s.temp);
        if (s.moved) await rename(/* turbopackIgnore: true */ s.previous,s.root);
      } catch (cause) { failures.push(cause); }
    }
    if (databaseChanged) try {
      if(preRestore)await copyFile(/* turbopackIgnore: true */ preRestore.backupPath, databasePath);
      else await rm(/* turbopackIgnore: true */ databasePath,{force:true});
      await clearSidecars();
      if(preRestore)await verifyDatabaseFile(databasePath);
    } catch (cause) { failures.push(cause); }
    if (failures.length) throw new AggregateError([error,...failures],"恢复未完成，请使用恢复前备份核对");
    throw error;
  } finally {
    for (const path of [temporaryPath,...swaps.map(s=>s.temp)])
      await rm(/* turbopackIgnore: true */ path,{recursive:true,force:true}).catch(()=>undefined);
  }
}
