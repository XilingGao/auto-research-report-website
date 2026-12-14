import { useState } from "react";
import { ArrowRight, ArrowUpRight, Database, GitFork, Layers3, Network } from "lucide-react";
import { Link } from "react-router-dom";
import { type AclGraphProblem, formatRepositoryLabel } from "./aclgraph-analysis";
import { KV_PROBLEMS, kvAnalysisLink, kvCardLink, kvReadingPath } from "./kv-reuse";
import { matchingReadings, researchCategories, researchOrder, representativePaperCount, type ResearchCategoryKey } from "./kv-research-reading";
import KvRouteFigure from "./KvRouteFigure";
import { RecoveryFigure, CausalFigure } from "./KvGuideFigures";
import { AdmissionExample, SharedPageExample } from "./KvReuseExamples";
import "./KvGuideFigures.css";

const icons = { sharing: Layers3, context: GitFork, storage: Database, routing: Network };

const costExamples = {
  storage: {
    title: "同一份缓存，取回来还是重新算？", control: "回载有效带宽",
    description: "256 MiB 的 KV 已转存。取回时固定开销为 5 ms，再加数据量除以有效带宽。本机重算这段前缀需要 80 ms。试着降低带宽。",
    choices: [{ label: "4 GiB/s", value: 4 }, { label: "2 GiB/s", value: 2 }],
    method: "取回已有 KV", baseline: "本机重算",
    milliseconds: (bandwidthGiBs: number) => 5 + 1000 * (256 / 1024) / bandwidthGiBs,
  },
  routing: {
    title: "两个副本，哪条路更早就绪？", control: "副本 A 的排队时间",
    description: "A 已有手册 KV，排到后花 5 ms 就绪。B 没有队列，重算前缀需要 80 ms。只改变 A 的排队时间。",
    choices: [{ label: "短队列 · 15 ms", value: 15 }, { label: "长队列 · 100 ms", value: 100 }],
    method: "去有缓存的 A", baseline: "去空闲的 B",
    milliseconds: (queueMs: number) => queueMs + 5,
  },
};

function CostComparison({ scenario }: { scenario: keyof typeof costExamples }) {
  const example = costExamples[scenario];
  const [selected, setSelected] = useState(0);
  const alternative = example.milliseconds(example.choices[selected].value);
  const reference = 80;
  const winner = alternative < reference ? example.method : example.baseline;
  const rows = [{ label: example.method, ms: alternative }, { label: example.baseline, ms: reference }];
  return <figure className="kv-figure kv-cost">
    <figcaption>{example.title}</figcaption>
    <p>{example.description}</p>
    <div className="kv-route-options" role="group" aria-label={example.control}>
      {example.choices.map(({ label }, index) => <button type="button" key={label} aria-pressed={selected === index}
        onClick={() => setSelected(index)}>{label}</button>)}
    </div>
    <div className="kv-cost-rows" aria-live="polite">
      {rows.map(({ label, ms }) =>
        <div className="kv-cost-row" key={label}><span>{label}</span>
          <div className="kv-cost-track" aria-hidden="true"><i style={{ width: (ms / 130 * 100) + "%" }} /></div>
          <strong>{ms} ms</strong>
        </div>)}
      <p className="kv-cost-verdict"><b>{winner}</b> 可早 {Math.abs(reference - alternative)} ms 准备好前缀。</p>
    </div>
    <small>教学估算。两条路径后续提问和生成工作相同；仅比较前缀就绪前的串行用时。实际服务还要测量计算与传输重叠后的端到端 TTFT。</small>
  </figure>;
}

export function KvReadingMatches({ keyword }: { keyword: string }) {
  const matches = matchingReadings(keyword);
  if (!matches.length) return null;
  return <nav aria-label="匹配的代表论文" className="kv-case-links">
    <strong>相关书目</strong>
    {matches.map(({ paper: [name, , , , url] }) =>
      <span key={url}>
        <a href={url} target="_blank" rel="noreferrer">{name}<ArrowUpRight size={14} aria-hidden="true" /></a>
        {" · "}<Link to={kvReadingPath(name)} aria-label={name + " 的专题解读"}>查看解读</Link>
      </span>)}
  </nav>;
}

