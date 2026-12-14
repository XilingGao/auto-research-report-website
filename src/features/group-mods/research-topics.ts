import { researchAtlas, researchHref } from "./research-atlas";

const topicNames = {
  "aclgraph": "ACLGraph：昇腾推理图执行",
  "distributed-inference-control-plane": "分布式推理控制面",
  "distributed-parallel-optimization": "分布式并行计算优化",
  "inference-diagnosis": "推理优化定位",
  "kv-eviction": "KV 缓存驱逐",
  "kv-quantization": "KV Cache 量化",
  "operator-optimization": "算子优化",
  "pd-disaggregation": "PD 分离",
  "pipeline-reordering": "流水线优化",
  "slo-inference-execution": "面向 SLO 的推理执行优化",
  "speculative-decoding": "推测解码",
} as const;

type TopicId = keyof typeof topicNames;
type TopicProblem = {
  topicId: TopicId;
  search: string;
  question: string;
  basis: string;
};

function problem(topicId: TopicId, problemId: string, question: string, basis: string): TopicProblem {
  return { topicId, search: "view=analysis&problem=" + problemId, question, basis };
}

function controlPlane(view: "scheduling" | "instances", question: string, basis: string): TopicProblem {
  return { topicId: "distributed-inference-control-plane", search: "view=" + view, question, basis };
}

