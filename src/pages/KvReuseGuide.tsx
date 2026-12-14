import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, BookOpen } from "lucide-react";
import { KV_PATH } from "./kv-reuse";
import KvAttentionFigure from "./KvAttentionFigure";
import "./kv-reuse.css";

const steps = [
  { id: "kv-guide-input", label: "注意力怎样读取信息" },
  { id: "kv-guide-decode", label: "一次回答中的缓存" },
  { id: "kv-guide-share", label: "跨请求复用" },
  { id: "kv-guide-prefix", label: "分块与首 token 延迟" },
];

const exampleTokens = ["保修", "多久", "？", "两", "年", "。"];
const decodeSteps = ["读入提问", "处理「两」", "处理「年」"];

function DecodeTrace() {
  const [step, setStep] = useState(0);
  const processed = 3 + step;
  const alreadyCached = step === 0 ? 0 : processed - 1;
  return <figure className="kv-trace" aria-labelledby="kv-trace-title">
    <figcaption id="kv-trace-title">跟着「保修多久？」走一遍</figcaption>
    <div className="kv-route-options" role="group" aria-label="选择推理步骤">
      {decodeSteps.map((label, index) => <button type="button" key={label} aria-pressed={step === index}
        onClick={() => setStep(index)}>{label}</button>)}
    </div>
    <div aria-live="polite">
      <div className="kv-trace-label">{step ? "解码 · 第 " + step + " 步" : "预填充"}　每层已有 {alreadyCached} 个位置，本步写入 {processed - alreadyCached} 个</div>
      <div className="kv-trace-cells">{exampleTokens.slice(0, -1).map((token, index) =>
        index < processed ? <div className={index < alreadyCached ? "kv-trace-old" : "kv-trace-new"} key={token}>
          <b>{token}</b><small>{index < alreadyCached ? "已有 K/V" : "写入 K/V"}</small>
        </div> : <div className="kv-trace-empty" key={token}>空槽</div>)}</div>
      <div className="kv-layer-map" aria-hidden="true">
        {[1, 2, 3, 4].map(layer => <div key={layer}>
          <span>第 {layer} 层</span>
          {exampleTokens.slice(0, -1).map((token, index) =>
            <i key={token} className={index >= processed ? "" : index < alreadyCached ? "is-read" : "is-write"} />)}
        </div>)}
      </div>
      <div className="kv-prediction">
        <span>已生成 <b>{exampleTokens.slice(3, processed + 1).join("")}</b></span>
        <span>本步选出 <b>「{exampleTokens[processed]}」</b></span>
      </div>
      <p>{step === 0 ? "输入的三个位置都已写入缓存。模型根据最后一个位置的输出选出「两」，此时还没有「两」的 KV。"
        : <>「{exampleTokens[processed - 1]}」成为本步输入。它的 Q 读取之前 {alreadyCached} 个位置和自身的键值，各层只追加一个位置。{step === 2 ? "若在此结束，就不必再为句号计算 KV。" : "下一步才会为「年」生成 KV。"}</>}</p>
    </div>
    <small>示意分词与采样结果。四行代表四层独立的缓存，列表示 token 位置。</small>
  </figure>;
}

const manualModes = ["缓存已回收", "缓存仍在本机", "手册前换了条款"];

