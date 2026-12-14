import sparse from "./__fixtures__/quality-diag-report.json";
import { parseStructuredReport } from "./workbench-report-model";
import { WorkbenchStructuredReport } from "./WorkbenchStructuredReport";
import WorkbenchNoteEditor from "./WorkbenchNoteEditor";
// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchSkillRunsApi, createProjectEpochGuard, type ProjectEpochToken } from "./workbench-skill-runs-api";
import { groupSkillOutputs, WorkbenchSkillRunPanel, waitForSkillRunReconnect } from "./WorkbenchSkillRunPanel";
import { WorkbenchResearchArtifactsPanel, type WorkbenchResearchArtifactsPanelProps } from "./WorkbenchResearchArtifactsPanel";
import { WorkbenchMaterialManifestCard } from "./WorkbenchMaterialManifestCard";
import {
  encodeSkillRunEvent as encode, skillRunEventFixture as event, researchArtifactsFixture as data,
  skillRunArtifactFixture as artifact, skillRunPartialFixture as partial, skillRunCompletedFixture as completed,
  skillRunOutlineFixture as outline, skillRunManifestFixture as manifest,
} from "./workbench-skill-runs-fixtures";
import type { SkillArtifact, SkillRunView } from "./workbench-research-contracts";

// Restore spies on fake timer functions before restoring the real clock.
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>, closed = false;
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel() { closed = true; } }),
    { headers: { "Content-Type": "text/event-stream" } });
  return { response, send(wire: string) { if (!closed) controller.enqueue(new TextEncoder().encode(wire)); }, close() { if (!closed) { closed = true; controller.close(); } } };
}
function server(input: { run?: SkillRunView; artifacts?: SkillArtifact[]; resumeStatus?: number; errorCode?: string } = {}) {
  let run = structuredClone(input.run ?? partial);
  const artifacts = input.artifacts ?? [artifact, outline], streams: ReturnType<typeof openStream>[] = [];
  const stageCalls: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (path, init) => {
    const url = String(path);
    if (url.endsWith("/events")) { const stream = openStream(); streams.push(stream); return stream.response; }
    if (url.includes("/verification")) return json(null);
    if (url.includes("/artifacts/")) return json(artifacts.find(item => url.endsWith(`/${item.id}`)));
    if (url.endsWith("/resume")) {
      if (input.resumeStatus) return json({ detail: { code: input.errorCode ?? "stage_executor_unavailable" } }, input.resumeStatus);
      // Deterministic fake stage executor: completed stages are never called again.
      stageCalls.push(...completed.completedStages.filter(stage => !run.completedStages.includes(stage)));
      run = structuredClone(completed); return json(run, 202);
    }
    if (url.endsWith("/cancel")) { run = { ...run, state: "cancelled", revision: run.revision + 1, errorCode: "cancelled" }; return json(run); }
    return json(run);
  });
  const api = new WorkbenchSkillRunsApi({ getCsrfToken: () => "csrf", currentAuthEpoch: () => 1 }, { fetchImpl });
  return { api, fetchImpl, streams, stageCalls, setRun(value: SkillRunView) { run = value; } };
}
const panelProps = (api: WorkbenchSkillRunsApi): WorkbenchResearchArtifactsPanelProps => ({
  projectId: "p1", authzEpoch: 1, revocationEpoch: 0, data, skillRunsApi: api, canWrite: true,
});
const standalone = (api: WorkbenchSkillRunsApi) => <WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={api} canWrite />;
const clickSkillTab = () => fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));

function privateReport(title: string, draft: string) {
  const parsed = parseStructuredReport({ ...sparse, title }, { reportId: "private" });
  if (!parsed.ok) throw new Error(parsed.error);
  return <>
    <WorkbenchStructuredReport report={parsed.report} canWriteNotes />
    <WorkbenchNoteEditor mode="create" initialHighlightText={title} initialNoteMarkdown={draft}
      initialColor="yellow" initialTags={[]} targetLabel={title} archived={false} canWrite onSubmit={vi.fn()} onCancel={vi.fn()} />
  </>;
}

