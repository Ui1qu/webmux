import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRemoteUrl } from "../dist/ssrf.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

test("validateRemoteUrl rejects non-HTTP(S) protocols and internal hostnames", async () => {
  await assert.rejects(validateRemoteUrl("file:///etc/passwd"), /Only HTTP and HTTPS/);
  await assert.rejects(validateRemoteUrl("ftp://example.com/x"), /Only HTTP and HTTPS/);
  await assert.rejects(validateRemoteUrl("https://localhost/x"), /Blocked internal hostname/);
  await assert.rejects(validateRemoteUrl("https://api.localhost/x"), /Blocked internal hostname/);
  await assert.rejects(validateRemoteUrl("https://"), /Invalid URL/);
});

test("validateRemoteUrl blocks literal private and loopback addresses", async () => {
  for (const url of [
    "http://127.0.0.1/admin",
    "http://10.0.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://172.16.0.1/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[fe80::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/",
  ]) {
    await assert.rejects(validateRemoteUrl(url), /Blocked internal address/, url);
  }
  assert.ok(await validateRemoteUrl("https://93.184.216.34/page"));
});

test("validateRemoteUrl resolves hostnames and blocks private answers", async () => {
  const ok = await validateRemoteUrl("https://example.com/page", { lookup: publicLookup });
  assert.equal(ok.href, "https://example.com/page");

  await assert.rejects(
    validateRemoteUrl("https://internal.example/", { lookup: async () => [{ address: "10.0.0.5", family: 4 }] }),
    /Blocked internal address for internal\.example: 10\.0\.0\.5/,
  );

  await assert.rejects(
    validateRemoteUrl("https://dual.example/", {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "192.168.1.9", family: 4 }],
    }),
    /Blocked internal address/,
  );

  await assert.rejects(
    validateRemoteUrl("https://missing.example/", { lookup: async () => { throw new Error("ENOTFOUND"); } }),
    /Failed to resolve missing\.example: ENOTFOUND/,
  );
  await assert.rejects(
    validateRemoteUrl("https://empty.example/", { lookup: async () => [] }),
    /no addresses returned/,
  );
});

test("validateRemoteUrl honors allowRanges and allowLoopback", async () => {
  await assert.rejects(
    validateRemoteUrl("http://198.18.1.2/"),
    /Blocked internal address.*198\.18\.0\.0\/15/,
  );
  assert.ok(await validateRemoteUrl("http://198.18.1.2/", { allowRanges: ["198.18.0.0/15"] }));
  await assert.rejects(
    validateRemoteUrl("http://198.18.1.2/", { allowRanges: ["not-a-cidr"] }),
    /Invalid CIDR/,
  );
  await assert.rejects(validateRemoteUrl("http://localhost/"), /Blocked internal hostname/);
  assert.ok(await validateRemoteUrl("http://localhost/", { allowLoopback: true }));
  assert.ok(await validateRemoteUrl("http://127.0.0.1/", { allowLoopback: true }));
});
