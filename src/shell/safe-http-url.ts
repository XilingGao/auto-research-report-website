export function isSafeHttpUrl(url: string): boolean {
  if (typeof url !== "string" || url !== url.trim() || !/^https?:\/\//i.test(url) || /[\\\u0000-\u0020\u007f-\u009f]/.test(url)) return false;
  try { const parsed = new URL(url); return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname && !parsed.username && !parsed.password; }
  catch { return false; }
}
