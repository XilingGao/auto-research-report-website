// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import golden from "../../docs/contracts/public-content-selection/golden.json";
import { capturePublicSelection, decodePublicAnchor, encodePublicAnchor, parseSourceIdentity, projectDaily, projectTopic, publicSelectionPath, resolvePublicSelection, sourceIdentity, type PublicSource } from "./public-content-source";
import PublicContentSelection, { revealPublicSelection } from "./PublicContentSelection";
import DailyReportReader from "./DailyReportReader";
import TopicResearchReport from "./TopicResearchReport";
import PublicTopicVersion from "./PublicTopicVersion";
import type { Report } from "./report-preview-data";
import type { ResearchReport } from "./topic-report";
import type { Topic } from "./TopicPages";
import * as sessionModule from "./WorkbenchSession";
import { WorkbenchApi } from "./workbench-api";

const daily = golden.daily as Report, topic = golden.topic as ResearchReport;
const sources: Record<string, PublicSource> = {
  daily: { kind: "daily", id: daily.day, version: daily.sha256 },
  topic: { kind: "topic", id: "sample", version: topic.version },
};
const blocks = { daily: projectDaily(daily), topic: projectTopic(topic) };
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.getSelection()?.removeAllRanges(); });

describe("shared public text contract", () => {
  it("matches the independently specified Golden projections", () => {
    expect(Object.fromEntries(blocks.daily)).toEqual(golden.dailyBlocks);
    expect(Object.fromEntries(blocks.topic)).toEqual(golden.topicBlocks);
  });
  it.each(golden.invalidAnchors)("rejects shared invalid anchor %s", value => {
    expect(decodePublicAnchor(value)).toBeNull();
  });
  it.each(golden.invalidSources)("rejects shared invalid source %s", value => {
    expect(parseSourceIdentity(value)).toBeNull();
  });
  it.each(golden.selections)("round-trips $kind $pointer [$start,$end)", row => {
    const source = sources[row.kind];
    const target = { dailyReportId: sourceIdentity(source), anchor: encodePublicAnchor(row.pointer, row.start, row.end) };
    expect(resolvePublicSelection(source, blocks[row.kind as "daily" | "topic"], target, row.exact).highlightText).toBe(row.exact);
    expect(target.anchor).not.toMatch(/pre=|suf=|exact=/);
    expect(publicSelectionPath(target)).toContain(`version=${source.version}`);
  });
  it.each(["pre=secret", "suf=secret", "exact=secret", "s=2", "unknown=1"])("rejects extra anchor field %s", field => {
    expect(decodePublicAnchor(encodePublicAnchor("/abstract", 0, 1) + "&" + field)).toBeNull();
  });
  it("rejects unpinned sources, invalid days, mismatched excerpts and out-of-bounds positions", () => {
    expect(parseSourceIdentity("daily:2026-12-02")).toBeNull();
    expect(parseSourceIdentity(`daily:2026-02-30@${daily.sha256}`)).toBeNull();
    const target = { dailyReportId: sourceIdentity(sources.daily), anchor: encodePublicAnchor("/intro/0", 0, 2) };
    expect(() => resolvePublicSelection(sources.daily, blocks.daily, target, "伪造")).toThrow();
    expect(() => resolvePublicSelection(sources.topic, blocks.topic, target)).toThrow();
    expect(() => resolvePublicSelection(sources.daily, blocks.daily, { ...target, anchor: encodePublicAnchor("/intro/0", 0, 999) })).toThrow();
  });
});

