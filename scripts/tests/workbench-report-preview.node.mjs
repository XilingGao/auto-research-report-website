// FEEDBACK_CHROMIUM=/path/to/chrome node --test scripts/tests/workbench-report-preview.node.mjs
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";

// Mount the real preview on an isolated origin. jsdom cannot verify sandbox navigation.
test("original report TOC scrolls inside the same document for both report formats", { timeout: 20000 }, async t => {
  const entry = resolve("report-preview-fixture.jsx");
  const bundle = await build({
    configFile: false, logLevel: "error", publicDir: false,
    define: { "process.env.NODE_ENV": '"production"' },
    esbuild: { jsx: "automatic" },
    plugins: [{
      name: "report-preview-fixture",
      resolveId: id => id === entry ? entry : null,
      load: id => id !== entry ? null : `
        import { createRoot } from "react-dom/client";
        import Report from "./src/pages/WorkbenchReportFiles";
        const root = createRoot(document.getElementById("app"));
        window.preview = (id, html) => root.render(
          <Report id={id} formats={["html", "pdf"]} available enforceDeadline={false}
            readFile={async () => new Blob([html])} />
        );
      `,
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  const browser = await chromium.launch({ executablePath: process.env.FEEDBACK_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const origin = "https://report.test/";
  await page.route("**/*", route => {
    switch (route.request().url()) {
      case origin: return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; base-uri 'none'" },
        body: '<div id="app"></div><script type="module" src="/app.js"></script>',
      });
      case origin + "app.js": return route.fulfill({ contentType: "text/javascript", body: bundle.output[0].code });
      default: return route.abort();
    }
  });
  await page.goto(origin);
  const legacy = ["pull-requests", "papers", "gaps"];
  const current = ["abstract", "research-questions", "section-1", "section-2", "taxonomy", ...legacy];
  for (const [version, ids] of Object.entries({ legacy, current })) {
    const nav = ids.map(id => `<a href="#${id}">${id}</a>`).join(" ");
    const sections = ids.map(id => `<section id="${id}">${id}</section>`).join("");
    const html = `<style>nav, section { min-height: 500px }</style><nav>${nav}</nav>${sections}`;
    await page.evaluate(args => window.preview(...args), [version, html]);
    const frame = page.frameLocator("iframe");
    // Revisit the paper list by keyboard after another fragment has been selected.
    for (const [index, id] of [...ids, "papers"].entries()) {
      const link = frame.getByRole("link", { name: id, exact: true });
      if (index === ids.length) await link.press("Enter");
      else await link.click();
      const target = frame.locator("#" + id);
      await page.mainFrame().childFrames()[0].waitForURL("about:srcdoc#" + id);
      const top = await target.evaluate(el => el.getBoundingClientRect().top);
      assert.ok(Math.abs(top) < 1, version + " did not scroll to " + id);
      assert.equal(page.url(), origin);
    }
  }

  // A narrow reading pane with a sticky TOC and real history entries.
  await page.setViewportSize({ width: 380, height: 640 });
  await page.addStyleTag({content: "#app{max-width:340px;overflow:auto} iframe{width:100%;height:400px}"});
  const targets = ["相关论文", "section:1", "part[1]", "papers"];
  const fragments = [...targets.slice(0, 3), "%70apers", encodeURIComponent(targets[0])];
  const html = `<style>nav{position:sticky;top:0;height:40px}section{height:600px;scroll-margin-top:40px}</style>
    <nav>${fragments.map((f, i) => `<a href="#${f}">go${i}</a>`).join(" ")}<a href="#%ZZ">bad</a></nav>
    <div style="height:500px"></div>${targets.map(id => `<section id="${id}">${id}</section>`).join("")}`;
  await page.evaluate(report => window.preview("narrow", report), html);
  const pane = page.frameLocator("iframe");
  await pane.getByText("bad").waitFor();
  assert.equal(await pane.getByText("bad").getAttribute("href"), null);
  const child = page.mainFrame().childFrames()[0];
  async function check(index) {
    const id = targets[index % targets.length];
    await child.waitForURL(url => url.href === "about:srcdoc#" + encodeURIComponent(id));
    await child.waitForFunction(id => Math.abs(document.getElementById(id).getBoundingClientRect().top - 40) < 1, id);
    assert.equal(page.url(), origin);
  }
  for (const i of [0, 1, 2, 3, 4, 4]) {
    const link = pane.getByRole("link", { name: "go" + i });
    if (i === 3) await link.press("Enter");
    else await link.click();
    await check(i);
  }
  await page.evaluate(() => history.back());
  await check(3);
  await page.evaluate(() => history.forward());
  await check(4);
});
