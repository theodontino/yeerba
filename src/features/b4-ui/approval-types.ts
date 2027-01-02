export type Pending = {
  endpoint: "ledgers" | "approvals" | "assessments" | "business";
  body: Record<string, unknown>;
  label: string;
  review?: unknown;
};
export type PostAction = (endpoint: Pending["endpoint"], body: Pending["body"], label: string, review?: unknown) => void;

export type EvaluationRuleOption={id:string;version:string;contentHash:string;configJson:string};