function select(start: Node, a: number, end: Node, b: number) {
  const range = document.createRange(); range.setStart(start, a); range.setEnd(end, b);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
}
it("captures nested formatting, ignores controls, replays second occurrence, rejects cross-block and drift", () => {
  const { container } = render(<div>
    <details><summary>正文</summary><p data-report-pointer="/sections/0/paragraphs/0"><strong>重复</strong><span data-selection-ignore="true">按钮</span>{" "}<a href="#">重复</a></p></details>
    <p data-report-pointer="/abstract">摘要😀</p>
  </div>);
  const link = container.querySelector("a")!;
  select(link.firstChild!, 0, link.firstChild!, 2);
  const result = capturePublicSelection(container, sources.topic, blocks.topic)!;
  expect(result.start).toBe(3);
  expect(result.end).toBe(5);
  expect(revealPublicSelection(container, result)).toBe(true);
  expect(container.querySelector("details")!.open).toBe(true);
  expect(window.getSelection()!.toString()).toBe("重复");
  container.querySelector("strong")!.textContent = "改写";
  expect(revealPublicSelection(container, result, blocks.topic)).toBe(false);
  select(link.firstChild!, 0, container.querySelectorAll("p")[1].firstChild!, 1);
  expect(capturePublicSelection(container, sources.topic, blocks.topic)).toBeNull();
  link.textContent = "伪造";
  select(link.firstChild!, 0, link.firstChild!, 2);
  expect(() => capturePublicSelection(container, sources.topic, blocks.topic)).toThrow(/不一致/);
});

function stubWorkbenchSession() {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  const clearListeners = new Set<() => void>();
  vi.spyOn(sessionModule, "useWorkbenchSession").mockReturnValue({
    api: new WorkbenchApi(), session: {},
    onClearMemory: listener => { clearListeners.add(listener); return () => { clearListeners.delete(listener); }; },
  } as sessionModule.WorkbenchSessionState);
  return clearListeners;
}

const emojiTarget = { dailyReportId: sourceIdentity(sources.topic), anchor: encodePublicAnchor("/abstract", 2, 3) };

