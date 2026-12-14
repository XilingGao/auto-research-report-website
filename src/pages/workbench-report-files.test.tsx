// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchApi, WorkbenchError } from "./workbench-api";
import { reportPreviewDocument } from "./workbench-report-preview";
import WorkbenchJobCard from "./WorkbenchJobCard";
import WorkbenchReportFiles, { type ReportFileReader } from "./WorkbenchReportFiles";
const now = Date.parse("2026-11-29T02:00:00Z"), deadline = new Date(now + 30 * 86400000).toISOString();
let reader: ReturnType<typeof vi.fn>;
let createUrl: ReturnType<typeof vi.fn<typeof URL.createObjectURL>>;
let revokeUrl: ReturnType<typeof vi.fn<typeof URL.revokeObjectURL>>;
const display = (props: Partial<Parameters<typeof WorkbenchReportFiles>[0]> = {}) => <WorkbenchReportFiles id="report-a" formats={["html","pdf","json"]} readFile={reader as ReportFileReader} readableUntil={deadline} available {...props}/>;
beforeEach(async () => {
  const bufferModule = "node:buffer";
  const { Blob: FetchBlob } = await import(/* @vite-ignore */ bufferModule);
  vi.stubGlobal("Blob", FetchBlob);
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now);
  reader=vi.fn(async()=>new Response("<h1>Controlled report</h1>",{headers:{"content-type":"text/html"}}).blob()); createUrl=vi.fn<typeof URL.createObjectURL>(()=>"blob:controlled");revokeUrl=vi.fn<typeof URL.revokeObjectURL>();
  vi.stubGlobal("URL",class extends URL {static createObjectURL=createUrl;static revokeObjectURL=revokeUrl;});
  vi.spyOn(HTMLAnchorElement.prototype,"click").mockImplementation(()=>{});
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();vi.useRealTimers();});
const settle=()=>act(async()=>{await Promise.resolve();await Promise.resolve();});
describe("single-format report reading with owner deadline",()=>{
  it("resolves real fragment ids after a single decode and tolerates malformed escapes", () => {
    const ids = ["相关论文", "section:1", "part[1]", "papers", "100%"];
    const links = [...ids, encodeURIComponent(ids[0]), "%70apers", "%ZZ", "%E0%A4", "%2570apers", "missing"];
    const html = ids.map(id => `<h2 id="${id}">title</h2>`).join("") +
      links.map(href => `<a href="#${href}">link</a>`).join("");
    const doc = new DOMParser().parseFromString(reportPreviewDocument(html), "text/html");
    for (const id of ids) expect(doc.getElementById(id)).toBeTruthy();
    expect(Array.from(doc.links, a => a.getAttribute("href"))).toEqual(
      [...ids, ids[0], "papers"].map(id => "about:srcdoc#" + encodeURIComponent(id)));
  });
  it("retains only embedded raster images and removes active report markup", () => {
    const raster = ["png","jpeg","gif","webp"].map(type => `data:image/${type};base64,AAAA`);
    const html = [...raster, "data:image/svg+xml;base64,AAAA", "https://example.org/file.png"]
      .map(src => `<img src="${src}" onerror="alert(1)">`).join("") +
      '<script>void 0</script><a href="javascript:void(0)" onclick="alert(1)">link</a>';
    const doc = new DOMParser().parseFromString(reportPreviewDocument(html), "text/html");
    expect(Array.from(doc.querySelectorAll("img[src]"), img => img.getAttribute("src"))).toEqual(raster);
    expect(doc.querySelector("script, [onerror], [onclick], a[href]")).toBeNull();
  });
  it.each([
    ["pull-requests", "papers", "gaps"],
    ["abstract", "research-questions", "section-1", "section-2", "taxonomy", "pull-requests", "papers", "gaps"],
  ].map(ids => ({ ids })))("keeps $ids inside the sandboxed report document", async ({ ids }) => {
    const links = ids.map(id => `<a href="#${id}">${id}</a>`).join("");
    const sections = ids.map(id => `<section id="${id}"><h2>${id}</h2></section>`).join("");
    reader.mockResolvedValue(new Blob([`<style>nav{display:flex}</style><nav>${links}</nav>${sections}`]));
    const view = render(display()); await settle();
    const frame = screen.getByTitle("当前报告预览");
    expect(frame.hasAttribute("src")).toBe(false);
    expect(frame.getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    const html = frame.getAttribute("srcdoc")!;
    expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<style>"));
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(Array.from(doc.querySelectorAll("nav a"), link => link.getAttribute("href"))).toEqual(ids.map(id => "about:srcdoc#" + id));
    for (const id of ids) expect(doc.getElementById(id)?.textContent).toBe(id);
    view.unmount();
    expect(frame.isConnected).toBe(false);
    expect(createUrl).not.toHaveBeenCalled();
  });
  it("limits navigation to existing targets and external HTTP sources while retaining report formatting", async () => {
    reader.mockResolvedValue(new Blob([`<base href="https://example.org"><meta http-equiv="refresh" content="1">
      <nav><a href="#missing">无目标</a><a href="/home">相对路径</a><a href="https://example.org/p">原文</a></nav>
      <details open><summary>证据</summary><dl><dt>说明</dt><dd>内容</dd></dl></details><iframe></iframe><form></form>`]));
    render(display()); await settle();
    const doc = new DOMParser().parseFromString(screen.getByTitle("当前报告预览").getAttribute("srcdoc")!, "text/html");
    expect(doc.querySelector("base,meta[http-equiv=refresh],iframe,form")).toBeNull();
    expect(doc.querySelector("details[open] dd")?.textContent).toBe("内容");
    expect(doc.querySelectorAll("a[href]")).toHaveLength(1);
    const source = doc.querySelector("a[href]")!;
    expect(source.getAttribute("href")).toBe("https://example.org/p");
    expect(source.getAttribute("target")).toBe("_blank");
    expect(source.getAttribute("rel")).toBe("noopener noreferrer");
  });
  it("previews legacy UTF-8 HTML with an explicit charset and downloads the original blob",async()=>{
    const source="<p>受控 PRIVATE_RESULT</p>";
    const original=await new Response(source,{headers:{"content-type":"text/html"}}).blob();
    reader.mockResolvedValue(original);
    render(display());await settle();
    expect(screen.getByTitle("当前报告预览").getAttribute("srcdoc")).toContain('<meta charset="utf-8">');
    expect(createUrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("更多报告操作", { selector: "summary" }));fireEvent.click(screen.getByRole("button",{name:"下载 HTML"}));await settle();
    expect(createUrl.mock.calls.at(-1)?.[0]).toBe(original);
    expect(await original.text()).toBe(source);
  });
  it("revokes a download URL even after the preview has unmounted", async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const view = render(display()); await settle();
    fireEvent.click(screen.getByText("更多报告操作", { selector: "summary" }));
    fireEvent.click(screen.getByRole("button", { name: "下载 HTML" })); await settle();
    expect(createUrl).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(revokeUrl).toHaveBeenCalledWith("blob:controlled");
  });
  it("opens only HTML and reads JSON or PDF only after explicit download",async()=>{
    render(display());await settle();expect(reader.mock.calls.map(call=>call[0])).toEqual(["html"]);expect(screen.getByTitle("当前报告预览")).toBeTruthy();
    fireEvent.click(screen.getByText("更多报告操作", { selector: "summary" }));fireEvent.click(screen.getByRole("button",{name:"下载 JSON"}));await settle();expect(reader.mock.calls.map(call=>call[0])).toEqual(["html","json"]);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  });
  it("clears an open preview and removes downloads exactly at expiry",async()=>{
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(deadline)-1);render(display({ actions: <button>返回研究</button> }));await settle();expect(screen.getByTitle("当前报告预览")).toBeTruthy();
    await act(async()=>{await vi.advanceTimersByTimeAsync(1);});expect(screen.queryByTitle("当前报告预览")).toBeNull();expect(screen.queryByRole("button",{name:/下载/})).toBeNull();expect(createUrl).not.toHaveBeenCalled();
    expect(screen.getByText("这份报告已超过 30 天，原文不再在线提供；摘要和你的笔记仍保留")).toBeTruthy();expect(screen.getByRole("button",{name:"返回研究"})).toBeTruthy();
  });
  it("does not restore a late HTML response or finish an in-flight download after expiry",async()=>{
    const pending:((blob:Blob)=>void)[]=[];reader.mockImplementation(()=>new Promise<Blob>(done=>pending.push(done)));
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(deadline)-1);render(display());fireEvent.click(screen.getByText("更多报告操作", { selector: "summary" }));fireEvent.click(screen.getByRole("button",{name:"下载 PDF"}));
    await act(async()=>{await vi.advanceTimersByTimeAsync(1);});await act(async()=>{pending.forEach(done=>done(new Blob(["late"])));});
    expect(createUrl).not.toHaveBeenCalled();expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();expect(screen.queryByTitle("当前报告预览")).toBeNull();
  });
  it("honors an authoritative archived response before the local clock reaches the cutoff",async()=>{
    render(display());await settle();expect(screen.getByTitle("当前报告预览")).toBeTruthy();
    reader.mockRejectedValueOnce(new WorkbenchError("报告已归档。","report_archived",410));fireEvent.click(screen.getByText("更多报告操作", { selector: "summary" }));fireEvent.click(screen.getByRole("button",{name:"下载 PDF"}));await settle();
    expect(screen.queryByTitle("当前报告预览")).toBeNull();expect(screen.queryByRole("button",{name:/下载/})).toBeNull();expect(screen.getByText("这份报告已超过 30 天，原文不再在线提供；摘要和你的笔记仍保留")).toBeTruthy();
  });
  it("does not carry an authoritative expiry into another report's reader", async () => {
    reader.mockRejectedValueOnce(new WorkbenchError("报告已归档。", "report_archived", 410));
    const view = render(display()); await settle(); expect(screen.queryByTitle("当前报告预览")).toBeNull();
    view.rerender(display({ id: "report-b" })); await settle();
    expect(screen.getByTitle("当前报告预览")).toBeTruthy();
    expect(reader.mock.calls.map(call => call[0])).toEqual(["html", "html"]);
  });
  it("does not read missing or expired owner deadlines, but allows explicit admin catalog reading",async()=>{
    const view=render(display({readableUntil:undefined}));await settle();expect(reader).not.toHaveBeenCalled();
    view.rerender(display({readableUntil:"2020-01-01T00:00:00Z",enforceDeadline:false}));await settle();expect(reader).toHaveBeenCalledOnce();expect(screen.getByTitle("当前报告预览")).toBeTruthy();
  });
  it("discards a previous report's late response after switching or unmounting",async()=>{
    let resolve!:(value:Blob)=>void;reader.mockImplementationOnce(()=>new Promise<Blob>(done=>resolve=done));
    const view=render(display());await settle();view.rerender(display({id:"report-b"}));await settle();
    const frame = screen.getByTitle("当前报告预览");
    expect(frame.getAttribute("srcdoc")).toContain("Controlled report");
    await act(async()=>{resolve(new Blob(["report-a late"]));});
    expect(screen.getByTitle("当前报告预览")).toBe(frame);
    expect(frame.getAttribute("srcdoc")).not.toContain("report-a late");
    view.unmount(); expect(frame.isConnected).toBe(false);
  });
  it("clears previews and cancels pending reads once catalog reading is revoked",async()=>{
    const view=render(display());await settle();view.rerender(display({readAllowed:false}));await settle();expect(screen.queryByTitle("当前报告预览")).toBeNull();expect(screen.queryByRole("button",{name:/下载/})).toBeNull();expect(createUrl).not.toHaveBeenCalled();
  });
});

