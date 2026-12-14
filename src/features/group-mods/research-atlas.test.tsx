import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { mergeResearchSearch } from "./full-mod-search";
import { comparisonSearchText, comparisonLabels, comparisonTypes, countResearchComparisons, findComparisonByRelation, researchComparisons } from "./research-comparisons";
import GroupMods from "../../pages/GroupMods";
import { rsiProblems } from "../../pages/rsi-analysis";
import { sparseKvProblems } from "../../pages/sparse-kv-data";
import screening from "../../../data/group-research/research-screening.v1.json";
import index from "../../../public/group-research/index.json";
import { filterResearchMods, isResearchAtlasRoute, researchAtlas, researchHref } from "./research-atlas";
import { modTopicProblems, relatedResearchMods, researchTopicLinks } from "./research-topics";
import TopicDetailLayout from "../../pages/TopicDetailLayout";
import { ACLGRAPH_PROBLEMS } from "../../pages/aclgraph-analysis";
import { directions } from "../../pages/control-plane-directions";
import parallelProblems from "../../pages/distributed-parallel-data/problems.json";
import { INFERENCE_DIAGNOSIS_PROBLEMS } from "../../pages/inference-diagnosis";
import { KV_EVICTION_PROBLEMS } from "../../pages/kv-eviction-data";
import { kvQuantizationProblems } from "../../pages/kv-quantization-data";
import { pdProblems } from "../../pages/pd-disaggregation-data";
import { PIPELINE_PROBLEMS } from "../../pages/pipeline-reordering";
import { specDecProblems } from "../../pages/specdec-analysis";
import operatorProblems from "../../../topics/operator-optimization/problems.json";
import sloProblems from "../../../topics/slo-inference-execution/problems.json";
import topicIndex from "../../../public/word-reports/topics.json";

const render = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}><GroupMods /></MemoryRouter>);

describe("navigation between MODs and research topics", () => {
  it("shows the topic on directory cards and a link to the question in the detail", () => {
    const directory = render("/group-mods?search=BidKV");
    expect(directory).toMatch(/<a(?=[^>]*class="gm-badge")(?=[^>]*href="\/topics\/kv-eviction")[^>]*>KV 缓存驱逐<\/a>/);
    const detail = render("/group-mods?researchMod=bidkv");
    expect(detail).toContain("专题与对应问题");
    expect(detail).toMatch(/href="\/topics\/kv-eviction"[^>]*>KV 缓存驱逐<\/a>/);
    expect(detail).toContain('href="/topics/kv-eviction?view=analysis&amp;problem=running"');
    expect(detail).toContain("下一轮缓存不够时，应该抢占哪个运行请求？");
    expect(render("/group-mods?researchMod=pyramidkv-ascend-migration")).toContain("/topics/sparse-kv?view=analysis&amp;problem=native-selection");
  });

  it("keeps each link tied to a registered MOD and an existing topic problem or chapter", () => {
    const problemsByTopic: Record<string, readonly { id: string }[]> = {
      aclgraph: ACLGRAPH_PROBLEMS,
      "sparse-kv": sparseKvProblems,
      rsi: rsiProblems,
      "distributed-inference-control-plane": directions.map(([id]) => ({ id })),
      "distributed-parallel-optimization": parallelProblems,
      "inference-diagnosis": INFERENCE_DIAGNOSIS_PROBLEMS,
      "kv-eviction": KV_EVICTION_PROBLEMS,
      "kv-quantization": kvQuantizationProblems,
      "pd-disaggregation": pdProblems,
      "operator-optimization": operatorProblems,
      "pipeline-reordering": PIPELINE_PROBLEMS,
      "slo-inference-execution": sloProblems,
      "speculative-decoding": specDecProblems,
    };
    const modIds = new Set(researchAtlas.mods.map(mod => mod.id));
    const publishedTopics = new Map(topicIndex.topics.map(topic => [topic.id, topic.title]));
    publishedTopics.set("pipeline-reordering", "流水线优化");
    for (const id of Object.keys(modTopicProblems)) {
      expect(modIds.has(id), id).toBe(true);
      const { topics, problems } = researchTopicLinks(id);
      expect(problems.length, id).toBeGreaterThan(0);
      expect(new Set(problems.map(problem => problem.href)).size, id).toBe(problems.length);
      for (const topic of topics) {
        expect(topic.name).toBe(publishedTopics.get(topic.id));
        const relatedMod = relatedResearchMods(topic.id).find(mod => mod.id === id);
        expect(relatedMod?.href).toBe(`/group-mods?researchMod=${id}`);
        expect(relatedMod?.problems).toEqual(problems.filter(problem => problem.topicId === topic.id));
      }
      for (const problem of problems) {
        const query = new URLSearchParams(problem.search);
        const target = query.get("problem") ?? query.get("view");
        expect(problemsByTopic[problem.topicId]?.some(entry => entry.id === target), problem.href).toBe(true);
        expect(problem.question.trim() && problem.basis.trim(), problem.href).toBeTruthy();
      }
    }
  });

  it("keeps every imported topic association on a current problem or chapter", () => {
    const links = [...index.modSearchIndex, ...index.previewTopics];
    expect(new Set(links.map(row => row.componentId)).size).toBe(57);
    for (const row of links) {
      const targets = researchTopicLinks(row.componentId).topics.map(topic => topic.id);
      expect(targets, row.componentId).toEqual(expect.arrayContaining(row.topicIds));
    }
  });

  it("shows related MODs on the current topic without adding the section to pinned versions", () => {
    const renderTopic = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>
      <Routes><Route path="/topics/:topicId" element={<TopicDetailLayout title="专题" subtitle="简介" sections={[]}>
        <p>专题正文</p>
      </TopicDetailLayout>} /></Routes>
    </MemoryRouter>);
    const topic = renderTopic("/topics/kv-eviction");
    expect(topic).toContain('aria-controls="topic-related-mods"');
    expect(topic.indexOf('id="topic-related-mods"')).toBeGreaterThan(topic.indexOf("专题正文"));
    expect(topic).toMatch(/href="\/group-mods\?researchMod=bidkv"[^>]*>BidKV 缓存抢占策略<\/a>/);
    expect(renderTopic("/topics/rsi")).toContain("researchMod=vllm-hust-extension-manager");
    expect(renderTopic("/topics/rsi?view=report&version=fixed")).not.toContain("topic-related-mods");
    expect(renderTopic("/topics/aclgraph?view=report&version=fixed")).not.toContain("topic-related-mods");
  });
});

