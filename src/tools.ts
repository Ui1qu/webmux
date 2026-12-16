import {
  getMaxInlineContentChars,
  loadConfig,
  MAX_MAX_INLINE_CONTENT_CHARS,
  type WebmuxConfig,
} from "./config.js";
import { extractWithDeepSeek, searchWithDeepSeek } from "./deepseek.js";
import { formatSearchResults, normalizeSearchResultCount, sliceContent } from "./format.js";
import type { Lookup } from "./ssrf.js";
import type { ExtractedContent, RecencyFilter, SearchResponse, SearchResult } from "./types.js";
import { extractWithXai, searchWithXai } from "./xai.js";

export type SearchProvider = "deepseek" | "xai";

export interface WebSearchParams {
  query?: string;
  queries?: string[];
  numResults?: number;
  includeContent?: boolean;
  recencyFilter?: RecencyFilter;
  domainFilter?: string[];
}

export interface SearchQueryData {
  query: string;
  results: SearchResult[];
  /** Generated answer from providers that write one (xAI). */
  answer?: string;
  inlineContent?: ExtractedContent[];
  error?: string;
}

export interface WebSearchData {
  provider: SearchProvider;
  queries: SearchQueryData[];
}

export interface FetchContentParams {
  url?: string;
  urls?: string[];
  offset?: number;
  maxChars?: number;
}

export interface FetchedPageData {
  url: string;
  title?: string;
  content?: string;
  /** Total content length in UTF-16 code units before slicing. */
  chars?: number;
  /** Offset of the returned slice. */
  offset?: number;
  truncated?: boolean;
  error?: string;
}

export interface FetchContentData {
  provider: SearchProvider;
  pages: FetchedPageData[];
}

export interface ToolResult<T> {
  text: string;
  data: T;
}

const MAX_URLS_PER_CALL = 20;
const FETCH_CONCURRENCY = 4;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function collectQueries(params: WebSearchParams): string[] {
  const raw = [...(params.query !== undefined ? [params.query] : []), ...(params.queries ?? [])];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const value of raw) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    queries.push(trimmed);
  }
  return queries;
}

function collectUrls(params: FetchContentParams): string[] {
  const raw = [...(params.url !== undefined ? [params.url] : []), ...(params.urls ?? [])];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const value of raw) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    urls.push(trimmed);
  }
  return urls;
}

function clampMaxChars(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.floor(value), MAX_MAX_INLINE_CONTENT_CHARS));
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

interface SettledSearch {
  query: string;
  response?: SearchResponse;
  error?: string;
}

function buildSearchToolResult(
  provider: SearchProvider,
  providerLabel: string,
  settled: readonly SettledSearch[],
  includeContent: boolean,
  maxInlineContentChars: number,
): ToolResult<WebSearchData> {
  const multipleQueries = settled.length > 1;
  // xAI writes a generated answer; DeepSeek's `answer` is just the formatted results.
  const useGeneratedAnswer = provider === "xai";
  let base = `**Provider:** ${providerLabel}\n`;
  const data: WebSearchData = { provider, queries: [] };
  for (const item of settled) {
    const response = item.response;
    const answerText = useGeneratedAnswer && response?.answer ? response.answer : undefined;
    data.queries.push({
      query: item.query,
      results: response?.results ?? [],
      ...(answerText ? { answer: answerText } : {}),
      ...(response?.inlineContent ? { inlineContent: response.inlineContent } : {}),
      ...(item.error !== undefined ? { error: item.error } : {}),
    });
    if (multipleQueries) base += `\n## Query: "${item.query}"\n\n`;
    else base += "\n";
    if (item.error !== undefined) {
      base += `Error: ${item.error}\n`;
    } else if (answerText) {
      base += `${answerText}\n`;
      if (response!.results.length > 0) base += `\n### Sources\n\n${formatSearchResults(response!.results)}\n`;
    } else {
      base += `${formatSearchResults(response!.results)}\n`;
    }
  }

  const contents = includeContent
    ? settled.flatMap(item => item.response?.inlineContent ?? [])
    : [];
  const contentBlocks: string[] = [];
  let remaining = Math.max(0, maxInlineContentChars - base.length);
  for (const content of contents) {
    if (remaining <= 0) {
      contentBlocks.push(
        `### ${content.title || content.url}\nSource: ${content.url}\n\n` +
        `[Content omitted: output limit of ${maxInlineContentChars} characters reached. Use fetch_content on this URL to read it.]`,
      );
      continue;
    }
    const slice = sliceContent(content.content, 0, remaining);
    remaining -= slice.end - slice.start;
    let block = `### ${content.title || content.url}\nSource: ${content.url}\n\n${slice.text}`;
    if (slice.end < slice.total) {
      block += `\n\n[Content truncated: showing ${slice.end} of ${slice.total} characters. Use fetch_content on this URL to read more.]`;
    }
    contentBlocks.push(block);
  }

  let text = base.trimEnd();
  if (contentBlocks.length > 0) {
    text += "\n\n---\n\n## Page content\n\n" + contentBlocks.join("\n\n");
  }
  return { text, data };
}

