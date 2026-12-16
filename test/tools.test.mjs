import assert from "node:assert/strict";
import { test } from "node:test";
import { runFetchContent, runWebSearch } from "../dist/tools.js";
import { withConfig, withMockFetch } from "./helpers.mjs";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

test("runWebSearch formats single-query results and returns structured data", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    await withMockFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.query, "webmux test");
      return json({ results: [
        { title: "First", url: "https://example.com/1", summary: "First snippet" },
        { title: "Second", url: "https://example.com/2", snippet: "Second snippet" },
      ] });
    }, async () => {
      const result = await runWebSearch({ query: "webmux test" });
      assert.match(result.text, /^\*\*Provider:\*\* DeepSeek/);
      assert.match(result.text, /1\. First\nFirst snippet\nSource: https:\/\/example\.com\/1/);
      assert.match(result.text, /2\. Second\nSecond snippet\nSource: https:\/\/example\.com\/2/);
      assert.equal(result.data.provider, "deepseek");
      assert.equal(result.data.queries.length, 1);
      assert.equal(result.data.queries[0].results.length, 2);
      assert.equal(result.data.queries[0].results[0].title, "First");
    });
  });
});

test("runWebSearch runs multiple queries, reports partial failures, and throws when all fail", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    await withMockFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.query === "bad") return json({ error: { message: "boom" } }, 500);
      if (body.query === "other-bad") return json({ error: { message: "boom2" } }, 500);
      return json({ results: [{ title: "Good", url: "https://example.com/good", summary: "ok" }] });
    }, async () => {
      const partial = await runWebSearch({ query: "good", queries: ["bad"] });
      assert.match(partial.text, /## Query: "good"/);
      assert.match(partial.text, /## Query: "bad"/);
      assert.match(partial.text, /Error: DeepSeek error 500: boom/);
      assert.equal(partial.data.queries[0].results.length, 1);
      assert.equal(partial.data.queries[1].error, "DeepSeek error 500: boom");

      await assert.rejects(
        runWebSearch({ queries: ["bad", "other-bad"] }),
        /\[bad\] DeepSeek error 500: boom\n\[other-bad\] DeepSeek error 500: boom2/,
      );
      await assert.rejects(runWebSearch({ query: "bad" }), /^Error: DeepSeek error 500: boom$|DeepSeek error 500: boom/);
      await assert.rejects(runWebSearch({}), /Provide a non-empty query or queries/);
    });
  });
});

