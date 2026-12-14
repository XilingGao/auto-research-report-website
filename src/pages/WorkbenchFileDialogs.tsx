import WorkbenchLocalNotesLibrary from "./WorkbenchLocalNotesLibrary";
import WorkbenchLocalFilesPanel from "./WorkbenchLocalFilesPanel";
import WorkbenchLocalFileUploadPanel from "./WorkbenchLocalFileUploadPanel";
import WorkbenchLocalFileStatus from "./WorkbenchLocalFileStatus";
import { FileTransfers } from "./WorkbenchLocalFileUpload";
import WorkbenchLocalFileReader from "./WorkbenchLocalFileReader";
import WorkbenchNoteReferencePicker from "./WorkbenchNoteReferencePicker";
import WorkbenchAgentDialog from "./WorkbenchAgentDialog";
import type { useWorkbenchFileDialogs } from "./workbench/useWorkbenchFileDialogs";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "./workbench-agent-state";
import type { NotesClientLike } from "./workbench-agent-contracts";
import type { useScopedLocalFiles } from "./workbench/useScopedLocalFiles";
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";

type FileProps = {
  dialogs: ReturnType<typeof useWorkbenchFileDialogs>;
  state: AgentWorkspaceState;
  localFiles: ReturnType<typeof useScopedLocalFiles>;
  localFilesApi: WorkbenchLocalFilesApi;
  dispatch: (action: AgentWorkspaceAction) => void;
  setComposerNotice: (notice: string) => void;
};

export function ComposerFiles({ dialogs: { fileUpload, filesChanged }, state, localFiles, localFilesApi, dispatch, setComposerNotice }: FileProps) {
  return <>
          {!fileUpload && <FileTransfers transfers={localFiles.transfers} onRetry={item => void localFiles.retryTransfer(item)} onDismiss={localFiles.dismissTransfer} />}
          {localFiles.error && <p role="alert" className="wb-agent-composer-notice">{localFiles.error}<button type="button" onClick={localFiles.refresh}>重试读取文件</button></p>}
          <div className="wb-composer-files">{localFiles.files.filter(file => file.state === "processing" || file.state === "failed" || state.composer.excludedFileIds?.includes(file.fileId)).map(file => <article key={file.fileId}>
            <strong>{file.filename}</strong><WorkbenchLocalFileStatus file={file} />
            {file.state !== "failed" && <label><input type="checkbox" checked={state.composer.excludedFileIds?.includes(file.fileId) || false} onChange={event => {
              const ids = new Set(state.composer.excludedFileIds); if (event.target.checked) ids.add(file.fileId); else ids.delete(file.fileId);
              dispatch({ type: "COMPOSER", patch: { excludedFileIds: [...ids], references: state.composer.references.filter(ref => !ids.has(ref.fileId || "")) } });
            }} />本轮略过</label>}
            {file.state === "failed" && file.error?.retryable !== false && <button type="button" onClick={() => void localFilesApi.retry(file.fileId).then(filesChanged).catch(() => setComposerNotice("重试处理失败，请从文件管理查看详情。"))}>重试处理</button>}
          </article>)}</div>
  </>;
}