function privateScope(api: WorkbenchSkillRunsApi) {
  let slotEpoch!: ProjectEpochToken;
  const onInvalidated = vi.fn(), renderMarkdown = vi.fn((markdown: string) => <pre>{markdown}</pre>);
  const view = render(<WorkbenchResearchArtifactsPanel {...panelProps(api)} onInvalidated={onInvalidated} renderMarkdown={renderMarkdown}
    renderReportPanel={context => { slotEpoch = context.epoch; return privateReport("FIX2 PRIVATE REPORT", "FIX2 PRIVATE DRAFT"); }} />);
  const originalEpoch = slotEpoch;
  expect(view.container.textContent).toContain("FIX2 PRIVATE REPORT");
  expect(view.container.querySelector("textarea")?.value).toBe("FIX2 PRIVATE DRAFT");
  return { ...view, onInvalidated, renderMarkdown, expectErased() {
    expect(onInvalidated).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain("FIX2 PRIVATE REPORT");
    expect(view.container.querySelector("textarea")).toBeNull();
    expect(view.container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
    expect(originalEpoch.isCurrent()).toBe(false); expect(originalEpoch.signal.aborted).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("已清除产物正文与草稿预览");
  } };
}

describe("Fix2 artifact unavailability invalidates the whole scope", () => {
  it("expires an open artifact, unmounts both slots, and fences a pending newer body", async () => {
    vi.useFakeTimers();
    const mock = server({ artifacts: [{ ...artifact, readableUntil: new Date(Date.now() + 60_000).toISOString() }] });
    const original = mock.fetchImpl.getMockImplementation()!;
    let delayed = false, finish!: (response: Response) => void, slowSignal!: AbortSignal;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (delayed && String(path).includes("/artifacts/")) { slowSignal = init!.signal!; return new Promise(resolve => { finish = resolve; }); }
      return original(path, init);
    });
    const view = privateScope(mock.api);
    await act(async () => {});
    expect(view.renderMarkdown).toHaveBeenCalledWith(artifact.markdown); expect(mock.streams).toHaveLength(1);
    delayed = true;
    await act(async () => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    expect(finish).toBeTypeOf("function");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    view.expectErased(); expect(slowSignal.aborted).toBe(true);
    await act(async () => { finish(json({ ...artifact, revision: 2, markdown: "FIX2 LATE BODY" })); });
    view.expectErased(); expect(view.renderMarkdown).not.toHaveBeenCalledWith("FIX2 LATE BODY");
    fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); view.expectErased();
  });
  it.each([
    ["empty", { markdown: "" }],
    ["expired", { readableUntil: "2020-01-01T00:00:00Z" }],
    ["revoked", { state: "revoked" as const }],
  ])("initial artifact GET %s erases both slots and aborts another slow body", async (_label, change) => {
    const slow = { ...outline, id: "slow-A" };
    const mock = server({ run: { ...partial, artifacts: [...partial.artifacts, { id: slow.id, revision: 1, kind: slow.kind, state: "partial" }] },
      artifacts: [{ ...artifact, ...change }] });
    const original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, slowSignal!: AbortSignal;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (String(path).endsWith(`/artifacts/${slow.id}`)) { slowSignal = init!.signal!; return new Promise(resolve => { finish = resolve; }); }
      return original(path, init);
    });
    const view = privateScope(mock.api);
    await act(async () => {});
    view.expectErased(); expect(slowSignal.aborted).toBe(true);
    await act(async () => { finish(json({ ...slow, markdown: "FIX2 LATE BODY" })); });
    view.expectErased(); expect(view.renderMarkdown).not.toHaveBeenCalledWith("FIX2 LATE BODY");
  });
  it("a refreshed empty body erases previously readable content and both parent slots", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let empty = false;
    mock.fetchImpl.mockImplementation((path, init) => empty && String(path).includes("/artifacts/")
      ? Promise.resolve(json({ ...artifact, revision: 2, markdown: "" })) : original(path, init));
    const view = privateScope(mock.api);
    await act(async () => {}); expect(view.renderMarkdown).toHaveBeenCalledWith(artifact.markdown);
    empty = true;
    await act(async () => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    view.expectErased();
  });
  it("a revoked artifact index clears both slots before any body GET", async () => {
    const mock = server({ run: { ...partial, artifacts: [{ ...partial.artifacts[0], state: "revoked" }] } });
    const view = privateScope(mock.api);
    await act(async () => {}); view.expectErased();
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).includes("/artifacts/"))).toHaveLength(0);
  });
  it("a single artifact.revoked event clears both slots and fences an older in-flight body", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, slowSignal!: AbortSignal;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (String(path).includes("/artifacts/")) { slowSignal = init!.signal!; return new Promise(resolve => { finish = resolve; }); }
      return original(path, init);
    });
    const view = privateScope(mock.api);
    await act(async () => {}); expect(mock.streams).toHaveLength(1);
    await act(async () => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "revoked" }, 7))));
    view.expectErased(); expect(slowSignal.aborted).toBe(true);
    await act(async () => { finish(json({ ...artifact, markdown: "FIX2 LATE BODY" })); });
    view.expectErased(); expect(view.renderMarkdown).not.toHaveBeenCalledWith("FIX2 LATE BODY");
  });
});