describe("research overview and preserved snapshot routes", () => {
  it("opens the research overview by default and retains explicit historical and community URLs", () => {
    expect(isResearchAtlasRoute("/group-mods", new URLSearchParams())).toBe(true);
    expect(isResearchAtlasRoute("/group-mods/", new URLSearchParams("team=other"))).toBe(true);
    for (const query of ["snapshot=fixed", "view=community", "view=history", "stage=decode", "relation=rel-a", "q=fixture"]) {
      expect(isResearchAtlasRoute("/group-mods", new URLSearchParams(query))).toBe(false);
    }
    expect(isResearchAtlasRoute("/group-mods/bidkv", new URLSearchParams())).toBe(false);
    expect(isResearchAtlasRoute("/group-mods/questions", new URLSearchParams())).toBe(false);
  });

  it("retains all components once and the original two team counts", () => {
    expect(researchAtlas.mods).toHaveLength(84);
    const global = mergeResearchSearch(researchAtlas, [], comparisonSearchText);
    expect(global).toHaveLength(84);
    expect(global.find(mod => mod.componentId === "superload")?.href).toBe("/group-mods?researchMod=superload");
    expect(new Set(researchAtlas.mods.map(mod => mod.id)).size).toBe(84);
    expect(filterResearchMods(researchAtlas, new URLSearchParams())).toHaveLength(84);
    expect(filterResearchMods(researchAtlas, new URLSearchParams("team=ours"))).toHaveLength(68);
    expect(filterResearchMods(researchAtlas, new URLSearchParams("team=other"))).toHaveLength(15);
    expect(researchAtlas.categories).toHaveLength(10);
    expect(researchAtlas.mods.every(mod => researchAtlas.categories.some(category => category.id === mod.classification))).toBe(true);
    expect(researchAtlas.mods.filter(mod => mod.legacyAvailable).map(mod => mod.id).sort())
      .toEqual(index.modSearchIndex.map(mod => mod.componentId).sort());
    expect(screening.mods.map(mod => mod.id)).toEqual(researchAtlas.mods.map(mod => mod.id));
    expect(researchAtlas.mods.map(mod => mod.id)).not.toContain("concur-controller-mod");
  });

  it("keeps FIA separate from registered MODs and teams, and routes snapshots explicitly", () => {
    const id = "ascend-fia-decode-replay";
    const directory = render("/group-mods?team=unknown&registryStatus=repository_claimed");
    expect(directory.match(/<article /g)).toHaveLength(1);
    expect(directory).toContain("仅仓库声明");
    expect(directory).toContain("归属未确认 1");
    expect(directory).toContain("researchMod=" + id);
    expect(render("/group-mods?registryStatus=implemented")).not.toContain("researchMod=" + id);
    const detail = render("/group-mods?researchMod=" + id);
    for (const text of ["仅为仓库声明", "hellolazy1024", "单卡 910B2", "Qwen3 BF16 离线", "32 token", "4.68%", "默认关闭",
      "e4488783eb1150f030094058feec8feae5337082/MOD_METADATA.json", "problem=shared-prefix-hbm-reads", "problem=p2"])
      expect(detail).toContain(text);
    expect(render("/group-mods?researchMod=" + id + "&section=compare")).toContain("没有同条件对测");
    expect(render("/group-mods?snapshot=" + index.currentSnapshotId)).toContain("正在核验并打开组内 MOD 数据");
    const superload = render("/group-mods?researchMod=superload");
    for (const text of ["打包前的连接器入口", "固定 8 页", "378 MiB", "192 个计时请求", "增 16.6%"]) expect(superload).toContain(text);
  });

  it("shows all 84 research cards in the original directory and opens a full profile", () => {
    const directory = render("/group-mods");
    expect(directory.match(/<article /g)).toHaveLength(84);
    expect(directory).toContain('class="gm-stage-distribution"');
    expect(directory).toContain('class="gm-filters"');
    expect(directory).toContain('class="gm-grid"');
    for (const mod of researchAtlas.mods) {
      expect(directory).toContain('aria-label="' + mod.displayName + '"');
      expect(Object.values(mod.summary).every(text => text.trim().length > 0)).toBe(true);
    }
    const article = render("/group-mods?researchMod=unified-communication-migration");
    for (const text of ["统一通信", "其他老师组", "王雄", "马川湖", "团队贡献与项目关系", "张书豪提供集成协助"]) {
      expect(article).toContain(text);
    }
    const filtered = filterResearchMods(researchAtlas, new URLSearchParams({ team: "other", category: "投机解码", registryStatus: "implemented_restricted" }));
    expect(filtered.map(mod => mod.id)).toContain("diffspec");
    expect(filtered.every(mod => mod.team === "other" && mod.registryStatus === "implemented_restricted" && mod.classification === "投机解码")).toBe(true);
    expect(render("/group-mods?search=zz-no-such-mod")).not.toContain("<article");
  });

  it("uses verified HTTPS references and records unavailable local material without device paths", () => {
    const serialized = JSON.stringify(researchAtlas);
    expect(serialized).not.toMatch(/file:\/|[A-Za-z]:[\\/]+Users|peng[\\/]+Documents/);
    for (const mod of researchAtlas.mods) {
      expect(mod.sources.length).toBeGreaterThan(0);
      for (const source of mod.sources) {
        if (!source.url) expect(source.availability).toBe("local-only");
        else {
          const url = new URL(source.url);
          expect(url.protocol).toBe("https:");
          expect(url.username + url.password).toBe("");
        }
      }
    }
  });

  it("combines research direction, team and normalized multiword searches", () => {
    expect(filterResearchMods(researchAtlas, new URLSearchParams({ search: "ＢｉｄＫＶ 抢占" })).map(mod => mod.id)).toEqual(["bidkv"]);
    expect(filterResearchMods(researchAtlas, new URLSearchParams({ search: "BidKV", team: "other" }))).toEqual([]);
    expect(filterResearchMods(researchAtlas, new URLSearchParams({ category: "投机解码", team: "other" })).map(mod => mod.id)).toContain("diffspec");
  });

  it("preserves research filters through detail and return links", () => {
    const query = new URLSearchParams({ team: "ours", category: "请求路由与调度", search: "缓存" });
    const detail = researchHref(query, { researchMod: "bidkv" });
    expect(new URLSearchParams(detail.split("?")[1]).get("category")).toBe("请求路由与调度");
    const back = researchHref(new URLSearchParams(detail.split("?")[1]), { researchMod: null });
    expect(back).toBe("/group-mods?" + query.toString());
  });

  it("shows professional summaries and keeps the existing community and paper association entry", () => {
    const html = render("/group-mods?researchMod=bidkv");
    for (const text of ["背景与问题", "核心思想", "效果与适用范围", "团队贡献与项目关系", "材料依据"]) expect(html).toContain(text);
    expect(html).toContain("researchMod=bidkv&amp;section=compare");
    const kv = render("/group-mods?researchMod=quantized-kv-cache-migration&section=compare");
    for (const text of ["KIVI 论文", "Octave", "3.56×", "待实验验证"]) expect(kv).toContain(text);
    const newMod = render("/group-mods?researchMod=superload&section=compare");
    expect(newMod).toContain("Bidaw");
    expect(newMod).toContain("CALVO");
    expect(render("/group-mods?researchMod=missing")).toContain("未找到该研究组件");
  });

  it("retains main's PyramidKV short-input validation in both MOD detail views", () => {
    for (const section of ["", "&section=compare"]) {
      const detail = render("/group-mods?researchMod=pyramidkv-ascend-migration" + section);
      expect(detail).toContain("短输入未触发 PyramidKV 压缩");
      expect(detail).toContain("两组压缩提交均为 0");
      expect(detail).toContain("pyramidkv-rc2-mmlu-20261201/contract.json");
    }
  });

  it("has a sourced review for every MOD and a recheck for every carried-over reference", () => {
    expect(researchComparisons.size).toBe(researchAtlas.mods.length);
    expect([...researchComparisons.keys()].sort()).toEqual(researchAtlas.mods.map(mod => mod.id).sort());
    const all = [...researchComparisons.values()];
    expect(all.flatMap(item => item.sources.filter(source => source.relationId))).toHaveLength(14);
    for (const record of all) {
      expect(record.localSources.length).toBeGreaterThan(0);
      expect(record.axis).toBeTruthy();
      expect(record.reason).toBeTruthy();
      expect(record.sources.some(source => source.decisive)).toBe(true);
      expect(new Set(record.sources.map(source => source.url)).size).toBe(record.sources.length);
      expect(record.sources.every(source => source.condition.trim() && new URL(source.url).protocol === "https:")).toBe(true);
    }
    const recheck = findComparisonByRelation("rel-kvm-66558");
    expect(recheck?.modId).toBe("kv-materialization-arrival-control");
    const draft = recheck?.sources.find(item => item.relationId === "rel-kvm-66558");
    expect(draft?.version).toContain("未合并");
    expect(draft?.condition).toContain("Apple Silicon CPU");
    expect(render("/group-mods?researchMod=gdn-state-codec&section=compare")).toContain("不能当同类编解码器");
    expect(render("/group-mods?view=research-community")).not.toContain("查看原有社区对照快照");
    expect(render("/group-mods?view=research-community&search=%2366558")).toContain("1 / 84");
    expect(render("/group-mods?researchMod=ascend-adaptive-quantized-kv&section=compare")).toContain("为什么暂未建立对照");
  });

  it("applies the new review counts to every comparison filter and direction", () => {
    const expected = { direct: 27, provenance: 12, context: 43, no: 2 };
    expect(countResearchComparisons()).toEqual(expected);
    const directory = render("/group-mods?view=research-community");
    expect(directory).not.toContain("有据对照");
    for (const kind of comparisonTypes) {
      expect(directory).toContain(comparisonLabels[kind] + "（" + expected[kind] + "）");
      const filtered = render("/group-mods?view=research-community&comparison=" + kind);
      expect(filtered.match(/<article /g)).toHaveLength(expected[kind]);
    }
    const query = new URLSearchParams({view: "research-community", team: "other", category: "KV 缓存与推理状态管理"});
    const otherKv = filterResearchMods(researchAtlas, query);
    const relevant = countResearchComparisons(otherKv.map(mod => mod.id));
    const filtered = render("/group-mods?" + query);
    for (const kind of comparisonTypes) expect(filtered).toContain(comparisonLabels[kind] + "（" + relevant[kind] + "）");
  });

  it("explains what each comparison label represents", () => {
    for (const modId of ["bidkv", "request-throttling-controller", "traceloom", "ascend-adaptive-quantized-kv"]) {
      const html = render("/group-mods?researchMod=" + modId + "&section=compare");
      expect(html).toContain("社区对照结论与依据");
      expect(html).toContain("可以比较的部分");
    }
  });

  it("keeps the comparator, workload results and pinned evidence together", () => {
    const throttling = render("/group-mods?researchMod=request-throttling-controller&section=compare");
    for (const text of ["7,427.39", "4,994.27", "5,176.06", "96.49%", "0d8560a405a80c6f9cd7606e783749770a65ae55"]) {
      expect(throttling).toContain(text);
    }
    expect(throttling).toContain(comparisonLabels.provenance);
    const vspec = render("/group-mods?researchMod=vspec&section=compare");
    for (const text of ["Target-only", "1.518×", "1.499×", "188/200 → 182/200"]) expect(vspec).toContain(text);
    const core = render("/group-mods?researchMod=core-attention-boundary&section=compare");
    for (const text of ["24,696 → 27,814", "67.98 → 70.52", "10/10 → 8/10", "双 rank 搜索分支生效待证"]) expect(core).toContain(text);
  });
});
