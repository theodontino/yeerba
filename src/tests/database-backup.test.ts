import { createClient } from "@libsql/client";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sqliteFileUrl } from "@/lib/sqlite-file-url";
import {
  createDatabaseBackup,
  resolveDatabasePath,
  restoreDatabaseBackup,
  verifyDatabaseBackup,
  verifyDatabaseFile,
} from "@/services/database-backup-service";

let testRoot = "";

async function createTestDatabase(databasePath: string) {
  const client = createClient({ url: sqliteFileUrl(databasePath) });
  for (const table of [
    "Class",
    "Student",
    "Semester",
    "ClassSession",
    "SessionMetric",
    "Attendance",
    "_prisma_migrations",
  ]) {
    await client.execute(`CREATE TABLE "${table}" (id TEXT PRIMARY KEY)`);
  }
  await client.execute("INSERT INTO Student (id) VALUES ('student-1')");
  client.close();
}

afterEach(async () => {
  if (testRoot) {
    await rm(testRoot, { recursive: true, force: true });
  }
  testRoot = "";
});

function testParentDirectory() {
  return process.env.STUDENT_TRACK_RUNTIME_ROOT || tmpdir();
}

describe("database backup and restore", () => {
  it("resolves absolute SQLite file connection strings with spaces", () => {
    const databasePath = resolve(tmpdir(), "Student Track", "database", "student-track.db");
    const databaseUrl = sqliteFileUrl(databasePath);

    expect(databaseUrl).toBe(`file:${databasePath.replaceAll("\\", "/")}`);
    expect(databaseUrl).toContain("Student Track");
    expect(databaseUrl).not.toContain("%20");
    expect(resolveDatabasePath(databaseUrl)).toBe(databasePath);
  });

  it("creates, verifies, and restores a consistent snapshot", async () => {
    testRoot = await mkdtemp(resolve(testParentDirectory(), "database-backup-"));
    const databasePath = resolve(testRoot, "live.db");
    const archiveDir = resolve(testRoot, "archives");
    const mediaRoot = resolve(testRoot, "student-media");
    await createTestDatabase(databasePath);
    await mkdir(resolve(mediaRoot, "recordings", "synthetic"), { recursive: true });
    await writeFile(resolve(mediaRoot, "recordings", "synthetic", "segment.m4a"), "original-media");

    const backup = await createDatabaseBackup({ databasePath, archiveDir, prefix: "test", mediaRoot });
    await expect(verifyDatabaseBackup(backup.backupPath)).resolves.toMatchObject({
      verification: { integrity: "ok", rowCounts: { Student: 1 } },
      media: { files: [{ path: "recordings/synthetic/segment.m4a" }] },
    });

    const client = createClient({ url: sqliteFileUrl(databasePath) });
    await client.execute("INSERT INTO Student (id) VALUES ('student-2')");
    client.close();
    await writeFile(resolve(mediaRoot, "recordings", "synthetic", "segment.m4a"), "changed-media");

    const restored = await restoreDatabaseBackup({ backupPath: backup.backupPath, databasePath, archiveDir, mediaRoot });
    expect(restored.verification.rowCounts.Student).toBe(1);
    await expect(verifyDatabaseFile(databasePath)).resolves.toMatchObject({ rowCounts: { Student: 1 } });
    await expect(readFile(resolve(mediaRoot, "recordings", "synthetic", "segment.m4a"), "utf8"))
      .resolves.toBe("original-media");
  });

  it("rejects a backup whose checksum no longer matches", async () => {
    testRoot = await mkdtemp(resolve(testParentDirectory(), "database-backup-"));
    const databasePath = resolve(testRoot, "live.db");
    const archiveDir = resolve(testRoot, "archives");
    await createTestDatabase(databasePath);
    const backup = await createDatabaseBackup({ databasePath, archiveDir, prefix: "test" });

    await appendFile(backup.backupPath, "tampered");
    await expect(verifyDatabaseBackup(backup.backupPath)).rejects.toThrow("校验和不匹配");
  });
  it("restores attachments across roots, restores explicit empty snapshots and preserves unknown legacy roots", async () => {
    testRoot = await mkdtemp(resolve(testParentDirectory(), "database-backup-files-"));
    const databasePath = resolve(testRoot, "live.db"), archiveDir=resolve(testRoot, "archives");
    const roots=(name:string)=>({databasePath,archiveDir,mediaRoot:resolve(testRoot,name,"media"),attachmentRoot:resolve(testRoot,name,"attachments")});
    const a=roots("source"), b=roots("destination");
    await createTestDatabase(databasePath);
    const empty=await createDatabaseBackup(a);
    await mkdir(resolve(a.attachmentRoot,"plan"),{recursive:true});
    await writeFile(resolve(a.attachmentRoot,"plan","note.txt"),"first");
    const snapshot=await createDatabaseBackup(a);
    await restoreDatabaseBackup({...b,backupPath:snapshot.backupPath});
    const note=resolve(b.attachmentRoot,"plan","note.txt");
    expect(await readFile(note,"utf8")).toBe("first");
    const legacy={...empty.manifest,formatVersion:1,media:undefined,attachments:undefined};
    await writeFile(empty.manifestPath,JSON.stringify(legacy));
    const result=await restoreDatabaseBackup({...b,backupPath:empty.backupPath});
    expect(result.preserved).toEqual(["media","attachments"]);
    expect(await readFile(note,"utf8")).toBe("first");
    await writeFile(empty.manifestPath,JSON.stringify(empty.manifest));
    await writeFile(resolve(b.mediaRoot,"extra.txt"),"later");
    await restoreDatabaseBackup({...b,backupPath:empty.backupPath});
    await expect(readFile(note)).rejects.toMatchObject({code:"ENOENT"});
    await expect(readFile(resolve(b.mediaRoot,"extra.txt"))).rejects.toMatchObject({code:"ENOENT"});
    await writeFile(snapshot.backupPath+".attachments/plan/note.txt","wrong");
    await expect(restoreDatabaseBackup({...b,backupPath:snapshot.backupPath})).rejects.toThrow("校验失败");
    await expect(readFile(note)).rejects.toMatchObject({code:"ENOENT"});
  });
  it("restores onto a new machine and can repair an already missing attachment", async()=>{
    testRoot=await mkdtemp(resolve(testParentDirectory(),"database-recovery-"));
    const setup=(side:string)=>({databasePath:resolve(testRoot,side,"db","live.db"),archiveDir:resolve(testRoot,"archives"),
      attachmentRoot:resolve(testRoot,side,"attachments"),mediaRoot:resolve(testRoot,side,"media")});
    const from=setup("source"),to=setup("clean");
    await mkdir(resolve(testRoot,"source","db"),{recursive:true});
    await createTestDatabase(from.databasePath);
    await mkdir(resolve(from.attachmentRoot,"x"),{recursive:true});
    await writeFile(resolve(from.attachmentRoot,"x","a"),"abc");
    const sql=createClient({url:sqliteFileUrl(from.databasePath)});
    await sql.execute("CREATE TABLE FeedbackAttachment(relativeLocator TEXT,sizeBytes INTEGER,sha256 TEXT,status TEXT)");
    await sql.execute("INSERT INTO FeedbackAttachment VALUES ('feedback-attachments/x/a',3,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad','available')");
    sql.close();
    const {backupPath}=await createDatabaseBackup(from);
    expect((await restoreDatabaseBackup({...to,backupPath})).preRestore).toBeNull();
    const file=resolve(to.attachmentRoot,"x","a");
    expect(await readFile(file,"utf8")).toBe("abc");
    await rm(file);
    await expect(createDatabaseBackup(to)).rejects.toThrow("不完整快照");
    const repair=await restoreDatabaseBackup({...to,backupPath});
    expect(repair.preRestore?.manifest.missingAttachmentLinks).toBe(1);
    expect(await readFile(file,"utf8")).toBe("abc");
  });
});
