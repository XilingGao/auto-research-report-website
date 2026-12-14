import WorkbenchAgentDialog from "./WorkbenchAgentDialog";
import WorkbenchAgentProjectSettings from "./WorkbenchAgentProjectSettings";
import type { AgentWorkspaceState } from "./workbench-agent-state";
import type { AgentSession, ProjectKnowledgeSettings } from "./workbench-agent-contracts";
import type { Session } from "./workbench-api";
import type { useWorkbenchFileDialogs } from "./workbench/useWorkbenchFileDialogs";

export function WorkbenchMaterialsMenu({ state, session, available, disabled, projectSettings, updateSettings, setMovingSession, dialogs }: {
  state: AgentWorkspaceState;
  session: Session;
  available: boolean;
  disabled: boolean;
  projectSettings: ProjectKnowledgeSettings;
  updateSettings: (patch: Partial<ProjectKnowledgeSettings>) => Promise<void>;
  setMovingSession: (session: AgentSession | null) => void;
  dialogs: ReturnType<typeof useWorkbenchFileDialogs>;
}) {
  const { sourcesOpen, setSourcesOpen, openFiles } = dialogs;
  if (!sourcesOpen) return null;
  return <WorkbenchAgentDialog title="可用资料" onClose={() => setSourcesOpen(false)}>
    <h3>本对话</h3>
    <div className="wb-file-actions">
      <button type="button" onClick={() => { setSourcesOpen(false); void openFiles("session"); }}>本地文献与笔记</button>
      <button type="button" onClick={() => { setSourcesOpen(false); void openFiles("manage"); }}>文件管理</button>
    </div>
    <h3>本项目</h3>
    {state.activeProjectId && <button type="button" onClick={() => { setSourcesOpen(false); void openFiles("study"); }}>项目资料页</button>}
    <p className="wb-agent-meta">{state.activeProjectId ? `对 ${state.projects.find(project => project.id === state.activeProjectId)?.name || "当前"} 项目中的所有对话生效` : "未归入项目的对话使用默认资料范围；移入项目后可调整。"}</p>
      {!state.activeProjectId && (state.sessionDetail ? <button type="button" disabled={disabled || !available || session.member.role === "viewer"}
        onClick={() => { setSourcesOpen(false); setMovingSession(state.sessionDetail); }}>移入项目</button>
        : <p>请先建立对话，或关闭此窗口并在新建对话菜单中选择项目。</p>)}
      <WorkbenchAgentProjectSettings settings={projectSettings} memberRole={session.member.role} loading={state.settingsLoading} saving={state.settingsSaving} error={state.settingsError} disabled={!state.activeProjectId || !available} onChange={patch => void updateSettings(patch)} /></WorkbenchAgentDialog>;
}
