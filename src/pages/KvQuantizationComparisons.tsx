import KvShareLink from "./KvShareLink";
import { bitWidths, guideLink, loads, platforms, type Bits, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import { Link } from "react-router-dom";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { analysisLink, kvquantPdf } from "./kv-quantization-data";
import { qualityByBits, quantizationMethods } from "./kv-quantization-comparisons";
import "./kv-quantization-comparisons.css";

type ComparisonProps = { selection: GuideSelection; change: ChangeSelection };

// Keep every published table in the reader snapshot, even when another width is selected.
function QualityTable({ bits, selected }: { bits: Bits; selected: boolean }) {
  const data = qualityByBits[bits];
  const rows = [
    ["原始 FP16", 64, 5.68],
    ["均匀整数", data.size, data.uniform],
    ["NormalFloat", data.size, data.normal],
    ["KVQuant", data.size, data.quant],
    ["KVQuant + 1% 异常值", data.sparseSize, data.sparse],
  ] as const;

  return <table hidden={!selected} aria-label={`${bits} 位方法与 FP16 的容量和困惑度对照`}>
    <thead><tr><th scope="col">表示方法</th><th scope="col">128K 缓存估算</th><th scope="col">困惑度</th></tr></thead>
    <tbody>{rows.map(([method, size, ppl]) => <tr key={method}>
      <th scope="row">{method}</th>
      <td><div className="kv-quality-size">
        <span className="kv-size-track" aria-hidden="true"><i style={{ width: `${size / 64 * 100}%` }} /></span>
        <span>{size.toFixed(1)} GB</span>
      </div></td>
      <td>{ppl.toLocaleString("en", { minimumFractionDigits: ppl >= 1000 ? 0 : 2 })}</td>
    </tr>)}</tbody>
  </table>;
}

function QualityComparison({ selection: { bits }, change }: ComparisonProps) {
  const data = qualityByBits[bits];
  return <figure className="kv-quant-figure kv-quality" id="kv-quality" tabIndex={-1}>
    <figcaption>同一模型、相同位宽，保留的信息一样多吗？</figcaption>
    <p>用 LLaMA-7B 预测 WikiText-2 中的下一个 token。困惑度（PPL）越低，模型在这份语料上预测得越好。切换位宽，看看额外保留 1% 的异常值会怎样。</p>
    <div className="kv-size-presets" role="group" aria-label="对比位宽">
      {bitWidths.map(value => <button type="button" key={value}
        aria-pressed={bits === value} onClick={() => change({ bits: value }, "kv-quality")}>{value} 位</button>)}
    </div>
    {bitWidths.map(value => <QualityTable key={value} bits={value} selected={value === bits} />)}
    <p role="status">同为 {bits} 位，单独保存 1% 异常值后，KVQuant 的缓存估算多了 {(data.sparseSize - data.size).toFixed(1)} GB，困惑度从 {data.quant.toFixed(2)} 降至 {data.sparse.toFixed(2)}。</p>
    <details className="kv-attention-details">
      <summary>为什么相同位宽会有不同结果？</summary>
      <p>均匀整数的刻度等距，NormalFloat 在不同区间分配不同密度的刻度。KVQuant 还用校准样本选择刻度，并调整 K 的分组和旋转位置。多项设计一起变化，表中差距无法只归因于某一项。</p>
      <p>论文用 16 条长度为 2K 的训练样本校准 KVQuant。缓存容量按 128K 长度统一估算，忽略模型原生长度上限。困惑度来自独立的语言建模评估，不能据此判断 128K 问答质量或服务速度。</p>
    </details>
    <div className="kv-guide-links">
      <a href={kvquantPdf + "#page=7"} target="_blank" rel="noreferrer">核对 KVQuant 表 1 和 §4.1</a>
      <Link to={analysisLink("quantization-granularity")}>看 K 和 V 的分组示意</Link>
      <Link to={analysisLink("model-quality")}>长文问答还能答对吗？</Link>
      <KvShareLink to={guideLink({ bits }, "kv-quality")} label="复制位宽对比链接" />
    </div>
  </figure>;
}

export function KvMethodComparison(props: ComparisonProps) {
  return <section aria-labelledby="kv-methods">
    <h2 id="kv-methods" tabIndex={-1}>同一篇长文，哪种量化方法值得先试？</h2>
    <p>先决定哪些层要压缩、哪些数共享刻度，再检查读取时要做什么。下表列出五种具体做法，点方法名可查看对应论文或工程改动。</p>
    <table className="kv-methods" aria-label="五种 KV 量化方案的表示、适用条件和代价">
      <thead><tr><th scope="col">方法</th><th scope="col">K 和 V 怎么存</th><th scope="col">什么时候试</th><th scope="col">要付出什么代价</th></tr></thead>
      <tbody>{quantizationMethods.map(row => <tr key={row.name}>
        <th scope="row">
          <Link to={analysisLink(row.problem, row.card)}>{row.name} <ArrowUpRight size={15} aria-hidden="true" /></Link>
          <span>{row.scope}</span>
        </th>
        <td>{row.storage}</td>
        <td><span className="kv-mobile-label">适用</span>{row.use}</td>
        <td><span className="kv-mobile-label">代价</span>{row.cost}</td>
      </tr>)}</tbody>
    </table>
    <QualityComparison {...props} />
  </section>;
}

export function KvPlatformComparison({ selection, change }: ComparisonProps) {
  const { platform, load, matches, opened } = selection;
  function filter(newPlatform: string, newLoad: string) {
    change({ platform: platforms.find(value => value === newPlatform) ?? "",
      load: loads.find(value => value === newLoad) ?? "", opened: [] }, "kv-platforms");
  }

  return <section aria-labelledby="kv-platforms">
    <h2 id="kv-platforms" tabIndex={-1}>换了硬件、输入长度或并发数，结论还成立吗？</h2>
    <p>只写一份摘要，可以先看相邻两个 token 的生成间隔。多人同时请求摘要，还要看整批何时完成、有多少人能按时收到回复。展开一行可看测试条件、适用范围和原始数据。</p>
    <div className="kv-case-list">
      <div className="kv-case-tools">
        <label>硬件平台<select value={platform} onChange={event => filter(event.target.value, load)}>
          <option value="">全部平台</option>
          {platforms.map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>负载类型<select value={load} onChange={event => filter(platform, event.target.value)}>
          <option value="">全部负载</option>
          {loads.map(value => <option key={value}>{value}</option>)}
        </select></label>
        <div className="kv-case-count"><span role="status">共 {matches.length} 组对照</span>
          <button type="button" onClick={() => filter("", "")} disabled={!platform && !load && opened.length === 0}>重置筛选</button>
        </div>
      </div>
      {matches.length === 0 && <p className="kv-case-empty">本页还没有这组条件的公开对照。可放宽一项筛选，其他平台的数字不能直接套用。</p>}
      {matches.map(item => <details key={item.id} className="kv-case" id={"kv-" + item.id} open={opened.includes(item.id)}>
        <summary onClick={event => {
          event.preventDefault();
          change({ opened: opened.includes(item.id) ? opened.filter(id => id !== item.id) : [...opened, item.id] }, "kv-platforms");
        }}>
          <span className="kv-case-platform"><strong>{item.platform}</strong> <span>{item.model}</span></span>{" "}
          <span className="kv-case-input"><strong>{item.load}</strong> <span>{item.input} token</span></span>{" "}
          <span className="kv-case-result"><span>{item.metric}</span> {item.result}</span>
          <ChevronDown aria-hidden="true" size={18} />
        </summary>
        <div className="kv-case-body">
          <p><strong>实验条件</strong> {item.conditions}</p>
          <p><strong>怎样判断</strong> {item.advice}</p>
          <div className="kv-guide-links">
            <a href={item.url} target="_blank" rel="noreferrer">{item.source} <ArrowUpRight size={15} aria-hidden="true" /></a>
            <KvShareLink to={guideLink({ platform, load, opened: [item.id] }, "kv-platforms")} label="复制这组实验链接" />
          </div>
        </div>
      </details>)}
    </div>
    <p>每行只比较该实验内的配置。要判断自己的服务能否受益，固定模型、后端、输入和输出长度，只调整并发数。再让模型自然结束，复核实际输出长度、质量和完成时间。</p>
    <div className="kv-guide-links">
      <Link to={analysisLink("serving-benefit")}>看服务指标与答题质量</Link>
      <Link to={analysisLink("serving-benefit", "pr-hust-693")}>核对昇腾配置与实测边界</Link>
    </div>
  </section>;
}
