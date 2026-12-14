import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { memo } from "react";
import type { Nodes } from "mdast";
import { AsyncLoadBoundary } from "../shell/AsyncLoadBoundary";
import ResearchAssistantMarkdown from "../shell/ResearchAssistantMarkdown";
import type { AgentParagraph } from "./workbench-agent-contracts";

// Keep literal line breaks for plain replies, including the persisted draft warning.
// Only parse the already accumulated text. Never write formatted content to state.
export const WorkbenchAnswerMarkdown = memo(function WorkbenchAnswerMarkdown({ text }: { text: string }) {
  const plain = <span style={{ whiteSpace: "pre-wrap" }}>{text}</span>;
  const formatted = /[#*`~|\[>\\]|(?:^|\W)_|^ {0,3}(?:[-+]|\d+[.)])\s|^ {4}|^\t|^={2,}|^-{3,}|https?:\/\/|www\./im.test(text);
  return <div className="wb-agent-message-body">
    {formatted ? <AsyncLoadBoundary fallback={plain}><ResearchAssistantMarkdown text={text} literalHtml /></AsyncLoadBoundary> : plain}
  </div>;
});

const listMarker = /^\s*(?:[-+*]|\d+[.)])\s/;
const tableDivider = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

// A paragraph break normally ends a table. Only join explicit pipe-delimited
// rows of the same width. A new header wins, even if its divider is split off.
function columns(line: string) {
  const cells = line.trim().replace(/\\./g, "x").replace(/^\||\|$/g, "");
  return cells.split("|").length;
}

const parser = unified().use(remarkParse).use(remarkGfm);
// Parsed destinations/titles have already decoded escapes and entities. Encode
// their delimiters again so serializing a definition preserves those values.
function definitionValue(value: string) {
  return value.replace(/[&<>"\\\r\n]/g, char => `&#${char.charCodeAt(0)};`);
}

function shareDefinitions(groups: Group[]) {
  if (groups.length < 2 || !groups.some(g => g.text.includes("]:"))) return;
  // Parse the original blocks, so examples in code fences never define links.
  // Prefix only definitions, never prose, and keep the renderer's URL policy.
  const source = groups.map(g => g.text).join("\n\n");
  const definitions: string[] = [];
  const seen = new Set<string>();
  function visit(node: Nodes) {
    if (node.type === "code" || node.type === "inlineCode" || node.type === "html") return;
    if (node.type === "definition" && !seen.has(node.identifier)) {
      seen.add(node.identifier);
      // The parser's normalized identifier retains label escapes. Do not use
      // raw source slices, which can include blockquote/list container markers.
      const title = node.title == null ? "" : ` "${definitionValue(node.title)}"`;
      definitions.push(`[${node.identifier}]: <${definitionValue(node.url)}>${title}`);
    }
    if ("children" in node) for (const child of node.children) visit(child);
  }
  visit(parser.parse(source));
  if (!definitions.length) return;
  const prefix = definitions.join("\n") + "\n\n";
  for (const group of groups) if (group.text.includes("[")) group.text = prefix + group.text;
}

type Part = { index: number; key: number; paragraph: AgentParagraph };
type Group = { text: string; parts: Part[] };

// Paragraph boundaries represent blank lines. Keep a single syntax block intact
// when the producer splits it, and place the original source lists after it.
export function markdownGroups(paragraphs: AgentParagraph[]) {
  const groups: Group[] = [];
  let fence = "", list = false, tableWidth = 0, lastLine = "";
  paragraphs.forEach((paragraph, index) => {
    const { text } = paragraph;
    if (!text.trim() && !fence) return;
    const key = (paragraph as AgentParagraph & { paragraphIndex?: number }).paragraphIndex ?? index;
    const part = { index, key, paragraph };
    const lines = text.split(/\r?\n/);
    const nextLine = lines[1] ?? paragraphs[index + 1]?.text.split(/\r?\n/, 1)[0] ?? "";
    const divider = lines[0].includes("|") && tableDivider.test(lines[0]);
    const newTable = nextLine.includes("|") && tableDivider.test(nextLine);
    const row = !fence && lastLine.includes("|") && (tableWidth
      ? !divider && !newTable && /^ {0,3}\|.*\|\s*$/.test(lines[0]) && columns(lines[0]) === tableWidth
      : divider && columns(lastLine) === columns(lines[0]));
    const continuation = list && (listMarker.test(text) || /^(?: {2}|\t)/.test(text));
    if (fence || row || continuation) {
      const group = groups[groups.length - 1];
      group.text += (row ? "\n" : "\n\n") + text;
      group.parts.push(part);
    } else {
      groups.push({ text, parts: [part] });
      list = false;
      tableWidth = 0;
      lastLine = "";
    }
    for (const line of lines) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (match) {
        if (!fence) fence = match[1];
        else if (match[1].startsWith(fence) && !match[2].trim()) fence = "";
      }
      if (!fence && listMarker.test(line)) list = true;
      if (fence || !line.includes("|")) tableWidth = 0;
      else if (lastLine.includes("|") && tableDivider.test(line) && columns(lastLine) === columns(line)) {
        tableWidth = columns(line);
      }
      lastLine = line;
    }
  });
  shareDefinitions(groups);
  return groups;
}
