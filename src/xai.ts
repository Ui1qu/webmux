import {
  loadConfig,
  requireXaiApiKey,
  resolveXaiApiKey,
  resolveXaiEndpoint,
  resolveXaiSearchModel,
  resolveXaiSearchTimeoutMs,
  resolveXaiSearchTools,
  type WebmuxConfig,
  type XaiSearchTool,
} from "./config.js";
import { normalizeDomain, normalizeSearchResultCount, formatSearchResultsAsAnswer } from "./format.js";
import { fetchWithCredentialRedirects } from "./http.js";
import { loadSsrfConfig, validateRemoteUrl, type Lookup } from "./ssrf.js";
import type { ExtractedContent, RecencyFilter, SearchResponse, SearchResult } from "./types.js";

// xAI's Agent Tools API: hosted `web_search` and opt-in `x_search` tools on an
// OpenAI-compatible Responses endpoint. The search runs inside xAI's own
// inference, so results come back as a generated answer with citations.
//
// xAI has no standalone "fetch URL" endpoint. Page reading happens inside the
// server-side web_search tool (the browse_page / open_page sub-tools), so
// xai_fetch_content asks Grok to open the URL and return the page as Markdown.
// The content is therefore a model extraction, not raw HTML.
//
// Older Live Search (`search_parameters` on /v1/chat/completions) is gone and
// answers HTTP 410. The request body stays minimal — model, input, tools —
// because that shape is verified against live xAI accounts; recency, result
// count and domain filters are prompt guidance rather than tool parameters.

const MAX_ANSWER_SNIPPET_CHARS = 300;

export interface XaiSearchOptions {
  numResults?: number;
  recencyFilter?: RecencyFilter;
  domainFilter?: string[];
  signal?: AbortSignal;
}

export interface XaiFetchOptions {
  lookup?: Lookup;
  timeoutMs?: number;
}