function publicSourceResponse(overrides: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({
    target: emojiTarget, highlightText: "😀", projectionVersion: golden.projectionVersion,
    artifactSha256: "c".repeat(64), blockPointer: "/abstract", start: 2, end: 3, ...overrides,
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

it("restores a pinned deep link and passes only server-verified text to feature callbacks", async () => {
  const clearListeners = stubWorkbenchSession();
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true"); // The real workbench retains verification.
  const request = vi.fn().mockResolvedValue(publicSourceResponse());
  vi.stubGlobal("fetch", request);
  const verified = vi.fn(), changed = vi.fn();
  const { container } = render(<MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onVerifiedSelection={verified} onSelectionChange={changed}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  await screen.findByText("已定位到该版本的原文");
  expect(window.getSelection()!.toString()).toBe("😀");
  expect(verified).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  fireEvent.click(screen.getByRole("button", { name: "核验原文" }));
  await waitFor(() => expect(verified).toHaveBeenCalledOnce());
  expect(verified.mock.calls[0][0].highlightText).toBe("😀");
  expect(String(request.mock.calls[0][0])).not.toContain("😀");
  const text = container.querySelector("p[data-report-pointer]")!.firstChild!;
  select(text, 0, text, 1); fireEvent.pointerUp(text.parentElement!);
  expect(changed.mock.lastCall![0].highlightText).toBe("摘");
  act(() => clearListeners.forEach(clear => clear()));
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(changed.mock.lastCall![0]).toBeNull();
});

it("clears the previous quote on an invalid location or a history entry without a selection", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const pinned = publicSelectionPath(emojiTarget);
  const withoutSelection = new URL(pinned, "https://example.test");
  withoutSelection.searchParams.delete("selection");
  const invalid = new URL(pinned, "https://example.test");
  invalid.searchParams.set("selection", "pub-sel:invalid");
  const changed = vi.fn();
  const router = createMemoryRouter([{ path: "/topics/:id", element:
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>,
  }], { initialEntries: [withoutSelection.pathname + withoutSelection.search, pinned] });
  render(<RouterProvider router={router} />);

  await screen.findByText("已定位到该版本的原文");
  expect(window.getSelection()!.toString()).toBe("😀");
  await act(() => router.navigate(invalid.pathname + invalid.search));
  await screen.findByText("原文位置无效");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  expect(screen.queryByRole("button", { name: "复制原文定位链接" })).toBeNull();
  expect(screen.queryByRole("button", { name: "重新定位" })).toBeNull();
  expect(window.getSelection()!.toString()).toBe("");
  expect(changed.mock.lastCall![0]).toBeNull();

  await act(() => router.navigate(-1));
  await screen.findByText("已定位到该版本的原文");
  expect(window.getSelection()!.toString()).toBe("😀");
  await act(() => router.navigate(-1));
  expect(screen.queryByRole("button", { name: "展开选文面板" })).toBeNull();
  expect(window.getSelection()!.toString()).toBe("");
  expect(changed.mock.lastCall![0]).toBeNull();
});

it.each(["removed", "hidden"] as const)("restores a valid link once the %s paragraph becomes visible", async (filter) => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const changed = vi.fn();
  const reader = (visible: boolean) => <MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
      <input aria-label="报告筛选" />
      {(visible || filter === "hidden") && <p data-report-pointer="/abstract" hidden={!visible}>摘要😀</p>}
    </PublicContentSelection>
  </MemoryRouter>;
  const { rerender } = render(reader(false));
  await screen.findByText("原文暂不可见，请清除筛选或展开正文后重试");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  expect(screen.getByRole("button", { name: "重新定位" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "复制原文定位链接" })).toBeNull();
  fireEvent.pointerUp(screen.getByRole("textbox", { name: "报告筛选" }));
  expect(screen.getByRole("button", { name: "重新定位" })).toBeTruthy();
  rerender(reader(true));

  await screen.findByText("已定位到该版本的原文");
  expect(window.getSelection()!.toString()).toBe("😀");
  expect(screen.queryByRole("button", { name: "重新定位" })).toBeNull();
  expect(changed.mock.calls.flat().filter(Boolean)).toEqual([expect.objectContaining({ target: emojiTarget })]);
});

it("can manually retry a valid link without a reader DOM change", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const selection = vi.spyOn(document, "getSelection").mockReturnValue(null);
  render(<MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  await screen.findByText("原文暂不可见，请清除筛选或展开正文后重试");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  selection.mockRestore();
  fireEvent.click(screen.getByRole("button", { name: "重新定位" }));
  await screen.findByText("已定位到该版本的原文");
  expect(window.getSelection()!.toString()).toBe("😀");
});

it.each(["cancel", "session clear", "navigation"] as const)("abandons a pending location on %s", async (action) => {
  const clearListeners = stubWorkbenchSession();
  const changed = vi.fn();
  const path = publicSelectionPath(emojiTarget);
  const router = createMemoryRouter([{ path: "/topics/:id", element:
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
      <p data-report-pointer="/abstract" hidden>摘要😀</p>
    </PublicContentSelection>,
  }], { initialEntries: [path] });
  const { container } = render(<RouterProvider router={router} />);
  await screen.findByText("原文暂不可见，请清除筛选或展开正文后重试");
  if (action === "cancel") {
    fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
  } else if (action === "session clear") {
    act(() => clearListeners.forEach(clear => clear()));
  } else {
    await act(() => router.navigate(path.split("?")[0]));
  }
  await act(async () => {
    container.querySelector<HTMLElement>("[data-report-pointer]")!.hidden = false;
    // Flush both the observer and any frame it could have scheduled.
    await Promise.resolve();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  expect(changed.mock.calls.flat().filter(Boolean)).toEqual([]);
  expect(window.getSelection()!.toString()).toBe("");
  expect(screen.queryByRole("button", { name: "展开选文面板" })).toBeNull();
});

it("cancels verification when another anchor in the same version is opened", async () => {
  stubWorkbenchSession();
  let returnFirstResponse!: (response: Response) => void;
  const firstResponse = new Promise<Response>(resolve => { returnFirstResponse = resolve; });
  const nextTarget = { ...emojiTarget, anchor: encodePublicAnchor("/abstract", 0, 1) };
  const request = vi.fn().mockReturnValueOnce(firstResponse)
    .mockResolvedValueOnce(publicSourceResponse({ target: nextTarget, highlightText: "摘", start: 0, end: 1 }));
  vi.stubGlobal("fetch", request);
  const verified = vi.fn();
  const router = createMemoryRouter([{ path: "/topics/:id", element:
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onVerifiedSelection={verified}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>,
  }], { initialEntries: [publicSelectionPath(emojiTarget)] });
  render(<RouterProvider router={router} />);

  await screen.findByText("已定位到该版本的原文");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  fireEvent.click(screen.getByRole("button", { name: "核验原文" }));
  expect(request).toHaveBeenCalledTimes(1);
  const firstSignal = request.mock.calls[0][1].signal as AbortSignal;

  await act(() => router.navigate(publicSelectionPath(nextTarget)));
  await waitFor(() => expect(window.getSelection()!.toString()).toBe("摘"));
  expect(firstSignal.aborted).toBe(true);
  await act(async () => { returnFirstResponse(publicSourceResponse()); });
  expect(verified).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  fireEvent.click(screen.getByRole("button", { name: "核验原文" }));
  await waitFor(() => expect(verified).toHaveBeenCalledOnce());
  expect(verified.mock.calls[0][0]).toMatchObject({ target: nextTarget, highlightText: "摘" });
});

it.each([
  ["missing the canonical quote", { highlightText: undefined }, "核验服务返回的原文信息有误，请稍后重试。"],
  ["returning a different quote", { highlightText: "摘要" }, "核验结果与当前选区不一致，请重新选取原文。"],
  ["returning a block different from the anchor", { blockPointer: "/intro/0" }, "核验服务返回的原文信息有误，请稍后重试。"],
  ["returning offsets different from the anchor", { start: 0, end: 1 }, "核验服务返回的原文信息有误，请稍后重试。"],
] as const)("rejects an otherwise successful response %s", async (_description, overrides, message) => {
  stubWorkbenchSession();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(publicSourceResponse(overrides)));
  const verified = vi.fn();
  render(<MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onVerifiedSelection={verified}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  await screen.findByText("已定位到该版本的原文");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  fireEvent.click(screen.getByRole("button", { name: "核验原文" }));
  await screen.findByText(message);
  expect(verified).not.toHaveBeenCalled();
});

it.each([
  [401, "unauthenticated", "登录已失效，请重新登录后核验。"],
  [403, "forbidden", "当前账号没有原文核验权限。"],
  [404, "not_found", "该报告版本暂不可用，请检查原文链接。"],
  [422, "validation_failed", "无法核验此选区，请重新选取原文。"],
  [503, "storage_unavailable", "核验服务暂时不可用，请稍后重试。"],
])("explains a verification failure with status %s", async (status, code, message) => {
  stubWorkbenchSession();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code } }), { status })));
  render(<MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  await screen.findByText("已定位到该版本的原文");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  fireEvent.click(screen.getByRole("button", { name: "核验原文" }));
  await screen.findByText(message);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "核验原文" }).disabled).toBe(false);
});

