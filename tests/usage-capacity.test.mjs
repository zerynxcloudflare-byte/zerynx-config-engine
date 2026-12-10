import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const db = new DatabaseSync(":memory:");
for (const migration of [
  "0001_init.sql","0002_subscription_capacity.sql","0002_usage_counter_triggers.sql",
  "0003_fix_usage_delete_trigger.sql","0003_plan_invariants.sql","0004_vless_credentials.sql",
  "0005_capacity_metering_guard.sql","0006_server_plans_vip.sql","0007_germany_display_capacity.sql","0008_germany_capacity_four_issuable.sql","0009_germany_capacity_full.sql"
]) db.exec(readFileSync(resolve(root, "migrations", migration), "utf8"));

const plans = {
  DE: { quota: 500 * 1024 ** 3, country: "DE" },
  GB: { quota: 50 * 1024 ** 3, country: "GB" },
  US: { quota: 30 * 1024 ** 3, country: "GB" },
  TR: { quota: 15 * 1024 ** 3, country: "GB" }
};
function insertSubscription(id, server = "DE", options = {}) {
  const created = new Date().toISOString();
  const unlimited = Boolean(options.unlimited);
  const expires = unlimited ? "9999-12-31T23:59:59.000Z" : new Date(Date.parse(created) + 7 * 86400000).toISOString();
  const quota = options.unlimitedQuota ? null : plans[server].quota;
  db.prepare("INSERT INTO subscriptions (id,user_id,token_hash,country_code,server_code,status,expires_at,quota_bytes,unlimited_expiry,created_at) VALUES (?,?,?,?,?,'active',?,?,?,?)")
    .run(id,"user-"+id,"token-"+id,plans[server].country,server,expires,quota,unlimited?1:0,created);
}

test("Germany capacity is fully available and reflects only real active subscriptions", () => {
  for(let i=0;i<5;i++)insertSubscription("de-"+i,"DE");
  assert.throws(()=>insertSubscription("de-over","DE"),/SERVER_CAPACITY_REACHED/);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM subscriptions WHERE server_code='DE' AND status='active'").get().count),5);
  assert.doesNotThrow(()=>db.prepare("UPDATE subscriptions SET used_bytes=quota_bytes WHERE id=?").run("de-0"));
  db.prepare("DELETE FROM subscriptions WHERE server_code='DE'").run();
});

test("UK, US and Türkiye enforce their independent account limits", () => {
  for(let i=0;i<5;i++)insertSubscription("gb-"+i,"GB");
  assert.throws(()=>insertSubscription("gb-over","GB"),/SERVER_CAPACITY_REACHED/);
  for(let i=0;i<10;i++)insertSubscription("us-"+i,"US");
  assert.throws(()=>insertSubscription("us-over","US"),/SERVER_CAPACITY_REACHED/);
  for(let i=0;i<20;i++)insertSubscription("tr-"+i,"TR");
  assert.throws(()=>insertSubscription("tr-over","TR"),/SERVER_CAPACITY_REACHED/);
  db.prepare("DELETE FROM subscriptions WHERE server_code IN ('GB','US','TR')").run();
});

test("all four server plans enforce their own exact quota", () => {
  for(const [server,plan] of Object.entries(plans)){insertSubscription("quota-"+server,server);const row=db.prepare("SELECT quota_bytes FROM subscriptions WHERE id=?").get("quota-"+server);assert.equal(Number(row.quota_bytes),plan.quota);}
});

test("VIP unlimited plan supports unlimited volume and unlimited expiry", () => {
  insertSubscription("vip-unlimited","US",{unlimited:true,unlimitedQuota:true});
  const row=db.prepare("SELECT quota_bytes,unlimited_expiry,expires_at FROM subscriptions WHERE id=?").get("vip-unlimited");
  assert.equal(row.quota_bytes,null);assert.equal(Number(row.unlimited_expiry),1);assert.ok(String(row.expires_at).startsWith("9999"));
});

test("VIP expiry-only plan keeps the selected server quota and never expires", () => {
  insertSubscription("vip-expiry","GB",{unlimited:true});
  const row=db.prepare("SELECT quota_bytes,unlimited_expiry FROM subscriptions WHERE id=?").get("vip-expiry");
  assert.equal(Number(row.quota_bytes),plans.GB.quota);assert.equal(Number(row.unlimited_expiry),1);
});

test("atomic quota reservations prevent concurrent sessions from exceeding the shared plan", () => {
  insertSubscription("gb-concurrent","GB");const reservation=30*1024**3,now=new Date().toISOString();
  const reserve=()=>db.prepare("UPDATE subscriptions SET used_bytes=used_bytes+?,updated_at=? WHERE id=? AND status='active' AND expires_at>? AND used_bytes+?<=quota_bytes RETURNING used_bytes").get(reservation,now,"gb-concurrent",now,reservation);
  const outcomes=[reserve(),reserve()];assert.equal(outcomes.filter(Boolean).length,1);
  assert.equal(Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id=?").get("gb-concurrent").used_bytes),reservation);
});

test("usage-event triggers add and remove exact bytes once", () => {
  insertSubscription("usage-event","GB");
  db.prepare("INSERT INTO usage_events (id,subscription_id,upload_bytes,download_bytes,source_event_id,occurred_at) VALUES (?,?,?,?,?,?)").run("event-1","usage-event",1234,5678,"source-1",new Date().toISOString());
  assert.equal(Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id='usage-event'").get().used_bytes),6912);
  db.prepare("DELETE FROM usage_events WHERE id='event-1'").run();
  assert.equal(Number(db.prepare("SELECT used_bytes FROM subscriptions WHERE id='usage-event'").get().used_bytes),0);
});

test("test database is closed cleanly",()=>{db.close();assert.equal(true,true);});
