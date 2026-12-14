import { useState } from "react";
import { Link } from "react-router-dom";
import { OverlapExample } from "./KvReuseExamples";
import { kvCardLink } from "./kv-reuse";
import "./KvEvidenceFigures.css";

function CardSource({ problem, card, children }: { problem: string; card: string; children: string }) {
  return <Link to={kvCardLink(problem, card)}>{children}</Link>;
}

function Measure({ value, maximum, label, tone = "primary" }: {
  value: number; maximum: number; label: string; tone?: "primary" | "secondary" | "muted";
}) {
  return <div className="kv-study-measure">
    <strong>{label}</strong>
    <span className={"kv-study-track kv-study-" + tone} aria-hidden="true">
      <i style={{ width: (value / maximum * 100) + "%" }} />
    </span>
  </div>;
}

// ChunkAttention, Table 3. All rows use the same input length, batch and GPU.
const attentionResults = [
  { shared: 0, paged: 1400.61, sharedPages: 1400.17, twoPhase: 1301.78 },
  { shared: 2048, paged: 1400.99, sharedPages: 998.78, twoPhase: 747.56 },
  { shared: 3072, paged: 1400.30, sharedPages: 828.98, twoPhase: 477.66 },
  { shared: 4096, paged: 1399.51, sharedPages: 663.84, twoPhase: 206.22 },
];

function SharedReadEvidence() {
  const [index, setIndex] = useState(attentionResults.length - 1);
  const row = attentionResults[index];
  const format = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " µs";
  return <figure className="kv-figure kv-evidence">
    <figcaption>块已命中，共享的 KV 还要读几遍？</figcaption>
    <p>ChunkAttention 在 A100 80 GB 上同时处理 32 条序列，每条输入固定为 4,096 个 token。切换共同前缀长度，观察共享物理页以及改变 GPU 读取方式各自带来的变化。</p>
    <div className="kv-study-options" role="group" aria-label="选择共同前缀长度">
      {attentionResults.map((result, i) => <button type="button" key={result.shared}
        aria-label={"共享 " + result.shared.toLocaleString("en-US") + " token"}
        aria-pressed={index === i} onClick={() => setIndex(i)}>{result.shared.toLocaleString("en-US")} token</button>)}
    </div>
    <table className="kv-study-kernel-table"><caption>单次注意力算子耗时，条长统一按 0–1,500 µs 绘制</caption>
      <thead><tr><th scope="col">读取方式</th><th scope="col">耗时</th></tr></thead>
      <tbody>
        <tr><th scope="row">原始 PagedAttention</th><td><Measure value={row.paged} maximum={1500} label={format(row.paged)} tone="muted" /></td></tr>
        <tr><th scope="row">共享物理页的 PagedAttention</th><td><Measure value={row.sharedPages} maximum={1500} label={format(row.sharedPages)} tone="secondary" /></td></tr>
        <tr><th scope="row">分开处理共享与私有部分的 ChunkAttention</th><td><Measure value={row.twoPhase} maximum={1500} label={format(row.twoPhase)} /></td></tr>
      </tbody>
    </table>
    <p aria-live="polite">{row.shared === 0
      ? "共同前缀长度为零时，前两行耗时接近。每条序列都需要访问自己的 KV，共用物理页的机会随之消失。"
      : "共同前缀越长，更多查询能利用同一组物理页。第三种实现进一步按共享范围组织计算，减少对公共 KV 的重复读取。"}
    </p>
    <p className="kv-study-source">这里测的是并发请求的 GPU 读取。vLLM #66176 则在请求接纳时测 CPU 查找连续块的开销，两项计时位于不同阶段。<CardSource problem="q1" card="paper-chunkattention">ChunkAttention 表 3</CardSource> · <CardSource problem="q1" card="pr-66176">vLLM #66176</CardSource></p>
  </figure>;
}

