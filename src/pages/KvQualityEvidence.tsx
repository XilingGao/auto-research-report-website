import KvShareLink from "./KvShareLink";
import { Link } from "react-router-dom";
import { analysisLink, kvAscendBenchmark, kvFp8Benchmark, kvTopicPath, kvTunerTable } from "./kv-quantization-data";

export default function KvQualityEvidence() {
  return <section className="kv-problem-inset" aria-labelledby="kv-quality-check">
    <h3 id="kv-quality-check">同一篇长文，怎样检查模型是否还记得关键信息？</h3>
    <p>假设合同前后各出现一次交付日期，第二次是修订后的日期。模型可能写出通顺的摘要，却引用了旧日期。困惑度衡量预测下一个 token 的难易程度。要检查日期是否答对，还要用带参考答案的任务。</p>

    <h4 id="kv-longbench" tabIndex={-1}>同样平均 4 位，分给哪些层有影响吗？</h4>
    <table className="kv-serving-table kv-result-table kv-scores">
      <caption>Qwen2.5-7B-Instruct 在 LongBench 的 20 个数据集上的平均分，越高越好</caption>
      <thead><tr><th scope="col">缓存配置</th><th scope="col">平均位宽</th><th scope="col">平均分</th></tr></thead>
      <tbody>
        <tr><th scope="row">BF16 基线</th><td>16 位</td><td>0.7956</td></tr>
        <tr><th scope="row">每层统一 4 位</th><td>4 位</td><td>0.6343</td></tr>
        <tr><th scope="row">按层分配（KVTuner）</th><td>4 位</td><td>0.7960</td></tr>
      </tbody>
    </table>
    <p>两种低位配置都按 token 做非对称量化。逐层分配的平均分接近基线，不能据此断言优于基线。平均位宽只计 K 和 V 的编码，还要另算缩放系数和对齐开销。<a href={kvTunerTable} target="_blank" rel="noreferrer">KVTuner 表 7 下半部</a></p>

    <KvShareLink to={analysisLink("model-quality") + "#kv-longbench"} label="复制 LongBench 链接" />
    <h4 id="kv-ruler" tabIndex={-1}>同样换成 FP8，每个模型都能保持质量吗？</h4>
    <p>在 Intel Arc Pro B70 的社区测试中，固定 FP8 权重，把 BF16 缓存换成 FP8。10 个模型里有 8 个的 RULER 综合分变化在 ±0.013 以内。DeepSeek-R1-Distill-Qwen-7B 在单卡、4K 上下文下却从 <strong>0.5291 降到 0.0891</strong>。报告未给出重复运行的波动范围，选型时应逐个检查目标模型。<a href="https://huggingface.co/blog/kushal-mittal/fp8-kvcache-intel-b70#52-accuracy-ruler-benchmark-results" target="_blank" rel="noreferrer">Mittal 等 §3、§5.2 图 5</a></p>

    <KvShareLink to={analysisLink("model-quality") + "#kv-ruler"} label="复制 RULER 链接" />
    <h4 id="kv-mrcr" tabIndex={-1}>越接近上下文上限，结果还稳定吗？</h4>
    <p>MRCR 要求模型在多轮对话里找回指定的回答。vLLM 同时把 KV 缓存和注意力计算改为 FP8。Qwen3-30B-A3B-Instruct-2507 测到 256K 时，在权重和激活为 BF16 的设置下，得分曲线下面积约为基线的 94%，最长的几档差距更明显。</p>
    <p>94% 描述多档长度的综合表现，不能读成 256K 处的答对率，也无法单独归因于缓存。对自己的长文服务，应按输入长度和目标段落位置分别评分。<a href={kvFp8Benchmark.url.split("#")[0] + "#long-context-evaluations"} target="_blank" rel="noreferrer">vLLM 图 9–11，重点看图 10</a></p>

    <KvShareLink to={analysisLink("model-quality") + "#kv-mrcr"} label="复制 MRCR 链接" />
    <h4 id="kv-pairs" tabIndex={-1}>多答对 3 题，有多少道题的对错真的变了？</h4>
    <p>{kvAscendBenchmark.conditions}同一批 MMLU-Pro 200 题各跑一轮，默认缓存答对 142 题，动态 INT8 答对 145 题。</p>
    <table className="kv-serving-table kv-result-table kv-pairs">
      <caption>逐题对照。行是 BF16 结果，列是动态 INT8 结果</caption>
      <thead><tr><th scope="col">题数</th><th scope="col">INT8 对</th><th scope="col">INT8 错</th></tr></thead>
      <tbody>
        <tr><th scope="row">BF16 对</th><td>121</td><td><strong>21</strong></td></tr>
        <tr><th scope="row">BF16 错</th><td><strong>24</strong></td><td>34</td></tr>
      </tbody>
    </table>
    <p>有 21 题由对变错，24 题由错变对。按原记录复算，合计 45 题改变了对错。每组都有 21 题达到输出上限，均计入分母。单轮变化不足以证明质量等价或稳定提升。<a href={kvAscendBenchmark.quickTest} target="_blank" rel="noreferrer">核对逐题结果与截断记录</a></p>
    <div className="kv-guide-links">
      <KvShareLink to={analysisLink("model-quality") + "#kv-pairs"} label="复制逐题对照链接" />
      <Link to={kvTopicPath + "#kv-error"}>看误差怎样改变加权结果</Link>
      <Link to={analysisLink("serving-benefit") + "#kv-ascend-results"}>看同一批题花了多久</Link>
    </div>
  </section>;
}
