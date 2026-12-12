import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildCandidates } from "../embedded/vpn-panel/worker/src/engine.js";

const user = { id: "9d2c7f70-5d7a-4e7a-9e77-4d8c1f2a3b4c", name: "site-user" };
const host = "zerynx-vless-prod.example.workers.dev";

test("embedded panel generates VLESS links on its mounted /panel/vless route", () => {
  const candidates = buildCandidates({ user, host, cleanIPs: ["1.1.1.1"], count: 10, path: "/panel/vless" });
  assert.equal(candidates.length, 2);
  for (const candidate of candidates) {
    const uri = new URL(candidate.link);
    assert.equal(uri.protocol, "vless:");
    assert.equal(uri.searchParams.get("path"), "/panel/vless");
    assert.equal(candidate.path, "/panel/vless");
  }
});

test("embedded panel UI is path-prefixed and does not depend on the independent repository at runtime", async () => {
  const html = await readFile(new URL("../embedded/vpn-panel/worker/public/index.html", import.meta.url), "utf8");
  const worker = await readFile(new URL("../embedded/vpn-panel/worker/src/index.js", import.meta.url), "utf8");
  assert.ok(html.includes("fetch('/panel'+path"));
  assert.ok(html.includes("/panel/assets/logo.svg"));
  assert.ok(worker.includes("PANEL_BOOTSTRAP_PASSWORD"));
  assert.ok(worker.includes("env.ALLOWED_ORIGINS"));
  assert.ok(worker.includes("originalPath.startsWith('/panel/')"));
  assert.ok(!worker.includes("CONFIG_ENGINE_ADMIN_TOKEN"));
});
