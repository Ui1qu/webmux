import type { SearchResult } from "./types.js";

export function normalizeDomain(value: string): string | null {
  let input = value.trim().toLowerCase();
  if (!input) return null;
  if (input.startsWith("-")) input = input.slice(1).trim();
  if (!input) return null;
  try {
    const parsed = input.includes("://") ? new URL(input) : new URL(`https://${input}`);
    input = parsed.hostname;
  } catch {
    input = input.split("/")[0]?.split(":")[0] ?? "";
  }
  input = input.replace(/^\.+|\.+$/g, "");
  return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(input) ? input : null;
}

export function normalizeSearchResultCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 5;
  return Math.max(1, Math.min(Math.floor(value), 20));
}

export function formatSearchResultsAsAnswer(results: readonly SearchResult[]): string {
  return results.map((result) => result.snippet
    ? `${result.snippet}\nSource: ${result.title} (${result.url})`
    : `Source: ${result.title} (${result.url})`).join("\n\n");
}

/** Numbered search results for tool output. */
export function formatSearchResults(results: readonly SearchResult[]): string {
  if (results.length === 0) return "No results found.";
  return results.map((result, index) => {
    const lines = [`${index + 1}. ${result.title}`];
    if (result.snippet) lines.push(result.snippet);
    lines.push(`Source: ${result.url}`);
    return lines.join("\n");
  }).join("\n\n");
}

export interface ContentSlice {
  text: string;
  start: number;
  end: number;
  total: number;
}

/**
 * Slices text by UTF-16 code units without splitting a surrogate pair at the end.
 * The start is clamped to [0, length] and the end to [start, length].
 */
export function sliceContent(content: string, offset: number, maxChars: number): ContentSlice {
  const total = content.length;
  const start = Math.max(0, Math.min(Math.floor(offset), total));
  let end = Math.max(start, Math.min(start + Math.max(1, Math.floor(maxChars)), total));
  if (end < total) {
    const last = content.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return { text: content.slice(start, end), start, end, total };
}
