import { AGENT_SKILL_LABELS, NATURE_SKILLS, isNatureSkill, type ComposerSkill } from "./workbench-agent-skills";

const descriptions = { auto_retrieval: "根据问题选择本人知识库、公开资料、笔记或反馈；只读查询", feedback_lookup: "只查询本人提交的反馈、原文及处理状态", research_query: "生成一份新报告", decompose_report: "解读一份报告的结构", compare_reports: "对比本项目中的几份报告", note_lookup: "从你的笔记里找", public_daily_search: "在已发布的日报和专题报告中按关键词检索" };
const actions: { skill: keyof typeof descriptions | keyof typeof NATURE_SKILLS; aliases: string[]; primary?: boolean }[] = [
  { skill: "research_query", aliases: ["deep", "research", "深研"], primary: true },
  { skill: "paper_reading", aliases: ["read", "paper", "论文"], primary: true },
  { skill: "problem_definition", aliases: ["problem", "define", "立题"], primary: true },
  { skill: "method_design", aliases: ["method", "design", "实验"], primary: true },
  { skill: "review_diagnosis", aliases: ["review", "diagnose", "评审"], primary: true },
  { skill: "decompose_report", aliases: ["decompose", "拆报告"] },
  { skill: "compare_reports", aliases: ["compare", "比较"] },
  { skill: "note_lookup", aliases: ["notes", "查笔记"] },
  { skill: "auto_retrieval", aliases: ["auto", "自动搜索"] },
  { skill: "public_daily_search", aliases: ["public", "daily", "公开日报"] },
  { skill: "feedback_lookup", aliases: ["feedback", "我的反馈"] },
];

export function workbenchActions(keyword: string, floating = false) {
  return actions.flatMap(({ skill, aliases, primary }) => {
    if (floating ? isNatureSkill(skill) : !keyword && !primary) return [];
    const { label, description } = isNatureSkill(skill) ? NATURE_SKILLS[skill] : {
      label: skill === "public_daily_search" ? "检索公开资料" : AGENT_SKILL_LABELS[skill], description: descriptions[skill],
    };
    if (keyword && ![label, skill, ...aliases].some(word => word.includes(keyword.toLowerCase()))) return [];
    return [{ id: skill, skill, label: `@${label}`, description, group: isNatureSkill(skill) ? "科研工作流技能" as const : "操作" as const }];
  });
}
