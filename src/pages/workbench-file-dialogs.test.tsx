// @vitest-environment jsdom
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import { useScopedLocalFiles } from "./workbench/useScopedLocalFiles";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useWorkbenchFileDialogs } from "./workbench/useWorkbenchFileDialogs";
import { createInitialAgentWorkspaceState } from "./workbench-agent-state";

it("clears open files, private anchors and upload targets and fences late session creation on revocation", async () => {
  const state = createInitialAgentWorkspaceState();
  const controller = new AbortController();
  let resolve!: (id: string) => void;
  const created = new Promise<string>(done => { resolve = done; });
  const options = {
    current: { current: state }, cleared: { current: false }, writeLock: { current: false },
    available: true, canWrite: () => true, contextCurrent: () => !controller.signal.aborted,
    localFiles: { resetTransfers: vi.fn(), clearCompletedTransfers: vi.fn(), transfers: [] },
    ensureSession: () => created, perform: (work: (signal: AbortSignal) => Promise<void>) => work(controller.signal),
  } as unknown as Parameters<typeof useWorkbenchFileDialogs>[0];
  const { result } = renderHook(() => useWorkbenchFileDialogs(options));
  let opening!: Promise<void>;
  act(() => { opening = result.current.openFiles("session"); });
  act(() => {
    result.current.setSourcesOpen(true);
    result.current.setFileReader({ fileId: "private", context: { sessionId: "s1" } });
    result.current.setFilesMode("manage");
  });
  expect(result.current.readingFile).toBe(true);
  act(() => result.current.resetDialogs());
  expect(result.current.fileReader).toBeUndefined();
  state.activeProjectId = "p1";
  state.projects = [{ id: "p1" } as typeof state.projects[number]];
  state.projectsLoading = false;
  await act(async () => { await result.current.openFileUpload("study"); });
  expect(result.current.fileUpload?.target).toEqual({ studyId: "p1" });
  act(() => { controller.abort(); result.current.resetDialogs(); });
  await act(async () => { resolve("late"); await opening; });
  expect(options.localFiles.resetTransfers).toHaveBeenCalledTimes(2);
  expect(result.current).toMatchObject({ sourcesOpen: false, fileListOpened: false, readingFile: false,
    filesMode: null, fileUpload: undefined, fileReader: undefined });
});

it.each(["project", "session", "authz", "read-only"] as const)("rejects retained upload callbacks across a %s boundary", async boundary => {
  const upload = vi.fn<WorkbenchLocalFilesApi["upload"]>().mockRejectedValue(new Error("offline"));
  const api = { upload, list: vi.fn().mockResolvedValue({ files: [] }), quota: vi.fn().mockResolvedValue({}) } as unknown as WorkbenchLocalFilesApi;
  const initialProps = { project: "p1", session: "s1", authz: "1", writable: true };
  const { result, rerender, unmount } = renderHook(({ project, session, authz, writable }) =>
    useScopedLocalFiles(api, project, session, authz, true, () => writable, () => true), { initialProps });
  const file = new File(["test"], "private.txt");
  await act(async () => result.current.upload([file], { sessionId: "s1" }, "batch", () => true));
  const first = result.current.transfers[0];
  expect(first.state).toBe("failed");
  await act(async () => { await result.current.retryTransfer(first); });
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls[1][2]).toBe(first.key);
  const retained = result.current;
  rerender({ ...initialProps, [boundary === "read-only" ? "writable" : boundary]: boundary === "read-only" ? false : "changed" });
  expect(result.current.transfers).toEqual([]);
  rerender(initialProps);
  await act(async () => {
    await retained.retryTransfer(retained.transfers[0]);
    await result.current.retryTransfer(retained.transfers[0]);
    await retained.upload([file], { sessionId: "s1" }, "batch", () => true);
    await result.current.upload([file], { studyId: "p2" }, "batch", () => true);
  });
  expect(result.current.transfers).toEqual([]);
  expect(upload).toHaveBeenCalledTimes(2);
  unmount();
});