export default function KvResearchQuestions({ selected, onSelect, openCase }: {
  selected: ResearchCategoryKey;
  onSelect: (key: ResearchCategoryKey) => void;
  openCase: (problem: AclGraphProblem) => void;
}) {
  const category = researchCategories[selected];
  const cases = KV_PROBLEMS.filter(problem => category.cases.some(id => id === problem.id));

  const prs = cases.flatMap(problem => problem.prs.map(pr => ({ problem, pr })));
  const supplementary = KV_PROBLEMS.reduce((count, problem) => count + problem.papers.length, 0) - representativePaperCount;
  const prCount = KV_PROBLEMS.reduce((count, problem) => count + problem.prs.length, 0);

  return <section className="kv-research" aria-labelledby="kv-research-title">
    <header className="kv-map-heading"><h2 id="kv-research-title">KV 复用的四类研究问题</h2>
      <span>2024–2026 · {representativePaperCount} 篇代表论文</span></header>
    <p>沿着第二位读者的手册请求，依次判断能否共享、状态是否仍有效、怎样取回、交给哪个副本。下方六个案例还收录 {supplementary} 篇补充论文和 {prCount} 条社区 PR。</p>
    <nav className="kv-research-map" aria-label="四类研究问题">
      {researchOrder.map(key => {
        const Icon = icons[key];
        return <button type="button" key={key} className={"kv-" + key} aria-pressed={selected === key}
          aria-controls="kv-research-panel" onClick={() => onSelect(key)}>
          <Icon size={18} aria-hidden="true" />{researchCategories[key].category}</button>;
      })}
    </nav>
    <section id="kv-research-panel" className={"kv-chapter kv-" + selected} aria-labelledby="kv-research-question" key={selected}>
      <header className="kv-chapter-heading">
        <span className="kv-category">{category.category}</span>
        <h3 id="kv-research-question">{category.question}</h3>
      </header>
      <div className="kv-problem-brief">
        <div><h4>背景与场景</h4><p>{category.scene}</p></div>
        <div><h4>现有工作与进展</h4><p>{category.progress}</p></div>
        <div><h4>研究机会</h4><p>{category.opportunity}</p></div>
      </div>
      <nav aria-label={category.category + "的案例"} className="kv-case-links"><strong>案例与证据</strong>
        {cases.map(problem => <Link key={problem.id} to={kvAnalysisLink(problem.id)} onClick={event => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openCase(problem);
        }}>{problem.shortTitle}<ArrowRight size={14} aria-hidden="true" /></Link>)}
      </nav>
      {selected === "sharing" && <details className="kv-deeper"><summary>两个请求如何引用同一页？</summary><SharedPageExample /></details>}
      {selected === "context" && <details className="kv-deeper"><summary>混合模型还要保留哪些状态？</summary><RecoveryFigure /></details>}
      {selected === "context" && <details className="kv-deeper">
        <summary>对照：只换前文，或同时移动文档位置</summary>
        <p>A 是共同指令，B、D 是两份不同的地区条款，C 是两次完全相同的手册片段。</p><CausalFigure />
      </details>}
      {selected === "storage" && <>
        <details className="kv-deeper"><summary>估算取回与重算的用时</summary><CostComparison scenario="storage" /></details>
        <details className="kv-deeper"><summary>接纳顺序怎样改变下一次命中？</summary><AdmissionExample /></details>
      </>}
      {selected === "routing" && <>
        <details className="kv-deeper"><summary>估算排队与本地命中的取舍</summary><CostComparison scenario="routing" /></details>
        <details className="kv-deeper"><summary>沿路径看一次：移动请求，还是移动 KV？</summary><KvRouteFigure /></details>
      </>}
      <div className="kv-reading-list"><h4>代表论文 · {category.papers.length} 篇</h4>
        <ul>{category.papers.map(([title, venue, year, focus, url]) => {
          return <li key={title}>
          <a href={url} target="_blank" rel="noreferrer">{title}<ArrowUpRight size={14} aria-hidden="true" /></a>
          <small>{venue} · {year}</small><p>{focus}</p>
          <Link to={kvReadingPath(title)} aria-label={"查看 " + title + " 解读"}>查看解读<ArrowRight size={14} aria-hidden="true" /></Link>
        </li>;
        })}</ul>
      </div>
      <div className="kv-case-links kv-cross-links"><strong>交叉阅读</strong>
        {category.related.map(name => <Link key={name} to={kvReadingPath(name)}>{name}</Link>)}
      </div>
      <details className="kv-deeper kv-engineering">
        <summary>社区 PR · {prs.length} 条</summary>
        {prs.map(({ problem, pr }) => <Link key={pr.id} to={kvCardLink(problem.id, pr.id)}>
          <span>{formatRepositoryLabel(pr.repository)} #{pr.number}</span>
          <span>{pr.displayTitle}</span><small>{pr.state === "merged" ? "已合入" : "开放"}</small>
        </Link>)}
      </details>
    </section>
  </section>;
}
