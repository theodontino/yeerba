import {redirect} from "next/navigation";
import FeedbackToolsWorkspace from "@/features/feedback/FeedbackToolsWorkspace";

export default async function FeedbackToolsPage({ searchParams }: { searchParams: Promise<{ tool?: string }> }) {
  const { tool } = await searchParams;
  if(tool==="model-settings")redirect("/system/configuration");
  return <FeedbackToolsWorkspace tool={tool ?? "active-plans"} />;
}
