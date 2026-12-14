// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import GroupMods from "../../pages/GroupMods";
import TopicPages, { type TopicIndex } from "../../pages/TopicPages";
import index from "../../../public/word-reports/topics.json";

afterEach(cleanup);
function Location() {
  const location = useLocation();
  return <output data-testid="route">{location.pathname + location.search}</output>;
}
function mount(path: string) {
  render(<MemoryRouter initialEntries={[path]}><Location /><Routes>
    <Route path="/topics/:topicId" element={<TopicPages index={index as unknown as TopicIndex} />} />
    <Route path="/group-mods/*" element={<GroupMods />} />
  </Routes></MemoryRouter>);
}

describe("operator topic and current OPset routing", () => {
  it("round-trips through the specific fusion problem and its related MOD", ({ onTestFinished }) => {
    const previous = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    onTestFinished(() => {
      if (previous) Object.defineProperty(Element.prototype, "scrollIntoView", previous);
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scroll });
    mount("/group-mods?researchMod=vllm-hust-opset");
    const problem = "/topics/operator-optimization?view=analysis&problem=fusion-intermediate-traffic";
    fireEvent.click(screen.getAllByRole("link").find(link => link.getAttribute("href") === problem)!);
    expect(screen.getByTestId("route").textContent).toBe(problem);
    expect(scroll).toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("link").find(link => link.getAttribute("href") === "/group-mods?researchMod=vllm-hust-opset")!);
    expect(screen.getByTestId("route").textContent).toBe("/group-mods?researchMod=vllm-hust-opset");
  });

  it("opens the new detail from the actual topic and returns from overview and comparison", async () => {
    mount("/topics/operator-optimization");
    const link = screen.getAllByRole("link").find(link => link.getAttribute("href") === "/group-mods?researchMod=vllm-hust-opset")!;
    expect(link).toBeTruthy();
    fireEvent.click(link);
    await screen.findByRole("heading", { name: "背景与问题" });
    expect(screen.getByTestId("route").textContent).toBe("/group-mods?researchMod=vllm-hust-opset");
    fireEvent.click(screen.getByRole("link", { name: "算子优化" }));
    expect(screen.getByRole("heading", { name: "算子优化", level: 1 })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("link").find(link => link.getAttribute("href") === "/group-mods?researchMod=vllm-hust-opset")!);
    fireEvent.click(screen.getByRole("link", { name: "社区对照" }));
    await screen.findByRole("heading", { name: "社区对照结论与依据" });
    fireEvent.click(screen.getByRole("link", { name: "返回算子优化专题" }));
    expect(screen.getByTestId("route").textContent).toBe("/topics/operator-optimization");
  });

  it.each(["overview", "compare"])("redirects the old %s URL and keeps a working return link", async view => {
    mount("/group-mods/vllm-hust-opset?view=" + view);
    await screen.findByRole("heading", { name: view === "overview" ? "背景与问题" : "社区对照结论与依据" });
    expect(screen.getByTestId("route").textContent).toBe("/group-mods?researchMod=vllm-hust-opset" + (view === "compare" ? "&section=compare" : ""));
    fireEvent.click(screen.getByRole("link", { name: view === "overview" ? "算子优化" : "返回算子优化专题" }));
    expect(screen.getByRole("heading", { name: "算子优化", level: 1 })).toBeTruthy();
    expect(screen.getByTestId("route").textContent).toBe("/topics/operator-optimization");
  });
});
