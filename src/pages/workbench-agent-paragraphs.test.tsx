// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import WorkbenchAgentMessage from "./WorkbenchAgentMessage";
import { normalizeAgentSessionDetail, parseAgentApiError } from "./workbench-agent-api";
import { parseAgentSSEFrame } from "./workbench-agent-stream";
import { agentWorkspaceReducer, createInitialAgentWorkspaceState } from "./workbench-agent-state";
import type { AgentCitation, AgentMessage, AgentParagraph, AgentSSEEvent, AgentSSEEventType } from "./workbench-agent-contracts";

const stamp = "2026-12-09T13:00:00Z";
const file = (id = "a", location = "p2"): AgentCitation => ({ fileId: id, parseVersion: "v1", locationId: location, citationId: "transport-"+id });
const message = (paragraphs?: AgentParagraph[], patch: Partial<AgentMessage> = {}): AgentMessage => ({ messageId: "m1", turnId: "t1", sessionId: "s1", role: "assistant", body: "LEGACY_OR_PROTOCOL_BODY", sourceRefs: [], createdAt: stamp, ...(paragraphs !== undefined ? { paragraphs } : {}), ...patch });
const show = (value: AgentMessage, callbacks = { onOpenLocalFile: vi.fn(), onOpenReport: vi.fn() }) => {
  render(<MemoryRouter><WorkbenchAgentMessage message={value} {...callbacks}/></MemoryRouter>);return callbacks;
};
afterEach(cleanup);

it("puts only used, actionable sources after their paragraphs with shared first-appearance numbers", () => {
  const callbacks = show(message([
    { text: "Introduction without a source.", citations: [] },
    { text: "Key grouping.", citations: [file(), { ...file(), citationId: "another-transport-id" }] },
    { text: "Value and comparison.", citations: [file("b"), file(), { url: "https://example.org/paper", title: "External title" }, { reportId: "report-a", sectionId: "s2" }] },
    { text: "Repeated evidence in another paragraph.", citations: [file()] },
  ], { citations: [{ url: "https://unused.invalid", title: "UNUSED_ROUND_SOURCE" }] }));
  expect(screen.queryByText("LEGACY_OR_PROTOCOL_BODY")).toBeNull();expect(screen.queryByText("UNUSED_ROUND_SOURCE")).toBeNull();
  expect(screen.queryByLabelText("第 1 段来源")).toBeNull();
  const key = screen.getByLabelText("第 2 段来源"), value = screen.getByLabelText("第 3 段来源");
  expect(within(key).getAllByRole("button").map(x=>x.textContent)).toEqual(["来源 1"]);
  expect(within(value).getAllByRole("button").map(x=>x.textContent)).toEqual(["来源 2","来源 1","来源 4"]);
  expect(within(value).getByRole("link",{name:"来源 3"}).getAttribute("href")).toBe("https://example.org/paper");
  fireEvent.click(within(key).getByRole("button",{name:"来源 1"}));expect(callbacks.onOpenLocalFile).toHaveBeenCalledWith(file());
  fireEvent.click(within(value).getByRole("button",{name:"来源 4"}));expect(callbacks.onOpenReport).toHaveBeenCalledWith("report-a","s2");
  expect(within(screen.getByLabelText("第 4 段来源")).getByRole("button").textContent).toBe("来源 1");
});
it.each(["javascript:alert(1)","data:text/html,unsafe","//example.org","https://user:password@example.org"," https://example.org","https://example.org\\x"])("keeps paragraph text without an invalid link: %s", url => {
  show(message([{ text: "Readable text remains.", citations: [{ url }, { resourceId: "not-a-target", title: "Invalid source" }] }]));
  expect(screen.getByText("Readable text remains.")).toBeTruthy();expect(screen.queryByRole("list")).toBeNull();expect(screen.queryByRole("link")).toBeNull();
});
it("does not give unavailable links a place ahead of the first usable source", () => {
  show(message([{ text: "Source ordering.", citations: [{ url: "javascript:x" }, file()] }]));
  expect(screen.getByRole("button",{name:"来源 1"})).toBeTruthy();expect(screen.queryByText("来源 2")).toBeNull();
});
it("shows a deleted notice at the source and never leaves another link to the same deleted identity", () => {
  show(message([{ text: "Allowed history.", citations: [file()] },{ text: "Another allowed paragraph.", citations: [{...file(),sourceDeleted:true}] }]));
  expect(screen.getAllByText("来源已删除")).toHaveLength(2);expect(screen.queryByRole("button")).toBeNull();
});
it("sourceRedacted hides paragraph text and all links even for paragraphs with zero sources", () => {
  show(message([{ text: "PRIVATE_WITHOUT_CITATION",citations:[] },{text:"PRIVATE_WITH_SOURCE",citations:[file()]}],{sourceRedacted:true}));
  expect(document.body.textContent).not.toContain("PRIVATE_");expect(screen.queryByRole("button")).toBeNull();expect(screen.getByText(/正文已隐藏/)).toBeTruthy();
});
it("keeps legacy messages and treats an explicit empty paragraphs array as the new format", () => {
  const v = render(<MemoryRouter><WorkbenchAgentMessage message={message(undefined,{body:"Old readable answer",citations:[{url:"https://example.org",title:"Old source"}]})}/></MemoryRouter>);
  expect(screen.getByText("Old readable answer")).toBeTruthy();expect(screen.getByRole("link",{name:"Old source"})).toBeTruthy();
  v.rerender(<MemoryRouter><WorkbenchAgentMessage message={message([])}/></MemoryRouter>);expect(screen.queryByText("LEGACY_OR_PROTOCOL_BODY")).toBeNull();
});
it("normalizes history paragraphs independently of invalid source entries and honors redaction", () => {
  const row = message([{text:"New history",citations:[file()]}]);
  const session = {sessionId:"s1",studyId:null,title:"History",memoryMode:"confirm_first",messages:[{...row,paragraphs:[{text:"New history",citations:[null,7,file()]},{text:7,citations:[]}]}]};
  expect(normalizeAgentSessionDetail(session).messages[0].paragraphs).toEqual([{text:"New history",citations:[file()]}]);
  const redacted = normalizeAgentSessionDetail({...session,messages:[{...row,sourceRedacted:true}]}).messages[0];expect(redacted.body).toBe("");expect(redacted.paragraphs).toBeUndefined();
});

