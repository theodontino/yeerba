import type { PaperDesk } from "./paper-desk";
import { blockProgramIntake } from "./intake-policy";

type Receipt = Awaited<ReturnType<PaperDesk["call"]>>;
export type Session = {
  role: "catalog" | "reader" | "editor";
  prompt: string;
  tools: PaperDesk["tools"];
  call: (name: string, args: Record<string, unknown>) => Promise<Receipt>;
  done: () => boolean;
};

// Old scripts must not resume an unattended or program-assigned session.
export async function runPaperSessions(..._legacy: unknown[]): Promise<never> {
  return blockProgramIntake();
}
