const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,160}$/;
const PROFILE_IDS = new Set(["balanced", "low-latency", "stable", "mobile", "compatibility", "low-overhead", "reconnect", "fallback"]);

interface ProbeEnv {
  ENGINE_BASE_URL?: string;
  PROBE_TOKEN?: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
  });
}

export function normalizeEngineBase(value: string): URL {
  const base = new URL(String(value || ""));
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash ||
      base.pathname !== "/" || !base.hostname || base.hostname === "localhost" ||
      base.hostname.endsWith(".local")) {
    throw new TypeError("INVALID_ENGINE_BASE_URL");
  }
  return base;
}

export function validateConfigFeed(encodedFeed: string, engineHost: string) {
  const decoded = atob(String(encodedFeed || "").trim());
  const lines = decoded.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length || lines.length > 8) throw new TypeError("INVALID_PROFILE_COUNT");
  const profiles: Array<{ profile_id: string; uuid: string; host: string; port: number }> = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const uri = new URL(line);
    const uuid = uri.username.toLowerCase();
    if (uri.protocol !== "vless:" || !UUID_RE.test(uuid) || uri.hostname !== engineHost.toLowerCase() ||
        Number(uri.port) !== 443 || uri.searchParams.get("encryption") !== "none" ||
        uri.searchParams.get("security") !== "tls" || uri.searchParams.get("sni") !== engineHost.toLowerCase() ||
        uri.searchParams.get("type") !== "ws" || uri.searchParams.get("host") !== engineHost.toLowerCase() ||
        (uri.searchParams.get("fp") && uri.searchParams.get("fp") !== "chrome") ||
        (uri.searchParams.get("alpn") && uri.searchParams.get("alpn") !== "http/1.1")) {
      throw new TypeError("INVALID_VLESS_PROFILE_HEADER");
    }
    const inner = new URL(uri.searchParams.get("path") || "", "https://" + engineHost);
    const profileId = inner.searchParams.get("profile") || "";
    if (inner.origin !== "https://" + engineHost.toLowerCase() || inner.pathname !== "/api/v1/connect" ||
        !PROFILE_IDS.has(profileId) || [...inner.searchParams.keys()].some((key) => key !== "profile")) {
      throw new TypeError("INVALID_VLESS_PROFILE_PATH");
    }
    if (!uri.searchParams.get("fp") || !uri.searchParams.get("alpn")) warnings.push(profileId + ":legacy_client_hints_missing");
    const key = uuid + ":" + profileId;
    if (seen.has(key)) throw new TypeError("DUPLICATE_VLESS_PROFILE");
    seen.add(key);
    profiles.push({ profile_id: profileId, uuid, host: uri.hostname, port: Number(uri.port) });
  }
  return { valid: true as const, count: profiles.length, profiles, warnings };
}

async function safeFetch(url: URL, timeoutMs = 5000): Promise<Response> {
  return fetch(url.toString(), {
    method: "GET",
    headers: { accept: "application/json,text/plain", "cache-control": "no-cache" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs)
  });
}

export default {
  async fetch(request: Request, env: ProbeEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "ZERYNX Config Probe", status: "ready", tunnel_tested: false });
    }
    if (request.method !== "POST" || url.pathname !== "/probe") return json({ ok: false, error: "NOT_FOUND" }, 404);
    const secret = String(env.PROBE_TOKEN || "");
    const auth = request.headers.get("Authorization") || "";
    if (!secret || !auth.startsWith("Bearer ") || auth.slice(7).trim() !== secret) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
    if (!env.ENGINE_BASE_URL) return json({ ok: false, error: "ENGINE_BASE_URL_NOT_CONFIGURED" }, 503);
    const length = Number(request.headers.get("Content-Length") || 0);
    if (length > 2048) return json({ ok: false, error: "BODY_TOO_LARGE" }, 413);
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 2048) return json({ ok: false, error: "BODY_TOO_LARGE" }, 413);
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ ok: false, error: "INVALID_JSON" }, 400);
      body = parsed as Record<string, unknown>;
    } catch { return json({ ok: false, error: "INVALID_JSON" }, 400); }
    const token = typeof body.subscription_token === "string" ? body.subscription_token.trim() : "";
    if (!TOKEN_RE.test(token)) return json({ ok: false, error: "INVALID_SUBSCRIPTION_TOKEN" }, 400);
    let base: URL;
    try { base = normalizeEngineBase(env.ENGINE_BASE_URL); }
    catch { return json({ ok: false, error: "INVALID_ENGINE_BASE_URL" }, 503); }
    try {
      const [healthResponse, feedResponse] = await Promise.all([
        safeFetch(new URL("/api/v1/health", base)),
        safeFetch(new URL("/api/v1/subscriptions/" + encodeURIComponent(token) + "/feed", base))
      ]);
      if (!healthResponse.ok) return json({ ok: false, stage: "engine_health", http_status: healthResponse.status }, 502);
      const health = await healthResponse.json() as Record<string, unknown>;
      if (health.ok !== true) return json({ ok: false, stage: "engine_health", error: "ENGINE_UNHEALTHY" }, 502);
      if (!feedResponse.ok) return json({ ok: false, stage: "subscription_feed", http_status: feedResponse.status, error: feedResponse.status === 410 ? "SUBSCRIPTION_INACTIVE" : "FEED_UNAVAILABLE" }, 422);
      const feed = await feedResponse.text();
      const report = validateConfigFeed(feed, base.hostname);
      return json({
        ok: true,
        stage: "issuer_and_feed_validated",
        engine: { status: "healthy", data_plane: health.data_plane || "unknown" },
        configs: report,
        tunnel_tested: false,
        note: "This probe validates the live engine, subscription feed and VLESS profile structure. It does not claim that a client-side WebSocket/TCP tunnel has been established."
      });
    } catch (error) {
      return json({ ok: false, stage: "probe_failed", error: error instanceof Error ? error.message : "PROBE_FAILED" }, 502);
    }
  }
};