it.each(["copy", "verify"] as const)("keeps both outcomes when %s starts first and verification fails", async (first) => {
  stubWorkbenchSession();
  let finishCopy!: () => void;
  let finishVerification!: (response: Response) => void;
  const clipboard = new Promise<void>(resolve => { finishCopy = resolve; });
  const request = new Promise<Response>(resolve => { finishVerification = resolve; });
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockReturnValue(clipboard) } });
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(request));
  render(<MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  await screen.findByText("已定位到该版本的原文");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  const copy = screen.getByRole("button", { name: "复制原文定位链接" });
  const verify = screen.getByRole("button", { name: "核验原文" });
  fireEvent.click(first === "copy" ? copy : verify);
  fireEvent.click(first === "copy" ? verify : copy);

  await act(async () => { finishVerification(new Response(null, { status: 503 })); });
  await screen.findByText("核验服务暂时不可用，请稍后重试。");
  await act(async () => { finishCopy(); });
  expect(screen.getByText("原文定位链接已复制")).toBeTruthy();
  expect(screen.getByText("核验服务暂时不可用，请稍后重试。")).toBeTruthy();
});

it("discards clipboard feedback after switching to another selection", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  let finishCopy!: () => void;
  const clipboard = new Promise<void>(resolve => { finishCopy = resolve; });
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockReturnValue(clipboard) } });
  const nextTarget = { ...emojiTarget, anchor: encodePublicAnchor("/abstract", 0, 1) };
  const router = createMemoryRouter([{ path: "/topics/:id", element:
    <PublicContentSelection source={sources.topic} blocks={blocks.topic}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>,
  }], { initialEntries: [publicSelectionPath(emojiTarget)] });
  render(<RouterProvider router={router} />);
  await screen.findByText("已定位到该版本的原文");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  fireEvent.click(screen.getByRole("button", { name: "复制原文定位链接" }));
  await act(() => router.navigate(publicSelectionPath(nextTarget)));
  await waitFor(() => expect(window.getSelection()!.toString()).toBe("摘"));
  await act(async () => { finishCopy(); });
  expect(screen.queryByText("原文定位链接已复制")).toBeNull();
});

