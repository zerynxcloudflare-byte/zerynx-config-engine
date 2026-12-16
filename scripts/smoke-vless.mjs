import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const accountId = process.env.CF_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN;
const workerBase = process.env.WORKER_BASE_URL;
if (!accountId || !apiToken || !workerBase) throw new Error("Missing Cloudflare smoke-test environment");

const wrangler = await readFile("wrangler.toml", "utf8");
const databaseId = wrangler.match(/database_id\s*=\s*"([^"]+)"/)?.[1];
if (!databaseId || databaseId.startsWith("REPLACE_")) throw new Error("D1 database ID not found in generated wrangler.toml");

const hash = (value) => createHash("sha256").update(value).digest("hex");
async function d1(sql, params = []) {
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/d1/database/" + databaseId + "/query",
    {
      method: "POST",
      headers: { authorization: "Bearer " + apiToken, "content-type": "application/json" },
      body: JSON.stringify({ sql, params: params.map(String) })
    }
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.success || payload.result?.[0]?.success === false) {
    throw new Error("D1 smoke query failed: " + JSON.stringify(payload.errors || payload.result?.[0]?.error || response.status));
  }
  return payload.result?.[0]?.results || [];
}

const id = randomUUID();
const quotaTestId = randomUUID();
const expiredTestId = randomUUID();
const userId = randomUUID();
const quotaTestUserId = randomUUID();
const expiredTestUserId = randomUUID();
const tokenHash = hash(randomUUID() + randomUUID());
const clientUuid = randomUUID();
const quotaTestUuid = randomUUID();
const expiredTestUuid = randomUUID();
const uuidHash = hash(clientUuid.toLowerCase());
const quotaTestUuidHash = hash(quotaTestUuid.toLowerCase());
const expiredTestUuidHash = hash(expiredTestUuid.toLowerCase());
const now = new Date();
const expiresAt = new Date(now.getTime() + 7 * 86400000).toISOString();
let seeded = false;
let quotaTestSeeded = false;
let expiredTestSeeded = false;

