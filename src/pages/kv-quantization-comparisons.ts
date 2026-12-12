import { kiviPdf, kvAscendBenchmark, kvFp8Benchmark } from "./kv-quantization-data";

export const quantizationMethods = [
  {
    name: "FP8", scope: "8 位浮点", problem: "quantization-granularity", card: "pr-vllm-30141",
    storage: "K、V 各用 8 位。可让整个张量共用缩放系数，也可让不同注意力头各用一套。",
    use: "后端支持 FP8 时，先测长文逐字生成的间隔。",
    cost: "按头校准还需写入和计算两端都能读取对应系数。",
  },
  {
    name: "分层 FP8", scope: "FP8 与 BF16 混用", problem: "serving-benefit", card: "pr-vllm-33695",
    storage: "全注意力层用 FP8，只看最近一小段内容的滑窗层保留 BF16。",
    use: "模型混用两种层时，比较全量化和跳过短滑窗。",
    cost: "保留浮点层会多占空间，收益取决于窗口长度和层数。",
  },
  {
    name: "动态 INT8", scope: "昇腾插件示例", problem: "serving-benefit", card: "pr-hust-693",
    storage: "用 8 位整数保存 K、V，另存按通道校准的缩放系数。",
    use: "缓存页不够时，先检查相同预算下能容纳多少 token。",
    cost: "按图回放推理时，要先完成校准，系数的存储地址还要保持稳定。",
  },
  {
    name: "KVQuant", scope: "以 3 位为例", problem: "quantization-granularity", card: "paper-kvquant",
    storage: "旋转位置编码前按通道量化 K，按 token 量化 V。用非均匀刻度，另存异常值。",
    use: "压到很低位宽后质量下降，可尝试为少数大值留出空间。",
    cost: "需要校准、查表和读取异常值，读 K 时还要补上位置旋转。",
  },
  {
    name: "KIVI", scope: "2 位与浮点尾部", problem: "quantization-granularity", card: "paper-kivi",
    storage: "K 按通道跨多个位置分组，V 在同一位置内分组。保留一段浮点数据，便于逐步追加。",
    use: "缺少离线校准样本、希望装下更大批次时可测试。",
    cost: "要算上浮点尾部和每组参数，读取时还要处理两种精度。",
  },
] as const;

// KVQuant, NeurIPS 2024, Table 1. LLaMA-7B columns only. Sizes are the authors' 128K estimates.
export const qualityByBits = {
  2: { size: 8.0, sparseSize: 9.3, uniform: 11779, normal: 3210, quant: 7.23, sparse: 6.01 },
  3: { size: 12.0, sparseSize: 13.3, uniform: 10.87, normal: 7.33, quant: 5.87, sparse: 5.75 },
  4: { size: 16.0, sparseSize: 17.3, uniform: 5.98, normal: 5.87, quant: 5.72, sparse: 5.69 },
} as const;

const fp8Article = kvFp8Benchmark.url.split("#")[0];
const loaded = fp8Article + "#throughput-under-load";
const loadConditions = "单张 H100，FlashAttention-3。并发 8，150 个请求，每个约输入 20,000、输出 2,000 个 token，长度上下浮动 15%。";

