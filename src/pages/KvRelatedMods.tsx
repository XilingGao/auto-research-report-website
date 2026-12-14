import { ArrowRight, ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { useModSearchIndex } from "../features/group-mods/search";
import { groupHref } from "../features/group-mods/links";
import { KV_PROBLEMS, kvCardLink } from "./kv-reuse";
import "./KvRelatedMods.css";

// The measurements and relation below were reviewed against this public snapshot.
const reviewedSnapshot = "3f06c13694ded86749c913cbada7cdf89b59fa0f376d4d5345ad65ac08ebf5da";

type ModReading = {
  componentId: string;
  steps: [string, string, string];
  evidence: string;
  comparison: string;
  cardId: string;
  cardLabel: string;
  measure?: {
    caption: string;
    maximum: number;
    unit: "ms" | "answers";
    rows: [string, number][];
  };
};

const readings: Record<string, ModReading> = {
  q1: {
    componentId: "kv-materialization-arrival-control",
    steps: ["请求到达", "核对可用状态", "复用或重算"],
    evidence: "KV 物化组件在调度时区分完整复用、按块对齐的部分复用与重算。Qwen3.5 插件记录到真实的复用与重算决策；独立的 Qwen2.5 控制器实验未优于最佳固定策略。",
    comparison: "专题 PR 计量已缓存块的查询成本。组内组件处理的是查到状态后怎样执行请求。",
    cardId: "pr-66176", cardLabel: "vLLM #66176",
  },
  q2: {
    componentId: "gdn-state-codec",
    steps: ["保存循环状态", "解码并恢复", "核对生成结果"],
    evidence: "GDN 编解码器提供了恢复正确性的对照。在 Qwen3.5-35B-A3B、TP2、eager 的四种首轮形状下，128-token 输出哈希均与对照不同，TTFT 均回退（2.09%–4.43%）。",
    comparison: "Marconi 研究把检查点放在哪里。GDN 记录说明即使有快照，仍须验证恢复后的结果。",
    cardId: "paper-marconi", cardLabel: "Marconi",
  },
  q3: {
    componentId: "bidkv",
    steps: ["缓存受压", "选择可抢占请求", "释放其缓存空间"],
    evidence: "BidKV 在请求层选择抢占对象。Qwen3.5、TP4、并发 12、每张 NPU 的 KV 预算为 512 MiB 时，两轮配对的输出吞吐分别提高 17.11% 和 10.65%。其余登记工况包含回退或未触发策略的结果。",
    comparison: "抢占决定谁让出空间，准入决定谁先运行。对读时需分别记录重算量、等待时间与吞吐。",
    cardId: "pr-54625", cardLabel: "vLLM #54625",
  },
  q4: {
    componentId: "prefix-router-migration",
    steps: ["定位热前缀", "选择后端副本", "转发请求"],
    evidence: "在同一双副本对照中，随机路由与前缀路由的命中率分别为 24.44% 与 47.88%，请求吞吐均约为 3.95 req/s。缓存命中增加主要体现在等待首 token 的时间上。",
    measure: { caption: "两张昇腾 910B2，各运行一个 TP1 副本 · 三轮 p95 TTFT 的中位数",
      maximum: 250, unit: "ms", rows: [["随机路由", 223.80], ["前缀路由", 174.80]] },
    comparison: "专题 PR 使用不同的硬件和基线，并发增加后尾延迟的变化方向也不同。可对读副本评分所用信号。",
    cardId: "pr-371", cardLabel: "vLLM Router #371",
  },
  q5: {
    componentId: "pegaflow-vllm-connectors",
    steps: ["查询外部服务", "加载前缀 KV", "交给当前副本"],
    evidence: "PegaFlow 连接器负责宿主与外部 KV 服务之间的保存和加载，并在服务不可用时拒绝该路径。现有证据仅为组内登记摘要，吞吐对照包含多个阶段，缺少逐请求原始计时，无法单独给出跨节点网络等待的秒数。",
    comparison: "Mooncake 分别绘制传输时间与首 token 延迟，适合用来确定目标部署应怎样计时。",
    cardId: "paper-mooncake", cardLabel: "Mooncake",
  },
  q6: {
    componentId: "simllm-migration",
    steps: ["匹配相似任务", "复用候选状态", "核对答案质量"],
    evidence: "SimLLM 匹配相似任务后复用候选状态。组内登记的 12 题配对实验中，启用近似前缀复用后 TTFT 中位数下降 45.9%，但答对的题数也减少了。尚无逐题输出、评分依据与重复实验可供复核。",
    measure: { caption: "Qwen3.5-35B-A3B W8A8、910B3 TP1 · 16K 输入，8192-token 门槛 · 12 题配对实验",
      maximum: 12, unit: "answers", rows: [["禁用复用", 12], ["近似前缀", 5]] },
    comparison: "该实验比较任务级近似前缀。A+B+C 换成 A+D+C 时如何修复 C，以及质量与重算预算的关系，见 Cache-Craft 的片段级实验。",
    cardId: "paper-cache-craft", cardLabel: "Cache-Craft",
  },
};

function ModMeasures({ measure }: { measure: NonNullable<ModReading["measure"]> }) {
  const latency = measure.unit === "ms";
  return <figure className="kv-related-measures">
    <figcaption>{measure.caption}</figcaption>
    <small>{latency ? "首 token 延迟，0–250 ms" : "回答正确的题数，0–12 题"}</small>
    <dl>{measure.rows.map(([label, value]) => <div key={label}>
      <dt>{label}</dt>
      <dd><span className="kv-related-rail" aria-hidden="true"><i style={{ width: (100 * value / measure.maximum) + "%" }} /></span>
        <strong>{latency ? value.toFixed(2) + " ms" : value + "/12"}</strong></dd>
    </div>)}</dl>
  </figure>;
}

export default function KvRelatedMods({ selectedProblem, onSelectProblem }: {
  selectedProblem: string;
  onSelectProblem: (problemId: string) => void;
}) {
  const { data, error } = useModSearchIndex(true);
  const reading = readings[selectedProblem];
  const reviewed = data?.currentSnapshotId === reviewedSnapshot &&
    data.snapshots?.find(snapshot => snapshot.snapshotId === reviewedSnapshot && !snapshot.withdrawn);
  const mod = reviewed && reading && data.modSearchIndex.find(item => item.componentId === reading.componentId);
  const query = new URLSearchParams({ view: "overview", snapshot: reviewedSnapshot });
  const comparison = selectedProblem === "q3" && reviewed &&
    data.modSearchIndex.find(item => item.componentId === "kv-materialization-arrival-control" &&
      item.relatedWorks?.includes("github:vllm-project/vllm#54625"));

  return <section id="kv-related-mods" className="kv-related" aria-label="相关组内 MOD">
    <header><h2>相关组内 MOD</h2><Link to="/group-mods">组内 MOD 目录 <ArrowUpRight size={15} aria-hidden="true" /></Link></header>
    {error ? <p role="status">暂时无法读取组内 MOD 索引。</p>
      : !data ? <p role="status">正在读取组内 MOD 索引…</p>
      : !reviewed ? <p>组内快照已更新。可从目录查看现行登记与实验条件。</p>
      : <>
        <p>下列组件依据 <time dateTime={reviewed.asOf}>{reviewed.asOf}</time> 的组内快照核读。选择一个案例，查看组件作用于请求的哪一步，再对读相应论文或社区 PR 的实验条件。</p>
        <div className="kv-related-layout">
          <div className="kv-related-options" role="group" aria-label="按案例选择 MOD">
            {KV_PROBLEMS.filter(problem => readings[problem.id]).map(problem =>
              <button type="button" key={problem.id} aria-label={`Q${problem.index} ${problem.shortTitle}`}
                aria-controls="kv-mod-reading" aria-pressed={selectedProblem === problem.id} onClick={() => onSelectProblem(problem.id)}>
                <span>Q{problem.index}</span> {problem.shortTitle}
              </button>)}
          </div>
          <div id="kv-mod-reading" className="kv-related-reading" aria-live="polite">
            {mod ? <>
              <div className="kv-related-title"><h3><Link to={groupHref(mod.componentId, query)}>{mod.displayName} <ArrowUpRight size={16} aria-hidden="true" /></Link></h3><span>{mod.eligibilityLabel}</span></div>
              <ol className="kv-related-flow" aria-label="组件的处理步骤">{reading.steps.map((step, index) =>
                <li key={step}><span>{step}</span>{index < reading.steps.length - 1 && <ArrowRight size={16} aria-hidden="true" />}</li>)}</ol>
              {reading.measure && <ModMeasures measure={reading.measure} />}
              <p>{reading.evidence}</p>
              <div className="kv-related-compare"><h4>与专题材料对读</h4><p>{reading.comparison}</p>
                <Link to={kvCardLink(selectedProblem, reading.cardId)}>{reading.cardLabel} 专题卡</Link>
                {comparison && <Link to={groupHref(comparison.componentId, query, { view: "compare", relation: "rel-kvm-54625" })}>KV 物化与 #54625 的登记对照</Link>}
              </div>
            </> : <p>本题暂未选入可展示的公开登记，可从目录查看其他组件。</p>}
          </div>
        </div>
      </>}
  </section>;
}