interface XaiResponsePayload {
  output: unknown[];
  outputText: unknown;
  citations: unknown;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function redactCredential(value: string, credential: string | null | undefined): string {
  return credential ? value.split(credential).join("[redacted]") : value;
}

function describeError(body: string): string {
  try {
    const error = (JSON.parse(body) as { error?: { message?: unknown } }).error;
    const message = typeof error?.message === "string" ? error.message.trim() : "";
    if (message) return message;
  } catch {}
  return body;
}

function defaultModelForTools(tools: readonly XaiSearchTool[]): string {
  return tools.includes("x_search") ? "grok-4.6" : "grok-4.5";
}

export function isXaiAvailable(config?: WebmuxConfig): boolean {
  try {
    return resolveXaiApiKey(config ?? loadConfig()) !== null;
  } catch {
    return false;
  }
}

/**
 * Recency, result count and domain filters are folded into the prompt rather
 * than sent as tool parameters. xAI's filter field names are not verified, and
 * an unknown field risks a 400 that costs the whole search; steering through
 * the instruction text degrades to "the model ignored it" instead.
 */
function buildSearchInput(query: string, options: XaiSearchOptions, tools: readonly XaiSearchTool[]): string {
  let searchInstruction: string;
  if (tools.includes("x_search") && tools.includes("web_search")) {
    searchInstruction = "Search the web and X and answer using only what the search results say.";
  } else if (tools.includes("x_search")) {
    searchInstruction = "Search X and answer using only what the X results say.";
  } else {
    searchInstruction = "Search the web and answer using only what the web results say.";
  }
  const lines = [
    searchInstruction,
    "Cite your sources inline.",
  ];

  if (options.recencyFilter) {
    const labels: Record<RecencyFilter, string> = {
      day: "past 24 hours",
      week: "past week",
      month: "past month",
      year: "past year",
    };
    lines.push(`Prefer sources from the ${labels[options.recencyFilter]}.`);
  }

  if (typeof options.numResults === "number" && Number.isFinite(options.numResults) && options.numResults > 0) {
    lines.push(`Prefer around ${Math.min(Math.floor(options.numResults), 20)} distinct sources.`);
  }

  const allowed: string[] = [];
  const blocked: string[] = [];
  for (const raw of options.domainFilter ?? []) {
    const domain = normalizeDomain(raw);
    if (!domain) continue;
    const target = raw.trim().startsWith("-") ? blocked : allowed;
    if (!target.includes(domain)) target.push(domain);
  }
  if (allowed.length > 0) lines.push(`Only use sources from: ${allowed.slice(0, 100).join(", ")}.`);
  if (blocked.length > 0) lines.push(`Do not use sources from: ${blocked.slice(0, 100).join(", ")}.`);

  return `${lines.join(" ")}\n\n${query}`;
}

function buildFetchInput(url: string): string {
  return [
    `Open and read the web page at ${url}.`,
    "Use the web_search tool to browse the page.",
    "Return the page's main content as clean Markdown: keep headings, lists, tables, code blocks, and links; do not summarize, shorten, or add commentary.",
    "If the page cannot be read, reply with only: Unable to read this page.",
  ].join(" ");
}

function addResult(results: SearchResult[], seen: Set<string>, rawUrl: unknown, rawTitle: unknown, snippet = ""): void {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return;
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  const href = url.href;
  if (seen.has(href)) return;
  seen.add(href);
  const title = typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle.trim() : href;
  results.push({ title, url: href, snippet });
}

function addSource(results: SearchResult[], seen: Set<string>, source: unknown): void {
  if (typeof source === "string") {
    addResult(results, seen, source, undefined);
    return;
  }
  if (!source || typeof source !== "object") return;
  const record = source as Record<string, unknown>;
  addResult(results, seen, record.url ?? record.source_website_url, record.title ?? record.caption);
}

function addSources(results: SearchResult[], seen: Set<string>, sources: unknown): void {
  if (!Array.isArray(sources)) return;
  for (const source of sources) addSource(results, seen, source);
}

function extractSnippetAround(text: string, start: unknown, end: unknown): string {
  if (typeof start !== "number" || typeof end !== "number" || !text) return "";
  const before = Math.max(0, start - 100);
  const after = Math.min(text.length, end + 100);
  const snippet = text.slice(before, after).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
  return snippet.length > MAX_ANSWER_SNIPPET_CHARS ? `${snippet.slice(0, MAX_ANSWER_SNIPPET_CHARS - 3)}...` : snippet;
}

function extractAnswer(output: unknown[], outputText?: unknown): string {
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim().length > 0) parts.push(text);
    }
  }
  const joined = parts.join("\n").trim();
  if (joined) return joined;
  return typeof outputText === "string" ? outputText.trim() : "";
}

/**
 * Keep annotation sources first because they carry titles and offsets and must
 * win URL deduplication. Raw source lists from web/X search calls are next,
 * followed by xAI's response-level `citations` URL list.
 */
function extractSearchResults(output: unknown[], citations: unknown, numResults: number | undefined): SearchResult[] {
  const results: SearchResult[] = [];
  const seenUrls = new Set<string>();

  for (const item of output) {
    if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const text = typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "";
      const annotations = (part as { annotations?: unknown }).annotations;
      if (!Array.isArray(annotations)) continue;
      for (const annotation of annotations) {
        if (!annotation || typeof annotation !== "object") continue;
        if ((annotation as { type?: unknown }).type !== "url_citation") continue;
        addResult(
          results,
          seenUrls,
          (annotation as { url?: unknown }).url,
          (annotation as { title?: unknown }).title,
          extractSnippetAround(text, (annotation as { start_index?: unknown }).start_index, (annotation as { end_index?: unknown }).end_index),
        );
      }
    }
  }

  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const type = (item as { type?: unknown }).type;
    if (type !== "web_search_call" && type !== "x_search_call") continue;
    const value = item as { action?: unknown; sources?: unknown; results?: unknown };
    const actionSources = value.action && typeof value.action === "object"
      ? (value.action as { sources?: unknown }).sources
      : undefined;
    for (const group of [actionSources, value.sources, value.results]) addSources(results, seenUrls, group);
  }

  addSources(results, seenUrls, citations);

  const limit = normalizeSearchResultCount(numResults);
  return results.slice(0, limit);
}