test("runWebSearch includeContent requests content and respects the output budget", async () => {
  await withConfig({ deepseekApiKey: "ds-key", maxInlineContentChars: 1000 }, async () => {
    const bodies = [];
    await withMockFetch(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return json({ results: [
        { title: "Alpha", url: "https://example.com/a", summary: "alpha snippet", content: "a".repeat(2000) },
        { title: "Beta", url: "https://example.com/b", summary: "beta snippet", content: "b".repeat(2000) },
      ] });
    }, async () => {
      const result = await runWebSearch({ query: "q", includeContent: true });
      assert.equal(bodies[0].need_content, true);
      assert.match(result.text, /## Page content/);
      assert.match(result.text, /### Alpha/);
      assert.match(result.text, /\[Content truncated: showing \d+ of 2000 characters/);
      assert.match(result.text, /\[Content omitted: output limit of 1000 characters reached/);
      assert.ok(result.text.length < 2500, `text too long: ${result.text.length}`);
      assert.equal(result.data.queries[0].inlineContent[0].content.length, 2000);
    });
  });
});

test("runFetchContent single URL pages with offset and maxChars", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    const content = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    await withMockFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.url !== "https://example.com/page") return json({ error: { message: "unexpected url" } }, 400);
      return json({ title: "Example Page", content });
    }, async () => {
      const first = await runFetchContent({ url: "https://example.com/page", maxChars: 1000 }, undefined, { lookup: publicLookup });
      assert.match(first.text, /^Title: Example Page\nURL: https:\/\/example\.com\/page/);
      assert.match(first.text, /Showing characters 0-1000 of 5000\./);
      assert.match(first.text, /Truncated\. Call fetch_content again with offset=1000 to read more\./);
      assert.equal(first.data.pages[0].chars, 5000);
      assert.equal(first.data.pages[0].offset, 0);
      assert.equal(first.data.pages[0].truncated, true);
      assert.equal(first.data.pages[0].content, content.slice(0, 1000));

      const second = await runFetchContent({ url: "https://example.com/page", maxChars: 1000, offset: 1000 }, undefined, { lookup: publicLookup });
      assert.match(second.text, /Showing characters 1000-2000 of 5000\./);
      assert.match(second.text, /offset=2000/);
      assert.equal(second.data.pages[0].content, content.slice(1000, 2000));

      const last = await runFetchContent({ url: "https://example.com/page", maxChars: 1000, offset: 4500 }, undefined, { lookup: publicLookup });
      assert.match(last.text, /Showing characters 4500-5000 of 5000\./);
      assert.doesNotMatch(last.text, /Truncated\./);
      assert.equal(last.data.pages[0].truncated, false);

      const past = await runFetchContent({ url: "https://example.com/page", maxChars: 1000, offset: 9999 }, undefined, { lookup: publicLookup });
      assert.match(past.text, /Offset 9999 is at or past the end of the content \(5000 characters\)\./);
      assert.match(past.text, /Requested offset 9999 was clamped to 5000\./);
    });
  });
});

test("runFetchContent multiple URLs shares the budget and reports partial failures", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    await withMockFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.url === "https://example.com/a") return json({ title: "Alpha", content: "A".repeat(2000) });
      if (body.url === "https://example.com/b") return json({ title: "Beta", content: "B".repeat(2000) });
      if (body.url === "https://example.com/c") return json({ error: { message: "nope" } }, 500);
      return json({ error: { message: "unexpected" } }, 400);
    }, async () => {
      const result = await runFetchContent({
        urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"],
        maxChars: 2000,
      }, undefined, { lookup: publicLookup });
      assert.match(result.text, /^## Fetched URLs/);
      assert.match(result.text, /### 1\. Alpha/);
      assert.match(result.text, /### 2\. Beta/);
      assert.match(result.text, /### 3\. https:\/\/example\.com\/c\nError: DeepSeek Fetch error 500: nope/);
      assert.match(result.text, /Showing characters 0-1000 of 2000\./);
      assert.equal(result.data.pages.length, 3);
      assert.equal(result.data.pages[0].content, "A".repeat(1000));
      assert.equal(result.data.pages[1].content, "B".repeat(1000));
      assert.equal(result.data.pages[2].error, "DeepSeek Fetch error 500: nope");

      await assert.rejects(
        runFetchContent({ urls: ["https://example.com/c", "https://example.com/c2"], maxChars: 2000 }, undefined, { lookup: publicLookup }),
        /https:\/\/example\.com\/c: DeepSeek Fetch error 500: nope\nhttps:\/\/example\.com\/c2: DeepSeek Fetch error 400: unexpected/,
      );
      await assert.rejects(runFetchContent({}, undefined, { lookup: publicLookup }), /Provide a non-empty url or urls/);
    });
  });
});

test("runFetchContent blocks private targets and reports unusable pages", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async () => {
    await withMockFetch(async () => new Response("unexpected", { status: 500 }), async () => {
      await assert.rejects(
        runFetchContent({ url: "http://127.0.0.1/secret" }, undefined, { lookup: publicLookup }),
        /Blocked internal address/,
      );
    });
    await withMockFetch(async () => json({ title: "empty", content: "   " }), async () => {
      await assert.rejects(
        runFetchContent({ url: "https://example.com/empty" }, undefined, { lookup: publicLookup }),
        /No readable content returned/,
      );
    });
  });
});
