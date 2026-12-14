// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WorkbenchAgentWorkspace from "./WorkbenchAgentWorkspace";
import type { WorkbenchAgentWorkspaceProps } from "./WorkbenchAgentWorkspace";
import { WorkbenchApi, type Session } from "./workbench-api";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { NATURE_SKILLS } from "./workbench-agent-skills";
import { readableManifestFixture, researchArtifactsFixture, skillRunPartialFixture, skillRunArtifactFixture, encodeSkillRunEvent, skillRunEventFixture } from "./workbench-skill-runs-fixtures";
import type { SkillRunView } from "./workbench-research-contracts";

const stamp = "2026-12-10T00:00:00Z";
const login: Session = { authenticated: true, csrf_token: "offline-csrf", expires_at: "2099-01-01T00:00:00Z", member: {
  user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null,
  is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2,
} };
const sessions = ["p1", "p2"].map((studyId, i) => ({ sessionId: `s${i + 1}`, studyId, title: `会话 ${studyId}`, memoryMode: "confirm_first", createdAt: stamp }));
const projects = ["p1", "p2"].map(id => ({ id, name: `项目 ${id}`, description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 }));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>, closed = false;
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel() { closed = true; } }), { headers: { "Content-Type": "text/event-stream" } });
  return { response, send(frame: string) { if (!closed) controller.enqueue(new TextEncoder().encode(frame)); }, get closed() { return closed; } };
}
let api: WorkbenchApi, fetcher: ReturnType<typeof vi.fn<typeof fetch>>, run: SkillRunView;
let streams: ReturnType<typeof openStream>[], interceptor: ((path: string, init: RequestInit) => Response | Promise<Response> | undefined) | undefined;
let clearPrivate: (() => void) | undefined;
const registerClear = (listener: () => void) => { clearPrivate = listener; return () => undefined; };
let evidence = structuredClone(researchArtifactsFixture.evidence);
let judgments = structuredClone(researchArtifactsFixture.judgments);
const selected = { id: "paper-selection", quote: "", reference: { id: "local:private-pdf", kind: "local_file" as const, fileId: "private-pdf", parseVersion: "parse-v1", label: "paper.pdf" } };
function previewResponse(body: { files: { fileId: string; parseVersion: string; locationId?: string }[]; evidenceIds: string[]; query: string }, id = "m1") {
  const view = structuredClone(readableManifestFixture);
  view.id = view.manifest!.id = id;
  view.manifest!.query = body.query;
  const original = view.manifest!.materials.at(-1)!;
  view.manifest!.materials = [...body.files.map(file => ({ ...original, sourceKey: "local_file:" + file.fileId,
    pinnedRevision: file.parseVersion, locator: { ...original.locator, locationId: file.locationId ?? null, page: null, parseVersion: file.parseVersion } })),
    ...body.evidenceIds.map(evidenceId => ({ ...original, evidenceId }))];
  return json({ view, manifestId: id, scopeDigest: view.manifest!.digest, revision: 1, estimatedMaxCalls: 3, expiresAt: 1234567890,
    files: view.manifest!.materials.map(m => ({ fileId: m.sourceKey.slice(11), filename: "paper.pdf", locationId: m.locator.locationId,
      totalPages: 19, textPages: 19, parseVersion: m.pinnedRevision, selectedRanges: [[1,19]], visualPendingPages: [3,4], estimatedPages: [1,2], unreadablePages: [] })) }, 201);
}
beforeEach(() => {
  vi.stubGlobal("innerWidth", 1280); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.stubGlobal("EventSource", vi.fn(() => { throw new Error("Use authenticated fetch SSE"); }));
  localStorage.clear(); streams = []; interceptor = undefined; clearPrivate = undefined;
  run = structuredClone(skillRunPartialFixture); evidence = structuredClone(researchArtifactsFixture.evidence); judgments = structuredClone(researchArtifactsFixture.judgments);
  vi.spyOn(WorkbenchApi.prototype, "studies").mockResolvedValue({ items: projects, total: 2, offset: 0, limit: 20 });
  vi.spyOn(WorkbenchApi.prototype, "jobs").mockResolvedValue({ items: [], total: 0, offset: 0, limit: 20 });
  fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input), "https://offline.test"), path = url.pathname, method = init.method ?? "GET";
    const intercepted = interceptor?.(path, init); if (intercepted) return intercepted;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (path === "/api/agent/usage") return json({ track1: {}, track2: {} }); // Usage is independent of this flow.
    if (path === "/api/agent/sessions") return json({ sessions, hasMore: false, total: 2 });
    if (path.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
    if (path === "/api/agent/local-files") return json({ files: [], total: 0, limit: 100, offset: 0 });
    if (path.endsWith("/research-cards")) return json({ sessionId: path.split("/")[4], cards: [] });
    if (/\/sessions\/s[12]$/.test(path)) return json({ ...sessions.find(item => path.endsWith(item.sessionId)), messages: [], turns: [] });
    if (path.endsWith("/evidence") && method === "GET") return json({ items: path.includes("/p1/") ? evidence : [], nextCursor: null });
    if (path.endsWith("/evidence") && method === "POST") { const item = { ...evidence[0], ...body, id: "new-evidence", kind: "local_file", projectId: "p1", revision: 1 }; evidence = [...evidence, item]; return json(item, 201); }
    if (path.includes("/evidence/") && method === "DELETE") { evidence = evidence.filter(item => !path.endsWith(item.id)); return new Response(null, { status: 204 }); }
    if (path.endsWith("/judgments") && method === "GET") return json({ items: path.includes("/p1/") ? judgments : [], nextCursor: null });
    if (path.includes("/judgments/") && method === "PATCH") {
      const previous = judgments.at(-1)!;
      const { expectedRevision: _revision, ...changes } = body;
      const revised = { ...previous, ...changes, revision: previous.revision + 1, supersedesRevision: previous.revision };
      judgments = [...judgments.map(item => ({ ...item, lifecycle: "superseded" as const })), revised]; return json(revised);
    }
    if (path.includes("/judgments/") && method === "DELETE") { judgments = []; return new Response(null, { status: 204 }); }
    if (path.endsWith("/mechanism-matrix")) return json({ items: path.includes("/p1/") ? researchArtifactsFixture.matrix : [] });
    if (path.endsWith("/research-materials/preview")) return previewResponse(body);
    if (path.endsWith("/confirm-and-start") && method === "POST") { run = { ...run, skillKey: body.skillKey, manifestId: readableManifestFixture.id }; return json(run, 202); }
    if (path.endsWith("/events")) { const stream = openStream(); streams.push(stream); return stream.response; }
    if (path.includes("/verification")) return json(null);
    if (path.includes("/artifacts/")) return json(skillRunArtifactFixture);
    if (path.endsWith("/resume")) { run = { ...run, revision: run.revision + 1, state: "completed", nextStage: null, errorCode: null }; return json(run, 202); }
    if (path.endsWith("/cancel")) { run = { ...run, revision: run.revision + 1, state: "cancelled" }; return json(run); }
    if (path.includes("/skill-runs/")) return json(run);
    if (path.endsWith("/turns") && method === "POST") return json({ turnId: "chat-t1", sessionId: "s1", state: "completed", errorCode: null, retryable: false,
      settlementState: "settled", lastEventId: null, eventsUrl: "/api/agent/turns/chat-t1/events", createdAt: stamp, completedAt: stamp, requestedSkill: null });
    throw new Error(`Unexpected offline request: ${method} ${path}`);
  });
  vi.stubGlobal("fetch", fetcher); api = new WorkbenchApi(); api.adoptSession(login);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function Harness({ available = true, overrides = {} }: { available?: boolean; overrides?: Partial<WorkbenchAgentWorkspaceProps> }) {
  const location = useLocation(), navigate = useNavigate();
  return <WorkbenchAgentWorkspace api={api} session={login} available={available} researchSearch={location.search} onNavigate={navigate}
    onArchives={() => undefined} deletedReports={new Set()} onReportDeleted={() => undefined}
    onClearMemory={registerClear} renderReportPanel={() => <p>原报告阅读器</p>} {...overrides} />;
}
const input = () => screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
async function mount(strict = false, overrides: Partial<WorkbenchAgentWorkspaceProps> = {}, researchReady = true) {
  const ui = <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ initialSelection: selected, ...overrides }} /></MemoryRouter>;
  const view = render(strict ? <StrictMode>{ui}</StrictMode> : ui);
  await screen.findByRole("button", { name: "会话 p1" }); await waitFor(() => expect(input().disabled).toBe(false));
  // Existing collection-editing flows start with an explicit visit to their panel.
  if (researchReady) {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
    fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
  }
  return view;
}
const posts = (suffix: string) => fetcher.mock.calls.filter(([url, init]) => String(url).endsWith(suffix) && init?.method === "POST");
const collectionReads = () => fetcher.mock.calls.filter(([url, init]) => /\/projects\/[^/]+\/(evidence|judgments|mechanism-matrix)(?:\?|$)/.test(String(url)) && (init?.method ?? "GET") === "GET");
async function prepare(label = "精读论文", typed = false) {
  if (!typed) { fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: `@${label}` })); }
  fireEvent.change(input(), { target: { value: `${typed ? `@${label} ` : ""}分析这篇论文的机制与实验` } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/confirm-and-start")).toHaveLength(0);
}
async function confirm() {
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  await screen.findByText((_, element) => element?.className === "wb-research-markdown" && element.textContent === skillRunArtifactFixture.markdown.replace(/^# /, "").replace("\n", ""));
}
it("previews only the selected file without fetching project collections", async () => {
  await mount(false, {}, false);
  await prepare();
  expect(within(screen.getByRole("region", { name: "材料确认清单" })).getByText("paper.pdf")).toBeTruthy();
  await confirm();
  expect(collectionReads()).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(3));
});
it("keeps default reports and ordinary project navigation free of research collection requests", async () => {
  await mount(true, {}, false);
  expect(screen.getByRole("tab", { name: "当前成果" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("—"); expect(collectionReads()).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); expect(collectionReads()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await waitFor(() => expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe("p2"));
  expect(fetcher.mock.calls.filter(([url]) => /\/(evidence|judgments|mechanism-matrix|material-manifests|skill-runs)(?:[/?]|$)/.test(String(url)))).toHaveLength(0);
  expect(screen.getByLabelText("项目 p2 证据条数").textContent).toBe("—"); expect(collectionReads()).toHaveLength(0);
});
it.each([false, true])("loads the matrix only when requested (%s) and reuses scoped data", async compare => {
  await mount(false, {}, false);
  const visit = () => fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  visit();
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  expect(collectionReads()).toHaveLength(2);
  expect(collectionReads().some(([url]) => String(url).includes("mechanism-matrix"))).toBe(false);
  if (compare) fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(compare ? 3 : 2));
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); visit();
  expect(collectionReads()).toHaveLength(compare ? 3 : 2);
});
it("prepares a Nature Skill directly from the default report tab and updates the evidence count on demand", async () => {
  await mount(false, {}, false); expect(collectionReads()).toHaveLength(0);
  await prepare("精读论文", true);
  expect(collectionReads()).toHaveLength(0);
  expect(posts("/research-materials/preview")).toHaveLength(1); expect(posts("/confirm-and-start")).toHaveLength(0);
  await confirm(); expect(posts("/confirm-and-start")).toHaveLength(1);
});
it.each(Object.entries(NATURE_SKILLS))("wires @%s through a real workspace, manifest, run, SSE and two tabs", async (key, skill) => {
  await mount(); await prepare(skill.label, key === "review_diagnosis");
  const payload = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(payload.projectId).toBe("p1"); expect(payload.files).toHaveLength(1); expect(payload.evidenceIds).toEqual([]);
  expect(within(screen.getByRole("region", { name: "材料确认清单" })).getByText("local_file:private-pdf")).toBeTruthy();
  await confirm();
  const [url, init] = posts("/confirm-and-start")[0];
  const manifest = readableManifestFixture.manifest!;
  expect(String(url)).toBe(`/api/agent/sessions/${manifest.sessionId}/material-manifests/${manifest.id}/confirm-and-start`);
  expect(JSON.parse(String(init?.body))).toEqual({ skillKey: key, workflowVersion: "v1", expectedDigest: manifest.digest,
    expectedRevision: manifest.revision, confirmExplicit: true, requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/i) });
  expect(posts("/skill-runs")).toHaveLength(0);
  expect(screen.getByRole("tab", { name: "当前成果" }).getAttribute("aria-selected")).toBe("true");
  await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.phase", { phase: "causal_chain_reading" }, 6, 6)));
    streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.heartbeat", { heartbeatAt: "2099-01-01T01:00:00Z" }, 7, 7))); });
  await screen.findByText("2099-01-01T01:00:00Z"); expect(screen.getByText("causal_chain_reading")).toBeTruthy();
  for (const name of ["项目资料", "当前成果"]) {
    fireEvent.click(screen.getByRole("tab", { name })); expect(screen.getByRole("tabpanel", { name })).toBeTruthy();
  }
  expect(posts("/turns")).toHaveLength(0); expect(localStorage.length).toBe(0);
});
it("shows five primary actions and finds all eleven by name", async () => {
  await mount(true); fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
  const primary = ["深度研究", "精读论文", "定义问题", "设计方法", "审稿诊断"];
  expect(screen.getAllByRole("option").map(item => item.getAttribute("aria-label"))).toEqual(primary.map(name => `@${name}`));
  for (const name of [...primary, "拆解报告", "跨报告对比", "检索笔记", "自动检索", "检索公开资料", "查询我的反馈"]) {
    fireEvent.change(input(), { target: { value: `@${name}` } });
    expect(screen.getByRole("option", { name: `@${name}` })).toBeTruthy();
  }
  fireEvent.change(input(), { target: { value: "@compare" } });
  expect(screen.getByRole("option", { name: "@跨报告对比" })).toBeTruthy();
});
it("supports partial resume and cancellation using the real clients", async () => {
  await mount(); await prepare(); await confirm();
  fireEvent.click(screen.getByRole("button", { name: "继续下一阶段" }));
  await screen.findByText("已完成", { selector: "strong" }); expect(posts("/resume")).toHaveLength(1);
});
it("cancels a partial run without submitting another run", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
  await screen.findByText("已取消", { selector: "strong" }); expect(posts("/cancel")).toHaveLength(1); expect(posts("/confirm-and-start")).toHaveLength(1);
});
it("shows a friendly 503 without writing a chat message or retrying the request", async () => {
  await mount(); await prepare(); interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? json({ detail: { code: "stage_executor_unavailable" } }, 503) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  const notice = await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  expect(notice.textContent).toBe("科研执行器尚未接入，暂时无法启动或恢复。");
  expect(screen.getAllByText("科研执行器尚未接入，暂时无法启动或恢复。")).toHaveLength(1);
  expect(document.body.textContent).not.toContain("检查网络"); expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(1); expect(posts("/turns")).toHaveLength(0);
});
it("does not send unrelated project pins, including other local files", async () => {
  await mount(); await prepare();
  const body = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(body.evidenceIds).toEqual([]);
  expect(body.files).toEqual([{ fileId: "private-pdf", parseVersion: "parse-v1", pages: [] }]);
  expect(posts("/evidence")).toHaveLength(0);
});
it.each([
  { code: "billing_reconciliation_required" }, { code: "unknown_pending" },
  { code: "state_conflict", reason: "billing_reconciliation_required" },
  { code: "manifest_rebuild_required", reason: "billing_reconciliation_required", rebuildRequired: true },
])("keeps a single billing notice, the material card and its request key after %j", async detail => {
  await mount(); await prepare(); const manifestPosts = posts("/research-materials/preview").length;
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? json({ detail }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  const message = "费用待核销，请稍候或联系核销；请勿重复重建确认卡。";
  expect((await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert")).textContent).toBe(message);
  expect(screen.getAllByText(message)).toHaveLength(1); expect(document.body.textContent).not.toContain("此确认卡已失效");
  expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull(); expect(posts("/research-materials/preview")).toHaveLength(manifestPosts);
  expect(posts("/confirm-and-start")).toHaveLength(1); expect(posts("/turns")).toHaveLength(0);
  const first = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body));
  // A later explicit retry after reconciliation still addresses the original attempt.
  interceptor = undefined; await confirm();
  expect(JSON.parse(String(posts("/confirm-and-start")[1][1]?.body))).toEqual(first); expect(posts("/research-materials/preview")).toHaveLength(manifestPosts);
});
it("rebuilds an actually stale manifest without retaining a contradictory notice", async () => {
  await mount(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST"
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重建确认卡" }); expect(document.body.textContent).not.toContain("检查网络");
  expect(document.body.textContent).not.toContain("费用待核销");
  interceptor = (path, init) => {
    if (!path.endsWith("/research-materials/preview")) return;
    return previewResponse(JSON.parse(String(init.body)), "rebuilt-m2");
  };
  fireEvent.click(screen.getByRole("button", { name: "重建确认卡" }));
  await screen.findByRole("button", { name: "确认并开始分析" }); expect(posts("/research-materials/preview")).toHaveLength(2);
});
it("shows only a connection notice for a real no-response confirmation and preserves its request key", async () => {
  await mount(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? Promise.reject(new TypeError("offline")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  expect(await screen.findByText(/请检查网络。重试仅核对/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull();
  const first = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body)); interceptor = undefined;
  expect(document.body.textContent).not.toContain("paper.pdf");
  fireEvent.click(screen.getByRole("button", { name: "重试原确认" }));
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  expect(JSON.parse(String(posts("/confirm-and-start")[1][1]?.body))).toEqual(first); expect(posts("/turns")).toHaveLength(0);
});
it("erases project A on switching and fences a delayed artifact body", async () => {
  await mount(); await prepare();
  let finish!: (response: Response) => void;
  interceptor = path => path.includes("/artifacts/") ? new Promise(resolve => { finish = resolve; }) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" })); await waitFor(() => expect(finish).toBeTruthy());
  const old = document.querySelector(".wb-research-artifacts")!.getAttribute("data-project-id"); expect(old).toBe("p1");
  fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await act(async () => { finish(json({ ...skillRunArtifactFixture, markdown: "LATE PRIVATE BODY" })); });
  expect(document.body.textContent).not.toContain("LATE PRIVATE BODY");
  expect(document.querySelector(".wb-research-artifacts")!.getAttribute("data-project-id")).toBe("p2");
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull(); expect(streams.every(stream => stream.closed)).toBe(true);
});
it.each(["source.revoked", "401", "logout"])("immediately clears private report, draft, materials and artifacts on %s", async reason => {
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "PRIVATE DRAFT" } });
  if (reason === "logout") act(() => { clearPrivate!(); });
  else if (reason === "401") {
    interceptor = path => path.includes("/skill-runs/") ? json({ detail: { code: "unauthenticated" } }, 401) : undefined;
    await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "partial", nextStage: "synthesis", errorCode: null }, 9, 9))); });
    await screen.findByText("私人工作区已清空，请重新确认登录状态。");
  } else await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  await waitFor(() => expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]));
  expect(document.body.textContent).not.toContain("PRIVATE DRAFT"); expect((screen.queryByRole("textbox", { name: "消息" }) as HTMLTextAreaElement | null)?.value ?? "").not.toContain("PRIVATE DRAFT");
  if (reason === "source.revoked") {
    fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
    await waitFor(() => expect(input().disabled).toBe(false)); expect(input().value).toBe("");
  }
  expect(localStorage.length).toBe(0);
});
it("keeps ordinary chat on /turns and deep research on the existing confirmation chain", async () => {
  await mount(); fireEvent.change(input(), { target: { value: "普通问答" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1)); expect(posts("/research-materials/preview")).toHaveLength(0);
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
  fireEvent.change(input(), { target: { value: "研究高性能计算" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("region", { name: "深度研究确认" }); expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("removes evidence with its revision and refreshes the sidebar count", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const basket = screen.getByRole("region", { name: "项目证据篮子" });
  fireEvent.click(within(basket).getAllByRole("button", { name: /^移除 / })[0]);
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("2"));
  const removed = fetcher.mock.calls.find(([, init]) => init?.method === "DELETE"); expect(removed?.[1]?.headers).toHaveProperty("If-Match");
});
it("adds a pinned source through the basket and includes it in the next manifest", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(screen.getByText("加入项目证据"));
  fireEvent.change(screen.getByRole("textbox", { name: "来源标识" }), { target: { value: "local_file:new-pdf" } });
  fireEvent.change(screen.getByRole("textbox", { name: "固定版本" }), { target: { value: "parse-new" } });
  fireEvent.click(screen.getByRole("button", { name: "加入证据" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("4"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /本次引用 local_file:new-pdf/ }));
  await prepare(); const request = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(request.evidenceIds).toEqual(["new-evidence"]);
});
it("pins an explicitly referenced local PDF before preparing the material card", async () => {
  await mount(false, { initialSelection: { id: "pdf-selection", quote: "", reference: { id: "local:new-pdf", kind: "local_file", fileId: "new-pdf", parseVersion: "parse-new", label: "我的 PDF" } } });
  await prepare(); expect(posts("/evidence")).toHaveLength(0);
  const request = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(request.files).toEqual([{ fileId: "new-pdf", parseVersion: "parse-new", pages: [] }]);
});
it("saves scientific revisions while showing one current editor and its history", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  fireEvent.change(screen.getByRole("textbox", { name: "判断内容" }), { target: { value: "经过证据核查的新科学判断" } });
  fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(judgments).toHaveLength(2));
  await screen.findByText("经过证据核查的新科学判断", { selector: ".wb-claim" });
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  await waitFor(() => expect(screen.getAllByRole("textbox", { name: "判断内容" })).toHaveLength(1));
  const update = fetcher.mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body))).toMatchObject({ claim: "经过证据核查的新科学判断", readiness: "draft", expectedRevision: researchArtifactsFixture.judgments[0].revision });
});
it("privacy-deletes a judgment and clears dependent workspace caches", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
   fireEvent.click(screen.getByRole("button", { name: "隐私彻底删除" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "确认隐私删除" })).getByRole("button", { name: "永久删除" }));
  await waitFor(() => expect(judgments).toHaveLength(0));
  await waitFor(() => expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]));
  expect(screen.queryByRole("textbox", { name: "判断内容" })).toBeNull(); expect(input().value).toBe("");
});
it("drops a delayed manifest after the user switches project", async () => {
  await mount(); let finish!: (response: Response) => void;
  interceptor = path => path.endsWith("/research-materials/preview") ? new Promise(resolve => { finish = resolve; }) : undefined;
  fireEvent.change(input(), { target: { value: "@定义问题 项目 A 的问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(finish).toBeTruthy()); fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await act(async () => { finish(previewResponse({ query: "项目 A 的问题", files: [selected.reference], evidenceIds: [] })); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull(); expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("clears the active project's artifacts and draft when the project is deleted", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "DELETED PROJECT DRAFT" } });
  vi.spyOn(api, "deleteStudy").mockResolvedValue({ studyId: "p1", deleteState: "complete", affectedReportIds: [], failedReportIds: [] });
  vi.mocked(api.studies).mockResolvedValue({ items: [projects[1]], total: 1, offset: 0, limit: 20 });
  fireEvent.click(screen.getByRole("button", { name: "项目操作：项目 p1" })); fireEvent.click(screen.getByRole("menuitem", { name: "删除项目" }));
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe(""));
  expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]); expect(input().value).toBe("");
  expect(document.body.textContent).not.toContain("DELETED PROJECT DRAFT"); expect(streams.every(stream => stream.closed)).toBe(true);
});
const untrustedScientificText = '<script>globalThis.injected = true</script><img src="https://assets.invalid/probe.png"> ![](https://assets.invalid/image.png) [原文](https://assets.invalid/paper)';
it.each(["artifact", "judgment", "report_excerpt"])("keeps untrusted %s content literal without injecting scripts, images or anchors", async surface => {
  if (surface === "judgment") judgments = judgments.map(card => ({ ...card, claim: untrustedScientificText, route: { ...card.route, sourceEvidence: untrustedScientificText } }));
  if (surface === "report_excerpt") evidence = evidence.map((item, index) => index ? item : ({ ...item, kind: "report_excerpt", locator: { ...item.locator, section: untrustedScientificText }, limitations: [untrustedScientificText] }));
  if (surface === "artifact") interceptor = path => path.includes("/artifacts/") ? json({ ...skillRunArtifactFixture, markdown: untrustedScientificText }) : undefined;
  await mount();
  if (surface === "artifact") {
    await prepare(); fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
    await screen.findByText((_, element) => element?.tagName === "P" && element.textContent === untrustedScientificText);
  } else {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    if (surface === "judgment") {

      fireEvent.click(screen.getByRole("button", { name: "修订" }));
      expect(screen.getByRole("textbox", { name: "判断内容" }).textContent).toBe(untrustedScientificText);
    } else expect(screen.getAllByText(untrustedScientificText).length).toBeGreaterThan(0);
  }
  const panel = screen.getByRole("tabpanel", { name: surface === "artifact" ? "当前成果" : "项目资料" });
  expect(panel.textContent).toContain(untrustedScientificText); expect(panel.querySelectorAll("script,img,a")).toHaveLength(0);
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("assets.invalid"))).toBe(false);
});
it.each(["project-switch", "source.revoked"])("fences ignored AbortSignals on late evidence and artifacts after %s, including return to the original session", async boundary => {
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "A PRIVATE DRAFT" } });
  const late: { path: string; signal: AbortSignal; finish: (response: Response) => void }[] = [];
  // No abort listener: these transports deliberately resolve after their callers have been cleared.
  interceptor = (path, init) => path.includes("/artifacts/") || (path === "/api/agent/projects/p1/evidence" && (init.method ?? "GET") === "GET")
    ? new Promise(resolve => { late.push({ path, signal: init.signal!, finish: resolve }); }) : undefined;
  await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "partial" }, 6, 6))); });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(within(screen.getByRole("region", { name: "项目证据篮子" })).getAllByRole("button", { name: /^移除 / })[0]);
  await waitFor(() => expect(late).toHaveLength(2));
  if (boundary === "source.revoked") await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await waitFor(() => expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe("p2"));
  expect(input().value).toBe(""); expect(late.every(request => request.signal.aborted)).toBe(true);
  interceptor = undefined;
  // Resolve only after returning to the same project/session, to catch scope-ID reuse.
  fireEvent.click(screen.getByRole("button", { name: "会话 p1" })); await waitFor(() => expect(input().disabled).toBe(false));
  await act(async () => { for (const request of late) request.finish(request.path.includes("/artifacts/")
    ? json({ ...skillRunArtifactFixture, revision: 2, markdown: "LATE REVOKED ARTIFACT" })
    : json({ items: [{ ...researchArtifactsFixture.evidence[0], sourceKey: "arxiv:LATE_REVOKED_EVIDENCE" }], nextCursor: null })); });
  expect(document.body.textContent).not.toContain("LATE REVOKED ARTIFACT"); expect(document.body.textContent).not.toContain("LATE_REVOKED_EVIDENCE");
  if (boundary === "source.revoked") { expect(input().value).toBe(""); expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]); }
  else expect(input().value).toBe("A PRIVATE DRAFT"); // Ordinary navigation still preserves an authorized draft.
  expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
});

