import { createPortal } from "react-dom";
import type { WorkbenchAgentWorkspaceProps } from "./workbench-workspace-props";
import type { AgentWorkspaceState } from "./workbench-agent-state";

export function selectionPreviewFor(props: WorkbenchAgentWorkspaceProps, state: AgentWorkspaceState) {
  const selectionPreview = props.initialSelection && state.composer.references.some(item => item.id === props.initialSelection?.reference.id)
    ? <details key={props.initialSelection.id} className="wb-agent-selection-preview" open><summary>待提问的选文</summary><blockquote>{props.initialSelection.quote}</blockquote><p className="wb-agent-meta">发送时由服务端核验固定版本。</p></details> : null;
  return props.selectionPreviewContainer === undefined ? selectionPreview
    : props.selectionPreviewContainer && createPortal(selectionPreview, props.selectionPreviewContainer);
}
