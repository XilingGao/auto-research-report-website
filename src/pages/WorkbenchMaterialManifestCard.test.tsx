// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchMaterialManifestCard, type WorkbenchMaterialManifestCardProps } from "./WorkbenchMaterialManifestCard";
import { AgentApiError } from "./workbench-agent-contracts";
import { materialManifestFixture } from "./workbench-material-manifest-fixtures";

afterEach(cleanup);
function props(): WorkbenchMaterialManifestCardProps {
  return { view: structuredClone(materialManifestFixture), feeSummary: "预计费用 1 元，最终以实际用量为准", onConfirm: vi.fn().mockResolvedValue(undefined), onRebuild: vi.fn() };
}

describe("material confirmation card", () => {
  it("separates public and private fixed materials and states Phase 1 honestly", () => {
    const input = props(); render(<WorkbenchMaterialManifestCard {...input} />);
    const publicGroup = screen.getByRole("region", { name: "公开资料" });
    const privateGroup = screen.getByRole("region", { name: "私有材料" });
    expect(within(publicGroup).getByText("arxiv:2610.35868")).toBeTruthy();
    expect(within(publicGroup).queryByText("local_file:private-pdf")).toBeNull();
    expect(within(privateGroup).getByText("local_file:private-pdf")).toBeTruthy();
    expect(within(privateGroup).getByText("本次仅检索公开资料，以下私有材料未传输、未消费")).toBeTruthy();
    expect(within(privateGroup).getByText(/当前公开研究引擎不支持私有材料/)).toBeTruthy();
    expect(screen.getByText(/固定版本：parse-v1/)).toBeTruthy();
    expect(screen.getByText(/第 3 页/)).toBeTruthy();
    expect(screen.getByText(/费用确认：预计费用 1 元/)).toBeTruthy();
    expect(screen.getByText(input.view.manifest!.digest)).toBeTruthy();
  });
  it("binds confirmation to the displayed digest and revision and blocks duplicate clicks", async () => {
    const input = props(); let finish!: () => void;
    input.onConfirm = vi.fn().mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    render(<WorkbenchMaterialManifestCard {...input} />);
    fireEvent.click(screen.getByRole("button", { name: /确认并开始分析/ }));
    fireEvent.click(screen.getByRole("button", { name: /正在确认/ }));
    expect(input.onConfirm).toHaveBeenCalledTimes(1);
    expect(input.onConfirm).toHaveBeenCalledWith(input.view.manifest);
    finish(); await waitFor(() => expect(screen.getByRole("button", { name: /确认并开始分析/ })).toHaveProperty("disabled", false));
  });
  it("blocks continuation on 409 and offers an explicit rebuild", async () => {
    const input = props(); input.onConfirm = vi.fn().mockRejectedValue(new AgentApiError("changed", "manifest_rebuild_required", 409));
    const ui = render(<WorkbenchMaterialManifestCard {...input} />);
    fireEvent.click(screen.getByRole("button", { name: /确认并开始分析/ }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("此确认卡已失效"));
    expect(screen.queryByRole("button", { name: /确认并开始分析/ })).toBeNull();
    expect(screen.queryByText("local_file:private-pdf")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重建确认卡" }));
    await waitFor(() => expect(input.onRebuild).toHaveBeenCalledTimes(1));
    ui.rerender(<WorkbenchMaterialManifestCard {...input} view={{ ...input.view, id: "m2", manifest: { ...input.view.manifest!, id: "m2" } }} />);
    expect(screen.getByRole("button", { name: /确认并开始分析/ })).toBeTruthy();
  });
  it("shows a revoked card without rendering cached private content", () => {
    const input = props(); input.view = { ...input.view, state: "revoked", manifest: null, canConfirm: false, invalidationReason: "source_unavailable" };
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByRole("alert").textContent).toContain("请重建后重新确认");
    expect(screen.queryByText("研究公开资料")).toBeNull();
    expect(screen.queryByRole("button", { name: /确认并开始分析/ })).toBeNull();
  });
  it("counts readable segments, whole files, report excerpts, leads and excluded evidence separately", () => {
    const input = props(), manifest = input.view.manifest!;
    manifest.mode = "local_skill";
    const file = manifest.materials[1];
    manifest.materials.push(
      { ...file, evidenceId: "segment", exclusionReason: null },
      { ...file, evidenceId: "whole", exclusionReason: null, locator: { ...file.locator, locationId: null } },
      { ...file, evidenceId: "report", sourceKey: "report_excerpt:1", exclusionReason: null },
      { ...file, evidenceId: "page", exclusionReason: null, locator: { ...file.locator, locationId: null, parseVersion: null } },
    );
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByText("可读正文 3 条 · 仅作线索 2 条 · 略过 1 条")).toBeTruthy();
    expect(screen.getByText(/可读段落 · 第 3 页 · location-1/)).toBeTruthy();
    expect(screen.getByText(/可读正文（自动选段）/)).toBeTruthy();
    expect(screen.getByText(/可读报告摘录/)).toBeTruthy();
    expect(screen.getByText(/已略过/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "确认并开始分析" })).toHaveProperty("disabled", false);
  });
  it("discloses ZDR and prevents confirmation when only leads and excluded items remain", () => {
    const input = props(); input.view.manifest!.mode = "local_skill"; input.view.unsupported = [];
    input.view.receipts[1].reason = "local_consumption_pending";
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByText(/零留存（ZDR）模型端点/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("仅限本地");
    expect(screen.getByRole("button", { name: "确认并开始分析" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("没有可读取的正文");
    expect(screen.getByText(/等待授权分析，尚未消费/)).toBeTruthy();
    expect(screen.queryByText("本次仅检索公开资料，以下私有材料未传输、未消费")).toBeNull();
  });
  it("keeps 375px layout single-column and wraps long fixed identifiers", () => {
    const css = readFileSync("src/pages/workbench-material-manifest.css", "utf8");
    expect(css).toMatch(/@media \(max-width: 600px\)[\s\S]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(css).toContain("overflow-wrap: anywhere");
    expect(css).toContain("max-width: 100%");
    const input = props(); input.view.manifest!.materials[1].sourceKey = "local_file:" + "a".repeat(180);
    render(<div style={{ width: 375 }}><WorkbenchMaterialManifestCard {...input} /></div>);
    expect(screen.getByText(input.view.manifest!.materials[1].sourceKey)).toBeTruthy();
    // jsdom does not implement layout; the real 375px browser check is recorded
    // separately in the development report, rather than asserting fake widths.
  });
});

it.each([
  ["already_confirmed", true], ["confirmation_required", true],
  ["request_key_conflict", false], ["billing_reconciliation_required", false], ["unknown_pending", false],
] as const)("only offers an explicit rebuild for eligible 409 reason %s", async (reason, rebuild) => {
  const input = props();
  input.onConfirm = vi.fn().mockRejectedValue(new AgentApiError("changed", "manifest_rebuild_required", 409, { details: { reason, rebuildRequired: true } }));
  render(<WorkbenchMaterialManifestCard {...input} />);
  fireEvent.click(screen.getByRole("button", { name: /确认并开始分析/ }));
  await screen.findByRole("alert");
  expect(!!screen.queryByRole("button", { name: "重建确认卡" })).toBe(rebuild);
  expect(input.onConfirm).toHaveBeenCalledTimes(1);
  expect(input.onRebuild).not.toHaveBeenCalled();
});
