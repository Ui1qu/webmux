# webmux

**Local MCP server + CLI for web search and fetch, powered by DeepSeek Web Tools and xAI (Grok).**

`webmux` exposes four tools over a local stdio MCP server (for Claude Code,
Codex, Cursor, Claude Desktop, and other MCP clients) and as a plain
command-line tool:

| Tool | Provider | What it does |
| --- | --- | --- |
| `web_search` | DeepSeek Web Search | Titles, snippets, and URLs (optionally inline page content) |
| `fetch_content` | DeepSeek Web Fetch | Page content converted to Markdown |
| `xai_web_search` | xAI Agent Tools | Grok's generated answer with cited sources |
| `xai_fetch_content` | xAI Agent Tools | Grok's Markdown extraction of a page (read via `web_search` browsing) |

It includes SSRF protection, credential redaction, and Markdown-normalized
results.

> Status: DeepSeek and xAI are available as explicit tools. Automatic
> multi-platform fallback (try DeepSeek, fall back to other platforms on
> failure) is not implemented yet.

## Requirements

- Node.js **22.19** or newer
- A DeepSeek API key with access to the Web Tools endpoints
  (`https://platform.deepseek.com/api_keys`) for `web_search` / `fetch_content`
- An xAI API key (`https://console.x.ai`) for `xai_web_search` / `xai_fetch_content`

## Install

`webmux` is installed straight from GitHub — it is not published to npm, so no
npm account is needed. Requirements: Node.js 22.19+, Git, and npm. The first
install clones the repository and builds `dist/` with TypeScript, so it takes a
little longer than a registry package.

> **npm 12+ note:** npm 12 disables git package specs by default (`EALLOWGIT`).
> The commands below pass `--allow-git=root` to allow the GitHub source; older
> npm versions ignore this flag. If npm also blocks the `prepare` build script,
> use the local clone steps instead — they work on every npm version.

### Run without installing

```bash
npx --yes --allow-git=root github:Ui1qu/webmux --help
npx --yes --allow-git=root github:Ui1qu/webmux search "model context protocol"
```

Pin a tag or commit when you want a fixed version, for example
`github:Ui1qu/webmux#v0.1.0`.

### Install globally

```bash
npm install -g --allow-git=root github:Ui1qu/webmux
webmux --help
```

### From a local clone (works on all npm versions)

```bash
git clone git@github.com:Ui1qu/webmux.git
cd webmux
npm install        # installs dependencies and builds dist/ via the prepare script
npm link           # optional: expose the `webmux` command globally
# or: npm install -g .   (also works without allowing git specs)
```

After cloning and `npm install`, you can also skip linking and point MCP clients
straight at `node /absolute/path/to/webmux/dist/index.js mcp`.

To update a global Git install later, run `npm install -g --allow-git=root
github:Ui1qu/webmux` again (or `git pull && npm install` in a linked clone).

## Configure

`webmux` reads one JSON config file:

| Platform | Default path |
| --- | --- |
| Windows | `%APPDATA%\webmux\config.json` |
| Linux / macOS | `$XDG_CONFIG_HOME/webmux/config.json` (or `~/.config/webmux/config.json`) |

Set `WEBMUX_CONFIG=/path/to/config.json` to use a different file.

```json
{
  "deepseekApiKey": "sk-...",
  "deepseekBaseUrl": "https://api.deepseek.com",
  "xaiApiKey": "xai-...",
  "xaiBaseUrl": "https://api.x.ai",
  "xaiSearchModel": "grok-4.5",
  "xaiSearchTools": ["web_search"],
  "maxInlineContentChars": 30000,
  "ssrf": {
    "allowRanges": ["198.18.0.0/15"]
  }
}
```

