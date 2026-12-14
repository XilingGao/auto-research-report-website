import { Link, useSearchParams } from "react-router-dom";
import { Boxes, Search } from "lucide-react";
import { Badge, Empty, External, PyramidKvMmluEvidence } from "./components";
import { ResearchDirections } from "./ResearchDirections";
import { filterResearchMods, researchAtlas, researchHref, researchStatusLabels, researchTeamLabels } from "./research-atlas";
import { comparisonLabels, comparisonReviewedOn, comparisonSearchText, comparisonTypes, countResearchComparisons, researchComparisons } from "./research-comparisons";
import type { ComparisonStatus, ResearchComparison } from "./research-comparisons";
import { ComparisonStatusBadge, ResearchComparisonDetail } from "./ResearchComparisonDetail";
import { researchTopicLinks } from "./research-topics";
import "./research-atlas.css";
import type { ResearchMod } from "./research-atlas";

const directory = researchAtlas.categories.flatMap(category =>
  researchAtlas.mods.filter(mod => mod.classification === category.id)
);
const teams = Object.entries(researchTeamLabels).map(([id, label]) => ({
  id, label, count: directory.filter(mod => mod.team === id).length
}));
const comparisonTotals = countResearchComparisons();

export default function ResearchAtlas() {
  const [query, setQuery] = useSearchParams();
  const communityView = query.get("view") === "research-community";
  const comparisonView = query.get("section") === "compare";
  const requestedId = query.get("researchMod");
  const selected = requestedId ? researchAtlas.mods.find(mod => mod.id === requestedId) : undefined;
  const requestedStatus = query.get("comparison") ?? "";
  const status = requestedStatus === "supported" ? "direct"
    : requestedStatus === "rejected" ? "no"
    : Object.hasOwn(comparisonLabels, requestedStatus) ? requestedStatus as ComparisonStatus : null;
  const matchingMods = filterResearchMods({ ...researchAtlas, mods: directory }, query, comparisonSearchText);
  const visible = status ? matchingMods.filter(mod => researchComparisons.get(mod.id)?.kind === status) : matchingMods;
  const availableStatuses = countResearchComparisons(matchingMods.map(mod => mod.id));
  const returnHref = researchHref(query, { researchMod: null, section: null, relation: null });
  const companionQuery = new URLSearchParams({ directory: returnHref.split("?")[1] ?? "" });
  function update(key: string, value: string) {
    const next = new URLSearchParams(query);
    if (value) next.set(key, value);
    else next.delete(key);
    setQuery(next, { replace: key === "search" });
  }

  return <div className="gm-page gm-atlas">
    <header className="gm-hero"><div>
      <span className="gm-eyebrow"><Boxes size={16} aria-hidden />GROUP RESEARCH</span>
      <h1>{selected?.displayName ?? (communityView ? "MOD 与社区对照" : "组内 MOD")}</h1>
      <p>{selected ? selected.subcategory : "按研究方向和团队查看每项 MOD 解决的问题、采用的方法和已有结果。"}</p>
      <div className="gm-hero-meta"><span>取材截至 {researchAtlas.asOf}</span><External href="https://vllm-hust.sage.org.ai/plugins.html">插件页</External></div>
    </div></header>
    <nav className="gm-nav" aria-label="组内 MOD 导航">
      <Link aria-current={!communityView ? "page" : undefined} to="/group-mods">研究概览</Link>
      <Link aria-current={communityView ? "page" : undefined} to={researchHref(new URLSearchParams(returnHref.split("?")[1]), {view:"research-community"})}>MOD 与社区对照</Link>
      <Link to={"/group-mods/questions?" + companionQuery}>后续研究问题</Link>
      <Link to={"/group-mods/sources?" + companionQuery}>来源与口径</Link>
    </nav>
    {requestedId ? <>
      <Link className="gm-back" to={returnHref}>返回 MOD 目录与筛选</Link>
      {selected ? <>
        {selected.id === "pyramidkv-ascend-migration" && <PyramidKvMmluEvidence />}
        <nav className="gm-tabs" aria-label="MOD 详情">
          <Link aria-current={!comparisonView ? "page" : undefined} to={researchHref(query, { section: null, relation: null })}>研究说明</Link>
          <Link aria-current={comparisonView ? "page" : undefined} to={researchHref(query, { section: "compare" })}>社区对照</Link>
        </nav>
        {comparisonView ? <ResearchComparisonDetail mod={selected} comparison={researchComparisons.get(selected.id)} relation={query.get("relation")} /> : <ResearchProfile mod={selected} />}
      </> : <Empty>未找到该研究组件。</Empty>}
    </> : <>
      {communityView && <section className="gm-panel">
        <h2>社区对照</h2>
        <p className="gm-muted">{researchComparisons.size} 项已复核 · 原文核查日期 {comparisonReviewedOn}</p>
        <div className="gm-atlas-comparison-counts" role="group" aria-label="按社区对照判定筛选">
          {comparisonTypes.map(kind => <button key={kind} type="button" aria-pressed={status === kind}
            onClick={() => update("comparison", status === kind ? "" : kind)}>
            {comparisonLabels[kind]} <strong>{comparisonTotals[kind]}</strong> 项
          </button>)}
        </div>
      </section>}
      <ResearchDirections showComparisons={communityView} selected={query.get("category")} onSelect={id => update("category", id)} />
      <div className="gm-filters">
        <label className="gm-search"><span><Search size={15} aria-hidden />检索 MOD</span>
          <input value={query.get("search") ?? ""} onChange={e => update("search", e.target.value)} placeholder="名称、问题、PR 编号或人员" /></label>
        <label>研究方向<select value={query.get("category") ?? ""} onChange={e => update("category", e.target.value)}>
          <option value="">全部方向</option>{researchAtlas.categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>
        <label>团队归属<select value={query.get("team") ?? ""} onChange={e => update("team", e.target.value)}>
          <option value="">全部团队</option>{teams.map(t => <option key={t.id} value={t.id}>{t.label}（{t.count}）</option>)}
        </select></label>
        <label>登记状态<select value={query.get("registryStatus") ?? ""} onChange={e => update("registryStatus", e.target.value)}>
          <option value="">全部状态</option>{Object.entries(researchStatusLabels).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
        <label>对照状态<select value={status ?? ""} onChange={e => update("comparison", e.target.value)}>
          <option value="">全部判定（{matchingMods.length}）</option>
          {comparisonTypes.map(kind => <option key={kind} value={kind}>{comparisonLabels[kind]}（{availableStatuses[kind]}）</option>)}
        </select></label>
        <button type="button" onClick={() => setQuery(communityView ? { view: "research-community" } : {})}>重置筛选</button>
      </div>
      <p className="gm-result" role="status">{visible.length} / {directory.length} 项 MOD 与支撑组件</p>
      {visible.length ? <div className="gm-grid">{visible.map(mod => <ResearchCard key={mod.id} mod={mod} comparison={researchComparisons.get(mod.id)}
          showComparison={communityView} href={researchHref(query, { researchMod: mod.id })} compareHref={researchHref(query, { researchMod: mod.id, section: "compare" })} />)}</div>
        : <Empty>当前条件没有匹配的 MOD，可以调整或重置筛选。</Empty>}
    </>}
  </div>;
}

function ResearchCard({ mod, href, compareHref, comparison, showComparison }: { mod: ResearchMod; href: string; compareHref: string; comparison?: ResearchComparison; showComparison: boolean }) {
  const { summary } = mod;
  const { topics } = researchTopicLinks(mod.id);
  const comparisonTitle = comparison?.sources.find(source => source.decisive)?.label;
  return <article className="gm-card" aria-label={mod.displayName}>
    <div className="gm-card-top"><Badge>{mod.classification}</Badge><Badge tone={mod.registryStatus === "implemented" || mod.registryStatus === "supported" ? "" : "warn"}>{researchStatusLabels[mod.registryStatus]}</Badge></div>
    <h3><Link to={href}>{mod.displayName}</Link></h3>
    {topics.length > 0 && <p className="gm-card-meta gm-atlas-topics">
      <strong>关联专题</strong>{topics.map(topic => <Link className="gm-badge" key={topic.id} to={topic.href}>{topic.name}</Link>)}
    </p>}
    <div className="gm-card-summary">
      <p><strong>背景与问题</strong>　{summary.problem}</p>
      <p><strong>核心思想</strong>　{summary.idea}</p>
      <p><strong>效果</strong>　<strong className="gm-atlas-result">{summary.result}</strong>　{summary.interpretation}</p>
      <p className="gm-card-meta">{summary.conditions}</p>
    </div>
    <ResearchByline mod={mod} />
    {showComparison && comparisonTitle && <p className="gm-card-meta"><Link to={compareHref}>{comparisonTitle}</Link></p>}
    <div className="gm-card-bottom"><Link to={href}>查看完整说明与依据</Link>
      <Link to={compareHref}>社区对照</Link><ComparisonStatusBadge comparison={comparison} />
    </div>
  </article>;
}

function ResearchByline({ mod }: { mod: ResearchMod }) {
  return <div className="gm-card-meta gm-atlas-byline">
    <span className={"gm-atlas-team " + mod.team}>{researchTeamLabels[mod.team]}</span>
    {mod.people.split(" · ").map(part => {
      const match = /^(导师|维护|负责人|协作)\s+(.+)$/.exec(part);
      return match ? <span key={part}>{match[1]} <strong className={match[1] === "导师" ? "gm-atlas-advisor" : "gm-atlas-member"}>{match[2]}</strong></span>
        : <span key={part}>{part}</span>;
    })}
  </div>;
}

function ResearchProfile({ mod }: { mod: ResearchMod }) {
  const { problems } = researchTopicLinks(mod.id);
  return <article className="gm-profile" aria-label={mod.displayName}>
    <div><Badge>{mod.classification}</Badge><ResearchByline mod={mod} /></div>
    <section className="gm-panel"><h2>背景与问题</h2><h3>背景</h3><p>{mod.background}</p><h3>问题</h3><p>{mod.problem}</p></section>
    <section className="gm-panel"><h2>核心思想</h2><p>{mod.idea}</p></section>
    {problems.length > 0 && <section className="gm-panel">
      <h2>专题与对应问题</h2>
      <ul className="gm-atlas-sources">{problems.map(problem => <li className="gm-atlas-source" key={problem.href}>
        <p><Link to={problem.topicHref}>{problem.topicName}</Link></p>
        <h3><Link to={problem.href}>{problem.question}</Link></h3>
        <p>{problem.basis}</p>
      </li>)}</ul>
    </section>}
    <section className="gm-panel"><h2>效果与适用范围</h2><p>{mod.effect}</p><p className="gm-muted">{mod.scope}</p>{mod.caveats && <p className="gm-notice">{mod.caveats}</p>}</section>
    <section className="gm-panel"><h2>团队贡献与项目关系</h2><p>{mod.contribution}</p></section>
    <section className="gm-panel"><h2>材料依据</h2><p className="gm-muted">{mod.reviewDepth}</p>
      <ul>{mod.sources.map((s, i) => <li key={i}>{s.url ? <External href={s.url}>{s.role}</External> : <span>{s.role} · 本地研究材料，待公开</span>}</li>)}</ul>
      {mod.sourceDifference && <p>{mod.sourceDifference}</p>}

    </section>
  </article>;
}