function SharedManual() {
  const [mode, setMode] = useState(1);
  const warm = mode === 1;
  return <figure className="kv-manual" aria-labelledby="kv-manual-title">
    <figcaption id="kv-manual-title"><BookOpen size={18} aria-hidden="true" /> 同一本手册，两次提问</figcaption>
    <div className="kv-route-options" role="group" aria-label="前一次请求的手册缓存">
      {manualModes.map((label, i) => <button key={label} type="button" aria-pressed={mode === i} onClick={() => setMode(i)}>{label}</button>)}
    </div>
    <div className="kv-request-line"><b>小林</b><span>{mode === 2 && "甲地条款 → "}计算手册 KV</span><span>保修多久？</span></div>
    <div className="kv-request-line"><b>小周</b><span className={warm ? "is-reused" : undefined}>{mode === 2 && "乙地条款 → "}{warm ? "读取已有 KV" : "重算手册 KV"}</span><span>几天内能退货？</span></div>
    <p aria-live="polite">{[
      "相同的开头原本可以复用，但原有 KV 已被释放。小周需要重新处理整份手册和自己的问题。",
      "小周跳过手册的预填充。处理退货问题时，新查询仍会读取手册的 KV，生成自己的回答。",
      "虽然手册的文字没变，手册中的位置却能看到不同的地区条款。旧 KV 仍在本机，也不能直接按相同前缀复用。",
    ][mode]}</p>
    <small>假设两人有权共享这段输入，使用相同模型和配置。手册末尾正好落在完整块的边界。</small>
  </figure>;
}

const tokens = Array.from("ABCDEFGHIJKL");
const blockSize = 4;
const blockCount = tokens.length / blockSize;

function PrefixExperiment() {
  const [common, setCommon] = useState(10);
  const [available, setAvailable] = useState(true);
  const [cost, setCost] = useState(0);
  const reused = available ? Math.floor(common / blockSize) * blockSize : 0;
  const repeated = common - reused;
  const suffix = tokens.length - common;
  const remaining = tokens.length - reused;
  return <>
    <figure className="kv-figure" aria-labelledby="kv-block-title">
      <figcaption id="kv-block-title">拖动分叉点，观察第二个请求</figcaption>
      <div className="kv-controls">
        <label>相同前缀长度 <output>{common}</output>
          <input aria-label="相同前缀长度" type="range" min="0" max={tokens.length - 1} value={common}
            onChange={event => setCommon(Number(event.target.value))} /></label>
        <label><input type="checkbox" checked={available} onChange={event => setAvailable(event.target.checked)} /> 旧块仍在显存</label>
        <button type="button" className="kv-reset" onClick={() => { setCommon(10); setAvailable(true); setCost(0); }}>恢复示例</button>
      </div>
      {["初次请求", "后续请求"].map((request, row) => <div className="kv-token-row" key={request}>
        <strong>{request}</strong>
        {Array.from({ length: blockCount }, (_, block) => {
          const start = block * blockSize;
          const hit = row === 1 && start + blockSize <= reused;
          return <div className={"kv-block" + (hit ? " kv-block-hit" : "")} key={block}>
            <code>{tokens.slice(start, start + blockSize).map((token, j) => {
              const i = start + j;
              if (!row || hit) return <span key={token}>{token}</span>;
              return i < common ? <span key={token} className="is-repeated">{token}</span>
                : <span key={token} className="is-suffix">{token.toLowerCase()}</span>;
            })}</code>
            <small>{hit ? "复用块 " + (block + 1) : row === 0 ? "物理块 " + (block + 1) : "新算块"}</small>
          </div>;
        })}
      </div>)}
      <div className="kv-block-counts">
        <span>整块跳过 <b>{reused}</b></span><span>相同但重算 <b>{repeated}</b></span><span>新输入 <b>{suffix}</b></span>
      </div>
      <p aria-live="polite">共有 {common} 个相同 token，实际复用 {reused} 个，仍需计算 {remaining} 个。
        {!available ? "旧块已经回收，所有位置都要重新处理。"
          : repeated ? <>其中 {repeated} 个旧位置与新输入在同一个块里，必须一起计算。</>
          : common === 0 ? "第一个位置就已分叉。" : "分叉点正好在块边界，所有相同位置都能跳过。"}</p>
      <small>大小写表示不同 token。假设每块 4 个位置，只复用从头连续、完整且可用的块，并至少留一个新 token。</small>
    </figure>
    <h3>这次能早多久看到回答？</h3>
    <p>从发出请求到看到首个 token 的时间叫首 token 延迟（TTFT）。上图每多复用一个块，就少处理 4 个输入位置。下面的时间轴跟随分叉点和显存状态一起变化。</p>
    <LatencyExample reused={reused} cost={cost} onCostChange={setCost} />
  </>;
}

