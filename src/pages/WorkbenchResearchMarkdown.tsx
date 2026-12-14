import type { ReactNode } from "react";

// Deliberately small dialect. No URL handling, HTML parsing or resource loading.
function inline(text: string) {
  if (/<\/?[a-z!]|!\[|\]\s*\(|javascript:/i.test(text)) return text;
  return text.split(/(\[[^\]\n]{1,100}\]|→|\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part === "→") return <b key={i} className="wb-arrow">{part}</b>;
    if (part.startsWith("[") && /材料[:：]|p\.\s*\d|#|§|第\d+页/i.test(part)) return <span className="wb-citation" key={i}>{part}</span>;
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
const bullet = /^\s*(?:(\d+)[.)、]|[-*+])\s+(.+)/;
export function renderSafeSkillMarkdown(markdown: string): ReactNode {
  const lines = markdown.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const key = i, line = lines[i++];
    if (!line.trim()) continue;
    const heading = /^(#{1,3})\s+(.+)/.exec(line);
    const point = bullet.exec(line);
    if (/^\s*```/.test(line)) {
      const start = i;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) i++;
      blocks.push(<pre key={key}><code>{lines.slice(start, i++).join("\n")}</code></pre>);
    } else if (heading) {
      const Tag = heading[1].length === 3 ? "h5" : "h4";
      blocks.push(<Tag key={key} data-section={heading[1].length > 1 ? heading[1].length : undefined}>{inline(heading[2])}</Tag>);
    } else if (line.includes("|") && lines[i]?.includes("|") && cells(lines[i]).every(cell => /^:?-{3,}:?$/.test(cell))) {
      const start = ++i;
      while (i < lines.length && lines[i].includes("|")) i++;
      blocks.push(<div key={key} className="wb-paper-table" tabIndex={0}><table>
        <thead><tr>{cells(line).map((cell, n) => <th key={n}>{inline(cell)}</th>)}</tr></thead>
        <tbody>{lines.slice(start, i).map((row, r) => <tr key={r}>{cells(row).map((cell, n) => <td key={n}>{inline(cell)}</td>)}</tr>)}</tbody>
      </table></div>);
    } else if (point) {
      const Tag = point[1] ? "ol" : "ul";
      const items = [point[2]];
      while (i < lines.length) {
        const next = bullet.exec(lines[i]);
        if (!next || !!next[1] !== !!point[1]) break;
        items.push(next[2]); i++;
      }
      blocks.push(<Tag key={key} start={point[1] ? Number(point[1]) : undefined}>{items.map((item, n) => <li key={n}>{inline(item)}</li>)}</Tag>);
    } else {
      const tone = /视觉未核查|诚实边界/.test(line) ? "wb-research-warning" : /撤回判据|撤回条件/.test(line) ? "wb-decision" : undefined;
      blocks.push(<p key={key} className={tone}>{inline(line)}</p>);
    }
  }
  return blocks;
}