it("times out a stalled verification and ignores its late response after a retry", async () => {
  stubWorkbenchSession();
  let finishFirst!: (response: Response) => void;
  const stalled = new Promise<Response>(resolve => { finishFirst = resolve; });
  const fetcher = vi.fn().mockReturnValueOnce(stalled).mockResolvedValueOnce(publicSourceResponse());
  vi.stubGlobal("fetch", fetcher);
  const verified = vi.fn();
  render(<MemoryRouter initialEntries={[publicSelectionPath(emojiTarget)]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onVerifiedSelection={verified}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  await screen.findByText("已定位到该版本的原文");
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "核验原文" });
  vi.useFakeTimers();
  try {
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByText("原文核验超时，请稍后重试。")).toBeTruthy();
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    expect(button.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
  fireEvent.click(button);
  await waitFor(() => expect(verified).toHaveBeenCalledOnce());
  await act(async () => { finishFirst(publicSourceResponse()); });
  expect(verified).toHaveBeenCalledOnce();
  expect(screen.getByText("原文及固定版本核验通过")).toBeTruthy();
});

it("keeps compact selections reachable, preserves them on collapse, and clears them on cancel", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  const changed = vi.fn();
  const { container } = render(<MemoryRouter>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  const text = container.querySelector("p[data-report-pointer]")!.firstChild!;
  select(text, 0, text, 2); fireEvent.pointerUp(text.parentElement!);
  const trigger = screen.getByRole("button", { name: "展开选文面板" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("complementary")).toBeNull();
  fireEvent.click(trigger);
  const excerpt = screen.getByLabelText("选取的原文");
  expect(excerpt.textContent).toBe("摘要");
  expect(document.activeElement).toBe(excerpt);
  fireEvent.keyDown(excerpt, { key: "Escape" });
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(changed.mock.lastCall![0].highlightText).toBe("摘要");
  fireEvent.click(trigger);
  expect(screen.getByLabelText("选取的原文").textContent).toBe("摘要");
  const cancel = screen.getByRole("button", { name: "取消" });
  cancel.focus();
  select(text, 0, text, 2);
  expect(window.getSelection()!.toString()).toBe("摘要");
  fireEvent.click(cancel);
  expect(screen.queryByRole("button", { name: "展开选文面板" })).toBeNull();
  expect(window.getSelection()!.toString()).toBe("");
  expect(document.activeElement).toBe(container.querySelector(".public-content-selection"));
  expect(changed.mock.lastCall![0]).toBeNull();
});

it("handles Escape after a mouse selection even when focus stayed outside the reader", () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const changed = vi.fn();
  const { container } = render(<MemoryRouter>
    <main tabIndex={-1}>
      <input aria-label="页面搜索" />
      <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
        <p data-report-pointer="/abstract">摘要😀</p>
      </PublicContentSelection>
    </main>
  </MemoryRouter>);
  const main = screen.getByRole("main");
  main.focus();
  const block = container.querySelector("p[data-report-pointer]")!;
  select(block.firstChild!, 0, block.firstChild!, 2);
  fireEvent.pointerUp(block);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "页面搜索" }), { key: "Escape" });
  expect(screen.queryByRole("button", { name: "展开选文面板" })).not.toBeNull();
  fireEvent.keyDown(main, { key: "Escape" });
  expect(screen.queryByRole("button", { name: "展开选文面板" })).toBeNull();
  expect(window.getSelection()!.toString()).toBe("");
  expect(changed.mock.lastCall![0]).toBeNull();
});

