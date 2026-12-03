import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { codePointOffsetToUtf16Offset } from "./WorkbenchReportSelection";
import { useWorkbenchSession } from "./WorkbenchSession";
import { AgentApiError } from "./workbench-agent-contracts";
import { workbenchLoginEntry } from "./workbench-api";
import { WorkbenchNotesApi } from "./workbench-notes-api";
import { capturePublicSelection, publicSelectionPath, resolvePublicSelection, sourceIdentity,
  type PublicProjection, type PublicSelection, type PublicSource, type PublicTarget } from "./public-content-source";
import "./public-content-selection.css";

const LOCATED_MESSAGE = "已定位到该版本的原文";
const VERIFY_TIMEOUT_MS = 15_000;

function isSelectionControl(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return Boolean(element?.closest('[data-selection-ignore="true"], input, textarea, select, [contenteditable]'));
}

function findTextBlock(container: HTMLElement, pointer: string) {
  return [...container.querySelectorAll<HTMLElement>("[data-report-pointer]")]
    .find(node => node.dataset.reportPointer === pointer);
}

function selectionIn(container: HTMLElement) {
  const selection = container.ownerDocument.getSelection();
  return selection && container.contains(selection.anchorNode) && container.contains(selection.focusNode)
    ? selection : null;
}

function verificationFailureMessage(error: unknown) {
  if (error instanceof AgentApiError) {
    if (error.authLost) return "登录已失效，请重新登录后核验。";
    if (error.status === 403) return "当前账号没有原文核验权限。";
    if (error.status === 404) return "该报告版本暂不可用，请检查原文链接。";
    if (error.status === 422) return "无法核验此选区，请重新选取原文。";
    if (error.status === 429) return "核验请求过于频繁，请稍后重试。";
    if (error.status === 0 || error.status >= 500) return "核验服务暂时不可用，请稍后重试。";
    if (error.code === "invalid_response") return "核验服务返回的原文信息有误，请稍后重试。";
  }
  return "核验结果与当前选区不一致，请重新选取原文。";
}

function publicSelectionRange(block: HTMLElement, selected: PublicSelection, blocks?: PublicProjection): Range | null {
  const nodes: Text[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 1 && (node as Element).getAttribute("data-selection-ignore") === "true") return;
    if (node.nodeType === 3) nodes.push(node as Text);
    else node.childNodes.forEach(walk);
  };
  walk(block);
  const text = nodes.map(n => n.data).join("");
  if (blocks && text !== blocks.get(selected.blockPointer)) return null;
  const start = codePointOffsetToUtf16Offset(text, selected.start), end = codePointOffsetToUtf16Offset(text, selected.end);
  if (text.slice(start, end) !== selected.highlightText) return null;
  const range = block.ownerDocument.createRange();
  let offset = 0, started = false, ended = false;
  for (const node of nodes) {
    if (!started && start < offset + node.length) { range.setStart(node, start - offset); started = true; }
    if (!ended && end <= offset + node.length) { range.setEnd(node, end - offset); ended = true; break; }
    offset += node.length;
  }
  return started && ended ? range : null;
}

/** Never mutate React's DOM with mark wrappers. Use a browser Range for replay. */
export function revealPublicSelection(container: HTMLElement, selected: PublicSelection, blocks?: PublicProjection): boolean {
  const block = findTextBlock(container, selected.blockPointer);
  const selection = container.ownerDocument.getSelection();
  if (!block || block.closest("[hidden]") || !selection) return false;
  const range = publicSelectionRange(block, selected, blocks);
  if (!range) return false;
  for (let node: HTMLElement | null = block; node; node = node.parentElement) {
    if (node.tagName === "DETAILS") (node as HTMLDetailsElement).open = true;
  }
  block.scrollIntoView?.({ block: "center" });
  selection.removeAllRanges(); selection.addRange(range);
  return true;
}

