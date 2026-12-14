import { Link, useSearchParams } from "react-router-dom";
import { Boxes } from "lucide-react";
import { Badge, Empty, External, QuestionCollection } from "./components";
import { comparisonDescriptions, comparisonEntries, comparisonLabels, comparisonReviewedOn, comparisonTypes, researchComparisons } from "./research-comparisons";
import { researchAtlas, researchDirectoryQuery, researchHref } from "./research-atlas";
import { useGroupData } from "./data";

export function ResearchCompanion({ page }: { page: "questions" | "sources" }) {
  const [query] = useSearchParams();
  const directory = researchDirectoryQuery(query);
  const back = researchHref(directory, {});
  const questions = page === "questions";
  const querySuffix = query.has("directory") ? "?" + new URLSearchParams({directory: query.get("directory")!}) : "";
  return <div className="gm-page gm-atlas">
    <header className="gm-hero"><div>
      <span className="gm-eyebrow"><Boxes size={16} aria-hidden />GROUP RESEARCH</span>
      <h1>{questions ? "后续研究问题" : "来源与口径"}</h1>
    </div></header>
    <nav className="gm-nav" aria-label="组内 MOD 导航">
      <Link to="/group-mods">研究概览</Link>
      <Link to={researchHref(directory, {view: "research-community"})}>MOD 与社区对照</Link>
      <Link aria-current={questions ? "page" : undefined} to={"/group-mods/questions" + querySuffix}>后续研究问题</Link>
      <Link aria-current={!questions ? "page" : undefined} to={"/group-mods/sources" + querySuffix}>来源与口径</Link>
    </nav>
    <Link className="gm-back" to={back}>返回 MOD 目录与筛选</Link>
    {questions ? <ResearchQuestions directory={directory} /> : <ResearchSources />}
  </div>;
}

function ResearchQuestions({ directory }: { directory: URLSearchParams }) {
  const [query] = useSearchParams();
  const { bundle, error } = useGroupData(null);
  const selected = query.get("question");
  const modFilter = query.get("mod");
  const proposed = comparisonEntries.filter(entry =>
    entry.next && (!selected || entry.previousQuestion?.id === selected) && (!modFilter || entry.modId === modFilter));
  const questions = bundle?.payload.questions.filter(q =>
    (!selected || q.id === selected) && (!modFilter || q.modIds.includes("mod:vllm-hust:" + modFilter))
    && !comparisonEntries.some(entry => entry.previousQuestion?.id === q.id)) ?? [];
  return <div className="gm-profile">
    {proposed.map(entry => {
      const mod = researchAtlas.mods.find(item => item.id === entry.modId);
      const previous = entry.previousQuestion;
      return <section className="gm-panel" key={entry.modId}>
        <Badge tone="warn">待实验验证</Badge>
        <h2><Link to={researchHref(directory, {researchMod: entry.modId, section: "compare"})}>{mod?.displayName}</Link></h2>
        <p>{entry.next}</p>
        {previous && <Link to={"/group-mods/questions?" + new URLSearchParams({
          directory: directory.toString(), snapshot: previous.snapshot, question: previous.id,
        })}>查看历史问题记录</Link>}
      </section>;
    })}
    {error && <p role="status">部分研究问题的原始记录暂不可用。</p>}
    {bundle && questions.length > 0 && <>
      <p className="gm-muted">早期问题记录 · {bundle.payload.asOf} · {bundle.payloadSha256.slice(0, 8)}</p>
      <QuestionCollection questions={questions} bundle={bundle} query={query} selectedQuestion={selected} />
    </>}
    {!proposed.length && !questions.length && bundle && <Empty>该 MOD 尚未登记后续研究问题。</Empty>}
  </div>;
}

function ResearchSources() {
  return <div className="gm-profile">
    <section className="gm-panel">
      <h2>目录与归属</h2>
      <p>目录共 {researchAtlas.mods.length} 项，其中 {researchAtlas.mods.filter(mod => mod.registryStatus === "repository_claimed").length} 项仅有仓库声明，未计入官网已实现项目。目录收录 MOD、运行时、服务组件和工程支撑，每项按主要问题归入一个研究方向。</p>
      <p>已确认的团队分为张书豪组和其他老师组，归属未确认的项目单列。不从仓库管理、维护或集成协助单独推断项目所有权。导师、负责人或维护者按原始材料中可核实的角色显示。</p>
      <External href="https://vllm-hust.sage.org.ai/plugins.html">vLLM-HUST 插件目录</External>
    </section>
    <section className="gm-panel">
      <h2>社区对照如何判定</h2>
      <dl>
        {comparisonTypes.map(kind => <div key={kind}><dt>{comparisonLabels[kind]}</dt><dd>{comparisonDescriptions[kind]}</dd></div>)}
      </dl>
      <p>全部 {researchComparisons.size} 项可在目录查看。PR 状态核查日期为 {comparisonReviewedOn}。关系标签描述可比范围，每项的验证结果以原文给出的配置和负载为准。程序限流与官方 ThunderAgent 有同引擎、同输入的顺序验收。FastServe 与程序限流、EAGLE-2 与 vSpec 属于机制或控制粒度的跨项目参照，现有材料未提供这些配对的同条件性能测试。</p>
    </section>
  </div>;
}
