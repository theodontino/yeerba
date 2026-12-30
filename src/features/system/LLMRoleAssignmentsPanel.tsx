"use client";

import { Button, FormField, Section, Select, StatusBanner } from "@/components/ui";
import type { useLLMConfiguration } from "./useLLMConfiguration";

type Workspace = ReturnType<typeof useLLMConfiguration>;

export function LLMRoleAssignmentsPanel({ workspace }: { workspace: Workspace }) {
  return (
    <Section
      className="llm-role-assignments"
      title="模型角色分工"
      description="企微工具可单独选用模型，未指定时跟随当前配置。课后反馈由受托助教起草。"
    >
      <div className="llm-role-assignments__body">
        <FormField id="llm-feedback-review-role" label="企微预审模型">
          <Select
            id="llm-feedback-review-role"
            value={workspace.roleAssignments.feedbackReviewProfileId ?? ""}
            onChange={(event) => workspace.updateRole("feedbackReviewProfileId", event.target.value)}
          >
            <option value="">跟随当前启用配置</option>
            {workspace.profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name} / {profile.model}</option>)}
          </Select>
        </FormField>
        <FormField id="llm-wecom-extraction-role" label="企微提取模型">
          <Select
            id="llm-wecom-extraction-role"
            value={workspace.roleAssignments.wecomExtractionProfileId ?? ""}
            onChange={(event) => workspace.updateRole("wecomExtractionProfileId", event.target.value)}
          >
            <option value="">跟随当前启用配置</option>
            {workspace.profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name} / {profile.model}</option>)}
          </Select>
        </FormField>
        {workspace.roleStatus && <StatusBanner tone="success">{workspace.roleStatus}</StatusBanner>}
        {workspace.roleError && <StatusBanner tone="danger">{workspace.roleError}</StatusBanner>}
        <Button onClick={() => void workspace.saveRoles()} disabled={workspace.roleSaving || workspace.loading}>
          {workspace.roleSaving ? "保存中…" : "保存模型分工"}
        </Button>
      </div>
    </Section>
  );
}
