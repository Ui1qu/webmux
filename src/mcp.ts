import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { MAX_MAX_INLINE_CONTENT_CHARS } from "./config.js";
import { isXaiAvailable } from "./xai.js";
import {
  runFetchContent,
  runWebSearch,
  runXaiFetchContent,
  runXaiWebSearch,
  type FetchContentParams,
  type WebSearchParams,
} from "./tools.js";
import type { RecencyFilter } from "./types.js";

const MAX_URLS = 20;
const RECENCY_FILTERS: readonly RecencyFilter[] = ["day", "week", "month", "year"];

const WEB_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "Search query. DeepSeek accepts at most 128 characters, including operators added from domainFilter and recencyFilter.",
    },
    queries: {
      type: "array",
      items: { type: "string" },
      description: "Run several queries and return each result set (alternative to query).",
    },
    numResults: {
      type: "integer",
      minimum: 1,
      maximum: 20,
      description: "Results per query (default 5).",
    },
    includeContent: {
      type: "boolean",
      description: "Also return page content (DeepSeek need_content).",
    },
    recencyFilter: {
      type: "string",
      enum: [...RECENCY_FILTERS],
      description: "Only include results published within this period (adds an after: operator).",
    },
    domainFilter: {
      type: "array",
      items: { type: "string" },
      description: "Restrict results to domains; prefix with - to exclude (site: / -site: operators).",
    },
  },
  additionalProperties: false,
} as const;

const XAI_WEB_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "Search query. Recency, count and domain filters are sent as prompt guidance, not query operators.",
    },
    queries: {
      type: "array",
      items: { type: "string" },
      description: "Run several queries and return each result set (alternative to query).",
    },
    numResults: {
      type: "integer",
      minimum: 1,
      maximum: 20,
      description: "Preferred number of distinct sources per query (default 5).",
    },
    recencyFilter: {
      type: "string",
      enum: [...RECENCY_FILTERS],
      description: "Prefer sources from this period (prompt guidance).",
    },
    domainFilter: {
      type: "array",
      items: { type: "string" },
      description: "Prefer or exclude domains (prompt guidance); prefix with - to exclude.",
    },
  },
  additionalProperties: false,
} as const;

const FETCH_CONTENT_SCHEMA = {
  type: "object",
  properties: {
    url: {
      type: "string",
      description: "Page URL to fetch.",
    },
    urls: {
      type: "array",
      items: { type: "string" },
      maxItems: MAX_URLS,
      description: "Several page URLs to fetch (alternative to url).",
    },
    offset: {
      type: "integer",
      minimum: 0,
      description: "Character offset into the content (single URL, or applied per page for several URLs). Default 0.",
    },
    maxChars: {
      type: "integer",
      minimum: 1,
      maximum: MAX_MAX_INLINE_CONTENT_CHARS,
      description: "Maximum characters to return (single URL, or shared budget across multiple URLs). Default from config (30000).",
    },
  },
  additionalProperties: false,
} as const;

