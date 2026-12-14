import { useState } from "react";

export function SharedPageExample() {
  const [shared, setShared] = useState(true);
  return <figure className="kv-figure kv-pages">
    <figcaption>两个请求，四个逻辑块，几页物理存储？</figcaption>
    <div className="kv-route-options" role="group" aria-label="物理页分配">
      <button type="button" aria-pressed={shared} onClick={() => setShared(true)}>共享手册页</button>
      <button type="button" aria-pressed={!shared} onClick={() => setShared(false)}>各存一份</button>
    </div>
    <div aria-live="polite">
      {["小林", "小周"].map((name, i) => <div className="kv-page-row" key={name}>
        <b>{name}</b>
        <span className={shared ? "is-shared" : ""}>手册 → 页 {i && !shared ? 4 : 1}</span>
        <span>{i ? "退货" : "保修"} → 页 {i + 2}</span>
      </div>)}
      <p>合计占用 <b>{shared ? 3 : 4} 个物理页</b>。页 1 有 {shared ? 2 : 1} 个引用。
        {shared ? "小林结束请求时，小周仍在使用页 1，不能回收这一页。" : "相同的手册分别放在页 1 和页 4。"}
        两个请求仍各有自己的查询，能否合并读取取决于注意力算子的实现。</p>
    </div>
    <small>教学示例，假设手册与各自的问题分别占满一页，表内仅计算仍在使用的页。</small>
  </figure>;
}

export function AdmissionExample() {
  const [hotFirst, setHotFirst] = useState(false);
  return <figure className="kv-figure">
    <figcaption>只改接纳顺序，热前缀还能留下吗？</figcaption>
    <p>两页缓存都已占满。A 是最久未用的手册，B 是另一页。新请求需要一页 C，热请求只读一次 A。每步结束后释放引用，按最近最少使用规则腾空间。</p>
    <div className="kv-route-options" role="group" aria-label="请求接纳顺序">
      <button type="button" aria-pressed={!hotFirst} onClick={() => setHotFirst(false)}>先写 C</button>
      <button type="button" aria-pressed={hotFirst} onClick={() => setHotFirst(true)}>先读 A</button>
    </div>
    <div aria-live="polite">
      <div className="kv-admission">
        <span>初始<b>A　B</b></span>
        <span>{hotFirst ? "读 A 命中" : "写 C 淘汰 A"}<b>{hotFirst ? "B　A" : "B　C"}</b></span>
        <span>{hotFirst ? "写 C 淘汰 B" : "重算 A 淘汰 B"}<b>{hotFirst ? "A　C" : "C　A"}</b></span>
      </div>
      <p>{hotFirst ? "A 本轮无须重算，代价是请求 C 多等了一步。" : "A 刚被淘汰就要再读，本轮多重算一页。"}</p>
    </div>
    <small>教学模拟。每组中左边一页更久未用。实际请求还有输出分配与并发引用，需另测等待时间。</small>
  </figure>;
}

const compute = [4, 3, 4, 3];

function overlap(second: number) {
  let ready = 0;
  let finish = 0;
  const schedule = [2, second, 2, 2].map((load, i) => {
    const loadStart = ready;
    ready += load;
    const start = Math.max(ready, finish);
    const wait = start - finish;
    finish = start + compute[i];
    return { load, loadStart, start, wait, compute: compute[i] };
  });
  const work = compute.reduce((sum, ms) => sum + ms, 0);
  return { schedule, ready, finish, work, wait: finish - work };
}

export function OverlapExample() {
  const [second, setSecond] = useState(5);
  const { schedule, ready, finish, work, wait } = overlap(second);
  const serial = work + ready;
  const percent = (ms: number) => (ms / serial * 100) + "%";
  return <figure className="kv-figure kv-overlap" aria-labelledby="kv-overlap-title">
    <figcaption id="kv-overlap-title">传输耗时，有多少真正变成了等待？</figcaption>
    <p>四层按顺序加载和计算，各用一条执行流。算完上一层并且本层 KV 就绪，才能开始本层计算。把第 2 层的加载时间调短，观察计算能否更早开始。</p>
    <div className="kv-controls">
      <label>第 2 层加载 <output>{second} ms</output>
        <input type="range" min="1" max="14" value={second} aria-label="第 2 层加载时间"
          onChange={event => setSecond(Number(event.target.value))} />
      </label>
    </div>
    <div className="kv-timeline" aria-hidden="true">
      <b>加载</b><div>{schedule.map((row, i) =>
        <i key={i} className="is-load" style={{ left: percent(row.loadStart), width: percent(row.load) }}>{i + 1}</i>)}</div>
      <b>计算</b><div>{schedule.map((row, i) =>
        <span key={i}>
          {row.wait > 0 && <i className="is-stall" style={{ left: percent(row.start - row.wait), width: percent(row.wait) }} />}
          <i className="is-work" style={{ left: percent(row.start), width: percent(row.compute) }}>{i + 1}</i>
        </span>)}</div>
      <b>串行</b><div><i className="is-load" style={{ left: 0, width: percent(ready) }}>{ready} ms</i>
        <i className="is-work" style={{ left: percent(ready), width: percent(work) }}>{work} ms</i></div>
      <span /><div className="kv-ruler"><span>0</span><span>{serial / 2}</span><span>{serial} ms</span></div>
    </div>
    <div className="kv-plot-key"><span><i className="is-load" />加载</span><span><i className="is-work" />计算</span><span><i className="is-stall" />实际等待</span></div>
    <p aria-live="polite">累计传输 {ready} ms，计算等待 <strong>{wait} ms</strong>。首层等 2 ms，层间再等 {wait - 2} ms。计算本身用 {work} ms，重叠后共 {finish} ms，串行共 {serial} ms。</p>
    <small>教学演算，色块内的序号表示层号。四层的计算时间依次为 4、3、4、3 ms。假定加载完成后立即可用，没有排队与资源争用。这里算的是这段流水的用时，完整 TTFT 还包含请求的其他阶段。</small>
  </figure>;
}
