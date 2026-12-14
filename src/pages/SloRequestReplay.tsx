import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Pause, Play, RotateCcw } from "lucide-react";
import { Link } from "react-router-dom";

const scenarios = [
  { id: "baseline", label: "正常逐步生成", prefillExtra: 0, decodeExtra: 0,
    problem: "context-mix", explanation: "A 的三个 Decode 步各用 20 ms，相邻 token 按相同节奏到达。" },
  { id: "prefill", label: "A 的输入更长", prefillExtra: 50, decodeExtra: 0,
    problem: "long-prefill", explanation: "只把 A 的 Prefill 增加 50 ms。首 token 和后续 token 一起晚到，三个输出间隔仍为 20 ms。" },
  { id: "mixed", label: "插入 B 的 Prefill", prefillExtra: 0, decodeExtra: 30,
    problem: "mixed-iterations", explanation: "B 的 Prefill 与 A 的第 2 个 Decode 步同批执行，该步增加 30 ms。A 的第 3、4 个 token 晚到，首 token 时间不变。" },
  { id: "sync", label: "Decode 等待慢卡", prefillExtra: 0, decodeExtra: 30,
    problem: "distributed-step", explanation: "A 的第 2 个 Decode 步需要两张卡共同完成。慢卡晚到 30 ms，快卡在合并前等待，A 的第 3、4 个 token 随之晚到。" },
] as const;

const steps = ["进入队列", "Prefill → token 1", "Decode → token 2", "Decode → token 3", "Decode → token 4"];

