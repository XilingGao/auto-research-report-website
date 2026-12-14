// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkbenchAgentConversation, { type WorkbenchAgentConversationProps } from "./WorkbenchAgentConversation";
import WorkbenchReportOutline from "./WorkbenchReportOutline";
import { type AgentSessionDetail, type AgentSSEEvent, type AgentTurn, type RetrievalTraceHit } from "./workbench-agent-contracts";
import { agentWorkspaceReducer, createInitialAgentWorkspaceState, type AgentWorkspaceState } from "./workbench-agent-state";
import { parseStructuredReport } from "./workbench-report-model";
import * as markdown from "../shell/ResearchAssistantMarkdown";

afterEach(cleanup);
const at = "2026-12-01T08:00:00Z";
const draft = "已流出的部分正文，尚未完成核验。";
const detail: AgentSessionDetail = { sessionId: "s", studyId: "p", title: "测试", memoryMode: "confirm_first", messages: [] };
const receipt: AgentTurn = { turnId: "t", sessionId: "s", state: "running", errorCode: null, retryable: false,
  settlementState: "pending", lastEventId: null, eventsUrl: "/api/agent/turns/t/events", createdAt: at, completedAt: null,
  userMessageId: "u", references: [], referencesUnavailable: false, replayStartSeq: 1, retryInput: null };
function start() {
  let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", projectId: "p", sessionId: "s" });
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail });
  return agentWorkspaceReducer(state, { type: "TURN_START", turn: receipt });
}
function emit(state: AgentWorkspaceState, event: AgentSSEEvent["event"], payload: unknown) {
  const seq = state.activeTurn!.lastSeq + 1;
  return agentWorkspaceReducer(state, { type: "SSE_EVENT", event: { v: 1, id: `t:${seq}`, turnId: "t", seq, at, event, payload } as AgentSSEEvent });
}
function failedDraft() {
  let state = emit(start(), "message.delta", { messageId: "a", text: draft });
  state = emit(state, "error", { code: "answer_timeout", message: "The answer generation timed out.", retryable: false });
  return emit(state, "turn.completed", { status: "failed", settlementState: "pending" });
}
function sync(state: AgentWorkspaceState, overrides: Partial<AgentTurn> = {}, messages: AgentSessionDetail["messages"] = []) {
  return agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { ...detail, messages,
    turns: [{ ...receipt, state: "failed", errorCode: "answer_timeout", ...overrides }] } });
}
function conversation(state: AgentWorkspaceState, extra: Partial<WorkbenchAgentConversationProps> = {}) {
  const noop = vi.fn();
  const props: WorkbenchAgentConversationProps = { state, onOpenReport: noop, onToggleReader: noop, examples: null,
    knowledgeCount: 4, onAvailableSources: noop, onRenameTitle: async () => {}, onToggleDrawer: noop, onRefresh: noop,
    onRefreshFailure: noop, onRetrySupersede: noop, onRetryUncertainTurn: noop, onPrepareResearch: noop,
    onConfirmResearch: noop, onRejectResearch: noop, onRefreshResearch: noop, onStartResearch: noop,
    memoryProposalProps: () => { throw new Error("No memory proposal expected"); } };
  return <MemoryRouter><WorkbenchAgentConversation {...props} {...extra} /></MemoryRouter>;
}

