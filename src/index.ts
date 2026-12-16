// @ts-ignore -- vendored JavaScript Worker source is bundled with Wrangler.
interface Env {
  DB?: D1Database;
  APP_ENV?: string;
  ALLOWED_ORIGINS?: string;
  ADMIN_API_TOKEN?: string;
  PANEL_BOOTSTRAP_PASSWORD?: string;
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
  return (env.ALLOWED_ORIGINS || "https://zerynxitc.github.io")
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
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  return constantTimeEqual(supplied, secret.trim());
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
    const requiredTables = ["nodes","subscriptions","config_profiles","client_credentials","audit_events","ip_issue_limits"];
    const schemaResult = await env.DB!.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (" + requiredTables.map(() => "?").join(",") + ")"
    ).bind(...requiredTables).all<{ name: string }>();
    const existingTables = new Set((schemaResult.results || []).map((row) => row.name));
    const missingTables = requiredTables.filter((name) => !existingTables.has(name));
    if (missingTables.length) {
      return json({
        ok: false,
        service: "ZERYNX Config Engine",
        status: "database_schema_incomplete",
        control_plane: "degraded",
        database: "connected",
        schema: "incomplete",
        missing_tables: missingTables,
        timestamp: new Date().toISOString()
      }, 503);
    }
    const nodeStats = await env.DB!.prepare(
      "SELECT COUNT(*) AS configured, SUM(CASE WHEN enabled = 1 AND status = 'online' THEN 1 ELSE 0 END) AS online FROM nodes"
    ).first<{ configured: number; online: number | null }>();
    const configuredNodes = Number(nodeStats?.configured || 0);
    const onlineNodes = Number(nodeStats?.online || 0);
    return json({
      ok: true,
      service: "ZERYNX Config Engine",
      status: "control_plane_operational",
      control_plane: "operational",
      data_plane: "vless_ws_tcp_implemented",
      config_generation: "real_vless_ws_tls",
      database: "connected",
      schema: "ready",
      node_registry: {
        configured_nodes: configuredNodes,
        online_nodes: onlineNodes,
        status: configuredNodes === 0 ? "not_configured" : onlineNodes > 0 ? "has_online_nodes" : "no_online_nodes",
        automatic_probe: false
      },
      routing: {
        mode: "shared_worker_edge",
        country_specific_nodes: false
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error("ZERYNX_HEALTH_CHECK_FAILURE", error instanceof Error ? error.message : String(error));
    return json({ ok: false, service: "ZERYNX Config Engine", database: "unavailable", schema: "unknown" }, 503);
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
    return json({ ok: true, checked_at: new Date().toISOString(), total: result.results?.length || 0, probe_mode: "stored_status_only", automatic_probe: false, nodes: result.results || [] });
  } catch {
    return json({ ok: false, error: "RADAR_QUERY_FAILED" }, 503);
  }
}

async function capacity(env: Env): Promise<Response> {
  const db = dbUnavailable(env); if (db) return db;
  try {
    const now = new Date().toISOString();
    const result = await env.DB!.prepare("SELECT server_code, COUNT(*) AS active_accounts FROM subscriptions WHERE status = 'active' AND expires_at > ? AND (quota_bytes IS NULL OR used_bytes < quota_bytes) GROUP BY server_code").bind(now).all<{server_code:string;active_accounts:number}>();
    const counts = new Map((result.results||[]).map(r=>[r.server_code,Number(r.active_accounts||0)]));
    const plans = [
      {server_code:"DE",country_code:"DE",name:"Germany profile",quota_gb:500,capacity:2,protocol:"VLESS",transport:"WebSocket + TLS",profile_count:8,validity_days:7,egress:"Cloudflare shared edge"},
      {server_code:"GB",country_code:"GB",name:"United Kingdom profile",quota_gb:50,capacity:5,protocol:"VLESS",transport:"WebSocket + TLS",profile_count:8,validity_days:7,egress:"Cloudflare shared edge"},
      {server_code:"US",country_code:"US",name:"United States profile",quota_gb:30,capacity:10,protocol:"VLESS",transport:"WebSocket + TLS",profile_count:8,validity_days:7,egress:"Cloudflare shared edge"},
      {server_code:"TR",country_code:"TR",name:"Türkiye profile",quota_gb:15,capacity:20,protocol:"VLESS",transport:"WebSocket + TLS",profile_count:8,validity_days:7,egress:"Cloudflare shared edge"}
    ].map(p=>{const active_accounts=counts.get(p.server_code)||0;return {...p,active_accounts,display_accounts:active_accounts,issuance_enabled:active_accounts<p.capacity,availability:active_accounts<p.capacity?"available":"capacity_reached"};});
    return json({ok:true,checked_at:now,quota_options_gb:[15,30,50,100,500],routing:{mode:"shared_worker_edge",country_specific_nodes:false},plans});
  } catch { return json({ok:false,error:"CAPACITY_QUERY_FAILED"},503); }
}

async function adminOverview(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env);
  if (db) return db;
  try {
    const now = new Date().toISOString();
    const recentCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const [totals, byServer, nodes, profiles, recentActivity] = await Promise.all([
      env.DB!.prepare(
        "SELECT COUNT(*) AS total, " +
        "SUM(CASE WHEN status='active' AND expires_at>? AND (quota_bytes IS NULL OR used_bytes<quota_bytes) THEN 1 ELSE 0 END) AS active, " +
        "SUM(CASE WHEN status='expired' OR (status='active' AND expires_at<=?) THEN 1 ELSE 0 END) AS expired, " +
        "SUM(CASE WHEN status='revoked' OR status='suspended' THEN 1 ELSE 0 END) AS disabled, " +
        "SUM(CASE WHEN last_usage_at>=? THEN 1 ELSE 0 END) AS recently_active_5m, " +
        "COALESCE(SUM(used_bytes),0) AS used_bytes, " +
        "COALESCE(SUM(CASE WHEN quota_bytes IS NULL THEN 0 ELSE quota_bytes END),0) AS finite_quota_bytes " +
        "FROM subscriptions"
      ).bind(now, now, recentCutoff).first<Record<string, number>>(),
      env.DB!.prepare(
        "SELECT server_code, COUNT(*) AS total, " +
        "SUM(CASE WHEN status='active' AND expires_at>? AND (quota_bytes IS NULL OR used_bytes<quota_bytes) THEN 1 ELSE 0 END) AS active, " +
        "COALESCE(SUM(used_bytes),0) AS used_bytes " +
        "FROM subscriptions GROUP BY server_code ORDER BY server_code"
      ).bind(now).all<Record<string, unknown>>(),
      env.DB!.prepare(
        "SELECT COUNT(*) AS configured, SUM(CASE WHEN enabled=1 AND status='online' THEN 1 ELSE 0 END) AS online " +
        "FROM nodes"
      ).first<Record<string, number>>(),
      env.DB!.prepare("SELECT COUNT(*) AS total FROM config_profiles WHERE enabled=1").first<Record<string, number>>(),
      env.DB!.prepare(
        "SELECT substr(id, -8) AS subscription_ref, substr(user_id, -8) AS user_ref, server_code, status, " +
        "expires_at, quota_bytes, used_bytes, last_usage_at, " +
        "CASE WHEN last_usage_at>=? THEN 1 ELSE 0 END AS recently_active_5m " +
        "FROM subscriptions ORDER BY COALESCE(last_usage_at, created_at) DESC LIMIT 50"
      ).bind(recentCutoff).all<Record<string, unknown>>()
    ]);
    const t = totals || {};
    const n = nodes || {};
    return json({
      ok: true,
      checked_at: now,
      subscriptions: {
        total: Number(t.total || 0),
        active: Number(t.active || 0),
        expired: Number(t.expired || 0),
        disabled: Number(t.disabled || 0),
        recently_active_5m: Number(t.recently_active_5m || 0),
        used_bytes: Number(t.used_bytes || 0),
        finite_quota_bytes: Number(t.finite_quota_bytes || 0)
      },
      profiles: { enabled: Number(profiles?.total || 0) },
      nodes: {
        configured: Number(n.configured || 0),
        online: Number(n.online || 0)
      },
      recent_activity: (recentActivity.results || []).map(row => ({
        subscription_ref: String(row.subscription_ref || ""),
        user_ref: String(row.user_ref || ""),
        server_code: String(row.server_code || "unknown"),
        status: String(row.status || "unknown"),
        expires_at: String(row.expires_at || ""),
        quota_bytes: row.quota_bytes === null ? null : Number(row.quota_bytes || 0),
        used_bytes: Number(row.used_bytes || 0),
        last_usage_at: row.last_usage_at ? String(row.last_usage_at) : null,
        recently_active_5m: Number(row.recently_active_5m || 0) === 1
      })),
      activity_note: "recently_active_5m counts subscriptions with a usage report in the last five minutes; it is not a live connected-session count."
    });
  } catch (error) {
    console.error("ZERYNX_ADMIN_OVERVIEW_FAILURE", error instanceof Error ? error.message : String(error));
    return json({ ok: false, error: "ADMIN_OVERVIEW_QUERY_FAILED" }, 503);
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


async function adminSubscriptions(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env); if (db) return db;
  const url = new URL(request.url);
  const rawLimit = Number(url.searchParams.get("limit") || 50);
  const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));
  const status = (url.searchParams.get("status") || "").trim().toLowerCase();
  const query = (url.searchParams.get("q") || "").trim().slice(0, 80);
  if (status && !["active", "expired", "revoked", "suspended"].includes(status)) return json({ ok: false, error: "INVALID_STATUS_FILTER" }, 400);
  try {
    const pattern = query ? "%" + query + "%" : "";
    const result = await env.DB!.prepare(
      "SELECT id, user_id, server_code, status, expires_at, quota_bytes, used_bytes, last_usage_at, created_at FROM subscriptions WHERE (? = '' OR status = ?) AND (? = '' OR id LIKE ? OR user_id LIKE ? OR server_code LIKE ?) ORDER BY created_at DESC LIMIT ?"
    ).bind(status, status, query, pattern, pattern, pattern, limit).all<Record<string, unknown>>();
    return json({ ok: true, limit, count: result.results?.length || 0, subscriptions: (result.results || []).map(row => ({
      id: String(row.id), subscription_ref: String(row.id || "").slice(-8), user_ref: String(row.user_id || "").slice(-8),
      server_code: String(row.server_code || "unknown"), status: String(row.status || "unknown"),
      expires_at: String(row.expires_at || ""), quota_bytes: row.quota_bytes === null ? null : Number(row.quota_bytes || 0),
      used_bytes: Number(row.used_bytes || 0), last_usage_at: row.last_usage_at ? String(row.last_usage_at) : null,
      created_at: String(row.created_at || "")
    })) });
  } catch (error) {
    console.error("ZERYNX_ADMIN_SUBSCRIPTIONS_FAILURE", error instanceof Error ? error.message : String(error));
    return json({ ok: false, error: "ADMIN_SUBSCRIPTIONS_QUERY_FAILED" }, 503);
  }
}
async function adminEvents(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env); if (db) return db;
  const rawLimit = Number(new URL(request.url).searchParams.get("limit") || 50);
  const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));
  try {
    const result = await env.DB!.prepare(
      "SELECT id, event_type, subject_id, detail_json, created_at FROM audit_events ORDER BY created_at DESC LIMIT ?"
    ).bind(limit).all<Record<string, unknown>>();
    return json({ ok: true, events: (result.results || []).map(row => ({
      event_ref: String(row.id || "").slice(-8), event_type: String(row.event_type || "unknown"),
      subject_ref: row.subject_id ? String(row.subject_id).slice(-8) : null,
      detail: String(row.detail_json || "").slice(0, 240), created_at: String(row.created_at || "")
    })) });
  } catch {
    return json({ ok: false, error: "ADMIN_EVENTS_QUERY_FAILED" }, 503);
  }
}
async function adminNodes(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env); if (db) return db;
  try {
    const result = await env.DB!.prepare("SELECT id, name, region, enabled, status, last_check_at, last_latency_ms FROM nodes ORDER BY name LIMIT 40").all<Record<string, unknown>>();
    return json({ ok: true, nodes: result.results || [] });
  } catch { return json({ ok: false, error: "ADMIN_NODES_QUERY_FAILED" }, 503); }
}
async function revokeAdminSubscription(request: Request, env: Env, id: string): Promise<Response> {
  if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
  const db = dbUnavailable(env); if (db) return db;
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(id)) return json({ ok: false, error: "INVALID_SUBSCRIPTION_ID" }, 400);
  try {
    const row = await env.DB!.prepare("SELECT id, status FROM subscriptions WHERE id = ? LIMIT 1").bind(id).first<{id:string;status:string}>();
    if (!row) return json({ ok: false, error: "SUBSCRIPTION_NOT_FOUND" }, 404);
    const now = new Date().toISOString();
    await env.DB!.batch([
      env.DB!.prepare("DELETE FROM client_credentials WHERE subscription_id = ?").bind(id),
      env.DB!.prepare("DELETE FROM config_profiles WHERE subscription_id = ?").bind(id),
      env.DB!.prepare("UPDATE subscriptions SET status = 'revoked', updated_at = ? WHERE id = ?").bind(now, id),
      env.DB!.prepare("INSERT INTO audit_events (id, event_type, subject_id, detail_json) VALUES (?, 'subscription.admin_revoke', ?, ?)").bind(crypto.randomUUID(), id, JSON.stringify({ previous_status: row.status, credentials_removed: true, profiles_removed: true }))
    ]);
    return json({ ok: true, id, status: "revoked", credentials_removed: true, profiles_removed: true });
  } catch (error) {
    console.error("ZERYNX_ADMIN_REVOKE_FAILURE", error instanceof Error ? error.message : String(error));
    return json({ ok: false, error: "ADMIN_SUBSCRIPTION_REVOKE_FAILED" }, 503);
  }
}

