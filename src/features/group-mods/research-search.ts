import audit from "../../../data/group-research/research-audit.v3.json";

// Share the directory's reviewed community terms with global search without
// importing the detailed comparison tables. Global search loads this on open.
const comparisonTerms = new Map(audit.items.map(record => [record.modId, [
  record.axis,
  record.reason,
  ...record.sources.flatMap(({ label, url }) => {
    const pr = url.match(/\/pull\/(\d+)/)?.[1];
    return [label, url, pr ? "#" + pr : ""];
  }),
].join(" ")]));

export function comparisonSearchText(id: string): string {
  return comparisonTerms.get(id) ?? "";
}
