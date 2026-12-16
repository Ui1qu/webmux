import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getConfigPath,
  getMaxInlineContentChars,
  loadConfig,
  resolveDeepSeekApiKey,
  resolveDeepSeekBaseUrl,
  resolveXaiApiKey,
  resolveXaiEndpoint,
  resolveXaiSearchModel,
  resolveXaiSearchTimeoutMs,
  resolveXaiSearchTools,
} from "../dist/config.js";
import { withConfig, withEnv } from "./helpers.mjs";

test("getConfigPath prefers WEBMUX_CONFIG and falls back to the platform config dir", async () => {
  await withEnv("WEBMUX_CONFIG", "/tmp/custom-webmux.json", async () => {
    assert.equal(getConfigPath(), "/tmp/custom-webmux.json");
  });
  await withEnv("WEBMUX_CONFIG", "", async () => {
    const path = getConfigPath();
    assert.match(path, /webmux[\\/]config\.json$/);
  });
});

test("loadConfig handles missing, invalid, and non-object files", async () => {
  await withConfig({ deepseekApiKey: "ds-key" }, async ({ path }) => {
    assert.deepEqual(loadConfig(), { deepseekApiKey: "ds-key" });
    await withEnv("WEBMUX_CONFIG", `${path}.missing`, async () => {
      assert.deepEqual(loadConfig(), {});
    });
  });
  await withConfig([], async () => {
    assert.throws(() => loadConfig(), /expected a JSON object/);
  });
});

test("resolveDeepSeekApiKey: env wins over literal config, $VAR references work, missing env throws", async () => {
  await withConfig({ deepseekApiKey: "config-key" }, async () => {
    assert.equal(resolveDeepSeekApiKey(), "config-key");
    await withEnv("DEEPSEEK_API_KEY", "env-key", async () => {
      assert.equal(resolveDeepSeekApiKey(), "env-key");
    });
  });

  await withConfig({ deepseekApiKey: "$MY_DS_KEY" }, async () => {
    await withEnv("DEEPSEEK_API_KEY", "ignored", async () => {
      await withEnv("MY_DS_KEY", "referenced-key", async () => {
        assert.equal(resolveDeepSeekApiKey(), "referenced-key");
      });
      await withEnv("MY_DS_KEY", undefined, async () => {
        assert.throws(() => resolveDeepSeekApiKey(), /MY_DS_KEY.*empty or not set/);
      });
    });
  });

  await withConfig({ deepseekApiKey: "${MY_DS_KEY}" }, async () => {
    await withEnv("MY_DS_KEY", "braced-key", async () => {
      assert.equal(resolveDeepSeekApiKey(), "braced-key");
    });
  });

  await withConfig({ deepseekApiKey: "$NOT A REF" }, async () => {
    assert.throws(() => resolveDeepSeekApiKey(), /invalid environment reference/);
  });

  await withConfig({}, async () => {
    assert.equal(resolveDeepSeekApiKey(), null);
  });
});

test("resolveDeepSeekBaseUrl validates and normalizes the API root", async () => {
  await withConfig({}, async () => {
    assert.equal(resolveDeepSeekBaseUrl(), "https://api.deepseek.com");
  });
  await withConfig({ deepseekBaseUrl: "https://gateway.example.com/ds/v1/" }, async () => {
    assert.equal(resolveDeepSeekBaseUrl(), "https://gateway.example.com/ds");
  });
  await withConfig({ deepseekBaseUrl: "http://127.0.0.1:8080/v1" }, async () => {
    assert.equal(resolveDeepSeekBaseUrl(), "http://127.0.0.1:8080");
  });
  for (const bad of ["http://example.com", "https://user:pass@example.com", "https://example.com/?x=1", "not a url"]) {
    await withConfig({ deepseekBaseUrl: bad }, async () => {
      assert.throws(() => resolveDeepSeekBaseUrl(), /deepseekBaseUrl/);
    });
  }
});