describe("Fix2 reconnect wait cleanup", () => {
  it("removes both abort listeners and the timer after each of five normal waits", async () => {
    vi.useFakeTimers();
    const controller = new AbortController(), epoch = new AbortController();
    const probes = [controller.signal, epoch.signal].map(signal => ({ add: vi.spyOn(signal, "addEventListener"), remove: vi.spyOn(signal, "removeEventListener") }));
    for (let cycle = 1; cycle <= 5; cycle++) {
      const waiting = waitForSkillRunReconnect(controller.signal, epoch.signal);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000); await waiting;
      expect(vi.getTimerCount()).toBe(0);
      for (const probe of probes) {
        expect(probe.add).toHaveBeenCalledTimes(cycle); expect(probe.remove).toHaveBeenCalledTimes(cycle);
        expect(probe.remove.mock.calls[cycle - 1]).toEqual(["abort", probe.add.mock.calls[cycle - 1][1]]);
      }
    }
  });
  it.each(["effect", "guard", "already-aborted"])("immediately cleans the waiting timer and both listeners on %s cancellation", async path => {
    vi.useFakeTimers();
    const controller = new AbortController(), guard = createProjectEpochGuard(), token = guard.capture();
    if (path === "already-aborted") controller.abort();
    const signals = [controller.signal, token.signal];
    const probes = signals.map(signal => ({ add: vi.spyOn(signal, "addEventListener"), remove: vi.spyOn(signal, "removeEventListener") }));
    const waiting = waitForSkillRunReconnect(...signals);
    if (path === "guard") guard.advance(); else controller.abort();
    expect(vi.getTimerCount()).toBe(0); await waiting;
    for (const probe of probes) {
      expect(probe.remove).toHaveBeenCalledTimes(1);
      expect(probe.remove.mock.calls[0]).toEqual(["abort", probe.add.mock.calls[0][1]]);
    }
  });
  it("does not accumulate listeners across three real stream reconnects and clears an interrupted fourth wait", async () => {
    // Leave stream/React microtasks native; count only application timeout handles.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout"), cleared = vi.spyOn(globalThis, "clearTimeout");
    // React/streams also schedule native zero-delay work. Track the actual reconnect handles.
    const waitTimers = () => scheduled.mock.calls.flatMap(([, delay], index) => delay === 1000 ? [scheduled.mock.results[index].value] : []);
    const added = vi.spyOn(AbortSignal.prototype, "addEventListener"), removed = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const activeListeners = () => {
      const listeners = new Map<unknown, Set<unknown>>();
      added.mock.calls.forEach(([type, listener], index) => {
        if (type !== "abort") return;
        const signal = added.mock.contexts[index], entries = listeners.get(signal) ?? new Set<unknown>();
        entries.add(listener); listeners.set(signal, entries);
      });
      removed.mock.calls.forEach(([type, listener], index) => { if (type === "abort") listeners.get(removed.mock.contexts[index])?.delete(listener); });
      return [...listeners.values()].reduce((count, entries) => count + entries.size, 0);
    };
    const mock = server({ run: { ...partial, state: "running" } }), view = render(standalone(mock.api));
    await act(async () => {}); expect(mock.streams).toHaveLength(1);
    const initialListeners = activeListeners();
    for (let cycle = 0; cycle < 3; cycle++) {
      await act(async () => mock.streams[cycle].close());
      expect(waitTimers()).toHaveLength(cycle + 1);
      const timer = waitTimers().at(-1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(mock.streams).toHaveLength(cycle + 2);
      expect(activeListeners()).toBe(initialListeners); expect(cleared).toHaveBeenCalledWith(timer);
    }
    await act(async () => mock.streams[3].close()); expect(waitTimers()).toHaveLength(4);
    const interrupted = waitTimers().at(-1);
    await act(async () => view.unmount());
    expect(cleared).toHaveBeenCalledWith(interrupted); expect(activeListeners()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); expect(mock.streams).toHaveLength(4);
  });
});