function paintRestoredSelection(range: Range, selection: Selection): () => void {
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") {
    selection.removeAllRanges();
    selection.addRange(range);
    return () => { if (selection.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges(); };
  }
  // A native Selection can scroll to the range even without scrollIntoView in WebKit.
  const name = "workbench-public-selection";
  const highlights = CSS.highlights;
  const highlight = highlights.get(name) ?? new Highlight();
  highlight.add(range);
  highlights.set(name, highlight);
  return () => {
    highlight.delete(range);
    if (!highlight.size && highlights.get(name) === highlight) highlights.delete(name);
  };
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
  const body = useRef<HTMLDivElement>(null);
  const readerPointer = useRef<number | null>(null);
  const state = useWorkbenchSession();
  const api = useMemo(() => state ? new WorkbenchNotesApi(state.api) : null, [state?.api]);
  const [selected, setSelected] = useState<PublicSelection | null>(null);
  const [message, setMessage] = useState("");
  const [copyMessage, setCopyMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [railWidth, setRailWidth] = useState<number | null>(null);
  const [compactExpanded, setCompactExpanded] = useState(false);
  const panelId = useId();
  const compactTrigger = useRef<HTMLButtonElement>(null);
  const tools = useRef<HTMLElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const quote = useRef<HTMLQuoteElement>(null);
  const [compactStyle, setCompactStyle] = useState<CSSProperties>();
  const [originalHidden, setOriginalHidden] = useState(false);
  const [locationUnavailable, setLocationUnavailable] = useState(false);
  const locationRetry = useRef<{ schedule: () => void; cancel: () => void } | null>(null);
  const [fadingContent, setFadingContent] = useState<{
    selection: PublicSelection | null; message: string; copyMessage: string; busy: boolean;
  } | null>(null);
  const generation = useRef(0);
  const copyAttempt = useRef(0);
  const callbacks = useRef({ onSelectionChange, onVerifiedSelection });
  callbacks.current = { onSelectionChange, onVerifiedSelection };
  const workbenchEnabled = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const previewOnly = !workbenchEnabled && import.meta.env.VITE_PUBLIC_SELECTION_PREVIEW === "true";
  const enabled = workbenchEnabled || previewOnly;
  const active = selected?.target.dailyReportId === identity ? selected : null;
  const toolsOpen = enabled && Boolean(active || message);
  const panelOpen = toolsOpen && (railWidth !== null || compactExpanded);
  const toolsContent = toolsOpen ? { selection: active, message, copyMessage, busy } : fadingContent;
  useLayoutEffect(() => {
    if (!active || !body.current) return;
    const content = body.current;
    let previousBlock: HTMLElement | null | undefined;
    let clearHighlight: (() => void) | undefined;
    const check = () => {
      const block = findTextBlock(content, active.blockPointer);
      const visible = block && !block.closest("[hidden], details:not([open])") ? block : null;
      const returned = previousBlock !== undefined && previousBlock !== visible;
      previousBlock = visible;
      setOriginalHidden(!visible);
      if (returned) {
        clearHighlight?.();
        clearHighlight = undefined;
      }
      if (!visible) {
        setMessage(current => current === LOCATED_MESSAGE ? "" : current);
      } else if (returned) {
        const selection = content.ownerDocument.getSelection();
        const range = selection?.isCollapsed ? publicSelectionRange(visible, active, blocks) : null;
        if (selection && range) {
          clearHighlight = paintRestoredSelection(range, selection);
          setMessage(current => current || LOCATED_MESSAGE);
        }
      }
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(content, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "open"] });
    return () => { observer.disconnect(); clearHighlight?.(); };
  }, [active, blocks]);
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
    if (toolsOpen) { setFadingContent({ selection: active, message, copyMessage, busy }); return; }
    const timer = window.setTimeout(() => setFadingContent(null), 180);
    return () => window.clearTimeout(timer);
  }, [toolsOpen, active, message, copyMessage, busy]);
  const cancelLocationRetry = useCallback(() => {
    locationRetry.current?.cancel();
    locationRetry.current = null;
  }, []);
  const resetSelection = useCallback(() => {
    cancelLocationRetry();
    readerPointer.current = null;
    if (root.current) selectionIn(root.current)?.removeAllRanges();
    generation.current++; api?.cancelPending(); setSelected(null); setMessage(""); setCopyMessage(""); setBusy(false);
    setCompactExpanded(false);
    setLocationUnavailable(false);
    callbacks.current.onSelectionChange?.(null);
  }, [api, cancelLocationRetry]);
  useLayoutEffect(() => {
    const clear = () => {
      resetSelection();
      setFadingContent(null);
    };
    // Invalidate requests before a new location can be shown, even within the same report version.
    clear();
    const unsubscribe = state?.onClearMemory?.(clear);
    const token = generation.current;
    const content = body.current;
    if (enabled && anchor !== null && content) {
      try {
        const restored = resolvePublicSelection(source, blocks, { dailyReportId: identity, anchor });
        let frame: number | null = null;
        let observer: MutationObserver | null = null;
        const schedule = () => {
          if (frame !== null || token !== generation.current) return;
          frame = requestAnimationFrame(() => {
            frame = null;
            if (token !== generation.current) return;
            if (revealPublicSelection(content, restored, blocks)) {
              cancelLocationRetry();
              setLocationUnavailable(false);
              setSelected(restored); setMessage(LOCATED_MESSAGE);
              callbacks.current.onSelectionChange?.(restored);
              return;
            }
            setLocationUnavailable(true);
            setMessage("原文暂不可见，请清除筛选或展开正文后重试");
            if (!observer) {
              // Filters can remove an entire block without changing the version or the link.
              observer = new MutationObserver(schedule);
              observer.observe(content, { subtree: true, childList: true, characterData: true,
                attributes: true, attributeFilter: ["hidden", "open"] });
            }
          });
        };
        locationRetry.current = {
          schedule,
          cancel() {
            if (frame !== null) cancelAnimationFrame(frame);
            observer?.disconnect();
          },
        };
        schedule();
      } catch (error) { setMessage(error instanceof Error ? error.message : "无法定位原文"); }
    }
    return () => {
      cancelLocationRetry();
      unsubscribe?.();
      generation.current++;
      api?.cancelPending();
    };
  }, [identity, anchor, blocks, enabled, api, resetSelection, cancelLocationRetry, state?.onClearMemory]);

  const collapse = useCallback(() => {
    setCompactExpanded(false);
    compactTrigger.current?.focus({ preventScroll: true });
  }, []);

  const dismiss = useCallback(() => {
    const reader = root.current;
    const focused = reader?.ownerDocument.activeElement;
    if (tools.current?.contains(focused ?? null) || focused === compactTrigger.current) reader?.focus({ preventScroll: true });
    resetSelection();
  }, [resetSelection]);

  useEffect(() => {
    if (!toolsOpen || !root.current) return;
    const reader = root.current;
    const document = reader.ownerDocument;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('input, textarea, select, [contenteditable], [role="dialog"], [role="alertdialog"], dialog')) return;
        if (!reader.contains(target) && target.closest('a[href], button, summary, [role="button"]')) return;
      }
      event.preventDefault();
      if (event.repeat) return;
      if (railWidth === null && compactExpanded) collapse();
      else dismiss();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [toolsOpen, railWidth, compactExpanded, collapse, dismiss]);

  useLayoutEffect(() => {
    if (railWidth !== null || !panelOpen || !body.current) return;
    const content = body.current;
    const viewport = window.visualViewport;
    let frame = 0;
    const position = () => {
      const viewportTop = viewport?.offsetTop ?? 0;
      const top = Math.max(viewportTop + 12, (compactTrigger.current?.getBoundingClientRect().bottom ?? 0) + 8);
      const bottom = viewportTop + (viewport?.height ?? window.innerHeight) - 12;
      const available = Math.max(0, bottom - top);
      const minimum = Math.min(available, (footer.current?.offsetHeight ?? 0) + 56);
      const selection = selectionIn(content);
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      const rect = range?.getBoundingClientRect?.()
        ?? (active && findTextBlock(content, active.blockPointer)?.getBoundingClientRect());
      // When the selection fills the viewport, keep the actions and a scrollable excerpt reachable.
      const above = rect?.height ? rect.top - top - 8 : 0;
      const below = rect?.height ? bottom - rect.bottom - 8 : available;
      const preferTop = above > below;
      const next: CSSProperties = {
        top: preferTop ? top : "auto",
        bottom: preferTop ? "auto" : window.innerHeight - bottom,
        maxHeight: Math.min(available, Math.max(above, below, minimum)),
      };
      setCompactStyle(current =>
        current && current.top === next.top && current.bottom === next.bottom && current.maxHeight === next.maxHeight
          ? current : next);
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; position(); });
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    if (footer.current) observer?.observe(footer.current);
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
    };
  }, [active, panelOpen, railWidth]);

  const capture = useCallback((nativeChange?: Selection) => {
    if (!enabled || !root.current) return;
    const selection = nativeChange ?? root.current.ownerDocument.getSelection();
    let next: PublicSelection | null = null;
    let feedback = "";
    try {
      next = capturePublicSelection(root.current, source, blocks, selection);
      if (!next && selection && !selection.isCollapsed && root.current.contains(selection.anchorNode)) {
        feedback = "请在同一段支持选取的正文中选择文字";
      }
    } catch (error) { feedback = error instanceof Error ? error.message : "无法读取选区"; }
    // Touch selection handles also fire selectionchange after reveal or pointerup.
    if (nativeChange && next?.target.anchor === active?.target.anchor && next?.highlightText === active?.highlightText
      && (next || feedback === message)) return;
    // Clicking a filter or expanding a section should leave a pending link eligible for replay.
    if (locationRetry.current && !next && !feedback) return;
    cancelLocationRetry();
    setLocationUnavailable(false);
    generation.current++; api?.cancelPending(); setBusy(false);
    setCompactExpanded(false);
    setSelected(next); callbacks.current.onSelectionChange?.(next);
    setMessage(feedback);
    setCopyMessage("");
  }, [active, api, blocks, enabled, message, source, cancelLocationRetry]);

  useEffect(() => {
    if (!enabled || !root.current) return;
    const reader = root.current;
    const document = reader.ownerDocument;
    const remember = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      const target = event.target;
      readerPointer.current = target instanceof Node && body.current?.contains(target) && !isSelectionControl(target)
        ? event.pointerId : null;
    };
    const release = (event: PointerEvent) => {
      if (event.pointerId !== readerPointer.current || event.button !== 0) return;
      readerPointer.current = null;
      // A release on the page gutter cannot bubble through the reader.
      if (event.target instanceof Node && reader.contains(event.target)) return;
      const selection = body.current && selectionIn(body.current);
      if (selection && !selection.isCollapsed) capture(selection);
    };
    const forget = () => { readerPointer.current = null; };
    document.addEventListener("pointerdown", remember, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", forget, true);
    window.addEventListener("blur", forget);
    return () => {
      document.removeEventListener("pointerdown", remember, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", forget, true);
      window.removeEventListener("blur", forget);
    };
  }, [capture, enabled]);

  useEffect(() => {
    const touchCapable = navigator.maxTouchPoints > 0 || window.matchMedia?.("(pointer: coarse)").matches;
    if (!enabled || !body.current || !touchCapable) return;
    const content = body.current;
    let frame = 0;
    const onSelectionChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const selection = selectionIn(content);
        if (selection && !selection.isCollapsed
          && !isSelectionControl(selection.anchorNode) && !isSelectionControl(selection.focusNode)) capture(selection);
      });
    };
    content.ownerDocument.addEventListener("selectionchange", onSelectionChange);
    return () => {
      content.ownerDocument.removeEventListener("selectionchange", onSelectionChange);
      cancelAnimationFrame(frame);
    };
  }, [capture, enabled]);
  async function verify() {
    if (!workbenchEnabled || busy) return;
    if (!active || !api || !state?.session) { setMessage("请先登录工作台再核验原文"); return; }
    const token = generation.current;
    const timeout = new AbortController();
    const timer = window.setTimeout(() => timeout.abort(), VERIFY_TIMEOUT_MS);
    setBusy(true); setMessage("");
    try {
      const result = await api.resolvePublicSource(active.target, timeout.signal);
      if (token !== generation.current) return;
      const checked = resolvePublicSelection(source, blocks, result.target, result.highlightText);
      if (checked.highlightText !== active.highlightText) throw new Error("服务端原文与选区不一致");
      setMessage("原文及固定版本核验通过"); callbacks.current.onVerifiedSelection?.(checked);
    } catch (error) {
      if (token === generation.current) {
        setMessage(timeout.signal.aborted ? "原文核验超时，请稍后重试。" : verificationFailureMessage(error));
      }
    } finally {
      window.clearTimeout(timer);
      if (token === generation.current) setBusy(false);
    }
  }
  async function copy(target: PublicTarget) {
    const token = generation.current;
    const attempt = ++copyAttempt.current;
    setCopyMessage("");
    setMessage(current => current === LOCATED_MESSAGE ? "" : current);
    try {
      const url = new URL(window.location.href);
      url.hash = publicSelectionPath(target); url.search = "";
      await navigator.clipboard.writeText(url.href);
      if (token === generation.current && attempt === copyAttempt.current) setCopyMessage("原文定位链接已复制");
    } catch {
      if (token === generation.current && attempt === copyAttempt.current) setCopyMessage("复制失败，请允许剪贴板访问后重试");
    }
  }
  const login = workbenchLoginEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
  const mirrorHref = login ? `${new URL(login).origin}/#/${source.kind === "daily" ? "reports" : "topics"}/${source.id}?version=${source.version}${source.kind === "topic" ? "&view=report" : ""}` : undefined;
  return <div className={`public-content-selection${enabled ? " public-content-selection--enabled" : ""}`} ref={root}
    tabIndex={enabled ? -1 : undefined} onPointerUp={event => {
    if (!isSelectionControl(event.target)) capture();
  }} onKeyUp={event => {
    if (!isSelectionControl(event.target) && event.shiftKey && event.key.startsWith("Arrow")) capture();
  }}>
    {!enabled && mirrorHref && <p data-selection-ignore="true"><a href={mirrorHref}>去工作台选取原文</a></p>}
    <div className="public-selection-body" ref={body}>{children}</div>
    {enabled && <div className="public-selection-rail" data-present={Boolean(toolsContent)}
      data-selection-ignore="true" data-placement={railWidth === null ? "compact" : "right"}
      style={railWidth === null ? undefined : { width: railWidth }}>
      {railWidth === null && toolsOpen && <button className="public-selection-trigger" ref={compactTrigger}
        type="button" aria-label="展开选文面板" aria-expanded={compactExpanded} aria-controls={panelId}
        onClick={() => compactExpanded ? collapse() : setCompactExpanded(true)}>选文</button>}
      <aside id={panelId} className="public-selection-tools" aria-label="原文选取" data-selection-ignore="true"
        ref={tools} style={railWidth === null ? compactStyle : undefined}
        data-open={panelOpen} aria-hidden={!panelOpen} inert={!panelOpen}>
        {toolsContent?.selection && <blockquote ref={quote} tabIndex={0} aria-label="选取的原文">
          {toolsContent.selection.highlightText}
        </blockquote>}
        <div className="public-selection-footer" ref={footer}>
          <div className="public-selection-actions" role="group" aria-label="选文操作">
            {toolsContent?.selection && <>
              <button type="button" disabled={previewOnly || !panelOpen || busy} onClick={() => void verify()}>核验原文</button>
              <button type="button" aria-label="复制原文定位链接" disabled={!panelOpen} onClick={() => active && void copy(active.target)}>复制定位</button>
            </>}
            {locationUnavailable && <button type="button" disabled={!panelOpen}
              onClick={() => locationRetry.current?.schedule()}>重新定位</button>}
            {railWidth === null && <button type="button" disabled={!panelOpen} onClick={collapse}>收起</button>}
            <button type="button" disabled={!panelOpen} onClick={dismiss}>取消</button>
          </div>
          {previewOnly && <p>选文预览：可复制定位链接；后台核验与保存暂不可用。</p>}
          {active && originalHidden && <p>原文暂不在当前可见正文中。定位链接仍指向此报告版本。</p>}
          <p role="status">{toolsContent?.busy ? "正在核验原文…" : toolsContent?.message}</p>
          {toolsContent?.copyMessage && <p role="status">{toolsContent.copyMessage}</p>}
        </div>
      </aside>
    </div>}
  </div>;
}
