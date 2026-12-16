import assert from "node:assert/strict";
import { test } from "node:test";
import { extractWithDeepSeek, normalizeDeepSeekMarkdown, searchWithDeepSeek } from "../dist/deepseek.js";
import { withConfig, withMockFetch } from "./helpers.mjs";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function page(results) {
  return JSON.stringify({ results });
}

test("DeepSeek search posts filters as operators and maps summaries to snippets", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    const calls = [];
    await withMockFetch(async (url, init) => {
      calls.push({
        url: String(url),
        method: init.method,
        auth: new Headers(init.headers).get("authorization"),
        contentType: new Headers(init.headers).get("content-type"),
        body: JSON.parse(init.body),
      });
      return new Response(page([
        { title: " Release ", url: "https://example.com/r", snippet: "short", summary: "Long\n\n  summary " + "x".repeat(900) },
        { title: "Again", url: "https://example.com/r", snippet: "dup", summary: "dup" },
        { title: "", url: "https://example.org/s", snippet: "only snippet", summary: "" },
        { title: "File", url: "file:///tmp/x", snippet: "skipped", summary: "skipped" },
      ]), { status: 200 });
    }, async () => {
      const result = await searchWithDeepSeek("node release", {
        numResults: 8,
        recencyFilter: "week",
        domainFilter: ["example.com", "https://example.org/", "-spam.example.com"],
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/search");
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].auth, "Bearer ds-key");
      assert.equal(calls[0].contentType, "application/json");
      assert.equal(calls[0].body.count, 8);
      assert.deepEqual(Object.keys(calls[0].body).sort(), ["count", "query"]);
      assert.match(calls[0].body.query, /^node release site:example\.com OR site:example\.org -site:spam\.example\.com after:\d{4}-\d{2}-\d{2}$/);

      const [release, untitled] = result.results;
      assert.equal(result.results.length, 2);
      assert.equal(release.title, "Release");
      assert.equal(release.snippet.length, 800);
      assert.ok(release.snippet.startsWith("Long summary x"));
      assert.deepEqual(untitled, { title: "Source 2", url: "https://example.org/s", snippet: "only snippet" });
      assert.match(result.answer, /Source: Release \(https:\/\/example\.com\/r\)/);
      assert.equal(result.inlineContent, undefined);
    });
  });
});

test("DeepSeek search requires a key, reads DEEPSEEK_API_KEY, and rejects long built queries before sending", async () => {
  await withConfig({}, async () => {
    await assert.rejects(searchWithDeepSeek("q"), /DeepSeek API key not found/);
  });

  await withConfig({}, async () => {
    process.env.DEEPSEEK_API_KEY = "env-key";
    try {
      const calls = [];
      await withMockFetch(async (_url, init) => {
        calls.push(new Headers(init.headers).get("authorization"));
        return new Response(page([]));
      }, async () => {
        const result = await searchWithDeepSeek("q");
        assert.deepEqual(result.results, []);
        assert.equal(result.answer, "");
        await assert.rejects(
          searchWithDeepSeek("a".repeat(110), { domainFilter: ["example.com"], recencyFilter: "day" }),
          /query is 144 characters with domain and date filters; DeepSeek accepts at most 128/,
        );
      });
      assert.deepEqual(calls, ["Bearer env-key"]);
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
    }
  });
});

