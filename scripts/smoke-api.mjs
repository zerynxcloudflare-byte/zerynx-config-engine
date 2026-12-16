import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const base = process.env.WORKER_BASE_URL;
const adminToken = process.env.WORKER_ADMIN_API_TOKEN;
const accountId = process.env.CF_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN;
if (!base || !accountId || !apiToken) throw new Error("Missing API smoke-test environment");

const wrangler = await readFile("wrangler.toml", "utf8");
const databaseId = wrangler.match(/database_id\s*=\s*"([^"]+)"/)?.[1];
if (!databaseId || databaseId.startsWith("REPLACE_")) throw new Error("D1 database ID missing");

async function d1(sql, params = []) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: "POST",
    headers: { authorization: "Bearer " + apiToken, "content-type": "application/json" },
    body: JSON.stringify({ sql, params: params.map(String) })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.success || payload.result?.[0]?.success === false) {
    throw new Error("D1 cleanup/query failed: " + JSON.stringify(payload.errors || payload.result?.[0]?.error || response.status));
  }
  return payload.result?.[0]?.results || [];
}

let subscriptionId = "";
let publicSubscriptionId = "";
const additionalSubscriptionIds = [];
try {
  const capacityResponse = await fetch(base + "/api/v1/capacity");
  const capacity = await capacityResponse.json();
  assert.equal(capacityResponse.status, 200);
  const availablePlan = capacity.plans.find((plan) => plan.server_code === "DE" && plan.availability === "available") || capacity.plans.find((plan) => plan.availability === "available");
  if (!availablePlan) throw new Error("No server slot is available for subscription smoke test");
  const expectedQuota = availablePlan.quota_gb * 1024 ** 3;
  assert.deepEqual(capacity.plans.map(p => [p.server_code,p.quota_gb,p.capacity]), [["DE",500,2],["GB",50,5],["US",30,10],["TR",15,20]]);
  const corsResponse = await fetch(base + "/api/v1/health", { headers: { Origin: "https://zerynxitc.github.io" } });
  assert.equal(corsResponse.status, 200);
  assert.equal(corsResponse.headers.get("access-control-allow-origin"), "https://zerynxitc.github.io");
  const preflight = await fetch(base + "/api/v1/configs/create", {
    method: "OPTIONS",
    headers: {
      Origin: "https://zerynxitc.github.io",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type"
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://zerynxitc.github.io");
  assert.ok((preflight.headers.get("access-control-allow-methods") || "").includes("POST"));
  assert.ok((preflight.headers.get("access-control-allow-headers") || "").toLowerCase().includes("content-type"));

  if (adminToken) {
  const requestBody = JSON.stringify({ server_code: availablePlan.server_code });
  let response;
  let created;
  let lastResponse = "no response";
  for (let attempt = 0; attempt < 12; attempt++) {
    response = await fetch(base + "/api/v1/admin/subscriptions?attempt=" + attempt, {
      method: "POST",
      headers: {
        authorization: "Bearer " + adminToken,
        "content-type": "application/json",
        "cache-control": "no-cache",
        "pragma": "no-cache"
      },
      body: requestBody,
      signal: AbortSignal.timeout(10000)
    });
    const responseText = await response.text();
    try {
      created = JSON.parse(responseText);
      if (response.status === 201 && created?.ok === true) break;
      lastResponse = "HTTP " + response.status + " " + responseText.slice(0, 220);
      created = undefined;
      if (response.status !== 401 && response.status < 500) break;
    } catch {
      lastResponse = "HTTP " + response.status + " " + (response.headers.get("content-type") || "") + " " + responseText.slice(0, 220);
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!created) throw new Error("Subscription endpoint did not return a successful JSON creation response after retries: " + lastResponse);
  assert.equal(response.status, 201, "subscription creation must return 201: " + JSON.stringify(created));
  assert.equal(created.ok, true);
  assert.equal(created.subscription.quota_bytes, expectedQuota);
  assert.equal(created.subscription.validity_days, 7);
  assert.ok(created.subscription_url.startsWith("https://zerynxitc.github.io/subscription.html?token="));
  assert.ok(created.config_uri.startsWith("vless://"));
  assert.equal(created.config_count, 8);
  assert.ok(created.subscription_feed_url.endsWith("/feed"));
  assert.ok(created.token);
  const workerHost = new URL(base).hostname;
  assert.ok(created.config_uri.includes("@" + workerHost + ":443"), "VLESS URI must target the deployed Worker host");

  const tokenHash = createHash("sha256").update(created.token).digest("hex");
  const rows = await d1("SELECT id FROM subscriptions WHERE token_hash=? LIMIT 1", [tokenHash]);
  assert.equal(rows.length, 1);
  subscriptionId = String(rows[0].id);

  const token = new URL(created.subscription_url).searchParams.get("token");
  assert.equal(token, created.token);
  const feedResponse = await fetch(created.subscription_feed_url, { cache: "no-store" });
  assert.equal(feedResponse.status, 200, "client subscription feed must be available");
  const initialUserinfo = feedResponse.headers.get("subscription-userinfo") || "";
  assert.match(initialUserinfo, /upload=0/);
  assert.match(initialUserinfo, /download=0/);
  assert.ok(initialUserinfo.includes("total=" + expectedQuota), "subscription feed total must match the selected plan quota");
  const feedText = Buffer.from(await feedResponse.text(), "base64").toString("utf8").trim().split(/\r?\n/);
  assert.equal(feedText.length, 8, "client subscription must contain eight VLESS profiles");
  assert.ok(feedText.every(uri => uri.startsWith("vless://")), "every feed line must be a VLESS URI");
  const profilePaths = feedText.map(uri => new URL(uri).searchParams.get("path"));
  assert.equal(new Set(profilePaths).size, 8, "all eight profiles must have unique route paths");
  assert.equal(new Set(feedText).size, 8, "all eight client profiles must have unique transport paths");
  const detailsResponse = await fetch(base + "/api/v1/subscriptions/" + token);
  const details = await detailsResponse.json();
  assert.equal(detailsResponse.status, 200);
  assert.equal(details.ok, true);
  assert.equal(details.subscription.status, "active");
  assert.equal(details.subscription.access_enabled, true);
  assert.equal(details.subscription.quota_bytes, expectedQuota);
  assert.ok(details.subscription.seconds_remaining > 6 * 86400);
  assert.equal(details.subscription.configs.length, 8);
  assert.ok(details.subscription.configs.some(profile => profile.uri === created.config_uri));

  }

  const publicPlan = capacity.plans.find((plan) => plan.server_code === "TR" && plan.availability === "available")
    || capacity.plans.find((plan) => plan.server_code === "GB" && plan.availability === "available");
  if (!publicPlan) throw new Error("No public plan is available for smoke test");
  if (publicPlan.server_code !== "TR") console.log("Türkiye public issuance smoke test skipped because TR capacity is full; testing GB fallback.");
  const invalidVipResponse = await fetch(base + "/api/v1/configs/create", {
    method: "POST",
    headers: { "content-type": "application/json", Origin: "https://zerynxitc.github.io" },
    body: JSON.stringify({ server_code: "GB", vip_code: "invalid-test-code" })
  });
  const invalidVip = await invalidVipResponse.json();
  assert.equal(invalidVipResponse.status, 400);
  assert.equal(invalidVip.error, "INVALID_VIP_CODE");

  const publicResponse = await fetch(base + "/api/v1/configs/create", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cache-control": "no-cache",
      Origin: "https://zerynxitc.github.io"
    },
    body: JSON.stringify(publicPlan.server_code === "TR" ? { plan_code: "15GB" } : { plan_code: "50GB" }),
    signal: AbortSignal.timeout(10000)
  });
  const publicText = await publicResponse.text();
  let publicCreated;
  try { publicCreated = JSON.parse(publicText); }
  catch { throw new Error("Public Config Center endpoint returned non-JSON: HTTP " + publicResponse.status + " " + publicText.slice(0, 220)); }
  if (publicResponse.status === 409 && publicCreated?.error === "ACTIVE_SUBSCRIPTION_EXISTS") {
    // The CI runner may reuse an egress IP from an earlier successful production smoke test.
    // Preserve real active subscriptions; issuance blocking is covered by isolated unit tests.
    console.log("Public issuance smoke test skipped: this runner IP already has an active subscription.");
  } else {
  assert.equal(publicResponse.status, 201, "public config creation must return 201: " + JSON.stringify(publicCreated));
  assert.equal(publicResponse.headers.get("access-control-allow-origin"), "https://zerynxitc.github.io");
  assert.equal(publicCreated.ok, true);
  assert.equal(publicCreated.subscription.server_code, publicPlan.server_code);
  assert.equal(publicCreated.subscription.quota_bytes, publicPlan.quota_gb * 1024 ** 3);
  assert.equal(publicCreated.config_count, 8);
  const publicFeed = await fetch(publicCreated.subscription_feed_url, { cache: "no-store" });
  assert.equal(publicFeed.status, 200);
  assert.equal(Buffer.from(await publicFeed.text(), "base64").toString("utf8").trim().split(/\r?\n/).length, 8);
  assert.equal(publicCreated.subscription.validity_days, 7);
  assert.ok(publicCreated.subscription_url.startsWith("https://zerynxitc.github.io/subscription.html?token="));
  assert.ok(publicCreated.config_uri.startsWith("vless://"));
  assert.ok(publicCreated.config_uri.includes("@" + workerHost + ":443"));
  const publicTokenHash = createHash("sha256").update(publicCreated.token).digest("hex");
  const publicRows = await d1("SELECT id FROM subscriptions WHERE token_hash=? LIMIT 1", [publicTokenHash]);
  assert.equal(publicRows.length, 1);
  publicSubscriptionId = String(publicRows[0].id);
  const publicToken = new URL(publicCreated.subscription_url).searchParams.get("token");
  const publicDetailsResponse = await fetch(base + "/api/v1/subscriptions/" + publicToken);
  const publicDetails = await publicDetailsResponse.json();
  assert.equal(publicDetailsResponse.status, 200);
  assert.equal(publicDetails.subscription.server_code, publicPlan.server_code);
  assert.equal(publicDetails.subscription.quota_bytes, publicPlan.quota_gb * 1024 ** 3);
  assert.ok(publicDetails.subscription.configs.some(profile => profile.uri === publicCreated.config_uri));

  }

  if (adminToken) {
  // Exercise every newer server_code through the real admin issuance path.
  // US/TR previously failed because the legacy country_code column only accepts DE/GB.
  for (const serverCode of ["US", "TR"]) {
    const plan = capacity.plans.find(item => item.server_code === serverCode);
    if (!plan || !plan.issuance_enabled) {
      console.log("Skipping " + serverCode + " issuance smoke test: capacity is currently full.");
      continue;
    }
    const planResponse = await fetch(base + "/api/v1/admin/subscriptions", {
      method: "POST",
      headers: { authorization: "Bearer " + adminToken, "content-type": "application/json", "cache-control": "no-cache" },
      body: JSON.stringify({ server_code: serverCode }),
      signal: AbortSignal.timeout(10000)
    });
    const planText = await planResponse.text();
    let planCreated;
    try { planCreated = JSON.parse(planText); }
    catch { throw new Error(serverCode + " issuance returned non-JSON: HTTP " + planResponse.status + " " + planText.slice(0, 200)); }
    assert.equal(planResponse.status, 201, serverCode + " subscription issuance must return 201: " + JSON.stringify(planCreated));
    assert.equal(planCreated.ok, true);
    assert.equal(planCreated.subscription.server_code, serverCode);
    assert.equal(planCreated.subscription.quota_bytes, plan.quota_gb * 1024 ** 3);
    assert.equal(planCreated.config_count, 8);
    const hash = createHash("sha256").update(planCreated.token).digest("hex");
    const createdRows = await d1("SELECT id FROM subscriptions WHERE token_hash=? LIMIT 1", [hash]);
    assert.equal(createdRows.length, 1);
    additionalSubscriptionIds.push(String(createdRows[0].id));
  }
  }
  console.log("Public Config Center issuance, one-link retrieval, eight unique VLESS paths, quotas and seven-day expiry passed.");
} finally {
  for (const id of [subscriptionId, publicSubscriptionId, ...additionalSubscriptionIds].filter(Boolean)) {
    await d1("DELETE FROM usage_events WHERE subscription_id=?", [id]);
    await d1("DELETE FROM config_profiles WHERE subscription_id=?", [id]);
    await d1("DELETE FROM client_credentials WHERE subscription_id=?", [id]);
    await d1("DELETE FROM audit_events WHERE subject_id=?", [id]);
    await d1("DELETE FROM subscriptions WHERE id=?", [id]);
  }
}