describe("P2.5 retrieval result shapes", () => {
  const hit = (id: string): RetrievalTraceHit => ({ resourceId: id, text: `资料 ${id}`, title: `来源 ${id}`,
    sourceId: id, sourceArchived: false, score: 0.8, modelId: null, sourcePath: "", level: 2 });
  it.each([
    { name: "legacy hits", result: { hits: [hit("1"), hit("2")] } },
    { name: "public results", result: { results: [{ resourceId: "1", title: "来源 1", text: "资料 1" }, hit("2")] } },
    { name: "automatic sources", result: { sources: [{ data: { results: [hit("1")] } }, { data: { hits: [hit("2")] } }] } },
    { name: "mixed aliases", result: { hits: [hit("1")], results: [hit("1")], sources: [{ data: { hits: [hit("2")] } }] } },
  ])("counts and displays $name", ({ result }) => {
    let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result, sourceArchived: false });
    render(conversation(state));
    const card = screen.getByLabelText("检索来源"); fireEvent.click(within(card).getByText("已检索 2 条资料"));
    expect(within(card).getAllByRole("listitem")).toHaveLength(2);
    expect(within(card).getByText("来源 1")).toBeTruthy(); expect(within(card).getByText("资料 2")).toBeTruthy();
  });
  it.each([{ summary: "公开资料暂不可用" }, { sources: [{ data: null }], summary: "来源待确认" }])("does not invent a zero count without result arrays", result => {
    let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result, sourceArchived: false });
    render(conversation(state)); expect(screen.getByText("检索结果待确认")).toBeTruthy(); expect(screen.queryByText("已检索 0 条资料")).toBeNull();
  });
  it("reports an explicit empty result as zero", () => {
    let state = emit(start(), "tool.called", { callId: "c", tool: "public_daily_search", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result: { results: [] }, sourceArchived: false });
    render(conversation(state)); expect(screen.getByText("已检索 0 条资料")).toBeTruthy();
  });
  it.each(["hits", "results", "sources"])("filters malformed %s entries instead of counting unnamed sources", shape => {
    const rows = [null, false, 1, "invalid", [], [{ title: "nested array" }], {}, { text: "not a source" },
      { title: {} }, { resourceId: "  ", title: "\n", url: null }, { url: 42 },
      { title: "有效公开来源", url: "https://example.org/source", text: "有效摘录" }];
    const result = shape === "sources" ? { sources: [{ data: { results: rows } }] } : { [shape]: rows };
    let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result, sourceArchived: false });
    render(conversation(state)); const card = screen.getByLabelText("检索来源");
    fireEvent.click(within(card).getByText("已检索 1 条资料"));
    expect(within(card).getAllByRole("listitem")).toHaveLength(1);
    expect(within(card).getByText("有效摘录")).toBeTruthy(); expect(within(card).queryByText("未命名来源")).toBeNull();
  });
  it("deduplicates public sources without resourceId and keeps their identity stable across ordering", () => {
    const publicHit = { title: "公共资料", url: "https://example.org/public", day: "2026-12-01", text: "原始摘录" };
    const collect = (result: Record<string, unknown>) => {
      let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
      return emit(state, "tool.result", { callId: "c", status: "completed", result, sourceArchived: false });
    };
    const state = collect({ results: [publicHit, { ...publicHit, text: "同来源的另一段摘录" }],
      sources: [{ data: { hits: [{ ...publicHit }] } }] });
    const hits = state.activeTurn!.toolCalls[0].hits!; expect(hits).toHaveLength(1);
    const reordered = collect({ results: [{ title: "其他来源" }, publicHit] });
    expect(reordered.activeTurn!.toolCalls[0].hits!.find(hit => hit.title === publicHit.title)?.resourceId).toBe(hits[0].resourceId);
    render(conversation(state)); const card = screen.getByLabelText("检索来源");
    fireEvent.click(within(card).getByText("已检索 1 条资料")); expect(within(card).getAllByRole("listitem")).toHaveLength(1);
  });
});

