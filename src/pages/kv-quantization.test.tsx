// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import KvQuantizationExample from "./KvQuantizationExample";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import index from "../../public/word-reports/topics.json";
import TopicPages, { type TopicIndex } from "./TopicPages";
import { filterAclGraphProblems } from "./AclGraphAnalysis";
import { validateAclGraphProblems } from "./aclgraph-analysis";
import { kiviWindowSources, kvAscendBenchmark, kvFp8Benchmark, kvQuantizationProblems, kvQueryFusionBenchmark } from "./kv-quantization-data";

function topicRoute(path: string) {
  return <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/topics/:topicId" element={<TopicPages index={index as unknown as TopicIndex} />} />
    </Routes>
  </MemoryRouter>;
}

function renderTopic(path: string) {
  return renderToStaticMarkup(topicRoute(path));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("KV cache quantization topic", () => {
  it("uses source-backed, individually searchable cards", () => {
    expect(validateAclGraphProblems(kvQuantizationProblems)).toEqual([]);
    for (const problem of kvQuantizationProblems) {
      for (const card of [...problem.papers, ...problem.prs]) {
        expect(card.url).toMatch(/^https:\/\//);
        expect(card.evidenceRefs.every(ref => ref.sourceUrl && ref.quoteExcerpt.startsWith("摘要｜"))).toBe(true);
      }
      for (const pr of problem.prs) {
        const matches = filterAclGraphProblems(kvQuantizationProblems, "pr", String(pr.number));
        expect(matches.flatMap(match => match.prs.map(card => card.id))).toEqual([pr.id]);
      }
    }
  });

  it("links the guide's latency comparison to the service question and its original benchmark", () => {
    const guide = renderTopic("/topics/kv-quantization");
    expect(guide).toContain("7.81 GiB");
    expect(guide).toContain("8.10 ms");
    expect(guide).toContain('href="/topics/kv-quantization?view=analysis&amp;problem=serving-benefit"');
    expect(guide).toContain(`href="${kvFp8Benchmark.url}"`);

    const analysis = renderTopic("/topics/kv-quantization?view=analysis&problem=serving-benefit");
    expect(analysis).toContain(`href="${kvFp8Benchmark.url}"`);
    expect(analysis).toContain('problem=serving-benefit&amp;card=paper-rethinking');
    expect(analysis).toContain('problem=serving-benefit&amp;card=pr-vllm-33695');
  });

  it("states the task, inputs, output and constraints in each paper's first section", () => {
    for (const topicProblem of kvQuantizationProblems) {
      for (const paper of topicProblem.papers) {
        const html = renderTopic(`/topics/kv-quantization?view=analysis&problem=${topicProblem.id}&card=${paper.id}`);
        expect("question" in paper.problem).toBe(true);
        const definition = html.match(/<section[^>]*aria-labelledby="acl-v2-problem"[^>]*>([\s\S]*?)<\/section>/)?.[1];
        expect(definition).toContain("1. 问题定义");
        for (const label of ["输入", "输出", "约束"]) expect(definition).toContain(`<dt>${label}</dt>`);
        expect(definition).not.toContain("已有 Gap");
      }
    }
  });

  it("keeps the outlier in its own pair and rounds exact half-steps up", () => {
    render(<KvQuantizationExample />);
    const readRow = (value: string) => {
      const row = screen.getByRole("rowheader", { name: value }).closest("tr")!;
      return within(row).getAllByRole("cell").map(cell => cell.textContent);
    };
    expect(readRow("0.3")).toEqual(["1.143", "0", "0.000", "0.300"]);
    fireEvent.click(screen.getByRole("button", { name: "每两个数一组" }));
    expect(readRow("0.3")).toEqual(["0.043", "7", "0.300", "0.000"]);
    expect(readRow("0.5")).toEqual(["1.143", "0", "0.000", "0.500"]);
    fireEvent.click(screen.getByRole("button", { name: "四个数一组" }));
    fireEvent.change(screen.getByRole("slider"), { target: { value: "1.4" } });
    expect(readRow("0.3")).toEqual(["0.200", "2", "0.400", "0.100"]);
  });

  it("keeps the material query and type selected when the reader closes a search hit", () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    render(topicRoute("/topics/kv-quantization?view=analysis&panel=materials&q=%23693&kind=pr"));
    fireEvent.click(screen.getByRole("button", { name: /#693/ }));
    expect(screen.getByRole("dialog").textContent).toContain("195/200");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("#693");
    expect(screen.getByRole("button", { name: "工程 PR" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("lists takeaways in the directory and displays just the requested problem", () => {
    const analysis = "/topics/kv-quantization?view=analysis";
    const home = renderTopic(analysis);
    expect(home).toContain("panel=materials");
    expect(home).not.toContain('class="acl-problem-section"');
    for (const problem of kvQuantizationProblems) {
      expect(home).toContain(problem.gap.keyTakeaway);
      const reader = renderTopic(analysis + "&problem=" + problem.id);
      expect(reader.match(/class="acl-problem-section"/g)).toHaveLength(1);
      expect(reader).toContain('id="problem-' + problem.id + '"');
    }
  });

  it("allows browsing all material and filtering before entering a search term", () => {
    const path = "/topics/kv-quantization?view=analysis&panel=materials";
    const all = renderTopic(path);
    const papers = renderTopic(path + "&kind=paper");
    for (const problem of kvQuantizationProblems) {
      for (const paper of problem.papers) expect(papers).toContain(paper.title);
      for (const pr of problem.prs) {
        expect(all).toContain(pr.displayTitle);
        expect(papers).not.toContain(pr.displayTitle);
      }
    }
    const match = renderTopic(path + "&kind=pr&q=%23693");
    expect(match).toContain("MMLU-Pro、GSM8K");
    expect(match).not.toContain("KIVI: A Tuning-Free");
  });

  it("connects the reading aids to the canonical evidence cards and source", () => {
    const granularity = renderTopic("/topics/kv-quantization?view=analysis&problem=quantization-granularity");
    const grouping = granularity.match(/<figure[^>]*aria-labelledby="kv-grouping-title"[^>]*>([\s\S]*?)<\/figure>/)?.[1];
    expect(grouping).toContain("K 按通道，同一列一组");
    expect(grouping).toContain("V 按 token，同一行一组");
    expect(grouping).toContain("problem=quantization-granularity&amp;card=paper-kivi");

    const service = renderTopic("/topics/kv-quantization?view=analysis&problem=serving-benefit");
    const serving = service.match(/<section[^>]*aria-labelledby="kv-serving-metrics-title"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    expect(serving).toContain("problem=paged-layout&amp;card=pr-ascend-11228");
    expect(serving).toContain("problem=attention-consumption&amp;card=pr-vllm-24914");
    expect(serving).toContain("problem=serving-benefit&amp;card=paper-rethinking");
    expect(serving).toContain(kvQueryFusionBenchmark.url);
    expect(serving).toContain(kvQueryFusionBenchmark.medianItl);
    expect(serving).toContain(kvQueryFusionBenchmark.medianTtft);
  });

  it("shows the page lifecycle before the paging analysis and links to the guide and PR", () => {
    const analysis = renderTopic("/topics/kv-quantization?view=analysis&problem=paged-layout");
    const paging = analysis.slice(analysis.indexOf('id="problem-paged-layout"'));
    const intro = paging.slice(0, paging.indexOf('class="acl-gap-panel"'));
    expect(intro).toContain('aria-labelledby="kv-page-figure-title"');
    expect(intro).toContain("A 的第 2 页");
    expect(intro).toContain("B 的第 1 页");
    expect(intro).toContain('href="/topics/kv-quantization#kv-cache-reading"');
    expect(intro).toContain("problem=paged-layout&amp;card=pr-ascend-18485");

    const guide = renderTopic("/topics/kv-quantization#kv-cache-reading");
    expect(guide).toContain('id="kv-cache-reading"');
    expect(guide).toContain("同一份历史 KV，三种用法");
  });

  it("opens a source card from a direct link in the normal topic route", () => {
    const html = renderTopic("/topics/kv-quantization?view=analysis&problem=paged-layout&card=pr-ascend-11228");
    expect(html).toContain("<h1>KV Cache 量化</h1>");
    expect(html).toContain('id="problem-paged-layout"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain("为昇腾 A3 稀疏注意力接入打包的 C8 KV 布局");
    expect(html).toContain('href="https://github.com/vllm-project/vllm-ascend/pull/11228"');
  });

  it("distinguishes the two prefill window policies and links each to its source", () => {
    const html = renderTopic("/topics/kv-quantization?view=analysis&problem=quantization-granularity");
    expect(html).toContain("KIVI 作者的 Llama 实现</th><td>128 / 8</td><td>8 / 128</td>");
    expect(html).toContain("昇腾插件的 KIVI INT4 实现</th><td>128 / 8</td><td>128 / 8</td>");
    for (const url of Object.values(kiviWindowSources)) expect(html).toContain(`href="${url}"`);
  });

  it("keeps the independent GSM8K run searchable and linked separately from MMLU-Pro", () => {
    const matches = filterAclGraphProblems(kvQuantizationProblems, "pr", "GSM8K");
    expect(matches.flatMap(problem => problem.prs.map(card => card.id))).toContain("pr-hust-693");
    const html = renderTopic("/topics/kv-quantization?view=analysis&problem=serving-benefit&card=pr-hust-693");
    expect(html).toContain('role="dialog"');
    for (const url of [kvAscendBenchmark.quickTest, kvAscendBenchmark.gsm8k]) expect(html).toContain(`href="${url}"`);
    expect(html).toContain("142/200");
    expect(html).toContain("195/200");
    expect(html).toContain("PR #791");
  });

  it("connects the method and platform chapters to their questions and canonical evidence cards", () => {
    const guide = document.createElement("div");
    guide.innerHTML = renderTopic("/topics/kv-quantization");
    const chapters = [...guide.querySelectorAll(".kv-guide-nav a")].map(link => link.getAttribute("href"));
    for (const [chapter, problem] of [["kv-methods", "quantization-granularity"], ["kv-platforms", "serving-benefit"]]) {
      expect(chapters).toContain("/topics/kv-quantization#" + chapter);
      expect(guide.querySelector("#" + chapter)?.getAttribute("tabindex")).toBe("-1");
      expect(renderTopic("/topics/kv-quantization?view=analysis&problem=" + problem)).toContain("/topics/kv-quantization#" + chapter);
    }
    const methods = [...guide.querySelectorAll<HTMLAnchorElement>(".kv-methods a")];
    expect(methods.map(link => link.textContent?.trim())).toEqual(["FP8", "分层 FP8", "动态 INT8", "KVQuant", "KIVI"]);
    for (const link of methods) {
      const params = new URL(link.href).searchParams;
      const problem = kvQuantizationProblems.find(item => item.id === params.get("problem"))!;
      expect([...problem.papers, ...problem.prs].some(card => card.id === params.get("card"))).toBe(true);
    }
  });

  it("keeps the LLaMA-7B size estimates separate from perplexity for every bit width", () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const { container } = render(topicRoute("/topics/kv-quantization"));
    const chart = within(container.querySelector<HTMLElement>(".kv-quality")!);
    expect(chart.getByRole("button", { name: "3 位" }).getAttribute("aria-pressed")).toBe("true");
    const cases = [
      ["3", "12.0", "13.3", "10.87", "7.33", "5.87", "5.75"],
      ["2", "8.0", "9.3", "11,779", "3,210", "7.23", "6.01"],
      ["4", "16.0", "17.3", "5.98", "5.87", "5.72", "5.69"],
    ];
    for (const [bits, size, sparseSize, uniform, normal, dense, sparse] of cases) {
      fireEvent.click(chart.getByRole("button", { name: bits + " 位" }));
      const table = chart.getByRole("table");
      expect(table.getAttribute("aria-label")).toContain(bits + " 位");
      const cells = within(table).getAllByRole("cell").map(cell => cell.textContent);
      expect(cells).toEqual(["64.0 GB", "5.68", size + " GB", uniform, size + " GB", normal,
        size + " GB", dense, sparseSize + " GB", sparse]);
      expect(chart.getByRole("status").textContent).toContain(dense + " 降至 " + sparse);
    }
    expect(chart.getByRole("link", { name: /表 1/ }).getAttribute("href")).toMatch(/Conference\.pdf#page=7$/);
  });

  it("filters observed platform and workload pairs without inferring results for untested combinations", () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const { container } = render(topicRoute("/topics/kv-quantization"));
    const panel = within(container.querySelector<HTMLElement>(".kv-case-list")!);
    const hardware = panel.getByRole("combobox", { name: "硬件平台" });
    const load = panel.getByRole("combobox", { name: "负载类型" });
    const cases = () => [...container.querySelectorAll(".kv-case")];
    expect(cases()).toHaveLength(8);
    expect(cases().every(item => item.querySelector("a")?.getAttribute("href")?.startsWith("https://"))).toBe(true);
    fireEvent.change(hardware, { target: { value: "NVIDIA H100" } });
    fireEvent.change(load, { target: { value: "长度扫描" } });
    expect(cases()).toHaveLength(2);
    expect(cases()[1].textContent).toContain("22,109 提前到 7,659");
    fireEvent.change(load, { target: { value: "并发 8" } });
    expect(cases().map(item => item.querySelector(".kv-case-platform span")?.textContent)).toEqual(["Llama-3.1-8B", "gpt-oss-20b"]);
    fireEvent.change(hardware, { target: { value: "昇腾 910B2" } });
    expect(cases()).toHaveLength(1);
    expect(cases()[0].textContent).toContain("低 3.96% 和 12.02%");
    expect(cases()[0].querySelector("a")?.getAttribute("href")).toBe(kvAscendBenchmark.quickTest);
    fireEvent.change(load, { target: { value: "逐档加并发" } });
    expect(cases()).toHaveLength(0);
    expect(panel.getByText(/还没有这组条件的公开对照/)).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "重置筛选" }));
    expect(cases()).toHaveLength(8);
    fireEvent.change(load, { target: { value: "逐档加并发" } });
    expect(cases()[0].textContent).toContain("12 组中有 10 组");
    expect(cases()[0].textContent).toContain("第 99 百分位");
  });
});
