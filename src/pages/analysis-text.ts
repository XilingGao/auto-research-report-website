import type { AclGraphProblem } from "./aclgraph-analysis";
import type { SpecDecProblem } from "./specdec-analysis";

export type AnalysisSection = { id: string; title: string; groups: { title: string; paragraphs: string[] }[] };
export type AnalysisText = { topic: string; sections: AnalysisSection[] };

export function graphSections(problems: readonly AclGraphProblem[], diagnosis = false): AnalysisSection[] {
  return problems.map(({ id, title, gap }) => ({ id, title, groups: [
    { title: diagnosis ? "背景与场景" : "背景（痛点与场景）", paragraphs: [gap.background] },
    { title: diagnosis ? "现有工作与进展" : "现有工作局限", paragraphs: [gap.existingLimitations] },
    { title: diagnosis ? "研究机会" : "研究机会（Research Gap）", paragraphs: [gap.researchOpportunity] },
    ...(gap.keyTakeaway ? [{ title: "关键判断", paragraphs: [gap.keyTakeaway] }] : []),
  ] }));
}

export function specSections(problems: readonly SpecDecProblem[]): AnalysisSection[] {
  return problems.map(({ id, title, background, limitations, opportunity }) => ({ id, title, groups: [
    { title: "背景（痛点与场景）", paragraphs: background.split("\n\n") },
    { title: "现有工作与进展", paragraphs: limitations.split("\n\n") },
    { title: "研究机会", paragraphs: opportunity.split("\n\n") },
  ] }));
}

export function analysisPointer(section: number, group?: number, paragraph?: number) {
  const base = `/analysis/${section}`;
  if (group === undefined) return base + "/title";
  return paragraph === undefined ? `${base}/${group}/title` : `${base}/${group}/${paragraph}`;
}

export function projectAnalysis(sections: AnalysisSection[]) {
  const blocks = new Map<string, string>();
  sections.forEach((section, i) => {
    blocks.set(analysisPointer(i), section.title);
    section.groups.forEach((group, j) => {
      blocks.set(analysisPointer(i, j), group.title);
      group.paragraphs.forEach((text, k) => blocks.set(analysisPointer(i, j, k), text));
    });
  });
  return blocks;
}
