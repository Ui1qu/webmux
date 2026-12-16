import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));

async function startMockDeepSeek() {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    requests.push({ url: req.url, method: req.method, authorization: req.headers.authorization, body });
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/v1/tools/search" && req.method === "POST") {
      return send(200, {
        results: [
          { title: `Result for ${body.query}`, url: "https://example.com/result", summary: "Example snippet", content: "Example content" },
        ],
      });
    }
    if (req.url === "/v1/tools/fetch" && req.method === "POST") {
      return send(200, { title: "Fetched Page", content: "# Fetched Page\n\nHello from mock." });
    }
    if (req.url === "/v1/responses" && req.method === "POST") {
      const input = typeof body.input === "string" ? body.input : "";
      if (input.startsWith("Open and read the web page at ")) {
        return send(200, {
          output: [
            { type: "web_search_call", action: { type: "open_page", url: "https://93.184.216.34/page" } },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "# Fetched by xAI\n\nGrok page body." }] },
          ],
          citations: [{ url: "https://93.184.216.34/page", title: "xAI Fetched Page" }],
        });
      }
      const query = input.split("\n\n").pop();
      return send(200, {
        output: [{
          type: "message",
          role: "assistant",
          content: [{
            type: "output_text",
            text: `Grok answer for ${query}`,
            annotations: [{ type: "url_citation", url: "https://example.com/xai-source", title: "xAI Source", start_index: 0, end_index: 5 }],
          }],
        }],
      });
    }
    send(404, { error: { message: "not found" } });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withMockServer(run) {
  const mock = await startMockDeepSeek();
  const dir = await mkdtemp(join(tmpdir(), "webmux-cli-"));
  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      deepseekApiKey: "ds-test-key",
      deepseekBaseUrl: mock.baseUrl,
      xaiApiKey: "xai-test-key",
      xaiBaseUrl: mock.baseUrl,
    }) + "\n",
    "utf8",
  );
  try {
    return await run({ mock, configPath, dir });
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function childEnv(configPath) {
  const env = { ...process.env, WEBMUX_CONFIG: configPath };
  delete env.DEEPSEEK_API_KEY;
  delete env.XAI_API_KEY;
  return env;
}

// Spawned asynchronously: the mock DeepSeek server lives in this process, so
// spawnSync would block its event loop and deadlock the CLI's HTTP call.
function runCli(args, configPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: childEnv(configPath),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out: ${args.join(" ")}\n${stderr}`));
    }, 30000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, stdout, stderr });
    });
  });
}

test("CLI search and fetch hit DeepSeek Web Tools and print JSON or Markdown", async () => {
  await withMockServer(async ({ mock, configPath }) => {
    const searchJson = await runCli(["search", "hello web", "--json", "-n", "2"], configPath);
    assert.equal(searchJson.status, 0, searchJson.stderr);
    const data = JSON.parse(searchJson.stdout);
    assert.equal(data.provider, "deepseek");
    assert.equal(data.queries.length, 1);
    assert.equal(data.queries[0].query, "hello web");
    assert.equal(data.queries[0].results[0].title, "Result for hello web");
    const searchRequest = mock.requests.find((request) => request.url === "/v1/tools/search");
    assert.equal(searchRequest.authorization, "Bearer ds-test-key");
    assert.equal(searchRequest.body.count, 2);

    const searchText = await runCli(["search", "human view"], configPath);
    assert.equal(searchText.status, 0, searchText.stderr);
    assert.match(searchText.stdout, /\*\*Provider:\*\* DeepSeek/);
    assert.match(searchText.stdout, /1\. Result for human view/);
    assert.match(searchText.stdout, /Source: https:\/\/example\.com\/result/);

    const fetchText = await runCli(["fetch", "https://93.184.216.34/page"], configPath);
    assert.equal(fetchText.status, 0, fetchText.stderr);
    assert.match(fetchText.stdout, /^Title: Fetched Page/);
    assert.match(fetchText.stdout, /Hello from mock\./);
    const fetchRequest = mock.requests.find((request) => request.url === "/v1/tools/fetch");
    assert.equal(fetchRequest.authorization, "Bearer ds-test-key");
    assert.equal(fetchRequest.body.url, "https://93.184.216.34/page");

    const fetchJson = await runCli(["fetch", "https://93.184.216.34/page", "--json", "--max-chars", "12"], configPath);
    assert.equal(fetchJson.status, 0, fetchJson.stderr);
    const fetchData = JSON.parse(fetchJson.stdout);
    assert.equal(fetchData.provider, "deepseek");
    assert.equal(fetchData.pages[0].title, "Fetched Page");
    assert.equal(fetchData.pages[0].content.length, 12);
    assert.equal(fetchData.pages[0].truncated, true);

    const xaiSearch = await runCli(["search", "xai cli", "--provider", "xai", "--json"], configPath);
    assert.equal(xaiSearch.status, 0, xaiSearch.stderr);
    const xaiData = JSON.parse(xaiSearch.stdout);
    assert.equal(xaiData.provider, "xai");
    assert.equal(xaiData.queries[0].answer, "Grok answer for xai cli");
    assert.equal(xaiData.queries[0].results[0].title, "xAI Source");
    const xaiRequest = mock.requests.find((request) => request.url === "/v1/responses");
    assert.equal(xaiRequest.authorization, "Bearer xai-test-key");
    assert.equal(xaiRequest.body.model, "grok-4.5");

    const xaiFetch = await runCli(["fetch", "https://93.184.216.34/page", "--provider", "xai", "--json", "--max-chars", "1000"], configPath);
    assert.equal(xaiFetch.status, 0, xaiFetch.stderr);
    const xaiFetchData = JSON.parse(xaiFetch.stdout);
    assert.equal(xaiFetchData.provider, "xai");
    assert.equal(xaiFetchData.pages[0].title, "xAI Fetched Page");
    assert.match(xaiFetchData.pages[0].content, /Grok page body\./);
  });
});

test("CLI reports usage errors and config details", async () => {
  await withMockServer(async ({ mock, configPath }) => {
    const missingQuery = await runCli(["search"], configPath);
    assert.equal(missingQuery.status, 1);
    assert.match(missingQuery.stderr, /Missing search query/);

    const unknown = await runCli(["bogus"], configPath);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown command: bogus/);

    const badCount = await runCli(["search", "q", "--count", "99"], configPath);
    assert.equal(badCount.status, 1);
    assert.match(badCount.stderr, /--count must be an integer between 1 and 20/);

    const missingUrl = await runCli(["fetch"], configPath);
    assert.equal(missingUrl.status, 1);
    assert.match(missingUrl.stderr, /Missing URL/);

    const xaiInclude = await runCli(["search", "q", "--provider", "xai", "--include-content"], configPath);
    assert.equal(xaiInclude.status, 1);
    assert.match(xaiInclude.stderr, /--include-content is only supported with --provider deepseek/);

    const badProvider = await runCli(["search", "q", "--provider", "nope"], configPath);
    assert.equal(badProvider.status, 1);
    assert.match(badProvider.stderr, /--provider must be either deepseek or xai/);

    const config = await runCli(["config", "--json"], configPath);
    assert.equal(config.status, 0, config.stderr);
    const info = JSON.parse(config.stdout);
    assert.equal(info.configPath, configPath);
    assert.equal(info.deepseekApiKey, "configured");
    assert.equal(info.deepseekBaseUrl, mock.baseUrl);
    assert.equal(info.xaiApiKey, "configured");
    assert.equal(info.xaiEndpoint, `${mock.baseUrl}/v1/responses`);
    assert.equal(info.xaiSearchModel, "grok-4.5 (default)");
    assert.deepEqual(info.xaiSearchTools, ["web_search"]);
    assert.equal(info.maxInlineContentChars, 30000);

    const version = await runCli(["--version"], configPath);
    assert.equal(version.status, 0);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });
});

async function startMcpClient(configPath, extraEnv = {}) {
  const child = spawn(process.execPath, [cliPath, "mcp"], {
    env: { ...childEnv(configPath), ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdoutBuffer = "";
  let stderr = "";
  const pending = new Map();

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let index;
    while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, index);
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve(message);
      }
    }
  });

  let nextId = 1;
  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}; stderr=${stderr}`));
      }, 15000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      const payload = { jsonrpc: "2.0", id, method };
      if (params !== undefined) payload.params = params;
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(JSON.stringify(payload) + "\n");
  }

  async function close() {
    child.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`MCP server did not exit; stderr=${stderr}`));
      }, 5000);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    return code;
  }

  return { request, notify, close };
}

