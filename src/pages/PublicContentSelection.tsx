import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { codePointOffsetToUtf16Offset } from "./WorkbenchReportSelection";
import { useWorkbenchSession } from "./WorkbenchSession";
import { workbenchLoginEntry } from "./workbench-api";
import { WorkbenchNotesApi } from "./workbench-notes-api";
import { capturePublicSelection, publicSelectionPath, resolvePublicSelection, sourceIdentity,
  type PublicProjection, type PublicSelection, type PublicSource, type PublicTarget } from "./public-content-source";
import "./public-content-selection.css";

/** Never mutate React's DOM with mark wrappers. Use a browser Range for replay. */
export function revealPublicSelection(container: HTMLElement, selected: PublicSelection, blocks?: PublicProjection): boolean {
  const block = [...container.querySelectorAll<HTMLElement>("[data-report-pointer]")]
    .find(node => node.dataset.reportPointer === selected.blockPointer);
  if (!block) return false;
  const nodes: Text[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 1 && (node as Element).getAttribute("data-selection-ignore") === "true") return;
    if (node.nodeType === 3) nodes.push(node as Text);
    else node.childNodes.forEach(walk);
  };
  walk(block);
  const text = nodes.map(n => n.data).join("");
  if (blocks && text !== blocks.get(selected.blockPointer)) return false;
  const start = codePointOffsetToUtf16Offset(text, selected.start), end = codePointOffsetToUtf16Offset(text, selected.end);
  if (text.slice(start, end) !== selected.highlightText) return false;
  const range = container.ownerDocument.createRange();
  let offset = 0, started = false, ended = false;
  for (const node of nodes) {
    if (!started && start < offset + node.length) { range.setStart(node, start - offset); started = true; }
    if (!ended && end <= offset + node.length) { range.setEnd(node, end - offset); ended = true; break; }
    offset += node.length;
  }
  if (!started || !ended) return false;
  for (let node: HTMLElement | null = block; node; node = node.parentElement) {
    if (node.tagName === "DETAILS") (node as HTMLDetailsElement).open = true;
  }
  block.scrollIntoView?.({ block: "center" });
  const selection = container.ownerDocument.defaultView?.getSelection();
  selection?.removeAllRanges(); selection?.addRange(range);
  return true;
}

export interface PublicContentSelectionProps {
  source: PublicSource; blocks: PublicProjection; children: ReactNode;
  /** Internal extension points for the three feature groups; never persisted here. */
  onSelectionChange?: (selection: PublicSelection | null) => void;
  onVerifiedSelection?: (selection: PublicSelection) => void;
}

