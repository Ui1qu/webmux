#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
  getConfigPath,
  getMaxInlineContentChars,
  loadConfig,
  MAX_MAX_INLINE_CONTENT_CHARS,
  resolveDeepSeekApiKey,
  resolveDeepSeekBaseUrl,
  resolveXaiApiKey,
  resolveXaiEndpoint,
  resolveXaiSearchModel,
  resolveXaiSearchTools,
} from "./config.js";
import { runMcpServer } from "./mcp.js";
import { runFetchContent, runWebSearch, runXaiFetchContent, runXaiWebSearch } from "./tools.js";
import type { RecencyFilter } from "./types.js";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf-8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function helpText(): string {
  return `webmux ${getVersion()} — local MCP server + CLI for web search and fetch (DeepSeek Web Tools and xAI)

Usage:
  webmux [mcp]                         Start the local stdio MCP server (default)
  webmux search <query...> [options]   Search the web
  webmux fetch <url...> [options]      Fetch pages as Markdown
  webmux config [--json]               Show the config path and resolved settings
  webmux --help | --version

Search options:
  -n, --count <1-20>                   Results per query (default 5)
      --include-content                Also return page content (DeepSeek only)
      --recency <day|week|month|year>  Only results from this period
      --domain <domain>                Restrict to a domain; repeatable, prefix - to exclude
      --provider <deepseek|xai>        Search provider (default deepseek)
      --json                           Print structured JSON

Fetch options:
      --offset <chars>                 Start character offset (default 0)
      --max-chars <chars>              Maximum characters to return (default from config)
      --provider <deepseek|xai>        Fetch provider (default deepseek)
      --json                           Print structured JSON

MCP tools:
  web_search, fetch_content            DeepSeek Web Search / Web Fetch
  xai_web_search, xai_fetch_content    xAI (Grok) hosted web_search / page reading

Config file:
  ${getConfigPath()}
  Override the path with the WEBMUX_CONFIG environment variable.
  DeepSeek key: DEEPSEEK_API_KEY environment variable or "deepseekApiKey" in the config file.
  xAI key: XAI_API_KEY environment variable or "xaiApiKey" in the config file.
  Config keys: deepseekApiKey, deepseekBaseUrl, xaiApiKey, xaiBaseUrl, xaiResponsesUrl,
               xaiSearchModel, xaiSearchTools, xaiSearchTimeoutMs, maxInlineContentChars,
               ssrf.allowRanges`;
}

interface ParseSpec {
  booleanFlags: readonly string[];
  valueFlags: readonly string[];
  aliases?: Record<string, string>;
}

interface ParsedArgs {
  positionals: string[];
  booleans: Set<string>;
  values: Map<string, string[]>;
}

function parseArgs(argv: string[], spec: ParseSpec): ParsedArgs {
  const positionals: string[] = [];
  const booleans = new Set<string>();
  const values = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("-")) {
      let name = arg;
      let inlineValue: string | undefined;
      const eq = arg.indexOf("=");
      if (arg.startsWith("--") && eq > 0) {
        name = arg.slice(0, eq);
        inlineValue = arg.slice(eq + 1);
      }
      name = spec.aliases?.[name] ?? name;
      if (spec.booleanFlags.includes(name)) {
        if (inlineValue !== undefined) throw new Error(`Option ${name} does not take a value.`);
        booleans.add(name);
      } else if (spec.valueFlags.includes(name)) {
        const value = inlineValue ?? argv[++i];
        if (value === undefined) throw new Error(`Option ${name} requires a value.`);
        const list = values.get(name) ?? [];
        list.push(value);
        values.set(name, list);
      } else {
        throw new Error(`Unknown option: ${arg}`);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, booleans, values };
}

