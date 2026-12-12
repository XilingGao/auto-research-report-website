import { useState } from "react";
import { useHref } from "react-router-dom";
import { Copy } from "lucide-react";

export default function KvShareLink({ to, label }: { to: string; label: string }) {
  const href = useHref(to);
  const [result, setResult] = useState<{ href: string; copied: boolean }>();
  const current = result?.href === href ? result : undefined;
  async function copy() {
    try {
      await navigator.clipboard.writeText(new URL(href, window.location.href).href);
      setResult({ href, copied: true });
    } catch {
      setResult({ href, copied: false });
    }
  }
  return <div className="kv-share">
    <button type="button" onClick={copy}><Copy size={14} aria-hidden="true" />{label}</button>
    {current && <span role="status">{current.copied ? "已复制" : "请选中下方链接复制"}</span>}
    {current?.copied === false && <input readOnly aria-label="可手动复制的链接"
      value={new URL(href, window.location.href).href} onFocus={event => event.target.select()} />}
  </div>;
}
