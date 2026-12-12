import { analysisLink, kvTopicPath } from "./kv-quantization-data";
import { platformCases, qualityByBits } from "./kv-quantization-comparisons";

export const bitWidths = [2, 3, 4] as const;
export type Bits = keyof typeof qualityByBits;
export const platforms = [...new Set(platformCases.map(row => row.platform))];
export const loads = [...new Set(platformCases.map(row => row.load))];
export const errorModes = { original: "原始精度", k: "只量化 K", v: "只量化 V", both: "同时量化" };
export type ErrorMode = keyof typeof errorModes;

export function readGuideSelection(query: URLSearchParams) {
  const platform = platforms.find(value => value === query.get("platform")) ?? "";
  const load = loads.find(value => value === query.get("load")) ?? "";
  const bits = bitWidths.find(value => String(value) === query.get("bits")) ?? 3;
  const mode = (Object.keys(errorModes) as ErrorMode[]).find(value => value === query.get("mode")) ?? "original";
  const matches = platformCases.filter(row =>
    (!platform || row.platform === platform) && (!load || row.load === load));
  const opened = matches.filter(row => query.getAll("case").includes(row.id)).map(row => row.id);
  return { platform, load, bits, mode, opened, matches };
}
export type GuideSelection = ReturnType<typeof readGuideSelection>;
export type ChangeSelection = (changes: Partial<Omit<GuideSelection, "matches">>, anchor: string) => void;

export function guideParams({ bits, mode, platform, load, opened }: Partial<GuideSelection>) {
  const params = new URLSearchParams();
  if (bits && bits !== 3) params.set("bits", String(bits));
  if (mode && mode !== "original") params.set("mode", mode);
  if (platform) params.set("platform", platform);
  if (load) params.set("load", load);
  opened?.forEach(id => params.append("case", id));
  return params;
}

export function guideLink(selection: Partial<GuideSelection>, anchor: string) {
  const query = guideParams(selection).toString();
  return kvTopicPath + (query ? "?" + query : "") + "#" + anchor;
}

type Case = (typeof platformCases)[number];
export function caseLink(row: Case) {
  return guideLink({ platform: row.platform, load: row.load, opened: [row.id] }, "kv-platforms");
}

const experiments = [
  ...platformCases.map(row => ({
    title: row.platform + " · " + row.model,
    detail: row.load + " · " + row.input + " token · " + row.metric,
    to: caseLink(row),
    terms: [row.conditions, row.result, row.advice, row.source, row.id,
      row.metric === "分层选择" ? "分层 FP8" : ""].join(" "),
  })),
  ...bitWidths.map(bits => ({
    title: "KVQuant · " + bits + " 位缓存",
    detail: "LLaMA-7B · WikiText-2 困惑度与容量估算",
    to: guideLink({ bits }, "kv-quality"),
    terms: "PPL FP16 均匀整数 NormalFloat 异常值 128K " + Object.values(qualityByBits[bits]).join(" "),
  })),
  {
    title: "LongBench · 平均 4 位怎样分配", detail: "Qwen2.5-7B-Instruct · 20 个数据集",
    to: analysisLink("model-quality") + "#kv-longbench", terms: "KVTuner 分层 混合精度",
  },
  {
    title: "RULER · Intel Arc Pro B70", detail: "DeepSeek-R1-Distill-Qwen-7B · 单卡 4K 上下文",
    to: analysisLink("model-quality") + "#kv-ruler", terms: "BF16 FP8 综合分 长文检索",
  },
  {
    title: "MRCR · 长度分档", detail: "Qwen3-30B-A3B-Instruct-2507 · 最长 256K",
    to: analysisLink("model-quality") + "#kv-mrcr", terms: "vLLM BF16 FP8 Attention AUC 多轮对话 长文检索",
  },
  {
    title: "MMLU-Pro · 逐题对错变化", detail: "昇腾 910B2 · Qwen3.5-35B-A3B · 200 题",
    to: analysisLink("model-quality") + "#kv-pairs", terms: "动态 INT8 BF16 答题质量",
  },
  {
    title: "MMLU-Pro · 输出速度与整批耗时", detail: "昇腾 910B2 · Qwen3.5-35B-A3B · 200 题",
    to: analysisLink("serving-benefit") + "#kv-benefit-cases", terms: "动态 INT8 BF16 TTFT 首字延迟 吞吐",
  },
  {
    title: "GSM8K · 答题质量与截断", detail: "昇腾 910B2 · Qwen3.5-35B-A3B · 并发 8",
    to: analysisLink("serving-benefit") + "#kv-gsm8k", terms: "动态 INT8 BF16 准确率",
  },
];

function normalize(text: string) {
  return text.toLowerCase().replace(/[,，\s]/g, "");
}

export function findExperiments(keyword: string) {
  if (keyword.trim().startsWith("#")) return [];
  const words = keyword.trim().split(/\s+/).map(normalize);
  return experiments.filter(({ title, detail, terms }) => {
    const content = normalize([title, detail, terms].join(" "));
    return words.every(word => content.includes(word));
  });
}