describe("P2.5 interrupted draft", () => {
  const revokedSources: { name: string; patch: Partial<AgentTurn> }[] = [
    { name: "source revocation", patch: { referencesUnavailable: true } },
    ...["unauthenticated", "authz_stale", "forbidden", "not_found"].map(errorCode => ({ name: errorCode, patch: { errorCode } })),
  ];
  const replayFailures = [
    { name: "stream_resume_unavailable", patch: { errorCode: "stream_resume_unavailable" } },
    { name: "unavailable replay prefix", patch: { replayStartSeq: 4 } },
  ];
  const unavailableReceipts = [...revokedSources, ...replayFailures];
  function sourcedDraft() {
    let state = emit(start(), "tool.called", { callId: "source", tool: "public_daily_search", status: "started" });
    state = emit(state, "tool.result", { callId: "source", status: "completed", sourceArchived: false,
      result: { results: [{ resourceId: "private-source", title: "旧来源工具内容", text: "旧检索摘录" }] } });
    state = emit(state, "message.delta", { messageId: "a", text: draft });
    return emit(state, "citation.attached", { citationId: "citation", title: "旧引用标题", url: "https://example.org/private" });
  }
  it.each(unavailableReceipts.flatMap(test => ["running", "failed", "completed"].map(state => ({ ...test, state: state as AgentTurn["state"] }))))(
    "immediately scrubs $name on a $state TURN_STATUS while session detail is delayed or fails", ({ patch, state: turnState }) => {
      const initial = sourcedDraft(), view = render(conversation(initial)); expect(screen.getByText(draft)).toBeTruthy();
      let state = agentWorkspaceReducer(initial, { type: "TURN_STATUS", turn: { ...receipt, state: turnState, ...patch } });
      expect(state.activeTurn).toMatchObject({ streamingBody: "", citations: [], toolCalls: [], replayIncomplete: true });
      for (const followup of [{ sessionLoading: true }, { sessionLoading: false, sessionError: "会话详情加载失败" }]) {
        state = agentWorkspaceReducer(state, { type: "PATCH", patch: followup }); view.rerender(conversation(state));
        expect(screen.queryByText(draft)).toBeNull(); expect(screen.queryByText("旧引用标题")).toBeNull();
        expect(screen.queryByLabelText("检索来源")).toBeNull();
      }
      state = emit(state, "message.delta", { messageId: "a", text: "迟到正文" });
      state = emit(state, "citation.attached", { citationId: "late", title: "迟到引用" });
      expect(state.activeTurn).toMatchObject({ streamingBody: "", citations: [], replayIncomplete: true });
    },
  );
  it.each(unavailableReceipts)("blocks stale live rendering from an authoritative $name receipt", ({ patch }) => {
    const initial = sourcedDraft(), turn = { ...receipt, state: "failed" as const, ...patch };
    // Deliberately retain stale local bytes to exercise the independent render guard.
    const state = { ...initial, sessionDetail: { ...initial.sessionDetail!, turns: [turn] } };
    render(conversation(state)); expect(screen.queryByText(draft)).toBeNull();
    expect(screen.queryByText("旧引用标题")).toBeNull(); expect(screen.queryByLabelText("检索来源")).toBeNull();
  });
  it.each(revokedSources)("blocks stored drafts and sources after $name", ({ patch }) => {
    const initial = sourcedDraft();
    const state = sync(initial, { replayStartSeq: 37, ...patch }, [{ messageId: "a", turnId: "t", sessionId: "s",
      role: "assistant", body: draft, sourceRedacted: false, sourceRefs: ["private-source"], createdAt: at, citations: initial.activeTurn!.citations }]);
    render(conversation(state, { onLoadTurnSources: vi.fn() }));
    expect(screen.queryByText(draft)).toBeNull(); expect(screen.queryByText("旧引用标题")).toBeNull();
    expect(screen.queryByText("查看本次依据")).toBeNull();
  });
  it("honors per-message redaction independently of a shortened replay window", () => {
    const state = sync(sourcedDraft(), { replayStartSeq: 37 }, [
      { messageId: "u", turnId: "t", sessionId: "s", role: "user", body: "可见的原问题", sourceRedacted: false, sourceRefs: [], createdAt: at },
      { messageId: "a", turnId: "t", sessionId: "s", role: "assistant", body: draft, sourceRedacted: true, sourceRefs: [], createdAt: at },
    ]);
    render(conversation(state, { onLoadTurnSources: vi.fn() }));
    expect(screen.getByText("可见的原问题")).toBeTruthy();
    expect(screen.getByText(/正文已隐藏/)).toBeTruthy();
    expect(screen.queryByText(draft)).toBeNull();
    expect(screen.queryByText("查看本次依据")).toBeNull();
  });
  it.each(replayFailures)("uses only the saved draft when the live stream reports $name", ({ patch }) => {
    const state = sync(sourcedDraft(), patch, [{ messageId: "a", turnId: "t", sessionId: "s",
      role: "assistant", body: "未完成草稿：服务端已保存的部分", sourceRedacted: false, sourceRefs: [], createdAt: at }]);
    render(conversation(state, { onLoadTurnSources: vi.fn() }));
    expect(screen.getByText("未完成草稿：服务端已保存的部分")).toBeTruthy();
    expect(screen.getByText("查看本次依据")).toBeTruthy();
    expect(screen.queryByText(draft)).toBeNull();
    expect(screen.queryByText("旧引用标题")).toBeNull();
  });
  it("scrubs an invalidated active turn even while the session detail is absent", () => {
    const state = agentWorkspaceReducer({ ...sourcedDraft(), sessionDetail: null }, { type: "TURN_STATUS", turn: { ...receipt, referencesUnavailable: true } });
    expect(state.activeTurn).toMatchObject({ streamingBody: "", citations: [], toolCalls: [], replayIncomplete: true });
  });
  it("keeps authorized completed history readable after its replay journal is shortened", () => {
    const state = sync(start(), { state: "completed", replayStartSeq: 4, errorCode: null }, [{ messageId: "a", turnId: "t", sessionId: "s",
      role: "assistant", body: "完整且仍有权限的回答", sourceRefs: [], createdAt: at }]);
    render(conversation(state)); expect(screen.getByText("完整且仍有权限的回答")).toBeTruthy();
  });
  it("retains and labels partial output after a failed terminal sync with no replacement", () => {
    const state = sync(failedDraft()); render(conversation(state));
    expect(state.activeTurn?.streamingBody).toBe(draft);
    expect(state.sessionDetail?.messages).toEqual([]);
    expect(screen.getByText(draft)).toBeTruthy();
    expect(screen.getByText("未完成草稿（流式中断，不可作为最终结论）")).toBeTruthy();
    expect(screen.getByText("回答生成超时，已停止本次请求。")).toBeTruthy();
    expect(screen.getByText("结算确认中")).toBeTruthy(); expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(state.activeTurn?.failure?.retryable).toBe(false);
  });
  it("keeps the draft when status polling precedes the terminal SSE event", () => {
    const state = sync(emit(start(), "message.delta", { messageId: "a", text: draft }));
    render(conversation(state)); expect(screen.getByText(draft)).toBeTruthy(); expect(screen.getByRole("note").textContent).toContain("未完成草稿");
  });
  it("uses an authoritative replacement once it arrives", () => {
    const state = sync(failedDraft(), {}, [{ messageId: "a", turnId: "t", sessionId: "s", role: "assistant", body: "服务端未完成草稿", sourceRefs: [], createdAt: at }]);
    render(conversation(state)); expect(screen.getByText("服务端未完成草稿")).toBeTruthy(); expect(screen.queryByText(draft)).toBeNull();
    expect(state.activeTurn?.streamingBody).toBe("");
  });
  it.each(["forbidden", "authz_stale", "not_found"])("scrubs drafts after %s", errorCode => {
    const state = sync(failedDraft(), { errorCode }); render(conversation(state));
    expect(state.activeTurn?.streamingBody).toBe(""); expect(screen.queryByText(draft)).toBeNull();
  });
  it("scrubs a draft with unavailable references or redacted source messages", () => {
    expect(sync(failedDraft(), { referencesUnavailable: true }).activeTurn?.streamingBody).toBe("");
    expect(sync(failedDraft(), {}, [{ messageId: "u", turnId: "t", sessionId: "s", role: "user", sourceRedacted: true,
      body: "", sourceRefs: [], createdAt: at }]).activeTurn?.streamingBody).toBe("");
  });
  it("never restores replay suffixes or carries drafts into another session", () => {
    const failed = failedDraft();
    expect(sync({ ...failed, activeTurn: { ...failed.activeTurn!, replayIncomplete: true } }).activeTurn?.streamingBody).toBe("");
    expect(agentWorkspaceReducer(failed, { type: "SELECT_SESSION", projectId: "p", sessionId: "other" }).activeTurn).toBeNull();
  });
});

