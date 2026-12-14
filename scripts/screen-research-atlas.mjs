import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { screenModPrs } from "./lib/mod-pr-screening.mjs";

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const root = "data/group-research";
const [atlas, baseline, terms, corpus, manifest] = await Promise.all([
  readJson(path.join(root, "research-atlas.v1.json")),
  readJson(path.join(root, "retrieval-profiles.json")),
  readFile(path.join(root, "research-screening-terms.tsv"), "utf8"),
  readJson(".qa/mod-community/corpus-v1/works.json"),
  readJson(".qa/mod-community/corpus-v1/manifest.json"),
]);
if (corpus.corpusId !== manifest.corpusId) throw new Error("Corpus identity mismatch.");

const termsById = new Map(terms.trim().split(/\r?\n/).map(line => {
  const [id, objects, mechanisms] = line.split("|");
  return [id, { objects: objects.split(","), mechanisms: mechanisms.split(",") }];
}));
const profiles = new Map(baseline.profiles.map(profile => [profile.componentId, profile]));
for (const mod of atlas.mods) {
  if (profiles.has(mod.id)) continue;
  const phrases = termsById.get(mod.id);
  if (!phrases) throw new Error("Missing screened object and mechanism for " + mod.id);
  profiles.set(mod.id, {
    modId: "mod:vllm-hust:" + mod.id, componentId: mod.id,
    problem: mod.problem, mechanism: mod.idea, stageIds: [],
    groups: [
      { id: "object", kind: "object", terms: phrases.objects },
      { id: "mechanism", kind: "mechanism", terms: phrases.mechanisms },
    ],
    rules: [{ id: "object+mechanism", all: ["object", "mechanism"] }],
  });
}
const input = { ...baseline, scope: { expectedModCount: atlas.mods.length }, profiles: atlas.mods.map(mod => profiles.get(mod.id)) };
const result = screenModPrs({ corpus, profiles: input });
const candidatesByMod = Map.groupBy(result.candidates.candidates, item => item.modId);
const summary = { corpusId: corpus.corpusId, totalPRs: result.coverage.corpusWorkCount,
  mods: result.coverage.mods.map(mod => ({
    id: mod.componentId, count: mod.candidateCount,
    candidates: (candidatesByMod.get(mod.modId) ?? []).slice(0, 5).map(item => ({ label: item.title, url: item.url })),
  })),
};
await mkdir(".qa/mod-community/research-atlas", { recursive: true });
await writeFile(".qa/mod-community/research-atlas/candidates.json", JSON.stringify(result.candidates, null, 2) + "\n");
await writeFile(path.join(root, "research-screening.v1.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify({ corpusId: corpus.corpusId, totalPRs: summary.totalPRs,
  mods: summary.mods.length, withCandidates: summary.mods.filter(mod => mod.count).length,
  totalCandidates: result.candidates.candidates.length }));