export function WorkbenchFileDialogs({ dialogs, state, localFiles, localFilesApi, dispatch, setComposerNotice,
  floating, rawNotesApi, canWrite, focusComposer, onNotesChanged }: FileProps & {
  floating?: boolean;
  rawNotesApi: NotesClientLike;
  canWrite: () => boolean;
  focusComposer: () => void;
  onNotesChanged: () => void;
}) {
  const { filesMode, setFilesMode, fileListOpened, setFileListOpened, fileUpload, fileReader, setFileReader,
    readingFile, filesRevision, returnFromUpload, uploadTargetReady, uploadScope, uploadFiles, uploadsChanged,
    referenceUploadedFile, openManagedFile, selectLocalFileReference, filesChanged, openFileUpload } = dialogs;
  return <>
    {(filesMode || fileUpload) && <WorkbenchAgentDialog title={fileUpload ? "上传文献" : readingFile ? "本地文献阅读" : filesMode === "manage" ? "文件管理" : filesMode === "study" ? "项目资料" : "本地文献与引用"} compactHeader={readingFile && !fileUpload} onClose={() => { if (fileUpload) returnFromUpload(); else { setFilesMode(null); setFileReader(undefined); } }}>
      {fileUpload ? <WorkbenchLocalFileUploadPanel batchId={fileUpload.batchId} api={localFilesApi} target={fileUpload.target}
        targetLabel={fileUpload.target.studyId ? `项目 · ${state.projects.find(project => project.id === fileUpload.target.studyId)?.name || "当前项目"}` : `对话 · ${state.sessions.find(item => item.sessionId === fileUpload.target.sessionId)?.title || "当前对话"}`}
        targetOptions={state.activeProjectId ? [{ scope: "session", label: `仅此对话 · ${state.sessionDetail?.title || "当前新对话"}` }, { scope: "study", label: `本项目的对话可用 · ${state.projects.find(project => project.id === state.activeProjectId)?.name || "当前项目"}` }] : undefined}
        onTargetChange={scope => void openFileUpload(fileUpload.returnMode, scope)} canWrite={canWrite()} transfers={localFiles.transfers.filter(item => item.batchId === fileUpload.batchId)}
        returnLabel={fileUpload.returnMode === "manage" ? "返回文件管理" : fileUpload.returnMode === "study" ? "返回项目资料" : fileUpload.returnMode === "session" ? "返回本地文献" : undefined}
        referenceContext={state.activeSessionId && uploadTargetReady("session") ? { sessionId: state.activeSessionId, studyId: state.activeProjectId } : undefined}
        onReady={dialogs.uploadReady} onChoose={dialogs.chooseUpload}
        selectedIds={state.composer.references.flatMap(ref => ref.fileId && !ref.locationId ? [ref.fileId] : [])}
        onReference={referenceUploadedFile}
        onReturn={returnFromUpload} onUpload={uploadFiles} onRetry={item => void localFiles.retryTransfer(item)} onDismiss={localFiles.dismissTransfer} onChanged={uploadsChanged} />
      : <>
        {fileReader && <div hidden={!readingFile} className="wb-file-reader-view"><WorkbenchLocalFileReader key={fileReader.fileId} api={localFilesApi} notesApi={rawNotesApi} fileId={fileReader.fileId} context={fileReader.context} anchor={fileReader.anchor} backLabel={fileReader.fromAnswer ? "返回回答" : filesMode === "manage" ? "文件管理" : "返回选材"} active={readingFile} canWrite={canWrite()}
          onSelectSegment={floating ? undefined : (segment, filename) => {
            setFilesMode(null); setFileReader(undefined);
            if (!state.activeProjectId) { setComposerNotice("请先在左侧选择或新建所属项目"); return; }
            if (state.composer.excludedFileIds?.includes(segment.fileId)) { setComposerNotice("该文件已选择本轮略过，请先取消略过。"); return; }
            const { fileId, parseVersion, locationId, location } = segment;
            const page = location?.kind === "pdf" ? location.page : undefined;
            dispatch({ type: "ADD_REFERENCE", reference: {
              id: JSON.stringify([fileId, parseVersion, locationId]), kind: "local_file", fileId, parseVersion, locationId, page,
              label: `${filename} · ${page ? `第 ${page} 页 · ` : ""}${locationId}`,
            } });
            dispatch({ type: "COMPOSER", patch: { selectedSkill: state.composer.selectedSkill ?? "paper_reading" } });
            setComposerNotice("已选入原文段落，请核对问题后发送。"); focusComposer();
          }}
          onBack={() => { if (fileReader.fromAnswer) { setFilesMode(null); setFileReader(undefined); } else { setFileListOpened(true); setFileReader(previous => previous && { ...previous, visible: false }); } }}
          onChanged={onNotesChanged} /></div>}
        <div hidden={readingFile}>{fileListOpened && <>
        <WorkbenchLocalFilesPanel key={filesMode} api={localFilesApi} context={filesMode === "manage" ? { manage: true } : filesMode === "study" && state.activeProjectId ? { studyId: state.activeProjectId } : { sessionId: state.activeSessionId! }}
          projects={state.projects} sessions={state.sessions} canWrite={canWrite()} onChanged={filesChanged} onOpen={openManagedFile} onUpload={() => void openFileUpload(filesMode)} uploadDisabled={!uploadTargetReady(uploadScope(filesMode))}
          selectedIds={state.composer.references.flatMap(ref => ref.fileId ? [ref.fileId] : [])} onSelect={selectLocalFileReference} selectionScope={{ sessionId: state.activeSessionId, studyId: state.activeProjectId }} />
          {filesMode === "manage" && <WorkbenchLocalNotesLibrary key={filesRevision} api={rawNotesApi} onOpen={(anchor, sessionId) => setFileReader({ fileId: anchor.fileId, anchor, context: { sessionId } })} />}
          {filesMode === "session" && state.activeSessionId && <WorkbenchNoteReferencePicker notesApi={rawNotesApi} sessionId={state.activeSessionId} projectId={state.activeProjectId || undefined} onSelect={reference => { dispatch({ type: "ADD_REFERENCE", reference }); setFilesMode(null); focusComposer(); }} />}
        </>}
        </div>
      </>}
    </WorkbenchAgentDialog>}
  </>;
}