export default function PublicContentSelection({ source, blocks, children, onSelectionChange, onVerifiedSelection }: PublicContentSelectionProps) {
  const identity = sourceIdentity(source);
  const [query] = useSearchParams();
  const anchor = query.get("selection");
  const root = useRef<HTMLDivElement>(null);
  const state = useWorkbenchSession();
  const api = useMemo(() => state ? new WorkbenchNotesApi(state.api) : null, [state?.api]);
  const [selected, setSelected] = useState<PublicSelection | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [railWidth, setRailWidth] = useState<number | null>(null);
  const [compactExpanded, setCompactExpanded] = useState(false);
  const panelId = useId();
  const compactTrigger = useRef<HTMLButtonElement>(null);
  const quote = useRef<HTMLQuoteElement>(null);
  const [fadingContent, setFadingContent] = useState<{
    selection: PublicSelection | null; message: string; busy: boolean;
  } | null>(null);
  const generation = useRef(0);
  const callbacks = useRef({ onSelectionChange, onVerifiedSelection });
  callbacks.current = { onSelectionChange, onVerifiedSelection };
  const workbenchEnabled = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const previewOnly = !workbenchEnabled && import.meta.env.VITE_PUBLIC_SELECTION_PREVIEW === "true";
  const enabled = workbenchEnabled || previewOnly;
  const active = selected?.target.dailyReportId === identity ? selected : null;
  const toolsOpen = enabled && Boolean(active || message);
  const panelOpen = toolsOpen && (railWidth !== null || compactExpanded);
  const toolsContent = toolsOpen ? { selection: active, message, busy } : fadingContent;
  useEffect(() => {
    if (compactExpanded && railWidth === null && toolsOpen) quote.current?.focus({ preventScroll: true });
  }, [compactExpanded, railWidth, toolsOpen]);
  // Measure existing whitespace; the toolbar must never take width from the report.
  useEffect(() => {
    if (!enabled || !root.current) return;
    const container = root.current;
    const measure = () => {
      const rect = container.getBoundingClientRect();
      const viewport = document.documentElement.clientWidth || window.innerWidth;
      const available = Math.floor(viewport - rect.right - 24);
      setRailWidth(rect.width > 0 && available >= 144 ? Math.min(224, available) : null);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(container);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [enabled, identity]);
  // Retain the last frame while fading out; version/session resets clear it immediately.
  useEffect(() => {
    if (toolsOpen) { setFadingContent({ selection: active, message, busy }); return; }
    const timer = window.setTimeout(() => setFadingContent(null), 180);
    return () => window.clearTimeout(timer);
  }, [toolsOpen, active, message, busy]);
  const resetSelection = useCallback(() => {
    generation.current++; api?.cancelPending(); setSelected(null); setMessage(""); setBusy(false);
    setCompactExpanded(false);
    callbacks.current.onSelectionChange?.(null);
  }, [api]);
  useLayoutEffect(() => {
    const clear = () => {
      resetSelection();
      setFadingContent(null);
      const reader = root.current;
      const selection = reader?.ownerDocument.getSelection();
      if (reader && selection && reader.contains(selection.anchorNode) && reader.contains(selection.focusNode)) {
        selection.removeAllRanges();
      }
    };
    // Invalidate requests before a new location can be shown, even within the same report version.
    clear();
    const unsubscribe = state?.onClearMemory?.(clear);
    const token = generation.current;
    const frame = enabled && anchor !== null && root.current ? requestAnimationFrame(() => {
      if (token !== generation.current) return;
      try {
        const restored = resolvePublicSelection(source, blocks, { dailyReportId: identity, anchor });
        if (!root.current || !revealPublicSelection(root.current, restored, blocks)) throw new Error("原文暂不可见，请清除筛选或展开正文后重试");
        setSelected(restored); setMessage("已定位到该版本的原文");
        callbacks.current.onSelectionChange?.(restored);
      } catch (error) { setMessage(error instanceof Error ? error.message : "无法定位原文"); }
    }) : null;
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      unsubscribe?.();
      generation.current++;
      api?.cancelPending();
    };
  }, [identity, anchor, blocks, enabled, api, resetSelection, state?.onClearMemory]);

  function collapse() {
    setCompactExpanded(false);
    compactTrigger.current?.focus({ preventScroll: true });
  }

  function capture() {
    if (!enabled || !root.current) return;
    generation.current++; api?.cancelPending(); setBusy(false);
    setCompactExpanded(false);
    try {
      const next = capturePublicSelection(root.current, source, blocks);
      setSelected(next); callbacks.current.onSelectionChange?.(next);
      const selection = window.getSelection();
      setMessage(!next && selection && !selection.isCollapsed && root.current.contains(selection.anchorNode)
        ? "请在同一段支持选取的正文中选择文字" : "");
    } catch (error) { setSelected(null); callbacks.current.onSelectionChange?.(null); setMessage((error as Error).message); }
  }
  async function verify() {
    if (!workbenchEnabled) return;
    if (!active || !api || !state?.session) { setMessage("请先登录工作台再核验原文"); return; }
    const token = ++generation.current;
    setBusy(true); setMessage("");
    try {
      const result = await api.resolvePublicSource(active.target);
      if (token !== generation.current) return;
      const checked = resolvePublicSelection(source, blocks, result.target, result.highlightText);
      if (checked.highlightText !== active.highlightText) throw new Error("服务端原文与选区不一致");
      setMessage("原文及固定版本核验通过"); callbacks.current.onVerifiedSelection?.(checked);
    } catch { if (token === generation.current) setMessage("原文核验失败，请检查登录状态、版本或稍后重试"); }
    finally { if (token === generation.current) setBusy(false); }
  }
  async function copy(target: PublicTarget) {
    const token = generation.current;
    try {
      const url = new URL(window.location.href);
      url.hash = publicSelectionPath(target); url.search = "";
      await navigator.clipboard.writeText(url.href);
      if (token === generation.current) setMessage("原文定位链接已复制");
    } catch { if (token === generation.current) setMessage("复制失败，请允许剪贴板访问后重试"); }
  }
  const login = workbenchLoginEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
  const mirrorHref = login ? `${new URL(login).origin}/#/${source.kind === "daily" ? "reports" : "topics"}/${source.id}?version=${source.version}${source.kind === "topic" ? "&view=report" : ""}` : undefined;
  return <div className={`public-content-selection${enabled ? " public-content-selection--enabled" : ""}`} ref={root} onPointerUp={event => {
    if (!(event.target as Element).closest('[data-selection-ignore="true"]')) capture();
  }} onKeyUp={event => {
    if (event.key === "Escape") {
      if (railWidth === null && compactExpanded) collapse();
      else resetSelection();
    }
    else if (event.shiftKey && event.key.startsWith("Arrow")) capture();
  }}>
    {!enabled && mirrorHref && <p data-selection-ignore="true"><a href={mirrorHref}>去工作台选取原文</a></p>}
    <div className="public-selection-body">{children}</div>
    {enabled && <div className="public-selection-rail" data-present={Boolean(toolsContent)}
      data-selection-ignore="true" data-placement={railWidth === null ? "compact" : "right"}
      style={railWidth === null ? undefined : { width: railWidth }}>
      {railWidth === null && toolsOpen && <button className="public-selection-trigger" ref={compactTrigger}
        type="button" aria-label="展开选文面板" aria-expanded={compactExpanded} aria-controls={panelId}
        onClick={() => compactExpanded ? collapse() : setCompactExpanded(true)}>选文</button>}
      <aside id={panelId} className="public-selection-tools" aria-label="原文选取" data-selection-ignore="true"
        data-open={panelOpen} aria-hidden={!panelOpen} inert={!panelOpen}>
        {toolsContent?.selection && <blockquote ref={quote} tabIndex={0} aria-label="选取的原文">
          {toolsContent.selection.highlightText}
        </blockquote>}
        <div className="public-selection-footer">
          <div className="public-selection-actions" role="group" aria-label="选文操作">
            {toolsContent?.selection && <>
              <button type="button" disabled={previewOnly || !panelOpen || busy} onClick={() => void verify()}>核验原文</button>
              <button type="button" aria-label="复制原文定位链接" disabled={!panelOpen} onClick={() => active && void copy(active.target)}>复制定位</button>
            </>}
            {railWidth === null && <button type="button" disabled={!panelOpen} onClick={collapse}>收起</button>}
            <button type="button" disabled={!panelOpen} onClick={resetSelection}>取消</button>
          </div>
          {previewOnly && <p>选文预览：可复制定位链接；后台核验与保存暂不可用。</p>}
          <p role="status">{toolsContent?.busy ? "正在核验原文…" : toolsContent?.message}</p>
        </div>
      </aside>
    </div>}
  </div>;
}
