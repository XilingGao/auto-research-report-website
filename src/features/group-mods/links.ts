export function groupHref(componentId: string | null, query: URLSearchParams, changes: Record<string, string | null> = {}) {
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  const path = componentId ? "/group-mods/" + encodeURIComponent(componentId) : "/group-mods";
  const search = params.toString();
  return search ? path + "?" + search : path;
}
