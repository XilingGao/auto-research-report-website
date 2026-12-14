import supplements from "../../../data/group-research/research-comparisons.v1.json";
import audit from "../../../data/group-research/research-audit.v3.json";

export const comparisonLabels = {
  direct: "直接机制对照",
  provenance: "上游来源或迁移",
  context: "局部参照",
  no: "暂未建立对照",
} as const;

export type ComparisonStatus = keyof typeof comparisonLabels;
export const comparisonDescriptions: Record<ComparisonStatus, string> = {
  direct: "双方材料能定位到同一决策点或实现边界，可以核对触发条件、操作对象和动作。",
  provenance: "可以追溯采用的算法或上游实现，并说明继承内容、适配增量和已有验证。",
  context: "材料可用于理解相邻阶段、接口或同类瓶颈，可比范围以本条说明为准。",
  no: "现有材料还无法确认关键规则或实际实现，可查看已核对的来源和缺项。",
};
export const comparisonTypes = Object.keys(comparisonLabels) as ComparisonStatus[];
export const comparisonReviewedOn = [...new Set(audit.items.map(item => item.reviewedOn ?? audit.reviewedOn))].sort().join("、");

type Reference = { label: string; url: string };
type DetailedComparison = {
  modId: string; title: string; question: string; versions: string; next?: string;
  previousQuestion?: { id: string; snapshot: string };
  comparisons: { title: string; conclusion: string; rows: string[][]; sources: Reference[] }[];
};
export type ComparisonSource = Reference & {
  kind: string; condition: string; version?: string; note?: string; decisive?: boolean; relationId?: string;
};
type AuditRecord = {
  modId: string; kind: ComparisonStatus; axis: string; reason: string;
  sources: ComparisonSource[]; localSources: Reference[];
};
export type ResearchComparison = AuditRecord & { entry?: DetailedComparison };

export const comparisonEntries: DetailedComparison[] = supplements;
const detailed = new Map(comparisonEntries.map(item => [item.modId, item]));
export const researchComparisons = new Map<string, ResearchComparison>(
  (audit.items as AuditRecord[]).map(record => [record.modId, { ...record, entry: detailed.get(record.modId) }])
);

export function findComparisonByRelation(relation: string) {
  return [...researchComparisons.values()].find(record => record.sources.some(item => item.relationId === relation));
}

export function countResearchComparisons(modIds: Iterable<string> = researchComparisons.keys()) {
  const counts: Record<ComparisonStatus, number> = { direct: 0, provenance: 0, context: 0, no: 0 };
  for (const id of modIds) {
    const record = researchComparisons.get(id);
    if (record) counts[record.kind]++;
  }
  return counts;
}

export { comparisonSearchText } from "./research-search";