export default function SloRequestReplay() {
  const [scenarioId, setScenarioId] = useState<string>("baseline");
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const scenario = scenarios.find(item => item.id === scenarioId)!;
  const times = [80, 100, 120 + scenario.decodeExtra, 140 + scenario.decodeExtra]
    .map(time => time + scenario.prefillExtra);
  const intervals = times.slice(1).map((time, index) => time - times[index]);
  const elapsed = step === 0 ? 0 : times[step - 1];
  const complete = step === steps.length - 1;
  const delayedStep = step === 3 && scenario.decodeExtra > 0;
  const prefill = step === 1;
  const duration = step === 0 ? 0 : prefill ? 60 + scenario.prefillExtra : intervals[step - 2];

  useEffect(() => {
    if (!playing || step === steps.length - 1) return;
    const timer = window.setTimeout(() => {
      const nextStep = step + 1;
      setStep(nextStep);
      if (nextStep === steps.length - 1) setPlaying(false);
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [playing, step]);

  function seek(next: number) {
    setPlaying(false);
    setStep(next);
  }

  const stages = [
    { name: "主机组织工作", detail: step === 0 ? "A 到达，等待进入执行批次" : delayedStep && scenarioId === "mixed" ? "A 的 Decode 与 B 的 Prefill 同批" : "为 A 准备输入与执行批次", changed: delayedStep && scenarioId === "mixed" },
    { name: "读取显存 / KV", detail: step === 0 ? "尚未执行" : prefill ? "读取输入与模型权重，写入 A 的 KV" : "读取权重和历史 KV，追加新 KV", changed: prefill && scenarioId === "prefill" },
    { name: "设备计算", detail: step === 0 ? "尚未执行" : prefill ? "处理未缓存输入，生成首 token" : delayedStep && scenarioId === "mixed" ? "同时处理 B 的输入与 A 的下一步" : "依赖上一步结果，计算下一个 token", changed: (prefill && scenarioId === "prefill") || (delayedStep && scenarioId === "mixed") },
    { name: "同步并返回", detail: step === 0 ? "用户等待首 token" : delayedStep && scenarioId === "sync" ? "快卡等慢卡，合并后才可返回" : "依赖完成后，向用户返回一个 token", changed: delayedStep && scenarioId === "sync" },
  ];
  const metrics = [
    { label: "首 token · TTFT", value: times[0], limit: 90, ready: step >= 1 },
    { label: "最慢间隔 · 最大 ITL", value: step >= 2 ? Math.max(...intervals.slice(0, step - 1)) : 0, limit: 40, ready: step >= 2 },
    { label: "整答完成 · 末 token", value: times[3], limit: 160, ready: complete },
  ];

  return <figure className="slo-replay" aria-labelledby="slo-replay-title">
    <figcaption id="slo-replay-title">同一条请求的用户与设备时间线</figcaption>
    <p>用户 A 提交报修记录，模型分四个 token 返回工单编号。切换场景，再逐步查看工作怎样传到用户的等待时间。</p>
    <div className="slo-replay-layout">
      <fieldset className="slo-scenarios"><legend>执行场景</legend>
        {scenarios.map(item => <button key={item.id} type="button" aria-pressed={scenarioId === item.id}
          onClick={() => { setScenarioId(item.id); seek(0); }}>{item.label}</button>)}
        <p>教学设定<br />到达与排队 20 ms<br />正常 Prefill 60 ms<br />正常 Decode 每步 20 ms</p>
        <Link to={`?view=analysis&problem=${scenario.problem}`}>查看此场景的问题与证据 <ArrowRight size={14} aria-hidden="true" /></Link>
      </fieldset>
      <div className="slo-replay-stage">
        <ol className="slo-replay-steps" aria-label="请求执行步骤">{steps.map((label, index) => <li key={label}>
          <button type="button" aria-current={step === index ? "step" : undefined} onClick={() => seek(index)}>
            <span>{index + 1}</span>{label}
          </button>
        </li>)}</ol>
        <div className="slo-replay-controls" role="group" aria-label="请求回放控制">
          <button type="button" onClick={() => seek(0)} aria-label="回到开头"><RotateCcw size={16} aria-hidden="true" /></button>
          <button type="button" disabled={step === 0} onClick={() => seek(step - 1)}><ArrowLeft size={16} aria-hidden="true" /> 上一步</button>
          <button type="button" className="slo-replay-play" onClick={() => {
            if (playing) { setPlaying(false); return; }
            if (complete) setStep(0);
            setPlaying(true);
          }}>
            {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}{playing ? "暂停" : complete ? "重播" : "播放"}
          </button>
          <button type="button" disabled={complete} onClick={() => seek(step + 1)}>下一步 <ArrowRight size={16} aria-hidden="true" /></button>
        </div>
        <div className="slo-replay-readout" role="status" aria-atomic="true">
          <strong>{steps[step]} · {elapsed} ms</strong>
          <span>{step === 0 ? "A 在 0 ms 到达，接下来先排队 20 ms，再执行 Prefill。" : `本步设备执行 ${duration} ms，用户已收到 ${step} / 4 个 token。`}</span>
        </div>
        <ol className="slo-execution-path" aria-label="本步执行路径">{stages.map(stage => <li key={stage.name} data-changed={stage.changed}>
          <strong>{stage.name}</strong><span>{stage.detail}</span>{stage.changed && <b>本场景的变化</b>}
        </li>)}</ol>
        {scenarioId === "sync" && step >= 2 && <div className="slo-ranks" aria-label="两张卡的计算与同步示意">
          <p>本步两张卡的依赖 · {delayedStep ? "50" : "20"} ms</p>
          <div><strong>卡 0</strong><span className="slo-rank-track"><i style={{ flex: 12 }}>计算 12</i>{delayedStep && <i className="slo-rank-wait" style={{ flex: 30 }}>等卡 1 · 30</i>}<i className="slo-rank-merge" style={{ flex: 8 }}>合并 8</i></span></div>
          <div><strong>卡 1</strong><span className="slo-rank-track"><i style={{ flex: delayedStep ? 42 : 12 }}>计算 {delayedStep ? 42 : 12}</i><i className="slo-rank-merge" style={{ flex: 8 }}>合并 8</i></span></div>
          <small>单位 ms。两行使用相同时间尺度，合并要等两张卡的输入都就绪。</small>
        </div>}
        <div className="slo-token-stream" aria-label="用户已收到的 token">
          <strong>用户 A</strong><ol>{times.map((time, index) => <li key={index} data-received={index < step}>
            <b>token {index + 1}</b><span>{index < step ? `${time} ms 到达` : "等待返回"}</span>
          </li>)}</ol>
        </div>
        <div className="slo-replay-clock" aria-label="请求耗时，统一为 0 至 200 毫秒">
          <div><span style={{ width: `${elapsed / 2}%` }} /></div><span>发送 · 0 ms</span><span>整答截止 · 160 ms</span><span>200 ms</span>
        </div>
        <dl className="slo-metrics">{metrics.map(metric => <div key={metric.label} data-result={metric.ready ? metric.value <= metric.limit ? "pass" : "late" : "pending"}>
          <dt>{metric.label}</dt><dd><b>{metric.ready ? `${metric.value} ms` : "等待观测"}</b>
            <span>{metric.ready ? metric.value <= metric.limit ? "达标" : "超时" : "尚未完成测量"} · 上限 {metric.limit} ms</span></dd>
        </div>)}</dl>
      </div>
    </div>
    <p>{scenario.explanation} <strong>完成后</strong>，四次到达为 {times.join("、")} ms，ITL 为 {intervals.join("、")} ms，TPOT = ({times[3]} − {times[0]}) ÷ 3 = {Math.round((times[3] - times[0]) / 3 * 100) / 100} ms。</p>
    <p className="slo-replay-note">时间、时限和两卡分工均为教学设定。路径箭头表示数据依赖，实际计算与访存可以重叠。每次切换只增加图中标出的执行耗时，其余沿用基准。真实服务还需测量上下文增长、批宽和传输的影响。图中按逐 token 返回计算，末 token 即整答完成时刻。</p>
  </figure>;
}
