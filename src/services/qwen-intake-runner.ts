import {readQuestionAsset} from "./question-asset-storage";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
export const DEFAULT_MODEL = "Qwen4-35B-A3B-oQ6e-mtp";
export const LOCAL_URL = "http://127.0.0.1:8000";

export function readLocalOmlxKey(): string {
  const envKey = process.env.STUDENT_TRACK_LOCAL_API_KEY?.trim();
  if (envKey) return envKey;
  const settingsPath = path.join(os.homedir(), ".omlx", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        auth?: { api_key?: string };
      };
      if (parsed.auth?.api_key) return parsed.auth.api_key;
    } catch {
      // Fallback to local placeholder key if local settings are unreadable.
    }
  }
  return "local";
}

export function intakeModelPath() {
  if (
    process.env.ST_DISABLE_LOCAL_INTAKE === "1" ||
    process.env.NODE_ENV === "test" ||
    process.env.STUDENT_TRACK_LOCAL_LLM_CMD ||
    process.env.STUDENT_TRACK_LOCAL_LLM_URL ||
    process.env.STUDENT_TRACK_LOCAL_ANTHROPIC_URL ||
    process.env.STUDENT_TRACK_LOCAL_CLAUDE_BIN
  )
    return null;
  const bin = path.join(os.homedir(), "Developer", "claude-code", "node_modules", ".bin", "claude");
  return existsSync(bin) ? bin : null;
}

// A single uploaded image may also be its own page raster. Storage
// deduplicates by bytes, so its original asset kind survives both uses.
export async function readIntakePage(id: string) {
  const {asset,buffer} = await readQuestionAsset(id);
  if (!["page_raster", "source_material"].includes(asset.assetKind) || !asset.mimeType.startsWith("image/"))
    throw Error("原页不可用");
  return buffer;
}


export const invalidSolutionReason = "未收到有效的本问解答";
