// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import archivedIndex from "../../../public/group-research/index.json";
import archivedBundle from "../../../public/group-research/versions/02168a73bd33f8eae8f307f7984c859e0ada7e9c9f32727847c8a899e5b468c7/bundle.json";
import GroupMods from "../../pages/GroupMods";

vi.mock("./data", async importOriginal => ({
  ...await importOriginal<typeof import("./data")>(),
  useGroupData: (snapshot: string | null) => ({
    bundle: snapshot === null || snapshot === archivedBundle.payloadSha256 ? archivedBundle : undefined,
    index: archivedIndex,
  }),
}));

afterEach(cleanup);

function open(url: string) {
  const router = createMemoryRouter([{ path: "/group-mods/*", element: <GroupMods /> }], { initialEntries: [url] });
  render(<RouterProvider router={router} />);
  return router;
}

describe("research questions in the current MOD directory", () => {
  it("renders a pinned directory with its original archive navigation", () => {
    const router = open("/group-mods?snapshot=" + archivedBundle.payloadSha256);
    expect(screen.getByRole("heading", { name: "MOD 与社区 PR 对照", level: 1 })).toBeTruthy();
    expect(screen.getByRole("link", { name: "MOD 与社区 PR" })).toBeTruthy();
    expect(new URLSearchParams(router.state.location.search).get("snapshot")).toBe(archivedBundle.payloadSha256);
  });

  it("restores all active filters after following a research question to a different MOD", () => {
    const state = new URLSearchParams({
      search: "BidKV", team: "ours", view: "research-community", comparison: "direct", category: "请求路由与调度",
    });
    const router = open("/group-mods?" + state);
    fireEvent.click(screen.getByRole("link", { name: "后续研究问题" }));
    fireEvent.click(screen.getByRole("link", { name: "KV 缓存量化" }));
    expect(screen.getByRole("heading", { name: "社区对照结论与依据" })).toBeTruthy();
    expect(new URLSearchParams(router.state.location.search).get("researchMod")).toBe("quantized-kv-cache-migration");
    fireEvent.click(screen.getByRole("link", { name: "返回 MOD 目录与筛选" }));
    expect(Object.fromEntries(new URLSearchParams(router.state.location.search))).toEqual(Object.fromEntries(state));
    expect(screen.getByDisplayValue("BidKV")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("shows the updated quantization question and keeps the original available in its dated snapshot", () => {
    const router = open("/group-mods/questions?question=q-quant-profile");
    expect(screen.getByText(/KIVI INT4 服务（双 910B2、Qwen2.5-1.5B/)).toBeTruthy();
    expect(screen.queryByText(/当前未实现，不直接加入成绩/)).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "查看历史问题记录" }));
    expect(new URLSearchParams(router.state.location.search).get("snapshot")).toBe(archivedBundle.payloadSha256);
    expect(screen.getByText("资料版本 02168a73")).toBeTruthy();
    expect(screen.getByText(/当前未实现，不直接加入成绩/)).toBeTruthy();
  });
});