async function createSubscription(request: Request, env: Env, publicRequest = false): Promise<Response> {
  const db=dbUnavailable(env);if(db)return db;
  const body=await readJson(request,env);if(!body)return json({ok:false,error:"INVALID_JSON_OR_BODY_TOO_LARGE"},400);
  const requestedPlan=String(body.server_code??body.plan_code??"").trim().toUpperCase();
  const serverCode=({DE:"DE",GERMANY:"DE",GB:"GB",UK:"GB",US:"US",USA:"US","UNITED STATES":"US",TR:"TR",TURKEY:"TR",TURKIYE:"TR","TÜRKIYE":"TR","100GB":"DE","50GB":"GB","30GB":"US","15GB":"TR"} as Record<string,string>)[requestedPlan]||"";
  if(!serverCode)return json({ok:false,error:"INVALID_SERVER",allowed:["DE","GB","US","TR"]},400);
  const basePlan=({DE:{name:"Germany",quota:500*1024**3,quotaGb:500},GB:{name:"United Kingdom",quota:50*1024**3,quotaGb:50},US:{name:"United States",quota:30*1024**3,quotaGb:30},TR:{name:"Türkiye",quota:15*1024**3,quotaGb:15}} as const)[serverCode as "DE"|"GB"|"US"|"TR"];
  const vipCode=typeof body.vip_code==="string"?body.vip_code.trim():"";
  if(vipCode.length>128)return json({ok:false,error:"INVALID_VIP_CODE"},400);
  const vipDigest=await sha256(vipCode);
  const vipUnlimited=vipDigest==="a1a90343c964f4c58555d5ea78cf5e863d27e989646af0ce5b797904a2c2e8f9";
  const vipNoExpiry=vipUnlimited||vipDigest==="1f6a138f8629fe94feff829a4f3037c850b0260b2dbc13262816bf37926caf9e";
  if(vipCode&&!vipNoExpiry)return json({ok:false,error:"INVALID_VIP_CODE"},400);
  const rawQuota = body.quota_gb ?? body.plan_gb ?? (/^(\d{1,4})GB$/i.exec(String(body.plan_code || ""))?.[1] ?? null);
  const selectedQuotaGb = rawQuota === null ? basePlan.quotaGb : Number(rawQuota);
  if (!vipNoExpiry && selectedQuotaGb !== basePlan.quotaGb) return json({ok:false,error:"CUSTOM_QUOTA_REQUIRES_VIP_CODE"},403);
  if (vipNoExpiry && !vipUnlimited && (!Number.isInteger(selectedQuotaGb) || ![15,30,50,100,500].includes(selectedQuotaGb))) return json({ok:false,error:"INVALID_QUOTA_SELECTION",allowed_gb:[15,30,50,100,500]},400);
  const quotaBytes=vipUnlimited?null:selectedQuotaGb*1024**3,unlimitedExpiry=vipNoExpiry;
  const createdAt=new Date().toISOString();
  const expiresAt=unlimitedExpiry?"9999-12-31T23:59:59.000Z":new Date(Date.now()+7*86400000).toISOString();
  const ownerIp=request.headers.get("CF-Connecting-IP")||"";if(!ownerIp)return json({ok:false,error:"CLIENT_IP_UNAVAILABLE"},503);const ownerIpHash=await sha256("zerynx-owner-ip:"+ownerIp);
  const id=crypto.randomUUID(),userId=crypto.randomUUID();
  if(publicRequest){
    try{
      const lockUntil=new Date(Date.now()+7*86400000).toISOString();
      // Atomically refuse issuance when this IP already owns a live subscription.
      // Keep the active-subscription check inside the lock INSERT to close concurrent-request races.
      const lock=await env.DB!.prepare(
        "INSERT INTO ip_issue_limits (owner_ip_hash,expires_at,subscription_id,created_at) " +
        "SELECT ?,?,?,? WHERE NOT EXISTS (" +
        "SELECT 1 FROM subscriptions WHERE owner_ip_hash=? AND status='active' AND expires_at>? " +
        "AND (quota_bytes IS NULL OR used_bytes < quota_bytes)) " +
        "ON CONFLICT(owner_ip_hash) DO UPDATE SET expires_at=excluded.expires_at,subscription_id=excluded.subscription_id,created_at=excluded.created_at " +
        "WHERE ip_issue_limits.expires_at <= ?"
      ).bind(ownerIpHash,lockUntil,id,createdAt,ownerIpHash,createdAt,createdAt).run();
      if(!Number(lock.meta?.changes||0)){
        const active=await env.DB!.prepare(
          "SELECT expires_at,unlimited_expiry FROM subscriptions WHERE owner_ip_hash=? AND status='active' " +
          "AND expires_at>? AND (quota_bytes IS NULL OR used_bytes < quota_bytes) ORDER BY created_at DESC LIMIT 1"
        ).bind(ownerIpHash,createdAt).first<{expires_at:string;unlimited_expiry:number}>();
        if(active)return json({ok:false,error:"ACTIVE_SUBSCRIPTION_EXISTS",expires_at:active.unlimited_expiry?null:active.expires_at,unlimited_expiry:Boolean(active.unlimited_expiry)},409);
        return json({ok:false,error:"RATE_LIMITED",retry_after:604800},429,{"retry-after":"604800"});
      }
    }catch{return json({ok:false,error:"IP_ISSUANCE_LOCK_FAILED"},503);}
  }
  const token=crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
  const clientUuid=crypto.randomUUID(),tokenHash=await sha256(token),uuidHash=await sha256(clientUuid.toLowerCase());
  const host=new URL(request.url).hostname,tag=({DE:"Germany",GB:"UK",US:"USA",TR:"Türkiye"} as const)[serverCode as "DE"|"GB"|"US"|"TR"];
  const { TRANSPORT_PROFILES } = await import("./transport-profiles");
  const { buildTransportConfigs } = await import("./config-generator");
  const generatedConfigs=buildTransportConfigs(clientUuid,host,TRANSPORT_PROFILES,443);
  const configUris=generatedConfigs.map((item)=>item.uri);
  // country_code is a legacy column constrained by the original schema to DE/GB.
  // server_code is the authoritative field for all four current plans.
  const countryCode=serverCode==="DE"?"DE":"GB",planCode=vipUnlimited?"UNLIMITED":selectedQuotaGb+"GB";
  try{
    const statements=[
      env.DB!.prepare("INSERT INTO subscriptions (id,user_id,token_hash,status,expires_at,quota_bytes,used_bytes,country_code,server_code,unlimited_expiry,created_at,owner_ip_hash) VALUES (?,?,?,'active',?,?,0,?,?,?,?,?)").bind(id,userId,tokenHash,expiresAt,quotaBytes,countryCode,serverCode,unlimitedExpiry?1:0,createdAt,ownerIpHash),
      env.DB!.prepare("INSERT INTO client_credentials (id,subscription_id,uuid_hash) VALUES (?,?,?)").bind(crypto.randomUUID(),id,uuidHash),
      ...configUris.map((uri,i)=>env.DB!.prepare("INSERT INTO config_profiles (id,subscription_id,protocol,display_name,config_uri,enabled) VALUES (?,?,'vless-ws-tls',?,?,1)").bind(crypto.randomUUID(),id,"ZERYNX "+tag+" · "+TRANSPORT_PROFILES[i].label,uri)),
      env.DB!.prepare("INSERT INTO audit_events (id,event_type,subject_id,detail_json) VALUES (?,'subscription.created',?,?)").bind(crypto.randomUUID(),id,JSON.stringify({server_code:serverCode,plan_code:planCode,validity_days:unlimitedExpiry?null:7,vip:vipUnlimited?"unlimited":vipNoExpiry?"expiry_only":"none"}))
    ];
    await env.DB!.batch(statements);
    const feedUrl=new URL("/api/v1/subscriptions/"+token+"/feed",request.url).toString();
    const dashboardUrl="https://zerynxitc.github.io/subscription.html?token="+token;
    return json({ok:true,subscription:{id,server_code:serverCode,plan_code:planCode,plan_name:"ZERYNX "+tag+" "+(vipUnlimited?"Unlimited":planCode),quota_gb:vipUnlimited?null:selectedQuotaGb,quota_bytes:quotaBytes,unlimited_expiry:unlimitedExpiry,validity_days:unlimitedExpiry?null:7,expires_at:unlimitedExpiry?null:expiresAt},subscription_url:dashboardUrl,dashboard_url:dashboardUrl,subscription_feed_url:feedUrl,config_uri:configUris[0],config_count:configUris.length,config_validation:{uri_structure:"passed",protocol:"VLESS",transport:"WebSocket + TLS",profiles:generatedConfigs.map(({profile_id,display_name})=>({id:profile_id,name:display_name}))},transport_profiles:TRANSPORT_PROFILES.map(({id,label})=>({id,label})),token},201);
  }catch(error){
    if(publicRequest){
      try{await env.DB!.prepare("DELETE FROM ip_issue_limits WHERE owner_ip_hash=? AND subscription_id=?").bind(ownerIpHash,id).run();}
      catch(cleanupError){console.error("ZERYNX_ISSUANCE_LOCK_CLEANUP_FAILURE",cleanupError instanceof Error?cleanupError.message:String(cleanupError));}
    }
    const message=error instanceof Error?error.message:String(error);
    const diagnosticId=request.headers.get("cf-ray")||crypto.randomUUID();
    if(message.includes("SERVER_CAPACITY_REACHED")||message.includes("COUNTRY_CAPACITY_REACHED"))
      return json({ok:false,error:"SERVER_CAPACITY_REACHED",diagnostic_id:diagnosticId},409);
    const errorCode=message.includes("CHECK constraint failed")?"SUBSCRIPTION_DATA_CONSTRAINT_FAILED"
      :message.includes("no such table")?"SUBSCRIPTION_SCHEMA_MISSING"
      :message.includes("FOREIGN KEY constraint failed")?"SUBSCRIPTION_RELATION_FAILED"
      :"SUBSCRIPTION_CREATE_FAILED";
    console.error("ZERYNX_SUBSCRIPTION_CREATE_FAILURE",JSON.stringify({
      diagnostic_id:diagnosticId,stage:"subscription_batch",server_code:serverCode,
      error_code:errorCode,error_name:error instanceof Error?error.name:"UnknownError",
      error_message:message.slice(0,500),stack:error instanceof Error?error.stack:undefined
    }));
    return json({ok:false,error:errorCode,stage:"subscription_persist",diagnostic_id:diagnosticId},503);
  }
}

