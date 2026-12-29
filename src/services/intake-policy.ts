import { ServiceError } from "./service-error";

// No request flag, stored preference, or environment variable unlocks legacy intake.
export const blockedIntakeMessage =
  "程序主导的录卷已停用，包含基础识别和按题号自动派工。每次启用前须单独征得教师同意。请改由助教自主录卷。";

export function blockProgramIntake(): never {
  throw new ServiceError(blockedIntakeMessage, 403);
}
