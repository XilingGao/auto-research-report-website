import { useState } from "react";
import type { CSSProperties } from "react";

export function RecoveryFigure() {
  const [saveAtEnd, setSaveAtEnd] = useState(false);
  const resume = saveAtEnd ? 80 : 64;
  return <figure className="kv-figure kv-guide-plot">
    <figcaption>同一段前缀，两种不同的状态</figcaption>
    <p>输入共 100 个 token，前 80 个与上一请求相同。注意力层保留了这 80 个位置的 KV；循环层起初只在 32、64 处留有快照。</p>
    <div className="kv-checkpoint-plot" style={{ "--kv-resume": resume + "%" } as CSSProperties}>
      <div className="kv-axis-row"><span>token 位置</span><div className="kv-position-axis" aria-hidden="true">
        {[0, 32, 64, 80, 100].map(n => <span key={n} style={{ left: n + "%" }}>{n}</span>)}
      </div></div>
      <div className="kv-axis-row"><strong>注意力 KV</strong><div className="kv-state-track" aria-label="前 80 个 token 的 KV 驻留"><i className="kv-resident-region" /></div></div>
      <div className="kv-axis-row"><strong>循环快照</strong><div className="kv-state-track kv-snapshots" aria-label={saveAtEnd ? "位置 32、64、80 有快照" : "位置 32、64 有快照"}>
        {(saveAtEnd ? [32, 64, 80] : [32, 64]).map(n => <i key={n} style={{ left: n + "%" }} />)}
      </div></div>
      <div className="kv-axis-row"><strong>后续请求</strong><div className="kv-state-track kv-resume-track"><i className="kv-skipped-region" /><i className="kv-replay-region" /><i className="kv-new-region" /></div></div>
    </div>
    <div className="kv-plot-key"><span><i className="kv-skipped-region" />跳过前缀</span><span><i className="kv-replay-region" />重算相同输入</span><span><i className="kv-new-region" />计算新输入</span></div>
    <button type="button" className="kv-checkpoint-button" aria-pressed={saveAtEnd} onClick={() => setSaveAtEnd(!saveAtEnd)}>在位置 80 加存快照</button>
    <p className="kv-plot-result" aria-live="polite"><strong>共同恢复位置 {resume}。</strong>{saveAtEnd
      ? "前 80 个 token 均可跳过，仅计算后续 20 个新 token。多保留一份快照要占用额外空间。"
      : "从位置 64 的状态续算，还需处理 36 个 token，其中 16 个已经见过，20 个是新输入。"}</p>
    <small>教学示意。假设相关层的状态均与该前缀相容，引擎按共同边界恢复整段前向。快照密度与实际收益随模型和请求分布变化。</small>
  </figure>;
}

export function CausalFigure() {
  const [longer, setLonger] = useState(false);
  const start = longer ? 8 : 6;
  return <figure className="kv-figure kv-guide-plot">
    <figcaption>读到手册 C 时，它前面是哪份条款？</figcaption>
    <div className="kv-route-options" role="group" aria-label="选择替换片段的长度">
      <button type="button" aria-pressed={!longer} onClick={() => setLonger(false)}>等长替换</button>
      <button type="button" aria-pressed={longer} onClick={() => setLonger(true)}>D 比 B 长 2 个 token</button>
    </div>
    <div className="kv-context-row"><span>位置</span><div className="kv-piece-axis" aria-hidden="true">{Array.from({ length: 10 }, (_, n) => <small key={n}>{n + 1}</small>)}</div></div>
    {["旧请求", "新请求"].map((name, i) => <div className="kv-context-row" key={name}>
      <strong>{name}</strong><div className="kv-piece-axis">
        <span className="kv-piece-common">A</span><span className={i ? "kv-piece-changed" : "kv-piece-old"} style={{ gridColumn: "span " + (i && longer ? 5 : 3) }}>{i ? "D" : "B"}</span><span className="kv-piece-target">C</span>
      </div>
    </div>)}
    <p className="kv-plot-result" aria-live="polite"><strong>{longer ? "前文和位置都变了。" : "位置相同，前文已经改变。"}</strong>
      旧 C 从位置 6 开始，前文是 A+B；新 C 从位置 {start} 开始，前文是 A+D。
      {longer ? "处理位置偏移后，仍需考虑不同前文对 C 的影响。" : "即使位置编码相同，C 在较深层的表示也可能改变。"}
    </p>
    <small>A 为共同指令，B、D 为不同地区的条款，C 为手册。每列代表一个 token。此处将手册缩成三个 token，假设模型使用稠密因果注意力。</small>
  </figure>;
}
