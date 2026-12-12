const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,160}$/;
const PROFILE_IDS = new Set(["balanced", "low-latency", "stable", "mobile", "compatibility", "low-overhead", "reconnect", "fallback"]);

interface ProbeEnv {
  ENGINE_BASE_URL?: string;
  PROBE_TOKEN?: string;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function readBoundedBody(request: Request, limit: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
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
  const profiles: Array<{ profile_id: string; uuid: string; host: string; port: number; uri: string }> = [];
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
    profiles.push({ profile_id: profileId, uuid, host: uri.hostname, port: Number(uri.port), uri: line });
  }
  return { valid: true as const, count: profiles.length, profiles, warnings };
}

export function buildVlessProbePacket(uuid: string, targetHost = "example.com"): Uint8Array {
  const normalized = String(uuid || "").toLowerCase().replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(normalized)) throw new TypeError("INVALID_PROBE_UUID");
  const hostname = String(targetHost || "").trim().toLowerCase();
  if (hostname.length > 253 || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname) ||
      hostname === "localhost" || hostname.endsWith(".local") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) {
    throw new TypeError("INVALID_PROBE_TARGET");
  }
  const uuidBytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) uuidBytes[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  const domain = new TextEncoder().encode(hostname);
  const payload = new TextEncoder().encode("HEAD / HTTP/1.1\r\nHost: " + hostname + "\r\nConnection: close\r\n\r\n");
  const packet = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 1 + domain.length + payload.length);
  let offset = 0;
  packet[offset++] = 0;
  packet.set(uuidBytes, offset); offset += 16;
  packet[offset++] = 0; // no addons
  packet[offset++] = 1; // TCP
  packet[offset++] = 0; packet[offset++] = 80;
  packet[offset++] = 2; // domain address
  packet[offset++] = domain.length;
  packet.set(domain, offset); offset += domain.length;
  packet.set(payload, offset);
  if (packet[0] !== 0 || packet[17] !== 0 || packet[18] !== 1 || packet[19] !== 0 || packet[20] !== 80 ||
      packet[21] !== 2 || packet[22] !== domain.length || packet.byteLength <= 23 + domain.length) {
    throw new Error("VLESS_PROBE_PACKET_INVALID");
  }
  return packet;
}

async function testVlessTunnel(uri: string, targetHost: string, timeoutMs = 4000): Promise<{ ok: true; status_line: string; latency_ms: number }> {
  const config = new URL(uri);
  const inner = new URL(config.searchParams.get("path") || "", "https://" + config.hostname);
  const endpoint = new URL(inner.pathname + inner.search, "https://" + config.hostname);
  const started = Date.now();
  const handshakeAbort = new AbortController();
  const handshakeTimer = setTimeout(() => handshakeAbort.abort(), 5000);
  let response: Response;
  try {
    response = await fetch(endpoint.toString(), {
      method: "GET",
      headers: { Upgrade: "websocket" },
      redirect: "error",
      signal: handshakeAbort.signal
    });
  } finally {
    clearTimeout(handshakeTimer);
  }
  const socket = (response as Response & { webSocket?: WebSocket | null }).webSocket;
  if (response.status !== 101 || !socket) throw new Error("VLESS_WEBSOCKET_HANDSHAKE_FAILED_" + response.status);
  socket.binaryType = "arraybuffer";
  socket.accept({ allowHalfOpen: true });
  try {
    const statusPromise = new Promise<string>((resolve, reject) => {
      let received = new Uint8Array(0);
      let settled = false;
      const finish = (error?: Error, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(value || "");
      };
      const timer = setTimeout(() => finish(new Error("VLESS_TCP_RESPONSE_TIMEOUT")), timeoutMs);
      socket.addEventListener("message", async (event: MessageEvent) => {
        try {
          const chunk = typeof event.data === "string"
            ? new TextEncoder().encode(event.data)
            : event.data instanceof ArrayBuffer
              ? new Uint8Array(event.data)
              : new Uint8Array(await (event.data as Blob).arrayBuffer());
          const combined = new Uint8Array(received.length + chunk.length);
          combined.set(received);
          combined.set(chunk, received.length);
          received = combined;
          const text = new TextDecoder().decode(received);
          const match = text.match(/HTTP\/1\.[01] \d{3} [^\r\n]*/);
          if (match) finish(undefined, match[0]);
          else if (received.length > 8192) finish(new Error("VLESS_TCP_RESPONSE_INVALID"));
        } catch {
          finish(new Error("VLESS_TCP_RESPONSE_INVALID"));
        }
      });
      socket.addEventListener("error", () => finish(new Error("VLESS_WEBSOCKET_ERROR")));
      socket.addEventListener("close", () => finish(new Error("VLESS_WEBSOCKET_CLOSED_BEFORE_HTTP_RESPONSE")));
    });
    socket.send(buildVlessProbePacket(config.username, targetHost));
    const statusLine = await statusPromise;
    socket.close(1000);
    return { ok: true, status_line: statusLine, latency_ms: Date.now() - started };
  } catch (error) {
    try { socket.close(1011); } catch {}
    throw error;
  }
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
    if (secret.length < 32) return json({ ok: false, error: "PROBE_TOKEN_NOT_CONFIGURED" }, 503);
    if (!auth.startsWith("Bearer ") || !constantTimeEqual(auth.slice(7).trim(), secret)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
    if (!env.ENGINE_BASE_URL) return json({ ok: false, error: "ENGINE_BASE_URL_NOT_CONFIGURED" }, 503);
    const raw = await readBoundedBody(request, 2048);
    if (raw === null) return json({ ok: false, error: "BODY_TOO_LARGE" }, 413);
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
      const targets = ["www.youtube.com", "google.com", "telegram.org"];
      const checks: Array<{ target: string; ok: boolean; status_line?: string; latency_ms?: number; error?: string }> = [];
      for (const target of targets) {
        try {
          const result = await testVlessTunnel(report.profiles[0].uri, target, 4000);
          checks.push({ target, ...result });
        } catch (error) {
          checks.push({ target, ok: false, error: error instanceof Error ? error.message : "TARGET_PROBE_FAILED" });
        }
      }
      const reachable = checks.filter((item) => item.ok).length;
      return json({
        ok: reachable > 0,
        stage: "vless_multi_service_probe_completed",
        engine: { status: "healthy", data_plane: health.data_plane || "unknown" },
        configs: report,
        tunnel_test: { profile_id: report.profiles[0].profile_id, transport: "VLESS WebSocket/TCP", targets: checks, reachable, total: checks.length },
        tunnel_tested: true,
        note: "Checks are bounded HTTP HEAD reachability tests through the VLESS TCP tunnel. They do not measure video throughput, Telegram media delivery, UDP/QUIC, or guarantee access from every client ISP. Probe traffic is counted against the subscription."
      });
    } catch (error) {
      return json({ ok: false, stage: "probe_failed", error: error instanceof Error ? error.message : "PROBE_FAILED" }, 502);
    }
  }
};
