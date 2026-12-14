import { useState } from "react";

const queries = [[0, 1], [Math.SQRT2, 0], [1, 1]];
const tokens = ["保修", "多久", "？"];

export default function KvAttentionFigure() {
  const [position, setPosition] = useState(1);
  const [allVisible, setAllVisible] = useState(false);
  const [changeKey, setChangeKey] = useState(false);
  const [changeValue, setChangeValue] = useState(false);

  const keys = [[0, 0], [changeKey ? 2 : 1, 0], [1, 1]];
  const values = [[2, 0], [0, changeValue ? 8 : 4], [6, 6]];
  const query = queries[position];
  const scores = keys.map(([x, y], j) => j > position && !allVisible
    ? -Infinity : (query[0] * x + query[1] * y) / Math.SQRT2);
  const max = Math.max(...scores);
  const factors = scores.map(score => Math.exp(score - max));
  const sum = factors.reduce((a, b) => a + b, 0);
  const weights = factors.map(factor => factor / sum);
  const output = [0, 1].map(d =>
    values.reduce((result, value, j) => result + weights[j] * value[d], 0).toFixed(3));
  const masked = !allVisible && position < tokens.length - 1;

  return <figure className="kv-trace kv-attention" aria-labelledby="kv-attention-title">
    <figcaption id="kv-attention-title">选一个位置，看它能读到哪些信息</figcaption>
    <div className="kv-attention-grid" role="group" aria-label="切换查询位置">
      <span>查询 Q</span>
      {tokens.map((token, i) => <button type="button" key={token} aria-pressed={i === position}
        onClick={() => setPosition(i)}>{token}</button>)}
    </div>
    <div className="kv-attention-grid">
      <span>键 K</span>
      {keys.map((key, i) => <code key={i} className={weights[i] === 0 ? "is-masked" : ""}>({key.join(", ")})</code>)}
      <span>得分</span>
      {scores.map((score, i) => <code key={i} className={weights[i] === 0 ? "is-masked" : ""}>
        {Number.isFinite(score) ? Number(score.toFixed(2)) : "遮住"}</code>)}
      <span>权重</span>
      {weights.map((weight, i) => <strong key={i} className={weight === 0 ? "is-masked" : ""}>
        {(weight * 100).toFixed(1)}%<i aria-hidden="true" style={{ width: weight * 100 + "%" }} />
      </strong>)}
      <span>值 V</span>
      {values.map((value, i) => <code key={i} className={weights[i] === 0 ? "is-masked" : ""}>({value.join(", ")})</code>)}
    </div>
    <div className="kv-attention-result" aria-live="polite">
      <strong>「{tokens[position]}」的输出</strong><code>({output.join(", ")})</code>
      <span>{allVisible ? "对照模式解除遮罩，允许读取全部三列。正常生成时不能提前读取未来位置。"
        : masked ? "右边的位置还不可见，权重为零。其余各列的 V 按上方权重相加。"
        : "最后一个位置能读取全部三列。每一列的权重决定它的 V 对输出的贡献。"}</span>
    </div>
    <details className="kv-deeper">
      <summary>动手改 K 和 V，分别会改变什么？</summary>
      <p>先选「多久」。只改变它的 K，会重新分配整行权重。只改变它的 V，权重保持不变，输出随之改变。</p>
      <div className="kv-attention-options">
        <label><input type="checkbox" checked={changeKey} onChange={e => setChangeKey(e.target.checked)} /> 把「多久」的 K 改成 (2, 0)</label>
        <label><input type="checkbox" checked={changeValue} onChange={e => setChangeValue(e.target.checked)} /> 把「多久」的 V 改成 (0, 8)</label>
        <label><input type="checkbox" checked={allVisible} onChange={e => setAllVisible(e.target.checked)} /> 解除因果遮罩做对照</label>
      </div>
      <p>本行 Q = ({position === 1 ? "√2, 0" : query.join(", ")})。可见列的得分为 Q 与 K 的点积除以 √2。用 softmax 把每个得分的指数除以所有可见列指数之和，得到的权重合计为 1。表中数值经四舍五入。</p>
    </details>
    <small>单层、单个注意力头的教学数据，向量取二维。图中输出还需经过后续计算才能用来预测文字。</small>
  </figure>;
}