const event = (kind: AgentSSEEventType,payload:unknown,seq:number):AgentSSEEvent => ({id:`t1:${seq}`,event:kind,v:1,turnId:"t1",seq,at:stamp,payload}) as AgentSSEEvent;
function running() {
  let state=createInitialAgentWorkspaceState();state=agentWorkspaceReducer(state,{type:"SELECT_SESSION",sessionId:"s1",projectId:null});
  state=agentWorkspaceReducer(state,{type:"SESSION_DETAIL",detail:{sessionId:"s1",studyId:null,title:"Current",memoryMode:"confirm_first",messages:[]}});
  return agentWorkspaceReducer(state,{type:"TURN_START",turn:{turnId:"t1",sessionId:"s1",state:"running"},userMessage:message(undefined,{messageId:"u1",role:"user",body:"  The original question?\n",references:[{id:"local:a",kind:"local_file",label:"Paper",fileId:"a",parseVersion:"v1"}]})});
}
function frame(index: unknown) {return `id: t1:1\nevent: message.delta\ndata: ${JSON.stringify({v:1,turnId:"t1",seq:1,at:stamp,payload:{messageId:"m1",text:"Words",paragraphIndex:index}})}\n\n`;}
it.each([0,1,200])("accepts paragraphIndex %s in the existing SSE envelope", index => expect(parseAgentSSEFrame(frame(index),"t1")?.payload).toMatchObject({paragraphIndex:index}));
it.each([-1,1.5,"0",null])("rejects an invalid paragraphIndex %s", index => expect(()=>parseAgentSSEFrame(frame(index),"t1")).toThrow());
it("reduces interleaved text and late citations into ordered paragraphs, keeping cross-paragraph reuse on replay", () => {
  let state=running();
  const events=[event("message.delta",{messageId:"m1",text:"First ",paragraphIndex:0},1),event("message.delta",{messageId:"m1",text:"paragraph",paragraphIndex:0},2),event("citation.attached",{...file(),paragraphIndex:1},3),event("message.delta",{messageId:"m1",text:"\n\nSecond paragraph",paragraphIndex:1},4),event("citation.attached",{...file(),paragraphIndex:0},5),event("citation.attached",{...file(),citationId:"different",paragraphIndex:0},6)];
  for(const e of events)state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:e});
  expect(state.activeTurn!.streamingBody).toBe("First paragraph\n\nSecond paragraph");expect(state.activeTurn!.paragraphs!.map(p=>p.citations.length)).toEqual([1,1]);
  expect(agentWorkspaceReducer(state,{type:"SSE_EVENT",event:events[3]})).toBe(state);
  state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("turn.completed",{status:"completed",settlementState:"settled"},7)});
  expect(state.sessionDetail!.messages[1].paragraphs).toEqual([{text:"First paragraph",citations:[file()]},{text:"Second paragraph",citations:[file()]}]);
});
it("sparse paragraph numbers do not allocate a huge array and do not duplicate boundary newlines", () => {
  let state=running();state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("message.delta",{messageId:"m1",text:"\n\nTail",paragraphIndex:1000000000},1)});
  expect(state.activeTurn!.paragraphs).toHaveLength(1);expect(state.activeTurn!.streamingBody).toBe("Tail");
});
it.each(["cancelled","failed"] as const)("keeps identified paragraphs when the stream terminates as %s", status => {
  let state=running();state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("message.delta",{messageId:"m1",text:"Identified partial text",paragraphIndex:0},1)});
  state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("turn.completed",{status,settlementState:"settled"},2)});
  expect(state.sessionDetail!.messages.filter(message=>message.role==="assistant")).toEqual([]);
  expect(state.activeTurn!.paragraphs).toMatchObject([{text:"Identified partial text",citations:[]}]);expect(state.activeTurn!.terminalStatus).toBe(status);
});
it("retains only the known prefix on a journal gap and clears private paragraphs on revocation, context switch and auth reset", () => {
  let state=running();state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("message.delta",{messageId:"m1",text:"PRIVATE_PARAGRAPH",paragraphIndex:0},1)});
  const gap=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("citation.attached",{...file(),paragraphIndex:0},3)});expect(gap.activeTurn!.paragraphs![0].text).toBe("PRIVATE_PARAGRAPH");expect(gap.activeTurn!.replayIncomplete).toBe(true);
  const suffix=agentWorkspaceReducer(gap,{type:"SSE_EVENT",event:event("message.delta",{messageId:"m1",text:"UNKNOWN_SUFFIX",paragraphIndex:1},4)});expect(suffix.activeTurn!.streamingBody).toBe("PRIVATE_PARAGRAPH");
  const turn=state.sessionDetail!.turns![0];const revoked=agentWorkspaceReducer(state,{type:"SESSION_DETAIL",detail:{...state.sessionDetail!,turns:[{...turn,referencesUnavailable:true}]}});expect(revoked.activeTurn!.paragraphs).toBeUndefined();
  expect(agentWorkspaceReducer(state,{type:"SELECT_SESSION",sessionId:"s2",projectId:null}).activeTurn).toBeNull();expect(JSON.stringify(agentWorkspaceReducer(state,{type:"RESET_ALL"}))).not.toContain("PRIVATE_PARAGRAPH");
});
it("uses the capacity message for HTTP errors and restores original question and selection after an SSE rejection", () => {
  const code="local_file_context_too_large",error=parseAgentApiError(new Response(null,{status:413}),{detail:{code,message:"backend diagnostic"}});expect(error.message).toBe("所选内容超出本轮可处理范围，请缩小页码或问题范围；如勾选了多份文件，可适当减少选中文件。");expect(error.failureCategory).toBe("not_sent");
  let state=running();state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("error",{code,message:"backend diagnostic",retryable:false,traceId:"trace"},1)});
  expect(state.composer.text).toBe("  The original question?\n");expect(state.composer.references).toEqual([{id:"local:a",kind:"local_file",label:"Paper",fileId:"a",parseVersion:"v1"}]);expect(state.activeTurn!.failure!.message).toBe(error.message);
});
it("does not replace a newer draft or restore redacted question text on capacity errors", () => {
  const e=event("error",{code:"local_file_context_too_large",message:"too large",retryable:false,traceId:"trace"},1);let state=running();state=agentWorkspaceReducer(state,{type:"COMPOSER",patch:{text:"New draft"}});expect(agentWorkspaceReducer(state,{type:"SSE_EVENT",event:e}).composer.text).toBe("New draft");
  state=running();state={...state,sessionDetail:{...state.sessionDetail!,messages:state.sessionDetail!.messages.map(m=>({...m,sourceRedacted:true}))}};expect(agentWorkspaceReducer(state,{type:"SSE_EVENT",event:e}).composer.text).toBe("");
});

