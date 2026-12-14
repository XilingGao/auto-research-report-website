import { previewScope, type ScopeLine, type LibraryPreview } from "./workbench-library-preview";
import { ResearchSource } from "./WorkbenchResearchSource";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";
import { useRef, useState } from "react";
import type { MaterialManifestView, MaterialReceipt, MaterialSelection, ResearchRunMaterialManifest } from "./workbench-research-contracts";
import { isManifestRebuildError, manifestConfirmationErrorMessage } from "./workbench-material-manifest-api";
import { isAgentAbortError } from "./workbench-agent-contracts";
import "./workbench-material-manifest.css";

export interface WorkbenchMaterialManifestCardProps {
  skill?: string;
  preview?: LibraryPreview;
  previous?: ScopeLine[];
  evidence?: readonly ProjectEvidenceItem[];
  view: MaterialManifestView;
  feeSummary: string;
  onConfirm: (manifest: ResearchRunMaterialManifest) => Promise<void>;
  onRebuild: () => void | Promise<void>;
  disabled?: boolean;
}

const reasons: Record<string, string> = {
  engine_materials_unsupported: "当前公开研究引擎不支持私有材料（未传输、未消费）",
  public_lookup_pending: "等待公开检索，尚未发送或消费",
  local_consumption_pending: "仅限当前账号、本项目及所列定位，等待授权分析，尚未消费",
  source_unavailable: "来源已撤销、删除或超过原文保留期",
};
const statuses: Record<MaterialReceipt["status"], string> = {
  not_sent: "未发送", received: "已接收，尚未确认消费", consumed: "已消费", excluded: "已排除", failed: "处理失败",
};

export function ScopeComparison({ previous, current }: { previous: ScopeLine[]; current?: ScopeLine[] }) {
  const column = (title: string, lines: ScopeLine[]) => <div><strong>{title}</strong>
    {lines.map((line, index) => <p key={index}>{line.label} · 版本 {line.revision} · {line.total === undefined ? "页数未知" :
      line.total ? `共 ${line.total} 页` : "无物理页码"} · {line.range}{line.location && ` · 定位 ${line.location}`}</p>)}</div>;
  return <section aria-label="新旧范围对照" className="wb-material-warning">
    <div className="wb-scope-comparison">{column("旧范围", previous)}
      {current ? column("新范围", current) : <strong>新范围：待重新预检</strong>}</div>
    {current && <p>请核对变化，重新确认后才会开始分析。</p>}
  </section>;
}

