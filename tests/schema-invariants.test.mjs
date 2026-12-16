import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const plans={DE:{quota:500*1024**3,country:"DE",limit:2},GB:{quota:50*1024**3,country:"GB",limit:5},US:{quota:30*1024**3,country:"GB",limit:10},TR:{quota:15*1024**3,country:"GB",limit:20}};
function makeDb(){const db=new DatabaseSync(":memory:");for(const migration of ["0001_init.sql","0002_subscription_capacity.sql","0002_usage_counter_triggers.sql","0003_fix_usage_delete_trigger.sql","0003_plan_invariants.sql","0004_owner_ip.sql","0004_vless_credentials.sql","0005_capacity_metering_guard.sql","0005_ip_issue_limits.sql","0006_server_plans_vip.sql","0007_germany_display_capacity.sql"])db.exec(readFileSync(resolve(root,"migrations",migration),"utf8"));return db;}
function insertSubscription(db,id,server,overrides={}){const created=new Date().toISOString(),unlimited=!!overrides.unlimited,expires=unlimited?"9999-12-31T23:59:59.000Z":new Date(Date.parse(created)+7*86400000).toISOString(),quota=overrides.unlimitedQuota?null:(overrides.quota_bytes??plans[server].quota);db.prepare("INSERT INTO subscriptions (id,user_id,token_hash,country_code,server_code,status,expires_at,quota_bytes,unlimited_expiry,created_at) VALUES (?,?,?,?,?,'active',?,?,?,?)").run(id,"test-user","hash-"+id,plans[server].country,server,expires,quota,unlimited?1:0,created);}

test("each server has its own exact capacity limit",()=>{const db=makeDb();for(const [server,p] of Object.entries(plans)){for(let i=0;i<p.limit;i++)insertSubscription(db,server+"-"+i,server);assert.throws(()=>insertSubscription(db,server+"-overflow",server),/SERVER_CAPACITY_REACHED/);}db.close();});
test("server plans enforce their own quotas",()=>{const db=makeDb();for(const [server,p] of Object.entries(plans)){insertSubscription(db,"quota-"+server,server);assert.equal(Number(db.prepare("SELECT quota_bytes FROM subscriptions WHERE id=?").get("quota-"+server).quota_bytes),p.quota);}db.close();});
test("VIP can grant unlimited quota and unlimited expiry",()=>{const db=makeDb();insertSubscription(db,"vip-all","DE",{unlimited:true,unlimitedQuota:true});const row=db.prepare("SELECT quota_bytes,unlimited_expiry,expires_at FROM subscriptions WHERE id='vip-all'").get();assert.equal(row.quota_bytes,null);assert.equal(Number(row.unlimited_expiry),1);assert.ok(row.expires_at.startsWith("9999"));db.close();});
test("VIP expiry-only keeps selected quota and skips seven-day expiry",()=>{const db=makeDb();insertSubscription(db,"vip-expiry","TR",{unlimited:true});const row=db.prepare("SELECT quota_bytes,unlimited_expiry FROM subscriptions WHERE id='vip-expiry'").get();assert.equal(Number(row.quota_bytes),plans.TR.quota);assert.equal(Number(row.unlimited_expiry),1);db.close();});
test("VIP expiry-only preserves a selected 100GB quota without expiry",()=>{const db=makeDb();insertSubscription(db,"vip-100gb","GB",{unlimited:true,quota_bytes:100*1024**3});const row=db.prepare("SELECT quota_bytes,unlimited_expiry,expires_at FROM subscriptions WHERE id='vip-100gb'").get();assert.equal(Number(row.unlimited_expiry),1);assert.equal(Number(row.quota_bytes),100*1024**3);assert.ok(row.expires_at.startsWith("9999"));db.close();});
test("normal subscriptions use a seven-day expiry",()=>{const db=makeDb();insertSubscription(db,"normal-seven","GB");const row=db.prepare("SELECT created_at,expires_at,unlimited_expiry FROM subscriptions WHERE id='normal-seven'").get();assert.equal(Number(row.unlimited_expiry),0);assert.ok(Math.abs((Date.parse(row.expires_at)-Date.parse(row.created_at))-7*86400000)<1000);db.close();});
test("a subscription cannot contain more than eight enabled or disabled profiles",()=>{const db=makeDb();insertSubscription(db,"profile-limit","GB");const insert=db.prepare("INSERT INTO config_profiles (id,subscription_id,protocol,display_name,config_uri) VALUES (?,?,'vless',?,?)");for(let i=0;i<8;i++)insert.run("profile-"+i,"profile-limit","Profile "+i,"vless://placeholder-"+i);assert.throws(()=>insert.run("profile-8","profile-limit","Profile 8","vless://placeholder-8"),/MAX_EIGHT_CONFIG_PROFILES/);db.close();});

