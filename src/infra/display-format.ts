export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

export function formatTokenCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n);
}

export function truncateDisplayText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const points = Array.from(text);
  return points.length <= maxChars ? text : `${points.slice(0, maxChars).join("")}…`;
}
