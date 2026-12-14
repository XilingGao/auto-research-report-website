// @vitest-environment jsdom
import { createElement as h } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import WorkbenchAgentWorkspace from "./WorkbenchAgentWorkspace";
import { WorkbenchApi, type Session } from "./workbench-api";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { readableManifestFixture, skillRunPartialFixture } from "./workbench-skill-runs-fixtures";
import { selectedFiles } from "./workbench-library-preview";

vi.mock("./WorkbenchLocalFileReader", () => ({
  default: ({ onBack, onSelectSegment }: { onBack: () => void; onSelectSegment: (segment: object, filename: string) => void }) =>
    h("div", null, h("button", { onClick: onBack }, "返回测试列表"),
      h("button", { onClick: () => onSelectSegment({ fileId: paper.fileId, parseVersion: "parse-v2",
        locationId: "segment-6", location: { kind: "pdf", page: 6 } }, paper.filename) }, "选此段精读")),
}));

const login = { authenticated: true, csrf_token: "test", expires_at: "2099-01-01T00:00:00Z",
  member: { user_id: "owner-A", username: "owner", display_name: "Owner", authz_version: 1, role: "researcher" } } as Session;
const paper = { fileId: "private-pdf", filename: "实验数据.pdf", format: "pdf", parseVersion: "parse-v1", state: "ready",
  phase: "complete", byteLength: 123, bindings: [{ bindingId: "session-binding", scope: "session", sessionId: "s1" }],
  coverage: { totalPages: 19, usablePages: [1], missing: [], issues: [] } };
const question = "分析吞吐量";
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const success = (segment = false) => {
  const view = structuredClone(readableManifestFixture);
  const material = view.manifest!.materials.at(-1)!;
  material.locator = { ...material.locator, locationId: null, page: null };
  if (segment) {
    material.pinnedRevision = "parse-v2";
    material.locator = { ...material.locator, parseVersion: "parse-v2", locationId: "segment-6", page: 6 };
  }
  view.manifest!.materials = [material]; view.manifest!.query = question;
  return json({ view, manifestId: view.id, revision: view.revision, scopeDigest: view.manifest!.digest, expiresAt: 3000000000, estimatedMaxCalls: 3,
    files: [{ fileId: paper.fileId, filename: paper.filename, parseVersion: material.pinnedRevision, totalPages: segment ? 21 : 19, textPages: 18,
      visualPendingPages: [3, 7, 9], selectedRanges: segment ? [[6, 6]] : [[1, 19]], unreadablePages: [5], locationId: material.locator.locationId, estimatedPages: [2, 4] }] }, 201);
};
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const input = () => screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
const send = () => { fireEvent.change(input(), { target: { value: question } }); click("发送"); };
const skill = () => { click("选择技能与引用"); fireEvent.click(screen.getByRole("option", { name: "@精读论文" })); };
const open = async () => {
  click("资料"); click("本地文献与笔记");
  return within(await screen.findByRole("article", { name: paper.filename }));
};
const select = async () => fireEvent.click((await open()).getByRole("button", { name: "引用本文件" }));