async function requestXai(args: {
  apiKey: string;
  endpoint: string;
  model: string;
  input: string;
  tools: readonly XaiSearchTool[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<XaiResponsePayload> {
  const timeoutSignal = AbortSignal.timeout(args.timeoutMs);
  try {
    const response = await fetchWithCredentialRedirects(args.endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.apiKey}`,
      },
      body: JSON.stringify({
        model: args.model,
        input: args.input,
        tools: args.tools.map(type => ({ type })),
      }),
      signal: args.signal ? AbortSignal.any([timeoutSignal, args.signal]) : timeoutSignal,
    }, ["Authorization"]);

    if (!response.ok) {
      const errorText = redactCredential(describeError(await response.text()), args.apiKey).slice(0, 300);
      throw new Error(`xAI API error ${response.status}: ${errorText}`);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") throw err;
      throw new Error(`xAI API returned invalid JSON: ${errorMessage(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("xAI returned an unexpected response shape");
    }
    const record = parsed as Record<string, unknown>;
    return {
      output: Array.isArray(record.output) ? record.output : [],
      outputText: record.output_text,
      citations: record.citations,
    };
  } catch (err) {
    if (args.signal?.aborted) throw new Error("Aborted");
    if (timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
      throw new Error(`xAI request timed out after ${Math.round(args.timeoutMs / 1000)}s`);
    }
    const message = errorMessage(err);
    const redactedMessage = redactCredential(message, args.apiKey);
    if (redactedMessage === message) throw err;
    const redactedError = new Error(redactedMessage);
    if (err instanceof Error) redactedError.name = err.name;
    throw redactedError;
  }
}

export async function searchWithXai(
  query: string,
  options: XaiSearchOptions = {},
  config: WebmuxConfig = loadConfig(),
): Promise<SearchResponse> {
  const apiKey = requireXaiApiKey(config);
  const endpoint = resolveXaiEndpoint(config);
  const tools = resolveXaiSearchTools(config);
  const model = resolveXaiSearchModel(config) ?? defaultModelForTools(tools);
  const timeoutMs = resolveXaiSearchTimeoutMs(config);
  const numResults = normalizeSearchResultCount(options.numResults);

  const payload = await requestXai({
    apiKey,
    endpoint,
    model,
    input: buildSearchInput(query, { ...options, numResults }, tools),
    tools,
    timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const answer = extractAnswer(payload.output, payload.outputText);
  const results = extractSearchResults(payload.output, payload.citations, numResults);
  if (!answer && results.length === 0) {
    throw new Error(`xAI ${tools.join("+")} returned no answer or sources`);
  }
  return { answer: answer || formatSearchResultsAsAnswer(results), results };
}

/**
 * Reads a page through xAI's hosted web_search tool: Grok opens the URL and
 * returns its main content as Markdown. Returns null when Grok produced no text.
 */
export async function extractWithXai(
  url: string,
  signal?: AbortSignal,
  options: XaiFetchOptions = {},
  config: WebmuxConfig = loadConfig(),
): Promise<ExtractedContent | null> {
  const apiKey = requireXaiApiKey(config);
  const endpoint = resolveXaiEndpoint(config);
  const model = resolveXaiSearchModel(config) ?? defaultModelForTools(["web_search"]);
  const timeoutMs = options.timeoutMs ?? resolveXaiSearchTimeoutMs(config);

  const ssrf = loadSsrfConfig(config);
  await validateRemoteUrl(url, {
    allowRanges: ssrf.allowRanges,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });

  const payload = await requestXai({
    apiKey,
    endpoint,
    model,
    input: buildFetchInput(url),
    tools: ["web_search"],
    timeoutMs,
    ...(signal ? { signal } : {}),
  });

  const answer = extractAnswer(payload.output, payload.outputText);
  if (!answer) return null;
  const results = extractSearchResults(payload.output, payload.citations, 5);
  const normalizedUrl = new URL(url).href;
  const matching = results.find(result => result.url === normalizedUrl) ?? results[0];
  const title = matching && matching.title !== matching.url ? matching.title : new URL(url).hostname;
  return { url, title, content: answer, error: null };
}