function CheckpointEvidence() {
  return <figure className="kv-figure kv-evidence">
    <figcaption>在第 7,680 个 token 保存状态，要拆几次模型前向？</figcaption>
    <p>vLLM #52789 用 8,000 个输入 token 说明 Kimi-K3 的检查点写入路径。两种实现都在相同位置保存循环状态，差别在于哪些层要随检查点拆开执行。</p>
    <div className="kv-forward-paths">
      <div className="kv-forward-row">
        <h4>改动前 <small>两次整模型前向</small></h4>
        <div className="kv-forward-chain"><b>前向 · 7,680 token</b><span className="kv-checkpoint">保存状态</span><b>前向 · 320 token</b></div>
      </div>
      <div className="kv-forward-row">
        <h4>改动后 <small>一次整模型前向</small></h4>
        <div className="kv-forward-enclosure">
          <strong>前向 · 8,000 token</strong>
          <div className="kv-forward-chain"><b>FlashKDA · 7,680</b><span className="kv-checkpoint">保存状态</span><b>FlashKDA · 320</b></div>
        </div>
      </div>
    </div>
    <p>第二行只在处理循环状态的 FlashKDA 内部分段，其余层随一次模型调用执行。作者在 TP8、8K 输入、1K 输出、并发 4 的基准中测得 TTFT 从 1,450.94 降至 1,080.78 ms。</p>
    <p className="kv-study-source">上图按调用顺序绘制，框宽不代表时间。Marconi 另从缓存管理角度考察哪些边界值得保存，报告的是 token 命中率。<CardSource problem="q2" card="pr-52789">vLLM #52789</CardSource> · <CardSource problem="q2" card="paper-marconi">Marconi 图 7</CardSource></p>
  </figure>;
}

function RetentionEvidence() {
  return <figure className="kv-figure kv-evidence">
    <figcaption>同样的 8 GiB 主机缓存，换一个淘汰对象会怎样？</figcaption>
    <p>在 RAGCache 的知识树中，从根走到一个文档节点的路径，确定了该文档在输入中所见的前文。若后续请求再次命中这条路径，保住重建代价高的节点可以少算更多前缀。作者固定缓存容量、检索段数（top-2）和到达率（0.8 请求/秒），更换淘汰策略。</p>
    <table className="kv-study-comparison"><caption>RAGCache 表 2 · 平均首 token 延迟，条长共用 0–4 秒尺度</caption>
      <thead><tr><th scope="col">检索负载</th><th scope="col">LRU</th><th scope="col">PGDSF</th></tr></thead>
      <tbody>{[{ dataset: "MMLU", lru: 1.78, pgdsf: 1.38 }, { dataset: "Natural Questions", lru: 3.41, pgdsf: 2.85 }].map(row =>
        <tr key={row.dataset}><th scope="row">{row.dataset}</th>
          <td><Measure value={row.lru} maximum={4} label={row.lru + " s"} tone="muted" /></td>
          <td><Measure value={row.pgdsf} maximum={4} label={row.pgdsf + " s"} /></td>
        </tr>)}</tbody>
    </table>
    <p>LRU 根据最近访问时间选择牺牲项，PGDSF 同时考虑前缀的重算成本、大小、频率与访问新近度。两项负载的平均 TTFT 都下降。要解释是哪些请求得益，还需查看各请求被驱逐的文档以及重算的前缀长度。</p>
    <p className="kv-study-source">vLLM #69626 在多轮轨迹上保留最近检查点，用重算 token 数比较回收策略；这项回放没有测量线上 TTFT。<CardSource problem="q3" card="paper-ragcache">RAGCache 表 2</CardSource> · <CardSource problem="q3" card="pr-69626">vLLM #69626</CardSource></p>
  </figure>;
}

