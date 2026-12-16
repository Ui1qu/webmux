import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchWithCredentialRedirects } from "../dist/http.js";
import { withMockFetch } from "./helpers.mjs";

test("fetchWithCredentialRedirects strips credentials on cross-origin redirects and rewrites POST to GET", async () => {
  const calls = [];
  await withMockFetch(async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      auth: new Headers(init.headers).get("authorization"),
      contentType: new Headers(init.headers).get("content-type"),
      body: init.body,
      redirect: init.redirect,
    });
    if (String(url) === "https://api.example.com/start") {
      return new Response(null, { status: 302, headers: { location: "https://other.example.com/next" } });
    }
    return new Response("ok", { status: 200 });
  }, async () => {
    const response = await fetchWithCredentialRedirects(
      "https://api.example.com/start",
      { method: "POST", body: "{}", headers: { Authorization: "Bearer secret", "Content-Type": "application/json" } },
      ["Authorization"],
    );
    assert.equal(response.status, 200);
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Bearer secret");
  assert.equal(calls[0].redirect, "manual");
  assert.equal(calls[1].url, "https://other.example.com/next");
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].auth, null);
  assert.equal(calls[1].contentType, null);
  assert.equal(calls[1].body, undefined);
});

test("fetchWithCredentialRedirects keeps credentials on same-origin redirects and bounds redirects", async () => {
  const calls = [];
  await withMockFetch(async (url, init) => {
    calls.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    if (String(url).endsWith("/a")) return new Response(null, { status: 307, headers: { location: "/b" } });
    return new Response("done", { status: 200 });
  }, async () => {
    const response = await fetchWithCredentialRedirects(
      "https://api.example.com/a",
      { method: "POST", body: "{}", headers: { Authorization: "Bearer secret" } },
      ["Authorization"],
    );
    assert.equal(await response.text(), "done");
  });
  assert.equal(calls[1].url, "https://api.example.com/b");
  assert.equal(calls[1].auth, "Bearer secret");

  let count = 0;
  await withMockFetch(async (url) => {
    count++;
    if (count > 6) throw new Error("unbounded redirects");
    return new Response(null, { status: 302, headers: { location: `/loop-${count}` } });
  }, async () => {
    await assert.rejects(
      fetchWithCredentialRedirects("https://api.example.com/loop", { method: "GET", headers: { Authorization: "Bearer secret" } }, ["Authorization"]),
      /Too many API redirects/,
    );
  });
});