| Key | Description |
| --- | --- |
| `deepseekApiKey` | DeepSeek API key. May be `"$VAR"` / `"${VAR}"` to read an environment variable. The `DEEPSEEK_API_KEY` environment variable also works and takes precedence over a literal config key. |
| `deepseekBaseUrl` | Optional API root. Defaults to `https://api.deepseek.com`; a trailing `/v1` is accepted and normalized. HTTPS is required except for loopback hosts. |
| `xaiApiKey` | xAI API key. Also accepts `"$VAR"` / `"${VAR}"`; `XAI_API_KEY` takes precedence over a literal config key. |
| `xaiBaseUrl` | Optional xAI API root. Defaults to `https://api.x.ai`; a trailing `/v1` is accepted. The Responses endpoint is `<base>/v1/responses`. |
| `xaiResponsesUrl` | Optional full Responses endpoint override (e.g. a gateway). Takes precedence over `xaiBaseUrl`. |
| `xaiSearchModel` | xAI model id (default `grok-4.5`, or `grok-4.6` when `x_search` is enabled). |
| `xaiSearchTools` | Tools sent to xAI: non-empty array of `web_search` and/or `x_search` (default `["web_search"]`). `xai_fetch_content` always uses `web_search`. |
| `xaiSearchTimeoutMs` | Timeout for xAI search and fetch requests, default 60000, capped at 600000. |
| `maxInlineContentChars` | Output budget for page content, 1000–200000 (default 30000). Invalid values fall back to the default. |
| `ssrf.allowRanges` | Optional CIDR ranges exempt from the private-address guard (for TUN/fake-IP proxies such as Clash/Surge). Invalid entries fail loudly. |

Check the resolved settings (the key itself is never printed):

```bash
webmux config
webmux config --json
```

## Use as a local MCP server

Add `webmux` to your client's `mcpServers` configuration (Claude Desktop, Claude
Code, Cursor, Cline, and other MCP clients):

```json
{
  "mcpServers": {
    "webmux": {
      "command": "npx",
      "args": ["--yes", "--allow-git=root", "github:Ui1qu/webmux"],
      "env": {
        "DEEPSEEK_API_KEY": "sk-..."
      }
    }
  }
}
```

`web_search` and `fetch_content` are always listed. The two xAI tools
(`xai_web_search`, `xai_fetch_content`) are registered only when an xAI key is
available — via `xaiApiKey` in the config file or `XAI_API_KEY` in the server's
environment (e.g. the `env` block above). Without an xAI key they do not appear
in `tools/list` and direct calls return an unknown-tool error. Add the key and
reconnect/reload the server to enable them.

- Put `XAI_API_KEY` in `env` as well if you use the xAI tools, or omit both keys
  and put them in the webmux config file described above (`$VAR` references are
  supported there too).
- If you installed globally, `"command": "webmux"` with no `args` starts the
  server directly and avoids the `npx` startup delay.
- Point at a config file explicitly with `"env": { "WEBMUX_CONFIG": "C:\\path\\to\\config.json" }`.

### Add to pi

```bash
pi mcp add webmux \
  --exposure direct \
  --description "DeepSeek and xAI web search and page fetching" \
  -- npx --yes --allow-git=root github:Ui1qu/webmux
pi mcp list
```

Or, after a global install, register the command directly:

```bash
pi mcp add webmux \
  --exposure direct \
  --description "DeepSeek and xAI web search and page fetching" \
  -- webmux
```

`--description` is optional for pi but recommended: it lists the server in the
system prompt, ranks its tools in `tool_search`, and shows up in
`describeNamespace()`. The server also sends MCP `instructions` on initialize,
which pi falls back to when no description is configured. Other MCP clients do
not need a server-level description; they read each tool's description from
`tools/list`.

Run `/reload` in an open pi session (or restart pi) after changing MCP servers.

Running `webmux` with no arguments (or `webmux mcp`) starts the stdio server.
stdout carries only JSON-RPC messages; diagnostics go to stderr.

### Tools

#### `web_search`

Search the web through DeepSeek Web Search.

| Argument | Type | Description |
| --- | --- | --- |
| `query` | string | Search query (one of `query` / `queries` is required). |
| `queries` | string[] | Run several queries and return each result set. |
| `numResults` | integer 1–20 | Results per query (default 5). |
| `includeContent` | boolean | Also request page content (`need_content`). |
| `recencyFilter` | `day` \| `week` \| `month` \| `year` | Adds an `after:` date operator. |
| `domainFilter` | string[] | Restricts results (`site:` operators); prefix with `-` to exclude (`-site:`). |

