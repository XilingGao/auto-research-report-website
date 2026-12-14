import type { LocalFileAnchor, LocalFileContext, LocalFileRecord, LocalFileUploadTarget } from "../workbench-local-files-types";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AgentApiError, type StructuredReferenceChip } from "../workbench-agent-contracts";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "../workbench-agent-state";
import type { WorkbenchLocalFilesApi } from "../workbench-local-files-api";
import type { useScopedLocalFiles } from "./useScopedLocalFiles";
import { fileReference } from "../WorkbenchLocalFilesPanel";

type FileContext = {
  current: RefObject<AgentWorkspaceState>;
  cleared: RefObject<boolean>;
  writeLock: RefObject<boolean>;
  available: boolean;
  localFilesApi: WorkbenchLocalFilesApi;
  localFiles: ReturnType<typeof useScopedLocalFiles>;
  dispatch: (action: AgentWorkspaceAction) => void;
  perform: (work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  ensureSession: (signal: AbortSignal) => Promise<string>;
  refreshSessionMessages: (id: string) => Promise<void>;
  canWrite: () => boolean;
  contextCurrent: () => boolean;
  focusComposer: () => void;
};

export function useWorkbenchFileDialogs(options: FileContext) {
  const { current, cleared, writeLock, available, localFilesApi, localFiles, dispatch, perform,
    ensureSession, refreshSessionMessages, canWrite, contextCurrent, focusComposer } = options;
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [filesMode, setFilesMode] = useState<"session" | "study" | "manage" | null>(null);
  const [fileListOpened, setFileListOpened] = useState(false);
  const [fileUpload, setFileUpload] = useState<{ target: LocalFileUploadTarget; returnMode: "session" | "study" | "manage" | null; batchId: string }>();
  const [fileReader, setFileReader] = useState<{ fileId: string; context: LocalFileContext; anchor?: LocalFileAnchor; visible?: boolean; fromAnswer?: boolean }>();
  const [filesRevision, setFilesRevision] = useState(0);
  // The upload dialog owns polling while open. Continue unfinished transfers
  // after closing, without scanning or selecting the rest of the catalog.
  const candidates = useRef(new Map<string, AbortController>());
  const clearCandidates = useCallback(() => {
    for (const controller of candidates.current.values()) controller.abort();
    candidates.current.clear();
  }, []);
  useLayoutEffect(() => clearCandidates, [clearCandidates, contextCurrent, available]);

  function chooseUpload(file: LocalFileRecord, checked: boolean) {
    if (!contextCurrent() || !canWrite()) return;
    const { references, excludedFileIds } = current.current.composer;
    if (checked) {
      if (file.state !== "ready" || !file.parseVersion || excludedFileIds?.includes(file.fileId)
        || references.some(ref => ref.fileId === file.fileId)) return;
      dispatch({ type: "ADD_REFERENCE", reference: fileReference(file) });
    } else {
      dispatch({ type: "COMPOSER", patch: { references: references.filter(ref => ref.id !== fileReference(file).id) } });
    }
  }
  function uploadReady(file: LocalFileRecord) {
    if (!contextCurrent() || candidates.current.has(file.fileId)) return;
    candidates.current.set(file.fileId, new AbortController());
    chooseUpload(file, true);
  }
  useEffect(() => {
    if (fileUpload) return;
    for (const transfer of localFiles.transfers) {
      if (transfer.state !== "uploaded" || !transfer.record || candidates.current.has(transfer.record.fileId)) continue;
      const controller = new AbortController();
      const { signal } = controller, { target } = transfer, { fileId } = transfer.record;
      candidates.current.set(fileId, controller);
      let timer: ReturnType<typeof setTimeout>;
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      const follow = async () => {
        if (signal.aborted || !contextCurrent() || !canWrite()) return;
        try {
          const record = await localFilesApi.detail(fileId, target, signal);
          if (signal.aborted || record.fileId !== fileId || !contextCurrent()) return;
          if (record.state === "processing") timer = setTimeout(follow, 2000);
          else chooseUpload(record, true);
        } catch { if (!signal.aborted && contextCurrent()) localFiles.refresh(); }
      };
      void follow();
    }
  }, [fileUpload, localFiles.transfers]);
  useEffect(() => { if (!fileUpload) localFiles.clearCompletedTransfers(); }, [fileUpload, localFiles.transfers, localFiles.clearCompletedTransfers]);

  const activeBatch = useRef(fileUpload);
  useLayoutEffect(() => {
    activeBatch.current = fileUpload;
    return () => { activeBatch.current = undefined; };
  }, [fileUpload]);
  const { resetTransfers } = localFiles;
  const resetDialogs = useCallback(() => {
    activeBatch.current = undefined;
    clearCandidates(); resetTransfers();
    setSourcesOpen(false);
    setFilesMode(null);
    setFileListOpened(false);
    setFileUpload(undefined);
    setFileReader(undefined);
    setFilesRevision(0);
  }, [resetTransfers, clearCandidates]);
  async function openFiles(mode: "session" | "study" | "manage") {
    if (!available || cleared.current) return;
    setFileListOpened(true);
    if (mode === "session" && !current.current.activeSessionId) {
      if (!canWrite()) return;
      await perform(async signal => { await ensureSession(signal); if (signal.aborted || !contextCurrent()) return; setFilesMode(mode); setFileReader(undefined); });
    } else { setFilesMode(mode); setFileReader(undefined); }
  }
  function uploadScope(_returnMode: "session" | "study" | "manage" | null): "session" | "study" {
    const active = current.current;
    return active.activeProjectId ? "study" : "session";
  }
  function uploadTargetReady(scope: "session" | "study") {
    if (!canWrite() || writeLock.current) return false;
    const active = current.current;
    const projectReady = !active.activeProjectId || !active.projectsLoading && !active.projectsError && active.projects.some(project => project.id === active.activeProjectId);
    if (scope === "study") return !!active.activeProjectId && projectReady;
    if (!active.activeSessionId) return !active.sessionLoading && projectReady;
    return !active.sessionLoading && active.sessionDetail?.sessionId === active.activeSessionId && active.sessionDetail.studyId === active.activeProjectId;
  }
  async function openFileUpload(returnMode: "session" | "study" | "manage" | null, scope?: "session" | "study") {
    const targetScope = scope ?? uploadScope(returnMode);
    if (!uploadTargetReady(targetScope)) return;
    const active = current.current;
    const show = (target: LocalFileUploadTarget) => {
      localFiles.clearCompletedTransfers();
      setFilesMode(returnMode); setFileReader(undefined);
      setFileUpload({ target, returnMode, batchId: crypto.randomUUID() });
    };
    if (targetScope === "study") { if (active.activeProjectId) show({ studyId: active.activeProjectId }); }
    else await perform(async signal => { const id = await ensureSession(signal); if (signal.aborted || !contextCurrent()) return; show({ sessionId: id }); });
  }
  function returnFromUpload() {
    setFilesMode(fileUpload?.returnMode ?? null); setFileUpload(undefined);
  }
  function selectLocalFileReference(reference: StructuredReferenceChip) {
    dispatch({ type: "COMPOSER", patch: { excludedFileIds: current.current.composer.excludedFileIds?.filter(id => id !== reference.fileId) } });
    dispatch({ type: "ADD_REFERENCE", reference });
    setFilesMode(null); focusComposer();
  }
  async function referenceUploadedFile(file: LocalFileRecord, signal: AbortSignal) {
    const active = current.current, sessionId = active.activeSessionId;
    if (!sessionId || !uploadTargetReady("session") || !contextCurrent() || signal.aborted) return;
    // Recheck the actual conversation scope; upload ownership alone does not grant use here.
    chooseUpload(file, false);
    let latest: LocalFileRecord;
    try { latest = await localFilesApi.detail(file.fileId, { sessionId }, signal); }
    catch (error) { if (!signal.aborted) chooseUpload(file, false); throw error; }
    if (!contextCurrent() || signal.aborted || !uploadTargetReady("session") || current.current.activeSessionId !== sessionId) return;
    if (latest.fileId !== file.fileId || latest.state !== "ready" || !latest.parseVersion) {
      chooseUpload(file, false);
      throw new AgentApiError("文件尚未入库或已不可用，请核对当前状态。", "file_not_ready", 409);
    }
    setFileUpload(undefined);
    selectLocalFileReference(fileReference(latest));
  }
  const openLocalFile = useCallback((anchor: LocalFileAnchor) => {
    const id = current.current.activeSessionId;
    if (!id || cleared.current) return;
    setFileUpload(undefined); setFilesMode("session"); setFileReader({ fileId: anchor.fileId, anchor, context: { sessionId: id }, fromAnswer: true });
  }, []);
  function uploadsChanged() { localFiles.refresh(); setFilesRevision(value => value + 1); }
  function filesChanged() {
    uploadsChanged();
    if (current.current.activeSessionId) void refreshSessionMessages(current.current.activeSessionId);
  }
  async function uploadFiles(files: File[]) {
    if (!fileUpload) return;
    const { target, batchId } = fileUpload;
    const valid = () => activeBatch.current === fileUpload && contextCurrent() && canWrite()
      && (target.studyId ? target.studyId === current.current.activeProjectId : target.sessionId === current.current.activeSessionId);
    if (!valid()) return;
    await localFiles.upload(files, target, batchId, valid);
    if (valid()) uploadsChanged();
  }
  function openManagedFile(file: LocalFileRecord, context: LocalFileContext) {
    if (context.manage) {
      const active = current.current, id = active.activeSessionId;
      const currentAllowed = id && file.bindings.some(binding => binding.scope === "global" || binding.sessionId === id || binding.studyId && binding.studyId === active.activeProjectId);
      const other = file.bindings.find(binding => binding.sessionId && active.sessions.some(item => item.sessionId === binding.sessionId));
      const sessionId = currentAllowed ? id : other?.sessionId;
      if (sessionId) { setFileReader({ fileId: file.fileId, context: { sessionId } }); return; }
    }
    if (context.studyId) {
      const active = current.current;
      if (active.sessionDetail?.sessionId === active.activeSessionId && active.sessionDetail?.studyId === context.studyId && active.activeSessionId) setFileReader({ fileId: file.fileId, context: { sessionId: active.activeSessionId } });
      else void perform(async signal => { const id = await ensureSession(signal); if (signal.aborted || !contextCurrent()) return; setFileReader({ fileId: file.fileId, context: { sessionId: id } }); });
    } else setFileReader({ fileId: file.fileId, context });
  }
  const readingFile = !!fileReader && fileReader.visible !== false;

  return { resetDialogs, sourcesOpen, setSourcesOpen, openFiles, openLocalFile, openFileUpload, filesChanged,
    filesMode, setFilesMode, fileListOpened, setFileListOpened, fileUpload, fileReader, setFileReader,
    readingFile, filesRevision, returnFromUpload, uploadTargetReady, uploadScope, uploadFiles, uploadsChanged,
    uploadReady, chooseUpload, referenceUploadedFile, openManagedFile, selectLocalFileReference };
}
