import { Link } from "react-router-dom";
import { analysisLink } from "./kv-quantization-data";
import { errorModes, guideLink, type ChangeSelection, type ErrorMode } from "./kv-experiments";
import KvShareLink from "./KvShareLink";

// Two scalar keys and values. A fixed calibration range keeps the two switches independent.
const positions = ["开头", "结尾"];
const restore = (value: number) => Math.round(value * 7 / 8) * 8 / 7;
export function attentionExample(mode: ErrorMode) {
  const keys = [0.3, 0.5].map(x => mode === "k" || mode === "both" ? restore(x) : x);
  const values = [0.2, 8].map(x => mode === "v" || mode === "both" ? restore(x) : x);
  const scores = keys.map(k => Math.exp(5 * k));
  const weights = scores.map(score => score / (scores[0] + scores[1]));
  const output = weights[0] * values[0] + weights[1] * values[1];
  return { keys, values, weights, output };
}

const original = attentionExample("original").output;
const explanations = {
  original: "结尾的 K 更匹配当前查询，汇总时结尾的 V 占比更大。",
  k: "两个 K 都读回 0，原先更受关注的结尾只占一半。两处 V 都没变。",
  v: "两处的权重都没变。开头的 V 从 0.2 变成 0，少贡献了一点信息。",
  both: "两处各占一半，开头的 V 又变成了 0。加权结果是 0 和 8 的平均值。",
};

export default function KvAttentionError({ mode, change }: { mode: ErrorMode; change: ChangeSelection }) {
  const { keys, weights, values, output } = attentionExample(mode);
  return <figure className="kv-quant-figure kv-error" id="kv-error" tabIndex={-1}>
    <figcaption>一个小数被舍入，模型会更关注哪一段？</figcaption>
    <p>把长文简化成开头和结尾两个位置。K 决定各看多少，V 是每处提供的信息。保持查询不变，切换下方选项，看看哪一步先发生变化。</p>
    <div className="kv-size-presets" role="group" aria-label="选择量化对象">
      {(Object.keys(errorModes) as ErrorMode[]).map(key => <button key={key} type="button"
        aria-pressed={mode === key} onClick={() => change({ mode: key }, "kv-error")}>{errorModes[key]}</button>)}
    </div>
    <table aria-label="两个位置的注意力权重与贡献">
      <thead><tr><th scope="col">位置</th><th scope="col">K</th><th scope="col">注意力权重</th><th scope="col">V</th><th scope="col">权重 × V</th></tr></thead>
      <tbody>{positions.map((label, i) => <tr key={label}>
        <th scope="row">{label}</th><td>{keys[i]}</td>
        <td><div className="kv-weight">
          <span className="kv-size-track" aria-hidden="true"><i style={{ width: weights[i] * 100 + "%" }} /></span>
          {(weights[i] * 100).toFixed(1)}%
        </div></td>
        <td>{values[i]}</td><td>{(values[i] * weights[i]).toFixed(3)}</td>
      </tr>)}</tbody>
    </table>
    <div className="kv-error-result" role="status">
      <strong>加权结果 {output.toFixed(3)}</strong>
      <span>原值 {original.toFixed(3)} · 绝对误差 {Math.abs(output - original).toFixed(3)}</span>
      <p>{explanations[mode]}</p>
    </div>
    <details className="kv-attention-details">
      <summary>用这四个数复算一遍</summary>
      <p>独立的教学例子，只算一个注意力头的一个维度。固定 Q = 5，K 为 0.3 和 0.5，V 为 0.2 和 8。两组都用预先选好的 4 位刻度，间距固定为 8/7，与上方滑块无关。</p>
      <p>先将选中的数舍入到最近刻度。每个位置的权重等于 exp(5 × K) 除以两处该值的和，这一步叫 softmax。用权重乘 V 后相加，中途不舍入。这里算到注意力输出为止，最终生成的词还取决于后续网络。</p>
    </details>
    <div className="kv-guide-links">
      <Link to={analysisLink("model-quality")}>量化后还答得对吗？</Link>
      <KvShareLink to={guideLink({ mode }, "kv-error")} label="复制演示链接" />
    </div>
  </figure>;
}