test("MCP lists xAI tools only when an xAI key is configured", async () => {
  await withMockServer(async ({ mock, configPath }) => {
    // DeepSeek key only: no xaiApiKey in config and no XAI_API_KEY in the env.
    await writeFile(configPath, JSON.stringify({
      deepseekApiKey: "ds-test-key",
      deepseekBaseUrl: mock.baseUrl,
    }) + "\n", "utf8");

    const client = await startMcpClient(configPath);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "webmux-test", version: "1.0.0" },
      });
      assert.doesNotMatch(init.result.instructions ?? "", /xai_web_search/);
      client.notify("notifications/initialized");

      const list = await client.request("tools/list", {});
      assert.deepEqual(list.result.tools.map((tool) => tool.name), ["web_search", "fetch_content"]);

      const search = await client.request("tools/call", {
        name: "web_search",
        arguments: { query: "still works" },
      });
      assert.equal(search.result.isError, undefined);
      assert.match(search.result.content[0].text, /Result for still works/);

      const hidden = await client.request("tools/call", {
        name: "xai_web_search",
        arguments: { query: "q" },
      });
      assert.ok(hidden.error);
      assert.equal(hidden.error.code, -32602);
      assert.match(hidden.error.message, /Unknown tool: xai_web_search/);

      const hiddenFetch = await client.request("tools/call", {
        name: "xai_fetch_content",
        arguments: { url: "https://93.184.216.34/page" },
      });
      assert.ok(hiddenFetch.error);
      assert.equal(hiddenFetch.error.code, -32602);
    } finally {
      assert.equal(await client.close(), 0);
    }

    // XAI_API_KEY in the MCP env enables both tools without touching the config file.
    const envClient = await startMcpClient(configPath, { XAI_API_KEY: "xai-env-key" });
    try {
      const init = await envClient.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "webmux-test", version: "1.0.0" },
      });
      assert.match(init.result.instructions ?? "", /xai_web_search/);
      envClient.notify("notifications/initialized");
      const list = await envClient.request("tools/list", {});
      assert.deepEqual(list.result.tools.map((tool) => tool.name), [
        "web_search",
        "fetch_content",
        "xai_web_search",
        "xai_fetch_content",
      ]);
    } finally {
      assert.equal(await envClient.close(), 0);
    }
  });
});

