import { connect } from "cloudflare:sockets";
import { isAllowedVlessDestination, parseVlessRequest } from "./vless-protocol";
import { getTransportProfile } from "./transport-profiles";

interface VlessEnv { DB?: D1Database; CONNECT_TIMEOUT_MS?: string; HANDSHAKE_TIMEOUT_MS?: string; MAX_FRAME_BYTES?: string; ACCESS_RECHECK_MS?: string; }
type UsageState = { subscriptionId: string; quotaBytes: number | null; expiresAt: string };

const RESERVATION_CHUNK_BYTES = 8 * 1024 * 1024;
const CLIENT_BUFFER_POLL_MS = 8;
const accessCache = new Map<string, { expiresAt: number; active: boolean; pending?: Promise<boolean> }>();

async function subscriptionIsActive(db: D1Database, subscriptionId: string, cacheMs: number): Promise<boolean> {
  const now = Date.now();
  const cached = accessCache.get(subscriptionId);
  if (cached && cached.expiresAt > now) return cached.active;
  if (cached?.pending) return cached.pending;
  const pending = db.prepare(
    "SELECT status, expires_at, quota_bytes, used_bytes FROM subscriptions WHERE id = ? LIMIT 1"
  ).bind(subscriptionId).first<Record<string, unknown>>().then((row) => {
    const active = Boolean(row && row.status === "active" &&
      Date.parse(String(row.expires_at)) > Date.now() &&
      (row.quota_bytes === null || Number(row.used_bytes || 0) < Number(row.quota_bytes)));
    accessCache.set(subscriptionId, { expiresAt: Date.now() + cacheMs, active });
    if (accessCache.size > 4096) {
      const oldest = accessCache.keys().next().value;
      if (oldest) accessCache.delete(oldest);
    }
    return active;
  }).catch(() => {
    accessCache.set(subscriptionId, { expiresAt: Date.now() + cacheMs, active: false });
    return false;
  });
  accessCache.set(subscriptionId, { expiresAt: 0, active: false, pending });
  return pending;
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function eventBytes(data: unknown): Promise<Uint8Array> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof Blob !== "undefined" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  throw new Error("VLESS_BINARY_FRAMES_REQUIRED");
}