async function subscriptionFeed(request: Request, env: Env, token: string): Promise<Response> {
  const db=dbUnavailable(env);if(db)return db;
  if(!/^[A-Za-z0-9_-]{24,160}$/.test(token))return new Response("not found",{status:404});
  try{
    const hash=await sha256(token);
    const row=await env.DB!.prepare("SELECT id,status,expires_at,quota_bytes,used_bytes,upload_bytes,download_bytes FROM subscriptions WHERE token_hash=? LIMIT 1").bind(hash).first<Record<string,unknown>>();
    if(!row)return new Response("not found",{status:404});
    const active=row.status==="active"&&Date.parse(String(row.expires_at))>Date.now()&&(row.quota_bytes===null||Number(row.used_bytes||0)<Number(row.quota_bytes));
    if(!active)return new Response("subscription inactive",{status:410,headers:{"Cache-Control":"no-store"}});
    const result=await env.DB!.prepare("SELECT config_uri FROM config_profiles WHERE subscription_id=? AND enabled=1 ORDER BY created_at,id LIMIT 8").bind(row.id).all<{config_uri:string}>();
    const uris=(result.results||[]).map(x=>x.config_uri).filter(Boolean);
    if(!uris.length)return new Response("no profiles",{status:404});
    return new Response(btoa(uris.join("\n")+"\n"),{status:200,headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store, no-cache, must-revalidate","Profile-Title":"base64:WkVSWU5Y","Subscription-Userinfo":"upload="+Number(row.upload_bytes||0)+"; download="+Number(row.download_bytes||0)+"; total="+(row.quota_bytes===null?"0":Number(row.quota_bytes))+"; expire="+(String(row.expires_at).startsWith("9999")?"0":Math.floor(Date.parse(String(row.expires_at))/1000))}});
  }catch{return new Response("subscription unavailable",{status:503,headers:{"Cache-Control":"no-store"}});}
}

async function subscription(request: Request, env: Env, token: string): Promise<Response> {
  const db = dbUnavailable(env);
  if (db) return db;
  if (!/^[A-Za-z0-9_-]{24,160}$/.test(token)) return json({ ok: false, error: "NOT_FOUND" }, 404);
  try {
    const tokenHash = await sha256(token);
    const row = await env.DB!.prepare(
      "SELECT s.id, s.status, s.expires_at, s.quota_bytes, s.used_bytes, s.upload_bytes, s.download_bytes, s.last_usage_at, s.country_code, s.server_code, s.unlimited_expiry, n.name AS node_name, n.region AS node_region FROM subscriptions s LEFT JOIN nodes n ON n.id = s.node_id WHERE s.token_hash = ? LIMIT 1"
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
        expires_at: Number(row.unlimited_expiry || 0) === 1 ? null : row.expires_at,
        seconds_remaining: Number(row.unlimited_expiry || 0) === 1 ? null : Math.max(0, Math.floor((Date.parse(String(row.expires_at)) - Date.now()) / 1000)),
        unlimited_expiry: Number(row.unlimited_expiry || 0) === 1,
        usage_bytes: used,
        upload_bytes: Number(row.upload_bytes || 0),
        download_bytes: Number(row.download_bytes || 0),
        quota_bytes: quota,
        remaining_bytes: quota === null ? null : Math.max(0, quota - used),
        usage_percent: quota && quota > 0 ? Math.min(100, Math.round((used / quota) * 10000) / 100) : null,
        last_usage_at: row.last_usage_at,
        node: row.node_name,
        node_region: row.node_region,
        country_code: row.country_code,
        server_code: row.server_code,
        plan_name: "ZERYNX " + (({ DE: "Germany", GB: "United Kingdom", US: "United States", TR: "Türkiye" } as Record<string,string>)[String(row.server_code || row.country_code)] || "Global") + " " + (quota === null ? "Unlimited" : Math.round(quota / 1024**3) + "GB"),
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
    // The D1 insert trigger updates the subscription counter exactly once per event.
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


async function validateVip(request: Request, env: Env): Promise<Response> {
  const body=await readJson(request,env);if(!body)return json({ok:false,error:"INVALID_JSON_OR_BODY_TOO_LARGE"},400);
  const code=typeof body.code==="string"?body.code.trim():"";
  if(!code||code.length>128)return json({ok:false,error:"INVALID_VIP_CODE"},400);
  if(code.toUpperCase()==="DELETE ALL")return json({ok:true,type:"delete_all"});
  const digest=await sha256(code);
  if(digest==="a1a90343c964f4c58555d5ea78cf5e863d27e989646af0ce5b797904a2c2e8f9")return json({ok:true,type:"unlimited"});
  if(digest==="1f6a138f8629fe94feff829a4f3037c850b0260b2dbc13262816bf37926caf9e")return json({ok:true,type:"expiry_only"});
  return json({ok:false,error:"INVALID_VIP_CODE"},400);
}
async function deleteAllForIp(request: Request, env: Env): Promise<Response> {
  const db=dbUnavailable(env);if(db)return db;
  const body=await readJson(request,env);if(!body)return json({ok:false,error:"INVALID_JSON_OR_BODY_TOO_LARGE"},400);
  const code=typeof body.code==="string"?body.code.trim():"";
  if(code.toUpperCase()!=="DELETE ALL")return json({ok:false,error:"INVALID_VIP_CODE"},400);
  const ip=request.headers.get("CF-Connecting-IP")||"";
  if(!ip)return json({ok:false,error:"CLIENT_IP_UNAVAILABLE"},503);
  const ownerIpHash=await sha256("zerynx-owner-ip:"+ip);
  try {
    const rows=await env.DB!.prepare("SELECT id,status FROM subscriptions WHERE owner_ip_hash=?").bind(ownerIpHash).all<{id:string;status:string}>();
    const ids=(rows.results||[]).map(x=>x.id);
    const activeCount=(rows.results||[]).filter(x=>x.status==="active").length;
    const now=new Date().toISOString();
    const statements: D1PreparedStatement[]=[
      // Remove every credential and profile first: an old UUID can no longer authenticate,
      // even if a stale client keeps its previous subscription response.
      env.DB!.prepare("DELETE FROM client_credentials WHERE subscription_id IN (SELECT id FROM subscriptions WHERE owner_ip_hash=?)").bind(ownerIpHash),
      env.DB!.prepare("DELETE FROM config_profiles WHERE subscription_id IN (SELECT id FROM subscriptions WHERE owner_ip_hash=?)").bind(ownerIpHash),
      env.DB!.prepare("UPDATE subscriptions SET status='revoked',updated_at=? WHERE owner_ip_hash=? AND status!='revoked'").bind(now,ownerIpHash),
      env.DB!.prepare("DELETE FROM ip_issue_limits WHERE owner_ip_hash=?").bind(ownerIpHash),
      env.DB!.prepare("INSERT INTO audit_events (id,event_type,subject_id,detail_json) VALUES (?,'subscription.delete_all_ip',NULL,?)").bind(crypto.randomUUID(),JSON.stringify({count:ids.length,active_count:activeCount,owner_ip_hash_prefix:ownerIpHash.slice(0,12)}))
    ];
    await env.DB!.batch(statements);
    if(env.RATE_LIMIT) {
      const window=Math.floor(Date.now()/(604800*1000));
      await env.RATE_LIMIT.delete("rl:public-config-create:"+ip+":"+window);
    }
    return json({ok:true,deleted_count:ids.length,revoked_count:activeCount,credentials_removed:true,capacity_refreshed:true});
  } catch { return json({ok:false,error:"DELETE_ALL_FAILED"},503); }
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
    return json({ ok: true, app: "ZERYNX Config Engine", version: "0.4.0", status: "worker-online" });
  }
  if (path === "/api/v1/health" && request.method === "GET") return health(env);
  if (path === "/api/v1/radar" && request.method === "GET") return radar(env);
  if (path === "/api/v1/admin/overview" && request.method === "GET") return adminOverview(request, env);
  if (path === "/api/v1/admin/subscriptions" && request.method === "GET") return adminSubscriptions(request, env);
  if (path === "/api/v1/admin/nodes" && request.method === "GET") return adminNodes(request, env);
  if (path === "/api/v1/admin/events" && request.method === "GET") return adminEvents(request, env);
  const revokeMatch = path.match(/^\/api\/v1\/admin\/subscriptions\/([A-Za-z0-9_-]+)\/revoke$/);
  if (revokeMatch && request.method === "POST") return revokeAdminSubscription(request, env, revokeMatch[1]);
  if (path === "/api/v1/capacity" && request.method === "GET") return capacity(env);
  if (path === "/api/v1/admin/nodes" && request.method === "POST") return upsertNode(request, env);
  if (path === "/api/v1/admin/subscriptions" && request.method === "POST") {
    if (!authorized(request, env.ADMIN_API_TOKEN)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
    return createSubscription(request, env);
  }
  if (path === "/api/v1/usage/report" && request.method === "POST") return ingestUsage(request, env);
  if (path === "/api/v1/vip/validate" && request.method === "POST") return validateVip(request,env);
  if (path === "/api/v1/vip/delete-all" && request.method === "POST") return deleteAllForIp(request,env);
  if (path === "/api/v1/configs/create" && request.method === "POST") {
    return createSubscription(request, env, true);
  }
  const feedMatch = path.match(/^\/api\/v1\/subscriptions\/([A-Za-z0-9_-]+)\/feed$/);
  if (feedMatch && request.method === "GET") return subscriptionFeed(request, env, feedMatch[1]);
  const match = path.match(/^\/api\/v1\/subscriptions\/([A-Za-z0-9_-]+)$/);
  if (match && request.method === "GET") return subscription(request, env, match[1]);
  return json({ ok: false, error: "NOT_FOUND" }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
      console.log("ZERYNX_FETCH_ENTRY", request.method, normalizedPath);
      if (normalizedPath === "/__boot") return json({ ok: true, boot: "entrypoint", app: "ZERYNX Config Engine" });
      if ((normalizedPath === "/panel" || normalizedPath === "/panel/") && request.method === "GET") {
        const { EMBEDDED_PANEL_HTML } = await import("./embedded-panel-assets");
        return new Response(EMBEDDED_PANEL_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" } });
      }
      if (normalizedPath === "/panel/assets/logo.svg" && request.method === "GET") {
        const { EMBEDDED_PANEL_LOGO } = await import("./embedded-panel-assets");
        return new Response(EMBEDDED_PANEL_LOGO, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
      }
      if (normalizedPath.startsWith("/panel/api/") || normalizedPath.startsWith("/panel/sub/") ||
          normalizedPath === "/panel/vless" || normalizedPath.startsWith("/panel/vless/")) {
        // @ts-ignore -- vendored JavaScript Worker source is bundled with Wrangler.
        const panelModule = await import("../embedded/vpn-panel/worker/src/index.js");
        return await panelModule.default.fetch(request, env, ctx);
      }
      if (normalizedPath === "/api/v1/connect" || /^\/api\/v1\/connect\/[a-z0-9-]+$/.test(normalizedPath)) {
        const { handleVlessWebSocket } = await import("./vless");
        return await handleVlessWebSocket(request, env);
      }
      if (normalizedPath === "/admin" && request.method === "GET") { const { adminDashboard } = await import("./admin-dashboard"); return adminDashboard(); }
      const response = await handle(request, env);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "no-referrer");
      headers.set("x-frame-options", "DENY");
      headers.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      console.error("ZERYNX_REQUEST_FAILURE", error instanceof Error ? error.stack : String(error));
      return json({ ok: false, error: "INTERNAL_ERROR" }, 500, corsHeaders(request, env));
    }
  }
};
