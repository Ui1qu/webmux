import assert from "node:assert/strict";
import { test } from "node:test";
import { runXaiFetchContent, runXaiWebSearch } from "../dist/tools.js";
import { extractWithXai, searchWithXai } from "../dist/xai.js";
import { withConfig, withEnv, withMockFetch } from "./helpers.mjs";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function searchPayload({ answer, annotations = [], sources = [], citations } = {}) {
  const output = [];
  if (sources.length > 0) {
    output.push({ type: "web_search_call", action: { type: "search", query: "q", sources } });
  }
  if (answer !== undefined) {
    output.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: answer, ...(annotations.length ? { annotations } : {}) }],
    });
  }
  return { output, ...(citations !== undefined ? { citations } : {}) };
}

test("xAI web search sends the minimal Responses body and maps answer plus cited sources", async () => {
  await withConfig({ xaiApiKey: "xai-key" }, async () => {
    const calls = [];
    await withMockFetch(async (url, init) => {
      calls.push({
        url: String(url),
        method: init.method,
        auth: new Headers(init.headers).get("authorization"),
        contentType: new Headers(init.headers).get("content-type"),
        body: JSON.parse(init.body),
      });
      return json({
        output: [
          { type: "web_search_call", action: { type: "search", sources: [{ url: "https://fallback.example/a", title: "Fallback A" }] } },
          {
            type: "message",
            role: "assistant",
            content: [{
              type: "output_text",
              text: "Grok says hello. [1](https://annotated.example/1)",
              annotations: [
                { type: "url_citation", url: "https://annotated.example/1", title: "Annotated One", start_index: 0, end_index: 16 },
                { type: "url_citation", url: "https://annotated.example/1", title: "Duplicate", start_index: 0, end_index: 5 },
                { type: "url_citation", url: "file:///tmp/x", title: "Bad scheme", start_index: 0, end_index: 5 },
              ],
            }],
          },
        ],
        citations: ["https://cited.example/2"],
      });
    }, async () => {
      const result = await searchWithXai("what is new", {
        numResults: 10,
        recencyFilter: "week",
        domainFilter: ["example.com", "-spam.example.com"],
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.x.ai/v1/responses");
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].auth, "Bearer xai-key");
      assert.equal(calls[0].contentType, "application/json");
      assert.deepEqual(Object.keys(calls[0].body).sort(), ["input", "model", "tools"]);
      assert.equal(calls[0].body.model, "grok-4.5");
      assert.deepEqual(calls[0].body.tools, [{ type: "web_search" }]);
      assert.match(calls[0].body.input, /what is new$/);
      assert.match(calls[0].body.input, /Prefer sources from the past week\./);
      assert.match(calls[0].body.input, /Prefer around 10 distinct sources\./);
      assert.match(calls[0].body.input, /Only use sources from: example\.com\./);
      assert.match(calls[0].body.input, /Do not use sources from: spam\.example\.com\./);

      assert.equal(result.answer, "Grok says hello. [1](https://annotated.example/1)");
      assert.deepEqual(result.results.map((entry) => entry.url), [
        "https://annotated.example/1",
        "https://fallback.example/a",
        "https://cited.example/2",
      ]);
      assert.equal(result.results[0].title, "Annotated One");
      assert.match(result.results[0].snippet, /Grok says hello\./);
      assert.equal(result.results[1].title, "Fallback A");
      assert.equal(result.results[2].title, "https://cited.example/2");
    });
  });
});

test("xAI search honors xaiSearchModel, xaiSearchTools, and XAI_API_KEY", async () => {
  await withConfig({ xaiApiKey: "k", xaiSearchModel: "grok-custom", xaiSearchTools: ["web_search", "x_search"] }, async () => {
    const bodies = [];
    await withMockFetch(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return json(searchPayload({ answer: "ok" }));
    }, async () => {
      await searchWithXai("q");
    });
    assert.equal(bodies[0].model, "grok-custom");
    assert.deepEqual(bodies[0].tools, [{ type: "web_search" }, { type: "x_search" }]);
    assert.match(bodies[0].input, /Search the web and X/);
  });

  await withConfig({ xaiApiKey: "k", xaiSearchTools: ["x_search"] }, async () => {
    const bodies = [];
    await withMockFetch(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return json(searchPayload({ answer: "ok" }));
    }, async () => {
      await searchWithXai("q");
    });
    assert.equal(bodies[0].model, "grok-4.6");
    assert.deepEqual(bodies[0].tools, [{ type: "x_search" }]);
    assert.match(bodies[0].input, /Search X and answer/);
  });

  await withConfig({}, async () => {
    await assert.rejects(searchWithXai("q"), /xAI API key not found/);
    const auths = [];
    await withEnv("XAI_API_KEY", "xai-env-key", async () => {
      await withMockFetch(async (_url, init) => {
        auths.push(new Headers(init.headers).get("authorization"));
        return json(searchPayload({ answer: "ok" }));
      }, async () => {
        await searchWithXai("q");
      });
    });
    assert.deepEqual(auths, ["Bearer xai-env-key"]);
  });
});

