import { useEffect, useRef, useState } from "react";
import { createPath, Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { ArrowDown } from "lucide-react";
import AclGraphAnalysis from "./AclGraphAnalysis";
import KvShareLink from "./KvShareLink";
import KvQualityEvidence from "./KvQualityEvidence";
import KvAttentionError from "./KvAttentionError";
import { findExperiments, guideLink, guideParams, readGuideSelection, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import KvQuantizationExample from "./KvQuantizationExample";
import { resolveAclGraphSearch } from "./AclGraphTopic";
import TopicDetailLayout from "./TopicDetailLayout";
import type { Topic } from "./TopicPages";
import { getAclGraphAnalysisStats, type AclGraphProblem } from "./aclgraph-analysis";
import { KvMethodComparison, KvPlatformComparison } from "./KvQuantizationComparisons";
import { analysisLink, kvTopicPath as path, kiviWindowSources, kvAscendBenchmark, kvFp8Benchmark, kvQuantizationProblems, kvQueryFusionBenchmark } from "./kv-quantization-data";
import "./kv-quantization.css";
import "./kv-reading.css";

const cacheReadingId = "kv-cache-reading";
const guideSteps = [
  { id: "kv-cache-purpose", label: "缓存存什么" },
  { id: "kv-quantize-value", label: "一个数怎么量化" },
  { id: "kv-size-latency", label: "省多少，快多少" },
  { id: cacheReadingId, label: "读回来怎么算" },
  { id: "kv-methods", label: "量化方法对比" },
  { id: "kv-platforms", label: "硬件与负载" },
] as const;
const minInputTokens = 1_000;
const maxInputTokens = 120_000;
const inputExamples = [
  { label: "较短文档", tokens: 4_000 },
  { label: "较长文档", tokens: 64_000 },
] as const;
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export const kvQuantizationStats = getAclGraphAnalysisStats(kvQuantizationProblems);

const progressCards: Record<string, readonly (readonly [string, string])[]> = {
  "quantization-granularity": [["paper-kivi", "KIVI 的分组实验"], ["paper-kvquant", "KVQuant 的质量对照"]],
  "model-quality": [["paper-kvtuner", "KVTuner 的逐层位宽实验"]],
  "paged-layout": [["paper-kitty", "Kitty 的页布局"], ["pr-ascend-11228", "Ascend C8 容量对照"]],
  "attention-consumption": [["paper-bitdecoding", "BitDecoding 的算术路径"], ["pr-vllm-24914", "Q 量化融合 PR"]],
  "serving-benefit": [["pr-hust-693", "双卡 910B2 的动态 INT8 实测"], ["pr-vllm-33695", "滑窗层的 BF16／FP8 对照"], ["paper-rethinking", "输出长度与服务吞吐"]],
};

function ProgressLinks(problem: AclGraphProblem) {
  return <ul className="kv-progress-links" aria-label={`${problem.shortTitle}证据`}>
    {problem.id === "quantization-granularity" && <li>
      <Link to={analysisLink("model-quality")}>怎样验证分组后的质量？</Link>
    </li>}
    {problem.id === "attention-consumption" && <li>
      <Link to={analysisLink("serving-benefit") + "#kv-benefit-cases"}>算得快，整批就会更早完成吗？</Link>
    </li>}
    {problem.id === "paged-layout" && <li>
      <Link to={analysisLink("attention-consumption")}>低比特页怎样参与计算？</Link>
    </li>}
    {problem.id === "quantization-granularity" && <li>
      <Link to={`${path}#kv-methods`}>对照五种方法与 2 至 4 位的质量差异</Link>
    </li>}
    {problem.id === "model-quality" && <li>
      <Link to={analysisLink("quantization-granularity", "paper-kvquant")}>KVQuant 的困惑度对照</Link>
    </li>}
    {problem.id === "model-quality" && <li>
      <Link to={analysisLink("serving-benefit", "pr-hust-693")}>MMLU-Pro 和 GSM8K 的评分条件</Link>
    </li>}
    {problem.id === "serving-benefit" && <li>
      <Link to={`${path}#kv-platforms`}>按硬件、输入长度与并发查看对照</Link>
    </li>}
    {problem.id === "serving-benefit" && <li>
      <a href={kvFp8Benchmark.url} target="_blank" rel="noreferrer">vLLM 的单 H100 对照（图 2、表 3）</a>
    </li>}
    {progressCards[problem.id]?.map(([card, label]) => <li key={card}>
      <Link replace to={analysisLink(problem.id, card)}>{label}</Link>
    </li>)}
  </ul>;
}

const groupingExample = [
  [0.2, 0.3, 0.5],
  [0.4, 8, 0.2],
  [0.1, 0.4, 0.3],
] as const;

function KvGroupingFigure() {
  return <figure className="kv-problem-inset" aria-labelledby="kv-grouping-title">
    <figcaption id="kv-grouping-title">K 和 V 的缩放系数分别由哪些值共享？</figcaption>
    <p>每行是一个 token，每列是一个通道（向量中的一个位置）。以 KIVI 为例，每张表内同色的值共享一个缩放系数。</p>
    <div className="kv-grouping-grid">
      {(["K", "V"] as const).map(kind => <table key={kind} className="kv-grouping-table">
        <caption>{kind === "K" ? "K 按通道，同一列一组" : "V 按 token，同一行一组"}</caption>
        <thead><tr>
          <th scope="col">位置</th>
          {groupingExample[0].map((_, channel) => <th key={channel} scope="col">通道 {channel + 1}</th>)}
        </tr></thead>
        <tbody>
          {groupingExample.map((row, token) => <tr key={token}>
            <th scope="row">Token {token + 1}</th>
            {row.map((value, channel) => <td key={channel} data-group={kind === "K" ? channel : token}>
              {value === 8 ? <strong className="kv-grouping-outlier">{value}</strong> : value}
            </td>)}
          </tr>)}
        </tbody>
      </table>)}
    </div>
    <p>图中数值用于示意。黄色标出含有异常值 8 的一组。较大的数值范围会让低比特刻度变稀，普通值更难表示准确。在 K 里受影响的是第二列，在 V 里受影响的是第二行。</p>
    <details className="kv-window-example">
      <summary>首次读入 136 个 token，最后几个会保留为浮点？</summary>
      <p>分组决定哪些数值共享刻度。写缓存时还要决定何时压缩，以及把最近多少个 token 留为浮点。假设窗口是 128，一次读入 136 个有效 token，两份实现写出的缓存如下。</p>
      <table className="kv-serving-table kv-result-table">
        <caption>首次写入后的 token 数，每格依次列出已量化和仍为浮点的数量</caption>
        <thead><tr><th scope="col">实现</th><th scope="col">K（量化 / 浮点）</th><th scope="col">V（量化 / 浮点）</th></tr></thead>
        <tbody>
          <tr><th scope="row">KIVI 作者的 Llama 实现</th><td>128 / 8</td><td>8 / 128</td></tr>
          <tr><th scope="row">昇腾插件的 KIVI INT4 实现</th><td>128 / 8</td><td>128 / 8</td></tr>
        </tbody>
      </table>
      <p>作者实现让 K 先写满一窗，V 则保留最近一窗。昇腾插件首次写入时对 K 和 V 一起压缩完整窗口，剩余 8 个进入各自的浮点缓冲。后续逐 token 追加时，插件的 K 按整窗转存，V 在窗口已满时转存最老的一个。</p>
      <p>表中数量按代码的写入规则推算。昇腾代码见公开原件包内 <code>kivi_int4/attention_backend.py</code> 的 <code>_write_kivi_prefill_cache</code>。<a href={kiviWindowSources.authors} target="_blank" rel="noreferrer">作者的写入代码</a> · <a href={kiviWindowSources.ascend} target="_blank" rel="noreferrer">昇腾插件源码归档</a></p>
    </details>
    <p><Link replace to={analysisLink("quantization-granularity", "paper-kivi")}>读 KIVI 的分组实验</Link> · <Link to={`${path}#kv-quantize-value`}>试着改一组数的刻度</Link></p>
  </figure>;
}

function KvPageLifecycleFigure() {
  return <figure className="kv-problem-inset kv-page-figure" aria-labelledby="kv-page-figure-title">
    <figcaption id="kv-page-figure-title">同一块显存页，怎样先后给两个请求用？</figcaption>
    <p>还是长文摘要的例子。对请求来说，逻辑页表示它自己的第几页。对显存来说，物理页表示实际存放位置。引擎用一张<strong>块表</strong>记录两者的对应关系。</p>
    <ol className="kv-page-lifecycle" role="list">
      <li>
        <h3>写入请求 A 的缓存</h3>
        <div className="kv-page-mapping">
          <span>A 的第 2 页</span><span aria-hidden="true">→</span><strong>物理页 12</strong>
        </div>
        <p>处理 A 的文档时，引擎把第二段的低比特 K/V 写到物理页 12，并在 A 的块表里登记这个位置。</p>
      </li>
      <li>
        <h3>生成时查表读取</h3>
        <div className="kv-page-mapping">
          <strong>物理页 12</strong><span aria-hidden="true">→</span><span>低比特 K/V</span>
        </div>
        <p>Attention 查 A 的块表找到页 12，再按缓存格式获取低比特值和它们的缩放信息。缩放系数用错，同一个低比特值就可能被解释成别的数。</p>
        <p><Link to={`${path}#${cacheReadingId}`}>接着看三条 Attention 路径</Link></p>
      </li>
      <li>
        <h3>回收后分给请求 B</h3>
        <div className="kv-page-mapping">
          <span>B 的第 1 页</span><span aria-hidden="true">→</span><strong>物理页 12</strong>
        </div>
        <p>请求 A 结束、页 12 可以回收时，引擎把它分给 B，更新块表，写入 B 的 K/V，并准备读取新数据所需的缩放信息。</p>
      </li>
    </ol>
    <div className="kv-problem-example">
      <p><strong>昇腾 MXFP8 的做法。</strong>v2 worker 清零旧 K/V 时保留静态 V 缩放系数，重新分配页时恢复该系数。<Link replace to={analysisLink("paged-layout", "pr-ascend-18485")}>看 PR #18485 的实现和验证</Link></p>
    </div>
    <p><a href="https://arxiv.org/pdf/2309.06180#page=6" target="_blank" rel="noreferrer">块表原理见 PagedAttention 图 6</a></p>
  </figure>;
}

function KvServingEvidence() {
  const benchmark = kvQueryFusionBenchmark;
  return <section className="kv-problem-inset" aria-labelledby="kv-serving-metrics-title">
    <h3 id="kv-serving-metrics-title" tabIndex={-1}>服务出现这些现象时，先看哪些指标？</h3>
    <table className="kv-serving-table" aria-labelledby="kv-serving-metrics-title">
      <thead><tr><th scope="col">现象</th><th scope="col">先查什么</th><th scope="col">相关证据</th></tr></thead>
      <tbody>
        <tr>
          <th scope="row">显存紧张，请求进不来</th>
          <td>KV 页池用了多少，是否有请求被暂停以腾出缓存，以及满足时延目标的请求吞吐。</td>
          <td><Link replace to={analysisLink("paged-layout", "pr-ascend-11228")}>Ascend C8 的容量对照</Link></td>
        </tr>
        <tr>
          <th scope="row">首个 token 等得久</th>
          <td>首 token 延迟（TTFT），再看排队和处理输入各花了多久。</td>
          <td><Link replace to={analysisLink("attention-consumption", "pr-vllm-24914")}>Q 量化融合的服务对照</Link></td>
        </tr>
        <tr>
          <th scope="row">开始输出后生成慢</th>
          <td>相邻 token 的间隔（ITL）、实际走的 Attention 路径，以及最终生成了多少 token。</td>
          <td><Link replace to={analysisLink("serving-benefit", "paper-rethinking")}>输出长度与请求耗时</Link></td>
        </tr>
      </tbody>
    </table>
    <div className="kv-problem-example">
      <h4>生成间隔缩短时，首 token 也会更早吗？</h4>
      <p>vLLM PR #24914 对照 Q 量化可融合前后的服务表现。测试中，中位 ITL 为 <strong>{benchmark.medianItl}</strong>，中位 TTFT 为 <strong>{benchmark.medianTtft}</strong>。两者变化方向相反，完整请求耗时还要结合实际输出长度。</p>
      <p className="kv-serving-conditions">{benchmark.conditions} · 该组数据仅报告一次对照。<a href={benchmark.url} target="_blank" rel="noreferrer">查看原始测试表</a></p>
    </div>
    <h4 id="kv-benefit-cases" tabIndex={-1}>每秒输出更多，整批请求会更早结束吗？</h4>
    <p>先分别比较每组实验自己的基线。<strong>整批耗时 = 实际输出总量 ÷ 整批平均输出速率</strong>，两项必须取自同一批请求、同一段计时。</p>
    <div className="kv-outcomes">
      <div>
        <h4>吞吐提高，整批也更快</h4>
        <strong>672.6 → 585.2 秒</strong>
        <p>单张 H100，Llama-3.1-8B，FlashAttention-3。并发 8，共 150 个请求，输入约 2 万、输出约 2 千个 token，长度浮动 ±15%。缓存从 BF16 换成 FP8，输出速率从 450.3 升至 517.5 token/s，耗时缩短约 13%。该表未给出同批质量。</p>
        <a href={kvFp8Benchmark.url.split("#")[0] + "#throughput-under-load"} target="_blank" rel="noreferrer">vLLM 表 4</a>
      </div>
      <div>
        <h4>吞吐提高，整批反而更晚</h4>
        <strong>669.64 → 671.25 秒</strong>
        <p>双卡 910B2 的 MMLU-Pro 测试中，换用动态 INT8 后，每秒输出多了 2.18%，实际生成的 token 却多了 2.42%。按原始数据复算，输出量增加得更多，整批耗时增加约 0.24%。</p>
        <a href={kvAscendBenchmark.quickTest} target="_blank" rel="noreferrer">核对 200 题单轮记录</a>
      </div>
    </div>
    <p>两项实验的模型、缓存格式和请求都不同，无法从中分离硬件的影响。要定位差异，先在同一服务固定输入、输出长度和并发，核实实际算子与回退路径。再允许自然结束，按题复核输出量、质量和耗时。</p>
    <KvShareLink to={analysisLink("serving-benefit") + "#kv-benefit-cases"} label="复制收益案例链接" />
    <h4 id="kv-ascend-results" tabIndex={-1}>同一批题换成 INT8，双卡昇腾 910B2 上发生了什么？</h4>
    <p>{kvAscendBenchmark.conditions}</p>
    <table className="kv-serving-table kv-result-table">
      <caption>MMLU-Pro 固定 200 题，每种配置各跑一轮</caption>
      <thead><tr><th scope="col">观察指标</th><th scope="col">默认 KV（BF16）</th><th scope="col">动态 INT8 KV</th></tr></thead>
      <tbody>{kvAscendBenchmark.mmluRows.map(([metric, baseline, int8]) => <tr key={metric}>
        <th scope="row">{metric}</th><td>{baseline}</td><td>{int8}</td>
      </tr>)}</tbody>
    </table>
    <p>引擎报告的是给定内存预算能存多少个 token。INT8 这一轮多生成了 16,695 个 token，用户平均多等了 5.61 秒才看到首个 token，整批题晚了 1.61 秒完成。<Link to={analysisLink("model-quality") + "#kv-pairs"}>多答对 3 题，哪些题的对错变了？</Link></p>
    <p id="kv-gsm8k" tabIndex={-1}><strong>换一组题看质量。</strong>独立的 GSM8K 前 200 题中，默认 KV 答对 194 题（97.0%），动态 INT8 答对 195 题（97.5%）。实际输入为 761–1,654 个 token，客户端并发 8。两组分别有 1、2 题达到输出长度上限，均计入分母。<a href={kvAscendBenchmark.gsm8k} target="_blank" rel="noreferrer">GSM8K 评分与截断记录</a></p>
    <KvShareLink to={analysisLink("serving-benefit") + "#kv-gsm8k"} label="复制 GSM8K 链接" />
    <p><strong>换长输入看速率。</strong>另用重复文本、并发 8、输出 512 个 token 测试。把停止接收请求后等待剩余请求完成的时间也算进去，4,096 和 16,384 个输入 token 下，INT8 的输出速率分别比默认 KV 低 3.96% 和 12.02%。这组合成输入只测了性能。<Link replace to={analysisLink("serving-benefit", "pr-hust-693")}>查看平台适配条件与实验边界</Link></p>
  </section>;
}

function RelatedEvidence(problem: AclGraphProblem) {
  if (problem.id === "model-quality") return <KvQualityEvidence />;
  if (problem.id === "quantization-granularity") return <KvGroupingFigure />;
  if (problem.id === "attention-consumption") return <p className="kv-guide-links">
    <Link to={`${path}#${cacheReadingId}`}>看同一份缓存的三种计算路径</Link>
  </p>;
  if (problem.id === "serving-benefit") return <KvServingEvidence />;
  return null;
}

export { KvQuantizationTopicCard } from "./TopicDirectoryCards";

function cacheSizeLabel(gib: number) {
  return gib < 1
    ? `${Math.round(gib * 1024)} MiB`
    : `${gib.toLocaleString("en", { maximumFractionDigits: 2 })} GiB`;
}

function CacheSizeFigure({ inputTokens }: { inputTokens: number }) {
  // Llama-3.1-8B has 32 layers, each with 8 KV heads of size 128, for K and V.
  const bf16GiB = inputTokens * 32 * 8 * 128 * 2 * 2 / 1024 ** 3;
  const fp8GiB = bf16GiB / 2;
  const width = inputTokens / maxInputTokens * 100;
  return <figure className="kv-quant-figure">
    <figcaption>输入处理完，要存多少 K/V？</figcaption>
    <p>按 Llama-3.1-8B 的 32 层、8 个 KV 头和每头 128 个元素估算。</p>
    <div className="kv-size-bars">
      <div className="kv-series-bf16"><span>BF16</span><span className="kv-size-track" aria-hidden="true"><i style={{ width: `${width}%` }} /></span><strong>{cacheSizeLabel(bf16GiB)}</strong></div>
      <div className="kv-series-fp8"><span>FP8</span><span className="kv-size-track" aria-hidden="true"><i style={{ width: `${width / 2}%` }} /></span><strong>{cacheSizeLabel(fp8GiB)}</strong></div>
    </div>
    <p>图中只计输入所占的 K/V 数据。实际显存还包括缩放系数、对齐、页内空槽及其他运行时用量。</p>
  </figure>;
}

const itlTicks = [6, 8, 10, 12];
const tokenTicks = [minInputTokens, 30_000, 60_000, 90_000, maxInputTokens];
const plotX = (tokens: number) => (tokens - minInputTokens) / (maxInputTokens - minInputTokens) * 100;
const plotY = (ms: number) => (12 - ms) / 6 * 100;

function DecodeLatencyFigure({ inputTokens }: { inputTokens: number }) {
  const series = kvFp8Benchmark.fits.map(fit => ({
    format: fit.format,
    className: `kv-series-${fit.format.toLowerCase()}`,
    latency: fit.intercept + fit.slope * inputTokens,
    startY: plotY(fit.intercept + fit.slope * minInputTokens),
    endY: plotY(fit.intercept + fit.slope * maxInputTokens),
  }));
  const bf16 = series[0].latency.toFixed(2);
  const fp8 = series[1].latency.toFixed(2);
  const difference = Number(fp8) - Number(bf16);
  const faster = difference < 0 ? "FP8 间隔更短。" : difference > 0
    ? "BF16 间隔略短。" : "两者间隔接近。";
  const selectedX = plotX(inputTokens);
  return <figure className="kv-quant-figure kv-itl-figure">
    <figcaption>开始生成后，每个 token 要等多久？</figcaption>
    <p>{kvFp8Benchmark.conditions}</p>
    <div className="kv-itl-chart" aria-hidden="true">
      <span className="kv-itl-unit">ITL（ms）</span>
      <div className="kv-itl-plot">
        {itlTicks.map(tick => <div className="kv-itl-gridline" key={tick} style={{ top: `${plotY(tick)}%` }} />)}
        <div className="kv-itl-break-even" style={{ left: `${plotX(kvFp8Benchmark.breakEvenTokens)}%` }} />
        <div className="kv-itl-cursor" style={{ left: `${selectedX}%` }} />
        {series.map(({ format, className, latency, startY, endY }) => <div key={format} className={className}>
          <div className="kv-itl-trend" style={{
            clipPath: `polygon(0 calc(${startY}% - 1.5px), 100% calc(${endY}% - 1.5px), 100% calc(${endY}% + 1.5px), 0 calc(${startY}% + 1.5px))`,
          }} />
          <div className="kv-itl-point" style={{ left: `${selectedX}%`, top: `${plotY(latency)}%` }} />
        </div>)}
        {itlTicks.map(tick => <span className="kv-itl-y" key={tick} style={{ top: `${plotY(tick)}%` }}>{tick}</span>)}
        {tokenTicks.map(tick => <span className="kv-itl-x" key={tick} style={{ left: `${plotX(tick)}%` }}>{tick / 1000}K</span>)}
      </div>
      <span className="kv-itl-x-title">输入 token 数</span>
    </div>
    <dl className="kv-itl-values" aria-label="所选长度的 ITL 拟合值">
      {series.map(({ format, className, latency }) => <div key={format} className={className}>
        <dt>{format}</dt><dd>{latency.toFixed(2)} ms</dd>
      </div>)}
    </dl>
    <p role="status">{faster}</p>
    <p>曲线和读数来自 vLLM 公开的拟合系数。虚线标出原报告约 7,000 输入 token 的交点，适用于图示配置。</p>
  </figure>;
}

function QuantizationComparison() {
  const [inputTokens, setInputTokens] = useState<number>(inputExamples[1].tokens);
  const length = inputTokens.toLocaleString("zh-CN");
  return <>
    <div className="kv-size-picker">
      <label className="kv-size-control">
        <span>摘要输入长度 <strong>{length} tokens</strong></span>
        <input type="range" min={minInputTokens} max={maxInputTokens} step={1000} value={inputTokens}
          aria-label="摘要输入长度" aria-valuetext={`${length} 个输入 token`}
          onChange={event => setInputTokens(Number(event.target.value))} />
      </label>
      <div className="kv-size-presets" role="group" aria-label="示例输入长度">
        {inputExamples.map(({ label, tokens }) => <button key={tokens} type="button" aria-pressed={inputTokens === tokens}
          onClick={() => setInputTokens(tokens)}>{label} · {tokens / 1000}K</button>)}
      </div>
    </div>
    <div className="kv-compare-grid">
      <CacheSizeFigure inputTokens={inputTokens} />
      <DecodeLatencyFigure inputTokens={inputTokens} />
    </div>
  </>;
}

const attentionPaths = [
  {
    label: "整段还原",
    prepare: "把三页都转换成 BF16，写进显存临时区。",
    multiply: "再从临时区读出这些值，用 BF16 做乘法。",
    cost: "三页缓存压缩存放，但计算前又写了一份完整的浮点数据，随后还要读回来。",
  },
  {
    label: "分块还原",
    prepare: "算子每次只把当前小块转换成 BF16。",
    multiply: "用 BF16 算完这一块，再取下一块。",
    cost: "可以省去存放全部三页的浮点临时区。每次读入一块，仍要花时间转换。",
  },
  {
    label: "低精度乘法",
    prepare: "读入算子支持的低精度数据，准备与它相乘的另一组数。",
    multiply: "用低精度的 K 或 V 做乘法，按后端要求累加。",
    cost: "这一步可以直接用低精度数据做乘法。硬件和算子都要支持选定的格式，还要计入准备其他输入的开销。",
  },
] as const;

function AttentionPathsFigure() {
  const [pathIndex, setPathIndex] = useState(0);
  const selected = attentionPaths[pathIndex];
  return <figure className="kv-quant-figure kv-attention-figure">
    <figcaption>同一份历史 KV，三种用法</figcaption>
    <div className="kv-size-presets" role="group" aria-label="选择注意力计算路径">
      {attentionPaths.map((route, index) => <button type="button" key={route.label}
        aria-pressed={index === pathIndex} onClick={() => setPathIndex(index)}>{route.label}</button>)}
    </div>
    <ol className="kv-quant-flow kv-reading-flow" aria-label="从读缓存到乘法" role="list">
      <li>
        <strong>显存里存着低比特 KV</strong>
        <div className="kv-attention-pages" aria-hidden="true">
          <span>页 1</span><span>页 2</span><span>页 3</span>
        </div>
      </li>
      <li><strong>准备数据</strong><span>{selected.prepare}</span></li>
      <li><strong>执行乘法</strong><span>{selected.multiply}</span></li>
    </ol>
    <p role="status">{selected.cost}</p>
  </figure>;
}

const scenarios = [
  ["长文放不进显存", "估算缓存大小", path + "#kv-size-latency"],
  ["首字等得久", "查排队与读入耗时", analysisLink("serving-benefit") + "#kv-serving-metrics-title"],
  ["越写越慢", "看每步如何读缓存", path + "#kv-cache-reading"],
  ["吞吐提高，整批却更慢", "核对实际输出量", analysisLink("serving-benefit") + "#kv-benefit-cases"],
  ["长文里找错了信息", "检查不同长度的质量", analysisLink("model-quality")],
  ["换到昇腾没有提速", "核对配置与负载", analysisLink("serving-benefit", "pr-hust-693")],
];

const relatedTopics = [
  ["sparse-kv", "稀疏 KV", "量化让每个数占得更少。能否再减少每一步需要读取的位置？"],
  ["kv-eviction", "KV 缓存驱逐", "容量增加后仍放不下新请求时，哪些页能腾出来？"],
  ["pd-disaggregation", "PD 分离", "缓存跨设备交接时，少传的数据能否抵消转换和等待？"],
  ["aclgraph", "图重放", "缓存的地址或缩放系数变化后，捕获的计算还能复用吗？"],
  ["speculative-decoding", "推测解码", "一次验证多个候选时，读取历史与转换数据的代价怎样变？"],
  ["slo-inference-execution", "面向 SLO 的推理执行优化", "能同时服务更多人时，有多少人仍能按时收到答复？"],
];

function KvQuantizationGuide({ selection, change }: { selection: GuideSelection; change: ChangeSelection }) {
  return <article className="kv-quant-guide" aria-label="KV Cache 量化导引">
    <div className="kv-start">
      <details className="kv-scenarios">
        <summary>我的场景适合 KV 量化吗？<span>按现象找答案</span></summary>
        <nav className="kv-reading-grid" aria-label="按现象找答案">
          {scenarios.map(([symptom, next, to]) => <Link key={symptom} to={to}>
            <strong>{symptom}</strong><span>{next} →</span>
          </Link>)}
        </nav>
      </details>
      <Link className="kv-search-link" to={path + "?view=analysis&panel=materials"}>查论文、PR 与实验</Link>
    </div>
    <nav className="kv-guide-nav" aria-label="导引章节">
      {guideSteps.map(step => <Link key={step.id} to={guideLink(selection, step.id)}>
        {step.label}<ArrowDown size={15} aria-hidden="true" />
      </Link>)}
    </nav>
    <section aria-labelledby="kv-cache-purpose">
      <h2 id="kv-cache-purpose" tabIndex={-1}>模型生成下一个 token 时，要再读一遍哪些数据？</h2>
      <p>让模型给一篇长文写摘要。模型先把文档切成一段段文本单元（token）。读到每个位置时，注意力层都会算出两组数。键（K）帮助判断这个位置有多相关，值（V）提供这个位置的信息。</p>
      <p>写摘要时，模型每生成一个 token，就用当前的查询（Q）和历史的 K 匹配，再按相关程度汇总 V。把 K 和 V 缓存起来，就能省去反复计算它们的工作。文档越长，全注意力层要保存和读取的数据就越多。</p>
      <figure className="kv-quant-figure">
        <figcaption>从输入文档到逐 token 生成</figcaption>
        <ol className="kv-quant-flow">
          <li><strong>Prefill 写入</strong><span>读完输入，缓存每层的历史 K 和 V</span></li>
          <li><strong>Decode 读取</strong><span>新 Q 与历史 K 算注意力分数，用分数加权历史 V</span></li>
          <li><strong>追加新 K/V</strong><span>把本轮处理位置的 K/V 留给下一轮，缓存随上下文增长</span></li>
        </ol>
      </figure>
    </section>
    <section aria-labelledby="kv-quantize-value">
      <h2 id="kv-quantize-value" tabIndex={-1}>一个小数怎样放进 4 位缓存？</h2>
      <p>假设要把 0.2、0.3、0.5 和 8.0 存进缓存。我们给它们选一把共用的尺子，把每个数舍入到最近的刻度。每个数只存 4 位的刻度编号，整组再存一份刻度间距。读回来时，用编号乘以间距，就能得到原值的近似值。</p>
      <KvQuantizationExample />
      <p>共用一把尺子的数叫作一组，刻度间距叫作缩放系数。组越小，通常越容易照顾到小数值，也需要存下更多系数。<Link to={analysisLink("quantization-granularity")}>看 K 和 V 分别怎样分组</Link></p>
      <KvAttentionError mode={selection.mode} change={change} />
    </section>
    <section aria-labelledby="kv-size-latency">
      <h2 id="kv-size-latency" tabIndex={-1}>同一份文档，缓存减半后生成会更快吗？</h2>
      <p>下面看另一种格式。把摘要请求的 K/V 从 16 位浮点数（BF16）改成 8 位浮点数（FP8），每个元素占用的空间减半。拖动输入长度，容量图计算文档占用的缓存，延迟图用公开的同模型实验对照相邻两个输出 token 之间的时间（ITL）。</p>
      <QuantizationComparison />
      <p>短文就能少占缓存空间。随着输入变长，每轮生成要读更多历史 K/V，图中 ITL 增长较慢的 FP8 开始占优。要判断用户是否更快拿到完整摘要，还要看首 token 延迟（TTFT）和实际输出长度。</p>
      <div className="kv-guide-links">
        <Link to={analysisLink("serving-benefit")}>进入「服务收益」</Link>
        <Link to={analysisLink("serving-benefit", "pr-hust-693")}>看双卡昇腾的答题与时延对照</Link>
        <a href={kvFp8Benchmark.url} target="_blank" rel="noreferrer">查看 vLLM 原图与实验条件</a>
      </div>
    </section>
    <section aria-labelledby={cacheReadingId}>
      <h2 id={cacheReadingId} tabIndex={-1}>缓存变小以后，模型怎么算出下一个 token？</h2>
      <p>写摘要时，推理引擎把历史 K 和 V 分成许多小块存放，每块叫一页。假设这一步要读三页，读出来的低比特数值能直接拿去做乘法吗？</p>
      <p>缓存用低比特保存，读出来以后有些实现会把数值转换成 BF16 近似值，再做乘法。这个转换叫<strong>反量化</strong>。如果硬件和注意力实现支持对应的低精度乘法，K 或 V 也可以用低精度参与计算。</p>
      <AttentionPathsFigure />
      <p>整段还原会额外读写浮点临时区。分块还原省掉了这份临时区，仍要逐块转换。低精度乘法还取决于后端支持。判断能否加速时，需要知道模型实际走了哪条路径。</p>
      <details className="kv-attention-details">
        <summary>进阶：QK 和 PV 分别算什么？</summary>
        <p>第一步用当前的 Query（Q）与历史 Key（K）做点积，得到各位置的相关性分数。分数经 softmax 转成注意力权重 P。第二步用 P 对历史 Value（V）加权求和。QK 和 PV 可以选用不同精度，乘法的累加也可以使用更高精度。</p>
      </details>
      <div className="kv-guide-links">
        <Link to={analysisLink("quantization-granularity")}>K 和 V 怎么分组</Link>
        <Link to={analysisLink("paged-layout")}>量化缓存怎么分页</Link>
        <Link to={analysisLink("attention-consumption")}>不同后端怎么计算</Link>
      </div>
    </section>
    <KvMethodComparison selection={selection} change={change} />
    <KvPlatformComparison selection={selection} change={change} />
    <section aria-labelledby="kv-related">
      <h2 id="kv-related" tabIndex={-1}>沿着这个问题继续读</h2>
      <nav className="kv-reading-grid" aria-label="相邻专题">
        {relatedTopics.map(([slug, name, question]) => <Link key={slug} to={"/topics/" + slug}>
          <strong>{name} →</strong><span>{question}</span>
        </Link>)}
      </nav>
    </section>
  </article>;
}

type PendingGuideSelection = { location: string; selection: GuideSelection; destinations: string[] };

// A burst can produce several replacements before HashRouter renders any of them.
// Acknowledge older replacements without discarding the newer controls. A POP or
// an unrelated navigation always restores the selection from the URL instead.
function reconcileGuideSelection(pending: PendingGuideSelection | undefined, location: string, destination: string, action: string) {
  if (!pending || pending.location === location) return pending;
  const acknowledged = action === "REPLACE" ? pending.destinations.lastIndexOf(destination) : -1;
  if (acknowledged < 0 || acknowledged === pending.destinations.length - 1) return undefined;
  return { ...pending, location, destinations: pending.destinations.slice(acknowledged + 1) };
}

export default function KvQuantizationTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const destination = createPath(location);
  const locationId = location.key + ":" + destination;
  const [pendingSelection, setPendingSelection] = useState<PendingGuideSelection>();
  const pendingSelectionRef = useRef<PendingGuideSelection | undefined>(undefined);
  const pending = reconcileGuideSelection(pendingSelection, locationId, destination, navigationType);
  const { section, problemId, cardId, normalizedParams } = resolveAclGraphSearch(query, kvQuantizationProblems);
  const urlSelection = readGuideSelection(query);
  const selection = pending?.selection ?? urlSelection;
  const editing = useRef(false);
  useEffect(() => {
    pendingSelectionRef.current = reconcileGuideSelection(pendingSelectionRef.current, locationId, destination, navigationType);
    setPendingSelection(value => reconcileGuideSelection(value, locationId, destination, navigationType));
  }, [locationId, destination, navigationType]);
  if (section === "guide") {
    // Canonicalization follows the actual URL, not the optimistic controls.
    guideParams(urlSelection).forEach((value, name) => normalizedParams.append(name, value));
  } else if (normalizedParams.has("panel") && query.get("kind") === "experiment") {
    normalizedParams.set("kind", "experiment");
  }
  const canonical = normalizedParams.toString();
  const change: ChangeSelection = (fields, anchor) => {
    const latest = reconcileGuideSelection(pendingSelectionRef.current, locationId, destination, navigationType);
    const base = latest?.selection ?? urlSelection;
    const next = readGuideSelection(guideParams({ ...base, ...fields }));
    const params = new URLSearchParams();
    query.forEach((value, name) => { if (/^utm_/i.test(name)) params.append(name, value); });
    guideParams(next).forEach((value, name) => params.append(name, value));
    const target = { pathname: location.pathname, search: "?" + params.toString(), hash: "#" + anchor };
    const updated = { location: locationId, selection: next, destinations: [...(latest?.destinations ?? []), createPath(target)] };
    pendingSelectionRef.current = updated;
    setPendingSelection(updated);
    // Keep the control under the pointer while updating the shareable URL.
    editing.current = true;
    navigate({ search: params.toString(), hash: "#" + anchor }, { replace: true, preventScrollReset: true });
  };
  const fragment = location.hash.slice(1);
  const focusId = fragment === "kv-platforms" && selection.opened.length === 1
    ? "kv-" + selection.opened[0] : fragment;
  useEffect(() => {
    if (editing.current || pending || (navigationType === "REPLACE" && pendingSelection?.destinations.includes(destination))) {
      editing.current = false;
      return;
    }
    if (cardId || query.has("panel")) return;
    const target = focusId.startsWith("kv-") && document.getElementById(focusId);
    if (target) {
      const heading = target.matches("details") ? target.querySelector("summary") ?? target : target;
      heading.scrollIntoView({ block: "start" });
      heading.focus({ preventScroll: true });
    } else if (!problemId) {
      window.scrollTo(0, 0);
    }
  }, [location.key, focusId, problemId, cardId, query]);
  useEffect(() => {
    if (canonical !== query.toString()) navigate({ search: canonical, hash: location.hash }, { replace: true, state: location.state });
  }, [canonical, query, navigate, location.hash, location.state]);

  return <TopicDetailLayout
    className="kv-topic"
    title={topic.title}
    subtitle="从缓存字节数到输出质量、注意力执行与推理服务表现"
    navLabel="KV Cache 量化专题分区"
    sections={sections.map(({ id, label, search }) => ({
      label,
      to: { pathname: path, search },
      current: section === id ? "page" : undefined,
    }))}
  >
    {section === "guide" ? <KvQuantizationGuide selection={selection} change={change} /> : <AclGraphAnalysis problems={kvQuantizationProblems} paginateProblems browseAllMaterials searchExperiments={findExperiments} copy={{
      title: "从量化误差到服务表现",
      background: "背景与场景",
      progress: "现有工作与进展",
      opportunity: "研究机会",
      showStepTags: false,
    }} renderProblemIntro={problem => problem.id === "paged-layout" ? <KvPageLifecycleFigure /> : null}
      renderProgressLinks={ProgressLinks} renderRelatedEvidence={RelatedEvidence} />}
  </TopicDetailLayout>;
}