async function useTimedApiReader(stall: "fetch" | "blob", format: string) {
  const fetcher = vi.fn(async (path: string) => {
    const requested = path.split(".").at(-1);
    if (requested === format && stall === "fetch") return new Promise<Response>(() => {});
    const response = new Response("<h1>Controlled report</h1>", { headers: { "content-type": requested === "pdf" ? "application/pdf" : "text/html" } });
    if (requested === format && stall === "blob") response.blob = () => new Promise<Blob>(() => {});
    return response;
  });
  vi.stubGlobal("fetch", fetcher);
  const api = new WorkbenchApi(); reader.mockImplementation((format, signal) => api.report("s1", "report-a", format, signal));
  return fetcher;
}
describe("visible file deadline recovery", () => {
  it.each(["fetch", "blob"] as const)("ends preview loading after a %s timeout and retries HTML", async stall => {
    vi.useFakeTimers(); await useTimedApiReader(stall, "html"); render(display()); await settle();
    expect(screen.getByText("正在读取报告正文…")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText("正在读取报告正文…")).toBeNull(); expect(screen.getByRole("alert").textContent).toContain("加载失败，请稍后重试");
    reader.mockResolvedValueOnce(await new Response("recovered").blob());
    fireEvent.click(screen.getByRole("button", { name: "重新读取报告" })); await settle();
    expect(screen.getByTitle("当前报告预览")).toBeTruthy(); expect(reader.mock.calls.map(call => call[0])).toEqual(["html", "html"]);
  });
  it.each(["fetch", "blob"] as const)("ends a %s download timeout, retains HTML and directly retries the failed format", async stall => {
    vi.useFakeTimers(); await useTimedApiReader(stall, "pdf"); render(display()); await settle();
    const preview = screen.getByTitle("当前报告预览"); fireEvent.click(screen.getByText("更多报告操作", { selector: "summary" })); fireEvent.click(screen.getByRole("button", { name: "下载 PDF" })); await settle();
    expect((screen.getByRole("button", { name: "下载 PDF" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByTitle("当前报告预览")).toBe(preview); expect(screen.getByRole("button", { name: "重试下载 PDF" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "下载 PDF" }) as HTMLButtonElement).disabled).toBe(false);
    reader.mockResolvedValueOnce(await new Response("pdf").blob());
    fireEvent.click(screen.getByRole("button", { name: "重试下载 PDF" })); await settle();
    expect(reader.mock.calls.map(call => call[0])).toEqual(["html", "pdf", "pdf"]); expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTitle("当前报告预览")).toBe(preview); expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  });
});

describe("job card download recovery", () => {
  it.each(["fetch", "blob"] as const)("ends a card's %s timeout and retries only the failed download", async stall => {
    vi.useFakeTimers(); const fetcher = await useTimedApiReader(stall, "pdf"); const api = new WorkbenchApi();
    const job = { id: "report-a", studyId: "s1", number: 1, query: "受控报告", days: 30, createdAt: new Date(now).toISOString(), status: "complete" as const, reportExpiresAt: deadline, report: { html: "/api/research/studies/s1/jobs/report-a/report.html", pdf: "/api/research/studies/s1/jobs/report-a/report.pdf" } };
    render(<ul><WorkbenchJobCard api={api} job={job} available busy={false} retryDisabled={false} interrupted={false} onOpen={() => {}} onRemove={() => {}} onRetry={() => {}} /></ul>);
    fireEvent.click(screen.getByLabelText("生成记录 #1 更多操作")); fireEvent.click(screen.getByRole("button", { name: "下载 PDF" })); await settle();
    expect(screen.getByText("正在下载…")).toBeTruthy(); await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText("正在下载…")).toBeNull(); expect(screen.getByRole("alert").textContent).toContain("读取报告文件超时");
    const retry = screen.getByRole("button", { name: "重试下载 PDF" }); expect((retry as HTMLButtonElement).disabled).toBe(false);
    fetcher.mockResolvedValueOnce(new Response("pdf", { headers: { "content-type": "application/pdf" } })); fireEvent.click(retry); await settle();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(Array(2).fill("/api/research/studies/s1/jobs/report-a/report.pdf"));
    expect(screen.queryByRole("alert")).toBeNull(); expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  });
});