it("captures a reader drag released on the page gutter without treating outside clicks as selections", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const changed = vi.fn();
  const { container } = render(<MemoryRouter>
    <main aria-label="阅读页面">
      <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
        <p data-report-pointer="/abstract">摘要😀</p>
      </PublicContentSelection>
    </main>
  </MemoryRouter>);
  const gutter = screen.getByRole("main", { name: "阅读页面" });
  const block = container.querySelector("p[data-report-pointer]")!;
  const text = block.firstChild!;
  const pointer = (target: Element, type: string) => fireEvent(target,
    Object.assign(new MouseEvent(type, { bubbles: true, button: 0 }), { pointerType: "mouse", pointerId: 1 }));

  pointer(block, "pointerdown");
  pointer(block, "pointercancel");
  select(text, 0, text, 2);
  pointer(gutter, "pointerup");
  expect(screen.queryByRole("button", { name: "展开选文面板" })).toBeNull();

  pointer(gutter, "pointerdown");
  pointer(gutter, "pointerup");
  expect(screen.queryByRole("button", { name: "展开选文面板" })).toBeNull();

  pointer(block, "pointerdown");
  pointer(gutter, "pointerup");
  fireEvent.click(await screen.findByRole("button", { name: "展开选文面板" }));
  expect(screen.getByLabelText("选取的原文").textContent).toBe("摘要");
  expect(changed.mock.calls.flat().filter(Boolean)).toHaveLength(1);
});

