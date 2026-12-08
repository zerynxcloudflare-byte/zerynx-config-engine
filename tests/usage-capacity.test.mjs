import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const db = new DatabaseSync(":memory:");
for (const migration of [
  "0001_init.sql",
  "0002_subscription_capacity.sql",
  "0002_usage_counter_triggers.sql",
  "0003_fix_usage_delete_trigger.sql",
  "0003_plan_invariants.sql",
  "0004_vless_credentials.sql",
  "0005_capacity_metering_guard.sql"
]) db.exec(readFileSync(resolve(root, "migrations", migration), "utf8"));

const quota = 100 * 1024 ** 3;
function insertSubscription(id) {
  const created = new Date().toISOString();
  const expires = new Date(Date.parse(created) + 7 * 86400000).toISOString();
  db.prepare(
    "INSERT INTO subscriptions (id,user_id,token_hash,country_code,status,expires_at,quota_bytes,created_at) VALUES (?,? ,?,'DE','active',?,?,?)"
  ).run(id, "user-" + id, "token-" + id, expires, quota, created);
}

test("quota metering can reach the exact limit when all 25 country slots are occupied", () => {
  for (let i = 0; i < 25; i++) insertSubscription("de-" + i);
  assert.doesNotThrow(() => {
    db.prepare("UPDATE subscriptions SET used_bytes = quota_bytes WHERE id = ?").run("de-0");
  });
  const activeCapacity = db.prepare(
    "SELECT COUNT(*) AS count FROM subscriptions WHERE country_code='DE' AND status='active' AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND used_bytes<quota_bytes"
  ).get().count;
  assert.equal(activeCapacity, 24);
});

test("atomic quota reservations prevent concurrent sessions from exceeding the shared plan", () => {
  const id = "gb-concurrent-reservation";
  const created = new Date().toISOString();
  const expires = new Date(Date.parse(created) + 7 * 86400000).toISOString();
  const planQuota = 50 * 1024 ** 3;
  db.prepare(
    "INSERT INTO subscriptions (id,user_id,token_hash,country_code,status,expires_at,quota_bytes,created_at) VALUES (?,? ,?,'GB','active',?,?,?)"
  ).run(id, "user-" + id, "token-" + id, expires, planQuota, created);

  const reservation = 30 * 1024 ** 3;
  const now = new Date().toISOString();
  const reserve = () => db.prepare(
    "UPDATE subscriptions SET used_bytes = used_bytes + ?, updated_at = ? WHERE id = ? AND status = 'active' AND expires_at > ? AND used_bytes + ? <= quota_bytes RETURNING used_bytes"
  ).get(reservation, now, id, now, reservation);

  const outcomes = [reserve(), reserve()];
  assert.equal(outcomes.filter(Boolean).length, 1, "only one concurrent 30GB reservation may fit in a 50GB plan");
  assert.equal(Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id = ?").get(id).used_bytes), reservation);
  db.prepare("DELETE FROM subscriptions WHERE id = ?").run(id);
});

test("usage-event triggers add and remove exact bytes once", () => {
  const before = Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id='de-1'").get().used_bytes);
  db.prepare(
    "INSERT INTO usage_events (id,subscription_id,upload_bytes,download_bytes,source_event_id,occurred_at) VALUES (?,?,?,?,?,?)"
  ).run("event-1", "de-1", 1234, 5678, "source-1", new Date().toISOString());
  assert.equal(Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id='de-1'").get().used_bytes), before + 6912);
  db.prepare("DELETE FROM usage_events WHERE id='event-1'").run();
  assert.equal(Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id='de-1'").get().used_bytes), before);
});

test("test database is closed cleanly", () => {
  db.close();
  assert.equal(true, true);
});
