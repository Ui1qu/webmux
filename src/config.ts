import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_XAI_BASE_URL = "https://api.x.ai";
export const DEFAULT_XAI_SEARCH_TIMEOUT_MS = 60_000;
export const MAX_XAI_SEARCH_TIMEOUT_MS = 600_000;
export const XAI_SEARCH_TOOLS = ["web_search", "x_search"] as const;
export type XaiSearchTool = (typeof XAI_SEARCH_TOOLS)[number];
export const DEFAULT_MAX_INLINE_CONTENT_CHARS = 30_000;
export const MIN_MAX_INLINE_CONTENT_CHARS = 1_000;
export const MAX_MAX_INLINE_CONTENT_CHARS = 200_000;

export interface WebmuxConfig {
  deepseekApiKey?: unknown;
  deepseekBaseUrl?: unknown;
  xaiApiKey?: unknown;
  xaiBaseUrl?: unknown;
  xaiResponsesUrl?: unknown;
  xaiSearchModel?: unknown;
  xaiSearchTimeoutMs?: unknown;
  xaiSearchTools?: unknown;
  maxInlineContentChars?: unknown;
  ssrf?: unknown;
}

const ENV_SOURCE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/;

/** Path of the config file. WEBMUX_CONFIG overrides the default location. */
export function getConfigPath(): string {
  const explicit = process.env.WEBMUX_CONFIG?.trim();
  if (explicit) return explicit;
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "webmux", "config.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".config");
  return join(base, "webmux", "config.json");
}

export function loadConfig(): WebmuxConfig {
  const path = getConfigPath();
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${path}: ${message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config in ${path}: expected a JSON object`);
  }
  return parsed as WebmuxConfig;
}

/**
 * Resolves the DeepSeek API key from config or DEEPSEEK_API_KEY.
 * Config values of the form "$VAR" or "${VAR}" read that environment variable.
 * A literal DEEPSEEK_API_KEY environment variable takes precedence over a literal config key.
 */
function resolveCredential(configKey: string, configuredRaw: unknown, environmentKey: string): string | null {
  const path = getConfigPath();
  const configured = typeof configuredRaw === "string" ? configuredRaw.trim() : "";
  if (configured.length > 0) {
    const reference = configured.match(ENV_SOURCE);
    if (reference) {
      const name = reference[1] ?? reference[2]!;
      const value = process.env[name]?.trim();
      if (!value) {
        throw new Error(`Environment variable ${name} (referenced by ${configKey} in ${path}) is empty or not set`);
      }
      return value;
    }
    if (configured.startsWith("$")) {
      throw new Error(`${configKey} in ${path} has an invalid environment reference: ${configured}`);
    }
  }
  const fromEnvironment = process.env[environmentKey]?.trim();
  if (fromEnvironment) return fromEnvironment;
  return configured.length > 0 ? configured : null;
}

export function resolveDeepSeekApiKey(config: WebmuxConfig = loadConfig()): string | null {
  return resolveCredential("deepseekApiKey", config.deepseekApiKey, "DEEPSEEK_API_KEY");
}

export function requireDeepSeekApiKey(config: WebmuxConfig = loadConfig()): string {
  const apiKey = resolveDeepSeekApiKey(config);
  if (!apiKey) {
    throw new Error(
      "DeepSeek API key not found. Either:\n" +
      `  1. Create ${getConfigPath()} with { "deepseekApiKey": "your-key" }\n` +
      "  2. Set the DEEPSEEK_API_KEY environment variable\n" +
      "Get a key at https://platform.deepseek.com/api_keys",
    );
  }
  return apiKey;
}

export function resolveXaiApiKey(config: WebmuxConfig = loadConfig()): string | null {
  return resolveCredential("xaiApiKey", config.xaiApiKey, "XAI_API_KEY");
}

export function requireXaiApiKey(config: WebmuxConfig = loadConfig()): string {
  const apiKey = resolveXaiApiKey(config);
  if (!apiKey) {
    throw new Error(
      "xAI API key not found. Either:\n" +
      `  1. Create ${getConfigPath()} with { "xaiApiKey": "your-key" }\n` +
      "  2. Set the XAI_API_KEY environment variable\n" +
      "Get a key at https://console.x.ai",
    );
  }
  return apiKey;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return normalized === "localhost"
    || normalized === "::1"
    || (isIP(normalized) === 4 && normalized.split(".", 1)[0] === "127");
}

/** DeepSeek API root, without the /v1 suffix. A trailing /v1 in config is accepted and normalized. */
export function resolveDeepSeekBaseUrl(config: WebmuxConfig = loadConfig()): string {
  const raw = config.deepseekBaseUrl;
  if (raw === undefined || raw === null) return DEFAULT_DEEPSEEK_BASE_URL;
  const source = `deepseekBaseUrl in ${getConfigPath()}`;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${source} must be an absolute HTTPS URL`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${source} must be an absolute HTTPS URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new Error(`${source} must be an absolute HTTPS URL (HTTP is allowed only for loopback hosts)`);
  }
  if (url.username || url.password) throw new Error(`${source} must not include credentials`);
  if (url.search || url.hash) throw new Error(`${source} must not include query parameters or fragments`);
  url.search = "";
  url.hash = "";
  let path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/v1")) path = path.slice(0, -"/v1".length);
  return `${url.origin}${path}`;
}