describe("synthetic owner A / project A golden flow", () => {
  it("composes pinned paper/daily PR/PDF, honest confirmation, partial artifacts and an explicit remaining-stage resume", async () => {
    const mock = server();
    render(<><WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />
      <WorkbenchMaterialManifestCard view={manifest} feeSummary="合成测试，不收费" onConfirm={vi.fn()} onRebuild={vi.fn()} /></>);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    expect(screen.getByText("固定版本 head-fixed")).toBeTruthy();
    expect(screen.getAllByText(/未传输、未消费/).length).toBeGreaterThan(0);
    const privateScope = screen.getByRole("region", { name: "私有材料" });
    expect(privateScope.textContent).toContain("未发送"); expect(privateScope.textContent).toContain("local_file:private-pdf");
    clickSkillTab();
    await screen.findByText("视觉未核查");
    expect(screen.getByText("部分完成")).toBeTruthy();
    expect(screen.getByText("ingest_evidence、causal_chain_reading")).toBeTruthy();
    expect(screen.getAllByText("ppt_outline_synthesis").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "继续下一阶段" }));
    await screen.findByText("已完成"); await screen.findByText(outline.markdown);
    expect(mock.stageCalls).toEqual(["ppt_outline_synthesis"]);
    const resume = mock.fetchImpl.mock.calls.find(([path]) => String(path).endsWith("/resume"))!;
    expect(JSON.parse(String(resume[1]?.body))).toMatchObject({ expectedRevision: 5, requestKey: expect.stringMatching(/^resume-/) });
    expect(Object.keys(JSON.parse(String(resume[1]?.body))).sort()).toEqual(["expectedRevision", "requestKey"]);
    expect(screen.queryByRole("button", { name: /继续下一阶段/ })).toBeNull();
  });
  it("heartbeats update only heartbeatAt and preserve phase", async () => {
    const run = { ...partial, state: "running" as const, phase: "causal_chain_reading" };
    const mock = server({ run }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("run.heartbeat", { heartbeatAt: "2026-12-10T02:30:00Z" }, 6, 6))));
    await screen.findByText("2026-12-10T02:30:00Z");
    const phase = screen.getByText("当前阶段").parentElement!;
    expect(phase.textContent).toContain("causal_chain_reading"); expect(phase.textContent).not.toContain("heartbeat");
  });
  it.each(["unknown_pending", "billing_reconciliation_required"])("disables explicit resume for %s without any automatic write", async errorCode => {
    const mock = server({ run: { ...partial, errorCode } }); render(standalone(mock.api));
    await screen.findByText(/费用待核销，已禁止自动重跑/);
    const resume = screen.getByRole("button", { name: /继续下一阶段/ }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true); fireEvent.click(resume);
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
  it("blocks a second resume after a 409 billing reconciliation response", async () => {
    const mock = server({ resumeStatus: 409, errorCode: "billing_reconciliation_required" }); render(standalone(mock.api));
    fireEvent.click(await screen.findByRole("button", { name: /继续下一阶段/ }));
    await waitFor(() => expect(screen.getAllByText(/费用待核销，已禁止自动重跑/).length).toBeGreaterThan(0));
    expect((screen.getByRole("button", { name: /继续下一阶段/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/resume"))).toHaveLength(1);
  });
  it("keeps readable partial artifacts after cancellation and sends the expected revision", async () => {
    const mock = server(); render(standalone(mock.api));
    await screen.findByText(artifact.markdown.split("\n")[1]); fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
    await screen.findByText("已取消"); expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
    const request = mock.fetchImpl.mock.calls.find(([path]) => String(path).endsWith("/cancel"))!;
    expect(JSON.parse(String(request[1]?.body))).toEqual({ expectedRevision: 5 });
    expect(screen.queryByRole("button", { name: "取消运行" })).toBeNull();
  });
  it("fetches a snapshot for expired SSE replay and never invents a redacted-source notice", async () => {
    const mock = server(); render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    await waitFor(() => expect(mock.streams.length).toBe(1));
    const before = mock.fetchImpl.mock.calls.filter(([path]) => path === "/api/agent/skill-runs/run-A").length;
    act(() => mock.streams[0].send(encode(event("snapshot_required", { snapshotPath: "/api/agent/skill-runs/run-A" }, 50, 5))));
    await waitFor(() => expect(mock.fetchImpl.mock.calls.filter(([path]) => path === "/api/agent/skill-runs/run-A").length).toBeGreaterThan(before));
    expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
    expect(screen.queryByText(/原始来源已过期或删除/)).toBeNull();
  });
  it("reconnects a live stream using its last received event id", async () => {
    const mock = server({ run: { ...partial, state: "running" } }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => { mock.streams[0].send(encode(event("run.heartbeat", { heartbeatAt: "2026-12-10T03:00:00Z" }, 16, 6))); mock.streams[0].close(); });
    await waitFor(() => expect(mock.streams.length).toBe(2), { timeout: 3000 });
    const requests = mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/events"));
    expect(requests[1][1]?.headers).toMatchObject({ "Last-Event-ID": "16" });
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
});

describe("privacy erasure and project fences", () => {
  it("source.revoked erases rendered bodies, notes, report previews and trailing buffered frames", async () => {
    const mock = server(), onInvalidated = vi.fn();
    const { container } = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} onInvalidated={onInvalidated}
      renderReportPanel={() => privateReport("PRIVATE REPORT PREVIEW", "PRIVATE DRAFT PREVIEW")} />);
    clickSkillTab(); await screen.findByText(artifact.markdown.split("\n")[1]);
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 7))
      + encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 8))));
    await screen.findByText(/访问已撤销/);
    expect(container.textContent).not.toContain(artifact.markdown.split("\n")[1]); expect(container.textContent).not.toContain("PRIVATE REPORT");
    expect(container.querySelector("textarea")).toBeNull(); expect(onInvalidated).toHaveBeenCalledTimes(1);
  });
  it("a pending artifact GET never delays source revocation and cannot refill its erased cache", async () => {
    const mock = server(); const original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, delayed = false;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (delayed && String(path).includes("/artifacts/")) return new Promise(resolve => { finish = resolve; });
      return original(path, init);
    });
    const { container } = render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    await waitFor(() => expect(mock.streams.length).toBe(1)); delayed = true;
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))
      + encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 8))));
    await screen.findByText(/已撤销：原始来源/);
    await act(async () => { finish(json({ ...artifact, revision: 2, markdown: "LATE PRIVATE BODY" })); });
    expect(container.textContent).not.toContain("LATE PRIVATE BODY"); expect(container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
  });
  it("subscribes to privacy events even when the first artifact body has not arrived", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { finish = resolve; }) : original(path, init));
    render(standalone(mock.api)); await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 7))));
    await screen.findByText(/已撤销：原始来源/);
    await act(async () => { finish(json({ ...artifact, markdown: "FIRST LATE BODY" })); });
    expect(screen.queryByText("FIRST LATE BODY")).toBeNull();
  });
  it("does not restore an artifact tombstoned while an older body read was in flight", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { finish = resolve; }) : original(path, init));
    render(standalone(mock.api)); await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "revoked" }, 7))));
    await act(async () => { finish(json({ ...artifact, markdown: "STALE ARTIFACT BODY" })); });
    expect(screen.queryByText("STALE ARTIFACT BODY")).toBeNull();
  });
  it.each([401, 404])("an artifact HTTP %s erases the entire visible scope", async status => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let revoked = false;
    mock.fetchImpl.mockImplementation((path, init) => revoked && String(path).includes("/artifacts/")
      ? Promise.resolve(json({ detail: { code: "not_found" } }, status)) : original(path, init));
    const { container } = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} renderReportPanel={() => privateReport("PRIVATE NOTE", "PRIVATE NOTE")} />);
    clickSkillTab(); await screen.findByText(artifact.markdown.split("\n")[1]); revoked = true;
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    await screen.findByText(/访问已撤销/); expect(container.textContent).not.toContain("PRIVATE NOTE"); expect(container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
  });
  it("fast A to B switching drops an old promise, old stream and old draft", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let late!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { late = resolve; }) : original(path, init));
    const props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} renderReportPanel={() => privateReport("OLD REPORT", "OLD DRAFT")} />);
    await waitFor(() => expect(late).toBeTypeOf("function"));
    const projectB = { ...data, projectId: "p2", evidence: [], judgments: [], matrix: [], runIds: [] };
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} projectId="p2" data={projectB} />);
    await act(async () => { late(json({ ...artifact, markdown: "OLD PROJECT BODY" })); });
    expect(view.container.textContent).not.toContain("OLD PROJECT BODY"); expect(view.container.querySelector("textarea")).toBeNull();
    clickSkillTab(); expect(screen.getByText(/从一个问题开始/)).toBeTruthy();
  });
  it("switching projects rejects frames from an already open old stream", async () => {
    const mock = server(), props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} />); await waitFor(() => expect(mock.streams.length).toBe(1));
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} projectId="p2" data={{ ...data, projectId: "p2", runIds: [], evidence: [], judgments: [], matrix: [] }} />);
    act(() => mock.streams[0].send(encode(event("run.phase", { phase: "OLD PROJECT PHASE" }, 99))));
    expect(view.container.textContent).not.toContain("OLD PROJECT PHASE"); expect(view.container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
  });
  it.each(["authzEpoch", "revocationEpoch"] as const)("changing %s clears old data and slots synchronously", async field => {
    const mock = server(), props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} renderReportPanel={() => <p>SENSITIVE REPORT</p>} />);
    expect(view.container.textContent).toContain("SENSITIVE REPORT");
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} {...{ [field]: 2 }} renderReportPanel={() => <p>SENSITIVE REPORT</p>} />);
    expect(view.container.textContent).not.toContain("SENSITIVE REPORT"); expect(view.container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
    expect(screen.getByText(/等待当前项目的授权数据/)).toBeTruthy();
  });
  it("does not display foreign project evidence, judgments or an unjoined matrix", () => {
    const mock = server(); render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [],
      evidence: data.evidence.map(item => ({ ...item, projectId: "p2" })), judgments: data.judgments.map(card => ({ ...card, projectId: "p2" })) }} />);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" })); expect(screen.getByText(/还没有收藏证据/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" })); expect(screen.getByText(/暂无可访问的矩阵证据/)).toBeTruthy();
  });
  it("renders a scientific counterevidence revision in both views and replaces the older card draft", () => {
    const mock = server(), props = panelProps(mock.api), initial = { ...data, runIds: [] };
    const view = render(<WorkbenchResearchArtifactsPanel {...props} data={initial} />);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const card = { ...data.judgments[0], revision: 2, epistemicStatus: "refuted" as const, claim: "合成反证：简单基线已消除收益", counterEvidenceIds: ["daily-pr"] };
    const revised = { ...initial, judgments: [card], matrix: data.matrix.map(entry => ({ ...entry, judgmentRevision: 2, epistemicStatus: "refuted" as const,
      relation: entry.evidenceId === "daily-pr" ? "refutes" as const : entry.relation })) };
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} data={revised} />);
    expect(screen.getByText(card.claim, { selector: ".wb-claim" })).toBeTruthy(); expect(screen.queryByText(data.judgments[0].claim)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" })); expect(screen.getByText("反证")).toBeTruthy();
    expect(screen.getAllByText("判断已被反证")).toHaveLength(2);
  });
});