async function mount(preview: () => Response | Promise<Response> = success, confirm = () => json({})) {
  const api = new WorkbenchApi(); api.adoptSession(login);
  const stamp = "2026-12-10T00:00:00Z";
  const projects = ["p1", "p2"].map(id => ({ id, name: id, description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 }));
  const session = { sessionId: "s1", studyId: "p1", title: "测试会话", memoryMode: "confirm_first", createdAt: stamp };
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.spyOn(api, "studies").mockResolvedValue({ items: projects, total: 2, offset: 0, limit: 20 });
  vi.spyOn(api, "jobs").mockResolvedValue({ items: [], total: 0, offset: 0, limit: 20 });
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url, "https://offline.test").pathname;
    if (init.method === "POST") posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path.endsWith("/sessions")) return json({ sessions: [session], hasMore: false, total: 1 });
    if (path.endsWith("/sessions/s1")) return json({ ...session, messages: [], turns: [] });
    if (path.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
    if (path.endsWith("/local-files")) return json({ files: [paper, { ...paper, fileId: "other", filename: "其他.pdf" }], total: 2 });
    if (path.endsWith("/research-cards")) return json({ sessionId: "s1", cards: [] });
    if (path.endsWith("/bindings")) return json({ file: paper });
    if (path.endsWith("/confirm-and-start")) return confirm();
    if (path.endsWith("/preview")) return preview();
    return json({});
  });
  function App() {
    const location = useLocation(), navigate = useNavigate();
    return h(WorkbenchAgentWorkspace, { api, session: login, available: true, researchSearch: location.search,
      onNavigate: navigate, onArchives: () => undefined, deletedReports: new Set<string>(), onReportDeleted: () => undefined,
      renderReportPanel: () => null });
  }
  render(h(MemoryRouter, { initialEntries: ["/research?project=p1&session=s1"] }, h(App)));
  await screen.findByRole("button", { name: session.title });
  await waitFor(() => expect(input().disabled).toBe(false));
  return posted;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([true, false])("keeps citation mode through the reader, skill first %s", async first => {
  const posted = await mount();
  if (first) skill();
  const list = await open();
  fireEvent.click(list.getByRole("button", { name: /展开/ }));
  fireEvent.click(list.getByRole("button", { name: "阅读原文与笔记" }));
  click("返回测试列表");
  fireEvent.click(list.getByRole("button", { name: "引用本文件" }));
  if (!first) skill();
  expect((await open()).getByRole("button", { name: "已选中" })).toHaveProperty("disabled", true);
  click("关闭本地文献与引用"); send();
  const card = await screen.findByRole("region", { name: "材料确认清单" });
  for (const part of [paper.filename, "共 19 页", "可用文字 18 页", "3、7、9", "第 1–19 页", "第 2、4 页", "parse-v1"]) expect(card.textContent).toContain(part);
  expect(posted).toHaveLength(1);
  expect(posted[0].body.files).toEqual([{ fileId: paper.fileId, parseVersion: "parse-v1", pages: [] }]);
  expect(posted[0].body.evidenceIds).toEqual([]);
});

it("opens the picker for an empty selection and never widens a page-only reference", async () => {
  const posted = await mount(); skill(); send();
  await screen.findByRole("dialog", { name: "本地文献与引用" });
  expect(posted).toEqual([]);
  expect(() => selectedFiles([{ kind: "local_file", id: "x", label: "x", fileId: "f", parseVersion: "v1", page: 3 }], [])).toThrow();
});

it.each([true, false])("only offers a binding after a specific recoverable error, consent %s", async consent => {
  let missing = true;
  const posted = await mount(() => missing ? json({ detail: { code: "binding_missing", fileId: paper.fileId } }, 404) : success());
  skill(); await select(); send();
  await screen.findByText(/该文件目前仅绑定/);
  expect(posted).toHaveLength(1); expect(input().value).toBe(question);
  missing = false;
  if (consent) {
    click("加入本项目并重新检查");
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(posted[1]).toEqual({ path: "/api/agent/local-files/private-pdf/bindings", body: { scope: "study", studyId: "p1" } });
    expect(posted[2].path).toMatch(/preview$/);
  } else {
    click("移除此文件"); expect(document.body.textContent).not.toContain(paper.filename); expect(posted).toHaveLength(1);
  }
  expect(input().value).toBe(question);
});

it("discards a delayed successful preview after project change", async () => {
  let resolve!: (response: Response) => void;
  const posted = await mount(() => new Promise(done => { resolve = done; }));
  skill(); await select(); send(); await waitFor(() => expect(posted).toHaveLength(1));
  click("p2");
  await act(async () => resolve(success()));
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(document.body.textContent).not.toContain(paper.filename);
});

it.each([401,403,409,410])("clears selected file and draft on confirmed loss %s", async status => {
  await mount(() => json({ detail: { code: status === 401 ? "unauthenticated" : "source_revoked" } }, status));
  skill(); await select(); send();
  await waitFor(() => expect(document.body.textContent).not.toContain(paper.filename));
  expect((screen.queryByRole("textbox", { name: "消息" }) as HTMLTextAreaElement | null)?.value ?? "").toBe("");
  expect(screen.queryByText(/加入本项目并重新检查/)).toBeNull();
  expect(localStorage.length + sessionStorage.length).toBe(0);
});

