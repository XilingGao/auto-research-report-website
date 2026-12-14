// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SiteLayout from "../shell/SiteLayout";
import AuthLoginPage from "./AuthLoginPage";
import AuthRegisterPage from "./AuthRegisterPage";
import ResearchWorkbench from "./ResearchWorkbench";
import { useWorkbenchSession, WorkbenchSessionProvider } from "./WorkbenchSession";
import { WorkbenchApi, type Session } from "./workbench-api";

const message = "GitHub 登录暂不可用，请稍后重新登录。";
const diagnosticId = "gh-1234abcd";
const session: Session = { authenticated: true, member: {
  user_id: "member", auth_provider: "github", username: "alice", display_name: "alice",
  github_id: 123, github_login: "alice", is_admin: false, status: "active",
  daily_generation_limit: 5, active_job_limit: 1,
}, csrf_token: "csrf", expires_at: "2099-01-01T00:00:00Z" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const anonymous = () => json({ detail: { code: "authentication_required" } }, 401);
const unavailable = (id: unknown = diagnosticId) => json({ detail: { code: "github_unavailable", message: "UNTRUSTED-server-message", diagnosticId: id } }, 503);
let fetcher: ReturnType<typeof vi.fn>;
function Probe() {
  const state = useWorkbenchSession();
  return <><button onClick={() => void state?.checkSession()}>刷新会话</button><button onClick={() => state?.acceptSession(session)}>接收成功会话</button></>;
}
function show(path = "/topics/example", id: unknown = diagnosticId) {
  fetcher.mockResolvedValueOnce(unavailable(id));
  return render(<MemoryRouter initialEntries={[path]}><StrictMode><WorkbenchSessionProvider>
    <SiteLayout days={[]}><Probe /><Routes>
      <Route path="/login" element={<AuthLoginPage />} /><Route path="/register" element={<AuthRegisterPage />} />
      <Route path="/research" element={<ResearchWorkbench />} /><Route path="*" element={<p>公开内容</p>} />
    </Routes></SiteLayout>
  </WorkbenchSessionProvider></StrictMode></MemoryRouter>);
}
beforeEach(() => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  vi.stubEnv("VITE_WORKBENCH_ORIGIN", "");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  fetcher = vi.fn().mockImplementation(async () => anonymous()); vi.stubGlobal("fetch", fetcher);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("GitHub one-use notice diagnostics and dismissal", () => {
  it.each(["/topics/example", "/login", "/research", "/register"])("shows safe diagnostics and dismisses permanently across anonymous refreshes at %s", async path => {
    show(path); await screen.findByText(message);
    expect(screen.getByText("诊断号：" + diagnosticId)).toBeTruthy();
    expect(document.body.textContent).not.toContain("UNTRUSTED");
    expect(fetcher).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭登录提示" }));
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新会话" })); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent(window, new Event("focus")); });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
  });
  it.each([undefined, null, "", "abc", "x".repeat(33), "<img src=x onerror=alert(1)>", "gh-1234abcd\n", 123, {}, "空白诊断"])("ignores an absent or invalid diagnostic (%j)", async id => {
    // Explicit undefined must stay absent rather than invoke the helper default.
    fetcher.mockResolvedValueOnce(json({ detail: { code: "github_unavailable", diagnosticId: id } }, 503));
    render(<MemoryRouter><WorkbenchSessionProvider><SiteLayout days={[]}><p>内容</p></SiteLayout></WorkbenchSessionProvider></MemoryRouter>);
    await screen.findByText(message); expect(screen.queryByText(/诊断号：/)).toBeNull();
    expect(screen.getByLabelText("账号状态").querySelector("img")).toBeNull();
  });
  it.each(["safe", "a".repeat(32), "gh-a_B-12"])("accepts only the bounded identifier format (%s)", async id => {
    show("/topics/example", id); await screen.findByText("诊断号：" + id);
  });
  it.each(["/topics/example", "/login", "/research"])("clears message and diagnostic on successful session refresh at %s", async path => {
    show(path); await screen.findByText(message);
    fetcher.mockResolvedValue(json(session));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新会话" })); });
    await within(screen.getAllByRole("banner")[0]).findByLabelText("账号菜单 @alice");
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
  });
  it("clears on explicitly accepting successful local credentials", async () => {
    show("/login"); await screen.findByText(message);
    fireEvent.click(screen.getByRole("button", { name: "接收成功会话" }));
    await within(screen.getAllByRole("banner")[0]).findByLabelText("账号菜单 @alice");
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
  });
  it.each(["/login", "/research"])("clears immediately when starting a new GitHub authorization from %s", async path => {
    show(path); await screen.findByText(message);
    const link = screen.getByRole("link", { name: "使用 GitHub 账号登录" });
    expect(link.getAttribute("href")).toContain("/auth/github/login?");
    link.addEventListener("click", event => event.preventDefault());
    fireEvent.click(link);
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新会话" })); });
    expect(screen.queryByText(message)).toBeNull();
  });
  it.each(["header", "notice"])("clears when following the %s login entry on a public page", async entry => {
    show(); await screen.findByText(message);
    const link = entry === "header" ? within(screen.getAllByRole("banner")[0]).getByRole("link", { name: "登录" }) : screen.getByRole("link", { name: "重新登录" });
    fireEvent.click(link); await screen.findByRole("heading", { name: "登录" });
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
  });
  it("clears before a new local login completes, even when that request fails", async () => {
    show("/login"); await screen.findByText(message);
    let finish!: (value: Response) => void;
    fetcher.mockImplementation((path: string) => path === "/auth/local/login" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(anonymous()));
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码", { selector: "input" }), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(screen.queryByText(message)).toBeNull(); expect(screen.queryByText(/诊断号：/)).toBeNull();
    await act(async () => { finish(json({ detail: { code: "invalid_credentials" } }, 401)); });
    expect(screen.queryByText(message)).toBeNull();
  });
  it("never attaches diagnostics from unrelated admin failures", async () => {
    fetcher.mockImplementation(async () => unavailable());
    const api = new WorkbenchApi();
    await expect(api.session()).rejects.toMatchObject({ code: "github_unavailable", diagnosticId });
    api.adoptSession(session);
    await expect(api.resolveMember("alice")).rejects.toMatchObject({ code: "github_unavailable", diagnosticId: undefined });
  });
});
