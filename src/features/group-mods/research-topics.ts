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
  "sparse-kv": "稀疏 KV",
  "rsi": "推理引擎自进化（RSI）",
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

function controlPlane(view: "scheduling" | "instances" | "kv", question: string, basis: string): TopicProblem {
  return { topicId: "distributed-inference-control-plane", search: "view=" + view, question, basis };
}

export const modTopicProblems: Readonly<Record<string, readonly TopicProblem[] | undefined>> = {
  "vllm-hust-opset": [
    problem("operator-optimization", "fusion-intermediate-traffic", "融合怎样减少中间张量的读写，并保留正确的回退路径？", "OPset 的 Linear-SwiGLU 融合在已验证形状内减少中间结果写出和读回，专题同时核对清零消除、融合实验与适用边界。"),
    problem("aclgraph", "p3", "图执行中的融合与清零消除怎样分别验收？", "需要分别核对矩阵乘写回、线性层融合的适用形状及组合后的整图结果。"),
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
    problem("operator-optimization", "fusion-intermediate-traffic", "接受计数和前缀发布合并后省去了哪些步骤？", "该实现把座位重排、计数收集、前缀发布与填充合成一次 Triton 调用，可对照融合前后的状态访问。"),
  ],
  "quantized-kv-cache-migration": [
    problem("kv-quantization", "quantization-granularity", "历史 K 和 V 分别沿哪些维度量化？", "昇腾移植包括按通道动态 INT8，以及历史区低比特、近期状态保留全精度的 KIVI INT4 路径。"),
    problem("kv-quantization", "paged-layout", "低比特缓存怎样接入分页布局？", "INT4 布局将低位数据和缩放参数打包进缓存页，并要求宿主和注意力内核按相同布局读取。"),
  ],
  "bidkv": [
    problem("kv-eviction", "running", "下一轮缓存不够时，应该抢占哪个运行请求？", "BidKV 维护版用已计算词元数估计可释放量，并结合完成度与历史抢占估计扰动。"),
    problem("slo-inference-execution", "kv-recovery", "抢占时怎样估计恢复请求的代价？", "维护版把已计算词元数、完成度和抢占历史纳入选择。"),
  ],
  "stateaxis-automatic-prefix-cache": [
    problem("kv-eviction", "prefix", "闲置前缀怎样回收，并保护仍在使用的前缀？", "StateAxis 用内容索引、租约和有界 LRU 管理前缀。历史记录覆盖插入与淘汰，命中后的复用仍需验证。"),
  ],
  "kv-tiering-migration": [
    problem("kv-eviction", "recovery", "请求恢复时，从哪里取回缓存？", "KV-tiering 提供显存、主存、文件系统间的保存与回读路径，可以对照回读和重算的代价。"),
    problem("sparse-kv", "residency-budget", "主机与设备之间怎样分配缓存容量？", "分层存储用高低水位控制保存和回收，涉及设备工作集和主机压力。"),
    problem("slo-inference-execution", "kv-recovery", "冷状态恢复时如何衡量回载代价？", "设备、主机和文件系统分层存放 KV，恢复经过主机并核对生命周期。"),
  ],
  "kv-materialization-arrival-control": [
    problem("kv-eviction", "recovery", "恢复前缀时，哪些历史值得加载，哪些直接重算？", "KV 物化与重算按实际缓存块边界选择复用切点，并核对调度计数中真正跳过的计算。"),
    problem("slo-inference-execution", "kv-recovery", "何时只回载部分缓存？", "到达时按块选择复用切点并核对实际跳过的计算。"),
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
    controlPlane("kv", "实例如何与外部缓存服务交接数据？", "昇腾连接器负责发布、回读和装载 KV。"),
  ],
  "kv-transfer-observability-migration": [
    problem("pd-disaggregation", "network-tail", "KV 交接变慢时，等待发生在哪一步？", "传输追踪用请求身份和回执串起保存、回载、入队与首次计算，可帮助区分数据传输和后续等待。"),
    problem("inference-diagnosis", "q3", "缓存到达后，请求还等了多久？", "用回执关联重新入队、准入和首次计算，可区分传输耗时与后续排队。"),
    controlPlane("kv", "跨实例回载的完成点在哪里？", "传输回执把缓存交接与请求再次调度串联起来。"),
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
    problem("slo-inference-execution", "context-mix", "混合批次如何选择图与元数据？", "执行席位、驻留状态和词元容量共同限定混合图的使用条件。"),
    problem("distributed-parallel-optimization", "p1", "固定设备预算时，哪些容量约束需要一起比较？", "BetterScale 分开设置执行席位和驻留状态容量。比较并行配置时还需固定这些条件。"),
  ],
  "split-batch-full-graph-migration": [
    problem("aclgraph", "p3", "批次拆分怎样与全图执行配合？", "现有拆分规划负责描述双流和图计划，宿主还需要提供能消费这些计划的执行接口。"),
  ],
  "sealed-serving-warmup": [
    problem("aclgraph", "p5", "哪些编译和捕获应在接流前完成？", "服务预热预先准备指定形状，并拦截正式接流后的意外编译。"),
    problem("slo-inference-execution", "host-dispatch", "如何避免请求执行时临时编译？", "接流前预热规定形状，区分编译准备与实际服务中的主机耗时。"),
  ],
  "memory-tracker": [
    problem("aclgraph", "p1", "图捕获占了多少显存，能定位到哪个分配点？", "显存跟踪器在图捕获阶段记录分配，导出时间线以定位显存开销。"),
    problem("inference-diagnosis", "q3", "怎样把显存开销归到具体图捕获阶段？", "显存分配时间线把占用变化与捕获阶段对应起来。"),
  ],
  "core-attention-boundary": [
    problem("aclgraph", "p2", "图形状固定时，本轮请求的阶段元数据怎样更新？", "Core 注意力集中组装批次阶段边界和计数，对应图回放中动态元数据的准备环节。"),
    problem("inference-diagnosis", "q5", "如何验证多卡路径真正启用？", "开关配置、各卡激活事件与吞吐记录需要逐一对应。"),
    problem("operator-optimization", "shape-dispatch", "调用前怎样识别批次边界？", "Core 注意力根据查询与序列长度构造元数据，可与算子形状分派对照输入准备和回退条件。"),
  ],
  "ascend-attention-boundary": [
    problem("aclgraph", "p2", "图形状固定时，本轮请求的阶段元数据怎样更新？", "昇腾注意力边界按查询长度确定阶段分界，解决的是动态批次准备中的计数与切分。"),
    problem("inference-diagnosis", "q5", "如何确认路径开关在不同并发下生效？", "需要把分界元数据与对应并发下的吞吐窗口对齐。"),
    problem("operator-optimization", "shape-dispatch", "怎样依据批次形状准备昇腾注意力调用？", "昇腾路径需要区分空批、均匀解码与短扩展。可对照形状分派的准入条件，具体算子不同。"),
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
    problem("pd-disaggregation", "flexible-execution", "预填充和解码怎样交替推进？", "分层预填充与独立解码执行器可用于讨论两阶段共享执行时间的边界。"),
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
    problem("slo-inference-execution", "decode-bytes", "将缓存放在主机后，解码还要读取多少数据？", "映射方案涉及主机 KV 的访问代价，当前包仅有布局与能力检查。"),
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
    controlPlane("scheduling", "调度结果如何在各个数据并行进程间保持一致？", "ADM 在进程间交换调度元数据和图模式。这里关注调度后的状态同步，跨实例选路另行处理。"),
  ],
  "pipeline-microbatch-migration": [
    problem("pipeline-reordering", "microbatch", "怎样切分微批，让可以独立执行的工作重叠？", "流水线微批处理根据阶段成本分配微批并轮流准入。"),
    problem("distributed-parallel-optimization", "p3", "微批划分怎样影响流水线空闲时间？", "微批将阶段计算与通信组织成不同的调度单位。"),
  ],
  "ascend-fia-decode-replay": [
    problem("operator-optimization", "shared-prefix-hbm-reads", "多条请求共享前缀时，每层如何组织注意力调用？", "仓库声明每层合为一次分页调用。是否减少了设备内存读取还需要独立测量。"),
    problem("aclgraph", "p2", "图回放时怎样区分每条请求有效的后缀？", "分页 FIA 在解码时使用动态后缀掩码，固定图中的请求边界仍随输入变化。"),
  ],
  "ascend-adaptive-quantized-kv": [
    problem("kv-quantization", "serving-benefit", "自适应位宽要在什么负载下验证？", "现有材料只确认了安装与检查，专题列出验证精度和服务收益时需要控制的变量。"),
  ],
  "ascend-attention-optimizations": [
    problem("operator-optimization", "linear-swiglu", "如何确认融合路径由哪个组件实际提供？", "旧候选中的 Linear–SwiGLU 已迁至 OPset，核对效果时要区分旧选择器和当前实现。"),
  ],
  "gdn-optimizations": [
    problem("operator-optimization", "shape-dispatch", "哪些形状可以使用预计算门控路径？", "GDN 在读取缓存系数前核对宿主与张量身份，未覆盖形状回退到原路径。"),
  ],
  "greedy-bf16-native": [
    problem("speculative-decoding", "sampling-correctness", "直接取最大值时如何核对目标和补位词元？", "全贪心路径在 BF16 分数上求最大值，仍保留原生拒绝采样。"),
    problem("operator-optimization", "fusion-intermediate-traffic", "怎样减少全词表分数的中间处理？", "直接在 BF16 上按行取最大值。可对照状态读写和输出差异，不能仅从少一次转换推断整模收益。"),
  ],
  "knorm-migration": [
    problem("sparse-kv", "native-selection", "淘汰部分历史后，工作进程如何读到保留的", "KV？ KNorm 按键范数筛选并保护前缀，淘汰后更新多组块表。可对照选集和物理位置的映射。"),
  ],
  "opfuse": [
    problem("operator-optimization", "fusion-intermediate-traffic", "怎样判断减少中间步骤是否值得？", "独立的专家输出归并原型可对照融合开销，原型结果只适用于该组件。"),
  ],
  "prefill-microflow": [
    problem("operator-optimization", "fusion-intermediate-traffic", "输出门控融合能否抵消额外开销？", "已记录的两组行数下输出相同但耗时增加，可对照中间读写与总耗时。"),
    problem("slo-inference-execution", "long-prefill", "长提示的首词元时间花在哪个执行阶段？", "预填充分段推进 GDN 和注意力，需要分开核对组件窗口和整模结果。"),
  ],
  "scheduler-policy-lab": [
    problem("slo-inference-execution", "mixed-iterations", "怎样比较预填充和解码的调度顺序？", "研究工作区保留 Sarathi 等策略和观察接口，可用于定义调度对照条件。"),
  ],
  "sglang-prepared-dispatch": [
    problem("aclgraph", "p2", "图记录后哪些参数还需要实时传入？", "固定参数在图记录时封装，回放仍传入当轮 KV 长度。"),
    problem("operator-optimization", "shape-dispatch", "怎样区分固定调用参数和动态长度？", "FIA 调用经已注册的分派器传入 KV 长度，适合核对调用准备与算子执行的成本边界。"),
  ],
  "pyramidkv-ascend-migration": [
    problem("sparse-kv", "native-selection", "逐层选出保留位置后如何切换槽位？", "PyramidKV 在触发压缩时为保留结果分配私有目标块并保护共享源块，短输入未触发的实验另列。"),
  ],
  "kvcompress-ascend": [
    problem("sparse-kv", "native-selection", "压缩历史后如何保持语义位置？", "事务提交时物理长度变化，受保护窗口和其余保留位置仍需正确映射。"),
    problem("slo-inference-execution", "decode-bytes", "缩短物理历史能节省多少解码读取？", "压缩对不同历史段分配保留预算，端到端核算还需计入筛选和提交成本。"),
  ],
  "ascend-quant-toolkit": [
    problem("slo-inference-execution", "decode-bytes", "混合精度会改变哪些权重的读取量？", "配方对专家与注意力等部分使用不同精度，需按实际产物而非统一位宽估算。"),
  ],
  "slicegpt-migration": [
    problem("slo-inference-execution", "decode-bytes", "结构裁剪会怎样改变权重读取量？", "转换产物改变了运行时加载的权重规模，实际执行开销还需按模型和批量核对。"),
  ],
  "simllm-migration": [
    problem("slo-inference-execution", "kv-recovery", "相似任务复用缓存时需要重算哪些位置？", "精确匹配与近似尾部重算有不同的前缀假设，后者可能漏掉前文变化。"),
  ],
  "llm-serving-cost-pricing-model": [
    problem("inference-diagnosis", "q6", "如何比较不同配置的单位服务成本？", "离线模型给出利用率与报价的敏感性分析，实际利用率仍需测量。"),
  ],
  "gdn-state-codec": [
    problem("slo-inference-execution", "kv-recovery", "恢复循环状态的代价如何计入首词元时延？", "状态编解码会改变恢复成本，已测四格首词元时延均回退。"),
  ],
  "hust-m01-correction": [
    problem("slo-inference-execution", "host-dispatch", "每步执行前要核对哪些进度数据？", "进度源快照区分实际请求和预热，主机还要核对草稿长度与预填充聚合。"),
  ],
  "hust-joint-packed": [
    problem("slo-inference-execution", "host-dispatch", "主机如何减少分散的状态分配？", "同一对象内相同类型的状态共用锁页分配，同时保留对象生命周期。"),
  ],
  "guarded-progress-async": [
    problem("slo-inference-execution", "host-dispatch", "怎样在异步复制时保证进度数据仍然有效？", "提交主机到设备的进度复制前先核对拥有权和源数据生命周期。"),
  ],
  "capacity-tuning": [
    problem("slo-inference-execution", "context-mix", "活跃请求和驻留请求为何要分开计数？", "执行席位与常驻席位分开设置，计算并发和缓存预算分别约束每步负载。"),
  ],
  "state-page-copy": [
    problem("slo-inference-execution", "kv-recovery", "恢复请求状态时要复制哪些缓存页？", "显式登记的布局在等待前缀缓存就绪后复制普通注意力平面，循环状态独立管理。"),
  ],
  "dla": [
    problem("slo-inference-execution", "mixed-iterations", "输出长度预算如何影响请求排队？", "登记材料涉及延后准入与抢占，具体阈值尚未公开。"),
    problem("kv-eviction", "running", "哪些请求应该先暂停？", "DLA 以未来输出需求作为检查依据，当前材料未列出完整代价模型。"),
  ],
  "vllm-hust-extension-manager": [
    problem("rsi", "engine-architecture", "引擎优化方案如何进入可复验的运行环境？", "扩展管理器负责发现、兼容检查和配置生成，可对照优化候选的集成与验收流程。"),
  ],
  "intern-s2": [
    problem("slo-inference-execution", "context-mix", "模型接入后怎样核对混合负载下的执行表现？", "Intern-S2 区分词表与设备准入、任务质量和闭环压力验收。专题进一步讨论如何控制请求数量和上下文分布。"),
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
