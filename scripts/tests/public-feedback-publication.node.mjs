// Run explicitly with the same Chromium installation used by the snapshot publisher.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const route = "/topics/feedback-acceptance";
const shell = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, Route, Routes } from "react-router-dom";
import TopicPages from "./pages/TopicPages";
import { PageContentFeedback, PinnedPublicPage } from "./pages/PageContentFeedback";
import "./base.css";
function Topics() {
  const [index, setIndex] = useState();
  useEffect(() => { fetch("/word-reports/topics.json").then(r => r.json()).then(setIndex); }, []);
  return <TopicPages index={index}/>;
}
createRoot(document.getElementById("root")).render(<HashRouter><main id="main-content"><Routes>
  <Route path="/topics/:topicId" element={<Topics/>}/>
  <Route path="/feedback-source/:id" element={<PinnedPublicPage/>}/>
  <Route path="*" element={<h1>公开阅读</h1>}/>
</Routes></main><PageContentFeedback/></HashRouter>);
`;

test("new topic, edited quote, stale build, and immutable previous feedback link", { timeout: 180000 }, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "feedback-topic-test-")));
  let server, browser;
  async function write(path, value) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), value);
  }
  const run = (script) => exec(process.execPath, ["scripts/" + script], { cwd: dir, timeout: 90000 });
  async function publish(description) {
    await write("public/word-reports/topics.json", JSON.stringify({ schemaVersion: 2, topics: [{
      id: "feedback-acceptance", title: "新专题验收", description, labels: {},
      coverage: { firstDay: "", lastDay: "", days: 0, prs: 0 },
      counts: { total: 0, byRepository: {} }, entries: [],
    }] }));
    await assert.rejects(run("check-public-pages.mjs"), /prepare:feedback/);
    await run("freeze-public-pages.mjs");
    await run("check-public-pages.mjs");
    return JSON.parse(await readFile(join(dir, "public/feedback-pages/index.json"), "utf8"))[route];
  }
  try {
    for (const path of ["src", "schemas", "public", "topics", "workloads", "data/group-research/inference-stage-mapping.v1.json", "index.html", "vite.config.ts", "package-lock.json", "package.json"])
      await cp(join(root, path), join(dir, path), { recursive: true,
        filter: path => !path.endsWith("feedback-pages") });
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "junction");
    await mkdir(join(dir, "scripts"));
    for (const file of ["freeze-public-pages.mjs", "check-public-pages.mjs", "public-feedback-release.mjs"])
      await cp(join(root, "scripts", file), join(dir, "scripts", file));
    await write("src/main.tsx", shell);
    await write("public/word-reports/catalog.json", JSON.stringify({ schemaVersion: 1, days: {} }));
    await write("public/word-reports/topics.json", JSON.stringify({ schemaVersion: 2, topics: [] }));
    await run("freeze-public-pages.mjs");
    await run("check-public-pages.mjs");
    const original = "首版引文用于反馈验收。", edited = "修改后的正文同样可以选取。";
    const v1 = await publish(original);
    // A new asset directory is a publication input even when the topic keeps its URL.
    const drawing = "public/custom-topic-figures/chart.svg";
    await write(drawing, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await assert.rejects(run("check-public-pages.mjs"), /prepare:feedback/);
    await rm(join(dir, drawing));
    await run("check-public-pages.mjs");
    const material = "topics/slo-inference-execution/problems.json";
    const previous = await readFile(join(dir, material), "utf8");
    await write(material, previous + "\n");
    await assert.rejects(run("check-public-pages.mjs"), /prepare:feedback/);
    await write(material, previous);
    await run("check-public-pages.mjs");
    server = await createServer({ root: dir, base: "/", configFile: join(dir, "vite.config.ts"),
      define: { "import.meta.env.VITE_PUBLIC_SELECTION_PREVIEW": '"true"' },
      cacheDir: join(dir, ".vite-cache"),
      server: { host: "127.0.0.1", port: 0, strictPort: false, fs: { allow: [dir, join(root, "node_modules")] } }, logLevel: "error" });
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch(process.env.FEEDBACK_CHROMIUM
      ? { executablePath: process.env.FEEDBACK_CHROMIUM } : process.platform === "win32" ? { channel: "msedge" } : {});
    const context = await browser.newContext();
    // This test verifies the copied versioned URL and its replay, not OS clipboard
    // permissions/focus. Keep it deterministic in headless Windows and Linux.
    await context.addInitScript(() => {
      let copied = "";
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => { copied = text; },
        readText: async () => copied,
      } });
    });
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    async function select(text, version) {
      await page.goto(origin + "/#" + route);
      const paragraph = page.locator("p.topic-detail-subtitle");
      await paragraph.waitFor();
      await paragraph.scrollIntoViewIfNeeded();
      await paragraph.evaluate(el => {
        const node = el.firstChild;
        getSelection().setBaseAndExtent(node, 0, node, node.length);
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      });
      const trigger = page.getByRole("button", { name: "展开选文面板" });
      await trigger.waitFor();
      const before = await paragraph.boundingBox();
      assert.equal(await page.locator(".page-feedback-tools").count(), 0);
      // Narrow layouts require deliberate opening; the reader keeps its geometry.
      assert.equal(await page.getByRole("complementary", {name:"原文选取"}).count(), 0);
      await trigger.click();
      const tools = page.getByRole("complementary", { name: "原文选取" });
      assert.equal(await paragraph.boundingBox().then(box => box.width), before.width);
      assert.equal(await tools.locator("blockquote").textContent(), text);
      await tools.getByRole("button", { name: "复制选文链接" }).click();
      await tools.getByText("选文链接已复制").waitFor();
      const link = await page.evaluate(() => navigator.clipboard.readText());
      assert.ok(link.includes(version));
      return link;
    }
    const oldLink = await select(original, v1);
    await page.goto("about:blank");
    const v2 = await publish(edited);
    assert.notEqual(v1, v2);
    await select(edited, v2);
    await page.goto(oldLink);
    await page.waitForFunction(quote => getSelection().toString() === quote, original);
  } finally {
    await browser?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
