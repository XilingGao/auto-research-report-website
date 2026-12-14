import { parseAgentResearchParams, researchPath } from "./workbench-navigation";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "./workbench-agent-state";
import type { Job } from "./workbench-api";
import type { ReportReferenceOption } from "./WorkbenchAgentComposer";
import type { ExampleReport } from "./WorkbenchAgentExamples";
import { reportJobTitle } from "./workbench-report-presentation";
import { useReportDeadline } from "./workbench-retention";

export function useReportReferences(jobs: Job[], state: AgentWorkspaceState) {
  const now = Date.now();
  const onlineJobs = jobs.filter(job => job.studyId === state.activeProjectId && job.status === "complete"
    && !job.reportArchived && !job.reportExpired && job.deleteState !== "complete" && job.deleteState !== "pending" && job.report?.json
    && (!job.userReadableUntil || Date.parse(job.userReadableUntil) > now));
  const nextDeadline = onlineJobs.map(job => job.userReadableUntil).filter((date): date is string => !!date)
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  useReportDeadline(nextDeadline, !!nextDeadline);
  const exampleReports: (ExampleReport & ReportReferenceOption)[] = onlineJobs.map(job => {
    const reportId = job.reportId || job.id;
    // Report versions are opaque backend revisions, independent of job numbers.
    const reportVersion = job.reportVersion || state.reader.knownSections.find(ref => ref.reportId === reportId && ref.reportVersion?.trim())?.reportVersion;
    return { number: job.number, title: reportJobTitle(job), finished: job.completedAt || job.createdAt,
      reference: { id: `report:${reportId}${reportVersion ? `:${reportVersion}` : ""}`, kind: "report", label: job.query || `报告 #${job.number}`, reportId, reportVersion, studyId: job.studyId } };
  });
  const reports: ReportReferenceOption[] = exampleReports.slice();
  exampleReports.sort((a, b) => Date.parse(b.finished) - Date.parse(a.finished) || b.number - a.number);
  return { reports, exampleReports };
}

type Dispatch = (action: AgentWorkspaceAction) => void;
export function useReaderLayout(floating: boolean | undefined, dispatch: Dispatch) {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [defaultReaderOpen, setDefaultReaderOpen] = useState(() => !floating && window.innerWidth >= 1280);
  const readerRef = useRef<HTMLElement>(null);
  const splitRef = useRef<HTMLDivElement>(null), textareaRef = useRef<HTMLTextAreaElement>(null);
  const sidebarRef = useRef<HTMLElement>(null), memoryDrawerRef = useRef<HTMLDivElement>(null), memoryBackdropRef = useRef<HTMLButtonElement>(null);
  const memoryReturnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const resize = () => { setViewportWidth(window.innerWidth); if (window.innerWidth >= 1024) dispatch({ type: "PATCH", patch: { drawerOpen: false } }); };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  return { viewportWidth, defaultReaderOpen, setDefaultReaderOpen, readerRef, splitRef, textareaRef,
    sidebarRef, memoryDrawerRef, memoryBackdropRef, memoryReturnFocusRef };
}

export function useDrawerFocus(layout: ReturnType<typeof useReaderLayout>, state: AgentWorkspaceState,
  readerDrawer: boolean, cleared: RefObject<boolean>, dispatch: Dispatch, closeReader: () => void) {
  const { readerRef, textareaRef, sidebarRef, memoryDrawerRef, memoryReturnFocusRef } = layout;
  useEffect(() => {
    if (!state.memoryDrawerOpen && !state.drawerOpen && !readerDrawer) return;
    const element = state.memoryDrawerOpen ? memoryDrawerRef.current : state.drawerOpen ? sidebarRef.current : readerRef.current;
    if (!element) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const targets = () => [...element.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]')]
      .filter(item => !item.closest("[hidden], [inert]") && getComputedStyle(item).display !== "none"
        && (item.checkVisibility?.({ visibilityProperty: true }) ?? true));
    (targets()[0] || element).focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault();
        if (state.memoryDrawerOpen || state.drawerOpen) dispatch({ type: "PATCH", patch: { memoryDrawerOpen: false, drawerOpen: false } });
        else closeReader();
      }
      if (event.key !== "Tab") return;
      const items = targets(), first = items[0], last = items[items.length - 1];
      if (!first) { event.preventDefault(); element.focus(); }
      else if (event.shiftKey && (document.activeElement === first || !element.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !element.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    element.addEventListener("keydown", keydown);
    return () => {
      element.removeEventListener("keydown", keydown);
      const returnTarget = state.memoryDrawerOpen
        ? [memoryReturnFocusRef.current, readerDrawer ? readerRef.current : textareaRef.current]
          .find(item => item?.isConnected && !item.closest("[inert], [hidden]"))
        : readerDrawer && !state.drawerOpen ? textareaRef.current : previous;
      if (returnTarget?.isConnected && !cleared.current) returnTarget.focus({ preventScroll: true });
    };
  }, [state.memoryDrawerOpen, state.drawerOpen, readerDrawer, dispatch]);
}

export type ReaderPatch = { jobId?: string; tab?: string; sectionId?: string };
export function readerPath(selected: AgentWorkspaceState, search: string, patch: ReaderPatch, close = false) {
    const route = parseAgentResearchParams(search), query = new URLSearchParams();
    if (route.legacyConversationId && !selected.activeSessionId) query.set("conversation", route.legacyConversationId);
    else if (route.legacyStudyId && !selected.activeSessionId) query.set("study", route.legacyStudyId);
    else { if (selected.activeProjectId) query.set("project", selected.activeProjectId); if (selected.activeSessionId) query.set("session", selected.activeSessionId); }
    if (route.overview || !query.size) query.set("view", "reports");
    const jobId = close ? undefined : patch.jobId ?? selected.reader.jobId;
    if (jobId) {
      const changed = patch.jobId && patch.jobId !== selected.reader.jobId;
      query.set("job", jobId); query.set("tab", patch.tab ?? (changed ? "original" : selected.reader.tab));
      const section = patch.sectionId !== undefined ? patch.sectionId : changed ? "" : selected.reader.sectionId;
      if (section) query.set("section", section);
    }
    return researchPath(query.toString());
}