export async function handleVlessWebSocket(request: Request, env: VlessEnv): Promise<Response> {
  if (!env.DB) return new Response("Service unavailable", { status: 503 });
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required", { status: 426, headers: { Upgrade: "websocket" } });
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.binaryType = "arraybuffer";
  server.accept({ allowHalfOpen: true });

  let upstream: ReturnType<typeof connect> | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let usage: UsageState | undefined;
  let initialized = false;
  let closed = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let accessTimer: ReturnType<typeof setInterval> | undefined;
  const accessCheckMs = Math.max(1000, Math.min(10000, Number(env.ACCESS_RECHECK_MS) || 3000));
  const requestUrl = new URL(request.url);
  const pathProfile = requestUrl.pathname.match(/^\/api\/v1\/connect\/([a-z0-9-]+)$/)?.[1] || null;
  const requestedProfile = pathProfile || requestUrl.searchParams.get("profile");
  const transportProfile = getTransportProfile(requestedProfile);
  const configuredHandshake = Number(env.HANDSHAKE_TIMEOUT_MS || transportProfile.handshakeTimeoutMs);
  const handshakeTimeoutMs = Math.max(3000, Math.min(30000, Number.isFinite(configuredHandshake) ? configuredHandshake : transportProfile.handshakeTimeoutMs));
  const configuredFrame = Number(env.MAX_FRAME_BYTES || transportProfile.maxFrameBytes);
  const maxFrameBytes = Math.max(65536, Math.min(4 * 1024 * 1024, Number.isFinite(configuredFrame) ? configuredFrame : transportProfile.maxFrameBytes));
  const configuredConnect = Number(env.CONNECT_TIMEOUT_MS || transportProfile.connectTimeoutMs);
  const connectTimeoutMs = Math.max(2500, Math.min(15000, Number.isFinite(configuredConnect) ? configuredConnect : transportProfile.connectTimeoutMs));
  const clientBufferHighWaterBytes = transportProfile.clientBufferHighWaterBytes;
  let shutdownPromise: Promise<void> | undefined;
  let stage = "websocket_setup";
  let uploaded = 0;
  let downloaded = 0;
  let committedUpload = 0;
  let committedDownload = 0;
  let reservedRemaining = 0;
  let writeQueue: Promise<void> = Promise.resolve();
  let flushQueue: Promise<void> = Promise.resolve();

  // Reserve quota atomically in D1 before forwarding bytes. This makes the
  // limit global across concurrent TCP sessions, not merely per WebSocket.
  const reserveQuota = async (requested: number): Promise<number> => {
    if (!usage || requested <= 0) return 0;
    // Re-check the subscription before using even previously reserved bytes.
    // The short shared cache limits D1 load while making revocation effective quickly.
    if (!await subscriptionIsActive(env.DB!, usage.subscriptionId, accessCheckMs)) {
      await shutdown(4003, "subscription expired or revoked");
      return 0;
    }
    if (Date.parse(usage.expiresAt) <= Date.now()) return 0;
    if (reservedRemaining < requested) {
      const needed = requested - reservedRemaining;
      const target = Math.max(RESERVATION_CHUNK_BYTES, needed);
      const tryReserve = async (amount: number): Promise<boolean> => {
        const now = new Date().toISOString();
        const row = await env.DB!.prepare(
          "UPDATE subscriptions SET used_bytes = used_bytes + ?, updated_at = ? WHERE id = ? AND status = 'active' AND expires_at > ? AND (quota_bytes IS NULL OR used_bytes + ? <= quota_bytes) RETURNING used_bytes"
        ).bind(amount, now, usage!.subscriptionId, now, amount).first<Record<string, unknown>>();
        return Boolean(row);
      };

      if (await tryReserve(target)) {
        reservedRemaining += target;
      } else {
        const current = await env.DB!.prepare(
          "SELECT status, expires_at, quota_bytes, used_bytes FROM subscriptions WHERE id = ? LIMIT 1"
        ).bind(usage.subscriptionId).first<Record<string, unknown>>();
        if (!current || current.status !== "active" || Date.parse(String(current.expires_at)) <= Date.now()) return 0;
        const remaining = current.quota_bytes === null
          ? target
          : Math.max(0, Number(current.quota_bytes) - Number(current.used_bytes || 0));
        const grant = Math.min(target, remaining);
        if (grant > 0 && await tryReserve(grant)) reservedRemaining += grant;
        // Even when no additional quota can be reserved, consume any bytes
        // already reserved by this session before rejecting the rest.
      }
    }

    const allowed = Math.min(requested, reservedRemaining);
    reservedRemaining -= allowed;
    return allowed;
  };

  const releaseUnusedReservation = async (): Promise<void> => {
    if (!usage || reservedRemaining <= 0) return;
    const unused = reservedRemaining;
    reservedRemaining = 0;
    try {
      const now = new Date().toISOString();
      await env.DB!.prepare(
        "UPDATE subscriptions SET used_bytes = MAX(0, used_bytes - ?), updated_at = ? WHERE id = ?"
      ).bind(unused, now, usage.subscriptionId).run();
    } catch (error) {
      // A failed refund is conservative: quota may be under-available, but it
      // can never be exceeded by a concurrent session.
      console.error("ZERYNX_QUOTA_RESERVATION_REFUND_FAILURE", error instanceof Error ? error.message : "unknown");
    }
  };

  const shutdown = (code = 1000, reason = "closed"): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      closed = true;
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = undefined; }
      if (accessTimer) { clearInterval(accessTimer); accessTimer = undefined; }
      await releaseUnusedReservation();
      try { await upstream?.close(); } catch {}
      try {
        if (server.readyState === WebSocket.OPEN || server.readyState === WebSocket.CONNECTING || server.readyState === WebSocket.CLOSING) {
          server.close(code, reason.slice(0, 100));
        }
      } catch {}
    })();
    return shutdownPromise;
  };

  const flushUsage = (force = false): Promise<void> => {
    // Avoid creating a Promise-chain task for every small WebSocket frame.
    // Usage is persisted only at the 8 MiB threshold or on shutdown.
    if (!force && (!usage || closed || (uploaded - committedUpload) + (downloaded - committedDownload) < RESERVATION_CHUNK_BYTES)) {
      return Promise.resolve();
    }
    const run = async (): Promise<void> => {
      if (!usage || closed) return;
      const pendingUpload = uploaded - committedUpload;
      const pendingDownload = downloaded - committedDownload;
      if (pendingUpload + pendingDownload <= 0 || (!force && pendingUpload + pendingDownload < RESERVATION_CHUNK_BYTES)) return;

      try {
        const occurredAt = new Date().toISOString();
        const committed = await env.DB!.prepare(
          "UPDATE subscriptions SET upload_bytes = upload_bytes + ?, download_bytes = download_bytes + ?, last_usage_at = ?, updated_at = ? WHERE id = ? AND status = 'active' AND expires_at > ?"
        ).bind(pendingUpload, pendingDownload, occurredAt, occurredAt, usage.subscriptionId, occurredAt).run();
        if (!Number(committed.meta?.changes || 0)) {
          await shutdown(4003, "subscription expired or revoked");
          return;
        }
        committedUpload = uploaded;
        committedDownload = downloaded;
      } catch (error) {
        console.error("ZERYNX_USAGE_METER_FAILURE", error instanceof Error ? error.message : "unknown");
        await shutdown(1011, "usage meter unavailable");
        throw error;
      }
    };

    flushQueue = flushQueue.then(run, run);
    return flushQueue;
  };

  // Pause TCP reads while the client WebSocket has a large outbound queue.
  // This keeps slow mobile links from turning a fast upstream into unbounded memory growth.
  handshakeTimer = setTimeout(() => { if (!initialized) void shutdown(1008, "handshake timeout"); }, handshakeTimeoutMs);

  const waitForClientCapacity = async (): Promise<boolean> => {
    while (!closed && server.readyState === WebSocket.OPEN) {
      const buffered = Number((server as WebSocket & { bufferedAmount?: number }).bufferedAmount || 0);
      if (buffered < clientBufferHighWaterBytes) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, CLIENT_BUFFER_POLL_MS));
    }
    return false;
  };

  const startDownloadPump = async (): Promise<void> => {
    if (!upstream) return;
    reader = upstream.readable.getReader();
    try {
      while (!closed) {
        const part = await reader.read();
        if (part.done) break;
        if (!part.value?.byteLength || server.readyState !== WebSocket.OPEN) continue;

        if (!await waitForClientCapacity()) break;
        const allowed = await reserveQuota(part.value.byteLength);
        if (allowed > 0) {
          if (server.readyState !== WebSocket.OPEN) {
            reservedRemaining += allowed;
            break;
          }
          try {
            server.send(part.value.subarray(0, allowed));
            downloaded += allowed;
          } catch (error) {
            reservedRemaining += allowed;
            throw error;
          }
        }
        if (allowed < part.value.byteLength) {
          stage = "quota_exhausted_download";
          await flushUsage(true);
          await shutdown(4003, "quota exceeded");
          break;
        }
        if ((uploaded - committedUpload) + (downloaded - committedDownload) >= RESERVATION_CHUNK_BYTES) await flushUsage(false);
      }
    } catch (error) {
      if (!closed) console.error("ZERYNX_VLESS_DOWNLOAD_FAILURE", error instanceof Error ? error.message : "unknown");
    } finally {
      try { reader?.releaseLock(); } catch {}
      try { await flushUsage(true); } catch {}
      await shutdown();
    }
  };

  server.addEventListener("message", (event: MessageEvent) => {
    writeQueue = writeQueue.then(async () => {
      if (closed) return;
      const bytes = await eventBytes(event.data);
      if (bytes.byteLength > maxFrameBytes) throw new Error("VLESS_FRAME_TOO_LARGE");

      if (!initialized) {
        stage = "parse_vless_header";
        const parsed = parseVlessRequest(bytes);
        if (!isAllowedVlessDestination(parsed.hostname, parsed.port)) throw new Error("VLESS_DESTINATION_BLOCKED");

        stage = "authenticate_subscription";
        const uuidHash = await sha256(parsed.uuid.toLowerCase());
        const row = await env.DB!.prepare(
          "SELECT c.subscription_id, s.quota_bytes, s.expires_at FROM client_credentials c JOIN subscriptions s ON s.id = c.subscription_id WHERE c.uuid_hash = ? AND s.status = 'active' AND s.expires_at > ? AND (s.quota_bytes IS NULL OR s.used_bytes < s.quota_bytes) LIMIT 1"
        ).bind(uuidHash, new Date().toISOString()).first<Record<string, unknown>>();
        if (!row) throw new Error("VLESS_AUTH_OR_SUBSCRIPTION_INVALID");

        usage = {
          subscriptionId: String(row.subscription_id),
          quotaBytes: row.quota_bytes === null ? null : Number(row.quota_bytes),
          expiresAt: String(row.expires_at)
        };
        accessTimer = setInterval(() => {
          if (closed || !usage) return;
          void subscriptionIsActive(env.DB!, usage.subscriptionId, accessCheckMs)
            .then((active) => { if (!active && !closed) return shutdown(4003, "subscription expired or revoked"); })
            .catch(() => shutdown(1011, "subscription status unavailable"));
        }, accessCheckMs);

        stage = "open_outbound_tcp";
        upstream = connect({ hostname: parsed.hostname, port: parsed.port }, { allowHalfOpen: true });
        let connectTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            upstream.opened,
            new Promise<never>((_, reject) => {
              connectTimer = setTimeout(() => reject(new Error("VLESS_CONNECT_TIMEOUT")), connectTimeoutMs);
            })
          ]);
        } finally {
          if (connectTimer) clearTimeout(connectTimer);
        }
        stage = "prepare_tcp_writer";
        writer = upstream.writable.getWriter();
        server.send(new Uint8Array([parsed.version, 0]));
        initialized = true;
        if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = undefined; }

        if (parsed.payload.byteLength) {
          stage = "write_initial_tcp_payload";
          const allowed = await reserveQuota(parsed.payload.byteLength);
          if (allowed > 0) {
            await writer.write(parsed.payload.subarray(0, allowed));
            uploaded += allowed;
          }
          if (allowed < parsed.payload.byteLength) {
            stage = "quota_exhausted_upload";
            await flushUsage(true);
            await shutdown(4003, "quota exceeded");
            return;
          }
        }

        stage = "start_tcp_download_pump";
        void startDownloadPump();
        stage = "active_tunnel";
      } else {
        if (!writer) throw new Error("VLESS_UPSTREAM_NOT_READY");
        const allowed = await reserveQuota(bytes.byteLength);
        if (allowed > 0) {
          await writer.write(bytes.subarray(0, allowed));
          uploaded += allowed;
        }
        if (allowed < bytes.byteLength) {
          stage = "quota_exhausted_upload";
          await flushUsage(true);
          await shutdown(4003, "quota exceeded");
          return;
        }
        if ((uploaded - committedUpload) + (downloaded - committedDownload) >= RESERVATION_CHUNK_BYTES) await flushUsage(false);
      }
    }).catch(async (error) => {
      console.error("ZERYNX_VLESS_SESSION_FAILURE", JSON.stringify({
        stage,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined
      }));
      try { await flushUsage(true); } catch {}
      await shutdown(1008, "connection rejected");
    });
  });

  server.addEventListener("close", () => {
    void flushUsage(true).catch(() => undefined).finally(() => shutdown());
  });
  server.addEventListener("error", () => {
    void flushUsage(true).catch(() => undefined).finally(() => shutdown(1011, "websocket error"));
  });

  return new Response(null, { status: 101, webSocket: client });
}
