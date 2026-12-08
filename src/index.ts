import { handleVlessWebSocket } from "./vless";

interface Env {
  DB?: D1Database;
  APP_ENV?: string;
  ALLOWED_ORIGINS?: string;
  ADMIN_API_TOKEN?: string;
  USAGE_INGEST_TOKEN?: string;
  RATE_LIMIT?: KVNamespace;
  BOT_STATE?: KVNamespace;
  NODE_HOST_ALLOWLIST?: string;
  MAX_REQUEST_BODY_BYTES?: string;
  RADAR_MAX_NODES?: string;
  RADAR_TIMEOUT_MS?: string;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const MAX_BODY_BYTES = 16_384;

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function getAllowedOrigins(env: Env): string[] {
  return (env.ALLOWED_ORIGINS || "https://zerynxit.github.io")
    .split(",").map((value) => value.trim()).filter(Boolean);
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get("Origin") || "";
  const allowed = getAllowedOrigins(env);
  if (!origin || !allowed.includes(origin)) return { "Vary": "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorized(request: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = request.headers.get("Authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  return constantTimeEqual(supplied, secret);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readJson(request: Request, env: Env): Promise<Record<string, unknown> | null> {
  const configuredLimit = Number(env.MAX_REQUEST_BODY_BYTES || MAX_BODY_BYTES);
  const maxBytes = Math.max(1024, Math.min(65_536, Number.isFinite(configuredLimit) ? configuredLimit : MAX_BODY_BYTES));
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > maxBytes) return null;
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function dbUnavailable(env: Env): Response | null {
  return env.DB ? null : json({ ok: false, error: "DATABASE_NOT_CONFIGURED" }, 503);
}

async function health(env: Env): Promise<Response> {
  const db = dbUnavailable(env);
  if (db) return db;
  try {
    await env.DB!.prepare("SELECT 1 AS ok").first();
    return json({
      ok: true,
      service: "ZERYNX Config Engine",
      status: "control_plane_operational",
      control_plane: "operational",
      data_plane: "vless_ws_tcp_implemented",
      config_generation: "real_vless_ws_tls",
      database: "connected",
      timestamp: new Date().toISOString()
    });
  } catch {
    return json({ ok: false, service: "ZERYNX Config Engine", database: "unavailable" }, 503);
  }
}

async function probeNodes(env: Env): Promise<void> {
  const db = dbUnavailable(env);
  if (db) return;
  const allowedHosts = new Set((env.NODE_HOST_ALLOWLIST || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));
  const configuredMax = Number(env.RADAR_MAX_NODES || 40);
  const maxNodes = Math.max(1, Math.min(40, Number.isFinite(configuredMax) ? Math.floor(configuredMax) : 40));
  const result = await env.DB!.prepare(
    "SELECT id, endpoint, health_path, enabled FROM nodes ORDER BY name LIMIT ?"
  ).bind(maxNodes).all<Record<string, unknown>>();
  const nodes = result.results || [];
  for (let offset = 0; offset < nodes.length; offset += 5) {
    const batch = nodes.slice(offset, offset + 5);
    await Promise.all(batch.map(async (node) => {
      const now = new Date().toISOString();
      if (node.enabled !== 1) {
        await env.DB!.prepare("UPDATE nodes SET status = 'disabled', last_check_at = ?, last_latency_ms = NULL, updated_at = ? WHERE id = ?")
          .bind(now, now, node.id).run();
        return;
      }
      try {
        const base = new URL(String(node.endpoint));
        if (base.protocol !== "https:" || !allowedHosts.has(base.hostname.toLowerCase())) {
          throw new Error("NODE_HOST_NOT_ALLOWLISTED");
        }
        const target = new URL(String(node.health_path || "/health"), base);
        if (target.origin !== base.origin) throw new Error("CROSS_ORIGIN_HEALTH_PATH");
        const started = Date.now();
        const configuredTimeout = Number(env.RADAR_TIMEOUT_MS || 3000);
        const timeoutMs = Math.max(1000, Math.min(5000, Number.isFinite(configuredTimeout) ? configuredTimeout : 3000));
        const response = await fetch(target.toString(), {
          method: "GET",
          headers: { "accept": "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error"
        });
        const latency = Date.now() - started;
        const status = response.ok ? "online" : "degraded";
        await env.DB!.prepare(
          "UPDATE nodes SET status = ?, last_check_at = ?, last_latency_ms = ?, last_error = ?, updated_at = ? WHERE id = ?"
        ).bind(status, now, latency, response.ok ? null : "HEALTH_HTTP_" + response.status, now, node.id).run();
        try { await response.body?.cancel(); } catch {}
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 100) : "HEALTH_CHECK_FAILED";
        await env.DB!.prepare(
          "UPDATE nodes SET status = 'offline', last_check_at = ?, last_latency_ms = NULL, last_error = ?, updated_at = ? WHERE id = ?"
        ).bind(now, reason, now, node.id).run();
      }
    }));
  }
}

async function radar(env: Env): Promise<Response> {
  const db = dbUnavailable(env);
  if (db) return db;
  try {
    const result = await env.DB!.prepare(
      "SELECT id, name, region, enabled, status, last_check_at, last_latency_ms FROM nodes ORDER BY name LIMIT 40"
    ).all<Record<string, unknown>>();
    return json({ ok: true, checked_at: new Date().toISOString(), total: result.results?.length || 0, nodes: result.results || [] });
  } catch {
    return json({ ok: false, error: "RADAR_QUERY_FAILED" }, 503);
  }
}

async function capacity(env: Env): Promise<Response> {
  const db = dbUnavailable(env);
  if (db) return db;
  try {
    const now = new Date().toISOString();
    const result = await env.DB!.prepare(
      "SELECT country_code, COUNT(*) AS active_accounts FROM subscriptions WHERE status = 'active' AND expires_at > ? AND (quota_bytes IS NULL OR used_bytes < quota_bytes) GROUP BY country_code"
    ).bind(now).all<{ country_code: string; active_accounts: number }>();
    const counts = new Map((result.results || []).map((row) => [row.country_code, Number(row.active_accounts || 0)]));
    return json({
      ok: true,
      checked_at: now,
      plans: [
        { country_code: "DE", quota_gb: 100, validity_days: 7, capacity: 25, active_accounts: counts.get("DE") || 0, issuance_enabled: false, availability: "provisioning_required" },
        { country_code: "GB", quota_gb: 50, validity_days: 7, capacity: 25, active_accounts: counts.get("GB") || 0, issuance_enabled: false, availability: "provisioning_required" }
      ]
    });
  } catch {
    return json({ ok: false, error: "CAPACITY_QUERY_FAILED" }, 503);
  }
}

async function upsertNode(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env);
  if (db) return db;
  const body = await readJson(request, env);
  if (!body) return json({ ok: false, error: "INVALID_JSON_OR_BODY_TOO_LARGE" }, 400);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const region = typeof body.region === "string" ? body.region.trim() : "unknown";
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
  const healthPath = typeof body.health_path === "string" ? body.health_path.trim() : "/health";
  const enabled = body.enabled === false ? 0 : 1;
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(id) || !name || name.length > 80 || region.length > 40 || healthPath.length > 120 || !healthPath.startsWith("/")) {
    return json({ ok: false, error: "INVALID_NODE_FIELDS" }, 400);
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return json({ ok: false, error: "NODE_ENDPOINT_MUST_BE_HTTPS_ORIGIN" }, 400);
    }
    const normalizedEndpoint = parsed.origin;
    const now = new Date().toISOString();
    await env.DB!.prepare(
      "INSERT INTO nodes (id, name, region, endpoint, health_path, enabled, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, region = excluded.region, endpoint = excluded.endpoint, health_path = excluded.health_path, enabled = excluded.enabled, updated_at = excluded.updated_at"
    ).bind(id, name, region || "unknown", normalizedEndpoint, healthPath, enabled, now, now).run();
    await env.DB!.prepare(
      "INSERT INTO audit_events (id, event_type, subject_id, detail_json) VALUES (?, 'node.upsert', ?, ?)"
    ).bind(crypto.randomUUID(), id, JSON.stringify({ name, region, enabled: Boolean(enabled) })).run();
    return json({ ok: true, node: { id, name, region, endpoint: normalizedEndpoint, health_path: healthPath, enabled: Boolean(enabled) } }, 201);
  } catch {
    return json({ ok: false, error: "NODE_SAVE_FAILED" }, 503);
  }
}


