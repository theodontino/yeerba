"use client";

import {useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction} from "react";
import {
  feedbackPlanItemShouldAutoSave, parseComposition, persistFeedbackItemDraft, syncFeedbackItemDrafts,
  type FeedbackItemDraft, type Plan, type PlanItem,
} from "./feedback-plan-view";

// Keep concurrent edits by item. A completed save may advance the revision
// of a newer local edit, but must never replace it or populate another plan.
export function useFeedbackItemDrafts(activePlan:Plan|null,busy:boolean,
  setActivePlan:Dispatch<SetStateAction<Plan|null>>, setPlans:Dispatch<SetStateAction<Plan[]>>,
  setError:Dispatch<SetStateAction<string>>) {
  const [drafts, setDrafts] = useState<Record<string, FeedbackItemDraft>>({});
  const [savingItemIds, setSavingItemIds] = useState<string[]>([]);
  const autoSaveAttempts = useRef<Record<string, string>>({});

  useEffect(()=>{
    if(!activePlan)return;
    setDrafts((current) => syncFeedbackItemDrafts(current, activePlan.items.map((item) => ({
      id: item.id,
      text: item.finalText ?? parseComposition(item.compositionSnapshot, activePlan.type, item.composition).draftFeedback ?? "",
      revision: item.itemRevision,
    }))));
  },[activePlan]);

  const saveItem = useCallback(async (item: PlanItem) => {
    if (!activePlan) return;
    const draft = drafts[item.id];
    if (!draft) return;
    const planId = activePlan.id;
    setSavingItemIds((current) => [...new Set([...current, item.id])]);
    setError("");
    try {
      const savedItem = await persistFeedbackItemDraft(planId, item, draft);
      setActivePlan((current) => current?.id === planId
        ? {
          ...current,
          status: "in_review",
          items: current.items.map((currentItem) => currentItem.id === item.id ? { ...currentItem, ...savedItem } : currentItem),
        }
        : current);
      setPlans((current) => current.map((plan) => plan.id === planId ? { ...plan, status: "in_review" } : plan));
      setDrafts((current) => {
        const latest = current[item.id];
        if(!latest || latest.revision > savedItem.itemRevision)return current;
        return {
          ...current,
          [item.id]: latest && latest.text !== draft.text
            ? { ...latest, revision: savedItem.itemRevision }
            : { text: savedItem.finalText ?? "", revision: savedItem.itemRevision },
        };
      });
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存反馈失败"); }
    finally { setSavingItemIds((current) => current.filter((id) => id !== item.id)); }
  }, [activePlan, drafts, setActivePlan, setPlans, setError]);

  useEffect(() => {
    if (!activePlan || busy || activePlan.archivedAt) return;
    const saving = new Set(savingItemIds);
    const dirtyItems = activePlan.items.filter((item) => {
      const draft = drafts[item.id];
      const attemptKey = draft ? `${draft.revision}\u0000${draft.text}` : "";
      return feedbackPlanItemShouldAutoSave(item, draft, saving.has(item.id), Boolean(activePlan.archivedAt))
        && autoSaveAttempts.current[item.id] !== attemptKey;
    });
    if (!dirtyItems.length) return;
    const timer = window.setTimeout(() => dirtyItems.forEach((item) => {
      const draft = drafts[item.id];
      if (draft) autoSaveAttempts.current[item.id] = `${draft.revision}\u0000${draft.text}`;
      void saveItem(item);
    }), 800);
    return () => window.clearTimeout(timer);
  }, [activePlan, busy, drafts, saveItem, savingItemIds]);

  return {drafts,setDrafts,savingItemIds,saveItem};
}
