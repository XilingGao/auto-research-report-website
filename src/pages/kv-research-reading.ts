type ResearchPaper = [name: string, venue: string, year: number, question: string, url: string];

type ResearchCategory = {
  category: string;
  question: string;
  scene: string;
  progress: string;
  opportunity: string;
  related: string[];
  papers: ResearchPaper[];
  cases: string[];
};

export const researchCategories = {
  sharing: {
    category: "跨请求共享与重复开销", question: "共享了一份 KV，同一块数据还会被读几遍？",
    scene: "两位读者上传同一份手册，服务端可能重复算两次前缀、分配两份显存，或在同一批解码里反复读取同一份数据。三个环节可以独立产生开销。",
    progress: "SGLang 在前缀树中查找相同路径，vLLM 用块哈希共享物理页。ChunkAttention 再组织一组查询共同读取共享块。输入身份、权限和块边界共同限定可共享范围。",
    opportunity: "在相同批量下逐步增加共同前缀长度，对比分配页数、跳过的预填充位置和注意力读字节。先判断瓶颈在哪个环节，再选择索引或算子优化。",
    related: ["LazyAttention"],
    cases: ["q1"],
    papers: [
      ["SGLang", "NeurIPS", 2024, "用基数树寻找并复用公共前缀", "https://proceedings.neurips.cc/paper_files/paper/2024/hash/724be4472168f31ba1c9ac630f15dec8-Abstract-Conference.html"],
      ["ChunkAttention", "ACL", 2024, "多个请求怎样一起读取共享块", "https://aclanthology.org/2024.acl-long.623/"],
    ],
  },
  context: {
    category: "上下文依赖与复用范围", question: "相同的文本换了前文、位置或模型，哪些状态仍可用？",
    scene: "用户从历史会话中间改写问题，或同一段手册出现在不同地区条款之后。存储层能认出相同 token，模型还需要能接续的历史状态。",
    progress: "Marconi 处理混合模型缺少循环状态的精确恢复。文档复用则分别处理位置、前文与模型变化。对齐位置可以修正旋转偏移，不能保证深层状态和新上下文一致。",
    opportunity: "固定输入长度和模型，分开测量恢复点缺失、前文替换和位置偏移。标出哪些状态可精确沿用，哪些需要修复，哪些条件下必须回退到完整计算。",
    related: ["SGLang"],
    cases: ["q2", "q6"],
    papers: [
      ["Marconi", "MLSys", 2025, "混合模型从哪个共同状态继续执行", "https://proceedings.mlsys.org/paper_files/paper/2025/hash/7c180af017258d239bac6248d1eb26ac-Abstract-Conference.html"],
      ["LazyAttention", "ICML", 2026, "延后位置编码，让多个逻辑位置共享一份物理 KV", "https://proceedings.mlr.press/v306/xia26f.html"],
      ["CacheBlend", "EuroSys", 2025, "拼接文档块时选择哪些 token 补算", "https://doi.org/10.1145/3689031.3696098"],
      ["EPIC", "ICML", 2025, "在不同位置使用预先计算的文本块", "https://proceedings.mlr.press/v267/hu25j.html"],
      ["KVLink", "NeurIPS", 2025, "连接独立编码的文档，恢复跨文档注意力", "https://proceedings.neurips.cc/paper_files/paper/2025/hash/c217d123885341853cecbdd2be809983-Abstract-Conference.html"],
      ["RelayCaching", "ICML", 2026, "将上一个智能体生成时的 KV 用于下一次输入", "https://proceedings.mlr.press/v306/geng26a.html"],
      ["CacheSlide", "FAST", 2026, "可变片段导致位置变化时怎样复用固定片段", "https://www.usenix.org/conference/fast26/presentation/liu-yang"],
      ["DroidSpeak", "NSDI", 2026, "同一基座的微调模型之间能共享哪些层", "https://www.usenix.org/conference/nsdi26/presentation/liu-yuhan"],
    ],
  },
  storage: {
    category: "缓存驻留与取回成本", question: "该为哪段状态占用显存，什么时候取回比重算划算？",
    scene: "显存里只剩几页可用，接下来要读的是热会话还是新手册？如果旧页已经移到主机或远端，命中后还要等多久？",
    progress: "轨迹统计和工作流预测帮助选择保留对象。CacheGen 减少字节，IMPRESS 减少读取位置，Cake 将一部分读取与重算重叠。每种方法节省的资源各不相同。",
    opportunity: "先固定执行副本和总容量，再改变接纳顺序、带宽与预取提前量。对齐传输完成、设备可消费、计算开始三个时刻，找出重算更快的条件。",
    related: ["Marconi", "Mooncake"],
    cases: ["q3", "q5"],
    papers: [
      ["CacheGen", "SIGCOMM", 2024, "怎样压缩 KV 以缩短网络回载时间", "https://doi.org/10.1145/3651890.3672274"],
      ["KVCache Cache in the Wild", "USENIX ATC", 2025, "线上复用间隔与频率如何影响淘汰策略", "https://www.usenix.org/conference/atc25/presentation/wang-jiahao"],
      ["IMPRESS", "FAST", 2025, "分层存储中优先取回哪些前缀 KV", "https://www.usenix.org/conference/fast25/presentation/chen-weijian-impress"],
      ["KVFlow", "NeurIPS", 2025, "利用工作流顺序决定保留和预取时机", "https://proceedings.neurips.cc/paper_files/paper/2025/hash/b7971d31a7d5eb0f1eed2f8f6f368195-Abstract-Conference.html"],
    ],
  },
  routing: {
    category: "缓存局部性与负载均衡", question: "有缓存的副本正在排队，这次请求发给谁？",
    scene: "手册已经缓存在副本 A，但 A 正在排队。副本 B 立即能运行，却要重新处理手册，或把缓存搬到本地。",
    progress: "Parrot 利用应用依赖组织执行，Preble 与 LMetric 结合缓存和负载选副本，Mooncake 把可选路径扩展到跨节点取回。目录更新延迟仍可能使预计命中落空。",
    opportunity: "回放同一批请求，分别改变并发、热点比例和目录延迟。记录各副本实际排队时间和重新计算的长度，检查命中收益有没有被尾部等待抵消。",
    related: ["CacheGen"],
    cases: ["q4"],
    papers: [
      ["Parrot", "OSDI", 2024, "利用应用调用之间的依赖组织执行", "https://www.usenix.org/conference/osdi24/presentation/lin-chaofan"],
      ["Preble", "ICLR", 2025, "在多副本间同时考虑前缀共享和负载", "https://openreview.net/pdf?id=meKEKDhdnx"],
      ["Mooncake", "FAST", 2025, "围绕分布式 KV 存储安排请求执行", "https://www.usenix.org/conference/fast25/presentation/qin"],
      ["LMetric", "OSDI", 2026, "把待算的输入长度和副本批大小一起计入路由", "https://www.usenix.org/conference/osdi26/presentation/zhang-dingyan"],
    ],
  },
} satisfies Record<string, ResearchCategory>;

export type ResearchCategoryKey = keyof typeof researchCategories;

export const researchOrder = ["sharing", "context", "storage", "routing"] as const;
export const representativePaperCount = researchOrder.reduce((total, key) => total + researchCategories[key].papers.length, 0);

export function matchingReadings(keyword: string) {
  const term = keyword.trim().toLowerCase();
  if (!term) return [];
  return researchOrder.flatMap(key => researchCategories[key].papers
    .filter(([name, , , focus]) => (name + " " + focus).toLowerCase().includes(term))
    .map(paper => ({ key, paper })));
}