it("stops on no_readable_material with a no-charge explanation", async () => {
  await mount(); await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? json({ detail: { code: "no_readable_material" } }, 422) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  expect(await screen.findByText(/已停止启动且未扣费/)).toBeTruthy();
  expect(posts("/confirm-and-start")).toHaveLength(1);
});
it("retires a pending card on draft change without starting a run", async () => {
  await mount(); await prepare();
  expect(screen.getByText(/已存入项目的资料保留/)).toBeTruthy();
  fireEvent.change(input(), { target: { value: "换个问题" } });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("pins a different paragraph in the same PDF and revision", async () => {
  await mount(false, { initialSelection: { id: "segment", quote: "", reference: {
    id: "paragraph", kind: "local_file", fileId: "private-pdf", parseVersion: "parse-v1", locationId: "reader-l42", page: 6, label: "原文" } } });
  await prepare();
  expect(JSON.parse(String(posts("/research-materials/preview")[0][1]?.body)).files).toEqual([
    { fileId: "private-pdf", parseVersion: "parse-v1", locationId: "reader-l42", pages: [] }]);
});

it.each(["project", "revoked", "late-project", "late-revoked", "late-close", "inflight-project", "inflight-revoked"] as const)(
  "discards private transfers and pending quota checks on %s", async mode => {
    const { WorkbenchLocalFilesApi } = await import("./workbench-local-files-api");
    const upload = vi.spyOn(WorkbenchLocalFilesApi.prototype, "upload").mockRejectedValue(new Error("offline"));
    const limits = { limits: { singleFileBytes: { pdf: 1000, md: 1000, txt: 1000, html: 1000 } }, remaining: { files: 8, bytes: 2000 } };
    interceptor = path => path.endsWith("/limits") ? json(limits) : undefined;
    await mount();
    await prepare();
    await confirm();
    const next = screen.getByRole("button", { name: "项目 p2" });
    fireEvent.click(screen.getByRole("button", { name: "上传文献" }));
    const picker = await screen.findByLabelText("选择本地文献文件");
    await waitFor(() => expect(picker).toHaveProperty("disabled", false));
    let finish: (() => void) | undefined, quotaSignal: AbortSignal | null | undefined;
    const late = mode.startsWith("late"), inflight = mode.startsWith("inflight");
    if (late) interceptor = (path, init) => path.endsWith("/limits") ? new Promise(resolve => {
      quotaSignal = init.signal;
      finish = () => resolve(json(limits));
    }) : undefined;
    if (inflight) upload.mockImplementationOnce(() => new Promise((_, reject) => {
      finish = () => reject(new Error("late failure"));
    }));
    const files = [new File(["test"], "A_PRIVATE.txt")];
    if (inflight) files.push(new File(["second"], "A_SECOND.txt"));
    fireEvent.change(picker, { target: { files } });
    if (late || inflight) await waitFor(() => expect(finish).toBeTypeOf("function"));
    else {
      await screen.findByText("重试上传");
      expect(screen.getByText("A_PRIVATE.txt")).toBeTruthy();
    }
    if (mode.endsWith("project")) fireEvent.click(next);
    else if (mode === "late-close") fireEvent.click(screen.getByRole("button", { name: "关闭上传文献" }));
    else await act(async () => streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked",
      { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "上传文献" })).toBeNull());
    if (mode.endsWith("project")) expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe("p2");
    if (finish) await act(async () => finish!());
    if (late) expect(quotaSignal?.aborted).toBe(true);
    if (inflight) expect(upload.mock.calls[0][4]?.aborted).toBe(true);
    const retry = screen.queryByText("重试上传");
    if (retry) fireEvent.click(retry);
    expect(upload).toHaveBeenCalledTimes(late ? 0 : 1);
    expect(retry).toBeNull();
    expect(document.body.textContent).not.toContain("A_PRIVATE.txt");
    expect(document.body.textContent).not.toContain("A_SECOND.txt");
  },
);