it.each([403, 404, 500, 0])("quarantines unknown access without treating it as revocation (%s)", async status => {
  const posted = await mount(() => status ? json({ detail: { code: "not_found" } }, status) : Promise.reject(new Error("offline")));
  skill(); await select(); send();
  await screen.findByText(/暂时无法核对材料权限/);
  expect(input().value).toBe(question);
  expect(document.body.textContent).not.toContain(paper.filename);
  expect(screen.queryByText(/已撤销/)).toBeNull();
  expect(posted).toHaveLength(1);
});

async function chooseSegment() {
  const list = await open();
  fireEvent.click(list.getByRole("button", { name: /展开/ }));
  fireEvent.click(list.getByRole("button", { name: "阅读原文与笔记" }));
  click("选此段精读");
}

const conflict = () => json({ detail: { code: "version_conflict" } }, 409);
it.each(["preview", "confirm"])("compares the original and reselected scope after %s conflict and clears both", async phase => {
  let fresh = false;
  const posted = await mount(() => fresh ? success(true) : phase === "preview" ? conflict() : success(),
    () => fresh ? json({ detail: { code: "source_revoked" } }, 409) : conflict());
  skill(); await select(); send();
  if (phase === "confirm") fireEvent.click(await screen.findByRole("button", { name: "确认并开始分析" }));
  await screen.findByText("新范围：待重新预检");
  const old = screen.getByRole("region", { name: "新旧范围对照" });
  for (const text of ["旧范围", "parse-v1", "共 19 页", "第 1–19 页"]) expect(old.textContent).toContain(text);
  expect(screen.queryByRole("button", { name: "确认并开始分析" })).toBeNull();
  fresh = true;
  click(`移除引用：${paper.filename}`);
  await chooseSegment(); click("发送");
  await screen.findByRole("button", { name: "确认并开始分析" });
  const comparison = within(screen.getByRole("region", { name: "材料确认清单" })).getByRole("region", { name: "新旧范围对照" });
  for (const text of ["旧范围", "parse-v1", "共 19 页", "第 1–19 页", "新范围", "parse-v2", "共 21 页", "第 6 页", "定位 segment-6"])
    expect(comparison.textContent).toContain(text);
  expect(posted.filter(x => x.path.endsWith("confirm-and-start"))).toHaveLength(phase === "confirm" ? 1 : 0);
  if (phase === "confirm") click("确认并开始分析");
  else click("p2");
  await waitFor(() => expect(screen.queryByRole("region", { name: "新旧范围对照" })).toBeNull());
  for (const text of [paper.filename, "parse-v1", "parse-v2", "segment-6"]) expect(document.body.textContent).not.toContain(text);
});

it("keeps the question on duplicate_evidence and preserves different locators of the same file", async () => {
  const posted = await mount(() => json({ detail: { code: "duplicate_evidence" } }, 422));
  skill(); await select(); send();
  await screen.findByText("同一材料已从两处重复选入，请取消其中一项后重试");
  expect(input().value).toBe(question);
  expect(document.body.textContent).not.toContain("没有可读取的材料");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(posted).toHaveLength(1);
  const locations = ["paragraph-1", "paragraph-2"];
  expect(selectedFiles(locations.map(locationId => ({ kind: "local_file", id: locationId, label: paper.filename,
    fileId: paper.fileId, parseVersion: paper.parseVersion, locationId })), []).map(f => f.locationId)).toEqual(locations);
});

it("requires fresh consent after a direct rebuild and forgets the comparison on success", async () => {
  let attempt = 0;
  const posted = await mount(success, () => ++attempt === 1 ? conflict() : json(skillRunPartialFixture, 202));
  skill(); await select(); send();
  fireEvent.click(await screen.findByRole("button", { name: "确认并开始分析" }));
  fireEvent.click(await screen.findByRole("button", { name: "重建确认卡" }));
  await screen.findByText("新范围");
  expect(attempt).toBe(1);
  click("确认并开始分析");
  await waitFor(() => expect(screen.queryByRole("region", { name: "新旧范围对照" })).toBeNull());
  expect(posted.filter(x => x.path.endsWith("/preview"))).toHaveLength(2);
  expect(attempt).toBe(2);
  expect(input().value).toBe("");
});