function LatencyExample({ reused, cost, onCostChange }: {
  reused: number;
  cost: number;
  onCostChange: (ms: number) => void;
}) {
  const prefill = tokens.length * 5;
  const decode = 40;
  const lookup = reused > 0 ? cost : 0;
  const saved = reused * 5 - lookup;
  const scale = Math.max(prefill, prefill - saved) + decode;
  const width = (ms: number) => (ms / scale * 100) + "%";
  return <figure className="kv-figure kv-latency" aria-labelledby="kv-latency-title">
    <figcaption id="kv-latency-title">同一个请求，从收到输入到回答结束</figcaption>
    <div className="kv-route-options" role="group" aria-label="命中后查找与取回耗时">
      {[0, 10, 60].map(ms => <button type="button" key={ms} aria-pressed={cost === ms}
        onClick={() => onCostChange(ms)}>{ms === 0 ? "忽略取回开销" : "取回用 " + ms + " ms"}</button>)}
    </div>
    <div className="kv-latency-key" aria-hidden="true"><span>取回 KV</span><span>处理输入</span><span>后续生成</span></div>
    <div aria-live="polite">
      {[{ label: "全部重算", load: 0, compute: prefill }, { label: "本次请求", load: lookup, compute: (tokens.length - reused) * 5 }].map(({ label, load, compute }) =>
        <div className="kv-latency-row" key={label}><b>{label}</b>
          <div><div className="kv-latency-track" aria-hidden="true">
            <i className="kv-latency-prefix" style={{ width: width(load) }} /><i className="kv-latency-suffix" style={{ width: width(compute) }} />
            <i className="kv-latency-decode" style={{ width: width(decode) }} />
          </div><span>首 token {load + compute} ms · 回答结束 {load + compute + decode} ms</span></div>
        </div>)}
      <p>{reused === 0 ? "没有可复用的完整块，两条路径都需要处理全部输入，也无需取回 KV。"
        : <>跳过 {reused} 个位置节省 {reused * 5} ms，取回花费 {lookup} ms。<strong>首 token {saved === 0 ? "同时到达" : (saved > 0 ? "提前 " : "推迟 ") + Math.abs(saved) + " ms"}。</strong></>}</p>
    </div>
    <small>教学估算，每个输入位置按 5 ms 计，含首个 token 的选取。两组后续生成均用 40 ms，使用同一刻度。假设没有排队和传输重叠，真实耗时还取决于并行度与输入长度。</small>
  </figure>;
}

