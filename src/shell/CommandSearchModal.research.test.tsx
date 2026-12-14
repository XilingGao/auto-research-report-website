// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import DeferredCommandSearch from "./DeferredCommandSearch";
import legacy from "../../public/group-research/index.json";
import atlas from "../../data/group-research/research-atlas.v1.json";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function Location() {
  const location = useLocation();
  return <output data-testid="search-route">{location.pathname + location.search}</output>;
}

it("loads the real MOD search after opening and recalls reviewed PRs and papers", async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://reader.test").pathname;
    const body = path.endsWith("group-research/index.json") ? legacy
      : path.endsWith("topics.json") ? { schemaVersion: 2, topics: [] }
      : path.endsWith("flow-index.json") ? { entries: [] }
      : { schemaVersion: 1, days: {} };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetcher);
  const view = (open: boolean) => <MemoryRouter><Location /><DeferredCommandSearch open={open} onClose={() => {}} days={[]} /></MemoryRouter>;
  const app = render(view(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  app.rerender(view(true));
  fireEvent.click(await screen.findByRole("tab", { name: "组内 MOD" }));
  const field = screen.getByRole("searchbox", { name: "全局搜索关键词" });
  for (const [query, id] of [["#69401", "gdn-optimizations"], ["#63483", "split-batch-full-graph-migration"], ["FlashInfer 原论文", "gdn-optimizations"]]) {
    fireEvent.change(field, { target: { value: query } });
    const name = atlas.mods.find(mod => mod.id === id)!.displayName;
    await screen.findByRole("option", { name: new RegExp(name) });
  }
  fireEvent.change(field, { target: { value: "#69401" } });
  const name = atlas.mods.find(mod => mod.id === "gdn-optimizations")!.displayName;
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(name) }));
  await waitFor(() => expect(screen.getByTestId("search-route").textContent).toBe("/group-mods?researchMod=gdn-optimizations"));
});
