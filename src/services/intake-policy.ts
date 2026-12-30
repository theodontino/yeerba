import { ServiceError } from "./service-error";

// No request flag, stored preference, or environment variable unlocks legacy intake.
export const blockedIntakeMessage =
  "基础识别和按号派工已移除。请改由助教自主录卷。";

export function blockProgramIntake(): never {
  throw new ServiceError(blockedIntakeMessage, 403);
}