function Card({ skill, preview, previous, evidence, view, feeSummary, onConfirm, onRebuild, disabled }: WorkbenchMaterialManifestCardProps) {
  const [pending, setPending] = useState(false), [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const manifest = view.manifest;
  const receipts = new Map(view.receipts.map(item => [item.evidenceId, item]));
  const materials = manifest?.materials.filter(item => item.selected) ?? [];
  const publicMaterials = materials.filter(item => item.expectedUse === "public_lookup");
  const privateMaterials = materials.filter(item => item.expectedUse === "private_context");
  const unsupported = new Set(view.unsupported.map(item => item.evidenceId));
  const invalid = conflict || view.state === "revoked";

  function readability(item: MaterialSelection) {
    if (!item.selected || item.exclusionReason != null || unsupported.has(item.evidenceId)) return "已略过";
    const kind = evidence?.find(source => source.id === item.evidenceId)?.kind ?? item.sourceKey.split(":")[0];
    if (kind === "report_excerpt") return "可读报告摘录";
    if (kind === "local_file") {
      if (preview) return item.locator.locationId ? "可读段落" : "可读正文（按预算抽样）";
      if (item.locator.locationId) return "可读段落";
      if (item.locator.parseVersion) return "可读正文（自动选段）";
    }
    return "仅作来源线索";
  }
  const local = manifest?.mode === "local_skill";
  const labels = manifest?.materials.map(readability) ?? [];
  const readable = labels.filter(label => label.startsWith("可读")).length;
  const clues = labels.filter(label => label === "仅作来源线索").length;
  const empty = local && !readable;

  function list(items: MaterialSelection[]) {
    return items.length ? <ul>{items.map(item => {
      const receipt = receipts.get(item.evidenceId);
      const file = preview?.files.find(f => item.sourceKey === `local_file:${f.fileId}` && item.locator.locationId === f.locationId);
      return <li key={item.evidenceId}>
        {file && <>
          <strong>{file.filename}</strong>
          <p>{file.totalPages ? `共 ${file.totalPages} 页 · 可用文字 ${file.textPages} 页` : "无物理页码"} · 解析版本 {file.parseVersion}</p>
          <p>授权范围 {file.selectedRanges.map(([from, to]) => from === to ? `第 ${from} 页` : `第 ${from}–${to} 页`).join("、") || (file.locationId ? "指定段落" : "整篇")}
            {file.locationId && ` · 仅定位 ${file.locationId}`}</p>
          <p>预计读取 {file.estimatedPages.length ? `第 ${file.estimatedPages.join("、")} 页的摘录` : "以摘录清单为准"}，尚未发送</p>
          {!!file.visualPendingPages.length && <p className="wb-material-warning">{file.visualPendingPages.length} 页视觉图表待复核（第 {file.visualPendingPages.join("、")} 页）</p>}
          {!!file.unreadablePages.length && <p>无可用文字页 {file.unreadablePages.join("、")}</p>}
        </>}
        <details><summary><ResearchSource source={item.sourceKey} item={evidence?.find(source => source.id === item.evidenceId)} />
          {local ? <small className="wb-material-badge">{readability(item)}
            {item.locator.page && ` · 第 ${item.locator.page} 页`}{item.locator.locationId && ` · ${item.locator.locationId}`}</small>
            : readability(item) === "已略过" ? "本轮略过" : "来源信息"}</summary>
        <strong>{item.sourceKey}</strong><p>固定版本：{item.pinnedRevision}</p>
        <p>范围：{item.locator.page ? `第 ${item.locator.page} 页` : "来源元数据"}
          {item.locator.section && ` · ${item.locator.section}`}{item.locator.locationId && ` · 定位 ${item.locator.locationId}`}</p>
        <p>{receipt ? statuses[receipt.status] : "暂无消费收据"}：
          {receipt?.reason ? reasons[receipt.reason] ?? receipt.reason : "以实际消费收据为准"}</p>
        </details>
      </li>;
    })}</ul> : <p>未选择</p>;
  }

  async function confirm() {
    if (busy.current || disabled || invalid || empty || !view.canConfirm || !manifest) return;
    busy.current = true; setPending(true); setError("");
    try { await onConfirm(manifest); }
    catch (failure) {
      if (isAgentAbortError(failure)) return;
      if (isManifestRebuildError(failure)) setConflict(true);
      else setError(manifestConfirmationErrorMessage(failure));
    } finally { busy.current = false; setPending(false); }
  }

  async function rebuild() {
    if (busy.current) return;
    busy.current = true; setPending(true); setError("");
    try { await onRebuild(); }
    catch { setError("重建失败，请重试。"); }
    finally { busy.current = false; setPending(false); }
  }

  return <section className="wb-material-manifest" aria-label="材料确认清单" aria-busy={pending}>
    <h2>{skill && <span>@{skill}</span>} 确认本次研究材料</h2>
    {invalid ? <div role="alert" className="wb-material-warning">
      <p>材料或权限已更新，此确认卡已失效，请重建后重新确认。</p>
      {preview && view.state !== "revoked" && <ScopeComparison previous={previewScope(preview)} />}
      <button disabled={disabled || pending} onClick={() => void rebuild()}>重建确认卡</button>
    </div> : manifest && <>
      {previous && preview && <ScopeComparison previous={previous} current={previewScope(preview)} />}
      {preview && <p>预计最多调用 {preview.estimatedMaxCalls} 次</p>}
      <p className="wb-question">{manifest.query}</p>
      {local && <>
        <p>可读正文 {readable} 条 · 仅作线索 {clues} 条 · 略过 {labels.length - readable - clues} 条</p>
        {clues > 0 && <p>来源线索仅供核对，本技能不自动拉取外网全文。</p>}
        {empty && <p role="alert" className="wb-material-warning">没有可读取的正文，请先上传并解析 PDF 或选择带原文段落的资料，再重新核对。</p>}
      </>}
      <div className="wb-material-groups">
        {!!publicMaterials.length && <section aria-label="公开资料">{list(publicMaterials)}</section>}
        {!!privateMaterials.length && <section aria-label="私有材料">
          {manifest.mode === "deep_research" && <p className="wb-material-warning">本次仅检索公开资料，以下私有材料未传输、未消费</p>}
          {list(privateMaterials)}
        </section>}
        {manifest.materials.some(item => !item.selected) && list(manifest.materials.filter(item => !item.selected))}
        {!materials.length && <p>未选择材料</p>}
      </div>
      {local ? <p className="wb-guard"><strong>数据与费用说明</strong>　授权摘录将发送至已配置的零留存（ZDR）模型端点执行分析，原文与产物仅归个人项目私密保存，不写入公开知识库且不用于模型训练；图表未人工视觉核查，{feeSummary}</p>
        : <p>费用确认：{feeSummary}</p>}
      <details><summary>确认摘要</summary><p>检索范围：{manifest.days} 天 · 清单版本 {view.revision}</p>
        <p>私有材料仅限当前账号和本项目，不进入公开查询。选中不代表已读取。</p><code>{manifest.digest}</code></details>
      <button disabled={disabled || pending || empty || !view.canConfirm} onClick={() => void confirm()}>
        {pending ? "正在确认…" : view.state === "confirmed" ? "已确认" : "确认并开始分析"}
      </button>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

/** Replacing a draft clears a previous conflict without accepting stale results. */
export function WorkbenchMaterialManifestCard(props: WorkbenchMaterialManifestCardProps) {
  return <Card key={`${props.view.id}:${props.view.revision}:${props.view.manifest?.digest ?? "revoked"}`} {...props} />;
}
