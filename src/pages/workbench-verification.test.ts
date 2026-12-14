// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchSkillRunPanel } from "./WorkbenchSkillRunPanel";
import { verificationMessages, verificationSummary, type StageVerification, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { skillRunArtifactFixture, skillRunPartialFixture } from "./workbench-skill-runs-fixtures";

afterEach(cleanup);
const projection: StageVerification = {
  attempt: 1, stage: "ingest_evidence", finish: "stop", charsInBody: 10, charsStored: 10, elapsedMs: 10,
  groups: 40, atoms: 42, located: 40, supported: 0, flagged: 2, codes: [], issues: [], nextAction: "review",
};
it("separates locator rate from support and translates every warning", () => {
  expect(verificationSummary(projection)).toBe("正文已保存 · 引文核验 40/42 · 2 处页码待对照原文");
  expect(verificationSummary({ ...projection, located: 0, atoms: 0 })).toContain("无引文");
  for (const code of ["empty_output", "provider_error", "output_length", "transport_limit", "source_revoked",
    "lease_lost", "billing_unknown", "store_failed", "citation_syntax", "unknown_alias", "page_outside_packet",
    "ambiguous_locator", "missing_citation", "heading_missing", "thin_section", "visual_unverified"])
    expect(verificationMessages.get(code)).toMatch(/[一-龥]/);
});
it.each(["output_length", "billing_unknown"])("first stage %s is red, revocation clears drafts", async errorCode => {
  const run = { ...skillRunPartialFixture, state: "failed", completedStages: [], artifacts: [], errorCode };
  const api = {
    getSkillRun: vi.fn(async () => run),
    getVerification: async () => ({ ...projection, finish: errorCode }),
    getStageContent: async () => ({ markdown: "受限残稿", readableUntil: Date.now() / 1000 + 60 }),
  } as unknown as WorkbenchSkillRunsApi;
  const panel = (epoch: number) => createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: ["run-A"], authzEpoch: epoch, canWrite: true,
  });
  const view = render(panel(1));
  await screen.findByText("受限残稿");
  expect(screen.getByText("失败").dataset.state).toBe("failed");
  expect(screen.queryByText("继续下一阶段")).toBeNull();
  expect((screen.getByText("重试本阶段") as HTMLButtonElement).disabled).toBe(errorCode === "billing_unknown");
  run.state = "revoked";
  view.rerender(panel(2));
  expect(screen.queryByText("受限残稿")).toBeNull();
  expect(screen.queryByText(/截至第/)).toBeNull();
});

it.each(["503", "missing tail", "wrong length", "missing metadata", "lost records", "lost header", "NUL"])("blocks incomplete reports on %s and retries reads only", async mode => {
  const first = "🚀" + "x".repeat(199999), tail = mode === "NUL" ? "a\0b\n[待核对页码]" : "尾片🚀";
  const run = { ...skillRunPartialFixture, state: "completed", nextStage: null, errorCode: null };
  const total = 200000 + Array.from(tail).length, resumeSkillRun = vi.fn();
  let failed = true;
  const getVerification = vi.fn(async () => {
    if (failed && mode === "503") throw new Error("503");
    if (failed && ["missing metadata", "lost records", "lost header", "NUL"].includes(mode)) return null;
    return { ...projection, charsStored: failed && mode === "wrong length" ? total + 1 : total };
  });
  const getStageContent = vi.fn(async () => ({
    markdown: failed ? "" : tail, readableUntil: Date.now() / 1000 + 60,
  }));
  const api = {
    getSkillRun: async () => run, resumeSkillRun, getVerification, getStageContent,
    getSkillArtifact: async () => ({ ...skillRunArtifactFixture, markdown: first,
      contentLength: failed && mode === "lost header" ? undefined : failed && mode === "lost records" ? 200000 : total }),
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true,
    renderMarkdown: value => value.slice(first.length).replace("\0", "␀"),
  }));
  const retry = await screen.findByText("仅重试读取正文");
  expect(screen.getByText(/正文或核验信息读取失败/)).toBeTruthy();
  expect(screen.queryByText(/精读最终报告|复制 Markdown|导出 .md/)).toBeNull();
  expect(getStageContent).toHaveBeenCalledTimes(mode === "missing tail" ? 1 : 0);
  failed = false;
  fireEvent.click(retry);
  await screen.findByText(tail.replace("\0", "␀").replace("\n", " "));
  expect(screen.getByText(/精读最终报告/)).toBeTruthy();
  expect(screen.getByText("导出 .md")).toBeTruthy();
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    fireEvent.click(screen.getByText("复制 Markdown"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(first + tail));
  } finally { Reflect.deleteProperty(navigator, "clipboard"); }
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createObjectURL = vi.fn(() => "blob:offline");
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
  try {
    fireEvent.click(screen.getByText("导出 .md"));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ size: new Blob([first + tail]).size }));
  } finally { download.mockRestore(); vi.unstubAllGlobals(); }
  expect(getVerification).toHaveBeenCalledTimes(2);
  expect(resumeSkillRun).not.toHaveBeenCalled();
});

it("blocks ordinary retry when the durable diagnostic requires reconciliation", async () => {
  const run = { ...skillRunPartialFixture, state: "failed", completedStages: [], artifacts: [], errorCode: "stage_execution_failed" };
  const api = {
    getSkillRun: async () => run,
    getVerification: async () => ({ ...projection, charsStored: 0, finish: "billing_unknown", nextAction: "reconcile" }),
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, { api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true }));
  await screen.findByText(/费用待核销，已禁止自动重跑/);
  expect((screen.getByText("重试本阶段") as HTMLButtonElement).disabled).toBe(true);
});

it("exports a short legacy report with no length header and null verification", async () => {
  const getStageContent = vi.fn(), resumeSkillRun = vi.fn();
  const api = {
    getSkillRun: async () => ({ ...skillRunPartialFixture, state: "completed", nextStage: null, errorCode: null }),
    getSkillArtifact: async () => ({ ...skillRunArtifactFixture, markdown: "旧稿正文" }),
    getVerification: async () => null, getStageContent, resumeSkillRun,
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, { api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true }));
  await screen.findByText("旧稿正文");
  expect(screen.getByText("复制 Markdown")).toBeTruthy();
  expect(screen.getByText("导出 .md")).toBeTruthy();
  expect(screen.queryByText("仅重试读取正文")).toBeNull();
  expect(getStageContent).not.toHaveBeenCalled();
  expect(resumeSkillRun).not.toHaveBeenCalled();
});