try {
  const capacityRows = await d1(
    "SELECT server_code, COUNT(*) AS active_count FROM subscriptions WHERE status='active' AND expires_at>? AND (quota_bytes IS NULL OR used_bytes<quota_bytes) GROUP BY server_code",
    [now.toISOString()]
  );
  const counts = Object.fromEntries(capacityRows.map((row) => [row.server_code, Number(row.active_count)]));
  const limits = { DE: 2, GB: 5, US: 10, TR: 20 };
  const quotas = { DE: 500 * 1024 ** 3, GB: 50 * 1024 ** 3, US: 30 * 1024 ** 3, TR: 15 * 1024 ** 3 };
  const bucket = Object.keys(limits).find((code) => (counts[code] || 0) + 2 <= limits[code]);
  if (!bucket) throw new Error("No free server slot is available for the isolated TCP smoke test");
  const quota = quotas[bucket];
  const countryCode = bucket === "DE" ? "DE" : "GB";

  await d1(
    "INSERT INTO subscriptions (id,user_id,token_hash,status,expires_at,quota_bytes,used_bytes,country_code,server_code) VALUES (?,?,?,'active',?,?,0,?,?)",
    [id, userId, tokenHash, expiresAt, quota, countryCode, bucket]
  );
  seeded = true;
  await d1(
    "INSERT INTO client_credentials (id,subscription_id,uuid_hash) VALUES (?,?,?)",
    [randomUUID(), id, uuidHash]
  );

  const hostBytes = Buffer.from("tcpbin.com", "utf8");
  const uuidBytes = Buffer.from(clientUuid.replaceAll("-", ""), "hex");
  const prefix = "ZERYNX-RAW-TCP-SMOKE-7D4A9C:";
  const line = Buffer.from(prefix + "x".repeat(4096 - Buffer.byteLength(prefix) - 1) + "\n", "utf8");
  const chunks = Array.from({ length: 256 }, () => line);
  const requestPayload = Buffer.concat(chunks);
  const vlessHeader = Buffer.from([0, ...uuidBytes, 0, 1, 16, 146, 2, hostBytes.length, ...hostBytes]);
  const frame = vlessHeader;

  let routeProbe;
  let routeProbeBody = "";
  let routeProbeError = "";
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      routeProbe = await fetch(workerBase.replace(/\/+$/, "") + "/api/v1/connect/balanced?probe=" + Date.now() + "-" + attempt, {
        headers: { "cache-control": "no-cache", "pragma": "no-cache" },
        signal: AbortSignal.timeout(10000)
      });
      routeProbeBody = await routeProbe.text();
      if (routeProbe.status === 426) break;
      routeProbeError = "HTTP " + routeProbe.status + " " + routeProbeBody.slice(0, 160);
    } catch (error) {
      routeProbeError = error instanceof Error ? error.message : String(error);
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  assert.equal(routeProbe?.status, 426, "VLESS route must require WebSocket upgrade; last probe: " + routeProbeError);
  const socketUrl = workerBase.replace(/^https:/, "wss:").replace(/\/+$/, "") + "/api/v1/connect/balanced";

  let startedAt = 0;
  let response;
  let websocketError;
  for (let attempt = 0; attempt < 3 && !response; attempt++) {
    try {
      response = await new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl);
    ws.binaryType = "arraybuffer";
    let receivedProtocolHeader = false;
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("VLESS TCP tunnel timed out"));
    }, 20000);

    ws.addEventListener("open", () => ws.send(frame));
    ws.addEventListener("message", async (event) => {
      try {
        const chunk = event.data instanceof ArrayBuffer
          ? Buffer.from(event.data)
          : Buffer.from(await event.data.arrayBuffer());
        let payload = chunk;
        if (!receivedProtocolHeader) {
          assert.ok(chunk.length >= 2, "VLESS response header must contain two bytes");
          assert.equal(chunk[0], 0, "VLESS response version must be zero");
          assert.equal(chunk[1], 0, "VLESS response addon length must be zero");
          receivedProtocolHeader = true;
          startedAt = Date.now();
          for (const uploadChunk of chunks) ws.send(uploadChunk);
          payload = chunk.subarray(2);
        }
        if (payload.length) received = Buffer.concat([received, payload]);
        if (received.length >= requestPayload.length) {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve(received);
        }
      } catch (error) {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        reject(error);
      }
    });
    ws.addEventListener("error", (event) => {
      clearTimeout(timer);
      reject(new Error("WebSocket transport failed: " + (event?.message || "handshake rejected")));
    });
    ws.addEventListener("close", () => {
      if (!receivedProtocolHeader || received.length < requestPayload.length) {
        clearTimeout(timer);
        reject(new Error("VLESS tunnel closed before receiving the complete TCP echo"));
      }
    });
      });
    } catch (error) {
      websocketError = error;
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
  if (!response) throw websocketError || new Error("VLESS WebSocket smoke test failed after retries");

  const roundTripMs = Date.now() - startedAt;
  assert.deepEqual(response, requestPayload, "TCP tunnel must echo all 1 MiB byte-for-byte");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const usageRows = await d1("SELECT used_bytes,upload_bytes,download_bytes FROM subscriptions WHERE id=? LIMIT 1", [id]);
  const meteredBytes = Number(usageRows[0]?.used_bytes || 0);
  assert.equal(meteredBytes, requestPayload.length * 2, "D1 metering must exactly equal the upload plus download payload bytes");
  assert.equal(Number(usageRows[0]?.upload_bytes || 0), requestPayload.length, "directional upload counter must match the exact TCP payload");
  assert.equal(Number(usageRows[0]?.download_bytes || 0), requestPayload.length, "directional download counter must match the exact TCP echo");
  const effectiveMbps = (requestPayload.length * 2 * 8) / (roundTripMs * 1000);
  console.log(JSON.stringify({
    test: "VLESS WebSocket/TCP end-to-end",
    payload_bytes_each_direction: requestPayload.length,
    round_trip_ms: roundTripMs,
    measured_transfer_mbps: Number(effectiveMbps.toFixed(3)),
    d1_metered_bytes: meteredBytes
  }));

  const quotaBytes = quota;
  const remainingBytes = 768;
  await d1(
    "INSERT INTO subscriptions (id,user_id,token_hash,status,expires_at,quota_bytes,used_bytes,country_code,server_code) VALUES (?,?,?,'active',?,?,?,?,?)",
    [quotaTestId, quotaTestUserId, hash(randomUUID()), expiresAt, quotaBytes, quotaBytes - remainingBytes, countryCode, bucket]
  );
  quotaTestSeeded = true;
  await d1(
    "INSERT INTO client_credentials (id,subscription_id,uuid_hash) VALUES (?,?,?)",
    [randomUUID(), quotaTestId, quotaTestUuidHash]
  );
  const quotaUuidBytes = Buffer.from(quotaTestUuid.replaceAll("-", ""), "hex");
  const quotaHeader = Buffer.from([0, ...quotaUuidBytes, 0, 1, 16, 146, 2, hostBytes.length, ...hostBytes]);
  const quotaPayload = Buffer.from("Q".repeat(511) + "\n", "utf8");
  const quotaFrame = Buffer.concat([quotaHeader, quotaPayload]);
  const quotaEcho = await new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl);
    ws.binaryType = "arraybuffer";
    let receivedProtocolHeader = false;
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("VLESS quota-boundary tunnel timed out"));
    }, 20000);
    ws.addEventListener("open", () => ws.send(quotaFrame));
    ws.addEventListener("message", async (event) => {
      try {
        const chunk = event.data instanceof ArrayBuffer
          ? Buffer.from(event.data)
          : Buffer.from(await event.data.arrayBuffer());
        let payload = chunk;
        if (!receivedProtocolHeader) {
          assert.ok(chunk.length >= 2, "Quota test VLESS response header must contain two bytes");
          assert.equal(chunk[0], 0);
          assert.equal(chunk[1], 0);
          receivedProtocolHeader = true;
          payload = chunk.subarray(2);
        }
        if (payload.length) received = Buffer.concat([received, payload]);
      } catch (error) {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        reject(error);
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("VLESS quota-boundary WebSocket transport failed"));
    });
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      if (!receivedProtocolHeader) reject(new Error("Quota-boundary tunnel closed before VLESS response header"));
      else resolve(received);
    });
  });
  assert.deepEqual(quotaEcho, quotaPayload.subarray(0, 256), "VLESS must stop forwarding exactly when the remaining aggregate quota is consumed");
  const quotaUsageRows = await d1("SELECT used_bytes,upload_bytes,download_bytes FROM subscriptions WHERE id=? LIMIT 1", [quotaTestId]);
  assert.equal(Number(quotaUsageRows[0]?.used_bytes || 0), quotaBytes, "D1 usage must stop exactly at the subscription quota");
  assert.equal(Number(quotaUsageRows[0]?.upload_bytes || 0), 512, "quota-boundary upload counter must be exact");
  assert.equal(Number(quotaUsageRows[0]?.download_bytes || 0), 256, "quota-boundary download counter must be exact");
  console.log("VLESS aggregate quota boundary test passed: 512 upload bytes + 256 download bytes = 768 remaining bytes.");

  const expiredCreatedAt = new Date(Date.now() - 8 * 86400000).toISOString();
  const expiredAt = new Date(Date.now() - 86400000).toISOString();
  await d1(
    "INSERT INTO subscriptions (id,user_id,token_hash,status,created_at,updated_at,expires_at,quota_bytes,used_bytes,country_code,server_code) VALUES (?,?,?,'active',?,?,?,?,0,?,?)",
    [expiredTestId, expiredTestUserId, hash(randomUUID()), expiredCreatedAt, expiredCreatedAt, expiredAt, quota, countryCode, bucket]
  );
  expiredTestSeeded = true;
  await d1(
    "INSERT INTO client_credentials (id,subscription_id,uuid_hash) VALUES (?,?,?)",
    [randomUUID(), expiredTestId, expiredTestUuidHash]
  );
  const expiredUuidBytes = Buffer.from(expiredTestUuid.replaceAll("-", ""), "hex");
  const expiredHeader = Buffer.from([0, ...expiredUuidBytes, 0, 1, 16, 146, 2, hostBytes.length, ...hostBytes]);
  const expiredCloseCode = await new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("Expired-subscription rejection timed out"));
    }, 10000);
    ws.addEventListener("open", () => ws.send(expiredHeader));
    ws.addEventListener("message", () => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      reject(new Error("Expired subscription unexpectedly received a VLESS response"));
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("Expired-subscription WebSocket handshake failed unexpectedly"));
    });
    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      resolve(event.code);
    });
  });
  assert.equal(expiredCloseCode, 1008, "Expired subscriptions must be rejected before VLESS authentication succeeds");
  console.log("Expired subscription rejection test passed.");

} finally {
  if (seeded) {
    await d1("DELETE FROM usage_events WHERE subscription_id=?", [id]).catch(() => []);
    await d1("DELETE FROM audit_events WHERE subject_id=?", [id]).catch(() => []);
    await d1("DELETE FROM subscriptions WHERE id=?", [id]).catch(() => []);
  }
  if (quotaTestSeeded) {
    await d1("DELETE FROM usage_events WHERE subscription_id=?", [quotaTestId]).catch(() => []);
    await d1("DELETE FROM client_credentials WHERE subscription_id=?", [quotaTestId]).catch(() => []);
    await d1("DELETE FROM audit_events WHERE subject_id=?", [quotaTestId]).catch(() => []);
    await d1("DELETE FROM subscriptions WHERE id=?", [quotaTestId]).catch(() => []);
  }
  if (expiredTestSeeded) {
    await d1("DELETE FROM usage_events WHERE subscription_id=?", [expiredTestId]).catch(() => []);
    await d1("DELETE FROM client_credentials WHERE subscription_id=?", [expiredTestId]).catch(() => []);
    await d1("DELETE FROM audit_events WHERE subject_id=?", [expiredTestId]).catch(() => []);
    await d1("DELETE FROM subscriptions WHERE id=?", [expiredTestId]).catch(() => []);
  }
}
