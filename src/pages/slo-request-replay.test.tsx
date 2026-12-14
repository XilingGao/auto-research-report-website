// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import SloRequestReplay from "./SloRequestReplay";

afterEach(() => { cleanup(); vi.useRealTimers(); });

function open() {
  return render(<MemoryRouter><SloRequestReplay /></MemoryRouter>);
}

function metric(container: HTMLElement, label: string) {
  const entry = [...container.querySelectorAll(".slo-metrics > div")].find(element => element.textContent?.includes(label));
  if (!entry) throw new Error("Missing metric " + label);
  return entry;
}

it.each([
  ["正常逐步生成", "80 ms", "20 ms", "140 ms", "pass", "pass", "pass"],
  ["A 的输入更长", "130 ms", "20 ms", "190 ms", "late", "pass", "late"],
  ["插入 B 的 Prefill", "80 ms", "50 ms", "170 ms", "pass", "late", "late"],
  ["Decode 等待慢卡", "80 ms", "50 ms", "170 ms", "pass", "late", "late"],
])("connects %s to measured request deadlines", (scenario, ttft, itl, finish, firstResult, intervalResult, finalResult) => {
  const { container } = open();
  fireEvent.click(screen.getByRole("button", { name: scenario }));
  expect(metric(container, "TTFT").textContent).toContain("等待观测");
  fireEvent.click(screen.getByRole("button", { name: /Prefill → token 1/ }));
  expect(metric(container, "TTFT").textContent).toContain(ttft);
  expect(metric(container, "ITL").textContent).toContain("等待观测");
  expect(metric(container, "整答").textContent).toContain("等待观测");
  fireEvent.click(screen.getByRole("button", { name: /Decode → token 4/ }));
  for (const [label, value, result] of [["TTFT", ttft, firstResult], ["ITL", itl, intervalResult], ["整答", finish, finalResult]]) {
    const entry = metric(container, label);
    expect(entry.textContent).toContain(value);
    expect(entry.getAttribute("data-result")).toBe(result);
  }
  expect(container.querySelectorAll('[data-received="true"]')).toHaveLength(4);
  expect((screen.getByRole("button", { name: "下一步" }) as HTMLButtonElement).disabled).toBe(true);
});

it("shows the slow rank on the affected step and resets playback on scenario changes", () => {
  vi.useFakeTimers();
  const { container, unmount } = open();
  fireEvent.click(screen.getByRole("button", { name: "Decode 等待慢卡" }));
  fireEvent.click(screen.getByRole("button", { name: /Decode → token 3/ }));
  const ranks = screen.getByLabelText("两张卡的计算与同步示意");
  expect(within(ranks).getByText("等卡 1 · 30")).toBeTruthy();
  expect(within(ranks).getByText("计算 42")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("150 ms");
  fireEvent.click(screen.getByRole("button", { name: "播放" }));
  act(() => vi.advanceTimersByTime(1800));
  expect(container.querySelectorAll('[data-received="true"]')).toHaveLength(4);
  expect(screen.getByRole("button", { name: "重播" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "暂停" })).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "重播" }));
  expect(screen.getByRole("status").textContent).toContain("进入队列 · 0 ms");
  expect(screen.getByRole("button", { name: "暂停" })).toBeTruthy();
  expect(vi.getTimerCount()).toBe(1);
  act(() => vi.advanceTimersByTime(1800));
  expect(container.querySelectorAll('[data-received="true"]')).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "插入 B 的 Prefill" }));
  act(() => vi.advanceTimersByTime(3600));
  expect(container.querySelectorAll('[data-received="true"]')).toHaveLength(0);
  expect(screen.queryByLabelText("两张卡的计算与同步示意")).toBeNull();
  expect(screen.getByRole("link").getAttribute("href")).toContain("problem=mixed-iterations");
  fireEvent.click(screen.getByRole("button", { name: "播放" }));
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([0, 1, 2, 3])("keeps the current frame when pausing on step %i", step => {
  vi.useFakeTimers();
  const { container } = open();
  for (let index = 0; index < step; index++) {
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  }
  const pausedStatus = screen.getByRole("status").textContent;
  fireEvent.click(screen.getByRole("button", { name: "播放" }));
  expect(vi.getTimerCount()).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "暂停" }));
  expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(3600));
  expect(screen.getByRole("status").textContent).toBe(pausedStatus);
  expect(container.querySelectorAll('[data-received="true"]')).toHaveLength(step);
});
