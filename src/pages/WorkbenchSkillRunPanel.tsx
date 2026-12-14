import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { agentAbortable } from "./workbench-agent-api";
import { AgentApiError, isAgentAbortError } from "./workbench-agent-contracts";
import {
  verificationMessages, verificationSummary, type StageVerification,
  createProjectEpochGuard, isSkillRunBillingPending, skillRunErrorMessage,
  type SkillRunInvalidation, type WorkbenchSkillRunsApi,
} from "./workbench-skill-runs-api";
import type { SkillArtifactIndex, SkillArtifact, SkillRunView, SkillSseEnvelope } from "./workbench-research-contracts";
import "./workbench-research-artifacts.css";

import { renderSafeSkillMarkdown } from "./WorkbenchResearchMarkdown";
import { ResearchSource } from "./WorkbenchResearchSource";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";
export { renderSafeSkillMarkdown };

const workflows = {
  paper_reading: ["ingest_evidence", "causal_chain_reading", "ppt_outline_synthesis"],
  problem_definition: ["boundary_extraction", "limitation_wall_analysis", "route_card_drafting"],
  method_design: ["falsification_hypothesis", "minimal_experiment_plan"],
  review_diagnosis: ["claim_evidence_audit", "weakness_and_rebuttal_diagnosis"],
  deep_research: [],
};
const stages = new Map(Object.entries({
  ingest_evidence: "提取证据", causal_chain_reading: "拆解因果链", ppt_outline_synthesis: "组会提纲",
  boundary_extraction: "界定问题", limitation_wall_analysis: "梳理限制", route_card_drafting: "形成探新卡",
  falsification_hypothesis: "提出可证伪假设", minimal_experiment_plan: "设计最小实验",
  claim_evidence_audit: "核对主张与证据", weakness_and_rebuttal_diagnosis: "诊断漏洞与回应",
}));

function Progress({ run }: { run: SkillRunView }) {
  const steps: string[] = workflows[run.skillKey];
  if (!steps.length) return null;
  const current = steps.includes(run.phase ?? "") ? run.phase : run.nextStage;
  return <ol className="wb-steps" aria-label="研究进度">{steps.map((step, i) => {
    const done = run.completedStages.includes(step);
    const active = !done && run.state === "running" && current === step;
    return <li key={step} data-done={done} aria-current={active ? "step" : undefined}>
      <b aria-label={done ? "已完成" : active ? "进行中" : "待执行"}>{done ? "✓" : i + 1}</b>{stages.get(step)}
    </li>;
  })}</ol>;
}

export type WorkbenchSkillRunPanelProps = {
  projectId: string;
  authzEpoch: string | number;
  revocationEpoch?: string | number;
  evidence?: readonly ProjectEvidenceItem[];
  runIds: readonly string[];
  api: WorkbenchSkillRunsApi;
  canWrite?: boolean;
  renderMarkdown?: (markdown: string) => ReactNode;
  onInvalidated?: (notice: SkillRunInvalidation) => void;
};
const skillLabels: Record<SkillRunView["skillKey"], string> = {
  paper_reading: "@精读论文", problem_definition: "@定义问题", method_design: "@设计方法",
  review_diagnosis: "@审稿诊断", deep_research: "@深度研究（运行记录）",
};
const stateLabels: Record<SkillRunView["state"], string> = {
  queued: "排队中", running: "运行中", partial: "部分完成", completed: "已完成", failed: "失败", cancelled: "已取消", revoked: "已撤销",
};
const artifactLabels: Record<SkillArtifact["kind"], string> = {
  reading_note: "精读笔记", ppt_outline: "组会 PPT 大纲", review: "审稿诊断", route_card: "问题路线卡", experiment_plan: "实验设计", research_report: "研究报告",
};
// Revisions are per kind. Only the last workflow step is marked ready,
// so the completed reading note can still be partial when the PPT is ready.
export function groupSkillOutputs(run: SkillRunView) {
  const reading = run.skillKey === "paper_reading";
  const outputs = run.artifacts.filter(item => item.state !== "revoked").sort((a, b) =>
    b.revision - a.revision || a.id.localeCompare(b.id));
  const reports = outputs.filter(item => item.kind !== "ppt_outline");
  const primary = reading ? reports.find(item => item.kind === "reading_note")
    : reports.find(item => item.state === "ready") ?? reports[0];
  const outline = outputs.find(item => item.kind === "ppt_outline");
  const main = [primary, outline].filter((item): item is SkillArtifactIndex => !!item);
  return { primary, main, history: outputs.filter(item => !main.includes(item)) };
}