const MCP_TOOLS = [
  {
    name: "web_search",
    description: "Search the web with DeepSeek Web Search. Returns titles, snippets, and source URLs; set includeContent to also return page content.",
    inputSchema: WEB_SEARCH_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "fetch_content",
    description: "Fetch one or more web pages with DeepSeek Web Fetch. Returns page content converted to Markdown, with offset/maxChars paging for long pages.",
    inputSchema: FETCH_CONTENT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "xai_web_search",
    description: "Search the web with xAI (Grok) Web Search via the Responses API. Returns Grok's cited answer and a source list. Recency, count and domain filters are prompt guidance. Consumes xAI web_search tool calls.",
    inputSchema: XAI_WEB_SEARCH_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "xai_fetch_content",
    description: "Read one or more web pages with xAI (Grok) web_search browsing (open_page). Returns Grok's Markdown extraction, not raw HTML; offset/maxChars page the returned text. Consumes xAI web_search tool calls.",
    inputSchema: FETCH_CONTENT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
] as const;

type ValidationResult<T> = { ok: true; value: T } | { ok: false; problems: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function unknownKeys(args: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(args).filter(key => !allowed.includes(key)).map(key => `unknown property: ${key}`);
}

function validateWebSearchArgs(raw: unknown, allowIncludeContent: boolean): ValidationResult<WebSearchParams> {
  const args = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(args)) return { ok: false, problems: ["arguments must be an object"] };
  const allowedKeys = ["query", "queries", "numResults", "recencyFilter", "domainFilter"];
  if (allowIncludeContent) allowedKeys.push("includeContent");
  const problems = unknownKeys(args, allowedKeys);

  let query: string | undefined;
  if (args.query !== undefined) {
    const value = nonEmptyString(args.query);
    if (value === null) problems.push("query: must be a non-empty string");
    else query = value;
  }

  let queries: string[] | undefined;
  if (args.queries !== undefined) {
    if (!Array.isArray(args.queries) || args.queries.length === 0) {
      problems.push("queries: must be a non-empty array of strings");
    } else {
      const values: string[] = [];
      args.queries.forEach((item, index) => {
        const value = nonEmptyString(item);
        if (value === null) problems.push(`queries[${index}]: must be a non-empty string`);
        else values.push(value);
      });
      if (values.length > 0) queries = values;
    }
  }
  if (query === undefined && queries === undefined && problems.length === 0) {
    problems.push("query or queries: at least one non-empty search query is required");
  }

  let numResults: number | undefined;
  if (args.numResults !== undefined) {
    if (typeof args.numResults !== "number" || !Number.isInteger(args.numResults) || args.numResults < 1 || args.numResults > 20) {
      problems.push("numResults: must be an integer between 1 and 20");
    } else {
      numResults = args.numResults;
    }
  }

  let includeContent: boolean | undefined;
  if (allowIncludeContent && args.includeContent !== undefined) {
    if (typeof args.includeContent !== "boolean") problems.push("includeContent: must be a boolean");
    else includeContent = args.includeContent;
  }

  let recencyFilter: RecencyFilter | undefined;
  if (args.recencyFilter !== undefined) {
    if (typeof args.recencyFilter !== "string" || !RECENCY_FILTERS.includes(args.recencyFilter as RecencyFilter)) {
      problems.push(`recencyFilter: must be one of ${RECENCY_FILTERS.join(", ")}`);
    } else {
      recencyFilter = args.recencyFilter as RecencyFilter;
    }
  }

  let domainFilter: string[] | undefined;
  if (args.domainFilter !== undefined) {
    if (!Array.isArray(args.domainFilter)) {
      problems.push("domainFilter: must be an array of strings");
    } else {
      const values: string[] = [];
      args.domainFilter.forEach((item, index) => {
        if (typeof item !== "string" || item.trim().length === 0) problems.push(`domainFilter[${index}]: must be a non-empty string`);
        else values.push(item.trim());
      });
      if (values.length > 0) domainFilter = values;
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      ...(query !== undefined ? { query } : {}),
      ...(queries !== undefined ? { queries } : {}),
      ...(numResults !== undefined ? { numResults } : {}),
      ...(includeContent !== undefined ? { includeContent } : {}),
      ...(recencyFilter !== undefined ? { recencyFilter } : {}),
      ...(domainFilter !== undefined ? { domainFilter } : {}),
    },
  };
}

function validateFetchContentArgs(raw: unknown): ValidationResult<FetchContentParams> {
  const args = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(args)) return { ok: false, problems: ["arguments must be an object"] };
  const problems = unknownKeys(args, ["url", "urls", "offset", "maxChars"]);

  let url: string | undefined;
  if (args.url !== undefined) {
    const value = nonEmptyString(args.url);
    if (value === null) problems.push("url: must be a non-empty string");
    else url = value;
  }

  let urls: string[] | undefined;
  if (args.urls !== undefined) {
    if (!Array.isArray(args.urls) || args.urls.length === 0) {
      problems.push("urls: must be a non-empty array of strings");
    } else if (args.urls.length > MAX_URLS) {
      problems.push(`urls: at most ${MAX_URLS} URLs can be fetched per call`);
    } else {
      const values: string[] = [];
      args.urls.forEach((item, index) => {
        const value = nonEmptyString(item);
        if (value === null) problems.push(`urls[${index}]: must be a non-empty string`);
        else values.push(value);
      });
      if (values.length > 0) urls = values;
    }
  }
  if (url === undefined && urls === undefined && problems.length === 0) {
    problems.push("url or urls: at least one URL is required");
  }

  let offset: number | undefined;
  if (args.offset !== undefined) {
    if (typeof args.offset !== "number" || !Number.isInteger(args.offset) || args.offset < 0) {
      problems.push("offset: must be an integer greater than or equal to 0");
    } else {
      offset = args.offset;
    }
  }

  let maxChars: number | undefined;
  if (args.maxChars !== undefined) {
    if (typeof args.maxChars !== "number" || !Number.isInteger(args.maxChars) || args.maxChars < 1 || args.maxChars > MAX_MAX_INLINE_CONTENT_CHARS) {
      problems.push(`maxChars: must be an integer between 1 and ${MAX_MAX_INLINE_CONTENT_CHARS}`);
    } else {
      maxChars = args.maxChars;
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      ...(url !== undefined ? { url } : {}),
      ...(urls !== undefined ? { urls } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function invalidArguments(tool: string, problems: readonly string[]): CallToolResult {
  return errorResult(`Invalid arguments for ${tool}:\n- ${problems.join("\n- ")}`);
}

const DEEPSEEK_INSTRUCTIONS = [
  "Web search and page fetching for AI agents.",
  "DeepSeek tools: web_search returns titles, snippets, and URLs (includeContent adds page content); fetch_content returns page Markdown with offset/maxChars paging.",
].join(" ");
const XAI_INSTRUCTIONS = [
  "xAI tools: xai_web_search returns Grok's cited answer with sources; xai_fetch_content returns Grok's Markdown extraction of a page.",
  "Prefer the DeepSeek tools for raw results and page content; use the xAI tools for a generated, cited answer or Grok-based page reading.",
].join(" ");
const XAI_TOOL_NAMES: ReadonlySet<string> = new Set(["xai_web_search", "xai_fetch_content"]);

function buildServerInstructions(xaiAvailable: boolean): string {
  return xaiAvailable ? `${DEEPSEEK_INSTRUCTIONS} ${XAI_INSTRUCTIONS}` : DEEPSEEK_INSTRUCTIONS;
}

/** xAI tools are only listed when an xAI key is configured (xaiApiKey or XAI_API_KEY). */
function availableTools() {
  return isXaiAvailable() ? [...MCP_TOOLS] : MCP_TOOLS.filter(tool => !XAI_TOOL_NAMES.has(tool.name));
}

export function createMcpServer(info: { name: string; version: string }): Server {
  const xaiAvailableAtStartup = isXaiAvailable();
  const server = new Server(info, {
    capabilities: { tools: {} },
    instructions: buildServerInstructions(xaiAvailableAtStartup),
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: availableTools() }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name } = request.params;
    const args = request.params.arguments ?? {};
    // xAI tools are registered only when an xAI key is available.
    if (XAI_TOOL_NAMES.has(name) && !isXaiAvailable()) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
    if (name === "web_search" || name === "xai_web_search") {
      const validation = validateWebSearchArgs(args, name === "web_search");
      if (!validation.ok) return invalidArguments(name, validation.problems);
      try {
        const output = name === "web_search"
          ? await runWebSearch(validation.value, extra.signal)
          : await runXaiWebSearch(validation.value, extra.signal);
        return { content: [{ type: "text", text: output.text }] };
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }
    if (name === "fetch_content" || name === "xai_fetch_content") {
      const validation = validateFetchContentArgs(args);
      if (!validation.ok) return invalidArguments(name, validation.problems);
      try {
        const output = name === "fetch_content"
          ? await runFetchContent(validation.value, extra.signal)
          : await runXaiFetchContent(validation.value, extra.signal);
        return { content: [{ type: "text", text: output.text }] };
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }
    throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
  });

  return server;
}

/** Starts the stdio MCP server. stdout carries only JSON-RPC; diagnostics go to stderr. */
export async function runMcpServer(version: string): Promise<void> {
  // Keep stray console output from dependencies off the JSON-RPC stream.
  console.log = console.info = console.debug = console.error;

  const server = createMcpServer({ name: "webmux", version });
  const transport = new StdioServerTransport();

  let closing = false;
  async function shutdown(code: number): Promise<void> {
    if (closing) return;
    closing = true;
    try {
      // Closing aborts in-flight tool calls through their request signals.
      await server.close();
    } catch (error) {
      console.error("webmux: error during shutdown:", error);
    }
    process.exit(code);
  }

  process.stdin.once("end", () => void shutdown(0));
  process.stdin.once("close", () => void shutdown(0));
  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));

  try {
    await server.connect(transport);
  } catch (error) {
    console.error("webmux: failed to start MCP server:", error);
    process.exit(1);
  }
}
