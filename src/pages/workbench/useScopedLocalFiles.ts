import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWorkbenchLocalFiles, type FileTransfer } from "../useWorkbenchLocalFiles";
import { localFileError, type WorkbenchLocalFilesApi } from "../workbench-local-files-api";
import type { LocalFileUploadTarget } from "../workbench-local-files-types";

// Reuse the catalog reader. The workspace owns a separate, revocable upload queue:
// closing a dialog may leave a retry in the composer, crossing a scope never may.
export function useScopedLocalFiles(api: WorkbenchLocalFilesApi, projectId: string | null, sessionId: string | null,
  authzEpoch: string, available: boolean, canWrite: () => boolean, contextCurrent: () => boolean) {
  const { files, error, refresh } = useWorkbenchLocalFiles(api, sessionId, available);
  const writable = available && canWrite();
  const scope = useMemo(() => ({ projectId, sessionId, authzEpoch }), [api, projectId, sessionId, authzEpoch, writable]);
  const owner = useRef<typeof scope | null>(null);
  const controllers = useRef(new Map<string, AbortController>());
  const [queue, setQueue] = useState<(FileTransfer & { owner: typeof scope })[]>([]);

  const abortTransfers = useCallback(() => {
    owner.current = null;
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
  }, []);
  const resetTransfers = useCallback(() => {
    abortTransfers();
    setQueue([]);
  }, [abortTransfers]);
  useLayoutEffect(() => {
    owner.current = scope;
    setQueue([]);
    return abortTransfers;
  }, [scope, abortTransfers]);

  function matches(target: LocalFileUploadTarget) {
    return target.sessionId ? target.sessionId === scope.sessionId : !!target.studyId && target.studyId === scope.projectId;
  }
  const transfers = queue.filter(item => writable && item.owner === scope && matches(item.target));
  const allowed = (target: LocalFileUploadTarget) =>
    owner.current === scope && writable && canWrite() && contextCurrent() && matches(target);

  async function send(item: FileTransfer) {
    if (!allowed(item.target) || controllers.current.has(item.id)) return;
    const controller = new AbortController();
    controllers.current.set(item.id, controller);
    const update = (patch: Partial<FileTransfer>) => {
      if (controller.signal.aborted || !allowed(item.target)) return;
      setQueue(rows => rows.map(row => row.id === item.id ? { ...row, ...patch } : row));
    };
    update({ state: "uploading", error: undefined, loaded: 0 });
    try {
      const result = await api.upload(item.file, item.target, item.key, (loaded, total) => update({ loaded, total }), controller.signal);
      if (controller.signal.aborted || !allowed(item.target)) return;
      update({ state: "uploaded", record: result.file, loaded: item.file.size, total: item.file.size });
      refresh();
    } catch (cause) {
      update({ state: "failed", error: localFileError(cause) });
    } finally {
      controllers.current.delete(item.id);
    }
  }

  async function upload(selected: readonly File[], target: LocalFileUploadTarget, batchId: string, valid: () => boolean) {
    for (const file of selected) {
      if (!valid() || !allowed(target)) return;
      const item = { id: crypto.randomUUID(), key: crypto.randomUUID(), owner: scope, file, target,
        batchId, state: "uploading" as const, loaded: 0, total: file.size };
      setQueue(rows => [...rows, item]);
      await send(item);
      if (!valid() || !allowed(target)) return;
    }
  }
  function retryTransfer(item: FileTransfer) {
    const failed = transfers.find(row => row === item && row.state === "failed");
    if (failed && allowed(failed.target)) return send(failed);
  }
  const clearCompletedTransfers = useCallback(() => {
    setQueue(rows => rows.some(row => row.state === "uploaded") ? rows.filter(row => row.state !== "uploaded") : rows);
  }, []);
  return { files, error, refresh, transfers, upload, retryTransfer, clearCompletedTransfers, resetTransfers,
    dismissTransfer: (id: string) => setQueue(rows => rows.filter(row => row.id !== id)),
    uploading: transfers.some(row => row.state === "uploading") };
}
