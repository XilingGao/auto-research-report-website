// Keep the published order of the other topics when listing KV reuse last.
export function topicsInDisplayOrder<T extends { id: string }>(topics: readonly T[]): T[] {
  return [...topics.filter(topic => topic.id !== "kv-reuse"), ...topics.filter(topic => topic.id === "kv-reuse")];
}