describe("independent rendering and narrow screens", () => {
  it("uses four accessible single-panel tabs and the same judgments for both views", () => {
    const mock = server(); render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [] }} renderReportPanel={() => <p>当前报告</p>} />);
    expect(screen.getAllByRole("tab")).toHaveLength(2); expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
    expect(screen.getByText("尚未核查相同负载")).toBeTruthy();
    const matrixRegion = screen.getByRole("region", { name: "矩阵横向滚动区域" }); expect(within(matrixRegion).getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" })); expect(screen.getByText(data.judgments[0].claim, { selector: ".wb-claim" })).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull(); expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("tab", { name: "项目资料" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "当前成果" }).getAttribute("aria-selected")).toBe("true");
  });
  it("has explicit 375/639px responsive rules and a dedicated matrix scroll container", () => {
    const css = readFileSync("src/pages/workbench-research-artifacts.css", "utf8");
    expect(css).toMatch(/@media\s*\(max-width: 375px\)/); expect(css).toMatch(/@media\s*\(max-width: 639px\)/);
    expect(css).toMatch(/\.wb-research-artifacts \.wb-mechanism-scroll\s*\{[^}]*overflow-x: auto/);
    expect(css).toMatch(/\.wb-research-tabpanel\[hidden\]\s*\{[^}]*display: none/);
    expect(css).toContain("minmax(0, 1fr)");
  });
  it("default markdown is inert text: no arbitrary HTML, script, iframe, link or remote image loading", async () => {
    const malicious = "<img src='https://evil.example/tracker.png' onerror='alert(1)'> <script>alert(1)</script> <iframe src='https://evil.example'></iframe> ![x](https://evil.example/x.png) [link](javascript:alert(1))";
    const mock = server({ artifacts: [{ ...artifact, markdown: malicious }] }); const view = render(standalone(mock.api));
    await screen.findByText(malicious); expect(view.container.querySelector("img, script, iframe, a")).toBeNull();
    for (const file of ["WorkbenchSkillRunPanel.tsx", "WorkbenchResearchArtifactsPanel.tsx"]) {
      const source = readFileSync(`src/pages/${file}`, "utf8"); expect(source).not.toContain("dangerouslySetInnerHTML"); expect(source).not.toContain("innerHTML");
    }
  });
  it("accepts an injected safe markdown renderer and never calls it for empty/expired bodies", async () => {
    const renderer = vi.fn((text: string) => <p>安全插槽：{text}</p>), mock = server();
    const view = render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={mock.api} renderMarkdown={renderer} />);
    await screen.findByText(`安全插槽：${artifact.markdown}`, { normalizer: text => text }); expect(renderer).toHaveBeenCalledWith(artifact.markdown);
    view.unmount(); renderer.mockClear();
    const empty = server({ artifacts: [{ ...artifact, markdown: "EXPIRED SECRET", readableUntil: "2020-01-01T00:00:00Z" }] });
    const next = render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={empty.api} renderMarkdown={renderer} />);
    await screen.findByText(/已撤销：原始来源/); expect(renderer).not.toHaveBeenCalled(); expect(next.container.textContent).not.toContain("EXPIRED SECRET");
  });
  it("erases a retained body when its readableUntil deadline passes while the panel stays open", async () => {
    const mock = server({ artifacts: [{ ...artifact, readableUntil: new Date(Date.now() + 300).toISOString() }] });
    render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    await screen.findByText(/已撤销：原始来源/); expect(screen.queryByText(artifact.markdown.split("\n")[1])).toBeNull();
  });
  it("renders a friendly 503 and preserves the readable partial result", async () => {
    const mock = server({ resumeStatus: 503 }); render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    fireEvent.click(screen.getByRole("button", { name: /继续下一阶段/ })); await screen.findByText(/科研执行器尚未接入/);
    expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/resume"))).toHaveLength(1);
  });
  it("displays every receipt honestly and disables writes for a viewer", async () => {
    const run: SkillRunView = { ...partial, receipts: ["consumed", "not_sent", "excluded", "failed", "received"].map((status, index) => ({
      evidenceId: `material-${index}`, status: status as SkillRunView["receipts"][number]["status"], reason: null, consumedDigest: null, consumerStage: null,
    })) };
    const mock = server({ run }); render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={mock.api} />);
    await screen.findByText(/已接收，尚未确认消费/, { selector: "li" });
    for (const status of [/已排除，未消费/, /处理失败/]) {
      expect(screen.getByText(status, { selector: "li" })).toBeTruthy();
      expect(screen.getByText(status, { selector: ".wb-chip" })).toBeTruthy();
    }
    expect((screen.getByRole("button", { name: /继续下一阶段/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "取消运行" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it.each(["queued", "running", "partial", "completed", "failed", "cancelled"] as const)("displays durable state %s", async state => {
    const mock = server({ run: { ...partial, state } }); render(standalone(mock.api)); await screen.findByText(({ queued: "排队中", running: "运行中", partial: "部分完成", completed: "已完成", failed: "失败", cancelled: "已取消" })[state]);
  });
  it("erases a revoked snapshot before fetching any artifact body", async () => {
    const mock = server({ run: { ...partial, state: "revoked", sourceRedacted: true } }); render(standalone(mock.api));
    await screen.findByText(/已撤销：原始来源/);
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).includes("/artifacts/"))).toHaveLength(0);
    expect(screen.queryByText(artifact.markdown.split("\n")[1])).toBeNull();
  });
  it.each(["problem_definition", "method_design", "review_diagnosis", "deep_research"] as const)("supports %s records", async skillKey => {
    const mock = server({ run: { ...partial, skillKey } }); render(standalone(mock.api));
    await screen.findByText(artifact.markdown.split("\n")[1]);
    if (skillKey === "deep_research") { expect(screen.getByText("@深度研究（运行记录）")).toBeTruthy(); expect(screen.queryByRole("button", { name: /继续下一阶段/ })).toBeNull(); }
    else expect(screen.getByRole("button", { name: /继续下一阶段/ })).toBeTruthy();
  });
});