test("public issuance lock rejects an IP that already owns an active subscription",()=>{
  const db=makeDb(),ipHash="sha256-test-ip",now=new Date().toISOString();
  insertSubscription(db,"existing-active","TR");
  db.prepare("UPDATE subscriptions SET owner_ip_hash=? WHERE id=?").run(ipHash,"existing-active");
  const lock=db.prepare(
    "INSERT INTO ip_issue_limits (owner_ip_hash,expires_at,subscription_id,created_at) " +
    "SELECT ?,?,?,? WHERE NOT EXISTS (" +
    "SELECT 1 FROM subscriptions WHERE owner_ip_hash=? AND status='active' AND expires_at>? " +
    "AND (quota_bytes IS NULL OR used_bytes < quota_bytes)) " +
    "ON CONFLICT(owner_ip_hash) DO UPDATE SET expires_at=excluded.expires_at,subscription_id=excluded.subscription_id,created_at=excluded.created_at " +
    "WHERE ip_issue_limits.expires_at <= ?"
  ).run(ipHash,new Date(Date.now()+7*86400000).toISOString(),"new-subscription",now,ipHash,now,now);
  assert.equal(Number(lock.changes),0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ip_issue_limits WHERE owner_ip_hash=?").get(ipHash).n,0);
  db.close();
});

test("public issuance lock permits a new request after the previous subscription expires",()=>{
  const db=makeDb(),ipHash="sha256-expired-ip",now=new Date().toISOString();
  insertSubscription(db,"existing-expired","TR");
  db.prepare("UPDATE subscriptions SET owner_ip_hash=?,status='expired',expires_at=? WHERE id=?")
    .run(ipHash,new Date(Date.now()-1000).toISOString(),"existing-expired");
  const lock=db.prepare(
    "INSERT INTO ip_issue_limits (owner_ip_hash,expires_at,subscription_id,created_at) " +
    "SELECT ?,?,?,? WHERE NOT EXISTS (" +
    "SELECT 1 FROM subscriptions WHERE owner_ip_hash=? AND status='active' AND expires_at>? " +
    "AND (quota_bytes IS NULL OR used_bytes < quota_bytes)) " +
    "ON CONFLICT(owner_ip_hash) DO UPDATE SET expires_at=excluded.expires_at,subscription_id=excluded.subscription_id,created_at=excluded.created_at " +
    "WHERE ip_issue_limits.expires_at <= ?"
  ).run(ipHash,new Date(Date.now()+7*86400000).toISOString(),"new-subscription",now,ipHash,now,now);
  assert.equal(Number(lock.changes),1);
  db.close();
});

test("US and TR issuance preserve the legacy DE/GB country_code constraint",()=>{
  const source=readFileSync(resolve(root,"src/index.ts"),"utf8");
  assert.match(source,/const countryCode=serverCode==="DE"\?"DE":"GB"/);
  const db=makeDb();
  for(const server of ["US","TR"]){
    insertSubscription(db,"legacy-map-"+server,server);
    const row=db.prepare("SELECT country_code,server_code FROM subscriptions WHERE id=?").get("legacy-map-"+server);
    assert.equal(row.country_code,"GB");
    assert.equal(row.server_code,server);
  }
  db.close();
});