/**
 * Runs a web search through DeepSeek for one or more queries and formats the
 * results as Markdown text for models (plus structured data for CLI --json).
 */
export async function runWebSearch(
  params: WebSearchParams,
  signal?: AbortSignal,
  config: WebmuxConfig = loadConfig(),
): Promise<ToolResult<WebSearchData>> {
  const queries = collectQueries(params);
  if (queries.length === 0) throw new Error("Provide a non-empty query or queries.");
  const maxInlineContentChars = getMaxInlineContentChars(config);
  const numResults = normalizeSearchResultCount(params.numResults);

  const settled: SettledSearch[] = await Promise.all(queries.map(async (query): Promise<SettledSearch> => {
    try {
      const response = await searchWithDeepSeek(query, {
        numResults,
        includeContent: params.includeContent === true,
        ...(params.recencyFilter ? { recencyFilter: params.recencyFilter } : {}),
        ...(params.domainFilter ? { domainFilter: params.domainFilter } : {}),
        ...(signal ? { signal } : {}),
      }, config);
      return { query, response };
    } catch (err) {
      if (signal?.aborted) return { query, error: "Aborted" };
      return { query, error: errorMessage(err) };
    }
  }));

  const failures = settled.filter(item => item.error !== undefined);
  if (failures.length === settled.length) {
    const message = failures.length === 1
      ? failures[0]!.error!
      : failures.map(item => `[${item.query}] ${item.error}`).join("\n");
    throw new Error(message);
  }

  return buildSearchToolResult("deepseek", "DeepSeek", settled, params.includeContent === true, maxInlineContentChars);
}

/**
 * Runs a web search through xAI (Grok) for one or more queries. xAI returns a
 * generated answer with citations; recency, count and domain filters are prompt
 * guidance. includeContent is not supported by xAI and is ignored here.
 */
export async function runXaiWebSearch(
  params: WebSearchParams,
  signal?: AbortSignal,
  config: WebmuxConfig = loadConfig(),
): Promise<ToolResult<WebSearchData>> {
  const queries = collectQueries(params);
  if (queries.length === 0) throw new Error("Provide a non-empty query or queries.");
  const maxInlineContentChars = getMaxInlineContentChars(config);
  const numResults = normalizeSearchResultCount(params.numResults);

  const settled: SettledSearch[] = await Promise.all(queries.map(async (query): Promise<SettledSearch> => {
    try {
      const response = await searchWithXai(query, {
        numResults,
        ...(params.recencyFilter ? { recencyFilter: params.recencyFilter } : {}),
        ...(params.domainFilter ? { domainFilter: params.domainFilter } : {}),
        ...(signal ? { signal } : {}),
      }, config);
      return { query, response };
    } catch (err) {
      if (signal?.aborted) return { query, error: "Aborted" };
      return { query, error: errorMessage(err) };
    }
  }));

  const failures = settled.filter(item => item.error !== undefined);
  if (failures.length === settled.length) {
    const message = failures.length === 1
      ? failures[0]!.error!
      : failures.map(item => `[${item.query}] ${item.error}`).join("\n");
    throw new Error(message);
  }

  return buildSearchToolResult("xai", "xAI", settled, false, maxInlineContentChars);
}

interface FetchedPage {
  url: string;
  title?: string;
  content?: string;
  error?: string;
}