export default function KvReuseGuide() {
  return <article className="kv-guide">
    <nav className="kv-steps" aria-label="核心原理阅读步骤">
      {steps.map(({ id, label }, i) => <button type="button" key={id} onClick={() => {
        const section = document.getElementById(id);
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ block: "start" });
      }}><span>0{i + 1}</span>{label}</button>)}
    </nav>
    <section id="kv-guide-input" className="kv-opening" tabIndex={-1} aria-labelledby="kv-how-title">
      <div className="kv-opening-copy">
        <h2 id="kv-how-title">模型回答时，<br />哪些计算可以省下来？</h2>
        <p>问模型「保修多久？」，它可能先答「两」，再接一个「年」。生成「年」时，模型仍要参考原来的提问。<b>KV 复用让模型保留之前算好的键和值，下一次直接读取。</b></p>
        <p>先把提问拆成「保修」「多久」「？」三个 token。token 是模型处理文字的单位，实际切分由分词器决定。每层注意力都把当前位置的表示转换成三组向量。</p>
        <dl className="kv-terms">
          <div><dt>Q</dt><dd><b>查询</b>　当前位置要找什么信息？</dd></div>
          <div><dt>K</dt><dd><b>键</b>　与 Q 匹配，决定每个位置的权重。</dd></div>
          <div><dt>V</dt><dd><b>值</b>　按各自权重相加，得到这次查询的输出。</dd></div>
        </dl>
      </div>
      <KvAttentionFigure />
      <p className="kv-opening-end"><strong>为什么通常只存 K 和 V？</strong>每个位置的 Q 只负责这一次查询。下一个位置会产生自己的 Q，重新给历史位置分配权重，但仍然需要各层原来的 K 和 V。把这些键和值按位置保存下来，就得到 <strong>KV Cache</strong>。</p>
    </section>

    <section className="kv-chapter kv-share-principle" id="kv-guide-decode" tabIndex={-1} aria-labelledby="kv-decode-title">
      <div>
        <h2 id="kv-decode-title">模型已经答出「两」，缓存里也有「两」了吗？</h2>
        <p><strong>预填充（Prefill）</strong>集中处理提问。三个输入位置可以并行计算，每个位置只能读取自己和左边的信息。最后一个位置的结果经过后续层与输出层，给出下一个 token 的概率分布。</p>
        <p>模型从中选出「两」。这时读者已经能看到它，缓存里却还只有三个输入位置。</p>
        <p><strong>解码（Decode）</strong>把「两」作为新输入。每层计算它的 Q、K、V，读取已有 KV 并追加新 KV。完成所有层的计算后，模型再选出「年」。历史位置无需重新计算，但新查询仍需读取它们。</p>
      </div>
      <DecodeTrace />
    </section>

    <section className="kv-chapter kv-share-principle" id="kv-guide-share" tabIndex={-1} aria-labelledby="kv-share-title">
      <div><h2 id="kv-share-title">换一个人提问，手册还要重读吗？</h2>
        <p>小林和小周的请求都从同一份手册开始，末尾才各自提问。因为因果注意力只看当前位置及其左侧，手册里的任何位置都看不到后面的提问。问题变了，手册的 KV 仍然可用。</p>
        <p>从开头连续相同的一段 token 叫<strong>共同前缀</strong>。模型权重、位置、附加输入和推理配置一致，且服务允许共享时，后来的请求可以沿用前缀的 KV。这就是<strong>跨请求的精确前缀复用</strong>。</p>
        <p>切换「手册前换了条款」，看看为什么相同文字出现在中间就可能需要重算。</p>
      </div>
      <SharedManual />
    </section>

    <section className="kv-chapter" id="kv-guide-prefix" tabIndex={-1} aria-labelledby="kv-prefix-title">
      <h2 id="kv-prefix-title">开头 10 个 token 相同，为什么只跳过 8 个？</h2>
      <p>服务可以把连续几个位置的键和值放在同一块显存里。图中用字母代替手册与提问中的 token，每 4 个组成一块。若系统只共享完整块，后续请求可以直接引用前两块的物理存储。第三块里只要有一个位置不同，整块就要重算。</p>
      <PrefixExperiment />
      <p className="kv-further">原理参考　<a href="https://arxiv.org/abs/1706.03762">缩放点积注意力</a> · <a href="https://huggingface.co/docs/transformers/main/cache_explanation">KV Cache 的读写</a> · <a href="https://docs.vllm.ai/en/stable/design/prefix_caching/">vLLM 的完整块匹配</a></p>
    </section>
    <footer className="kv-guide-footer"><p><strong>复用省下的是重复处理前缀的工作。</strong>新问题仍要读取手册，回答仍需逐步生成。接下来看看真实系统怎样判断哪些 KV 可以共享，以及怎样验证复用确实缩短了等待。</p>
      <Link className="kv-enter" to={KV_PATH + "?view=analysis"}>进入专题剖析 <ArrowRight size={16} aria-hidden="true" /></Link>
    </footer>
  </article>;
}