test("xAI errors are redacted and malformed responses are rejected", async () => {
  await withConfig({ xaiApiKey: "xai-secret" }, async () => {
    const responses = [
      json({ error: { message: "bad key xai-secret" } }, 403),
      new Response("not json"),
      json({ output: [] }),
      json(["weird"]),
    ];
    await withMockFetch(async () => responses.shift(), async () => {
      const errors = [];
      for (let i = 0; i < 4; i++) {
        try {
          await searchWithXai("q");
        } catch (error) {
          errors.push(String(error));
        }
      }
      const [forbidden, invalidJson, empty, shape] = errors;
      assert.match(forbidden, /xAI API error 403: bad key \[redacted\]/);
      assert.doesNotMatch(forbidden, /xai-secret/);
      assert.match(invalidJson, /xAI API returned invalid JSON/);
      assert.match(empty, /xAI web_search returned no answer or sources/);
      assert.match(shape, /xAI returned an unexpected response shape/);
    });
  });
});

test("xAI fetch reads a URL through web_search browsing and maps the extracted content", async () => {
  await withConfig({ xaiApiKey: "xai-key" }, async () => {
    const calls = [];
    await withMockFetch(async (url, init) => {
      calls.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body) });
      return json({
        output: [
          { type: "web_search_call", action: { type: "open_page", url: "https://example.com/article" } },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "# Example article\n\nBody." }] },
        ],
        citations: [{ url: "https://example.com/article", title: "Example Article" }],
      });
    }, async () => {
      const page = await extractWithXai("https://example.com/article", undefined, { lookup: publicLookup });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.x.ai/v1/responses");
      assert.equal(calls[0].auth, "Bearer xai-key");
      assert.deepEqual(Object.keys(calls[0].body).sort(), ["input", "model", "tools"]);
      assert.equal(calls[0].body.model, "grok-4.5");
      assert.deepEqual(calls[0].body.tools, [{ type: "web_search" }]);
      assert.ok(calls[0].body.input.startsWith("Open and read the web page at https://example.com/article."));
      assert.match(calls[0].body.input, /Use the web_search tool to browse the page\./);
      assert.deepEqual(page, {
        url: "https://example.com/article",
        title: "Example Article",
        content: "# Example article\n\nBody.",
        error: null,
      });
    });
  });
});

test("xAI fetch blocks private targets, returns null for empty answers, and redacts errors", async () => {
  await withConfig({ xaiApiKey: "xai-secret" }, async () => {
    let called = false;
    await withMockFetch(async () => {
      called = true;
      return json({ error: { message: "unexpected" } }, 500);
    }, async () => {
      await assert.rejects(
        extractWithXai("http://127.0.0.1/admin", undefined, { lookup: publicLookup }),
        /Blocked internal address/,
      );
    });
    assert.equal(called, false);

    const responses = [
      json({ output: [] }),
      json({ output: [], output_text: "Plain output_text answer." }),
    ];
    await withMockFetch(async (url) => {
      const target = String(url);
      assert.equal(target, "https://api.x.ai/v1/responses");
      return responses.shift();
    }, async () => {
      // First response has an empty output -> null.
      assert.equal(await extractWithXai("https://example.com/empty", undefined, { lookup: publicLookup }), null);

      const fallback = await extractWithXai("https://93.184.216.34/fallback", undefined, { lookup: publicLookup });
      assert.equal(fallback.content, "Plain output_text answer.");
      assert.equal(fallback.title, "93.184.216.34");
    });
  });

  await withConfig({ xaiApiKey: "xai-secret" }, async () => {
    await withMockFetch(async () => json({ error: { message: "policy rejected xai-secret" } }, 403), async () => {
      await assert.rejects(
        extractWithXai("https://example.com/x", undefined, { lookup: publicLookup }),
        (error) => /xAI API error 403: policy rejected \[redacted\]/.test(String(error)) && !/xai-secret/.test(String(error)),
      );
    });
  });
});