it("shows Chinese outline names and keeps pointers inside collapsed report information", () => {
  const parsed = parseStructuredReport({ abstract: "摘要内容", sections: [{ title: "技术比较", paragraphs: ["正文"],
    subsections: [{ title: "验证方法", paragraphs: ["验证正文"] }] }] }, { reportId: "r" });
  if (!parsed.ok) throw new Error(parsed.error);
  const jump = vi.fn(); render(<WorkbenchReportOutline report={parsed.report} onJumpToSection={jump} />);
  const toc = screen.getByRole("region", { name: "目录（TOC）" });
  const visible = toc.cloneNode(true) as HTMLElement; visible.querySelectorAll("details").forEach(node => node.remove());
  expect(visible.textContent).toContain("摘要"); expect(visible.textContent).toContain("技术比较"); expect(visible.textContent).toContain("验证方法");
  expect(visible.textContent).not.toMatch(/\/abstract|\/sections\//);
  for (const code of toc.querySelectorAll("code")) {
    const information = code.closest("details")!; expect(information.open).toBe(false);
    expect(information.querySelector("summary")?.textContent).toBe("报告信息");
  }
  const path = within(toc).getByText("/sections/0/subsections/0");
  fireEvent.click(path.closest("details")!.querySelector("summary")!); expect(path.closest("details")!.open).toBe(true);
  fireEvent.click(within(toc).getByRole("button", { name: "验证方法" })); expect(jump).toHaveBeenCalledWith("/sections/0/subsections/0");
  expect(parsed.report.blocksByPointer["/abstract"].canonicalText).toBe("摘要内容");
});


describe("main draft protection with paragraph sources", () => {
  const citation = { citationId: "local-citation", resourceId: "local-source", fileId: "file", parseVersion: "v1", locationId: "p2" };
  function paragraphDraft() {
    let state = emit(start(), "message.delta", { messageId: "a", text: "PRIVATE_PARAGRAPH_FIRST", paragraphIndex: 0 });
    state = emit(state, "citation.attached", { ...citation, paragraphIndex: 0 });
    state = emit(state, "message.delta", { messageId: "a", text: "\n\nPRIVATE_PARAGRAPH_SECOND", paragraphIndex: 1 });
    state = emit(state, "citation.attached", { ...citation, paragraphIndex: 1 });
    state = emit(state, "error", { code: "answer_stream_interrupted", message: "stream ended", retryable: false });
    return emit(state, "turn.completed", { status: "failed", settlementState: "settled" });
  }
  it.each([1, 37])("replaces live drafts with saved paragraphs and working citations at replayStartSeq=%i", replayStartSeq => {
    let state = sync(paragraphDraft(), { errorCode: "answer_stream_interrupted", settlementState: "settled" });
    expect(state.sessionDetail?.messages).toEqual([]);
    expect(state.activeTurn?.paragraphs?.map(p=>p.text)).toEqual(["PRIVATE_PARAGRAPH_FIRST", "PRIVATE_PARAGRAPH_SECOND"]);
    const open = vi.fn(), evidence = vi.fn();const view = render(conversation(state, { onOpenLocalFile: open, onLoadTurnSources: evidence }));
    expect(screen.getByRole("note").textContent).toContain("未完成草稿");expect(screen.getAllByRole("button", { name: "来源 1" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "来源 1" })[0]);expect(open).toHaveBeenCalledWith(citation);expect(evidence).not.toHaveBeenCalled();
    const marked = "未完成草稿（流式中断，不可作为最终结论）\n\nPRIVATE_PARAGRAPH_FIRST";
    state = sync(state, { errorCode: "answer_stream_interrupted", settlementState: "settled", replayStartSeq }, [{ messageId: "a", turnId: "t", sessionId: "s", role: "assistant", createdAt: at,
      body: marked+"\n\nPRIVATE_PARAGRAPH_SECOND", sourceRefs: [], paragraphs: [{ text: marked, citations: [citation] }, { text: "PRIVATE_PARAGRAPH_SECOND", citations: [citation] }] }]);
    expect(state.activeTurn?.paragraphs).toBeUndefined();view.rerender(conversation(state, { onOpenLocalFile: open, onLoadTurnSources: evidence }));
    expect([...document.querySelectorAll(".wb-agent-message-body")].some(node=>node.textContent===marked)).toBe(true);expect(screen.queryByRole("note")).toBeNull();expect(screen.getAllByRole("button", { name: "来源 1" })).toHaveLength(2);expect(evidence).not.toHaveBeenCalled();
    open.mockClear();
    fireEvent.click(screen.getAllByRole("button", { name: "来源 1" })[1]);
    expect(open).toHaveBeenCalledWith(citation);
  });
  it.each([{ referencesUnavailable: true }, { errorCode: "authz_stale" }, { errorCode: "forbidden" }, { replayStartSeq: 4 }])("scrubs live paragraph caches for %j", patch => {
    const original = paragraphDraft();const state = agentWorkspaceReducer(original, { type: "TURN_STATUS", turn: { ...receipt, state: "failed", ...patch } });
    expect(state.activeTurn?.paragraphs).toBeUndefined();expect(state.activeTurn?.streamingBody).toBe("");
  });
  it.each([{ referencesUnavailable: true }, { errorCode: "authz_stale" }, { errorCode: "forbidden" }])("blocks revoked paragraph history for %j", patch => {
    const original = paragraphDraft();
    const stale = { ...original, sessionDetail: { ...detail, turns: [{ ...receipt, state: "failed" as const, ...patch }], messages: [{ messageId: "a", turnId: "t", sessionId: "s", role: "assistant" as const, createdAt: at,
      body: "PRIVATE_PARAGRAPH_FIRST", sourceRefs: [], paragraphs: [{ text: "PRIVATE_PARAGRAPH_FIRST", citations: [citation] }] }] } };
    render(conversation(stale, { onOpenLocalFile: vi.fn() }));expect(document.body.textContent).not.toContain("PRIVATE_PARAGRAPH");expect(screen.queryByRole("button", { name: "来源 1" })).toBeNull();
  });
  it("keeps local-file targets when normalizing wrapped retrieval counts", () => {
    const hit = { resourceId: "local-source", title: "File evidence", text: "Recognized text", fileId: "file", parseVersion: "v1", locationId: "p2" };
    let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result: { sources: [{ data: { hits: [hit] } }, { data: { results: [hit] } }] } });
    expect(state.activeTurn?.toolCalls[0].hits).toHaveLength(1);const open = vi.fn();render(conversation(state, { onOpenLocalFile: open }));
    expect(screen.getByText("已检索 1 条资料")).toBeTruthy();fireEvent.click(screen.getByRole("button", { name: "查看文件原文" }));expect(open).toHaveBeenCalledWith(expect.objectContaining({ fileId: "file", parseVersion: "v1", locationId: "p2" }));
  });
});
describe("Markdown deltas and recovery (#277)", () => {
  it("reuses historical Markdown through typing, resizing and citation-only updates", () => {
    const parse = vi.spyOn(markdown, "default");
    try {
      const live = emit(start(), "message.delta", { messageId: "a", text: "**已知事实**", paragraphIndex: 0 });
      const done = emit(live, "turn.completed", { status: "completed", settlementState: "settled" });
      const view = render(conversation(done));
      expect(parse).toHaveBeenCalledTimes(1);
      const typing = agentWorkspaceReducer(done, { type: "COMPOSER", patch: { text: "下一条问题" } });
      view.rerender(conversation(typing));
      view.container.style.width = "375px";
      fireEvent(window, new Event("resize"));
      const updated = done.sessionDetail!.messages.map(m => ({ ...m, paragraphs: [
        { text: "**已知事实**", citations: [{ reportId: "report", sectionId: "sec" }] },
      ] }));
      const open = vi.fn();
      view.rerender(conversation(sync(typing, { state: "completed" }, updated), { onOpenReport: open }));
      fireEvent.click(screen.getByText("来源 1"));
      expect(open).toHaveBeenCalledWith("report", "sec");
      expect(parse).toHaveBeenCalledTimes(1);
      view.rerender(conversation(sync(typing, { state: "completed" }, updated.map(m => ({ ...m, sourceRedacted: true })))));
      expect(screen.queryByText("已知事实")).toBeNull();
      expect(screen.queryByText("来源 1")).toBeNull();
    } finally {
      parse.mockRestore();
    }
  });

  it("stops following new Markdown after scrolling back to read history", () => {
    const state = agentWorkspaceReducer(start(), { type: "SESSION_DETAIL", detail });
    const view = render(conversation(state));
    const history = view.container.querySelector<HTMLElement>(".wb-message-history")!;
    vi.spyOn(history, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 375, 300));
    const sent = agentWorkspaceReducer(state, { type: "TURN_START", turn: { ...receipt, turnId: "new" },
      userMessage: { messageId: "u", sessionId: "s", turnId: "new", role: "user", body: "问题", sourceRefs: [], createdAt: at } });
    view.rerender(conversation(sent));
    const delta = (s: AgentWorkspaceState, seq: number) => agentWorkspaceReducer(s, { type: "SSE_EVENT",
      event: { v: 1, event: "message.delta", id: "new:" + seq, turnId: "new", seq, at,
        payload: { messageId: "new-a", text: "**段落**\n\n" } } as AgentSSEEvent });
    const first = delta(sent, 1);
    view.rerender(conversation(first));
    const target = view.container.querySelector<HTMLElement>(".wb-agent-live-turn")!.lastElementChild!;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 375, 600));
    const second = delta(first, 2);
    view.rerender(conversation(second));
    expect(history.scrollTop).toBe(300);
    history.scrollTop = 50;
    fireEvent.scroll(history);
    view.rerender(conversation(delta(second, 3)));
    expect(history.scrollTop).toBe(50);
    expect(view.container.querySelectorAll("strong")).toHaveLength(3);
  });

  const table = "| 维度 | 内容 |\n|---|---|\n| 管理 | 释放 |";
  it.each(["结论 | 优先做 X | 不要执行 Y", "| a | b | c |\n|---|---|---|\n| x | y | 不要执行 Y |"])
    ("keeps paragraph 1 after a table through interrupted and completed reads: %s", text => {
      const delta = (state: AgentWorkspaceState, paragraphIndex: number, chunk: string) =>
        emit(state,"message.delta",{messageId:"a",text:chunk,paragraphIndex});
      const first = delta(start(),0,table);
      const live = delta(first,1,text.slice(0, -3));
      const view = render(conversation(live));
      const failed = emit(emit(live,"error",{code:"answer_stream_interrupted",message:"interrupted",retryable:false}),
        "turn.completed",{status:"failed",settlementState:"settled"});
      view.rerender(conversation(failed));
      expect(screen.getByRole("note").textContent).toContain("不可作为最终结论");
      expect(view.container.textContent).toContain("不要");
      const resumed = delta(live,1,text.slice(-3));
      const done = emit(resumed,"turn.completed",{status:"completed",settlementState:"settled"});
      for (const state of [resumed,done,sync(start(),{state:"completed"},done.sessionDetail!.messages)]) {
        view.rerender(conversation(state));
        expect(view.container.textContent).toContain("不要执行 Y");
        expect(screen.getAllByRole("table")).toHaveLength(text.startsWith("|") ? 2 : 1);
      }
    });
  for (const indexed of [false,true]) {
    it.each([
      [table.slice(0,table.indexOf("---")+2),table,"维度","table td"],
      [table.slice(0,table.lastIndexOf("\n")),table,"内容","table td"],
      ["**重点","**重点**","重点","strong"],
      ["```js\nif (ok) {\n\n  run", "```js\nif (ok) {\n\n  run();\n}\n```","run","pre code"],
    ])("retains partial %s then completes, indexed="+indexed, (partial, full, visible, selector) => {
      const delta = (state: AgentWorkspaceState, text: string) =>
        emit(state,"message.delta",{messageId:"a",text,...(indexed ? {paragraphIndex:0} : {})});
      const live=delta(start(),partial);
      const view=render(conversation(live));
      const body=()=>view.container.querySelector(".wb-agent-message-body")!;
      expect(body().textContent).toContain(visible);
      const failed=emit(emit(live,"error",{code:"answer_stream_interrupted",message:"interrupted",retryable:false}),
        "turn.completed",{status:"failed",settlementState:"settled"});
      view.rerender(conversation(failed));
      expect(screen.getByRole("note").textContent).toContain("不可作为最终结论");
      expect(body().textContent).toContain(visible);
      const resumed=delta(live,full.slice(partial.length));
      view.rerender(conversation(resumed));
      expect(body().querySelector(selector)).toBeTruthy();
      const formatted=body().innerHTML;
      const completed=emit(resumed,"turn.completed",{status:"completed",settlementState:"settled"});
      view.rerender(conversation(completed));
      expect(body().innerHTML).toBe(formatted);
      const messages=completed.sessionDetail!.messages;
      expect(messages.at(-1)?.body).toBe(full);
      view.rerender(conversation(sync(start(),{state:"completed"},messages)));
      expect(body().innerHTML).toBe(formatted);
      view.rerender(conversation(delta(start(),full)));
      expect(body().innerHTML).toBe(formatted);
    });
  }
});
