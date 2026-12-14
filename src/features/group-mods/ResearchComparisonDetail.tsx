import { Link } from "react-router-dom";
import { researchTopicLinks } from "./research-topics";
import { useEffect } from "react";
import { Badge, Empty, External } from "./components";
import { comparisonDescriptions, comparisonLabels } from "./research-comparisons";
import type { ComparisonSource, ResearchComparison } from "./research-comparisons";
import type { ResearchMod } from "./research-atlas";

export function ComparisonStatusBadge({ comparison }: { comparison?: ResearchComparison }) {
  if (!comparison) return <Badge tone="warn">待核查</Badge>;
  return <Badge tone={comparison.kind === "context" || comparison.kind === "no" ? "warn" : ""}>{comparisonLabels[comparison.kind]}</Badge>;
}

function SourceRecord({ source }: { source: ComparisonSource }) {
  return <li id={source.relationId} className="gm-atlas-source">
    <h3><External href={source.url}>{source.label}</External></h3>
    <p className="gm-muted">{source.kind}{source.version && " · " + source.version}</p>
    <p>{source.condition}</p>
    {source.note && <p className="gm-muted">{source.note}</p>}
  </li>;
}

export function ResearchComparisonDetail({ mod, comparison, relation }: {
  mod: ResearchMod; comparison?: ResearchComparison; relation?: string | null;
}) {
  useEffect(() => {
    if (relation) document.getElementById(relation)?.scrollIntoView?.({ block: "start" });
  }, [relation, mod.id]);

  if (!comparison) return <Empty>尚未登记该 MOD 的复核记录。</Empty>;
  const { entry } = comparison;
  const { topics } = researchTopicLinks(mod.id);
  const decisive = comparison.sources.filter(source => source.decisive);
  const supplementary = comparison.sources.filter(source => !source.decisive);
  return <article className="gm-profile" aria-label={mod.displayName + "社区对照"}>
    {topics.length > 0 && <nav aria-label="关联研究专题">
      {topics.map(topic => <Link className="gm-back" key={topic.id} to={topic.href}>返回{topic.name}专题</Link>)}
    </nav>}
    <section className="gm-panel">
      <div className="gm-card-top"><Badge>{mod.classification}</Badge><ComparisonStatusBadge comparison={comparison} /></div>
      <h2>社区对照结论与依据</h2>
      <p>说明这项 MOD 与社区方案的关系、可以比较的部分，以及判断依据。</p>
      <p className="gm-muted">{comparisonDescriptions[comparison.kind]} 关系标签描述证据支持的比较范围。</p>
      <h3>{comparison.axis}</h3>
      <h4>{comparison.kind === "no" ? "为什么暂未建立对照" : "判定理由"}</h4>
      <p>{comparison.reason}</p>
    </section>
    <section className="gm-panel">
      <h2>{comparison.kind === "no" ? "已查原文与验证条件" : "对照原文与验证条件"}</h2>
      <ul className="gm-atlas-sources">{decisive.map(source => <SourceRecord key={source.url} source={source} />)}</ul>
      {supplementary.length > 0 && <details className="gm-source" open={supplementary.some(source => source.relationId && source.relationId === relation) || undefined}>
        <summary>补充参照与本项目材料（{supplementary.length} 条）</summary>
        <ul className="gm-atlas-sources">{supplementary.map(source => <SourceRecord key={source.url} source={source} />)}</ul>
      </details>}
    </section>
    <section className="gm-panel">
      <h2>本项目的验证条件与结果</h2>
      <p>{mod.summary.idea}</p>
      <p><strong className="gm-atlas-result">{mod.summary.result}</strong>　{mod.summary.interpretation}</p>
      <p>{mod.summary.conditions}</p>
      <details className="gm-source"><summary>完整验证范围与材料</summary>
        <p>{mod.effect}</p>
        <p>{mod.scope}</p>
        {mod.caveats && <p className="gm-muted">{mod.caveats}</p>}
        <p className="gm-muted">{mod.reviewDepth}</p>
        <ul>{comparison.localSources.map(source => <li key={source.url}><External href={source.url}>{source.label}</External></li>)}</ul>
      </details>
    </section>
    {entry && <details className="gm-panel gm-source">
      <summary>详细机制与验证记录</summary>
      <p>{entry.question}</p><p className="gm-muted">{entry.versions}</p>
      {entry.comparisons.map(item => <section key={item.title}>
        <h2>{item.title}</h2><p>{item.conclusion}</p>
        <table className="gm-method-table">
          <thead><tr><th scope="col">比较维度</th><th scope="col">本项目</th><th scope="col">社区实现或论文</th></tr></thead>
          <tbody>{item.rows.map(([dimension, local, community]) => <tr key={dimension}>
            <th scope="row">{dimension}</th><td>{local}</td><td>{community}</td>
          </tr>)}</tbody>
        </table>
        <ul>{item.sources.map(source => <li key={source.url}><External href={source.url}>{source.label}</External></li>)}</ul>
      </section>)}
    </details>}
    {entry?.next && <section className="gm-panel"><h2>后续研究问题</h2><p>{entry.next}</p><Badge tone="warn">待实验验证</Badge></section>}
  </article>;
}
