import { readFile, writeFile } from "node:fs/promises";

const accountId = process.env.CF_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN;
if (!accountId || !apiToken) {
  throw new Error("Missing CF_ACCOUNT_ID variable or CF_API_TOKEN secret. Add both to GitHub Actions before deployment.");
}

const base = "https://api.cloudflare.com/client/v4";
async function cf(path, options = {}) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response;
    let payload = {};
    try {
      response = await fetch(base + path, {
        ...options,
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
          ...(options.headers || {})
        },
        signal: AbortSignal.timeout(15000)
      });
      payload = await response.json().catch(() => ({}));
    } catch (error) {
      if (attempt === maxAttempts) throw new Error(`Cloudflare API network failure ${path}: ${String(error?.message || error)}`);
      const waitMs = Math.min(12000, 1000 * (2 ** (attempt - 1)));
      console.warn(`Cloudflare API network retry ${attempt}/${maxAttempts} for ${path}; waiting ${waitMs}ms.`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      continue;
    }

    if (response.ok && payload.success !== false) return payload.result;

    const errors = (payload.errors || []).map((item) => `${item.code || ""} ${item.message || ""}`.trim()).join("; ");
    const detail = errors || `HTTP ${response.status}`;
    // 9109 means the Cloudflare user behind the token was deactivated. Retrying
    // cannot repair account authorization and would only add avoidable API load.
    if (String(errors).includes("9109") || /user was deactivated/i.test(errors)) {
      throw new Error(`Cloudflare authentication is blocked because the token owner is deactivated (9109) at ${path}. Replace CF_API_TOKEN with a token created by an active member of the intended Cloudflare account; no automatic retry was attempted.`);
    }

    const transient = response.status === 429 || response.status >= 500 ||
      (payload.errors || []).some(item => Number(item.code) === 10429);
    if (!transient || attempt === maxAttempts) {
      throw new Error(`Cloudflare API ${response.status} ${path}: ${detail}`);
    }
    const retryAfter = Number(response.headers.get("retry-after") || 0);
    const waitMs = retryAfter > 0 ? Math.min(30000, retryAfter * 1000) : Math.min(20000, 1500 * (2 ** (attempt - 1)));
    console.warn(`Cloudflare API throttled/transient response for ${path}; retry ${attempt}/${maxAttempts} in ${waitMs}ms.`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  throw new Error(`Cloudflare API retry budget exhausted for ${path}`);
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

// Provision sequentially to avoid bursts that trigger Cloudflare account rate limits.
const d1Id = await ensureD1("zerynx-config-engine");
const rateLimitId = await ensureKv("zerynx-config-engine-rate-limit");
const botStateId = await ensureKv("zerynx-config-engine-state");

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
