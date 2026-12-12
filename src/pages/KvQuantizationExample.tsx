import { useState } from "react";

const codes = [0, 1, 2, 3, 4, 5, 6, 7];

export default function KvQuantizationExample() {
  const [largest, setLargest] = useState(8);
  const [split, setSplit] = useState(false);
  const values = [0.2, 0.3, 0.5, largest];
  const rows = values.map((value, index) => {
    const maximum = split && index < 2 ? values[1] : largest;
    const step = maximum / 7;
    // The slider uses tenths. Form the ratio in integers so exact ties round up.
    const code = Math.round((value * 10 * 7) / (maximum * 10));
    const restored = code * step;
    return { value, step, code, restored, error: Math.abs(restored - value) };
  });
  const target = rows[1];

  return <figure className="kv-quant-figure kv-rounding">
    <figcaption>旁边的大数会怎样影响 0.3？</figcaption>
    <p>这是一个简化的 4 位对称整数量化示例。编号从 −7 到 7，图中只用非负值。拖动滑块改变第四个数，或者切换分组，看看 0.3 最接近哪个刻度。</p>
    <div className="kv-rounding-controls">
      <label className="kv-size-control">
        <span>第四个数 <strong>{largest.toFixed(1)}</strong></span>
        <input type="range" min="0.5" max="8" step="0.1" value={largest} aria-label="第四个数"
          onChange={event => setLargest(Number(event.target.value))} />
      </label>
      <div className="kv-size-presets" role="group" aria-label="共享刻度的范围">
        <button type="button" aria-pressed={!split} onClick={() => setSplit(false)}>四个数一组</button>
        <button type="button" aria-pressed={split} onClick={() => setSplit(true)}>每两个数一组</button>
      </div>
    </div>
    <div className="kv-quant-reading">
      <div className="kv-ruler-panel">
        <strong>0.3 所在组的刻度</strong>
        <div className="kv-ruler" aria-hidden="true">
          <span className="kv-ruler-value" style={{ left: `${target.value / (7 * target.step) * 100}%` }}>0.3</span>
          {codes.map(code => <span className="kv-ruler-tick" key={code} data-nearest={code === target.code}>
            {code}
          </span>)}
        </div>
        <p role="status">每格约 {target.step.toFixed(3)}。0.3 编码为 <strong>{target.code}</strong>，读回 <strong>{target.restored.toFixed(3)}</strong>，误差为 {target.error.toFixed(3)}。</p>
      </div>
      <table className="kv-rounding-table">
        <caption>四个数的写入与读回</caption>
        <thead><tr><th scope="col">原值</th><th scope="col">间距</th><th scope="col">编号</th><th scope="col">读回</th><th scope="col">绝对误差</th></tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index} data-focus={index === 1} data-new-group={split && index === 2}>
          <th scope="row">{row.value.toFixed(1)}</th>
          <td>{row.step.toFixed(3)}</td><td>{row.code}</td><td>{row.restored.toFixed(3)}</td><td>{row.error.toFixed(3)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <details className="kv-attention-details">
      <summary>怎样算出表里的数？</summary>
      <p>每组的间距等于组内最大绝对值除以 7。原值除以间距，四舍五入得到编号。读回值等于编号乘以间距。表里保留三位小数，计算使用未舍入的间距。</p>
      <p>例如第四个数是 8 时，四个数共用一把尺子，每格约 1.143，前三个数都落在 0。改成每两个数一组，前两个数的间距约为 0.043，0.3 可以准确读回。0.5 仍和 8 共用刻度，读回值仍是 0。</p>
    </details>
  </figure>;
}