test("runXaiWebSearch formats the generated answer and sources, and reports partial failures", async () => {
  await withConfig({ xaiApiKey: "xai-key" }, async () => {
    await withMockFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      const query = body.input.split("\n\n").pop();
      if (query.startsWith("bad")) return json({ error: { message: "boom" } }, 500);
      return json(searchPayload({
        answer: `Grok answer for ${query}`,
        annotations: [{ type: "url_citation", url: "https://example.com/src", title: "Source One", start_index: 0, end_index: 4 }],
      }));
    }, async () => {
      const result = await runXaiWebSearch({ query: "hello grok" });
      assert.match(result.text, /^\*\*Provider:\*\* xAI/);
      assert.match(result.text, /Grok answer for hello grok/);
      assert.match(result.text, /### Sources/);
      assert.match(result.text, /1\. Source One/);
      assert.match(result.text, /Source: https:\/\/example\.com\/src/);
      assert.equal(result.data.provider, "xai");
      assert.equal(result.data.queries[0].answer, "Grok answer for hello grok");
      assert.equal(result.data.queries[0].results[0].url, "https://example.com/src");

      const partial = await runXaiWebSearch({ query: "ok", queries: ["bad"] });
      assert.match(partial.text, /## Query: "ok"/);
      assert.match(partial.text, /## Query: "bad"/);
      assert.match(partial.text, /Error: xAI API error 500: boom/);
      assert.equal(partial.data.queries[1].error, "xAI API error 500: boom");

      await assert.rejects(
        runXaiWebSearch({ queries: ["bad", "bad2"] }),
        /\[bad\] xAI API error 500: boom\n\[bad2\] xAI API error 500: boom/,
      );
      await assert.rejects(runXaiWebSearch({}), /Provide a non-empty query or queries/);
    });
  });
});

test("runXaiFetchContent pages long content, shares a multi-URL budget, and reports partial failures", async () => {
  await withConfig({ xaiApiKey: "xai-key" }, async () => {
    const contentByUrl = new Map([
      ["https://example.com/a", "A".repeat(3000)],
      ["https://example.com/b", "B".repeat(2000)],
    ]);
    await withMockFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      const match = body.input.match(/Open and read the web page at (\S+)\./);
      const target = match?.[1];
      if (target === "https://example.com/c") return json({ error: { message: "nope" } }, 500);
      const content = contentByUrl.get(target);
      if (content === undefined) return json({ error: { message: "unexpected" } }, 400);
      return json({
        output: [{ type: "message", content: [{ type: "output_text", text: content }] }],
        citations: [{ url: target, title: `Title ${target.slice(-1).toUpperCase()}` }],
      });
    }, async () => {
      const single = await runXaiFetchContent({ url: "https://example.com/a", maxChars: 1000 }, undefined, { lookup: publicLookup });
      assert.match(single.text, /^Title: Title A\nURL: https:\/\/example\.com\/a/);
      assert.match(single.text, /Showing characters 0-1000 of 3000\./);
      assert.match(single.text, /Truncated\. Call xai_fetch_content again with offset=1000 to read more\./);
      assert.equal(single.data.provider, "xai");
      assert.equal(single.data.pages[0].content, "A".repeat(1000));
      assert.equal(single.data.pages[0].chars, 3000);
      assert.equal(single.data.pages[0].truncated, true);

      const multi = await runXaiFetchContent({
        urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"],
        maxChars: 2000,
      }, undefined, { lookup: publicLookup });
      assert.match(multi.text, /^## Fetched URLs/);
      assert.match(multi.text, /### 1\. Title A/);
      assert.match(multi.text, /### 2\. Title B/);
      assert.match(multi.text, /### 3\. https:\/\/example\.com\/c\nError: xAI API error 500: nope/);
      assert.match(multi.text, /Call xai_fetch_content with urls: \["https:\/\/example\.com\/a"\], offset=1000/);
      assert.equal(multi.data.pages[0].content, "A".repeat(1000));
      assert.equal(multi.data.pages[1].content, "B".repeat(1000));
      assert.equal(multi.data.pages[2].error, "xAI API error 500: nope");

      await assert.rejects(
        runXaiFetchContent({ url: "https://example.com/c" }, undefined, { lookup: publicLookup }),
        /xAI API error 500: nope/,
      );
      await assert.rejects(runXaiFetchContent({}, undefined, { lookup: publicLookup }), /Provide a non-empty url or urls/);
    });

    await withMockFetch(async () => json({ output: [] }), async () => {
      await assert.rejects(
        runXaiFetchContent({ url: "https://example.com/empty" }, undefined, { lookup: publicLookup }),
        /No readable content returned \(xAI could not read the page\)/,
      );
    });
  });
});
