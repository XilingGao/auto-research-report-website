import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentApiError, isAgentAbortError, type AgentClientAuthProvider, type StructuredReferenceChip } from "./workbench-agent-contracts";
import { NATURE_SKILLS, type NatureSkillKey } from "./workbench-agent-skills";
import { accessLoss, LibraryPreviewApi, previewScope, selectionScope, selectedFiles, type ScopeLine, type LibraryPreview } from "./workbench-library-preview";
import { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import type { LocalFileRecord } from "./workbench-local-files-types";
import { ScopeComparison, WorkbenchMaterialManifestCard } from "./WorkbenchMaterialManifestCard";
import { WorkbenchProjectEvidenceApi, type AddProjectEvidence } from "./workbench-project-evidence-api";
import { WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import { createProjectEpochGuard, skillRunErrorMessage, WorkbenchSkillRunsApi, type SkillRunInvalidation } from "./workbench-skill-runs-api";
import type { ResearchArtifactsData, ResearchArtifactsTab, WorkbenchResearchArtifactsPanelProps } from "./WorkbenchResearchArtifactsPanel";
import type { ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";

type Options = {
  catalog: LocalFileRecord[];
  draft: object; auth: AgentClientAuthProvider; projectId: string | null; sessionId: string | null; authzEpoch: string;
  available: boolean; canWrite: boolean;
  ensureSession: (signal: AbortSignal) => Promise<string>;
  request: <T,>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) => Promise<T>;
  onInvalidated: (notice: SkillRunInvalidation) => void;
  onChooseFiles: () => void;
  onRemoveFile: (id: string) => void;
  onStarted: () => void;
};
type Attempt = { session: string | null; scope: string; draft: object; skill: NatureSkillKey; query: string; references: StructuredReferenceChip[]; excludedFileIds: string[]; requestKey: string };
type Pending = Attempt & { preview: LibraryPreview };
type Start = {
  sessionId: string; projectId: string; manifestId: string;
  payload: Parameters<WorkbenchSkillRunsApi["confirmAndStartSkillRun"]>[2];
};
const aborted = () => new DOMException("Aborted", "AbortError");

/** All private bodies stay in React memory and are stamped with their requesting scope. */
export function useWorkbenchNatureSkills(options: Options) {
  const latest = useRef(options); latest.current = options;
  const { projectId, sessionId, authzEpoch, auth, available } = options;
  const [revocationEpoch, setRevocationEpoch] = useState(0);
  const [data, setData] = useState<ResearchArtifactsData>();
  const [repair, setRepair] = useState<Attempt & { fileId: string }>();
  const [evidenceIds, setEvidenceIds] = useState<string[]>([]);
  const [retry, setRetry] = useState<Start>();
  const [comparison, setComparison] = useState<{ scope: string; session: string; lines: ScopeLine[] }>();
  const [pending, setPending] = useState<Pending>();
  const [loading, setLoading] = useState(false), [preparing, setPreparing] = useState(false);
  const [error, setError] = useState(""), [activeTab, setTab] = useState<ResearchArtifactsTab>("当前成果");
  const [reportFocused, focusReport] = useState(false);
  const matrixRequested = useRef(false);
  const [evidenceCounts, setCounts] = useState<Record<string, number>>({});
  const [guard] = useState(createProjectEpochGuard);
  const knownRuns = useRef<Record<string, Record<string, string[]>>>({});
  const busy = useRef(false), loadVersion = useRef(0);
  const loadingScope = useRef<string | null>(null);
  const scope = JSON.stringify([projectId, authzEpoch, revocationEpoch]);
  const currentScope = useRef(scope); currentScope.current = scope;
  const clients = useMemo(() => ({ evidence: new WorkbenchProjectEvidenceApi(auth), judgments: new WorkbenchProjectJudgmentsApi(auth),
    library: new LibraryPreviewApi(auth), files: new WorkbenchLocalFilesApi(auth), runs: new WorkbenchSkillRunsApi(auth) }), [auth]);

  const reset = useCallback((all = false) => {
    matrixRequested.current = false; focusReport(false);
    guard.advance(); loadVersion.current++; busy.current = false; loadingScope.current = null;
    for (const client of Object.values(clients)) client.clear();
    setComparison(undefined); setRetry(undefined); setRepair(undefined); setEvidenceIds([]); setData(undefined); setPending(undefined); setLoading(false); setPreparing(false); setError(""); setTab("当前成果");
    setRevocationEpoch(value => value + 1);
    if (all) { knownRuns.current = {}; setCounts({}); }
  }, [clients, guard]);
  const invalidate = useCallback((notice: SkillRunInvalidation) => {
    const id = latest.current.projectId;
    if (id) { delete knownRuns.current[id]; }
    reset(); setCounts({});
    latest.current.onInvalidated(notice);
  }, [reset]);
  const scopedRequest = useCallback(async <T,>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const capturedScope = currentScope.current, token = guard.capture();
    const check = () => { if (!token.isCurrent() || capturedScope !== currentScope.current || !latest.current.available) throw aborted(); };
    check();
    const result = await latest.current.request(async signal => {
      try { return { value: await work(signal) }; }
      catch (error) {
        // The generic workspace transport treats every 403 as account loss.
        // Domain denials must be classified by code at the project boundary.
        if (error instanceof AgentApiError && error.status === 403 && !error.authLost) return { error };
        throw error;
      }
    }, token.signal);
    check();
    if (result.error) throw result.error;
    return result.value;
  }, [guard]);

  const reload = useCallback(async () => {
    const id = latest.current.projectId;
    if (!id || !latest.current.available) return;
    const version = ++loadVersion.current, capturedScope = currentScope.current;
    loadingScope.current = capturedScope;
    setLoading(true);
    try {
      const result = await scopedRequest(async signal => {
        // Page every collection: never mistake a first-page count for the project total.
        const evidence: ProjectEvidenceItem[] = [], judgments: ResearchArtifactsData["judgments"][number][] = [];
        await Promise.all([
          (async () => { let cursor: string | undefined; const seen = new Set<string>(); do {
            const page = await clients.evidence.list(id, { limit: 100, cursor }, signal);
            evidence.push(...page.items); cursor = page.nextCursor ?? undefined;
            if (cursor && seen.has(cursor)) throw new Error("Repeated evidence cursor");
            if (cursor) seen.add(cursor);
          } while (cursor); })(),
          (async () => { let cursor: string | undefined; const seen = new Set<string>(); do {
            const page = await clients.judgments.list(id, { limit: 100, cursor, includeHistory: true }, signal);
            judgments.push(...page.items); cursor = page.nextCursor ?? undefined;
            if (cursor && seen.has(cursor)) throw new Error("Repeated judgment cursor");
            if (cursor) seen.add(cursor);
          } while (cursor); })(),
        ]);
        const matrix = matrixRequested.current ? await clients.judgments.matrix(id, { includeHistory: true }, signal) : { items: [] };
        return { projectId: id, authzEpoch: latest.current.authzEpoch, revocationEpoch: JSON.parse(capturedScope)[2] as number,
          evidence, judgments, matrix: matrix.items, runIds: [] } satisfies ResearchArtifactsData;
      });
      if (version !== loadVersion.current || capturedScope !== currentScope.current) return;
      setEvidenceIds(ids => ids.filter(key => result.evidence.some(item => item.id === key)));
      setData(result); setCounts(previous => ({ ...previous, [id]: result.evidence.length }));
    } catch (failure) {
      if (version !== loadVersion.current || capturedScope !== currentScope.current || isAgentAbortError(failure)) return;
      invalidate({ reason: accessLoss(failure) ?? "not_found" });
    } finally { if (version === loadVersion.current && capturedScope === currentScope.current) { loadingScope.current = null; setLoading(false); } }
  }, [clients, scopedRequest, invalidate]);
  useLayoutEffect(() => {
    guard.advance();
    setRepair(undefined); setEvidenceIds([]); setData(undefined);
    return () => { guard.advance(); for (const client of Object.values(clients)) client.clear(); };
  }, [scope, available, clients, guard]);
  useLayoutEffect(() => { setComparison(undefined); }, [scope, sessionId, available]);
  const previous = available && comparison?.scope === scope && comparison.session === sessionId ? comparison.lines : undefined;
  // Opening a report or changing project does not imply access to research collections.
  useEffect(() => { setPending(undefined); setTab("当前成果"); setError(""); busy.current = false; setPreparing(false); loadingScope.current = null; }, [scope, available]);

  useLayoutEffect(() => {
    if ((pending && pending.draft !== options.draft) || (repair && repair.draft !== options.draft)) {
      setRepair(undefined);
      setPending(undefined);
      setError("问题已变更，旧确认卡已失效，请重新核对");
    }
  }, [pending, repair, options.draft]);
  const matches = data?.projectId === projectId && data.authzEpoch === authzEpoch && data.revocationEpoch === revocationEpoch;
  const runIds = projectId && sessionId ? knownRuns.current[projectId]?.[sessionId] ?? [] : [];
  const visible: ResearchArtifactsData = { projectId: projectId ?? "", authzEpoch, revocationEpoch,
    evidence: matches ? data.evidence : [], judgments: matches ? data.judgments : [], matrix: matches ? data.matrix : [], runIds };

  async function prepare(skill: NatureSkillKey, query: string, references: StructuredReferenceChip[], excludedFileIds: string[] = [], bindId?: string) {
    if (busy.current || !latest.current.canWrite || !available || scope !== currentScope.current) return;
    if (!projectId) { setError("请先在左侧选择或新建所属项目"); return; }
    if (!query) { setError("请填写本次科研问题后发送。"); return; }
    const attempt = { session: sessionId, scope, draft: options.draft, skill, query, references, excludedFileIds, requestKey: crypto.randomUUID() };
    setRetry(undefined); setRepair(undefined); setError(""); setPending(undefined);
    if (!evidenceIds.length && !references.some(ref => ref.kind === "local_file" && ref.fileId && !excludedFileIds.includes(ref.fileId))) {
      setError("请先引用已解析的文献或勾选项目证据。"); options.onChooseFiles(); return;
    }
    busy.current = true; setPreparing(true);
    let targetSession = sessionId;
    try {
      const files = selectedFiles(references, excludedFileIds);
      const preview = await scopedRequest(async signal => {
        const id = await latest.current.ensureSession(signal);
        targetSession = attempt.session = id;
        if (bindId) await clients.files.bind(bindId, { scope: "study", studyId: projectId }, signal);
        if (signal.aborted || currentScope.current !== scope || latest.current.draft !== attempt.draft) throw aborted();
        return clients.library.preview(id, { projectId, query, files, evidenceIds, requestKey: crypto.randomUUID() }, signal);
      });
      if (scope !== currentScope.current || (latest.current.sessionId && latest.current.sessionId !== targetSession)
        || latest.current.draft !== attempt.draft) return;
      setPending({ ...attempt, preview });
    } catch (failure) {
      if (scope !== currentScope.current || isAgentAbortError(failure)) return;
      const reason = accessLoss(failure);
      if (reason) { invalidate({ reason }); return; }
      if (failure instanceof AgentApiError) {
        const id = failure.details?.fileId;
        if (failure.status === 404 && failure.code === "binding_missing" && typeof id === "string"
          && references.some(ref => ref.fileId === id && !excludedFileIds.includes(id))) {
          setRepair({ ...attempt, fileId: id }); return;
        }
        if (failure.status === 409 && failure.code === "version_conflict") {
          if (latest.current.draft !== attempt.draft || targetSession !== latest.current.sessionId) return;
          if (targetSession && !previous) setComparison({ scope, session: targetSession,
            lines: selectionScope(references, excludedFileIds, visible.evidence.filter(item => evidenceIds.includes(item.id)), options.catalog) });
          setError("原选定范围或版本已变化，请移除旧引用，重新选择并核对新范围。"); return;
        }
        if (failure.status === 422 && failure.code === "duplicate_evidence") {
          setError("同一材料已从两处重复选入，请取消其中一项后重试"); return;
        }
        if (failure.status === 422) {
          setError("没有可读取的材料，请选择已解析的正文或段落。"); options.onChooseFiles(); return;
        }
      }
      invalidate({ reason: "not_found" });
    } finally { if (scope === currentScope.current) { busy.current = false; setPreparing(false); } }
  }

  async function loadMatrix() {
    if (!projectId || matrixRequested.current || !available) return;
    matrixRequested.current = true;
    if (loadingScope.current === scope) return;
    const version = loadVersion.current;
    try {
      const result = await scopedRequest(signal => clients.judgments.matrix(projectId, { includeHistory: true }, signal));
      if (version === loadVersion.current) setData(previous => previous && { ...previous, matrix: result.items });
    } catch (failure) {
      if (version !== loadVersion.current || isAgentAbortError(failure)) return;
      matrixRequested.current = false;
      invalidate({ reason: accessLoss(failure) ?? "not_found" });
    }
  }

  async function mutate(work: (signal: AbortSignal) => Promise<unknown>) {
    if (!latest.current.canWrite) throw aborted();
    try {
      await scopedRequest(work);
      setPending(undefined);
      await reload();
    } catch (failure) {
      if (scope === currentScope.current && !isAgentAbortError(failure))
        invalidate({ reason: accessLoss(failure) ?? "not_found" });
      throw failure;
    }
  }
  function forgetProject(id: string) {
    delete knownRuns.current[id]; setCounts(previous => { const next = { ...previous }; delete next[id]; return next; });
  }
  const panelProps: Omit<WorkbenchResearchArtifactsPanelProps, "renderReportPanel"> = {
    projectId: projectId ?? "", authzEpoch, revocationEpoch, data: visible, skillRunsApi: clients.runs,
    canWrite: options.canWrite && available, activeTab, onTabChange: tab => {
      setTab(tab);
      if (tab === "项目资料" && !matches && loadingScope.current !== scope) void reload();
    },
    reportFocused, onShowRun: () => focusReport(false), onMatrix: loadMatrix,
    onInvalidated: invalidate,
    evidenceActions: { loading, error: "", onRetry: () => { void reload(); },
      onRemove: item => mutate(signal => clients.evidence.remove(item.projectId, item.id, item.revision, signal)) },
    judgmentActions: {
      onSave: (card, input, revision) => mutate(signal => clients.judgments.revise(card.projectId, card.id, revision, input, signal)),
      onDelete: (card, revision) => mutate(async signal => {
        await clients.judgments.remove(card.projectId, card.id, revision, signal);
        invalidate({ reason: "source_revoked" });
      }),
    },
    renderEvidenceTools: () => projectId && <>
      {visible.evidence.map(item => <label key={item.id}><input type="checkbox" checked={evidenceIds.includes(item.id)}
        disabled={preparing || !options.canWrite} onChange={event => {
          setPending(undefined); setRepair(undefined);
          setEvidenceIds(event.target.checked ? [...evidenceIds, item.id] : evidenceIds.filter(id => id !== item.id));
        }} />本次引用 {item.sourceKey} · {item.pinnedRevision}</label>)}
      <ResearchEvidenceForm disabled={!options.canWrite || loading || !available}
      onAdd={input => mutate(signal => clients.evidence.add(projectId, input, signal))} /></>,
    renderJudgmentTools: () => projectId && <button type="button" disabled={!options.canWrite || loading || !available}
      onClick={() => { void mutate(signal => clients.judgments.create(projectId, { mechanismKey: "待定义机制", claim: "", conditions: {}, route: {}, experiment: null,
        epistemicStatus: "hypothesis", lifecycle: "active", readiness: "draft", supportingEvidenceIds: [], counterEvidenceIds: [] } satisfies WriteJudgment, signal)).catch(failure => {
        if (!isAgentAbortError(failure)) setError("探新卡创建未完成，请重新读取后重试。");
      }); }}>新建探新卡草稿</button>,
    status: <>{!projectId && activeTab !== "当前成果" && <p>请选择项目以管理证据和科研产物。</p>}
      </>,
  };
  async function start(input: Start) {
    if (busy.current || !latest.current.canWrite || scope !== currentScope.current
      || input.sessionId !== latest.current.sessionId || input.projectId !== latest.current.projectId) return;
    const token = guard.capture();
    busy.current = true; setPreparing(true); setError("");
    try {
      const run = await clients.runs.confirmAndStartSkillRun(input.sessionId, input.manifestId, input.payload,
        { projectId: input.projectId, epoch: token, onInvalidated: invalidate });
      if (!token.isCurrent() || scope !== currentScope.current) throw aborted();
      const project = knownRuns.current[input.projectId] ??= {};
      project[run.sessionId] = [...new Set([...(project[run.sessionId] ?? []), run.id])];
      setComparison(undefined); focusReport(false); setEvidenceIds([]); setRetry(undefined); setPending(undefined); setTab("当前成果"); latest.current.onStarted();
    } catch (error) {
      if (!token.isCurrent() || scope !== currentScope.current || isAgentAbortError(error)) return;
      if (error instanceof AgentApiError && (error.status === 0 || error.status >= 500 && error.code !== "stage_executor_unavailable")) {
        // Keep only the original CAS and idempotency tuple. The server gates
        // the explicit retry again, even for a previously accepted request.
        invalidate({ reason: "not_found" }); setRetry(input); return;
      }
      if (error instanceof AgentApiError && error.status === 409 && error.code === "version_conflict"
        && pending && pending.session === latest.current.sessionId && pending.draft === latest.current.draft) {
        setComparison({ scope, session: input.sessionId, lines: previewScope(pending.preview) });
      }
      if (retry) {
        setError(skillRunErrorMessage(error));
        if (error instanceof AgentApiError && error.code === "version_conflict") setRetry(undefined);
      } else throw error;
    } finally { if (token.isCurrent() && scope === currentScope.current) { busy.current = false; setPreparing(false); } }
  }
  const manifestCard = retry && retry.projectId === projectId && retry.sessionId === sessionId ? <section aria-label="材料确认清单">
    <p role="alert">确认结果尚未返回，请检查网络。重试仅核对并提交原确认，不重复建任务。</p>
    <button type="button" disabled={preparing || !options.canWrite} onClick={() => void start(retry)}>重试原确认</button>
  </section> : repair && repair.scope === scope && repair.session === sessionId ? <section role="alert" className="wb-nature-confirmation">
    <p>该文件目前仅绑定在当前对话，是否加入当前项目并重新检查？</p>
    <strong>{repair.references.find(ref => ref.fileId === repair.fileId)?.label}</strong>
    <button type="button" disabled={preparing || !options.canWrite} onClick={() => void prepare(repair.skill, repair.query, repair.references, repair.excludedFileIds, repair.fileId)}>加入本项目并重新检查</button>
    <button type="button" onClick={() => { setRepair(undefined); options.onRemoveFile(repair.fileId); }}>移除此文件</button>
  </section> : pending && pending.scope === scope && pending.session === sessionId && pending.preview.view.projectId === projectId && <div className="wb-nature-confirmation">
    <WorkbenchMaterialManifestCard skill={NATURE_SKILLS[pending.skill].label} evidence={visible.evidence} previous={previous} preview={pending.preview} view={pending.preview.view} disabled={!options.canWrite || !available}
      feeSummary="按阶段实际用量扣减账号配额，继续时只执行未完成阶段。"
      onRebuild={() => prepare(pending.skill, pending.query, pending.references, pending.excludedFileIds)} onConfirm={async manifest => {
        await start({ sessionId: manifest.sessionId, projectId: manifest.projectId, manifestId: manifest.id,
          payload: { skillKey: pending.skill, workflowVersion: "v1", expectedDigest: pending.preview.scopeDigest,
            expectedRevision: pending.preview.revision, confirmExplicit: true, requestKey: pending.requestKey } });
      }} />
    <button type="button" disabled={preparing} onClick={() => { setComparison(undefined); setPending(undefined); setError(""); }}>取消材料确认</button>
    <small>仅取消本次分析，已存入项目的资料保留</small>
  </div>;
  const showReport = useCallback(() => { focusReport(true); setTab("当前成果"); }, []);
  return { prepare, reset, forgetProject, evidenceCounts, panelProps, manifestCard: manifestCard || (previous && <ScopeComparison previous={previous} />), preparing,
    notice: error, showReport, showHistory: () => { focusReport(true); panelProps.onTabChange?.("项目资料"); } };
}

function ResearchEvidenceForm({ disabled, onAdd }: { disabled: boolean; onAdd: (input: AddProjectEvidence) => Promise<void> }) {
  const [sourceKey, setSource] = useState(""), [revision, setRevision] = useState(""), [page, setPage] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  return <details className="wb-evidence-add"><summary>加入项目证据</summary><form onSubmit={event => {
    event.preventDefault(); if (busy || disabled) return; setBusy(true); setError("");
    void onAdd({ sourceKey: sourceKey.trim(), pinnedRevision: revision.trim(), locator: { page: page ? Number(page) : null,
      section: null, locationId: null, parseVersion: sourceKey.startsWith("local_file:") ? revision.trim() : null } })
      .then(() => { setSource(""); setRevision(""); setPage(""); }).catch(() => setError("加入未完成，请检查来源、版本及访问权限后重试。"))
      .finally(() => setBusy(false));
  }}><label>来源标识<input required value={sourceKey} placeholder="arxiv:… / daily:… / local_file:…" onChange={event => setSource(event.target.value)} /></label>
    <label>固定版本<input required value={revision} onChange={event => setRevision(event.target.value)} /></label>
    <label>原文页码（可选）<input type="number" min="1" step="1" value={page} onChange={event => setPage(event.target.value)} /></label>
    <button type="submit" disabled={disabled || busy}>加入证据</button>{error && <p role="alert">{error}</p>}</form></details>;
}
