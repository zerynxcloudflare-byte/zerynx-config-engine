import { readFile, writeFile } from "node:fs/promises";

const accountId = process.env.CF_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN;
if (!accountId || !apiToken) {
  throw new Error("Missing CF_ACCOUNT_ID variable or CF_API_TOKEN secret. Add both to GitHub Actions before deployment.");
}

const base = "https://api.cloudflare.com/client/v4";
async function cf(path, options = {}) {
  const response = await fetch(base + path, {
    ...options,
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.success === false) {
    const errors = (payload.errors || []).map((item) => item.message).join("; ");
    throw new Error(`Cloudflare API ${response.status} ${path}: ${errors || "request failed"}`);
  }
  return payload.result;
}

async function ensureD1(name) {
  const existing = await cf(`/accounts/${accountId}/d1/database?per_page=100`);
  const found = (existing || []).find((item) => item.name === name);
  if (found) return found.uuid;
  const created = await cf(`/accounts/${accountId}/d1/database`, {
    method: "POST",
    body: JSON.stringify({ name })
  });
  if (!created?.uuid) throw new Error(`Cloudflare did not return a D1 UUID for ${name}`);
  return created.uuid;
}

async function ensureKv(title) {
  const existing = await cf(`/accounts/${accountId}/storage/kv/namespaces?per_page=100`);
  const found = (existing || []).find((item) => item.title === title);
  if (found) return found.id;
  const created = await cf(`/accounts/${accountId}/storage/kv/namespaces`, {
    method: "POST",
    body: JSON.stringify({ title })
  });
  if (!created?.id) throw new Error(`Cloudflare did not return a KV namespace ID for ${title}`);
  return created.id;
}

const [d1Id, rateLimitId, botStateId] = await Promise.all([
  ensureD1("zerynx-config-engine"),
  ensureKv("zerynx-config-engine-rate-limit"),
  ensureKv("zerynx-config-engine-state")
]);

const template = await readFile("wrangler.template.toml", "utf8");
const config = template
  .replaceAll("__D1_DATABASE_ID__", d1Id)
  .replaceAll("__RATE_LIMIT_KV_ID__", rateLimitId)
  .replaceAll("__BOT_STATE_KV_ID__", botStateId);

if (config.includes("__D1_DATABASE_ID__") || config.includes("__RATE_LIMIT_KV_ID__") || config.includes("__BOT_STATE_KV_ID__")) {
  throw new Error("Cloudflare resource placeholders were not fully resolved.");
}
await writeFile("wrangler.toml", config, { mode: 0o600 });
console.log("Provisioned D1 and two KV namespaces; generated wrangler.toml for this deployment.");
console.log("D1 ID:", d1Id);
console.log("RATE_LIMIT KV ID:", rateLimitId);
console.log("BOT_STATE KV ID:", botStateId);