it("captures delayed touch selection changes without reopening or clearing a matching selection", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
  const changed = vi.fn();
  const { container } = render(<MemoryRouter>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
      <p data-report-pointer="/abstract">摘要😀</p>
    </PublicContentSelection>
  </MemoryRouter>);
  const text = container.querySelector("p[data-report-pointer]")!.firstChild!;
  select(text, 0, text, 2);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.click(await screen.findByRole("button", { name: "展开选文面板" }));
  expect(screen.getByLabelText("选取的原文").textContent).toBe("摘要");
  const count = changed.mock.calls.length;
  await act(async () => {
    select(text, 0, text, 2);
    fireEvent(document, new Event("selectionchange"));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  expect(changed).toHaveBeenCalledTimes(count);
  expect(screen.getByLabelText("选取的原文").textContent).toBe("摘要");

  select(text, 2, text, 4);
  fireEvent(document, new Event("selectionchange"));
  await waitFor(() => expect(changed.mock.lastCall![0].highlightText).toBe("😀"));
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  expect(screen.getByLabelText("选取的原文").textContent).toBe("😀");
});

it.each(["manual", "link"] as const)("preserves a %s selection while filtering and restores its highlight without moving focus", async (origin) => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const highlights = new Map<string, Set<Range>>();
  if (origin === "link") {
    vi.stubGlobal("CSS", { highlights });
    vi.stubGlobal("Highlight", Set);
  }
  const changed = vi.fn(), scrollIntoView = vi.fn();
  const attachScrollSpy = (node: HTMLParagraphElement | null) => { if (node) node.scrollIntoView = scrollIntoView; };
  const reader = (visible: boolean) => <MemoryRouter initialEntries={[origin === "link" ? publicSelectionPath(emojiTarget) : "/"]}>
    <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed}>
      <div data-selection-ignore="true">
        <input aria-label="报告筛选" />
        <button type="button">按来源筛选</button>
      </div>
      {visible && <p ref={attachScrollSpy} data-report-pointer="/abstract">摘要😀</p>}
    </PublicContentSelection>
  </MemoryRouter>;
  const { container, rerender } = render(reader(true));
  const trigger = { name: "展开选文面板" };
  if (origin === "manual") {
    const block = container.querySelector("p[data-report-pointer]")!;
    select(block.firstChild!, 2, block.firstChild!, 4);
    fireEvent.pointerUp(block);
  }
  fireEvent.click(await screen.findByRole("button", trigger));
  const filter = screen.getByRole("textbox", { name: "报告筛选" });
  filter.focus();
  window.getSelection()!.removeAllRanges();
  fireEvent.pointerUp(filter);
  fireEvent.keyUp(filter, { key: "ArrowLeft", shiftKey: true });
  fireEvent.pointerUp(screen.getByRole("button", { name: "按来源筛选" }));
  expect(screen.getByLabelText("选取的原文").textContent).toBe("😀");

  rerender(reader(false));
  const hint = "原文暂不在当前可见正文中。定位链接仍指向此报告版本。";
  await screen.findByText(hint);
  expect(screen.queryByText("已定位到该版本的原文")).toBeNull();
  expect(screen.getByLabelText("选取的原文").textContent).toBe("😀");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "复制原文定位链接" }).disabled).toBe(false);
  scrollIntoView.mockClear();
  rerender(reader(true));
  await waitFor(() => expect(screen.queryByText(hint)).toBeNull());
  if (origin === "link") {
    expect(Array.from(highlights.get("workbench-public-selection") ?? [], range => range.toString())).toEqual(["😀"]);
    expect(window.getSelection()!.toString()).toBe("");
  } else {
    expect(window.getSelection()!.toString()).toBe("😀");
  }
  expect(document.activeElement).toBe(filter);
  expect(scrollIntoView).not.toHaveBeenCalled();
  expect(changed.mock.calls.flat().filter(Boolean)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(highlights.size).toBe(0);
  expect(window.getSelection()!.toString()).toBe("");
});

it("daily rendering preserves original paragraph indexes after moving source rows", () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const version = { sha256: daily.sha256, path: `${daily.day}/${daily.sha256}/report.json`, counts: daily.counts };
  const { container } = render(<MemoryRouter><DailyReportReader catalog={{ schemaVersion: 1, days: { [daily.day]: { current: daily.sha256, versions: [version] } } }} days={[daily.day]} day={daily.day} version={version} result={{ data: daily }} /></MemoryRouter>);
  for (const node of container.querySelectorAll<HTMLElement>("[data-report-pointer]")) {
    const clone = node.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-selection-ignore="true"]').forEach(n => n.remove());
    expect(clone.textContent).toBe(blocks.daily.get(node.dataset.reportPointer!));
  }
  const source = container.querySelector('footer [data-report-pointer]')!;
  expect(source.getAttribute("data-report-pointer")).toBe("/sections/0/blocks/1/paragraphs/1");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "vllm" } });
  expect(container.querySelector('[data-report-pointer="/sections/0/blocks/1/paragraphs/2"]')).not.toBeNull();
});

