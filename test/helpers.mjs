import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Writes a temporary config file, points WEBMUX_CONFIG at it, and clears DEEPSEEK_API_KEY. */
export async function withConfig(config, run) {
  const dir = await mkdtemp(join(tmpdir(), "webmux-test-"));
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify(config) + "\n", "utf8");
  const previousConfig = process.env.WEBMUX_CONFIG;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  const previousXaiKey = process.env.XAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.XAI_API_KEY;
  process.env.WEBMUX_CONFIG = path;
  try {
    return await run({ dir, path });
  } finally {
    if (previousConfig === undefined) delete process.env.WEBMUX_CONFIG;
    else process.env.WEBMUX_CONFIG = previousConfig;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    if (previousXaiKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousXaiKey;
    await rm(dir, { recursive: true, force: true });
  }
}

export async function withMockFetch(impl, run) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

export async function withEnv(name, value, run) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}