function parseIntegerOption(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value.trim())) throw new Error(`${name} must be an integer.`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function parseProvider(value: string | undefined): "deepseek" | "xai" {
  if (value === undefined) return "deepseek";
  if (value === "deepseek" || value === "xai") return value;
  throw new Error("--provider must be either deepseek or xai.");
}

async function searchCommand(argv: string[], signal: AbortSignal): Promise<void> {
  const parsed = parseArgs(argv, {
    booleanFlags: ["--include-content", "--json", "--help"],
    valueFlags: ["--count", "--recency", "--domain", "--provider"],
    aliases: { "-h": "--help", "-n": "--count" },
  });
  if (parsed.booleans.has("--help")) {
    console.log(helpText());
    return;
  }
  const query = parsed.positionals.join(" ").trim();
  if (!query) throw new Error('Missing search query. Usage: webmux search "<query>"');

  const provider = parseProvider(parsed.values.get("--provider")?.[0]);
  if (provider === "xai" && parsed.booleans.has("--include-content")) {
    throw new Error("--include-content is only supported with --provider deepseek.");
  }
  const numResults = parseIntegerOption(parsed.values.get("--count")?.[0], "--count", 1, 20);
  const recencyRaw = parsed.values.get("--recency")?.[0];
  const recencyValues: readonly RecencyFilter[] = ["day", "week", "month", "year"];
  if (recencyRaw !== undefined && !recencyValues.includes(recencyRaw as RecencyFilter)) {
    throw new Error("--recency must be one of day, week, month, year.");
  }
  const domainFilter = parsed.values.get("--domain") ?? [];
  const params = {
    query,
    ...(numResults !== undefined ? { numResults } : {}),
    ...(recencyRaw !== undefined ? { recencyFilter: recencyRaw as RecencyFilter } : {}),
    ...(domainFilter.length > 0 ? { domainFilter } : {}),
  };

  const result = provider === "xai"
    ? await runXaiWebSearch(params, signal)
    : await runWebSearch({
      ...params,
      ...(parsed.booleans.has("--include-content") ? { includeContent: true } : {}),
    }, signal);

  if (parsed.booleans.has("--json")) console.log(JSON.stringify(result.data, null, 2));
  else console.log(result.text);
}

async function fetchCommand(argv: string[], signal: AbortSignal): Promise<void> {
  const parsed = parseArgs(argv, {
    booleanFlags: ["--json", "--help"],
    valueFlags: ["--offset", "--max-chars", "--provider"],
    aliases: { "-h": "--help" },
  });
  if (parsed.booleans.has("--help")) {
    console.log(helpText());
    return;
  }
  const urls = parsed.positionals.map(url => url.trim()).filter(Boolean);
  if (urls.length === 0) throw new Error("Missing URL. Usage: webmux fetch <url> [<url>...]");

  const provider = parseProvider(parsed.values.get("--provider")?.[0]);
  const offset = parseIntegerOption(parsed.values.get("--offset")?.[0], "--offset", 0, Number.MAX_SAFE_INTEGER);
  const maxChars = parseIntegerOption(parsed.values.get("--max-chars")?.[0], "--max-chars", 1, MAX_MAX_INLINE_CONTENT_CHARS);
  const params = {
    urls,
    ...(offset !== undefined ? { offset } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
  };

  const result = provider === "xai"
    ? await runXaiFetchContent(params, signal)
    : await runFetchContent(params, signal);

  if (parsed.booleans.has("--json")) console.log(JSON.stringify(result.data, null, 2));
  else console.log(result.text);
}

function configCommand(argv: string[]): void {
  const parsed = parseArgs(argv, {
    booleanFlags: ["--json", "--help"],
    valueFlags: [],
    aliases: { "-h": "--help" },
  });
  if (parsed.booleans.has("--help")) {
    console.log(helpText());
    return;
  }
  const config = loadConfig();
  let apiKeyStatus: string;
  let apiKeyError: string | undefined;
  try {
    apiKeyStatus = resolveDeepSeekApiKey(config) !== null ? "configured" : "not configured";
  } catch (err) {
    apiKeyStatus = "invalid";
    apiKeyError = errorMessage(err);
  }
  let baseUrl: string;
  try {
    baseUrl = resolveDeepSeekBaseUrl(config);
  } catch (err) {
    baseUrl = `invalid: ${errorMessage(err)}`;
  }
  let xaiKeyStatus: string;
  let xaiKeyError: string | undefined;
  try {
    xaiKeyStatus = resolveXaiApiKey(config) !== null ? "configured" : "not configured";
  } catch (err) {
    xaiKeyStatus = "invalid";
    xaiKeyError = errorMessage(err);
  }
  let xaiEndpoint: string;
  try {
    xaiEndpoint = resolveXaiEndpoint(config);
  } catch (err) {
    xaiEndpoint = `invalid: ${errorMessage(err)}`;
  }
  let xaiTools: string[] | string;
  try {
    xaiTools = resolveXaiSearchTools(config);
  } catch (err) {
    xaiTools = `invalid: ${errorMessage(err)}`;
  }
  let xaiModel: string;
  try {
    const explicitModel = resolveXaiSearchModel(config);
    xaiModel = explicitModel ?? (Array.isArray(xaiTools) && xaiTools.includes("x_search") ? "grok-4.6 (default)" : "grok-4.5 (default)");
  } catch (err) {
    xaiModel = `invalid: ${errorMessage(err)}`;
  }
  const info = {
    configPath: getConfigPath(),
    deepseekApiKey: apiKeyStatus,
    deepseekBaseUrl: baseUrl,
    xaiApiKey: xaiKeyStatus,
    xaiEndpoint,
    xaiSearchModel: xaiModel,
    xaiSearchTools: xaiTools,
    maxInlineContentChars: getMaxInlineContentChars(config),
    ...(apiKeyError !== undefined ? { apiKeyError } : {}),
    ...(xaiKeyError !== undefined ? { xaiApiKeyError: xaiKeyError } : {}),
  };
  if (parsed.booleans.has("--json")) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  console.log(`Config path:            ${info.configPath}`);
  console.log(`DeepSeek API key:       ${info.deepseekApiKey}`);
  console.log(`DeepSeek base URL:      ${info.deepseekBaseUrl}`);
  console.log(`xAI API key:            ${info.xaiApiKey}`);
  console.log(`xAI endpoint:           ${info.xaiEndpoint}`);
  console.log(`xAI search model:       ${info.xaiSearchModel}`);
  console.log(`xAI search tools:       ${Array.isArray(info.xaiSearchTools) ? info.xaiSearchTools.join(", ") : info.xaiSearchTools}`);
  console.log(`Max inline content:     ${info.maxInlineContentChars} chars`);
  if (info.apiKeyError) console.log(`API key error:          ${info.apiKeyError}`);
  if (info.xaiApiKeyError) console.log(`xAI API key error:      ${info.xaiApiKeyError}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command === undefined || command === "mcp") {
    await runMcpServer(getVersion());
    return;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(helpText());
    return;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    console.log(getVersion());
    return;
  }

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const rest = argv.slice(1);
  switch (command) {
    case "search":
      await searchCommand(rest, controller.signal);
      break;
    case "fetch":
      await fetchCommand(rest, controller.signal);
      break;
    case "config":
      configCommand(rest);
      break;
    default:
      throw new Error(`Unknown command: ${command}\nRun "webmux --help" for usage.`);
  }
}

main().catch((err) => {
  console.error(`webmux: ${errorMessage(err)}`);
  process.exit(1);
});
