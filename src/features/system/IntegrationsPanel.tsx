import LocalToolStatusPanel from "@/components/system/LocalToolStatusPanel";
import StepBridgePanel from "@/components/system/StepBridgePanel";
import { PageHeader } from "@/components/ui";
import WeComAccessPanel from "@/features/wecom/WeComAccessPanel";

export default function IntegrationsPanel() {
  return <main className="system-integrations-workspace"><PageHeader title="集成与本地工具" description="检查 STEP、WeComCatch、Apple 本机语音识别 及本机依赖，启用可选的本地工具入口。" /><StepBridgePanel /><LocalToolStatusPanel /><div id="wecom-access" className="system-integration-anchor"><WeComAccessPanel /></div></main>;
}
