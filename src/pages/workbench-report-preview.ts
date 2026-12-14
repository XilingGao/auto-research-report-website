import DOMPurify from "dompurify";
import { sanitizeHttpUrl } from "./workbench-report-model";

const policy = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`;

function fragmentTarget(href: string, ids: Set<string>): string | undefined {
  if (!href.startsWith("#") || href.length === 1) return;
  const fragment = href.slice(1);
  try {
    const decoded = decodeURIComponent(fragment);
    if (ids.has(decoded)) return decoded;
  } catch {
    // A literal percent is valid in an HTML id. Never resolve it outside this document.
  }
  return ids.has(fragment) ? fragment : undefined;
}

/** Build only the sandboxed reading copy. Downloads always use the original file. */
export function reportPreviewDocument(html: string): string {
  const doc = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ALLOWED_TAGS: [
      "html", "head", "title", "style", "body", "article", "header", "footer", "main", "nav", "aside", "section",
      "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "a", "span", "div", "strong", "em", "b", "i", "u",
      "small", "sub", "sup", "mark", "del", "pre", "code", "blockquote", "ol", "ul", "li", "dl", "dt", "dd",
      "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "details", "summary", "figure", "figcaption", "img",
    ],
    ALLOWED_ATTR: ["id", "class", "style", "lang", "dir", "title", "href", "src", "alt", "width", "height",
      "colspan", "rowspan", "scope", "start", "open", "aria-label"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  const head = doc?.querySelector("head");
  const body = doc?.querySelector("body");
  if (!head || !body) throw new Error("Invalid report preview document");
  const ids = new Set(Array.from(body.querySelectorAll("[id]"), node => node.id));
  for (const link of body.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href")!;
    // Bare fragments in srcdoc resolve against the embedding workbench URL.
    const target = fragmentTarget(href, ids);
    if (target) {
      link.setAttribute("href", "about:srcdoc#" + encodeURIComponent(target));
      continue;
    }
    const source = sanitizeHttpUrl(href);
    if (source) {
      link.setAttribute("href", source);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    } else {
      link.removeAttribute("href");
    }
  }
  for (const image of body.querySelectorAll("img[src]")) {
    if (!/^data:image\/(png|jpeg|gif|webp);base64,/i.test(image.getAttribute("src")!)) image.removeAttribute("src");
  }
  return `<!doctype html><html lang="zh-CN"><head>${policy}${head.innerHTML}</head>${body.outerHTML}</html>`;
}