function RoutingEvidence() {
  return <figure className="kv-figure kv-evidence">
    <figcaption>仍是这 1,192 个请求，为什么要分并发看路由收益？</figcaption>
    <p>router #371 用四张 H20、四个副本回放相同的请求内容。新增策略 kv_aware 把块驻留位置、在途 prefill 工作量和活跃请求数用于副本评分，与原有的 cache_aware 比较。</p>
    <table className="kv-study-comparison"><caption>PR 作者单轮回放 · p95 首 token 延迟，条长共用 0–4,000 ms 尺度</caption>
      <thead><tr><th scope="col">并发</th><th scope="col"><code>cache_aware</code></th><th scope="col"><code>kv_aware</code></th></tr></thead>
      <tbody>{[{ concurrency: 4, baseline: 2721, observed: 2140 }, { concurrency: 8, baseline: 2868, observed: 3452 }].map(row =>
        <tr key={row.concurrency}><th scope="row">{row.concurrency}</th>
          <td><Measure value={row.baseline} maximum={4000} label={row.baseline.toLocaleString("en-US") + " ms"} tone="muted" /></td>
          <td><Measure value={row.observed} maximum={4000} label={row.observed.toLocaleString("en-US") + " ms"} /></td>
        </tr>)}</tbody>
    </table>
    <p>并发 4 时，新策略将 p95 缩短了 581 ms；并发 8 时却延长了 584 ms。Preble 提供了一种解释路由选择的模型，把已有工作量、潜在驱逐代价和剩余 prefill 一起计价。要归因这次反转，还需在同一请求上对齐路由时的估计、到达副本时的命中和实际排队时间。</p>
    <p className="kv-study-source"><CardSource problem="q4" card="pr-371">vLLM Router #371</CardSource> · <CardSource problem="q4" card="paper-preble">Preble §3.2 与算法 1</CardSource></p>
  </figure>;
}

const mooncake = "https://www.usenix.org/system/files/fast25-qin.pdf#page=13";
const cacheCraft = "https://arxiv.org/html/2502.15734v1#S5.SS4.SSS1";

function NetworkEvidence() {
  return <figure className="kv-figure kv-evidence">
    <figcaption>同一合成负载下，跨节点传输需要多久？</figcaption>
    <p>Mooncake 图 13 沿用 §5.2.1 的合成负载，模拟集群总通信带宽从 24 到 400 Gbps 的变化。图 13(b) 记录跨节点传输，图 13(a) 记录平均首 token 延迟。下表为两个端点的估读值。</p>
    <table className="kv-study-comparison"><caption>耗时，单位为秒；条长共用 0–6 秒尺度</caption>
      <thead><tr><th scope="col">带宽</th><th scope="col">实际传输</th><th scope="col">请求 TTFT</th></tr></thead>
      <tbody>{[{ bw: 24, transfer: 3.7, ttft: 5.1 }, { bw: 400, transfer: 0.1, ttft: 1.3 }].map(row =>
        <tr key={row.bw}><th scope="row">{row.bw} Gbps</th>{[row.transfer, row.ttft].map((time, i) =>
          <td key={i}><strong>≈ {time.toFixed(1)} s</strong><span className={"kv-time-track kv-series-" + i} aria-hidden="true"><i style={{ width: (time / 6 * 100) + "%" }} /></span></td>)}</tr>)}</tbody>
    </table>
    <p>图 13(a) 中，纯重算基线约为 2.6 秒。作者另报告，总带宽超过 100 Gbps 时，这组负载的平均 TTFT 低于 2 秒。这个观察值不能直接当作回载与重算的分界点。传输可能与计算重叠，只有计算已准备好、所需 KV 仍未就绪的部分才会增加等待。两列不能相加，也不能相除来推算等待占比。</p>
    <p className="kv-study-source">另一个独立实验传输 40 GB 数据，传输并发 64。在 4×200 和 8×400 Gbps 网卡上分别达到 87 和 190 GB/s。该微基准描述引擎带宽。<a href={mooncake}>原文图 12–14</a> · <CardSource problem="q5" card="paper-mooncake">Mooncake 论文卡</CardSource></p>
  </figure>;
}

