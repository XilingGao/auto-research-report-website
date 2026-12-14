import { BookOpen, FileText, GitPullRequest, Newspaper } from "lucide-react";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";

export function ResearchSource({ source, item }: { source: string; item?: ProjectEvidenceItem }) {
  const pr = item?.paperIdentity.prKey;
  const name = pr || source.replace(/^[^:]+:/, "");
  const opaque = /^(?:[a-f0-9-]{24,}|(?:file|local|evidence)[_-][a-z0-9_-]{12,})$/i.test(name);
  const [label, Icon, tone] = pr ? ["工程 PR", GitPullRequest, "pr"] as const
    : source.startsWith("arxiv:") ? ["论文", BookOpen, "paper"] as const
    : source.startsWith("local_file:") ? [/\.pdf$/i.test(name) ? "本地 PDF" : "本地文件", FileText, "local"] as const
    : ["资料", Newspaper, "daily"] as const;
  return <span className="wb-source" data-tone={tone}><Icon size={15} aria-hidden="true" />{label} <b>{opaque ? item?.locator.section || "已固定版本" : name}</b></span>;
}
