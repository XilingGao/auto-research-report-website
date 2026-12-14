import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import AclGraphAnalysis from "./AclGraphAnalysis";
import { resolveAclGraphSearch } from "./AclGraphTopic";
import TopicDetailLayout from "./TopicDetailLayout";
import type { Entry } from "./TopicPages";
import { KvQuestionEvidence } from "./KvEvidenceFigures";
import KvRelatedMods from "./KvRelatedMods";
import KvReuseGuide from "./KvReuseGuide";
import KvResearchQuestions, { KvReadingMatches } from "./KvResearchQuestions";
import { researchCategories, researchOrder } from "./kv-research-reading";
import { KV_PATH, KV_PROBLEMS } from "./kv-reuse";

const sections = [{ id: "guide", label: "导引", search: "" }, { id: "analysis", label: "专题剖析", search: "view=analysis" }];
export default function KvReuseTopic({ entries }: { entries: readonly Entry[] }) {
  const [query, setQuery] = useSearchParams();
  const { normalizedParams, section, problemId } = resolveAclGraphSearch(query, KV_PROBLEMS);
  const showMods = section === "analysis" && !problemId && query.get("part") === "group-mods";
  const requestedMod = showMods ? query.get("modProblem") : null;
  const selectedModProblem = KV_PROBLEMS.find(problem => problem.id === requestedMod)?.id ?? "q1";
  if (showMods) {
    normalizedParams.set("part", "group-mods");
    if (selectedModProblem !== "q1") normalizedParams.set("modProblem", selectedModProblem);
  }
  const requestedCategory = !problemId && !showMods && section === "analysis"
    ? researchOrder.find(key => key === query.get("category")) : undefined;
  if (requestedCategory) normalizedParams.set("category", requestedCategory);
  const selectedCategory = requestedCategory
    ?? researchOrder.find(key => researchCategories[key].cases.some(id => id === problemId))
    ?? "sharing";
  const canonicalSearch = normalizedParams.toString();
  const needsNormalize = canonicalSearch !== query.toString();
  useEffect(() => {
    if (needsNormalize) setQuery(canonicalSearch, { replace: true });
  }, [canonicalSearch, needsNormalize, setQuery]);
  useEffect(() => {
    if (showMods) document.getElementById("kv-related-mods")?.scrollIntoView({ block: "start" });
    else if (!problemId) window.scrollTo(0, 0);
  }, [section, problemId, showMods]);

  function selectModProblem(id: string) {
    const params = new URLSearchParams(canonicalSearch);
    params.delete("problem");
    params.delete("card");
    params.delete("category");
    params.set("part", "group-mods");
    if (id === "q1") params.delete("modProblem");
    else params.set("modProblem", id);
    setQuery(params, { replace: true });
  }

  return <TopicDetailLayout title="KV 复用" subtitle={section === "guide"
    ? "两个人先后提交同一份长手册，再问不同的问题。第二次请求能省下哪些计算？"
    : "沿四类研究问题，对读代表论文、案例与工程证据。"}
    sections={sections.map(item => ({ label: item.label, to: { pathname: KV_PATH, search: item.search },
      current: item.id === section ? "page" : undefined }))}>
    {section === "guide" ? <KvReuseGuide /> : <AclGraphAnalysis problems={KV_PROBLEMS} exactPrSearch
      renderCaseIndex={openCase => <KvResearchQuestions selected={selectedCategory} openCase={openCase}
        onSelect={category => setQuery({ view: "analysis", category }, { replace: true })} />}
      overviewDetail={<KvRelatedMods selectedProblem={selectedModProblem} onSelectProblem={selectModProblem} />} dailyEntries={entries} eyebrow="KV CACHE REUSE"
      problemLabels={{ count: "个剖析案例", navigation: "剖析案例导航", background: "背景与场景", progress: "现有工作与进展", opportunity: "研究机会" }}
      copy={{ scope: "四类研究问题对应下方六个工程案例。可按论文名、方法或 PR 编号查找证据，展开卡片查看实验条件和适用范围。" }}
      renderPaperMatches={keyword => <KvReadingMatches keyword={keyword} />}
      renderProblemFooter={problem => <KvQuestionEvidence problemId={problem.id} />} heading="论文与工程案例"
    />}
  </TopicDetailLayout>;
}