it("keeps received paragraph text marked incomplete when resumption expires", () => {
  let state=running();state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("message.delta",{messageId:"m1",text:"Known prefix",paragraphIndex:0},1)});
  state=agentWorkspaceReducer(state,{type:"SSE_EVENT",event:event("error",{code:"stream_resume_unavailable",message:"expired",retryable:false,traceId:"trace"},2)});
  expect(state.activeTurn!.streamingBody).toBe("Known prefix");expect(state.activeTurn!.paragraphs![0].text).toBe("Known prefix");expect(state.activeTurn!.resumeUnavailable).toBe(true);expect(state.activeTurn!.replayIncomplete).toBe(true);
});

it("reuses the backend resource identity across different transport attachment IDs", () => {
  show(message([{text:"One paragraph",citations:[{...file(),resourceId:"same-resource",citationId:"one"}]},{text:"Another paragraph",citations:[{...file(),resourceId:"same-resource",citationId:"two"}]}]));
  expect(screen.getAllByRole("button",{name:"来源 1"})).toHaveLength(2);expect(screen.queryByText("来源 2")).toBeNull();
});
describe("workbench answer Markdown (#277)", () => {
  const sample = [
    "# 先分清三个来源", "", "- **事实**：管理 KV。", "- *公开证据*", "",
    "## 按已知事实重建", "", "| 维度 | 内容 |", "|---|---|", "| 缓存 | 释放 |", "",
    "### 步骤", "", "1. 输入", "   - 硬件", "2. 来源", "", "#### 示意", "",
    "> 示例", "", "配置 `cache_size`，[文档](https://example.org/doc)。", "",
    "```py", "if ok:", "", "    run()", "```",
  ].join("\n");
  it.each(["body", "paragraph", "cited"])("renders semantic %s while preserving structured citations", mode => {
    const citations = mode === "cited" ? [file()] : [];
    show(mode === "body" ? message(undefined, {body:sample}) : message([{text:sample, citations}]));
    const root = screen.getByRole("article");
    for (const selector of ["h1","h2","h3","h4","strong","em","ol ul li","blockquote","p code","table th","table td"]) {
      expect(root.querySelector(selector), selector).toBeTruthy();
    }
    expect(root.querySelector("pre code")?.textContent).toBe("if ok:\n\n    run()\n");
    expect(screen.getByRole("region", {name:"回答表格"}).tabIndex).toBe(0);
    const link=screen.getByRole("link",{name:"文档"});
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.queryAllByText("来源 1")).toHaveLength(citations.length);
  });

  it("keeps model text separate from real sources and never loads markup or images", () => {
    show(message(undefined,{body:"**引用** [1] [不可跳转](javascript:noop) ![图片说明](https://example.org/i)\n\n<iframe srcdoc='x'></iframe>\n\n<img src=x onerror=noop>"}));
    expect(document.querySelector(".wb-agent-message img, iframe, script, [onerror], a, .wb-agent-citations")).toBeNull();
    for (const part of ["[1]","不可跳转","图片说明"]) expect(document.body.textContent).toContain(part);
  });
  it("keeps user text literal", () => {
    show(message(undefined, {role:"user",body:sample}));
    expect(document.querySelector(".wb-agent-message-body")?.textContent).toBe(sample);
    expect(document.querySelector("table, h1, a")).toBeNull();
  });
  it("keeps a fence, table and nested list intact across paragraph boundaries without losing sources", () => {
    show(message(["```ts\nif (ok) {", "  run();\n}\n```", "| A | B |", "|---|---|", "| x | y |", "1. 准备", "   - 设备", "2. 开始"]
      .map((text, i) => ({text,citations:i===0||i===3||i===6?[file()]:[]}))));
    expect(document.querySelector("pre code")?.textContent).toBe("if (ok) {\n\n  run();\n}\n");
    expect(screen.getByRole("cell",{name:"y"})).toBeTruthy();
    expect(document.querySelector("ol ul li")?.textContent).toContain("设备");
    expect(document.querySelectorAll("[data-paragraph-index]")).toHaveLength(8);
    for (const n of [1,4,7]) expect(screen.getByLabelText(`第 ${n} 段来源`).textContent).toContain("来源 1");
  });

  const firstTable = "| A | B |\n|---|---|\n| a | b |";
  it.each(["body", "paragraphs"])("keeps prose, consecutive tables and reference links in %s", mode => {
    const blocks = [firstTable, "结论 | 优先做 X | 不要执行 Y", firstTable,
      "| C | D | E |\n|---|---|---|\n| x | y | z |", "参阅 [文档][ref]。", "[ref]: https://example.org/doc"];
    show(mode === "body" ? message(undefined, { body: blocks.join("\n\n") })
      : message(blocks.map((text,i) => ({text,citations:i === 4 ? [file()] : []}))));
    expect(screen.getByText(blocks[1]).tagName).toBe("P");
    expect(screen.getAllByRole("table").map(t => t.querySelectorAll("th").length)).toEqual([2,2,3]);
    expect(screen.getByRole("cell", {name:"z"})).toBeTruthy();
    expect(screen.getByRole("link", {name:"文档"}).getAttribute("href")).toBe("https://example.org/doc");
    if (mode === "paragraphs") expect(screen.getByLabelText("第 5 段来源")).toBeTruthy();
  });
  it("recognises a second table when its divider arrives in a separate paragraph", () => {
    show(message([firstTable, "| C | D |", "|---|---|", "| x | y |"].map(text => ({text, citations:[]}))));
    expect(screen.getAllByRole("table")).toHaveLength(2);
    expect(screen.getByRole("columnheader", {name:"C"})).toBeTruthy();
  });
  it("does not use fenced definitions or leak link definitions into another message", () => {
    show(message(["[read][ref]", "```md\n[ref]: https://example.org/wrong\n```", "[ref]: https://example.org/right"].map(text=>({text,citations:[]}))));
    show(message([{text:"[read][ref]",citations:[]}]));
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://example.org/right");
  });
  it.each([
    { name:"blockquote definition", blocks:["参阅 [文档][ref]。", "> [ref]: https://example.org/doc"], href:"https://example.org/doc" },
    { name:"list definition", blocks:["参阅 [文档][ref]。", "- [ref]: https://example.org/doc"], href:"https://example.org/doc" },
    { name:"nested first, top-level duplicate", blocks:["参阅 [文档][ref]。\n\n> [ref]: https://example.org/first", "[ref]: https://other.example/second"], href:"https://example.org/first" },
    { name:"top-level first, nested duplicate", blocks:["参阅 [文档][ref]。\n\n[ref]: https://example.org/first", "- [ref]: https://other.example/second"], href:"https://example.org/first" },
    { name:"deeply nested definition", blocks:["参阅 [文档][ref]。", "> - [ref]: https://example.org/doc"], href:"https://example.org/doc" },
    { name:"normalized duplicate labels", blocks:["参阅 [文档][MY REF]。\n\n> [My   Ref]: https://example.org/first", "[my ref]: https://other.example/second"], href:"https://example.org/first" },
    { name:"escaped label", blocks:["参阅 [文档][r\\[ef]。", "> [r\\[ef]: https://example.org/doc"], href:"https://example.org/doc" },
    { name:"entity label", blocks:["参阅 [文档][A&amp;B]。", "- [A&amp;B]: https://example.org/doc"], href:"https://example.org/doc" },
    { name:"escaped destination and title", blocks:["参阅 [文档][ref]。", '> [ref]: <https://example.org/a(b)?a=1&amp;copy;=2>\n>   "A &quot;quoted&quot; title"'], href:"https://example.org/a(b)?a=1&copy;=2" },
  ])("shares $name in document order with the same target as body", ({blocks, href}) => {
    show(message(undefined, {body:blocks.join("\n\n")}));
    show(message(blocks.map(text => ({text,citations:[]}))));
    const articles = screen.getAllByRole("article");
    for (const article of articles) {
      const link = within(article).getByRole("link", {name:"文档"});
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
    // Sharing definitions must not introduce extra blockquote/list containers.
    for (const selector of ["blockquote", "ul", "li"]) {
      expect(articles[1].querySelectorAll(selector).length).toBe(articles[0].querySelectorAll(selector).length);
    }
  });
  it.each([">", "-"])("rejects unsafe destinations in %s definitions without changing first-definition priority", marker => {
    for (const url of ["javascript:noop", "data:text/plain,test", "//evil.com", "https://user:pass@example.org"]) {
      const blocks = [`参阅 [文档][ref]。\n\n${marker} [ref]: ${url}`, "[ref]: https://example.org/later"];
      show(message(undefined, {body:blocks.join("\n\n")}));
      show(message(blocks.map(text => ({text,citations:[]}))));
      expect(screen.queryByRole("link")).toBeNull();
      for (const article of screen.getAllByRole("article")) expect(article.textContent).toContain("文档");
      cleanup();
    }
  });
  it.each([
    ["```md\n[ref]: https://example.org/wrong\n```"],
    ["~~~md\n[ref]: https://example.org/wrong\n~~~"],
    ["```md", "[ref]: https://example.org/wrong", "```"],
    ["    [ref]: https://example.org/wrong"],
    ["> ```md\n> [ref]: https://example.org/wrong\n> ```"],
    ["- ```md\n  [ref]: https://example.org/wrong\n  ```"],
    [">     [ref]: https://example.org/wrong"],
  ].map(blocks => ({blocks})))("does not hoist code definitions from $blocks", ({blocks}) => {
    const text = ["[read][ref]", ...blocks, "> [ref]: https://example.org/right"];
    show(message(undefined, {body:text.join("\n\n")}));
    show(message(text.map(text => ({text,citations:[]}))));
    for (const article of screen.getAllByRole("article")) {
      expect(within(article).getByRole("link", {name:"read"}).getAttribute("href")).toBe("https://example.org/right");
      expect(article.querySelector("pre code")?.textContent).toContain("[ref]: https://example.org/wrong");
    }
  });
  it.each(["javascript:noop", "data:text/plain,test", "//example.org", "https://name:pass@example.org"])
    ("keeps link text but does not navigate to %s", url => {
      const blocks = [`[inline](${url}) and [defined][ref]`, `[ref]: ${url}`];
      show(message(undefined, {body:blocks.join("\n\n")}));
      show(message(blocks.map(text => ({text,citations:[]}))));
      expect(screen.queryByRole("link")).toBeNull();
      for (const article of screen.getAllByRole("article")) {
        expect(article.textContent).toContain("defined");
        expect(article.textContent).toContain("inline");
      }
    });
});