test("MCP stdio server lists and calls the DeepSeek and xAI tools", async () => {
  await withMockServer(async ({ mock, configPath }) => {
    const client = await startMcpClient(configPath);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "webmux-test", version: "1.0.0" },
      });
      assert.equal(init.result.serverInfo.name, "webmux");
      assert.match(init.result.serverInfo.version, /^\d+\.\d+\.\d+$/);
      assert.ok(init.result.capabilities.tools);
      client.notify("notifications/initialized");

      const list = await client.request("tools/list", {});
      assert.deepEqual(list.result.tools.map((tool) => tool.name), [
        "web_search",
        "fetch_content",
        "xai_web_search",
        "xai_fetch_content",
      ]);
      for (const tool of list.result.tools) {
        assert.equal(tool.inputSchema.type, "object");
      }

      const search = await client.request("tools/call", {
        name: "web_search",
        arguments: { query: "from mcp", numResults: 1 },
      });
      assert.equal(search.result.isError, undefined);
      assert.match(search.result.content[0].text, /Result for from mcp/);
      assert.ok(mock.requests.some((request) => request.url === "/v1/tools/search"
        && request.body.query === "from mcp"
        && request.authorization === "Bearer ds-test-key"));

      const fetched = await client.request("tools/call", {
        name: "fetch_content",
        arguments: { url: "https://93.184.216.34/page", maxChars: 500 },
      });
      assert.equal(fetched.result.isError, undefined);
      assert.match(fetched.result.content[0].text, /Title: Fetched Page/);
      assert.match(fetched.result.content[0].text, /Hello from mock\./);

      const xaiSearch = await client.request("tools/call", {
        name: "xai_web_search",
        arguments: { query: "from xai mcp", numResults: 2 },
      });
      assert.equal(xaiSearch.result.isError, undefined);
      assert.match(xaiSearch.result.content[0].text, /\*\*Provider:\*\* xAI/);
      assert.match(xaiSearch.result.content[0].text, /Grok answer for from xai mcp/);
      assert.match(xaiSearch.result.content[0].text, /### Sources/);
      assert.match(xaiSearch.result.content[0].text, /xAI Source/);
      assert.ok(mock.requests.some((request) => request.url === "/v1/responses"
        && request.authorization === "Bearer xai-test-key"
        && request.body.model === "grok-4.5"));

      const xaiFetched = await client.request("tools/call", {
        name: "xai_fetch_content",
        arguments: { url: "https://93.184.216.34/page", maxChars: 500 },
      });
      assert.equal(xaiFetched.result.isError, undefined);
      assert.match(xaiFetched.result.content[0].text, /Title: xAI Fetched Page/);
      assert.match(xaiFetched.result.content[0].text, /Grok page body\./);

      const xaiInvalid = await client.request("tools/call", {
        name: "xai_web_search",
        arguments: { query: "q", includeContent: true },
      });
      assert.equal(xaiInvalid.result.isError, true);
      assert.match(xaiInvalid.result.content[0].text, /Invalid arguments for xai_web_search/);
      assert.match(xaiInvalid.result.content[0].text, /unknown property: includeContent/);

      const invalid = await client.request("tools/call", {
        name: "web_search",
        arguments: { bogus: 1 },
      });
      assert.equal(invalid.result.isError, true);
      assert.match(invalid.result.content[0].text, /Invalid arguments for web_search/);
      assert.match(invalid.result.content[0].text, /unknown property: bogus/);

      const missingQuery = await client.request("tools/call", {
        name: "web_search",
        arguments: {},
      });
      assert.equal(missingQuery.result.isError, true);
      assert.match(missingQuery.result.content[0].text, /query or queries/);

      const blockedFetch = await client.request("tools/call", {
        name: "fetch_content",
        arguments: { url: "http://127.0.0.1/secret" },
      });
      assert.equal(blockedFetch.result.isError, true);
      assert.match(blockedFetch.result.content[0].text, /Blocked internal address/);

      const unknownTool = await client.request("tools/call", {
        name: "nope",
        arguments: {},
      });
      assert.ok(unknownTool.error);
      assert.equal(unknownTool.error.code, -32602);
    } finally {
      const code = await client.close();
      assert.equal(code, 0);
    }
  });
});