test("DeepSeek search redacts credentials in errors and rejects malformed responses", async () => {
  await withConfig({ deepseekApiKey: "ds-secret" }, async () => {
    const responses = [
      new Response(JSON.stringify({ error: { message: "Insufficient Balance for ds-secret", type: "invalid_request_error", param: null, code: "invalid_request_error" } }), { status: 402 }),
      new Response(JSON.stringify({ data: [] })),
      new Response(JSON.stringify({ results: [{ url: null }, { url: "file:///tmp/x" }] })),
      new Response("not json"),
    ];
    await withMockFetch(async () => responses.shift(), async () => {
      const errors = [];
      for (let i = 0; i < 4; i++) {
        try {
          await searchWithDeepSeek("broken");
        } catch (error) {
          errors.push(String(error));
        }
      }
      const [balance, malformed, unusable, jsonError] = errors;
      assert.match(balance, /DeepSeek error 402: Insufficient Balance for \[redacted\]/);
      assert.doesNotMatch(balance, /ds-secret/);
      assert.match(malformed, /DeepSeek returned invalid response: expected a results array/);
      assert.match(unusable, /DeepSeek returned invalid response: no result had an http\(s\) URL/);
      assert.match(jsonError, /DeepSeek returned invalid JSON/);
    });
  });
});

test("DeepSeek includeContent requests need_content and maps inline content without unescaping", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    const bodies = [];
    await withMockFetch(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(page([
        { title: "A", url: "https://example.com/a", summary: "sum", content: "  # A\n\nbody  " },
        { title: "B", url: "https://example.com/b", summary: "sum-b", content: "" },
      ]), { status: 200 });
    }, async () => {
      const withContent = await searchWithDeepSeek("q", { includeContent: true });
      const without = await searchWithDeepSeek("q");
      assert.deepEqual(bodies, [
        { query: "q", count: 5, need_content: true },
        { query: "q", count: 5 },
      ]);
      assert.deepEqual(withContent.inlineContent, [
        { url: "https://example.com/a", title: "A", content: "# A\n\nbody", error: null },
      ]);
      assert.equal(withContent.results.length, 2);
      assert.equal(without.inlineContent, undefined);
    });
  });
});

test("DeepSeek search content keeps its backslashes", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    await withMockFetch(async () => new Response(page([
      { title: "A", url: "https://example.com/a", summary: "sum", content: "\\(x \\in A\\) in C:\\temp\\.config" },
    ]), { status: 200 }), async () => {
      const result = await searchWithDeepSeek("q", { includeContent: true });
      assert.equal(result.inlineContent[0].content, "\\(x \\in A\\) in C:\\temp\\.config");
    });
  });
});

test("DeepSeek Fetch posts the URL and maps Markdown content", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    const calls = [];
    await withMockFetch(async (url, init) => {
      calls.push({
        url: String(url),
        method: init.method,
        auth: new Headers(init.headers).get("authorization"),
        body: JSON.parse(init.body),
      });
      return new Response(JSON.stringify({ title: " Example article ", content: "# Example article\n\nBody." }), { status: 200 });
    }, async () => {
      const page = await extractWithDeepSeek("https://example.com/article", undefined, { lookup: publicLookup });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/fetch");
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].auth, "Bearer ds-key");
      assert.deepEqual(calls[0].body, { url: "https://example.com/article" });
      assert.deepEqual(page, {
        url: "https://example.com/article",
        title: "Example article",
        content: "# Example article\n\nBody.",
        error: null,
      });
    });
  });
});

test("DeepSeek Fetch redacts errors, returns null for empty content, and refuses private targets", async () => {
  await withConfig({ deepseekApiKey: "ds-secret" }, async () => {
    const responses = [
      new Response(JSON.stringify({ error: { message: "policy rejected ds-secret" } }), { status: 403 }),
      new Response(JSON.stringify({ title: "empty", content: "" }), { status: 200 }),
    ];
    const calls = [];
    await withMockFetch(async (url) => {
      calls.push(String(url));
      return responses.shift();
    }, async () => {
      await assert.rejects(
        extractWithDeepSeek("https://example.com/x", undefined, { lookup: publicLookup }),
        (error) => /DeepSeek Fetch error 403: policy rejected \[redacted\]/.test(String(error)) && !/ds-secret/.test(String(error)),
      );
      const empty = await extractWithDeepSeek("https://example.com/y", undefined, { lookup: publicLookup });
      assert.equal(empty, null);
      await assert.rejects(
        extractWithDeepSeek("http://127.0.0.1/admin", undefined, { lookup: publicLookup }),
        /Blocked internal address/,
      );
      assert.deepEqual(calls, ["https://api.deepseek.com/v1/tools/fetch", "https://api.deepseek.com/v1/tools/fetch"]);
    });
  });
});