function FragmentEvidence() {
  return <figure className="kv-figure kv-evidence">
    <figcaption>怎样同时衡量重算量、答案质量和首 token 时间？</figcaption>
    <p>Cache-Craft 在生产手册问答 Sys-X 上使用 LLaMA-3-8B、单张 A100 80 GB，每次检索五段。作者在 §5.4.1 同时报告以下三项汇总结果。</p>
    <div className="kv-metrics">
      <div><span>平均重算比例</span><strong>39%</strong><small>重算 token 占比</small></div>
      <div><span>答案质量</span><strong>90%</strong><small>以完整重算的回答为参照，按 ROUGE-L F1 衡量</small></div>
      <div><span>首 token 加速</span><strong>约 2.5×</strong><small>相对精确前缀缓存</small></div>
    </div>
    <p>三项指标用不同的基准。39% 的重算比例不能推出 61% 的精确前缀命中率。90% 表示相对生成质量，不能解读为答对 90% 的问题。<a href={cacheCraft}>原文 §5.4.1 与图 23(a)</a> · <a href="https://arxiv.org/html/2502.15734v1#S5.SS1.SSS3">质量定义</a> · <CardSource problem="q6" card="paper-cache-craft">Cache-Craft 论文卡</CardSource></p>
    <table className="kv-study-comparison"><caption>CacheBlend 图 12 · Yi-34B、2WikiMQA，按图估读均值</caption>
      <thead><tr><th scope="col">处理方式</th><th scope="col">问答任务 F1<br /><small>0–1，越高越好</small></th><th scope="col">平均 TTFT<br /><small>0–2.5 s，越低越好</small></th></tr></thead>
      <tbody>{[
        { method: "完整重算", score: 0.33, seconds: 2.2 }, { method: "精确前缀", score: 0.33, seconds: 1.9 },
        { method: "直接复用片段", score: 0.15, seconds: 0.2 }, { method: "选择性修复", score: 0.32, seconds: 0.6 },
      ].map(({ method, score, seconds }) => <tr key={method}><th scope="row">{method}</th>
        <td><Measure value={score} maximum={1} label={"≈ " + score} /></td>
        <td><Measure value={seconds} maximum={2.5} label={"≈ " + seconds + " s"} tone="secondary" /></td>
      </tr>)}</tbody>
    </table>
    <p>这里用问答任务的参考答案计算 F1。在同一子图中，直接复用最快，选择性修复则让 F1 接近完整重算。两篇论文的质量指标使用不同的参考文本，不能直接比较数值。</p>
    <p><strong>作者汇总与图上估读有差异。</strong>图 12 的图注报告相对完整重算加速 2.2–3.3 倍。上表按单个分面估读，约 2.2 秒除以约 0.6 秒得到约 3.7 倍。缺少逐点原始数据，这个估算不能替代作者的汇总。</p>
    <p className="kv-study-source">图 16 单独改变重算比例，纵轴为质量。它没有给出与图 12 逐点对应的 TTFT。<a href="https://www.microsoft.com/en-us/research/wp-content/uploads/2024/09/eurosys25-final999.pdf#page=10">图 12</a> · <a href="https://www.microsoft.com/en-us/research/wp-content/uploads/2024/09/eurosys25-final999.pdf#page=12">图 16</a> · <CardSource problem="q6" card="paper-cacheblend">CacheBlend 论文卡</CardSource></p>
    <p><strong>质量测试要先确认复用真的发生。</strong> <a href="https://github.com/LMCache/LMCache/pull/6420">LMCache #6420（开放）</a> 复核了两组旧记录。查找虽已命中，实际写入目标槽位的 token 数却为零，两组结果均从 PASS 改判为 INVALID。验证时应同时记录实际传输、逐层重算量和回退次数。</p>
  </figure>;
}

export function KvQuestionEvidence({ problemId }: { problemId: string }) {
  if (problemId === "q1") return <SharedReadEvidence />;
  if (problemId === "q2") return <CheckpointEvidence />;
  if (problemId === "q3") return <RetentionEvidence />;
  if (problemId === "q4") return <RoutingEvidence />;
  if (problemId === "q5") return <><OverlapExample /><NetworkEvidence /></>;
  if (problemId === "q6") return <FragmentEvidence />;
  return null;
}