function RunHeading({ run, refresh, blocked }: { run: SkillRunView; refresh: ReactNode; blocked: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const steps = workflows[run.skillKey];
  const compact = steps.length > 0 && !blocked && (run.state === "completed" || run.state === "partial");
  const status = <strong className="wb-state" data-state={run.state === "failed" || blocked ? "failed" : run.state}>{stateLabels[run.state]}</strong>;
  return <>
    <div className="wb-run-heading">
      <h3>{skillLabels[run.skillKey]}</h3>
      {compact ? <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {status} · {steps.filter(step => run.completedStages.includes(step)).length}/{steps.length} 阶段 {expanded ? "▴" : "▾"}
      </button> : status}
      <small>仅本次会话可见</small>{refresh}
    </div>
    {(!compact || expanded) && <Progress run={run} />}
  </>;
}

function ArtifactReader({ artifact, selected, authorize, renderMarkdown = renderSafeSkillMarkdown }: {
  selected: boolean;
  authorize: (artifact: SkillArtifact, signal: AbortSignal, commit: () => void) => Promise<void>;
  artifact: SkillArtifact; renderMarkdown?: (markdown: string) => ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [sections, setSections] = useState<HTMLElement[]>([]);
  const [message, setMessage] = useState("");
  useLayoutEffect(() => {
    setSections(Array.from(body.current!.querySelectorAll<HTMLElement>("[data-section]")));
  }, [artifact.markdown, renderMarkdown]);
  const transfer = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setMessage("");
    return () => {
      transfer.current?.abort();
      transfer.current = null;
    };
  }, [artifact, selected]);

  async function requestTransfer(action: () => void) {
    if (!selected || transfer.current || document.visibilityState === "hidden" || body.current?.closest("[hidden]")) return;
    const request = new AbortController();
    transfer.current = request;
    const cancel = () => request.abort();
    document.addEventListener("visibilitychange", cancel);
    const deadline = setTimeout(cancel, RECHECK_TIMEOUT_MS);
    setMessage("正在核对权限…");
    try {
      await authorize(artifact, request.signal, () => {
        setMessage("");
        if (transfer.current !== request || !body.current || body.current.closest("[hidden]")) return;
        action();
      });
    } catch {
      if (transfer.current === request) setMessage("无法确认权限或版本，操作已取消，请刷新后重试。");
    } finally {
      clearTimeout(deadline);
      document.removeEventListener("visibilitychange", cancel);
      if (transfer.current === request) transfer.current = null;
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(artifact.markdown);
      setMessage("已复制");
    } catch { setMessage("复制失败，请手动复制"); }
  }
  function download() {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([artifact.markdown], { type: "text/markdown;charset=utf-8" }));
    link.download = artifact.kind + "-v" + artifact.revision + ".md";
    try { link.click(); } finally { URL.revokeObjectURL(link.href); }
  }
  return <>
    {!!artifact.readLimitations.length && <ul className="wb-research-warning" aria-label="阅读局限">{artifact.readLimitations.map((text, i) => <li key={i}><strong>{text}</strong></li>)}</ul>}
    <div className="wb-reading-tools">
      {sections.length >= 2 && <details><summary>章节目录</summary>
        <nav aria-label="章节目录">{sections.map((section, index) =>
          <button key={index} type="button" data-level={section.dataset.section} onClick={event => {
            event.currentTarget.closest("details")!.open = false;
            section.scrollIntoView({ behavior: "smooth", block: "start" });
          }}>{section.textContent}</button>)}</nav>
      </details>}
      <button type="button" onClick={() => void requestTransfer(copy)}>复制 Markdown</button>
      <button type="button" onClick={() => void requestTransfer(download)}>导出 .md</button>
      {message && <span role="status">{message}</span>}
    </div>
    <div ref={body} className="wb-research-markdown">{renderMarkdown(artifact.markdown)}</div>
  </>;
}

