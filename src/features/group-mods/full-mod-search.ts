import { useEffect, useState } from "react";
import { useModSearchIndex } from "./search";
import type { ModSearch } from "./types";

export function mergeResearchSearch(atlas: typeof import("./research-atlas").researchAtlas, current: ModSearch[], comparisonText: (id: string) => string): ModSearch[] {
 const existing = new Map(current.map(mod => [mod.componentId, mod]));
 return atlas.mods.map(mod => {
  const prior = existing.get(mod.id);
  return {
   ...prior,
   componentId: mod.id,
   displayName: mod.displayName,
   aliases: [mod.id, mod.englishName, mod.classification, mod.subcategory, mod.idea, mod.contribution, comparisonText(mod.id), ...(prior?.aliases ?? [])],
   problemSummary: mod.summary.problem,
   maintainerNames: [mod.people, ...(prior?.maintainerNames ?? [])],
   stageIds: prior?.stageIds ?? [],
   eligibilityLabel: atlas.categories.find(c => c.id === mod.classification)?.name ?? mod.classification,
   href: "/group-mods?researchMod=" + encodeURIComponent(mod.id),
  };
 });
}
export function useFullModSearchIndex(enabled: boolean) {
 const legacy = useModSearchIndex(enabled);
 const [research, setResearch] = useState<{
  atlas: typeof import("./research-atlas").researchAtlas;
  comparisonText: (id: string) => string;
 }>();
 const [error, setError] = useState<string>();
 useEffect(() => {
  if (!enabled) return;
  let active = true;
  Promise.all([import("./research-atlas"), import("./research-search")])
   .then(([atlas, search]) => {
    if (active) setResearch({ atlas: atlas.researchAtlas, comparisonText: search.comparisonSearchText });
   })
   .catch(reason => { if (active) setError(String(reason.message)); });
  return () => { active = false; };
 }, [enabled]);
 return {
  data: research ? { modSearchIndex: mergeResearchSearch(research.atlas, legacy.data?.modSearchIndex ?? [], research.comparisonText) } : undefined,
  error,
 };
}
