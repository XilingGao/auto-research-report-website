import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import WorkbenchProjectEvidencePanel, { type ProjectEvidencePanelProps } from "./WorkbenchProjectEvidencePanel";
import { WorkbenchMechanismMatrix } from "./WorkbenchMechanismMatrix";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { WorkbenchSkillRunPanel } from "./WorkbenchSkillRunPanel";
import { createProjectEpochGuard, type ProjectEpochToken, type SkillRunInvalidation, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import type { FalsifiableJudgmentCard, MechanismMatrixEntry, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";
import "./workbench-research-artifacts.css";

export type ResearchArtifactsScope = { projectId: string; authzEpoch: string | number; revocationEpoch?: string | number };
/** The host must stamp async data with the scope that originally requested it. */
export type ResearchArtifactsData = ResearchArtifactsScope & {
  evidence: readonly ProjectEvidenceItem[];
  judgments: readonly FalsifiableJudgmentCard[];
  matrix: readonly MechanismMatrixEntry[];
  runIds: readonly string[];
};
export type ResearchArtifactsSlotContext = ResearchArtifactsScope & { epoch: ProjectEpochToken };
export type WorkbenchResearchArtifactsPanelProps = ResearchArtifactsScope & {
  data?: ResearchArtifactsData;
  skillRunsApi: WorkbenchSkillRunsApi;
  canWrite?: boolean;
  renderReportPanel?: (context: ResearchArtifactsSlotContext) => ReactNode;
  renderMarkdown?: (markdown: string) => ReactNode;
  renderProjectReports?: () => ReactNode;
  reportFocused?: boolean;
  onShowRun?: () => void;
  onMatrix?: () => void;
  evidenceActions?: Pick<ProjectEvidencePanelProps, "onRemove"> & Partial<Pick<ProjectEvidencePanelProps, "onRetry" | "onLoadMore" | "hasMore" | "loading" | "error">>;
  judgmentActions?: {
    onSave: (card: FalsifiableJudgmentCard, input: WriteJudgment, expectedRevision: number) => Promise<unknown>;
    onDelete: (card: FalsifiableJudgmentCard, expectedRevision: number) => Promise<unknown>;
  };
  onInvalidated?: (notice: SkillRunInvalidation) => void;
  activeTab?: ResearchArtifactsTab;
  onTabChange?: (tab: ResearchArtifactsTab) => void;
  renderEvidenceTools?: () => ReactNode;
  renderJudgmentTools?: () => ReactNode;
  status?: ReactNode;
};
const tabs = ["当前成果", "项目资料"] as const;
export type ResearchArtifactsTab = (typeof tabs)[number];
export function WorkbenchResearchArtifactsPanel(props: WorkbenchResearchArtifactsPanelProps) {
  return <ArtifactsPanel key={JSON.stringify([props.projectId, props.authzEpoch, props.revocationEpoch ?? 0])} {...props} />;
}
function ArtifactsPanel({ projectId, authzEpoch, revocationEpoch = 0, data, skillRunsApi, canWrite = false,
  renderReportPanel, renderMarkdown, renderProjectReports, reportFocused, onShowRun, onMatrix, evidenceActions, judgmentActions, onInvalidated,
  activeTab, onTabChange, renderEvidenceTools, renderJudgmentTools, status }: WorkbenchResearchArtifactsPanelProps) {
  const [localTab, setLocalTab] = useState<ResearchArtifactsTab>("当前成果");
  const tab = activeTab ?? localTab;
  const setTab = (next: ResearchArtifactsTab) => { setLocalTab(next); onTabChange?.(next); };
  const [view, setView] = useState<"matrix" | "cards">("cards");
  const [kind, setKind] = useState<ProjectEvidencePanelProps["kind"]>("all");
  const [erased, setErased] = useState(false), [guard] = useState(createProjectEpochGuard);
  const id = useId();
  useLayoutEffect(() => () => guard.advance(), [guard]);
  const matches = !erased && data?.projectId === projectId && data.authzEpoch === authzEpoch && (data.revocationEpoch ?? 0) === revocationEpoch;
  const evidence = matches ? data.evidence.filter(item => item.projectId === projectId) : [];
  const judgments = matches ? data.judgments.filter(card => card.projectId === projectId) : [];
  const currentJudgments = judgments.filter(card => !judgments.some(other => other.id === card.id && other.revision > card.revision));
  // A matrix has no projectId on the wire: join it only to this project's current cards.
  const matrix = matches ? data.matrix.filter(entry => judgments.some(card => card.id === entry.judgmentId && card.revision === entry.judgmentRevision)
    && evidence.some(item => item.id === entry.evidenceId)) : [];
  const context: ResearchArtifactsSlotContext = { projectId, authzEpoch, revocationEpoch, epoch: guard.capture() };
  function erase(notice: SkillRunInvalidation) { guard.advance(); setErased(true); onInvalidated?.(notice); }
  const unavailable = async () => { throw new Error("Read-only view"); };
  const report = matches ? renderReportPanel?.(context) : null;
  const hasRun = matches && data.runIds.length > 0;
  const showRun = hasRun && !(report && reportFocused);
  return <aside className="wb-research-artifacts" aria-label="项目科研产物" data-project-id={projectId}>
    <div className="wb-research-tabs" role="tablist" aria-label="科研产物导航">{tabs.map((label, index) => <button
      key={label} aria-label={label} type="button" role="tab" id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`}
      aria-selected={tab === label} tabIndex={tab === label ? 0 : -1} onClick={() => setTab(label)}
      onKeyDown={event => {
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
          : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
        if (next >= 0) { event.preventDefault(); setTab(tabs[next]); document.getElementById(`${id}-tab-${next}`)?.focus(); }
      }}>{label}</button>)}</div>
    {status}
    {!matches ? <p role="status">{erased ? "访问已撤销，已清除产物正文与草稿预览。" : "正在等待当前项目的授权数据。"}</p> : tabs.map((label, index) => <div key={label}
      className="wb-research-tabpanel" role="tabpanel" data-report-panel={index === 0 && !showRun && !!report} id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={tab !== label}>
      {index === 0 && <>
        {report && <div className="wb-active-report" hidden={showRun}>{report}</div>}
        {!report && !hasRun && <div className="wb-artifact-guide">
          <h3>从一个问题开始</h3>
          <p>在对话中输入 @ 选择精读论文或深度研究，也可以从项目资料打开已有报告。</p>
          <button type="button" onClick={() => setTab("项目资料")}>查看项目资料</button>
        </div>}
        {hasRun && !showRun && <button type="button" onClick={onShowRun}>查看本会话成果</button>}
        {hasRun && <div hidden={!showRun}>
          <WorkbenchSkillRunPanel projectId={projectId} authzEpoch={authzEpoch} revocationEpoch={revocationEpoch}
            evidence={evidence} runIds={data.runIds} api={skillRunsApi} canWrite={canWrite} renderMarkdown={renderMarkdown} onInvalidated={erase} />
        </div>}
      </>}
      {index === 1 && <>
        <details className="wb-originals" open={view === "cards"}>
          <summary>我带来的原文 · {evidence.length}</summary>
        {renderEvidenceTools?.()}
        <WorkbenchProjectEvidencePanel projectId={projectId} items={evidence} kind={kind}
          {...evidenceActions} canWrite={canWrite && !!evidenceActions} onKindChange={setKind} onRemove={evidenceActions?.onRemove ?? unavailable} />
        </details>
        <h3>项目留下的成果</h3>
        {renderProjectReports && <details className="wb-history" open={reportFocused}><summary>历史报告与归档</summary>{renderProjectReports()}</details>}
        <div className="wb-research-actions" role="group" aria-label="可证伪判断">
          <button type="button" aria-expanded={view === "matrix"} onClick={() => {
            if (view === "cards") onMatrix?.();
            setView(view === "cards" ? "matrix" : "cards");
          }}>对照矩阵</button>
          {renderJudgmentTools?.()}
        </div>
        <div className="wb-comparison">
          {view === "matrix" && <WorkbenchMechanismMatrix entries={matrix} evidence={evidence} />}
          <div>{currentJudgments.map(card => <WorkbenchFalsifiableCard key={`${card.id}:${card.revision}`}
            card={card} evidence={evidence} history={judgments} readOnly={!canWrite || !judgmentActions}
            onSave={(input, revision) => judgmentActions?.onSave(card, input, revision) ?? unavailable()}
            onDelete={revision => judgmentActions?.onDelete(card, revision) ?? unavailable()} />)}
          {view === "cards" && !judgments.length && <p>暂无当前项目的探新卡。</p>}</div>
        </div>
      </>}
    </div>)}
  </aside>;
}
