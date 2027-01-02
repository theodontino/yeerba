import { inflateRawSync } from "node:zlib";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { resolveStudentTrackRuntimePath } from "@/lib/runtime-paths";
import { isStepClassroomExport } from "@/lib/step-classroom-format";
import {
  type IntakeFile,
  type ExpandedFeedbackIntakeFile,
  type FeedbackIntakeIssue,
  issue,
  type IntakeKind,
} from "./feedback-intake-model";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;
const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;

export function toArrayBuffer(value: ArrayBuffer | Uint8Array) {
  if (value instanceof ArrayBuffer) return value;
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extension(name: string) {
  return path.extname(name).toLocaleLowerCase();
}

function safeArchiveName(name: string) {
  const normalized = name.replaceAll("\\", "/");
  return Boolean(normalized) && !normalized.startsWith("/") && !normalized.split("/").some((part) => part === ".." || part === "");
}

function zipError(message: string): never {
  throw new Error(`ZIP：${message}`);
}

function expandZip(file: IntakeFile): ExpandedFeedbackIntakeFile[] {
  const buffer = Buffer.from(file.buffer);
  const searchStart = Math.max(0, buffer.length - 65_557);
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]), buffer.length - 4);
  if (endOffset < searchStart) zipError("缺少结束目录，文件可能损坏");
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  if (entryCount > MAX_ZIP_ENTRIES) zipError(`条目超过 ${MAX_ZIP_ENTRIES} 个`);
  const result: ExpandedFeedbackIntakeFile[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_HEADER) zipError("中央目录格式无效");
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if (!safeArchiveName(name)) zipError(`路径无效：${name}`);
    if (extension(name) === ".zip") zipError("不支持嵌套 ZIP");
    if (flags & 0x1) zipError("不支持加密 ZIP");
    if (uncompressedSize > MAX_FILE_BYTES) zipError(`文件过大：${name}`);
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== ZIP_LOCAL_HEADER) zipError("本地文件头格式无效");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let content: Buffer;
    if (method === 0) content = compressed;
    else if (method === 8) content = inflateRawSync(compressed);
    else zipError(`不支持的压缩方式：${method}`);
    if (content.length > MAX_FILE_BYTES) zipError(`解压后文件过大：${name}`);
    result.push({ name, displayName: `${file.name} / ${name}`, buffer: toArrayBuffer(content), source: file.source });
  }
  return result;
}

export function expandFiles(files: IntakeFile[], expansionIssues?: FeedbackIntakeIssue[]) {
  const expanded: ExpandedFeedbackIntakeFile[] = [];
  for (const file of files) {
    try {
      if (file.buffer.byteLength > MAX_FILE_BYTES) throw new Error(`文件不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB：${file.name}`);
      if (extension(file.name) === ".zip") expanded.push(...expandZip(file));
      else expanded.push({ ...file, displayName: file.name });
    } catch (error) {
      if (!expansionIssues) throw error;
      expansionIssues.push(issue("zip_invalid", error instanceof Error ? error.message : "压缩文件无法读取", file.name, "error"));
      expanded.push({ ...file, displayName: file.name });
    }
  }
  return expanded;
}

export function expandFeedbackIntakeFiles(files: IntakeFile[]) {
  return expandFiles(files);
}

export function classify(file: ExpandedFeedbackIntakeFile): IntakeKind | "ignored" {
  const lower = file.name.toLocaleLowerCase();
  if (lower.split(/[\\/]/).pop()?.startsWith("~$")) return "ignored";
  if (lower.endsWith(".xlsx")) return "assistant_roster";
  if (lower.endsWith("step-classroom.txt") || lower.endsWith("step-classroom-v2.txt")) return "step_classroom";
  if (lower.endsWith(".txt")) {
    const text = new TextDecoder().decode(file.buffer.slice(0, 512));
    return isStepClassroomExport(text) ? "step_classroom" : "ignored";
  }
  if (lower.endsWith(".pdf")) return "assessment_pdf";
  return "ignored";
}

export function classifyFeedbackIntakeFile(name: string, buffer = new ArrayBuffer(0)): IntakeKind | "ignored" {
  return classify({ name, displayName: name, buffer, source: "upload" });
}

export async function readInboxFiles() {
  const root = resolveStudentTrackRuntimePath(
    "feedback-inbox",
    "STUDENT_TRACK_FEEDBACK_INBOX_ROOT",
    path.join(os.homedir(), "Library", "Application Support", "Yeerba", "feedback-inbox"),
  );
  const result: IntakeFile[] = [];
  async function visit(directory: string) {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("读取反馈收件箱失败");
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name.startsWith(".")) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) {
        const buffer = await fs.readFile(target);
        result.push({ name: entry.name, buffer: toArrayBuffer(buffer), source: "inbox" });
      }
    }
  }
  await visit(root);
  return result;
}