async function issueSubscription(request: Request, env: Env, planCode: string): Promise<Response> {
  const db = dbUnavailable(env);
  if (db) return db;
  const id = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const clientUuid = crypto.randomUUID();
  const tokenHash = await sha256(token);
  const uuidHash = await sha256(clientUuid.toLowerCase());
  const quotaBytes = planCode === "100GB" ? 107374182400 : 53687091200;
  // Legacy capacity buckets are internal plan buckets, not a promise of exit geography.
  const capacityBucket = planCode === "100GB" ? "DE" : "GB";
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const host = new URL(request.url).hostname;
  const configUri = "vless://" + clientUuid + "@" + host +
    ":443?encryption=none&security=tls&sni=" + encodeURIComponent(host) +
    "&type=ws&host=" + encodeURIComponent(host) +
    "&path=" + encodeURIComponent("/api/v1/connect") +
    "#ZERYNX-Edge-" + (planCode === "100GB" ? "100G" : "50G");
  try {
    await env.DB!.batch([
      env.DB!.prepare(
        "INSERT INTO subscriptions (id, user_id, token_hash, status, expires_at, quota_bytes, used_bytes, country_code) VALUES (?, ?, ?, 'active', ?, ?, 0, ?)"
      ).bind(id, userId, tokenHash, expiresAt, quotaBytes, capacityBucket),
      env.DB!.prepare(
        "INSERT INTO client_credentials (id, subscription_id, uuid_hash) VALUES (?, ?, ?)"
      ).bind(crypto.randomUUID(), id, uuidHash),
      env.DB!.prepare(
        "INSERT INTO config_profiles (id, subscription_id, protocol, display_name, config_uri, enabled) VALUES (?, ?, 'vless-ws-tls', ?, ?, 1)"
      ).bind(crypto.randomUUID(), id, "ZERYNX Edge " + planCode, configUri),
      env.DB!.prepare(
        "INSERT INTO audit_events (id, event_type, subject_id, detail_json) VALUES (?, 'subscription.created', ?, ?)"
      ).bind(crypto.randomUUID(), id, JSON.stringify({ plan_code: planCode, validity_days: 7 }))
    ]);
    const subscriptionUrl = "https://zerynxit.github.io/subscription.html?token=" + token;
    return json({
      ok: true,
      subscription: { id, plan_code: planCode, plan_name: "Global " + planCode, quota_bytes: quotaBytes, validity_days: 7, expires_at: expiresAt },
      subscription_url: subscriptionUrl,
      config_uri: configUri,
      token
    }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("COUNTRY_CAPACITY_REACHED")) return json({ ok: false, error: "PLAN_CAPACITY_REACHED" }, 409);
    console.error("ZERYNX_SUBSCRIPTION_CREATE_FAILURE", message);
    return json({ ok: false, error: "SUBSCRIPTION_CREATE_FAILED" }, 503);
  }
}