const sampleTopic: Topic = { id: "sample", title: "样例", description: "样例专题", entries: [], labels: {}, coverage: { firstDay: "2026-12-02", lastDay: "2026-12-02", days: 1, prs: 0 }, counts: { total: 0, byRepository: {} } };
it("topic body DOM matches every marked block, excluding the conclusion label", () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
  const { container } = render(<MemoryRouter><TopicResearchReport topic={sampleTopic} report={topic} /></MemoryRouter>);
  for (const node of container.querySelectorAll<HTMLElement>("[data-report-pointer]")) {
    const clone = node.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-selection-ignore="true"]').forEach(n => n.remove());
    expect(clone.textContent).toBe(blocks.topic.get(node.dataset.reportPointer!));
  }
  expect(container.querySelectorAll("[data-report-pointer]").length).toBe(blocks.topic.size);
});
it.each([undefined, "false", "enabled"])("static mirror with preview=%s remains disabled without API calls", preview => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", preview);
  vi.stubEnv("VITE_WORKBENCH_ORIGIN", "https://workbench.sage.org.ai");
  const request = vi.fn(); vi.stubGlobal("fetch", request);
  render(<MemoryRouter initialEntries={["/?token=secret&selection=malformed"]}><PublicContentSelection source={sources.topic} blocks={blocks.topic}><p>正文</p></PublicContentSelection></MemoryRouter>);
  const href = screen.getByRole("link").getAttribute("href")!;
  expect(href).toContain(topic.version); expect(href).not.toMatch(/secret|selection|token/);
  expect(screen.queryByLabelText("原文选取")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
it("public preview captures and replays pinned selections without sessions or verification requests", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_PUBLIC_SELECTION_PREVIEW", "true");
  const request = vi.fn(); vi.stubGlobal("fetch", request);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const changed = vi.fn(), verified = vi.fn();
  const preview = (path: string) => render(<MemoryRouter initialEntries={[path]}>
    <sessionModule.WorkbenchSessionProvider>
      <PublicContentSelection source={sources.topic} blocks={blocks.topic} onSelectionChange={changed} onVerifiedSelection={verified}>
        <p data-report-pointer="/abstract">摘要😀</p>
      </PublicContentSelection>
    </sessionModule.WorkbenchSessionProvider>
  </MemoryRouter>);
  const first = preview("/?token=discard");
  const text = first.container.querySelector("p[data-report-pointer]")!.firstChild!;
  select(text, 2, text, 4); fireEvent.pointerUp(text.parentElement!);
  fireEvent.click(screen.getByRole("button", { name: "展开选文面板" }));
  expect(screen.getByLabelText("选取的原文").textContent).toBe("😀");
  expect(screen.getByText(/选文预览：/)).toBeTruthy();
  const verify = screen.getByRole("button", { name: "核验原文" }) as HTMLButtonElement;
  expect(verify.disabled).toBe(true);
  fireEvent.click(verify);
  fireEvent.click(screen.getByRole("button", { name: "复制原文定位链接" }));
  await screen.findByText("原文定位链接已复制");
  const url = new URL(writeText.mock.calls[0][0]);
  expect(url.hash).toContain(topic.version);
  expect(url.search).toBe("");
  first.unmount();
  preview(url.hash.slice(1));
  await screen.findByText("已定位到该版本的原文");
  expect(window.getSelection()!.toString()).toBe("😀");
  expect(changed.mock.lastCall![0].highlightText).toBe("😀");
  expect(verified).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
it("a missing topic revision fails closed instead of showing the current report", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
  render(<MemoryRouter><PublicTopicVersion topic={{ ...sampleTopic, report: topic }} version={"c".repeat(64)} /></MemoryRouter>);
  expect((await screen.findByRole("alert")).textContent).toContain("未切换到其他版本");
  expect(screen.queryByText(topic.abstract)).toBeNull();
});