function buildFetchToolResult(
  provider: SearchProvider,
  toolName: string,
  pages: readonly FetchedPage[],
  offset: number,
  maxChars: number,
): ToolResult<FetchContentData> {
  const readable = pages.filter(page => page.content !== undefined);
  if (readable.length === 0) {
    const message = pages.length === 1
      ? pages[0]!.error ?? "Fetch failed"
      : pages.map(page => `${page.url}: ${page.error ?? "Fetch failed"}`).join("\n");
    throw new Error(message);
  }

  if (pages.length === 1) {
    const page = pages[0]!;
    const content = page.content ?? "";
    const slice = sliceContent(content, offset, maxChars);
    const lines = [`Title: ${page.title || page.url}`, `URL: ${page.url}`, "", slice.text];
    let truncated = false;
    if (offset > 0 || slice.end < slice.total || slice.start >= slice.total) {
      lines.push("", "---");
      if (slice.start >= slice.total) {
        lines.push(`Offset ${offset} is at or past the end of the content (${slice.total} characters).`);
        truncated = slice.total > 0;
      } else {
        lines.push(`Showing characters ${slice.start}-${slice.end} of ${slice.total}.`);
        if (slice.end < slice.total) {
          truncated = true;
          lines.push(`Truncated. Call ${toolName} again with offset=${slice.end} to read more.`);
        }
      }
      if (slice.start !== offset) lines.push(`Requested offset ${offset} was clamped to ${slice.start}.`);
    }
    return {
      text: lines.join("\n").trimEnd(),
      data: {
        provider,
        pages: [{
          url: page.url,
          title: page.title || page.url,
          content: slice.text,
          chars: slice.total,
          offset: slice.start,
          truncated,
        }],
      },
    };
  }

  const perPage = Math.max(1, Math.floor(maxChars / Math.max(1, readable.length)));
  const lines = ["## Fetched URLs"];
  const pagesData: FetchedPageData[] = [];
  pages.forEach((page, index) => {
    if (page.content === undefined) {
      lines.push("", `### ${index + 1}. ${page.url}`, `Error: ${page.error ?? "Fetch failed"}`);
      pagesData.push({ url: page.url, error: page.error ?? "Fetch failed" });
      return;
    }
    const slice = sliceContent(page.content, offset, perPage);
    const title = page.title || page.url;
    lines.push("", `### ${index + 1}. ${title}`, `URL: ${page.url}`, "", slice.text);
    const truncated = slice.end < slice.total;
    if (slice.start >= slice.total) {
      lines.push("", `[Offset ${offset} is at or past the end of the content (${slice.total} characters).]`);
    } else if (truncated || offset > 0) {
      lines.push("", "---", `Showing characters ${slice.start}-${slice.end} of ${slice.total}.`);
      if (truncated) {
        lines.push(`Truncated. Call ${toolName} with urls: ["${page.url}"], offset=${slice.end} for more of this page.`);
      }
    }
    pagesData.push({
      url: page.url,
      title,
      content: slice.text,
      chars: slice.total,
      offset: slice.start,
      truncated,
    });
  });

  return {
    text: lines.join("\n"),
    data: { provider, pages: pagesData },
  };
}

/**
 * Fetches one or more pages through DeepSeek's Fetch API and formats them as
 * Markdown text. A single page supports offset/maxChars paging; with several
 * URLs the character budget is divided between the pages.
 */
export async function runFetchContent(
  params: FetchContentParams,
  signal?: AbortSignal,
  options: { lookup?: Lookup } = {},
  config: WebmuxConfig = loadConfig(),
): Promise<ToolResult<FetchContentData>> {
  const urls = collectUrls(params);
  if (urls.length === 0) throw new Error("Provide a non-empty url or urls.");
  if (urls.length > MAX_URLS_PER_CALL) throw new Error(`At most ${MAX_URLS_PER_CALL} URLs can be fetched per call.`);
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const maxChars = clampMaxChars(params.maxChars, getMaxInlineContentChars(config));

  const pages: FetchedPage[] = await mapLimit(urls, FETCH_CONCURRENCY, async (url): Promise<FetchedPage> => {
    try {
      const extracted = await extractWithDeepSeek(url, signal, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
      }, config);
      if (!extracted) {
        return { url, error: "No readable content returned (the page may be empty, blocked, or an error page)." };
      }
      return { url, title: extracted.title, content: extracted.content };
    } catch (err) {
      return { url, error: errorMessage(err) };
    }
  });

  return buildFetchToolResult("deepseek", "fetch_content", pages, offset, maxChars);
}

/**
 * Reads one or more pages through xAI's hosted web_search browsing. The
 * returned content is Grok's Markdown extraction of the page, not raw HTML.
 * Paging and multi-URL budget rules match fetch_content.
 */
export async function runXaiFetchContent(
  params: FetchContentParams,
  signal?: AbortSignal,
  options: { lookup?: Lookup } = {},
  config: WebmuxConfig = loadConfig(),
): Promise<ToolResult<FetchContentData>> {
  const urls = collectUrls(params);
  if (urls.length === 0) throw new Error("Provide a non-empty url or urls.");
  if (urls.length > MAX_URLS_PER_CALL) throw new Error(`At most ${MAX_URLS_PER_CALL} URLs can be fetched per call.`);
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const maxChars = clampMaxChars(params.maxChars, getMaxInlineContentChars(config));

  const pages: FetchedPage[] = await mapLimit(urls, FETCH_CONCURRENCY, async (url): Promise<FetchedPage> => {
    try {
      const extracted = await extractWithXai(url, signal, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
      }, config);
      if (!extracted) {
        return { url, error: "No readable content returned (xAI could not read the page)." };
      }
      return { url, title: extracted.title, content: extracted.content };
    } catch (err) {
      return { url, error: errorMessage(err) };
    }
  });

  return buildFetchToolResult("xai", "xai_fetch_content", pages, offset, maxChars);
}