async function createSubscription(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const body = await readJson(request, env);
  if (!body) return json({ ok: false, error: "INVALID_JSON_OR_BODY_TOO_LARGE" }, 400);
  const planCode = body.plan_code === "50GB" ? "50GB" : body.plan_code === "100GB" ? "100GB" : "";
  if (!planCode) return json({ ok: false, error: "INVALID_PLAN", allowed: ["100GB", "50GB"] }, 400);
  return issueSubscription(request, env, planCode);
}

async function createPublicSubscription(request: Request, env: Env): Promise<Response> {
  const limited = await enforceRateLimit(request, env, "public-config-create", 1, 604800);
  if (limited) return limited;
  const body = await readJson(request, env);
  if (!body) return json({ ok: false, error: "INVALID_JSON_OR_BODY_TOO_LARGE" }, 400);
  const planCode = body.plan_code === "50GB" ? "50GB" : body.plan_code === "100GB" ? "100GB" : "";
  if (!planCode) return json({ ok: false, error: "INVALID_PLAN", allowed: ["100GB", "50GB"] }, 400);
  return issueSubscription(request, env, planCode);
}

async function subscription(request: Request, env: Env, token: string): Promise<Response> {
  const db = dbUnavailable(env);
  if (db) return db;
  if (!/^[A-Za-z0-9_-]{24,160}$/.test(token)) return json({ ok: false, error: "NOT_FOUND" }, 404);
  try {
    const tokenHash = await sha256(token);
    const row = await env.DB!.prepare(
      "SELECT s.id, s.status, s.expires_at, s.quota_bytes, s.used_bytes, s.last_usage_at, s.country_code, n.name AS node_name, n.region AS node_region FROM subscriptions s LEFT JOIN nodes n ON n.id = s.node_id WHERE s.token_hash = ? LIMIT 1"
    ).bind(tokenHash).first<Record<string, unknown>>();
    if (!row) return json({ ok: false, error: "NOT_FOUND" }, 404);
    const expiryMs = Date.parse(String(row.expires_at));
    if (!Number.isFinite(expiryMs)) return json({ ok: false, error: "INVALID_SUBSCRIPTION_EXPIRY" }, 503);
    const expired = expiryMs <= Date.now();
    const status = expired && row.status === "active" ? "expired" : row.status;
    if (status !== row.status) {
      await env.DB!.prepare("UPDATE subscriptions SET status = 'expired', updated_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), row.id).run();
    }
    const used = Number(row.used_bytes || 0);
    const quota = row.quota_bytes === null ? null : Number(row.quota_bytes);
    const quotaExhausted = quota !== null && used >= quota;
    const accessEnabled = status === "active" && !quotaExhausted;
    const profileResult = accessEnabled
      ? await env.DB!.prepare(
          "SELECT id, protocol, display_name, config_uri FROM config_profiles WHERE subscription_id = ? AND enabled = 1 ORDER BY created_at, id LIMIT 8"
        ).bind(row.id).all<Record<string, unknown>>()
      : { results: [] as Record<string, unknown>[] };
    const profiles = (profileResult.results || []).map((profile) => ({
      id: String(profile.id),
      protocol: String(profile.protocol),
      name: String(profile.display_name),
      uri: String(profile.config_uri)
    }));
    return json({
      ok: true,
      subscription: {
        status: quotaExhausted && status === "active" ? "quota_exhausted" : status,
        access_enabled: accessEnabled,
        expires_at: row.expires_at,
        seconds_remaining: Math.max(0, Math.floor((Date.parse(String(row.expires_at)) - Date.now()) / 1000)),
        usage_bytes: used,
        quota_bytes: quota,
        remaining_bytes: quota === null ? null : Math.max(0, quota - used),
        usage_percent: quota && quota > 0 ? Math.min(100, Math.round((used / quota) * 10000) / 100) : null,
        last_usage_at: row.last_usage_at,
        node: row.node_name,
        node_region: row.node_region,
        country_code: row.country_code,
        plan_name: quota === 107374182400 ? "Global 100GB" : quota === 53687091200 ? "Global 50GB" : "Global",
        configs: profiles
      }
    });
  } catch {
    return json({ ok: false, error: "SUBSCRIPTION_LOOKUP_FAILED" }, 503);
  }
}

async function ingestUsage(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.USAGE_INGEST_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env);
  if (db) return db;
  const body = await readJson(request, env);
  if (!body) return json({ ok: false, error: "INVALID_JSON_OR_BODY_TOO_LARGE" }, 400);
  const subscriptionId = typeof body.subscription_id === "string" ? body.subscription_id : "";
  const eventId = typeof body.event_id === "string" ? body.event_id : "";
  const rawOccurredAt = typeof body.occurred_at === "string" ? body.occurred_at : new Date().toISOString();
  const occurredMs = Date.parse(rawOccurredAt);
  const occurredAt = Number.isFinite(occurredMs) && occurredMs <= Date.now() + 300_000
    ? new Date(occurredMs).toISOString()
    : "";
  const upload = Number(body.upload_bytes);
  const download = Number(body.download_bytes);
  const nodeId = typeof body.node_id === "string" ? body.node_id : null;
  if (!subscriptionId || subscriptionId.length > 128 || !eventId || eventId.length > 160 || !occurredAt || !Number.isSafeInteger(upload) || !Number.isSafeInteger(download) || upload < 0 || download < 0 || upload + download > Number.MAX_SAFE_INTEGER) {
    return json({ ok: false, error: "INVALID_USAGE_EVENT" }, 400);
  }
  try {
    await env.DB!.prepare(
      "INSERT OR IGNORE INTO usage_events (id, subscription_id, node_id, upload_bytes, download_bytes, source_event_id, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(crypto.randomUUID(), subscriptionId, nodeId, upload, download, eventId, occurredAt).run();
    const totals = await env.DB!.prepare(
      "SELECT used_bytes, last_usage_at FROM subscriptions WHERE id = ? LIMIT 1"
    ).bind(subscriptionId).first<{ used_bytes: number; last_usage_at: string | null }>();
    if (!totals) return json({ ok: false, error: "SUBSCRIPTION_NOT_FOUND" }, 404);
    return json({ ok: true, usage_bytes: Number(totals.used_bytes || 0), last_usage_at: totals.last_usage_at });
  } catch {
    return json({ ok: false, error: "USAGE_INGEST_FAILED" }, 503);
  }
}

async function enforceRateLimit(request: Request, env: Env, bucket: string, limit: number, windowSeconds: number): Promise<Response | null> {
  if (!env.RATE_LIMIT) return json({ ok: false, error: "RATE_LIMIT_NOT_CONFIGURED" }, 503);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const window = Math.floor(Date.now() / (windowSeconds * 1000));
  const key = `rl:${bucket}:${ip}:${window}`;
  const current = Number(await env.RATE_LIMIT.get(key) || "0");
  if (current >= limit) {
    return json({ ok: false, error: "RATE_LIMITED", retry_after: windowSeconds - Math.floor((Date.now() / 1000) % windowSeconds) }, 429, { "retry-after": String(windowSeconds - Math.floor((Date.now() / 1000) % windowSeconds)) });
  }
  await env.RATE_LIMIT.put(key, String(current + 1), { expirationTtl: windowSeconds + 5 });
  return null;
}

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") {
    const origin = request.headers.get("Origin") || "";
    if (origin && !getAllowedOrigins(env).includes(origin)) return json({ ok: false, error: "ORIGIN_NOT_ALLOWED" }, 403);
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }
  if (path === "/" && request.method === "GET") {
    return json({ ok: true, app: "ZERYNX Config Engine", version: "0.1.0", status: "worker-online" });
  }
  if (path === "/api/v1/health" && request.method === "GET") return health(env);
  if (path === "/api/v1/radar" && request.method === "GET") return radar(env);
  if (path === "/api/v1/capacity" && request.method === "GET") return capacity(env);
  if (path === "/api/v1/admin/nodes" && request.method === "POST") return upsertNode(request, env);
  if (path === "/api/v1/admin/subscriptions" && request.method === "POST") return createSubscription(request, env);
  if (path === "/api/v1/connect" && request.method === "GET") return handleVlessWebSocket(request, env);
  if (path === "/api/v1/usage/report" && request.method === "POST") return ingestUsage(request, env);
  if (path === "/api/v1/configs/create" && request.method === "POST") {
    return createPublicSubscription(request, env);
  }
  const match = path.match(/^\/api\/v1\/subscriptions\/([A-Za-z0-9_-]+)$/);
  if (match && request.method === "GET") return subscription(request, env, match[1]);
  return json({ ok: false, error: "NOT_FOUND" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const response = await handle(request, env);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "no-referrer");
      headers.set("x-frame-options", "DENY");
      headers.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (error) {
      const incident = crypto.randomUUID();
      console.error("ZERYNX_REQUEST_FAILURE", { incident, message: error instanceof Error ? error.message : "unknown" });
      return json({ ok: false, error: "INTERNAL_ERROR", incident }, 500, corsHeaders(request, env));
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      try {
        await probeNodes(env);
      } catch (error) {
        console.error("ZERYNX_RADAR_CRON_FAILURE", { message: error instanceof Error ? error.message : "unknown" });
      }
    })());
  }
};