it("keeps the same run and draft after subscription 403 and refreshes without another paid request", async () => {
  await mount();
  await prepare();
  interceptor = path => path.endsWith("/events") ? json({ detail: { code: "csrf_failed" } }, 403) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByText(/实时进度订阅失败/);
  expect(screen.queryByText(/来源或访问已撤销/)).toBeNull();
  fireEvent.change(input(), { target: { value: "保留这份未发送草稿" } });
  const reads = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith("/skill-runs/run-A"));
  expect(reads()).toHaveLength(1);
  run = { ...run, revision: run.revision + 1, state: "completed", nextStage: null, errorCode: null };
  interceptor = undefined;
  fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
  await screen.findByText("已完成");
  await waitFor(() => expect(streams).toHaveLength(1));
  expect(reads()).toHaveLength(2);
  expect(screen.queryByText(/实时进度订阅失败/)).toBeNull();
  expect(input().value).toBe("保留这份未发送草稿");
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(posts("/skill-runs")).toHaveLength(0);
  expect(posts("/resume")).toHaveLength(0);
  await act(async () => streams[0].send(encodeSkillRunEvent(skillRunEventFixture("source.revoked",
    { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))));
  await waitFor(() => expect(input().value).toBe(""));
  expect(screen.queryByRole("button", { name: "重新读取运行状态" })).toBeNull();
  expect(document.querySelector(".wb-research-markdown")).toBeNull();
});