export const modTopicProblems: Readonly<Record<string, readonly TopicProblem[] | undefined>> = {
  "vllm-hust-opset": [
    problem("operator-optimization", "fusion-intermediate-traffic", "融合怎样减少中间张量的读写，并保留正确的回退路径？", "OPset 的 Linear-SwiGLU 融合在已验证形状内减少中间结果写出和读回，专题同时核对清零消除、融合实验与适用边界。"),
  ],
  "diffspec": [
    problem("speculative-decoding", "history", "长上下文中，草稿模型需要读哪些历史？", "DiffSpec 用目标模型的查询为历史块打分，让草稿只读取相关块和近期上下文。"),
  ],
  "vspec": [
    problem("speculative-decoding", "physical-budget", "每轮应当生成和验证多少候选词元？", "vSpec 根据运行反馈切换草稿长度，并切换对应的图和历史状态。专题讨论如何把这类长度决策与实际验证成本配合起来。"),
  ],
  "hybrid-spec": [
    problem("speculative-decoding", "state-commit", "草稿被拒绝后，注意力缓存和递推状态怎样一起回滚？", "Hybrid Spec 跟踪候选槽位及其归属，核对已接受前缀、注意力缓存和循环状态的提交与恢复。"),
  ],
  "cuda-mtp": [
    problem("speculative-decoding", "sampling-correctness", "多词元预测接入后，怎样核对验证和生成输出？", "CUDA MTP 的接入记录对照同组请求的输出与恢复行为，提供该问题的工程验证案例。"),
  ],
  "accepted-state-fusion": [
    problem("speculative-decoding", "state-commit", "验证通过的词元怎样写回状态并发布前缀？", "这个 MOD 将接受计数、槽位重排和前缀发布放到一次 Triton 调用中。"),
  ],
  "quantized-kv-cache-migration": [
    problem("kv-quantization", "quantization-granularity", "历史 K 和 V 分别沿哪些维度量化？", "昇腾移植包括按通道动态 INT8，以及历史区低比特、近期状态保留全精度的 KIVI INT4 路径。"),
    problem("kv-quantization", "paged-layout", "低比特缓存怎样接入分页布局？", "INT4 布局将低位数据和缩放参数打包进缓存页，并要求宿主和注意力内核按相同布局读取。"),
  ],
  "bidkv": [
    problem("kv-eviction", "running", "下一轮缓存不够时，应该抢占哪个运行请求？", "BidKV 维护版用已计算词元数估计可释放量，并结合完成度与历史抢占估计扰动。"),
  ],
  "stateaxis-automatic-prefix-cache": [
    problem("kv-eviction", "prefix", "闲置前缀怎样回收，并保护仍在使用的前缀？", "StateAxis 用内容索引、租约和有界 LRU 管理前缀。历史记录覆盖插入与淘汰，命中后的复用仍需验证。"),
  ],
  "kv-tiering-migration": [
    problem("kv-eviction", "recovery", "请求恢复时，从哪里取回缓存？", "KV-tiering 提供显存、主存、文件系统间的保存与回读路径，可以对照回读和重算的代价。"),
  ],
  "kv-materialization-arrival-control": [
    problem("kv-eviction", "recovery", "恢复前缀时，哪些历史值得加载，哪些直接重算？", "KV 物化与重算按实际缓存块边界选择复用切点，并核对调度计数中真正跳过的计算。"),
  ],
  "mooncake": [
    problem("pd-disaggregation", "cache-reuse", "独立存储怎样让不同实例复用同一份前缀 KV？", "Mooncake 将全局 KV 存储与预填充和解码实例解耦，并把缓存位置纳入计算和传输安排。"),
  ],
  "mooncake-vllm-connectors": [
    problem("pd-disaggregation", "cache-reuse", "接收端怎样使用共享存储里的前缀 KV？", "Mooncake 连接器把保存、加载与完成信号接入 vLLM 的调度和工作进程。"),
  ],
  "pegaflow": [
    problem("pd-disaggregation", "cache-reuse", "实例之外的 KV 怎样保存和回读？", "PegaFlow 用独立存储服务持有 KV，通过主机内存、SSD 和传输接口供推理实例共享。"),
  ],
  "pegaflow-vllm-connectors": [
    problem("pd-disaggregation", "handoff", "预填充与解码实例之间怎样交接 KV？", "PegaFlow 的昇腾连接器负责 KV 发布、跨机回读和设备装载，已有同路由输出核对。"),
  ],
  "kv-transfer-observability-migration": [
    problem("pd-disaggregation", "network-tail", "KV 交接变慢时，等待发生在哪一步？", "传输追踪用请求身份和回执串起保存、回载、入队与首次计算，可帮助区分数据传输和后续等待。"),
  ],
  "prefix-router-migration": [
    controlPlane("scheduling", "有热缓存的副本正在排队，请求该去哪台实例？", "Prefix Router 根据前缀命中与副本负载选路，对应控制面中缓存亲和与排队之间的选择。"),
  ],
  "request-throttling-controller": [
    controlPlane("scheduling", "多轮程序何时放行、暂停和恢复？", "限流器按程序而不是单条请求跟踪状态，在预算可用时放行或恢复下一轮。"),
  ],
  "ride-control-plane": [
    controlPlane("instances", "怎样扩缩实例并处理仍在途的请求？", "RIDE 用独立控制器管理实例与作业，缩容时协调请求和 KV 排空。"),
  ],
  "instance-controller": [
    controlPlane("instances", "新实例何时能接单，旧实例何时可以停机？", "实例控制器核对副本就绪，切流后等待旧实例的请求和缓存操作结束。"),
  ],
  "graph-coverage": [
    problem("aclgraph", "p1", "常用执行形状怎样覆盖，计算图需要多少资源？", "这个 MOD 按真实批次补齐常用捕获尺寸，并在相同批词元预算下观察覆盖与资源占用。"),
  ],
  "betterscale": [
    problem("aclgraph", "p2", "混合批次切换后，图回放怎样读到本轮的元数据和状态？", "BetterScale 的 Qwen 无 MTP 路径按词元容量选择 FULL 图，并为混合批次准备交替的元数据缓冲区。"),
  ],
  "split-batch-full-graph-migration": [
    problem("aclgraph", "p3", "批次拆分怎样与全图执行配合？", "现有拆分规划负责描述双流和图计划，宿主还需要提供能消费这些计划的执行接口。"),
  ],
  "sealed-serving-warmup": [
    problem("aclgraph", "p5", "哪些编译和捕获应在接流前完成？", "服务预热预先准备指定形状，并拦截正式接流后的意外编译。"),
  ],
  "memory-tracker": [
    problem("aclgraph", "p1", "图捕获占了多少显存，能定位到哪个分配点？", "显存跟踪器在图捕获阶段记录分配，导出时间线以定位显存开销。"),
  ],
  "core-attention-boundary": [
    problem("aclgraph", "p2", "图形状固定时，本轮请求的阶段元数据怎样更新？", "Core 注意力集中组装批次阶段边界和计数，对应图回放中动态元数据的准备环节。"),
  ],
  "ascend-attention-boundary": [
    problem("aclgraph", "p2", "图形状固定时，本轮请求的阶段元数据怎样更新？", "昇腾注意力边界按查询长度确定阶段分界，解决的是动态批次准备中的计数与切分。"),
  ],
  "superload": [
    problem("slo-inference-execution", "kv-recovery", "大块回载占住通道时，怎样降低小请求的首词元时延？", "SuperLoad 在存储读取和设备拷贝两个阶段优先推进低回载量请求。"),
  ],
  "short-prefill-tail": [
    problem("slo-inference-execution", "mixed-iterations", "即将结束预填充的短尾段，怎样尽快进入解码？", "这个 MOD 优先处理符合条件的预填充短尾段，对应混合步骤中如何安排等待的请求。"),
  ],
  "prefill-admission": [
    problem("slo-inference-execution", "mixed-iterations", "长提示和短请求同批时，怎样给短请求留出执行机会？", "短请求预填充准入限制单个长请求当步能用的预算，使短请求能更早开始。"),
  ],
  "layered-prefill-migration": [
    problem("slo-inference-execution", "mixed-iterations", "长提示按层暂停后，怎样恢复预填充？", "分层预填充保存层段间的中间张量和执行元数据，为在层段之间插入其他工作提供执行边界。当前迁移包的宿主挂接仍待实现。"),
  ],
  "muxpd": [
    problem("slo-inference-execution", "mixed-iterations", "长预填充与解码共用设备时，怎样减少出词停顿？", "MuxPD 按层推进预填充，在层间推进解码批次，对应混合步骤中的两阶段争用。"),
  ],
  "runtime-micro-optimizations": [
    problem("slo-inference-execution", "host-dispatch", "每轮生成前，主机重复准备了哪些数据？", "这个 MOD 在条件满足时复用查询起点元数据，并跳过空填充区间上的写操作。"),
  ],
  "latchmoe": [
    problem("slo-inference-execution", "long-prefill", "专家权重卸载后，长输入是否在等权重搬运？", "LatchMoE 的公开材料描述按需提供卸载的专家权重。专题给出了区分权重传输与设备计算耗时的观察方法。"),
  ],
  "stateaxis-async-kv-transfer": [
    problem("slo-inference-execution", "kv-recovery", "缓存如何在异步回读后安全交给推理计算？", "StateAxis 跟踪快照身份和目标内存租约，要求异步操作显式提交或中止。"),
  ],
  "ascend-mapped-kv-offload": [
    problem("kv-eviction", "recovery", "从主机恢复 KV 时，设备怎样安全访问卸载数据？", "这个 MOD 记录了地址稳定的主机映射和租约方案。现有包覆盖布局和能力检查，工作进程适配与原生算子仍待接入。"),
  ],
  "traceloom": [
    problem("inference-diagnosis", "q3", "怎样沿真实执行路径定位请求的等待和资源限制？", "TraceLoom 把请求、调度步骤和设备操作连到同一条可核查的时间线。"),
  ],
  "request-lifecycle-profiler": [
    problem("inference-diagnosis", "q1", "哪些事件足够支撑一次请求时延归因？", "请求生命周期因果分析器关联客户端与引擎事件，再通过配对故障验证判断。"),
  ],
  "unified-communication-migration": [
    problem("distributed-parallel-optimization", "p2", "多卡集合通信怎样接入设备后端并复用已有通信组？", "统一通信把集合通信委派给宿主，在昇腾接入中复用宿主的 HCCL 进程组。"),
  ],
  "adm": [
    problem("distributed-parallel-optimization", "p2", "每步同步多少元数据，会给多卡执行带来什么开销？", "ADM 将各卡的词元数和图模式编码后合并交换，聚焦每步的元数据同步。"),
  ],
  "pipeline-microbatch-migration": [
    problem("pipeline-reordering", "microbatch", "怎样切分微批，让可以独立执行的工作重叠？", "流水线微批处理根据阶段成本分配微批并轮流准入。"),
  ],
};

function topicPath(topicId: TopicId) {
  return "/topics/" + topicId;
}

export function researchTopicLinks(modId: string) {
  const problems = (modTopicProblems[modId] ?? []).map(problem => ({
    ...problem,
    topicName: topicNames[problem.topicId],
    topicHref: topicPath(problem.topicId),
    href: topicPath(problem.topicId) + "?" + problem.search,
  }));
  const topicIds = new Set(problems.map(problem => problem.topicId));
  const topics = [...topicIds].map(id => ({ id, name: topicNames[id], href: topicPath(id) }));
  return { topics, problems };
}

export function relatedResearchMods(topicId: string) {
  return researchAtlas.mods.flatMap(mod => {
    const problems = researchTopicLinks(mod.id).problems.filter(problem => problem.topicId === topicId);
    return problems.length ? [{
      id: mod.id,
      name: mod.displayName,
      href: researchHref(new URLSearchParams(), { researchMod: mod.id }),
      problems,
    }] : [];
  });
}