describe("foreground authorization for terminal runs", () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  it.each([partial, completed])("does not reload unchanged $state bodies when SSE closes", async run => {
    const mock = server({ run });
    const bodies = vi.spyOn(mock.api, "getSkillArtifact");
    render(standalone(mock.api));
    await act(async () => {});
    expect(bodies).toHaveBeenCalledTimes(run.artifacts.length);
    await act(async () => mock.streams[0].close());
    expect(bodies).toHaveBeenCalledTimes(run.artifacts.length);
  });

  it("retries missing bodies and reads a newer artifact revision on stream closure", async () => {
    const mock = server({ run: completed });
    const bodies = vi.spyOn(mock.api, "getSkillArtifact").mockRejectedValueOnce(new Error("offline"));
    render(standalone(mock.api));
    await act(async () => {});
    expect(bodies).toHaveBeenCalledTimes(2);
    mock.setRun({ ...completed, revision: completed.revision + 1, artifacts: [
      completed.artifacts[0], { ...completed.artifacts[1], revision: 2 },
    ] });
    bodies.mockResolvedValueOnce(artifact).mockResolvedValueOnce({ ...outline, revision: 2 });
    await act(async () => mock.streams[0].close());
    expect(bodies.mock.calls.map(([, id]) => id)).toEqual([artifact.id, outline.id, artifact.id, outline.id]);
    expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
  });

  it.each(["timeout", "hidden", "unmount"])("aborts a stalled HTTP 200 body on %s", async reason => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const mock = server({ run: completed }), view = privateScope(mock.api);
    await act(async () => {});
    await act(async () => mock.streams[0].close());
    const reads = vi.spyOn(mock.api, "getSkillRun");
    let signal!: AbortSignal;
    mock.fetchImpl.mockImplementationOnce(async (_, init) => {
      signal = init!.signal!;
      return new Response(new ReadableStream({ start(controller) {
        signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
      } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    await advance(3000);
    expect(signal.aborted).toBe(false);
    mock.setRun({ ...completed, sourceRedacted: true });
    if (reason === "unmount") {
      view.unmount();
      expect(signal.aborted).toBe(true);
      await advance(30000);
      expect(reads).toHaveBeenCalledTimes(1);
      return;
    }
    if (reason === "hidden") {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(signal.aborted).toBe(true);
      await advance(30000);
      expect(reads).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    } else {
      await advance(5000);
      expect(signal.aborted).toBe(true);
      expect(view.container.textContent).toContain("private-pdf");
      await advance(1000);
    }
    view.expectErased();
    expect(view.container.outerHTML).not.toContain("private-pdf");
    await advance(30000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("fences a late snapshot and its finally while the replacement check is pending", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const mock = server(), view = privateScope(mock.api);
    await act(async () => {});
    let old!: (run: SkillRunView) => void, fresh!: (run: SkillRunView) => void;
    const reads = vi.spyOn(mock.api, "getSkillRun")
      .mockImplementationOnce(() => new Promise(resolve => { old = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { fresh = resolve; }));
    await advance(3000);
    for (const state of ["hidden", "visible"] as const) {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    expect(reads.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(reads).toHaveBeenCalledTimes(2);
    await act(async () => old({ ...partial, sourceRedacted: true }));
    await advance(3000);
    expect(view.onInvalidated).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(2);
    await act(async () => fresh({ ...partial, sourceRedacted: true }));
    view.expectErased();
  });

  it.each(["revoked", "redacted", "artifact"])("erases even hidden private content on an unchanged revision marked %s", async reason => {
    vi.useFakeTimers();
    const mock = server({ run: completed }), view = privateScope(mock.api);
    const reads = vi.spyOn(mock.api, "getSkillRun"), bodies = vi.spyOn(mock.api, "getSkillArtifact");
    await act(async () => {});
    await act(async () => mock.streams[0].close());
    expect(view.container.textContent).toContain(artifact.markdown.split("\n")[1]);
    expect(view.container.textContent).toContain("private-pdf");
    reads.mockClear(); bodies.mockClear();
    await advance(2999);
    expect(reads).not.toHaveBeenCalled();
    await advance(1);
    expect(reads).toHaveBeenCalledTimes(1);
    mock.setRun({ ...completed, state: reason === "revoked" ? "revoked" : "completed", sourceRedacted: reason === "redacted",
      artifacts: reason === "artifact" ? completed.artifacts.map(item => ({ ...item, state: "revoked" })) : completed.artifacts });
    await advance(3000);
    view.expectErased();
    expect(view.container.outerHTML).not.toContain("private-pdf");
    expect(view.container.textContent).not.toContain(outline.markdown);
    expect(bodies).not.toHaveBeenCalled();
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it.each(["unmount", "project"])("pauses partial checks while hidden, retries transient failures and cleans up on %s", async change => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const mock = server(), view = render(standalone(mock.api));
    await act(async () => {});
    const reads = vi.spyOn(mock.api, "getSkillRun").mockRejectedValueOnce(new Error("offline"));
    const bodies = vi.spyOn(mock.api, "getSkillArtifact");
    await advance(6000);
    expect(reads).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain(artifact.markdown.split("\n")[1]);
    await advance(3000);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(bodies).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    if (change === "unmount") view.unmount();
    else view.rerender(<WorkbenchSkillRunPanel api={mock.api} projectId="p2" authzEpoch={2} runIds={[]} />);
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

describe("versioned report reader", () => {
  const note = { ...artifact, id: "reading-B", revision: 2,
    markdown: "# 标题\n## 第一章\n```\n## 示例\n```\n### 第二章\n研究发现" };
  const artifacts = [outline, artifact, note];
  const run = { ...completed, artifacts: artifacts.map(({ id, kind, revision, state }) => ({ id, kind, revision, state })) };

  it("prefers the latest note, keeps explicit selection on refresh and exposes stage details", async () => {
    const mock = server({ run, artifacts });
    const { container } = render(standalone(mock.api));
    const main = await screen.findByRole("button", { name: "精读最终报告 v2" });
    expect(main.getAttribute("aria-pressed")).toBe("true");
    const progress = screen.getByRole("button", { name: /3\/3 阶段/ });
    expect(container.querySelector(".wb-steps")).toBeNull();
    fireEvent.click(progress);
    expect(container.querySelectorAll(".wb-steps li")).toHaveLength(3);
    const history = screen.getByText("阶段记录");
    expect(history.closest("details")!.open).toBe(false);
    fireEvent.click(history);
    fireEvent.click(screen.getByRole("button", { name: /阶段草稿 v1/ }));
    expect(screen.getByRole("heading", { name: "合成精读笔记" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /组会 PPT/ }));
    fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
    await waitFor(() => expect(mock.streams.length).toBe(2));
    expect(screen.getByRole("button", { name: /组会 PPT/ }).getAttribute("aria-pressed")).toBe("true");
  });

  it("ranks ready revisions first, falls back to newest draft and keeps live steps visible", async () => {
    const items = [2, 1, 3].map(revision => ({ id: "report" + revision, kind: "review" as const, revision, state: "partial" as const }));
    const live = { ...partial, state: "running" as const, skillKey: "review_diagnosis" as const, artifacts: items };
    expect(groupSkillOutputs(live).primary?.revision).toBe(3);
    expect(groupSkillOutputs({ ...live, artifacts: [items[2], { ...items[1], state: "ready" }, { ...items[0], state: "ready" }] }).primary?.revision).toBe(2);
    render(standalone(server({ run: { ...live, artifacts: [] } }).api));
    expect(await screen.findByRole("list", { name: "研究进度" })).toBeTruthy();
  });

  it("navigates actual headings only and copies and downloads the selected Markdown", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined), scroll = vi.fn(), click = vi.fn();
    const createObjectURL = vi.fn(() => "blob:report"), revokeObjectURL = vi.fn();
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = revokeObjectURL; });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { click(this.download); });
    try {
      const mock = server({ run, artifacts });
      render(standalone(mock.api));
      const toc = await screen.findByText("章节目录");
      fireEvent.click(toc);
      const target = screen.getByRole("heading", { name: "第二章" });
      target.scrollIntoView = scroll;
      expect(within(screen.getByRole("navigation")).getAllByRole("button")).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "第二章" }));
      expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
      expect(toc.closest("details")!.open).toBe(false);
      const reads = vi.spyOn(mock.api, "getSkillRun");
      fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
      await screen.findByText("已复制");
      expect(reads).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(note.markdown);
      fireEvent.click(screen.getByRole("button", { name: "导出 .md" }));
      await waitFor(() => expect(click).toHaveBeenCalledWith("reading_note-v2.md"));
      expect(reads).toHaveBeenCalledTimes(2);
      expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:report");
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("retained drafts after SSE closes", () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const actions = ["复制 Markdown", "导出 .md"] as const;
  const button = (name: string) => screen.getByRole("button", { name });
  afterEach(() => vi.unstubAllGlobals());

  async function closedRun(run: SkillRunView) {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const writeText = vi.fn(), createObjectURL = vi.fn(() => "blob:test");
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = vi.fn(); });
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const mock = server({ run }), view = privateScope(mock.api);
    await act(async () => {});
    await act(async () => mock.streams[0].close());
    const reads = vi.spyOn(mock.api, "getSkillRun");
    expect(view.container.textContent).toContain(artifact.markdown.split("\n")[1]);
    expect(view.container.textContent).toContain("private-pdf");
    for (const action of actions) expect(button(action)).toBeTruthy();
    function noTransfer() {
      expect(writeText).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
    }
    return { mock, view, reads, visibility, noTransfer, checkErased() {
      view.expectErased();
      expect(view.container.outerHTML).not.toContain("private-pdf");
      for (const action of actions) expect(view.container.textContent).not.toContain(action);
      noTransfer();
    } };
  }

  describe.each(["cancelled", "failed", "partial", "completed"] as const)("%s with reading_note v1", state => {
    const run = { ...partial, state };
    it.each(["poll", "foreground", ...actions])("revokes the entire scope via %s", async trigger => {
      const { mock, reads, visibility, checkErased } = await closedRun(run);
      mock.setRun({ ...run, sourceRedacted: true });
      if (trigger === "poll") {
        await advance(2999);
        expect(reads).not.toHaveBeenCalled();
        await advance(1);
      } else if (trigger === "foreground") {
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        await advance(9000);
        expect(reads).not.toHaveBeenCalled();
        visibility.mockReturnValue("visible");
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      } else {
        await act(async () => { fireEvent.click(button(trigger)); });
      }
      expect(reads).toHaveBeenCalledTimes(1);
      checkErased();
      await advance(9000);
      expect(reads).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(actions)("%s preflight", action => {
    it.each([401, 403, 404])("erases on HTTP %i", async status => {
      const { mock, checkErased } = await closedRun(completed);
      mock.fetchImpl.mockResolvedValueOnce(json({}, status));
      await act(async () => { fireEvent.click(button(action)); });
      checkErased();
    });

    it.each(["offline", "version", "missing"])("blocks an unconfirmed body on %s", async reason => {
      const { mock, reads, noTransfer, checkErased } = await closedRun(completed);
      if (reason === "offline") reads.mockRejectedValueOnce(new Error("offline"));
      else mock.setRun({ ...completed, artifacts: reason === "missing" ? [] :
        completed.artifacts.map(item => ({ ...item, revision: item.revision + 1 })) });
      await act(async () => { fireEvent.click(button(action)); });
      if (reason === "missing") checkErased();
      else expect(screen.getByText(/无法确认权限或版本/)).toBeTruthy();
      noTransfer();
    });

    it.each(["timeout", "switch", "unmount", "revocation", "hidden"])("fences a late success after %s", async reason => {
      const { mock, view, reads, visibility, noTransfer, checkErased } = await closedRun(completed);
      let finish!: (run: SkillRunView) => void;
      reads.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      fireEvent.click(button(action));
      const signal = reads.mock.calls[0][1]!.signal!;
      expect(signal.aborted).toBe(false);
      noTransfer();
      if (reason === "switch") {
        fireEvent.click(screen.getByRole("button", { name: /组会 PPT/ }));
        fireEvent.click(screen.getByRole("button", { name: /精读最终报告/ }));
      } else if (reason === "unmount") view.unmount();
      else if (reason === "hidden") {
        visibility.mockReturnValue("hidden");
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      } else if (reason === "revocation") {
        mock.setRun({ ...completed, sourceRedacted: true });
        await advance(3000);
        checkErased();
      } else {
        await advance(4999);
        expect(signal.aborted).toBe(false);
        await advance(1);
        expect(screen.getByText(/无法确认权限或版本/)).toBeTruthy();
      }
      expect(signal.aborted).toBe(true);
      await act(async () => { finish(completed); });
      noTransfer();
    });
  });
});