/** Full xAI Responses endpoint: xaiResponsesUrl if set, else xaiBaseUrl + /v1/responses. */
export function resolveXaiEndpoint(config: WebmuxConfig = loadConfig()): string {
  const path = getConfigPath();
  if (config.xaiResponsesUrl !== undefined && config.xaiResponsesUrl !== null) {
    const source = `xaiResponsesUrl in ${path}`;
    if (typeof config.xaiResponsesUrl !== "string" || config.xaiResponsesUrl.trim().length === 0) {
      throw new Error(`${source} must be an absolute HTTP(S) URL`);
    }
    let url: URL;
    try {
      url = new URL(config.xaiResponsesUrl.trim());
    } catch {
      throw new Error(`${source} must be an absolute HTTP(S) URL`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`${source} must use http or https`);
    }
    if (url.username || url.password) throw new Error(`${source} must not include credentials`);
    return url.toString();
  }

  const source = `xaiBaseUrl in ${path}`;
  const raw = config.xaiBaseUrl;
  if (raw === undefined || raw === null) return `${DEFAULT_XAI_BASE_URL}/v1/responses`;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${source} must be an absolute HTTPS URL`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${source} must be an absolute HTTPS URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new Error(`${source} must be an absolute HTTPS URL (HTTP is allowed only for loopback hosts)`);
  }
  if (url.username || url.password) throw new Error(`${source} must not include credentials`);
  if (url.search || url.hash) throw new Error(`${source} must not include query parameters or fragments`);
  url.search = "";
  url.hash = "";
  let basePath = url.pathname.replace(/\/+$/, "");
  if (basePath.endsWith("/v1")) basePath = basePath.slice(0, -3);
  return `${url.origin}${basePath}/v1/responses`;
}

/** Explicit xaiSearchModel override, or undefined to pick the default for the configured tools. */
export function resolveXaiSearchModel(config: WebmuxConfig = loadConfig()): string | undefined {
  const value = config.xaiSearchModel;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`xaiSearchModel in ${getConfigPath()} must be a non-empty string`);
  }
  return value.trim();
}

export function resolveXaiSearchTimeoutMs(config: WebmuxConfig = loadConfig()): number {
  const value = config.xaiSearchTimeoutMs;
  if (value === undefined || value === null) return DEFAULT_XAI_SEARCH_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`xaiSearchTimeoutMs in ${getConfigPath()} must be a positive integer`);
  }
  return Math.min(value, MAX_XAI_SEARCH_TIMEOUT_MS);
}

export function resolveXaiSearchTools(config: WebmuxConfig = loadConfig()): XaiSearchTool[] {
  const value = config.xaiSearchTools;
  if (value === undefined || value === null) return ["web_search"];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`xaiSearchTools in ${getConfigPath()} must be a non-empty array containing only web_search or x_search`);
  }
  const tools: XaiSearchTool[] = [];
  for (const tool of value) {
    if (tool !== "web_search" && tool !== "x_search") {
      throw new Error(`xaiSearchTools in ${getConfigPath()} may only contain web_search or x_search`);
    }
    if (tools.includes(tool)) {
      throw new Error(`xaiSearchTools in ${getConfigPath()} must not contain duplicates: ${tool}`);
    }
    tools.push(tool);
  }
  return tools;
}

export function getMaxInlineContentChars(config: WebmuxConfig = loadConfig()): number {
  const value = config.maxInlineContentChars;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < MIN_MAX_INLINE_CONTENT_CHARS) {
    return DEFAULT_MAX_INLINE_CONTENT_CHARS;
  }
  return Math.min(value, MAX_MAX_INLINE_CONTENT_CHARS);
}
