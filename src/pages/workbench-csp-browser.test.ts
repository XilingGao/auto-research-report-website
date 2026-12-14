// @vitest-environment node
/** Permanent production-build gate (requires local Edge):
 * VITE_WORKBENCH_MODE=enabled npm run build
 * WORKBENCH_CSP_BROWSER=1 npx vitest run src/pages/workbench-csp-browser.test.ts --maxWorkers=1
 * Uses only local synthetic API data; makes no provider/model calls.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { NATURE_SKILLS } from "./workbench-agent-skills";
import {
  encodeSkillRunEvent, researchArtifactsFixture, skillRunArtifactFixture, skillRunEventFixture,
  readableManifestFixture, skillRunPartialFixture,
} from "./workbench-skill-runs-fixtures";
import type { Session } from "./workbench-api";

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("production CSP / real Edge gate", () => {
  let browser: Browser, server: Server, origin: string, csp: string;
  let loggedIn = false, calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  let run = structuredClone(skillRunPartialFixture);
  const unexpected: string[] = [], results: unknown[] = [];
  const evidenceDir = process.env.ITEM60_EVIDENCE_DIR || path.join(os.tmpdir(), "item60-csp");
  const login: Session = { authenticated: true, csrf_token: "offline-csrf", expires_at: "2099-01-01T00:00:00Z", member: {
    user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null,
    is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2,
  } };
  const stamp = "2026-12-10T00:00:00Z";
  const session = { sessionId: "s1", studyId: "p1", title: "会话 p1", memoryMode: "confirm_first", createdAt: stamp };
  const project = { id: "p1", name: "项目 p1", description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
  function json(response: ServerResponse, value: unknown, status = 200) {
    response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value));
  }
  beforeAll(async () => {
    // Read the actual production header. No duplicated policy that can drift or relax.
    const security = await readFile("server/src/research_workbench/security.py", "utf8");
    const block = security.match(/^CSP = \(([\s\S]*?)^\)/m)![1];
    csp = [...block.matchAll(/"[^"\n]*"/g)].map(match => JSON.parse(match[0])).join("");
    expect(csp).toContain("script-src 'self';"); expect(csp).not.toContain("'unsafe-eval'");
    const assets = (await readdir("dist/assets")).filter(name => name.endsWith(".js"));
    expect(assets.length).toBeGreaterThan(0);
    for (const file of assets) {
      const content = await readFile(path.join("dist/assets", file), "utf8");
      expect(/Error compiling schema|ajv\/dist\/2020|class Ajv|function Ajv/.test(content), file).toBe(false);
    }
    server = createServer(async (request, response) => {
      response.setHeader("Content-Security-Policy", csp);
      const pathname = new URL(request.url!, "http://local.test").pathname;
      try {
        if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
          let raw = ""; for await (const chunk of request) raw += chunk;
          const body = raw ? JSON.parse(raw) : {}, method = request.method!;
          calls.push({ path: pathname, method, body });
          if (["/api/session", "/auth/me"].includes(pathname)) return loggedIn ? json(response, login) : json(response, { detail: { code: "unauthenticated" } }, 401);
          if (pathname === "/api/research/studies") return json(response, { studies: [project], total: 1, offset: 0, limit: 20 });
          if (pathname.endsWith("/jobs")) return json(response, { jobs: [], total: 0, offset: 0, limit: 20 });
          if (pathname === "/api/agent/sessions") return json(response, { sessions: [session], hasMore: false, total: 1 });
          if (pathname === "/api/agent/sessions/s1") return json(response, { ...session, messages: [], turns: [] });
          if (pathname.endsWith("/settings")) return json(response, DEFAULT_PROJECT_SETTINGS);
          if (pathname === "/api/agent/local-files") return json(response, { files: [], total: 0, offset: 0, limit: 100 });
          if (pathname === "/api/agent/local-files/limits") return json(response, {
            limits: { singleFileBytes: { pdf: 1000000, txt: 1000000, md: 1000000, html: 1000000 }, accountBytes: 10000000, accountFiles: 100 },
            usage: { bytes: 0, files: 0 }, remaining: { bytes: 10000000, files: 100 },
          });
          if (pathname.endsWith("/research-cards")) return json(response, { sessionId: "s1", cards: [] });
          if (pathname === "/api/agent/usage") return json(response, {
            track1: { charged: 0, dailyGenerationLimit: 10, active: 0, activeJobLimit: 2, resetsAt: "2099-01-01T00:00:00Z" },
            track2: { configured: true, state: "ready", limits: { turns: 100, tokens: 10000, costNusd: 1000000, activeExecutions: 2, activeStreams: 2 },
              used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0 }, resetsAt: "2099-01-01T00:00:00Z" },
          });
          if (pathname.endsWith("/evidence")) return json(response, { items: researchArtifactsFixture.evidence, nextCursor: null });
          if (pathname.endsWith("/judgments")) return json(response, { items: researchArtifactsFixture.judgments, nextCursor: null });
          if (pathname.endsWith("/mechanism-matrix")) return json(response, { items: researchArtifactsFixture.matrix });
          if (pathname.endsWith("/research-materials/preview")) return json(response, {
            view: { ...readableManifestFixture, manifest: { ...readableManifestFixture.manifest!, query: body.query } },
            manifestId: readableManifestFixture.id, revision: 1, scopeDigest: readableManifestFixture.manifest!.digest, estimatedMaxCalls: 3, expiresAt: 1234567890,
            files: [{ fileId: "private-pdf", filename: "paper.pdf", parseVersion: "parse-v1", locationId: "private-location-3",
              totalPages: 19, textPages: 19, selectedRanges: [[3,3]], estimatedPages: [3], visualPendingPages: [5], unreadablePages: [] }],
          }, 201);
          if (pathname.endsWith("/confirm-and-start") && method === "POST") {
            run = { ...structuredClone(skillRunPartialFixture), skillKey: body.skillKey, manifestId: readableManifestFixture.id }; return json(response, run, 202);
          }
          if (pathname.endsWith("/events")) {
            if (!login.csrf_token || request.headers["x-csrf-token"] !== login.csrf_token) {
              unexpected.push("Skill SSE missing or incorrect CSRF header");
              return json(response, { detail: { code: "csrf_failed" } }, 403);
            }
            response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
            // A real HTTP stream, split across writes, consumed by the production SSE client.
            const wire = encodeSkillRunEvent(skillRunEventFixture("run.phase", { phase: "causal_chain_reading" }, 6, 6))
              + encodeSkillRunEvent(skillRunEventFixture("run.heartbeat", { heartbeatAt: "2099-01-01T01:00:00Z" }, 7, 7))
              + encodeSkillRunEvent(skillRunEventFixture("artifact.updated", { artifactId: "reading-A", artifactRevision: 1, state: "partial" }, 8, 8))
              + encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "completed", nextStage: null, errorCode: null }, 9, 9));
            run = { ...run, revision: 9, phase: "causal_chain_reading", heartbeatAt: "2099-01-01T01:00:00Z", state: "completed", nextStage: null, errorCode: null };
            response.write(wire.slice(0, 23)); response.end(wire.slice(23));
            return;
          }
          if (pathname.includes("/verification")) return json(response, null);
          if (pathname.includes("/artifacts/")) return json(response, skillRunArtifactFixture);
          if (pathname.includes("/skill-runs/")) return json(response, run);
          unexpected.push(`${method} ${pathname}`); return json(response, { error: "unmocked route" }, 500);
        }
        if (pathname === "/__csp_probe") {
          response.writeHead(200, { "Content-Type": "text/html" }); response.end('<script src="/__csp_probe.js"></script>'); return;
        }
        if (pathname === "/__csp_probe.js") {
          response.writeHead(200, { "Content-Type": "text/javascript" });
          response.end('try { new Function("return 1")(); } catch (e) { window.probeError = e.name; }'); return;
        }
        // Edge requests this automatically even though the app declares no favicon.
        if (pathname === "/favicon.ico") { response.writeHead(204); response.end(); return; }
        const relative = decodeURIComponent(pathname).replace(/^\/+/, "") || "index.html";
        const file = path.resolve("dist", relative);
        if (!file.startsWith(path.resolve("dist") + path.sep)) throw new Error("Unsafe static path");
        const content = await readFile(file);
        const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2" };
        response.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" }); response.end(content);
      } catch (error) { unexpected.push(`${pathname}: ${String(error)}`); response.writeHead(500); response.end("Local gate server error"); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing local server address");
    origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ channel: "msedge", headless: true });
    await mkdir(evidenceDir, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidenceDir, "strict-csp-results.json"), JSON.stringify({ browser: browser.version(), csp, results, unexpected }, null, 2));
      await browser.close();
    }
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  async function observedPage() {
    const context = await browser.newContext({ bypassCSP: false, viewport: { width: 1440, height: 1000 } });
    await context.addInitScript(() => {
      const state = window as typeof window & { cspViolations: string[] };
      state.cspViolations = [];
      document.addEventListener("securitypolicyviolation", event => state.cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`));
    });
    const page = await context.newPage(), errors: string[] = [], consoleCsp: string[] = [], notFound: string[] = [];
    page.on("pageerror", error => errors.push(`${error.name}: ${error.message}`));
    page.on("console", message => { if (/EvalError|Content Security Policy|violates.*directive|Error compiling schema/i.test(message.text())) consoleCsp.push(message.text()); });
    page.on("response", response => { if (response.status() === 404) notFound.push(response.url()); });
    const clean = async (name: string) => {
      const violations = await page.evaluate(() => (window as typeof window & { cspViolations: string[] }).cspViolations);
      const result = { name, errors, consoleCsp, violations, notFound };
      results.push(result);
      expect(result).toEqual({ name, errors: [], consoleCsp: [], violations: [], notFound: [] });
      expect(unexpected).toEqual([]);
    };
    return { page, context, clean };
  }
  it("proves the production header actively blocks string compilation (negative control)", async () => {
    const { page, context } = await observedPage();
    try {
      const response = await page.goto(`${origin}/__csp_probe`);
      expect(response!.headers()["content-security-policy"]).toBe(csp);
      await page.waitForFunction(() => (window as typeof window & { probeError: string }).probeError === "EvalError");
      expect(await page.evaluate(() => (window as typeof window & { cspViolations: string[] }).cspViolations)).toContain("script-src: eval");
      results.push({ name: "negative control", evalBlocked: true });
    } finally { await context.close(); }
  });
  it.each(["/research", "/reports/latest", "/topics"])("renders anonymous %s with no CSP, uncaught or 404 errors", async route => {
    loggedIn = false; calls = [];
    const { page, context, clean } = await observedPage();
    try {
      const response = await page.goto(`${origin}/#${route}`);
      expect(response!.headers()["content-security-policy"]).toBe(csp);
      if (route === "/research") {
        await page.locator("main .wb-login .wb-actions a").first().waitFor();
        expect(await page.locator("main").innerText()).not.toContain("正在打开研究查询…");
        expect(calls.some(call => call.path === "/api/session")).toBe(true);
      } else if (route === "/topics") await page.getByRole("heading", { name: "技术专题", exact: true }).waitFor();
      else await page.locator(".reader-v3 .reader-title-block").waitFor();
      await page.waitForLoadState("networkidle");
      await page.screenshot({ path: path.join(evidenceDir, `anonymous-${route.split("/").at(-1)}.png`) });
      await clean(`anonymous ${route}`);
    } finally { await context.close(); }
  }, 30_000);
  it.each(Object.entries(NATURE_SKILLS))("runs %s through manifest, all four API clients and real SSE under strict CSP", async (key, skill) => {
    loggedIn = true; calls = [];
    const { page, context, clean } = await observedPage();
    try {
      await page.goto(`${origin}/#/research?project=p1&session=s1`);
      await page.getByRole("button", { name: "会话 p1", exact: true }).waitFor();
      const input = page.getByRole("textbox", { name: "消息", exact: true });
      await input.fill(`@${skill.label} 分析这篇论文的机制与实验`);
      await page.getByRole("tab", { name: "项目资料", exact: true }).click();
      for (const item of researchArtifactsFixture.evidence) await page.getByRole("checkbox", { name: "本次引用 " + item.sourceKey, exact: false }).check();
      await page.getByRole("tab", { name: "当前成果", exact: true }).click();
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("region", { name: "材料确认清单", exact: true }).waitFor();
      expect(calls.filter(call => call.path.endsWith("/confirm-and-start"))).toHaveLength(0);
      const manifest = calls.find(call => call.path.endsWith("/research-materials/preview"))!;
      expect(manifest.body).toMatchObject({ files: [], projectId: "p1" });
      expect(manifest.body.evidenceIds).toHaveLength(3);
      await page.getByRole("button", { name: "确认并开始分析", exact: true }).click();
      await page.getByRole("heading", { name: "合成精读笔记" }).waitFor();
      await page.getByText(skillRunArtifactFixture.markdown.split("\n")[1], { exact: true }).waitFor();
      await page.getByText("过程与费用回执", { exact: true }).click();
      await page.getByText("2099-01-01T01:00:00Z", { exact: true }).waitFor();
      await page.getByText("causal_chain_reading", { exact: true }).waitFor();
      await page.getByText("已完成", { exact: true }).waitFor();
      expect(calls.find(call => call.path.endsWith("/confirm-and-start"))!.body.skillKey).toBe(key);
      for (const name of ["项目资料", "当前成果"]) {
        await page.getByRole("tab", { name, exact: true }).click();
        await page.getByRole("tabpanel", { name, exact: true }).waitFor();
        if (name === "项目资料") expect(await page.getByLabel("项目 p1 证据条数").innerText()).toBe("3");
        if (name === "项目资料") {
          await page.getByRole("button", { name: "对照矩阵", exact: true }).click();
          await page.getByRole("region", { name: "机制对照矩阵", exact: true }).waitFor();
          expect(await page.locator("[data-relation='supports']").count()).toBe(1);
          expect(await page.locator("[data-relation='unknown']").count()).toBe(1);
          await page.getByRole("button", { name: "对照矩阵", exact: true }).click();
          expect(await page.locator(".wb-canvas > div").count()).toBe(6);
          await page.getByRole("button", { name: "修订", exact: true }).click();
          expect(await page.getByRole("textbox", { name: "判断内容", exact: true }).inputValue()).toBe(researchArtifactsFixture.judgments[0].claim);
        }
      }
      for (const suffix of ["/evidence", "/judgments", "/mechanism-matrix", "/research-materials/preview", "/confirm-and-start", "/events", "/artifacts/reading-A"]) {
        expect(calls.some(call => call.path.endsWith(suffix)), suffix).toBe(true);
      }
      expect(calls.some(call => call.path.endsWith("/turns"))).toBe(false);
      await page.screenshot({ path: path.join(evidenceDir, `skill-${key}.png`) });
      await clean(`Nature Skill ${key}`);
    } catch (error) {
      await page.screenshot({ path: path.join(evidenceDir, `failure-${key}.png`) });
      throw error;
    } finally { await context.close(); }
  }, 30_000);

  const workflows = [
    ["paper_reading", "reading_note", ["ingest_evidence", "causal_chain_reading", "ppt_outline_synthesis"]],
    ["problem_definition", "route_card", ["boundary_extraction", "limitation_wall_analysis", "route_card_drafting"]],
    ["method_design", "experiment_plan", ["falsification_hypothesis", "minimal_experiment_plan"]],
    ["review_diagnosis", "review", ["claim_evidence_audit", "weakness_and_rebuttal_diagnosis"]],
  ] as const;
  it.each(workflows)("reads the latest %s report under strict CSP", async (key, kind, stages) => {
    loggedIn = true;
    const { page, context, clean } = await observedPage();
    const errors: string[] = [];
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const reading = key === "paper_reading";
    const revision = reading ? 2 : stages.length;
    const artifacts = stages.map((stage, i) => ({
      id: stage, kind: stage === "ppt_outline_synthesis" ? "ppt_outline" as const : kind,
      revision: stage === "ppt_outline_synthesis" ? 1 : i + 1,
      state: i === stages.length - 1 ? "ready" as const : "partial" as const,
    })).sort((a, b) => a.kind.localeCompare(b.kind));
    const snapshot = { ...skillRunPartialFixture, skillKey: key, state: "completed", revision: 10,
      phase: stages.at(-1), nextStage: null, errorCode: null, completedStages: stages, artifacts };
    const paragraph = "将请求按上下文长度分桶，在相同显存预算下重放到达序列。长输入占用连续计算窗口，短请求只能排队等待。分块预填充缩短了单次阻塞时间，但也增加了调度开销。";
    const report = [
      "# 长上下文推理中的调度与尾延迟", "## 一、核心发现", paragraph,
      "### 因果链与证据", "长输入集中到达 → 预填充阻塞解码 → 尾延迟升高 [材料 1 · p. 8]",
      "## 二、实验对照", "下表仅为合成示例，延迟单位为毫秒。",
      "|策略|并发数|输入长度|输出长度|显存占用|首字延迟|逐字延迟|排队时间|吞吐量|命中率|批次大小|尾延迟|",
      "|" + "---|".repeat(12), "|固定批次|32|8192|512|68 GB|410|31|190|860|41%|16|790|",
      "|分块预填充|32|8192|512|66 GB|360|28|130|892|43%|16|610|",
      "### 复现实验", "计算相对降幅 Δ = (T₀ − T₁) / T₀。", "```python", "delta = (base - chunked) / base", "```",
      "## 三、适用边界", ...Array<string>(25).fill(paragraph), "## 四、反证条件", paragraph,
    ].join("\n");
    try {
      let redacted = false;
      await page.route("**/confirm-and-start", route => route.fulfill({ status: 202, json: snapshot }));
      await page.route("**/skill-runs/**", route => {
        const url = route.request().url();
        if (url.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream",
          body: encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "completed", nextStage: null, errorCode: null }, 10, 10)) });
        if (url.includes("/verification")) return route.fulfill({ contentType: "application/json", body: "null" });
        const index = artifacts.find(item => url.endsWith("/artifacts/" + item.id));
        return route.fulfill({ json: index ? { ...skillRunArtifactFixture, ...index,
          markdown: index.kind === kind && index.revision === revision ? report : "# " + index.id } : redacted ? { ...snapshot, sourceRedacted: true } : snapshot });
      });
      await page.goto(origin + "/#/research?project=p1&session=s1");
      await page.getByRole("button", { name: "会话 p1", exact: true }).waitFor();
      await page.getByRole("textbox", { name: "消息" }).fill("@" + NATURE_SKILLS[key].label + " 分析长上下文推理的调度瓶颈");
      await page.getByRole("tab", { name: "项目资料", exact: true }).click();
      for (const item of researchArtifactsFixture.evidence) await page.getByRole("checkbox", { name: "本次引用 " + item.sourceKey, exact: false }).check();
      await page.getByRole("tab", { name: "当前成果", exact: true }).click();
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("button", { name: "确认并开始分析" }).click();
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      await body.getByText("长上下文推理中的调度与尾延迟").waitFor();
      const history = page.locator(".wb-output-switch details");
      await history.locator("summary").click();
      await history.getByRole("button", { name: /阶段草稿 v1/ }).click();
      await body.getByText(stages[0]).waitFor();
      await history.locator("summary").click();
      await page.getByRole("button", { name: /最终报告/ }).click();
      await body.getByText("长上下文推理中的调度与尾延迟").waitFor();
      if (reading) {
        for (const width of [1280, 1440]) {
          await page.setViewportSize({ width, height: width * 5 / 8 });
          for (const mode of ["default", "focus", "full"]) {
            if (mode === "focus") await page.getByRole("button", { name: "阅读优先" }).click();
            if (mode === "full") await page.getByRole("button", { name: "全屏阅读" }).click();
            const metrics = await body.evaluate(el => {
              const pane = el.closest(".wb-agent-reader")!.getBoundingClientRect();
              const top = el.getBoundingClientRect().top - pane.top;
              const input = document.querySelector<HTMLTextAreaElement>(".wb-agent-main textarea")!;
              return { width: pane.width, height: pane.height, top, visible: pane.height - top,
                input: input.getBoundingClientRect().width, overflow: document.documentElement.scrollWidth - innerWidth };
            });
            results.push({ width, mode, metrics });
            expect(await body.evaluate(el => {
              const panel = el.closest(".wb-research-tabpanel")!;
              return Math.max(panel.scrollWidth - panel.clientWidth, el.scrollWidth - el.clientWidth);
            })).toBe(0);
            expect(metrics.top).toBeLessThanOrEqual(215);
            expect(metrics.overflow).toBe(0);
            if (mode !== "full") {
              expect(metrics.input).toBeGreaterThan(380);
              expect(await page.getByRole("textbox", { name: "消息" }).isEditable()).toBe(true);
            }
            const capture = (label: string) => page.screenshot({ path: path.join(evidenceDir, label + ".png") });
            if (width === 1280 && mode === "default") await capture("reader-default");
            if (width === 1280 && mode === "focus") {
              await page.getByText("章节目录", { exact: true }).click();
              await capture("reader-focus");
              await page.getByText("章节目录", { exact: true }).click();
            }
            if (width === 1440 && mode === "full") {
              await capture("reader-full");
              await page.getByText("章节目录", { exact: true }).click();
              await page.getByRole("button", { name: "二、实验对照" }).click();
              const table = body.locator(".wb-paper-table");
              await page.waitForFunction(() => {
                const heading = document.querySelectorAll(".wb-skill-artifact:not([hidden]) [data-section]")[2];
                const panel = heading.closest(".wb-research-tabpanel")!;
                return Math.abs(heading.getBoundingClientRect().top - panel.getBoundingClientRect().top) < 2;
              });
              expect(await table.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
              await table.evaluate(el => el.scrollTo({ left: el.scrollWidth, behavior: "instant" }));
              expect(await table.evaluate(el => Math.abs(el.scrollWidth - el.clientWidth - el.scrollLeft))).toBeLessThan(1);
              await capture("reader-table");
            }
          }
          await page.getByRole("button", { name: "退出全屏" }).click();
          await page.getByRole("button", { name: "均衡三栏" }).click();
        }
      }
      if (reading) {
        // Leave both the outline and the old revision mounted during a same-revision revocation.
        await page.getByText("章节目录", { exact: true }).click();
        await history.locator("summary").click();
        const start = Date.now();
        redacted = true;
        await page.locator(".wb-skill-artifact").first().waitFor({ state: "detached", timeout: 5_000 });
        const remaining = await page.locator("body").textContent();
        for (const fragment of ["长上下文推理中的调度与尾延迟", "复现实验", "ppt_outline_synthesis", "ingest_evidence", "private-pdf"]) {
          expect(remaining).not.toContain(fragment);
        }
        results.push({ name: "same revision revocation", elapsedMs: Date.now() - start });
      }
      expect(errors).toEqual([]);
      await clean("reader " + key);
    } finally { await context.close(); }
  }, 30_000);
});
