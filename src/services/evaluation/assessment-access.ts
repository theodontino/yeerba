import type { EvidenceAuthorization } from "@/services/evidence/episodes";

export type FormalAssessmentActor = {
  role: "teacher" | "agent";
  actorId: string;
};

export type FormalAssessmentAccess = EvidenceAuthorization & {
  semesterId: string;
};