test("DeepSeek Fetch normalizes safe Markdown escapes while preserving code and link escapes", async () => {
  const escaped = [
    "\\# Heading",
    "PARAM \\| VALUE",
    "https\\:\\/\\/example.com\\/a",
    "\\*literal\\* and \\`code\\` and \\[link\\]",
    "`\\# inline code`",
    "```",
    "\\# fenced",
    "```",
  ].join("\n");

  assert.equal(normalizeDeepSeekMarkdown(escaped), [
    "# Heading",
    "PARAM | VALUE",
    "https://example.com/a",
    "\\*literal\\* and \\`code\\` and \\[link\\]",
    "`\\# inline code`",
    "```",
    "\\# fenced",
    "```",
  ].join("\n"));

  const fenced = ["````", "```", "const re = /\\\\./;", "```", "````", "\\# outside"].join("\n");
  assert.equal(normalizeDeepSeekMarkdown(fenced), ["````", "```", "const re = /\\\\./;", "```", "````", "# outside"].join("\n"));

  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    await withMockFetch(async () => new Response(JSON.stringify({ title: "Article", content: escaped }), { status: 200 }), async () => {
      const page = await extractWithDeepSeek("https://example.com/article", undefined, { lookup: publicLookup });
      assert.equal(page.content, normalizeDeepSeekMarkdown(escaped));
    });
  });
});

test("DeepSeek Fetch rejects error shells but keeps short valid pages", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    const shell = "Search / Fetch API is now available. \\# Page Not Found We could not find what you were looking for.";
    const laterContent = "# HTTP status codes\n\n## 404 Not Found\n\nA real short page.\n\n```\n# 404 Not Found\n```";
    const responses = [
      new Response(JSON.stringify({ title: "Page Not Found", content: shell }), { status: 200 }),
      new Response(JSON.stringify({ title: "Bilibili", content: "Short but valid article body." }), { status: 200 }),
      new Response(JSON.stringify({ title: "404 Not Found - HTTP", content: "A real short reference page." }), { status: 200 }),
      new Response(JSON.stringify({ title: "HTTP status codes", content: laterContent }), { status: 200 }),
    ];
    await withMockFetch(async () => responses.shift(), async () => {
      const missing = await extractWithDeepSeek("https://example.com/missing", undefined, { lookup: publicLookup });
      const short = await extractWithDeepSeek("https://example.com/short", undefined, { lookup: publicLookup });
      const titledLikeError = await extractWithDeepSeek("https://example.com/reference", undefined, { lookup: publicLookup });
      const laterErrorHeading = await extractWithDeepSeek("https://example.com/status-codes", undefined, { lookup: publicLookup });
      assert.equal(missing, null);
      assert.equal(short.content, "Short but valid article body.");
      assert.equal(titledLikeError.content, "A real short reference page.");
      assert.equal(laterErrorHeading.title, "HTTP status codes");
    });
  });
});

test("DeepSeek rejects malformed Fetch response shapes", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    const responses = [
      new Response(JSON.stringify(["not", "an", "object"]), { status: 200 }),
      new Response("not json", { status: 200 }),
    ];
    await withMockFetch(async () => responses.shift(), async () => {
      await assert.rejects(
        extractWithDeepSeek("https://example.com/a", undefined, { lookup: publicLookup }),
        /unexpected response shape/,
      );
      await assert.rejects(
        extractWithDeepSeek("https://example.com/b", undefined, { lookup: publicLookup }),
        /returned invalid JSON/,
      );
    });
  });
});
