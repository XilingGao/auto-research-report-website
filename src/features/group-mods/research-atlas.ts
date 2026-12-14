import document from "../../../data/group-research/research-atlas.v1.json";

export type ResearchTeam = "ours" | "other" | "unknown";
export type ResearchSource = { url?: string; role: string; availability: string };
export type ResearchMod = {
  id: string;
  displayName: string;
  englishName: string;
  classification: string;
  subcategory: string;
  background: string;
  problem: string;
  idea: string;
  effect: string;
  scope: string;
  caveats: string;
  contribution: string;
  people: string;
  team: ResearchTeam;
  reviewDepth: string;
  sourceDifference: string;
  primaryMaterial: boolean;
  registryStatus: string;
  summary: { problem: string; idea: string; result: string; interpretation: string; conditions: string };
  effectHighlight: string;
  legacyAvailable: boolean;
  sources: ResearchSource[];
};
export type ResearchAtlas = {
  schemaVersion: number;
  asOf: string;
  categories: { id: string; name: string; english: string; description: string }[];
  mods: ResearchMod[];
};

export const researchAtlas = document as ResearchAtlas;
export const researchTeamLabels: Record<ResearchTeam, string> = {
  ours: "张书豪组",
  other: "其他老师组",
  unknown: "归属未确认",
};

export const researchStatusLabels: Record<string, string> = {
  repository_claimed: "仅仓库声明",
  implemented: "已实现并登记", implemented_restricted: "已实现，条件受限", supported: "已支持",
  qualification_pending: "待验证", pending: "待接入", experimental: "实验性",
  research: "研究中", incubating: "孵化中", external: "外部系统", retired: "已退役",
};

export function isResearchAtlasRoute(pathname: string, query: URLSearchParams) {
  if (!/^\/group-mods\/?$/.test(pathname)) return false;
  if (["research", "research-community"].includes(query.get("view") ?? "")) return true;
  return !["snapshot", "view", "question", "stage", "kind", "relationStatus", "q", "mod", "review", "status"].some(key => query.has(key))
    && (!query.has("relation") || query.has("researchMod"));
}

const normalized = (value: string) => value.normalize("NFKC").toLocaleLowerCase();

export function filterResearchMods(atlas: ResearchAtlas, query: URLSearchParams, comparisonText?: (id: string) => string) {
  const team = query.get("team");
  const status = query.get("registryStatus");
  const category = query.get("category");
  const words = normalized(query.get("search") || "").trim().split(/\s+/).filter(Boolean);
  return atlas.mods.filter(mod => {
    if (team && mod.team !== team) return false;
    if (category && mod.classification !== category) return false;
    if (status && mod.registryStatus !== status) return false;
    const text = normalized([mod.id, mod.displayName, mod.englishName, mod.classification, mod.subcategory, mod.background, mod.problem, mod.idea, mod.people, mod.contribution, mod.effect, ...Object.values(mod.summary), comparisonText?.(mod.id)].join(" "));
    return words.every(word => text.includes(word));
  });
}

export function researchHref(query: URLSearchParams, updates: Record<string, string | null>) {
  const next = new URLSearchParams(query);
  for (const [key, value] of Object.entries(updates)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return "/group-mods" + (next.size ? "?" + next.toString() : "");
}

export function researchDirectoryQuery(query: URLSearchParams) {
  const directory = query.get("directory");
  if (directory === null) return new URLSearchParams({ view: "research-community" });
  const state = new URLSearchParams(directory);
  for (const key of [...state.keys()]) {
    if (!["view", "category", "team", "search", "registryStatus", "comparison"].includes(key)) state.delete(key);
  }
  if (!["research", "research-community"].includes(state.get("view") ?? "")) state.delete("view");
  return state;
}