const receiptLabels: Record<SkillRunView["receipts"][number]["status"], string> = {
  consumed: "已消费", not_sent: "未传输、未消费", received: "已接收，尚未确认消费", excluded: "已排除，未消费", failed: "处理失败",
};
const RECHECK_TIMEOUT_MS = 5_000;
function artifactUnavailable(artifact: SkillArtifact): boolean {
  return artifact.state === "revoked" || !artifact.markdown.trim()
    || (artifact.readableUntil !== null && Date.parse(artifact.readableUntil) <= Date.now());
}
function needsMonitoring(run?: SkillRunView) {
  return run && (run.state === "completed" || run.state === "partial"
    || run.state === "failed" || ((run.state === "cancelled") && run.artifacts.some(item => item.state !== "revoked")));
}
function isRevoked(view: SkillRunView) {
  return view.state === "revoked" || view.sourceRedacted || view.artifacts.some(index => index.state === "revoked");
}
/** Normal completion and either scope's cancellation release the same timer/listeners. */
export function waitForSkillRunReconnect(...signals: readonly AbortSignal[]): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    for (const signal of signals) signal.addEventListener("abort", finish, { once: true });
    if (signals.some(signal => signal.aborted)) finish();
  });
}

/** Keyed scopes erase even the first rendered frame when owner/project permissions change. */
export function WorkbenchSkillRunPanel(props: WorkbenchSkillRunPanelProps) {
  const key = JSON.stringify([props.projectId, props.authzEpoch, props.revocationEpoch ?? 0]);
  return <SkillRunPanel key={key} {...props} />;
}
function SkillRunPanel({ evidence = [], projectId, runIds, api, canWrite = false, renderMarkdown, onInvalidated }: WorkbenchSkillRunPanelProps) {
  const [guard] = useState(createProjectEpochGuard);
  const [runs, setRuns] = useState<Record<string, SkillRunView>>({});
  const [checks, setChecks] = useState<Record<string, StageVerification>>({});
  const [drafts, setDrafts] = useState<Record<string, { markdown: string; readableUntil: number }>>({});
  useEffect(() => {
    const deadlines = Object.values(drafts).map(d => d.readableUntil * 1000);
    if (!deadlines.length) return;
    const timer = setTimeout(() => setDrafts(current => Object.fromEntries(Object.entries(current)
      .filter(([, d]) => d.readableUntil * 1000 > Date.now()))), Math.max(0, Math.min(2_000_000_000, Math.min(...deadlines) - Date.now())));
    return () => clearTimeout(timer);
  }, [drafts]);
  const [artifacts, renderArtifacts] = useState<Record<string, SkillArtifact>>({});
  // Stream closure can race the next React commit. Publish the cache synchronously.
  const loadedArtifacts = useRef(artifacts);
  function setArtifacts(update: (previous: typeof artifacts) => typeof artifacts) {
    loadedArtifacts.current = update(loadedArtifacts.current);
    renderArtifacts(loadedArtifacts.current);
  }
  const [readErrors, setReadErrors] = useState<Record<string, number>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [billingBlocked, setBillingBlocked] = useState<Record<string, boolean>>({});
  const [erased, setErased] = useState<SkillRunInvalidation["reason"] | null>(null);
  const [selection, select] = useState<Record<string, string>>({});
  const [chosen, choose] = useState<{ latest: string; id: string }>();
  const latest = runIds.at(-1) ?? "";
  const focused = chosen?.latest === latest && runIds.includes(chosen.id) ? chosen.id : latest;
  const [reload, setReload] = useState(0);
  const busy = useRef(new Set<string>()), currentRuns = useRef<Record<string, SkillRunView>>({});
  const artifactIndexes = useRef<Record<string, { runId: string; revision: number; state: "partial" | "ready" | "revoked" }>>({});
  const invalidatedCallback = useRef(onInvalidated);
  invalidatedCallback.current = onInvalidated;
  const idsKey = JSON.stringify([...new Set(runIds)].sort());

  useLayoutEffect(() => () => { guard.advance(); currentRuns.current = {}; loadedArtifacts.current = {}; busy.current.clear(); }, [guard]);
  function erase(notice: SkillRunInvalidation) {
    guard.advance(); currentRuns.current = {}; loadedArtifacts.current = {}; artifactIndexes.current = {}; busy.current.clear();
    setReadErrors({}); setDrafts({}); setChecks({}); select({}); setRuns({}); setArtifacts(() => ({})); setErrors({}); setPending({}); setBillingBlocked({}); setErased(notice.reason);
    invalidatedCallback.current?.(notice);
  }
  // A source can disappear between polls. Check the current index and
  // start the copy or download synchronously after the last scope check.
  async function authorizeTransfer(artifact: SkillArtifact, signal: AbortSignal, commit: () => void) {
    const { runId, id } = artifact;
    const epoch = guard.capture();
    const snapshot = await agentAbortable(api.getSkillRun(runId, {
      projectId, epoch, signal, onInvalidated: notice => {
        if (epoch.isCurrent() && !signal.aborted) erase(notice);
      },
    }), signal);
    if (!epoch.isCurrent() || signal.aborted) return;
    const index = snapshot.artifacts.find(item => item.id === id);
    if (isRevoked(snapshot) || !index || artifactUnavailable(artifact)) {
      erase({ reason: "source_revoked", runId });
      return;
    }
    const current = currentRuns.current[runId], live = artifactIndexes.current[id];
    if (!current || snapshot.id !== runId || snapshot.projectId !== projectId || snapshot.sessionId !== current.sessionId
      || snapshot.revision < current.revision || index.revision !== artifact.revision || index.kind !== artifact.kind
      || index.state !== artifact.state || live?.runId !== runId || live.revision !== artifact.revision
      || live.state !== artifact.state || loadedArtifacts.current[id] !== artifact) {
      throw new Error("Artifact version changed");
    }
    commit();
  }
  function applySnapshot(view: SkillRunView, onlyChanges = false) {
    if (view.projectId !== projectId) return false;
    if (isRevoked(view)) {
      erase({ reason: "source_revoked", runId: view.id }); return false;
    }
    if (onlyChanges && currentRuns.current[view.id]?.revision === view.revision) return false;
    if ((currentRuns.current[view.id]?.revision ?? 0) > view.revision) return false;
    for (const [id, index] of Object.entries(artifactIndexes.current)) {
      if (index.runId === view.id && !view.artifacts.some(artifact => artifact.id === id)) artifactIndexes.current[id] = { ...index, state: "revoked" };
    }
    for (const index of view.artifacts) {
      if ((artifactIndexes.current[index.id]?.revision ?? 0) <= index.revision) artifactIndexes.current[index.id] = { ...index, runId: view.id };
    }
    currentRuns.current = { ...currentRuns.current, [view.id]: view };
    setRuns(currentRuns.current);
    // Remove indexes that have been redacted or disappeared from the durable snapshot.
    setArtifacts(previous => Object.fromEntries(Object.entries(previous).filter(([, artifact]) => artifact.runId !== view.id
      || view.artifacts.some(index => index.id === artifact.id && index.state !== "revoked"))));
    return true;
  }

  useEffect(() => {
    if (erased) return;
    const ids = JSON.parse(idsKey) as string[], token = guard.capture(), controller = new AbortController();
    const options = { signal: controller.signal, epoch: token, projectId, onInvalidated: erase };
    const active = () => token.isCurrent() && !controller.signal.aborted;
    const check = () => { if (!active()) throw new DOMException("Aborted", "AbortError"); };
    // Removing a run from the host's list also removes its cached body.
    currentRuns.current = Object.fromEntries(Object.entries(currentRuns.current).filter(([id]) => ids.includes(id)));
    setRuns(currentRuns.current);
    setArtifacts(previous => Object.fromEntries(Object.entries(previous).filter(([, artifact]) => ids.includes(artifact.runId))));
    setDrafts({});
    setChecks(previous => Object.fromEntries(Object.entries(previous).filter(([id]) =>
      ids.includes(artifactIndexes.current[id]?.runId))));
    async function loadFailure(view: SkillRunView) {
      const v = await api.getVerification(view.id, null, options); check();
      if (!v || currentRuns.current[view.id]?.revision !== view.revision) return;
      const key = view.id + "/" + view.revision;
      setChecks(old => ({ ...old, [key]: v }));
      if (v.charsStored) {
        const draft = await api.getStageContent(view.id, null, v, options); check();
        if (currentRuns.current[view.id]?.revision === view.revision && draft.readableUntil * 1000 > Date.now())
          setDrafts(old => ({ ...old, [key]: draft }));
      }
    }
    const reading = new Set<string>();
    async function loadArtifact(runId: string, id: string) {
      const revision = artifactIndexes.current[id]?.revision;
      const key = id + "/" + revision + "/" + currentRuns.current[runId]?.revision;
      if (reading.has(key)) return;
      reading.add(key);
      try {
        let artifact = await api.getSkillArtifact(runId, id, options); check();
        if (artifactUnavailable(artifact)) { erase({ reason: "source_revoked", runId }); return; }
        const v = await api.getVerification(runId, id, options); check();
        const firstLength = Array.from(artifact.markdown).length;
        // Legacy Nature reports were capped at 20k. A full page needs proof
        // even if both the length header and the verification rows disappeared.
        if (!v && firstLength >= 200_000) throw new Error("Missing artifact verification");
        const expected = artifact.contentLength ?? v?.charsStored ?? firstLength;
        if (v && (v.finish !== "stop" || v.charsStored !== expected)) throw new Error("Artifact size mismatch");
        if (expected > 200_000) {
          if (!v || firstLength !== 200_000) throw new Error("Missing artifact metadata");
          const tail = await api.getStageContent(runId, id, v, options); check();
          if (tail.readableUntil * 1000 <= Date.now()) { erase({ reason: "source_revoked", runId }); return; }
          artifact = { ...artifact, markdown: artifact.markdown + tail.markdown };
        }
        if (Array.from(artifact.markdown).length !== expected) throw new Error("Incomplete artifact");
        const index = artifactIndexes.current[id];
        if (!index || index.runId !== runId || index.state === "revoked" || artifact.revision < index.revision) return;
        if (v) setChecks(old => ({ ...old, [id]: v }));
        setReadErrors(old => ({ ...old, [id]: 0 }));
        setArtifacts(previous => {
          if ((previous[id]?.revision ?? 0) > artifact.revision) return previous;
          return { ...previous, [id]: artifact };
        });
      } catch (error) {
        if (active() && !isAgentAbortError(error) && artifactIndexes.current[id]?.revision === revision) {
          // Wait for an explicit read retry or a new snapshot before trying again.
          setArtifacts(old => {
            const remaining = { ...old };
            delete remaining[id];
            return remaining;
          });
          setReadErrors(old => ({ ...old, [id]: revision }));
          return;
        }
      }
      reading.delete(key);
    }
    // Terminal streams can close before another tab deletes a source.
    const monitored = new Set<string>();
    function monitor(view: SkillRunView) {
      const { id } = view;
      if (monitored.has(id) || !needsMonitoring(view)) return;
      monitored.add(id);
      // Each controller identifies one generation, including across hide/show cycles.
      let attempt: { controller: AbortController; deadline: ReturnType<typeof setTimeout> } | undefined;
      function cancelAttempt() {
        if (!attempt) return;
        const { controller, deadline } = attempt;
        attempt = undefined;
        clearTimeout(deadline);
        controller.abort();
      }
      async function recheck() {
        if (!active() || attempt || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
        if (!needsMonitoring(currentRuns.current[id])) return;
        const request = new AbortController();
        const deadline = setTimeout(cancelAttempt, RECHECK_TIMEOUT_MS);
        attempt = { controller: request, deadline };
        try {
          const snapshot = await api.getSkillRun(id, { ...options, signal: request.signal });
          if (active() && attempt?.controller === request) receive(snapshot, true);
        } catch {
          // Authorization loss goes through onInvalidated. Retry transient failures next tick.
        } finally {
          clearTimeout(deadline);
          if (attempt?.controller === request) attempt = undefined;
        }
      }
      function visibilityChanged() {
        cancelAttempt();
        void recheck();
      }
      const timer = setInterval(recheck, 3_000);
      const stop = () => {
        clearInterval(timer);
        cancelAttempt();
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visibilityChanged);
        controller.signal.removeEventListener("abort", stop);
        token.signal.removeEventListener("abort", stop);
      };
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", visibilityChanged);
      controller.signal.addEventListener("abort", stop, { once: true });
      token.signal.addEventListener("abort", stop, { once: true });
    }
    function receive(view: SkillRunView, onlyChanges = false) {
      check(); const accepted = applySnapshot(view, onlyChanges); check();
      if (!accepted) return;
      monitor(view);
      if (view.state === "failed") void loadFailure(view).catch(() => undefined);
      // Reads run alongside the stream, so a slow body cannot delay privacy receipts.
      const missing = view.artifacts.filter(index => {
        const loaded = loadedArtifacts.current[index.id];
        return index.state !== "revoked" && (!loaded || loaded.runId !== view.id
          || loaded.revision < index.revision || artifactUnavailable(loaded));
      });
      for (const index of missing) void loadArtifact(view.id, index.id);
    }
    async function refresh(id: string) { const view = await api.getSkillRun(id, options); await receive(view); return view; }
    function event(frame: SkillSseEnvelope) {
      check();
      const previous = currentRuns.current[frame.runId];
      if (!previous) return;
      if (frame.type === "artifact.updated" && frame.data.state === "revoked") {
        erase({ reason: "source_revoked", runId: frame.runId }); return;
      }
      if (frame.revision < previous.revision) return;
      if (frame.type === "run.phase" || frame.type === "run.heartbeat") {
        const next = { ...previous, revision: frame.revision,
          ...(frame.type === "run.phase" ? { phase: frame.data.phase, state: "running" as const } : { heartbeatAt: frame.data.heartbeatAt }) };
        currentRuns.current = { ...currentRuns.current, [frame.runId]: next }; setRuns(currentRuns.current);
      } else if (frame.type === "artifact.updated") {
        if ((artifactIndexes.current[frame.data.artifactId]?.revision ?? 0) > frame.data.artifactRevision) return;
        artifactIndexes.current[frame.data.artifactId] = { runId: frame.runId, revision: frame.data.artifactRevision, state: frame.data.state };
        void loadArtifact(frame.runId, frame.data.artifactId);
      } else if (frame.type === "run.terminal") void refresh(frame.runId).catch(report);
      function report(error: unknown) {
        if (active() && !isAgentAbortError(error)) setErrors(previous => ({ ...previous, [frame.runId]: skillRunErrorMessage(error) }));
      }
    }
    async function watch(id: string) {
      try {
        await refresh(id); check();
        let lastEventId: string | null = null;
        while (active()) {
          const result = await api.streamSkillRunEvents(id, { ...options, lastEventId, onEvent: event, onSnapshot: receive }); check();
          lastEventId = result.lastEventId;
          if (result.reason === "source_revoked") return;
          const view = await refresh(id); check();
          if (view.state !== "queued" && view.state !== "running") return;
          // Reconnect reads only; an interrupted stream never resubmits paid work.
          await waitForSkillRunReconnect(controller.signal, token.signal); check();
        }
      } catch (error) {
        if (!active() || isAgentAbortError(error)) return;
        const message = error instanceof AgentApiError && error.status === 403 && !error.authLost
          && ["forbidden", "csrf_failed", "origin_rejected"].includes(error.code)
          ? "实时进度订阅失败。请点击刷新查看原运行的最新状态，无需重新提交。"
          : skillRunErrorMessage(error);
        setErrors(previous => ({ ...previous, [id]: message }));
      }
    }
    for (const view of Object.values(currentRuns.current)) monitor(view);
    for (const id of ids) void watch(id);
    return () => { controller.abort(); };
    // The serialized IDs intentionally avoid restarting streams on array identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, projectId, idsKey, guard, reload, erased]);

  useLayoutEffect(() => {
    const values = Object.values(artifacts), unavailable = values.find(artifactUnavailable);
    if (unavailable) { erase({ reason: "source_revoked", runId: unavailable.runId }); return; }
    const deadlines = values.filter(artifact => artifact.readableUntil !== null)
      .map(artifact => Date.parse(artifact.readableUntil!)).filter(Number.isFinite);
    if (!deadlines.length) return;
    const token = guard.capture();
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => { clearTimeout(timer); token.signal.removeEventListener("abort", cleanup); };
    const expire = () => {
      if (!token.isCurrent()) return;
      const expired = values.find(artifactUnavailable);
      if (expired) { erase({ reason: "source_revoked", runId: expired.runId }); return; }
      timer = setTimeout(expire, Math.min(2_147_483_647, Math.max(0, Math.min(...deadlines) - Date.now())));
    };
    token.signal.addEventListener("abort", cleanup, { once: true });
    expire();
    return cleanup;
  }, [artifacts, guard]);

  async function act(run: SkillRunView, action: "resume" | "cancel") {
    if (!canWrite || busy.current.has(run.id) || (action === "resume" && (billingBlocked[run.id] || isSkillRunBillingPending(run.errorCode)))) return;
    const token = guard.capture();
    busy.current.add(run.id); setPending(previous => ({ ...previous, [run.id]: true }));
    setErrors(previous => ({ ...previous, [run.id]: "" }));
    try {
      const options = { epoch: token, projectId, onInvalidated: erase };
      const view = action === "resume"
        ? await api.resumeSkillRun(run.id, { expectedRevision: run.revision, requestKey: `resume-${crypto.randomUUID()}` }, options)
        : await api.cancelSkillRun(run.id, { expectedRevision: run.revision }, options);
      if (!token.isCurrent()) return;
      applySnapshot(view);
      // A new explicit action starts a fresh read/watch cycle, with no stage retry loop.
      setReload(value => value + 1);
    } catch (error) {
      if (token.isCurrent() && !isAgentAbortError(error)) {
        setErrors(previous => ({ ...previous, [run.id]: skillRunErrorMessage(error) }));
        if (error instanceof AgentApiError && isSkillRunBillingPending(error.code)) setBillingBlocked(previous => ({ ...previous, [run.id]: true }));
      }
    } finally {
      busy.current.delete(run.id);
      if (token.isCurrent()) setPending(previous => ({ ...previous, [run.id]: false }));
    }
  }
  const refreshButton = <button className="wb-refresh" aria-label="重新读取运行状态" type="button"
    onClick={() => { setErrors({}); setReload(value => value + 1); }}>刷新</button>;
  return <section className="wb-skill-runs" aria-label="科研 Skill 运行控制台">

    {erased ? <p role="status">{erased === "authorization_expired" ? "登录授权已过期，已清除本地内容。" : erased === "not_found"
      ? "运行不存在或已无权访问，已清除本地内容。" : "已撤销：原始来源已过期或删除，已清除产物正文与预览。"}</p> : <>
      {!runIds.length && <p>暂无运行记录。四大科研 Skill 的运行与深度研究记录将在这里显示。</p>}

      {runIds.length > 1 && <select aria-label="切换成果" value={focused} onChange={event => choose({ latest, id: event.target.value })}>
        {runIds.map((id, index) => <option key={id} value={id}>{index + 1} · {runs[id] ? skillLabels[runs[id].skillKey] : "读取中"}</option>)}
      </select>}
      {!!runIds.length && !runs[focused] && refreshButton}
      {Object.entries(errors).filter(([id]) => !runs[id]).map(([id, message]) => <p key={id} role="alert">{message}</p>)}
      {Object.values(runs).map(run => {
        const failedKey = run.id + "/" + run.revision;
        const blocked = billingBlocked[run.id] || isSkillRunBillingPending(run.errorCode)
          || checks[failedKey]?.nextAction === "reconcile";
        const draft = drafts[failedKey];
        const retry = run.state === "failed" || !run.completedStages.length;
        const resumable = !!run.nextStage && ["partial", "failed"].includes(run.state) && run.skillKey !== "deep_research" && run.errorCode !== "store_failed";
        const outputs = run.artifacts.filter(index => artifacts[index.id]?.revision >= index.revision
          && !readErrors[index.id]).map(index => artifacts[index.id]);
        const { primary, main, history } = groupSkillOutputs({ ...run, artifacts: run.artifacts.map(index => {
          const loaded = artifacts[index.id];
          return loaded && loaded.revision > index.revision ? loaded : index;
        }) });
        const selectedId = run.artifacts.find(item => item.id === selection[run.id])?.id ?? primary?.id;
        const selectedReady = outputs.some(item => item.id === selectedId);
        const historicalSelection = history.find(item => item.id === selectedId);
        function switchButton(item: SkillArtifactIndex, historical = false) {
          const finishedNote = item.kind === "reading_note" && run.state === "completed";
          const label = !outputs.some(output => output.id === item.id) ? "正文待读取" : historical ? artifactLabels[item.kind] + (item.state === "partial" ? " · 阶段草稿" : " · 历史版")
            : item.kind === "ppt_outline" ? artifactLabels[item.kind]
            : finishedNote ? "精读最终报告" : item.state === "ready" ? "最终报告" : "阶段草稿";
          return <button type="button" key={item.id} aria-pressed={item.id === selectedId}
            onClick={() => select(previous => ({ ...previous, [run.id]: item.id }))}>{label} v{item.revision}</button>;
        }
        return <article hidden={focused !== run.id} key={run.id} className="wb-skill-run" aria-label={skillLabels[run.skillKey]}>
          <RunHeading key={run.state} run={run} refresh={refreshButton} blocked={blocked} />
          {run.errorCode && !blocked && <p role="alert" className="wb-stage-failure">{verificationMessages.get(run.errorCode) ?? "本阶段未完成"}</p>}
          {draft && run.state === "failed" && <details>
            <summary className="wb-stage-failure">残稿 · 截至第 {checks[failedKey]?.charsStored} 字 · 重试可能再次计费</summary>
            <pre>{draft.markdown}</pre>
          </details>}
          {blocked && <p role="alert" className="wb-research-warning">费用待核销，已禁止自动重跑。请等待费用核销。</p>}
          <div className="wb-research-actions">
            {resumable && <button type="button" disabled={!canWrite || pending[run.id] || blocked} onClick={() => void act(run, "resume")}>{retry ? "重试本阶段" : "继续下一阶段"}</button>}
            {!["completed", "revoked", "cancelled"].includes(run.state) && <button type="button" disabled={!canWrite || pending[run.id]} onClick={() => void act(run, "cancel")}>取消运行</button>}
          </div>
          {errors[run.id] && <p role="alert">{errors[run.id]}</p>}
          <div className="wb-output-switch" role="group" aria-label="研究产物">
            {main.map(item => switchButton(item))}
            {!!history.length && <details><summary>阶段记录{historicalSelection && " · v" + historicalSelection.revision}</summary>
              {history.map(item => switchButton(item, true))}
            </details>}
          </div>
          {selectedId && selectedReady && checks[selectedId] && <div role="status">
            <strong>{verificationSummary(checks[selectedId])}</strong>
            <p>{checks[selectedId].codes.map(c => (verificationMessages.get(c.code) ?? "待复核") + " × " + c.count).join(" · ")}</p>
          </div>}
          {selectedId && !selectedReady && (readErrors[selectedId]
            ? <div role="alert" className="wb-stage-failure">正文或核验信息读取失败，可能缺少分片或核验信息，暂不能复制或导出。
              <button type="button" onClick={() => {
                setReadErrors(old => ({ ...old, [selectedId]: 0 }));
                setReload(value => value + 1);
              }}>仅重试读取正文</button></div>
            : !errors[run.id] && <p role="status">正在读取正文…</p>)}
          {outputs.map(artifact => {
            const unavailable = artifactUnavailable(artifact);
            return <section hidden={artifact.id !== selectedId} key={artifact.id} className="wb-skill-artifact" aria-label={artifactLabels[artifact.kind]}>
              {unavailable ? <p>正文已撤销或超过保留期，当前无法读取。</p> :
                <ArtifactReader key={artifact.revision} artifact={artifact} renderMarkdown={renderMarkdown}
                  selected={focused === run.id && artifact.id === selectedId} authorize={authorizeTransfer} />}
            </section>;
          })}
          <details className="wb-receipts"><summary>
            {run.receipts.map((receipt, i) => {
              const item = evidence.find(source => source.id === receipt.evidenceId);
              return <span className="wb-chip" key={receipt.evidenceId} title={item?.paperIdentity.prKey || item?.sourceKey}>{item
                ? <ResearchSource source={item.sourceKey} item={item} /> : `材料 ${i + 1}`}
                {receipt.status !== "consumed" && receiptLabels[receipt.status]}</span>;
            })}
            <span>过程与费用回执</span>
          </summary>
          <dl className="wb-skill-status">
            <div><dt>当前阶段</dt><dd>{run.phase ?? "尚未开始"}</dd></div>
            <div><dt>最近更新</dt><dd>{run.heartbeatAt ?? "暂无"}</dd></div>
            <div><dt>已完成阶段</dt><dd>{run.completedStages.join("、") || "暂无"}</dd></div>
            <div><dt>下一阶段</dt><dd>{run.nextStage ?? "无"}</dd></div>
            <div><dt>流程版本</dt><dd>{run.workflowVersion} · 修订 {run.revision}</dd></div>
            {run.errorCode && <div><dt>异常标识</dt><dd>{run.errorCode}</dd></div>}
          </dl>
          <ul>{run.receipts.map(receipt => <li key={receipt.evidenceId}>
            <strong>{receipt.evidenceId}</strong>：{receiptLabels[receipt.status]}
            {receipt.reason && <p>{receipt.reason === "engine_materials_unsupported" ? "私有 PDF 未发送到远端，未传输、未消费。" : `原因：${receipt.reason}`}</p>}
            {receipt.consumedDigest && <p>消费摘要：{receipt.consumedDigest}</p>}
            {receipt.consumerStage && <p>消费阶段：{receipt.consumerStage}</p>}
          </li>)}</ul>{!run.receipts.length && <p>暂无消费回执；选中材料不表示已读。</p>}</details>
        </article>;
      })}
    </>}
  </section>;
}