DeepSeek accepts at most **128 Unicode characters** per built query, operators
included; longer queries fail before any request is sent.

#### `fetch_content`

Fetch one or more pages through DeepSeek Web Fetch. Content comes back as Markdown.

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Page URL (one of `url` / `urls` is required). |
| `urls` | string[] | Up to 20 URLs. |
| `offset` | integer ≥ 0 | Start character offset (single URL, or applied per page for several URLs). |
| `maxChars` | integer 1–200000 | Character budget (single URL, or shared across several URLs). |

Long pages include a truncation footer with the next `offset` to request. With
multiple URLs the budget is split evenly across readable pages; failures for
individual URLs are reported inline while successful pages are still returned.

#### `xai_web_search`

Search through xAI's Agent Tools API (`POST /v1/responses` with `tools: [{ "type": "web_search" }]`)
for a generated, cited answer plus a source list. Arguments: `query` / `queries`,
`numResults`, `recencyFilter`, `domainFilter` (recency, count, and domains are
sent as prompt guidance, not tool fields). `includeContent` is not supported.

#### `xai_fetch_content`

Read one or more pages through xAI. xAI has no standalone fetch endpoint, so
this asks Grok (with the hosted `web_search` tool, whose `open_page` sub-tool
browses a URL) to open the URL and return the page's main content as Markdown.
Arguments match `fetch_content`: `url` / `urls`, `offset`, `maxChars`.

Things to know:

- The result is **Grok's extraction**, not raw HTML; it may be summarized or
  reorganized, and there is no guarantee every page is read verbatim.
- Both xAI tools consume paid xAI `web_search` tool calls plus tokens. Prefer
  DeepSeek `fetch_content` when you need deterministic raw Markdown.
- Target URLs pass the same SSRF check before xAI is called.

## CLI usage

```bash
# Search
webmux search "model context protocol spec"
webmux search "deepseek web tools" --count 10 --recency month --domain deepseek.com
webmux search "foo" --domain -spam.example.com --include-content --json

# Fetch
webmux fetch https://example.com/article
webmux fetch https://example.com/long-page --max-chars 12000
webmux fetch https://example.com/long-page --offset 12000 --max-chars 12000
webmux fetch https://example.com/a https://example.com/b --json

# xAI (Grok) search and page reading
webmux search "latest Grok news" --provider xai
webmux search "latest Grok news" --provider xai --json --recency week
webmux fetch https://example.com/article --provider xai

# Config / help
webmux config
webmux --help
webmux --version
```

`--json` prints structured output (`{ provider, queries }` for search, with an
`answer` field for xAI; `{ provider, pages }` for fetch). Errors are printed to
stderr with exit code 1. `--provider` defaults to `deepseek`; pass `xai` to use
the xAI tools.

## Security notes

- `fetch_content` and `xai_fetch_content` validate every target URL before
  calling the provider: only `http(s)` is allowed, and the hostname must resolve
  solely to public addresses (private, loopback, link-local, and reserved ranges
  are blocked). `ssrf.allowRanges` exists only for legitimate proxy/fake-IP setups.
- API credentials are never echoed: error bodies are redacted if they contain the
  key, and `Authorization` headers are stripped on cross-origin API redirects.
- DeepSeek requests use a 30 s timeout for search and 60 s for fetch. xAI
  requests use `xaiSearchTimeoutMs` (default 60 s, capped at 10 minutes).

## Development

```bash
npm install
npm run build
npm test
```

Tests use Node's built-in test runner with mocked DeepSeek responses plus a local
HTTP server and real stdio MCP / CLI subprocesses.

## Credits

Inspired by [pi-web-access](https://github.com/nicobailon/pi-web-access); the
DeepSeek and xAI provider behavior and safety checks follow its implementation.
`xai_fetch_content` is a webmux addition built on xAI's hosted `web_search`
tool (the `open_page` browsing path), since xAI exposes no standalone fetch API.

## License

MIT