export const platformCases = [
  {
    id: "h100-llama-length", platform: "NVIDIA H100", load: "长度扫描", model: "Llama-3.1-8B",
    input: "输入 256 至约 125,000", metric: "生成间隔", result: "并发 1 时，输入超过约 7,000 个 token 后，FP8 生成间隔更短。",
    conditions: kvFp8Benchmark.conditions + "。图 2 对比 BF16 与 FP8，表 3 给出的相邻 token 间隔（ITL）拟合交点为 7,010。",
    advice: "输入 4,000 个 token 时，拟合结果是 BF16 略快。换成 64,000 个 token 后，FP8 间隔更短。首 token 延迟与全文完成时间还要另测。",
    source: "vLLM 图 2、表 3", url: kvFp8Benchmark.url,
  },
  {
    id: "h100-gpt-oss-length", platform: "NVIDIA H100", load: "长度扫描", model: "gpt-oss-20b",
    input: "输入 256 至约 125,000", metric: "分层选择", result: "并发 1 时，跳过滑窗层使生成间隔的交点从 22,109 提前到 7,659 个 token。",
    conditions: "单张 H100，vLLM v0.19.1，FlashAttention-3，输出 128 个 token。两种配置都与全 BF16 对比。全层 FP8 的拟合交点为 22,109，仅将全注意力层改为 FP8 时为 7,659。",
    advice: "例如输入 10,000 个 token，在这组拟合里，分层 FP8 的生成间隔已短于 BF16，全层 FP8 还未占优。换模型或后端时需要重新拟合。",
    source: "vLLM 图 3、表 3", url: kvFp8Benchmark.url,
  },
  {
    id: "b200-llama-length", platform: "NVIDIA B200", load: "长度扫描", model: "Llama-3.1-8B",
    input: "交点约 4,000", metric: "生成间隔", result: "在 FlashInfer 后端，输入超过约 4,000 个 token 后，FP8 的拟合间隔短于 BF16。",
    conditions: "图 5 按输入长度拟合 ITL。输入每增加一千个 token，BF16 的拟合间隔增加约 0.018 ms，FP8 增加约 0.0097 ms。该节未单列并发数。",
    advice: "与 H100 案例相比，硬件和注意力后端都变了。换平台时要重测交点，不能把差异全部归给芯片。",
    source: "vLLM 图 5", url: fp8Article + "#performance-with-flashinfer-on-blackwell-b200-gpus",
  },
  {
    id: "h100-llama-c8", platform: "NVIDIA H100", load: "并发 8", model: "Llama-3.1-8B",
    input: "输入约 20,000", metric: "输出吞吐", result: "BF16 换成 FP8，每秒输出从 450.3 增至 517.5 个 token。",
    conditions: loadConditions + "整批耗时从 672.6 秒降至 585.2 秒，首 token 延迟中位数从 763.6 ms 降至 742.8 ms。",
    advice: "长输入、多请求时，可同时检查吞吐和整批耗时。这组输出比并发 1 的 128 个 token 更长，无法单独分离并发的影响。",
    source: "vLLM 表 4", url: loaded,
  },
  {
    id: "h100-gpt-oss-c8", platform: "NVIDIA H100", load: "并发 8", model: "gpt-oss-20b",
    input: "输入约 20,000", metric: "分层选择", result: "保留滑窗层为 BF16，吞吐高于所有层都用 FP8。",
    conditions: loadConditions + "滑窗长度为 128。全 BF16、全 FP8、仅全注意力层用 FP8，输出速率依次为 831.6、853.0、871.8 token/s。",
    advice: "短滑窗只读最近一小段内容。可多测一组跳过滑窗层的配置，同时看首 token 延迟。该组为 456.4 ms，全 FP8 为 451.7 ms，均为中位数。",
    source: "vLLM 图 3、表 5", url: loaded,
  },
  {
    id: "910b2-qwen-c8", platform: "昇腾 910B2", load: "并发 8", model: "Qwen3.5-35B-A3B",
    input: "输入 4,096 与 16,384", metric: "输出吞吐", result: "动态 INT8 比默认 BF16 分别低 3.96% 和 12.02%。",
    conditions: "双卡、张量并行度 2，关闭前缀缓存。使用重复文本，每次输出 512 个 token。预热 60 秒，接收请求 300 秒，计入最后一批完成的时间。两档输出速率分别为 148.58 → 142.70、104.09 → 91.58 token/s。",
    advice: "即使能放下更多历史数据，也要核对实际吞吐。这两档合成文本只测性能，答题质量另看独立数据集。",
    source: "vLLM-HUST 快速测试 · 两档长输入", url: kvAscendBenchmark.quickTest,
  },
  {
    id: "b70-sla", platform: "Intel Arc Pro B70", load: "逐档加并发", model: "12 组模型与卡数配置",
    input: "固定输入 1,024", metric: "达标并发", result: "并发从 1 逐档增加，12 组中有 10 组换 FP8 后达标上限不变。",
    conditions: "社区测试固定 FP8 权重、输出 512 个 token，对照 BF16 和 FP8 缓存。并发从 1 开始倍增，最多测到 256，连续两档失败即停止。首 token 延迟和后续每个 token 的平均生成时间（TPOT）都取第 99 百分位，分别不超过 5 秒和 200 ms 才算达标。",
    advice: "先定可接受的延迟上限，再逐档增加并发。用缓存总量除以单条请求的占用量，只能估算能装下多少条，无法保证按时返回。",
    source: "Mittal 等 · §3、§5.4 图 8", url: "https://huggingface.co/blog/kushal-mittal/fp8-kvcache-intel-b70#54-sla-concurrency-sweep",
  },
  {
    id: "a100-kivi-batch", platform: "NVIDIA A100", load: "增大批次", model: "Llama-2-7B",
    input: "语料平均输入 161", metric: "批处理吞吐", result: "相近峰值显存下，KIVI 的吞吐为 FP16 的 2.35–3.47 倍。",
    conditions: "单卡 80 GB，按 ShareGPT 构造负载，原文引用的语料平均输入 161、输出 338 个 token。浮点尾部长度取 32 或 128，逐步扩大批次直到显存不足，可容纳的批大小最高为 FP16 的 4 倍。",
    advice: "适合判断显存限制下能否一次处理更多序列。批大小随方案变化，不能把这里的倍数当作固定并发的单请求加速比。",
    source: "KIVI §4.2.4 图 4", url: kiviPdf,
  },
] as const;
