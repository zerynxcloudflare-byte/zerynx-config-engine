import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(resolve(root, "migrations/0001_init.sql"), "utf8"));
db.exec(readFileSync(resolve(root, "migrations/0002_subscription_capacity.sql"), "utf8"));
db.exec(readFileSync(resolve(root, "migrations/0003_plan_invariants.sql"), "utf8"));

const quota = { DE: 100 * 1024 ** 3, GB: 50 * 1024 ** 3 };
function insertSubscription(id, country, overrides = {}) {
  const created = new Date().toISOString();
  const expires = new Date(Date.parse(created) + 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    "INSERT INTO subscriptions (id, user_id, token_hash, country_code, status, expires_at, quota_bytes, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)"
  ).run(id, "test-user", "hash-" + id, country, overrides.expires_at || expires, overrides.quota_bytes ?? quota[country], created);
}

test("country capacity is isolated and capped at 25 active subscriptions", () => {
  for (let i = 0; i < 25; i++) insertSubscription("de-" + i, "DE");
  assert.throws(() => insertSubscription("de-25", "DE"), /COUNTRY_CAPACITY_REACHED/);

  for (let i = 0; i < 25; i++) insertSubscription("gb-" + i, "GB");
  assert.throws(() => insertSubscription("gb-25", "GB"), /COUNTRY_CAPACITY_REACHED/);

  db.prepare("UPDATE subscriptions SET status = 'expired' WHERE id = ?").run("de-0");
  insertSubscription("de-replacement", "DE");
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM subscriptions WHERE country_code = 'DE' AND status = 'active' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')").get().count,
    25
  );
});

test("country plans enforce 100 GB Germany and 50 GB UK", () => {
  const wrongGermanyQuota = 50 * 1024 ** 3;
  const created = new Date().toISOString();
  const expires = new Date(Date.parse(created) + 7 * 24 * 60 * 60 * 1000).toISOString();
  assert.throws(() => {
    db.prepare(
      "INSERT INTO subscriptions (id, user_id, token_hash, country_code, status, expires_at, quota_bytes, created_at) VALUES (?, ?, ?, 'DE', 'expired', ?, ?, ?)"
    ).run("bad-quota", "test-user", "hash-bad-quota", expires, wrongGermanyQuota, created);
  }, /COUNTRY_QUOTA_MISMATCH/);
});

test("subscriptions must expire after seven days", () => {
  const created = new Date().toISOString();
  const expires = new Date(Date.parse(created) + 8 * 24 * 60 * 60 * 1000).toISOString();
  assert.throws(() => {
    db.prepare(
      "INSERT INTO subscriptions (id, user_id, token_hash, country_code, status, expires_at, quota_bytes, created_at) VALUES (?, ?, ?, 'GB', 'expired', ?, ?, ?)"
    ).run("bad-expiry", "test-user", "hash-bad-expiry", expires, quota.GB, created);
  }, /SUBSCRIPTION_MUST_EXPIRE_IN_SEVEN_DAYS/);
});

test("a subscription cannot contain more than eight enabled or disabled profiles", () => {
  const id = "gb-0";
  const insert = db.prepare(
    "INSERT INTO config_profiles (id, subscription_id, protocol, display_name, config_uri) VALUES (?, ?, 'vless', ?, ?)"
  );
  for (let i = 0; i < 8; i++) insert.run("profile-" + i, id, "Profile " + i, "vless://placeholder-" + i);
  assert.throws(() => insert.run("profile-8", id, "Profile 8", "vless://placeholder-8"), /MAX_EIGHT_CONFIG_PROFILES/);
});

test("test database is closed cleanly", () => {
  db.close();
  assert.equal(true, true);
});