test("xAI credential resolution mirrors DeepSeek: env wins, $VAR references work, missing throws", async () => {
  await withConfig({ xaiApiKey: "xai-config-key" }, async () => {
    assert.equal(resolveXaiApiKey(), "xai-config-key");
    await withEnv("XAI_API_KEY", "xai-env-key", async () => {
      assert.equal(resolveXaiApiKey(), "xai-env-key");
    });
  });
  await withConfig({ xaiApiKey: "$MY_XAI_KEY" }, async () => {
    await withEnv("MY_XAI_KEY", "xai-referenced", async () => {
      assert.equal(resolveXaiApiKey(), "xai-referenced");
    });
    await withEnv("MY_XAI_KEY", undefined, async () => {
      assert.throws(() => resolveXaiApiKey(), /MY_XAI_KEY.*empty or not set/);
    });
  });
  await withConfig({}, async () => {
    assert.equal(resolveXaiApiKey(), null);
  });
});

test("resolveXaiEndpoint prefers xaiResponsesUrl and otherwise normalizes xaiBaseUrl", async () => {
  await withConfig({}, async () => {
    assert.equal(resolveXaiEndpoint(), "https://api.x.ai/v1/responses");
  });
  await withConfig({ xaiBaseUrl: "https://gateway.example.com/xai/v1/" }, async () => {
    assert.equal(resolveXaiEndpoint(), "https://gateway.example.com/xai/v1/responses");
  });
  await withConfig({ xaiBaseUrl: "http://127.0.0.1:9000" }, async () => {
    assert.equal(resolveXaiEndpoint(), "http://127.0.0.1:9000/v1/responses");
  });
  await withConfig({ xaiBaseUrl: "https://gateway.example.com/xai", xaiResponsesUrl: "http://localhost:9000/custom/responses" }, async () => {
    assert.equal(resolveXaiEndpoint(), "http://localhost:9000/custom/responses");
  });
  for (const bad of ["http://example.com", "https://user:pass@example.com", "https://example.com/?x=1", "nope"]) {
    await withConfig({ xaiBaseUrl: bad }, async () => {
      assert.throws(() => resolveXaiEndpoint(), /xaiBaseUrl/);
    });
  }
  for (const bad of ["", "ftp://example.com/responses", "https://user:pass@example.com/responses"]) {
    await withConfig({ xaiResponsesUrl: bad }, async () => {
      assert.throws(() => resolveXaiEndpoint(), /xaiResponsesUrl/);
    });
  }
});

test("resolveXaiSearchModel, timeout, and tools validate and default", async () => {
  await withConfig({}, async () => {
    assert.equal(resolveXaiSearchModel(), undefined);
    assert.equal(resolveXaiSearchTimeoutMs(), 60000);
    assert.deepEqual(resolveXaiSearchTools(), ["web_search"]);
  });
  await withConfig({ xaiSearchModel: " grok-custom ", xaiSearchTimeoutMs: 999999, xaiSearchTools: ["web_search", "x_search"] }, async () => {
    assert.equal(resolveXaiSearchModel(), "grok-custom");
    assert.equal(resolveXaiSearchTimeoutMs(), 600000);
    assert.deepEqual(resolveXaiSearchTools(), ["web_search", "x_search"]);
  });
  await withConfig({ xaiSearchModel: "  " }, async () => {
    assert.throws(() => resolveXaiSearchModel(), /xaiSearchModel/);
  });
  for (const bad of [0, -1, 1.5, "60000"]) {
    await withConfig({ xaiSearchTimeoutMs: bad }, async () => {
      assert.throws(() => resolveXaiSearchTimeoutMs(), /xaiSearchTimeoutMs/);
    });
  }
  for (const bad of [[], ["bogus"], ["web_search", "web_search"], "web_search"]) {
    await withConfig({ xaiSearchTools: bad }, async () => {
      assert.throws(() => resolveXaiSearchTools(), /xaiSearchTools/);
    });
  }
});

test("getMaxInlineContentChars applies defaults and bounds", async () => {
  await withConfig({}, async () => {
    assert.equal(getMaxInlineContentChars(), 30000);
  });
  await withConfig({ maxInlineContentChars: 5000 }, async () => {
    assert.equal(getMaxInlineContentChars(), 5000);
  });
  await withConfig({ maxInlineContentChars: 10 }, async () => {
    assert.equal(getMaxInlineContentChars(), 30000);
  });
  await withConfig({ maxInlineContentChars: 999999 }, async () => {
    assert.equal(getMaxInlineContentChars(), 200000);
  });
  await withConfig({ maxInlineContentChars: 1500.5 }, async () => {
    assert.equal(getMaxInlineContentChars(), 30000);
  });
});
