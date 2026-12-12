// ZERYNX Worker v2.7.1 — panel, API, route intelligence and VLESS/WebSocket relay.
// Proprietary ZERYNX source. D1 binding: DB. Existing zx_* data is preserved.
// Embedded first login requires PANEL_BOOTSTRAP_PASSWORD; public default credentials are disabled.
import { connect } from 'cloudflare:sockets';
import { buildCandidates, normalizeCleanIPs, isAllowedTarget, ENGINE_VERSION, normalizeRouteProfile, routeProfileSettings } from './engine.js';
import { RESERVE_SQL, REFUND_SQL, DAILY_SQL, START_EXPIRY_SQL, IP_ADMIT_SQL, expiryAtCreation } from './accounting.js';
import { normalizeRadarCandidates, rankRouteCandidates, selectRouteCandidates, RADAR_POOL_LIMIT, RADAR_TTL_SECONDS } from './intelligence.js';
import { verifyGitHubOidc, extractBearerToken } from './radar-auth.js';
import { readBoundedJson } from './radar-payload.js';
import { createBoundedSerialQueue } from './relay-queue.js';
import { getConfigEngineOverview, listSiteSubscriptions, revokeSiteSubscription } from './control-hub.js';

const VERSION = '2.7.1';
const KB = 1024, MB = 1048576, GB = 1073741824;
const DOH = ['https://1.1.1.1/dns-query', 'https://dns.google/dns-query'];
const IP_WINDOW = 600;
const enc = new TextEncoder();
const dec = new TextDecoder();
const now = () => Math.floor(Date.now() / 1000);

/* ---------- schema ---------- */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS zx_users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, sub_token TEXT NOT NULL UNIQUE,
    quota INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0,
    expire INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
    created INTEGER NOT NULL, last_seen INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS zx_settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS zx_daily (day TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS zx_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS zx_ips (uid TEXT NOT NULL, ip TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (uid, ip))`,
  `CREATE TABLE IF NOT EXISTS zx_route_pool (ip TEXT PRIMARY KEY, latency_ms INTEGER NOT NULL, score REAL NOT NULL, checked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'github-radar')`,
  `CREATE TABLE IF NOT EXISTS zx_route_pool_v2 (route_key TEXT PRIMARY KEY, ip TEXT NOT NULL, port INTEGER NOT NULL, latency_ms INTEGER NOT NULL, successes INTEGER NOT NULL, attempts INTEGER NOT NULL, score REAL NOT NULL, checked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'github-actions')`,
  `CREATE TABLE IF NOT EXISTS zx_radar_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, completed_at INTEGER NOT NULL, scanned INTEGER NOT NULL, healthy INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'github-actions')`,
  `CREATE TABLE IF NOT EXISTS zx_radar_nonces (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
];
const EXTRA_COLS = [
  ['note', "TEXT NOT NULL DEFAULT ''"], ['cfg_count', 'INTEGER NOT NULL DEFAULT 10'], ['ip_limit', 'INTEGER NOT NULL DEFAULT 0'],
  ['daily_quota', 'INTEGER NOT NULL DEFAULT 0'], ['day', 'INTEGER NOT NULL DEFAULT 0'], ['day_used', 'INTEGER NOT NULL DEFAULT 0'],
  ['start_on_use', 'INTEGER NOT NULL DEFAULT 0'], ['exp_days', 'INTEGER NOT NULL DEFAULT 0'], ['route_profile', "TEXT NOT NULL DEFAULT 'balanced'"],
];
let ready = false;
let initPromise = null;
async function init(env) {
  if (ready) return;
  if (!initPromise) {
    initPromise = (async () => {
      await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
      const cols = (await env.DB.prepare('PRAGMA table_info(zx_users)').all()).results.map((c) => c.name);
      for (const [n, t] of EXTRA_COLS) if (!cols.includes(n)) {
        try { await env.DB.prepare(`ALTER TABLE zx_users ADD COLUMN ${n} ${t}`).run(); }
        catch (e) {
          // Concurrent isolates may race to add the same column. Confirm the
          // column exists before treating the migration as successful.
          const latest = (await env.DB.prepare('PRAGMA table_info(zx_users)').all()).results.map((c) => c.name);
          if (!latest.includes(n)) throw e;
        }
      }
      ready = true;
    })().catch((e) => { initPromise = null; throw e; });
  }
  await initPromise;
}

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const isVless = (p) => p === '/vless' || p.startsWith('/vless/');

export default {
  async fetch(req, env, ctx) {
    let requestId = 'unavailable';
    let stage = 'parse_request';
    let path = 'unknown';
    const withRequestId = (response) => {
      const headers = new Headers(response.headers);
      headers.set('X-Request-ID', requestId);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    };
    try {
      requestId = crypto.randomUUID();
      const url = new URL(req.url);
      const originalPath = url.pathname;
      const p = originalPath.startsWith('/panel/') ? originalPath.slice('/panel'.length) : originalPath;
      if (p !== originalPath) url.pathname = p;
      path = p;
      const isWs = (req.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
      const dynamic = isVless(p) || p.startsWith('/api/') || p.startsWith('/sub/');
      if (p === '/api/health/live') {
        return new Response(JSON.stringify({ ok: true, status: 'live', version: VERSION, request_id: requestId }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-ID': requestId },
        });
      }
      if (!dynamic && !isWs) {
        stage = 'static_assets';
        if (!env.ASSETS) return withRequestId(landing());
        return withRequestId(await env.ASSETS.fetch(req));
      }
      if (p === '/api/health') {
        stage = 'health_database';
        const healthCors = corsHeaders(req, env);
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: healthCors });
        const healthJson = (data, status = 200) => new Response(JSON.stringify(data), {
          status,
          headers: { ...healthCors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-ID': requestId },
        });
        try {
          if (!env.DB) throw new Error('D1 binding "DB" is missing');
          await init(env);
          await env.DB.prepare('SELECT 1').first();
          return healthJson({ ok: true, database: 'connected', version: VERSION, engine: ENGINE_VERSION });
        } catch (e) {
          console.error('[ZERYNX health failure]', requestId, e);
          return new Response(JSON.stringify({ ok: false, database: 'error', error: 'database_unavailable', request_id: requestId }), {
            status: 503, headers: { ...healthCors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-ID': requestId },
          });
        }
      }
      if (!env.DB) return withRequestId(json({ ok: false, error: 'D1 binding "DB" is missing' }, 503));
      if (isWs) {
        stage = 'websocket_init';
        if (!isVless(p)) return new Response('Not found', { status: 404 });
        await init(env);
        return ws(req, env, requestId);
      }
      stage = 'database_init';
      await init(env);
      if (p.startsWith('/api/')) { stage = 'api_dispatch'; return withRequestId(await api(req, env, url)); }
      if (p.startsWith('/sub/')) { stage = 'subscription_dispatch'; return withRequestId(await sub(req, env, url)); }
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.error('[ZERYNX request failure]', {
        request_id: requestId, stage, path, method: req.method,
        name: e?.name || 'Error', message: String(e?.message || e || 'unknown').slice(0, 240),
      });
      const msg = String(e?.message || e || 'unknown');
      const status = /database|D1|SQLITE|binding/i.test(msg) ? 503 : 500;
      return new Response(JSON.stringify({ ok: false, error: status === 503 ? 'service_unavailable' : 'internal_error', request_id: requestId }), {
        status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-ID': requestId },
      });
    }
  },
};

/* ---------- settings / logs ---------- */
const sc = new Map();
function cacheSetting(k, v) {
  if (sc.has(k)) sc.delete(k);
  else if (sc.size >= 512) {
    let removed = 0;
    for (const key of sc.keys()) { sc.delete(key); if (++removed >= 128) break; }
  }
  sc.set(k, { v, t: Date.now() });
}
async function sget(env, k) {
  const c = sc.get(k);
  if (c && Date.now() - c.t < 30000) return c.v;
  const r = await env.DB.prepare('SELECT v FROM zx_settings WHERE k=?').bind(k).first();
  const v = r ? r.v : '';
  cacheSetting(k, v);
  return v;
}
async function sset(env, k, v) {
  await env.DB.prepare('INSERT INTO zx_settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, String(v)).run();
  cacheSetting(k, String(v));
}
async function addLog(env, action, detail = '') {
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO zx_logs (ts,action,detail) VALUES (?,?,?)').bind(now(), action, String(detail).slice(0, 200)),
      env.DB.prepare('DELETE FROM zx_logs WHERE id <= (SELECT MAX(id) - 300 FROM zx_logs)'),
    ]);
  } catch (e) { /* logging must never break a request */ }
}

/* ---------- crypto / auth ---------- */
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rhex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i];
  return r === 0;
}
async function hmac(secret, data) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data))));
}
let secretMem = '';
async function secret(env) {
  if (secretMem) return secretMem;
  await env.DB.prepare('INSERT OR IGNORE INTO zx_settings (k,v) VALUES (?,?)').bind('token_secret', rhex(32)).run();
  secretMem = (await env.DB.prepare('SELECT v FROM zx_settings WHERE k=?').bind('token_secret').first()).v;
  return secretMem;
}
let credMem = null;
async function creds(env) {
  if (credMem && Date.now() - credMem.t < 10000) return credMem;
  const q = async (k) => ((await env.DB.prepare('SELECT v FROM zx_settings WHERE k=?').bind(k).first()) || {}).v || '';
  const user = await q('admin_user'), salt = await q('admin_salt'), hash = await q('admin_hash'), algo = await q('admin_algo');
  credMem = user && hash ? { user, salt, hash, algo, def: false, pv: hash.slice(0, 8), t: Date.now() } : { user: 'admin', def: true, pv: 'def', t: Date.now() };
  return credMem;
}
const hashPwLegacy = async (salt, pw) => b64u(await sha(salt + pw));
const PASSWORD_ITERATIONS_V1 = 210000;
const PASSWORD_ITERATIONS_V2 = 100000;
async function hashPw(salt, pw, iterations = PASSWORD_ITERATIONS_V2) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return b64u(new Uint8Array(bits));
}
async function checkLogin(env, u, pw) {
  const c = await creds(env);
  u = String(u || ''); pw = String(pw || '');
  const userOk = same(enc.encode(u), enc.encode(c.user));
  let derived = 'admin';
  if (!c.def) {
    if (c.algo === 'pbkdf2-sha256-v1') derived = await hashPw(c.salt, pw, PASSWORD_ITERATIONS_V1);
    else if (c.algo === 'pbkdf2-sha256-v2') derived = await hashPw(c.salt, pw, PASSWORD_ITERATIONS_V2);
    else derived = await hashPwLegacy(c.salt, pw);
  }
  if (c.def) {
    const bootstrap = String(env.PANEL_BOOTSTRAP_PASSWORD || '');
    return userOk && bootstrap.length >= 12 && same(enc.encode(pw), enc.encode(bootstrap));
  }
  const pwOk = same(enc.encode(derived), enc.encode(c.hash));
  return userOk && pwOk;
}
async function makeToken(env) {
  const c = await creds(env);
  const p = `${now() + 7 * 86400}.${c.pv}`;
  return p + '.' + (await hmac(await secret(env), p));
}
async function tokenOk(env, t) {
  const [exp, pv, sig] = String(t || '').split('.');
  if (!sig || !Number.isSafeInteger(Number(exp)) || Number(exp) < now()) return false;
  const c = await creds(env);
  if (pv !== c.pv) return false;
  return same(enc.encode(sig), enc.encode(await hmac(await secret(env), `${exp}.${pv}`)));
}
let failPruneAt = 0;
async function failState(env, ip) {
  const tNow = Date.now();
  if (tNow - failPruneAt > 300000) {
    failPruneAt = tNow;
    try {
      await env.DB.prepare("DELETE FROM zx_settings WHERE k LIKE 'f:%' AND CAST(substr(v, instr(v, '|') + 1) AS INTEGER) < ?").bind(tNow - 600000).run();
      for (const [key, value] of sc) if (key.startsWith('f:') && tNow - value.t > 600000) sc.delete(key);
    } catch (e) { console.error('[ZERYNX login-state cleanup failure]', String(e?.message || e || 'unknown').slice(0, 200)); }
  }
  const key = 'f:' + ip;
  const r = await env.DB.prepare('SELECT v FROM zx_settings WHERE k=?').bind(key).first();
  if (!r) return { n: 0, t: 0 };
  const [n, t] = r.v.split('|').map(Number);
  if (!Number.isFinite(n) || !Number.isFinite(t) || tNow - t > 600000) {
    await env.DB.prepare('DELETE FROM zx_settings WHERE k=?').bind(key).run();
    sc.delete(key);
    return { n: 0, t: 0 };
  }
  return { n, t };
}

/* ---------- panel API ---------- */
function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const list = (env.ALLOWED_ORIGIN || env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean);
  const h = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (list.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && list.includes(origin.toLowerCase())) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

const dayNum = () => Math.floor(now() / 86400);
const pub = (u, url) => ({
  id: u.id, name: u.name, note: u.note || '', sub_token: u.sub_token, quota: u.quota, used: u.used,
  daily_quota: u.daily_quota || 0, day_used: u.day === dayNum() ? u.day_used : 0,
  expire: u.expire, exp_days: u.exp_days || 0, start_on_use: !!u.start_on_use,
  ip_limit: u.ip_limit || 0, cfg_count: Math.max(1, Math.min(186, u.cfg_count || 10)), route_profile: normalizeRouteProfile(u.route_profile),
  enabled: !!u.enabled, created: u.created, last_seen: u.last_seen || 0,
  sub_url: `${url.origin}/panel/sub/${u.sub_token}`,
});
const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
const expireFor = (days, startOnUse) => expiryAtCreation(days, startOnUse, now());
const SET_KEYS = ['clean_ips', 'proxy_ip'];
const routePoolLocal = { value: null, expires: 0 };
const routeCache = (env) => env.ROUTE_CACHE || env.KV || null;
let activeRelaySockets = 0;
const relayIpCounts = new Map();

async function getRoutePool(env) {
  const t = now();
  if (routePoolLocal.value && routePoolLocal.expires > t) return routePoolLocal.value;
  let rows = null;
  if (routeCache(env)) {
    try {
      const cached = await routeCache(env).get('route-pool-v3', 'json');
      if (Array.isArray(cached) && rankRouteCandidates(cached, RADAR_POOL_LIMIT, t).length) rows = cached;
    } catch (e) { console.warn('[ZERYNX route cache read]', String(e?.message || e).slice(0, 120)); }
  }
  if (!rows) {
    const result = await env.DB.prepare('SELECT ip,port,latency_ms,successes,attempts,score,checked_at,expires_at,source FROM zx_route_pool_v2 WHERE expires_at>? ORDER BY score DESC, latency_ms ASC LIMIT ?').bind(t, RADAR_POOL_LIMIT).all();
    rows = result.results || [];
    if (!rows.length) {
      const legacy = await env.DB.prepare('SELECT ip,443 AS port,latency_ms,2 AS successes,3 AS attempts,score,checked_at,expires_at,source FROM zx_route_pool WHERE expires_at>? ORDER BY score DESC, latency_ms ASC LIMIT ?').bind(t, RADAR_POOL_LIMIT).all();
      rows = legacy.results || [];
    }
    if (routeCache(env)) {
      try { await routeCache(env).put('route-pool-v3', JSON.stringify(rows), { expirationTtl: RADAR_TTL_SECONDS }); }
      catch (e) { console.warn('[ZERYNX route cache write]', String(e?.message || e).slice(0, 120)); }
    }
  }
  const ranked = rankRouteCandidates(rows, RADAR_POOL_LIMIT, t);
  routePoolLocal.value = ranked; routePoolLocal.expires = t + 45;
  return ranked;
}

function relayAdmission(ip, env) {
  const max = Math.max(32, Math.min(512, Number(env.MAX_ACTIVE_RELAY) || 160));
  const perIp = Math.max(2, Math.min(32, Number(env.MAX_RELAY_PER_IP) || 24));
  const current = ip ? (relayIpCounts.get(ip) || 0) : 0;
  if (activeRelaySockets >= max) return { ok: false, reason: 'worker_capacity' };
  if (ip && current >= perIp) return { ok: false, reason: 'ip_capacity' };
  activeRelaySockets++; if (ip) relayIpCounts.set(ip, current + 1);
  return { ok: true, release() {
    activeRelaySockets = Math.max(0, activeRelaySockets - 1);
    if (ip) { const next = Math.max(0, (relayIpCounts.get(ip) || 1) - 1); if (next) relayIpCounts.set(ip, next); else relayIpCounts.delete(ip); }
  }};
}

async function ingestRadar(req, env, out, workerHost) {
  if(req.method!=='POST')return out({error:'method_not_allowed'},405);
  const parsed=await readBoundedJson(req,24000);if(!parsed.ok)return out({error:parsed.error},parsed.status);
  const body=parsed.value;
  if(!body||typeof body!=='object'||Array.isArray(body)||!Array.isArray(body.candidates)||body.candidates.length>RADAR_POOL_LIMIT)
    return out({error:'invalid_radar_payload'},400);
  if(String(body.target_host||'').toLowerCase()!==String(workerHost||'').toLowerCase())
    return out({error:'radar_target_host_mismatch'},400);
  const auth=extractBearerToken(req.headers.get('Authorization'));let claims;
  try{claims=await verifyGitHubOidc(auth);}
  catch(e){console.warn('[ZERYNX radar auth rejected]',String(e?.message||e).slice(0,160));return out({error:'radar_unauthorized'},401);}
  const t=now(),candidates=normalizeRadarCandidates(body.candidates,t);
  if(!candidates.length)return out({error:'no_healthy_candidates'},422);
  const nonce=String(claims.jti||'');if(!nonce||nonce.length>200)return out({error:'invalid_radar_token'},401);
  const inserted=await env.DB.prepare('INSERT OR IGNORE INTO zx_radar_nonces (jti,expires_at) VALUES (?,?)').bind(nonce,Number(claims.exp)||t+600).run();
  if(!inserted?.meta?.changes)return out({error:'radar_token_replayed'},409);
  const started=Math.max(t-900,Math.min(t,Number(body.started_at)||t));
  const statements=candidates.map(item=>env.DB.prepare(
    'INSERT INTO zx_route_pool_v2 (route_key,ip,port,latency_ms,successes,attempts,score,checked_at,expires_at,source) VALUES (?,?,?,?,?,?,?,?,?,?) '+
    'ON CONFLICT(route_key) DO UPDATE SET latency_ms=excluded.latency_ms,successes=excluded.successes,attempts=excluded.attempts,score=excluded.score,checked_at=excluded.checked_at,expires_at=excluded.expires_at,source=excluded.source'
  ).bind(item.ip+':'+item.port,item.ip,item.port,item.latency_ms,item.successes,item.attempts,item.score,t,t+RADAR_TTL_SECONDS,'github-actions'));
  statements.push(env.DB.prepare('INSERT INTO zx_radar_runs (started_at,completed_at,scanned,healthy,source) VALUES (?,?,?,?,?)')
    .bind(started,t,Math.max(candidates.length,Math.min(10000,Number(body.scanned)||candidates.length)),candidates.length,'github-actions'));
  statements.push(env.DB.prepare('DELETE FROM zx_route_pool_v2 WHERE expires_at<=?').bind(t));
  statements.push(env.DB.prepare('DELETE FROM zx_route_pool_v2 WHERE route_key NOT IN (SELECT route_key FROM zx_route_pool_v2 ORDER BY score DESC,latency_ms ASC LIMIT ?)').bind(RADAR_POOL_LIMIT));
  statements.push(env.DB.prepare('DELETE FROM zx_radar_runs WHERE completed_at<?').bind(t-30*86400));
  statements.push(env.DB.prepare('DELETE FROM zx_radar_nonces WHERE expires_at<?').bind(t));
  for(let offset=0;offset<statements.length;offset+=64)await env.DB.batch(statements.slice(offset,offset+64));
  routePoolLocal.value=null;routePoolLocal.expires=0;
  const ranked=rankRouteCandidates(candidates,RADAR_POOL_LIMIT,t);
  if(routeCache(env)){try{
    const latest=await env.DB.prepare('SELECT ip,port,latency_ms,successes,attempts,score,checked_at,expires_at,source FROM zx_route_pool_v2 WHERE expires_at>? ORDER BY score DESC,latency_ms ASC LIMIT ?').bind(t,RADAR_POOL_LIMIT).all();
    await routeCache(env).put('route-pool-v3',JSON.stringify(latest.results||[]),{expirationTtl:RADAR_TTL_SECONDS});
  }catch(e){console.warn('[ZERYNX route cache refresh]',String(e?.message||e).slice(0,120));}}
  await addLog(env,'radar_ingest',candidates.length+' verified IP/port routes');
  return out({ok:true,scanned:Number(body.scanned)||candidates.length,healthy:candidates.length,pool:ranked.length,expires_in:RADAR_TTL_SECONDS});
}

async function api(req, env, url) {
  const c = corsHeaders(req, env);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: c });
  const out = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...c, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const p = url.pathname, M = req.method;
  if (p === '/api/ping') return out({ ok: true, version: VERSION, engine: ENGINE_VERSION });
  if (p === '/api/radar/status' && M === 'GET') {
    try {
      const current = now();
      const [last, count] = await Promise.all([
        env.DB.prepare('SELECT started_at,completed_at,scanned,healthy,source FROM zx_radar_runs ORDER BY id DESC LIMIT 1').first(),
        env.DB.prepare('SELECT COUNT(*) AS n FROM zx_route_pool_v2 WHERE expires_at>?').bind(current).first(),
      ]);
      return out({ ok: true, radar: true, last_scan: last || null, active_routes: Number(count?.n) || 0 });
    } catch (error) {
      console.warn('[ZERYNX radar status unavailable]', String(error?.message || error).slice(0, 120));
      return out({ ok: false, radar: false }, 503);
    }
  }
  if (p === '/api/radar/ingest') return ingestRadar(req, env, out, url.hostname);

  if (p === '/api/login' && M === 'POST') {
    const ip = req.headers.get('CF-Connecting-IP') || 'x';
    const f = await failState(env, ip);
    if (f.n >= 8) return out({ error: 'too_many_attempts' }, 429);
    const b = await req.json().catch(() => ({}));
    if (!(await checkLogin(env, b.username, b.password))) {
      await sset(env, 'f:' + ip, `${f.n + 1}|${f.t || Date.now()}`);
      return out({ error: 'bad_credentials' }, 401);
    }
    if (f.n) await env.DB.prepare('DELETE FROM zx_settings WHERE k=?').bind('f:' + ip).run();
    sc.delete('f:' + ip);
    let cr = await creds(env);
    if (!cr.def && !['pbkdf2-sha256-v1', 'pbkdf2-sha256-v2'].includes(cr.algo)) {
      const salt = rhex(16);
      await sset(env, 'admin_salt', salt);
      await sset(env, 'admin_hash', await hashPw(salt, String(b.password || '')));
      await sset(env, 'admin_algo', 'pbkdf2-sha256-v1');
      credMem = null;
      cr = await creds(env);
    }
    await addLog(env, 'login', ip);
    return out({ token: await makeToken(env), must_change: cr.def });
  }

  // Handle account changes as a self-contained operation. Every step is
  // covered so crypto/auth failures cannot fall through as a generic 500.
  if (p === '/api/account' && M === 'POST') {
    let stage = 'authorize';
    try {
      const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
      if (!(await tokenOk(env, bearer))) return out({ error: 'unauthorized' }, 401);

      stage = 'parse';
      const b = await req.json().catch(() => ({}));

      stage = 'load_current_account';
      const currentCreds = await creds(env);
      stage = 'verify_current_password';
      if (!(await checkLogin(env, currentCreds.user, b.current))) return out({ error: 'bad_password' }, 401);

      stage = 'validate_new_credentials';
      const nu = String(b.username || '').trim().slice(0, 32);
      const np = String(b.password || '');
      if (nu.length < 3 || np.length < 4 || (nu === 'admin' && np === 'admin')) {
        return out({ error: 'weak' }, 400);
      }

      stage = 'derive_password_hash';
      const salt = rhex(16);
      const hash = await hashPw(salt, np);
      const algo = 'pbkdf2-sha256-v2';

      // Prepare the replacement session before committing credentials. This
      // avoids a successful DB write followed by a token-generation failure.
      stage = 'prepare_session';
      const tokenPayload = `${now() + 7 * 86400}.${hash.slice(0, 8)}`;
      const token = tokenPayload + '.' + (await hmac(await secret(env), tokenPayload));

      stage = 'write_database';
      await env.DB.batch([
        env.DB.prepare('INSERT INTO zx_settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind('admin_user', nu),
        env.DB.prepare('INSERT INTO zx_settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind('admin_salt', salt),
        env.DB.prepare('INSERT INTO zx_settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind('admin_hash', hash),
        env.DB.prepare('INSERT INTO zx_settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind('admin_algo', algo),
      ]);

      stage = 'verify_database';
      const saved = await env.DB.prepare("SELECT k,v FROM zx_settings WHERE k IN ('admin_user','admin_salt','admin_hash','admin_algo')").all();
      const persisted = new Map((saved.results || []).map(x => [x.k, x.v]));
      if (persisted.get('admin_user') !== nu || persisted.get('admin_salt') !== salt ||
          persisted.get('admin_hash') !== hash || persisted.get('admin_algo') !== algo) {
        throw new Error('credential_persistence_check_failed');
      }

      for (const [k, v] of [['admin_user', nu], ['admin_salt', salt], ['admin_hash', hash], ['admin_algo', algo]]) {
        sc.set(k, { v, t: Date.now() });
      }
      credMem = null;

      stage = 'verify_new_session';
      if (!(await tokenOk(env, token)) || !(await checkLogin(env, nu, np))) {
        credMem = null;
        throw new Error('credential_or_session_verification_failed');
      }

      await addLog(env, 'account_changed', nu);
      return out({ ok: true, token });
    } catch (e) {
      credMem = null;
      console.error('[ZERYNX account operation failed]', {
        stage,
        name: e?.name || 'Error',
        message: String(e?.message || e).slice(0, 180),
      });
      return out({ error: 'account_internal_error', stage }, 500);
    }
  }

  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (!(await tokenOk(env, bearer))) return out({ error: 'unauthorized' }, 401);
  const cr = await creds(env);

  if (p === '/api/control/overview' && M === 'GET') {
    const localEngineFetch = (input, init = {}) => { const target = new URL(input); return fetch(new Request(new URL(target.pathname + target.search, url.origin), init)); };
    return out(await getConfigEngineOverview(localEngineFetch, env.ADMIN_API_TOKEN || ''));
  }

  if (p === '/api/control/site-subscriptions' && M === 'GET') {
    const localEngineFetch = (input, init = {}) => { const target = new URL(input); return fetch(new Request(new URL(target.pathname + target.search, url.origin), init)); };
    const result = await listSiteSubscriptions(localEngineFetch, env.ADMIN_API_TOKEN || '', {
      q: url.searchParams.get('q') || '',
      status: url.searchParams.get('status') || '',
      limit: url.searchParams.get('limit') || 50,
    });
    return out(result, result.ok ? 200 : 502);
  }

  const siteRevoke = p.match(/^\/api\/control\/site-subscriptions\/([A-Za-z0-9_-]{16,80})\/revoke$/);
  if (siteRevoke && M === 'POST') {
    const localEngineFetch = (input, init = {}) => { const target = new URL(input); return fetch(new Request(new URL(target.pathname + target.search, url.origin), init)); };
    const result = await revokeSiteSubscription(localEngineFetch, env.ADMIN_API_TOKEN || '', siteRevoke[1]);
    return out(result, result.ok ? 200 : 502);
  }

  if (p === '/api/intelligence' && M === 'GET') {
    const [pool,last]=await Promise.all([getRoutePool(env),env.DB.prepare('SELECT started_at,completed_at,scanned,healthy,source FROM zx_radar_runs ORDER BY id DESC LIMIT 1').first()]);
    return out({ok:true,engine:ENGINE_VERSION,radar:last||null,pool:pool.map(x=>({ip:x.ip,port:x.port,latency_ms:x.latency_ms,successes:x.successes,attempts:x.attempts,stability_pct:x.stability_pct,score:x.score,checked_at:x.checked_at})),kv:!!routeCache(env),active_relays:activeRelaySockets,relay_capacity:Math.max(32,Math.min(512,Number(env.MAX_ACTIVE_RELAY)||160))});
  }
  if (p === '/api/status') {
    const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM zx_users').first();
    return out({ ok: true, db: true, version: VERSION, users: r.n, username: cr.user });
  }
  if (p === '/api/diagnostics' && M === 'GET') {
    try {
      const [usersCount, logsCount, routeCount, dailyBytes, pageCount, pageSize] = await Promise.all([
        env.DB.prepare('SELECT COUNT(*) AS n FROM zx_users').first(),
        env.DB.prepare('SELECT COUNT(*) AS n FROM zx_logs').first(),
        env.DB.prepare('SELECT COUNT(*) AS n FROM zx_route_pool_v2 WHERE expires_at > ?').bind(now()).first(),
        env.DB.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM zx_daily').first(),
        env.DB.prepare('PRAGMA page_count').first(),
        env.DB.prepare('PRAGMA page_size').first(),
      ]);
      const relayCapacity = Math.max(32, Math.min(512, Number(env.MAX_ACTIVE_RELAY) || 160));
      return out({
        ok: true,
        checked_at: new Date().toISOString(),
        worker: { version: VERSION, active_relays: activeRelaySockets, relay_capacity: relayCapacity, relay_per_ip_limit: Math.max(2, Math.min(32, Number(env.MAX_RELAY_PER_IP) || 24)), handshake_timeout_ms: Math.max(3000, Math.min(30000, Number(env.HANDSHAKE_TIMEOUT_MS) || 12000)) },
        database: { status: 'connected', users: Number(usersCount?.n || 0), log_records: Number(logsCount?.n || 0), healthy_routes: Number(routeCount?.n || 0), reported_traffic_bytes: Number(dailyBytes?.n || 0), estimated_pages_bytes: Number(pageCount?.page_count || 0) * Number(pageSize?.page_size || 0) },
        acceleration: { route_cache: Boolean(routeCache(env)), mode: routeCache(env) ? 'D1 + KV cache' : 'D1 fallback' }
      });
    } catch (error) {
      console.error('[ZERYNX diagnostics]', String(error?.message || error).slice(0, 180));
      return out({ ok: false, error: 'DIAGNOSTICS_UNAVAILABLE' }, 503);
    }
  }
  if (p === '/api/stats') {
    const r = await env.DB.prepare('SELECT day,bytes FROM zx_daily ORDER BY day DESC LIMIT 30').all();
    return out({ daily: r.results.reverse() });
  }
  if (p === '/api/logs') {
    const r = await env.DB.prepare('SELECT ts,action,detail FROM zx_logs ORDER BY id DESC LIMIT 100').all();
    return out({ logs: r.results });
  }
  if (p === '/api/users' && M === 'GET') {
    const r = await env.DB.prepare('SELECT * FROM zx_users ORDER BY created DESC').all();
    return out({ users: r.results.map((u) => pub(u, url)) });
  }
  if (p === '/api/users' && M === 'POST') {
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) return out({ error: 'invalid' }, 400);
    const days = Math.floor(num(b.days, 3650)), start = b.startOnUse ? 1 : 0;
    const t = now();
    const u = {
      id: crypto.randomUUID(), name, note: String(b.note || '').slice(0, 120), sub_token: rhex(12),
      quota: Math.round(num(b.quotaGB, 100000) * GB), used: 0, expire: expireFor(days, start), enabled: 1, created: t, last_seen: 0,
      cfg_count: Math.max(1, Math.min(186, Math.floor(num(b.cfgCount, 186)) || 10)), ip_limit: Math.floor(num(b.ipLimit, 1000)), route_profile: normalizeRouteProfile(b.routeProfile),
      daily_quota: Math.round(num(b.dailyGB, 100000) * GB), day: 0, day_used: 0, start_on_use: start, exp_days: days,
    };
    await env.DB.prepare('INSERT INTO zx_users (id,name,note,sub_token,quota,used,expire,enabled,created,last_seen,cfg_count,ip_limit,daily_quota,day,day_used,start_on_use,exp_days,route_profile) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(u.id, u.name, u.note, u.sub_token, u.quota, u.used, u.expire, u.enabled, u.created, u.last_seen, u.cfg_count, u.ip_limit, u.daily_quota, u.day, u.day_used, u.start_on_use, u.exp_days, u.route_profile).run();
    await addLog(env, 'user_created', name);
    return out({ user: pub(u, url) }, 201);
  }
  const m = p.match(/^\/api\/users\/([\w-]+)$/);
  if (m && M === 'PATCH') {
    const b = await req.json().catch(() => ({}));
    const cur = await env.DB.prepare('SELECT * FROM zx_users WHERE id=?').bind(m[1]).first();
    if (!cur) return out({ error: 'not_found' }, 404);
    const sets = [], vals = [];
    const set = (col, v) => { sets.push(col + '=?'); vals.push(v); };
    if ('name' in b) { const n = String(b.name || '').trim().slice(0, 40); if (n) set('name', n); }
    if ('note' in b) set('note', String(b.note || '').slice(0, 120));
    if ('enabled' in b) set('enabled', b.enabled ? 1 : 0);
    if ('quotaGB' in b) set('quota', Math.round(num(b.quotaGB, 100000) * GB));
    if ('dailyGB' in b) set('daily_quota', Math.round(num(b.dailyGB, 100000) * GB));
    if ('cfgCount' in b) set('cfg_count', Math.max(1, Math.min(186, Math.floor(num(b.cfgCount, 186)) || 10)));
    if ('ipLimit' in b) set('ip_limit', Math.floor(num(b.ipLimit, 1000)));
    if ('routeProfile' in b) set('route_profile', normalizeRouteProfile(b.routeProfile));
    if ('days' in b || 'startOnUse' in b) {
      const start = 'startOnUse' in b ? (b.startOnUse ? 1 : 0) : cur.start_on_use;
      const days = 'days' in b ? Math.floor(num(b.days, 3650)) : cur.exp_days;
      set('start_on_use', start); set('exp_days', days); set('expire', expireFor(days, start));
    }
    if (b.resetUsage) { sets.push('used=0', 'day_used=0'); }
    if (!sets.length) return out({ error: 'nothing_to_update' }, 400);
    await env.DB.prepare(`UPDATE zx_users SET ${sets.join(',')} WHERE id=?`).bind(...vals, m[1]).run();
    cache.delete(m[1]);
    clearIpCache(m[1]);
    const u = await env.DB.prepare('SELECT * FROM zx_users WHERE id=?').bind(m[1]).first();
    await addLog(env, 'user_updated', u.name);
    return out({ user: pub(u, url) });
  }
  if (m && M === 'DELETE') {
    const u = await env.DB.prepare('SELECT name FROM zx_users WHERE id=?').bind(m[1]).first();
    await env.DB.batch([env.DB.prepare('DELETE FROM zx_users WHERE id=?').bind(m[1]), env.DB.prepare('DELETE FROM zx_ips WHERE uid=?').bind(m[1])]);
    cache.delete(m[1]);
    clearIpCache(m[1]);
    await addLog(env, 'user_deleted', u ? u.name : m[1]);
    return out({ ok: true });
  }
  if (p === '/api/settings') {
    if (M === 'PUT') {
      const b = await req.json().catch(() => ({}));
      if ('clean_ips' in b) await sset(env, 'clean_ips', normalizeCleanIPs(b.clean_ips).join('\n'));
      if ('proxy_ip' in b) await sset(env, 'proxy_ip', /^[\w.:-]{0,100}$/.test(String(b.proxy_ip || '').trim()) ? String(b.proxy_ip || '').trim() : '');
      await addLog(env, 'settings_saved');
    }
    const o = {};
    for (const k of SET_KEYS) o[k] = await sget(env, k);
    return out(o);
  }
  return out({ error: 'not_found' }, 404);
}

/* ---------- subscription ---------- */
const active = (u) => u.enabled && (!u.expire || u.expire > now()) && (!u.quota || u.used < u.quota);
const APP_UA = /v2ray|clash|mihomo|stash|hiddify|sing-?box|nekobox|nekoray|streisand|shadowrocket|karing|flclash|happ|v2box|foxray|quantumult|surge|loon|okhttp|dart|cfnetwork/i;

// Resolve the subscription hostname to additional real Cloudflare edge addresses.
// This prevents the common six-entry ceiling when no manual clean IP list is set.
// Results are isolate-cached; DNS failure is non-fatal and manual IPs remain usable.
const edgeDnsCache = new Map();
async function discoverEdgeIPv4(host) {
  const key = String(host || '').toLowerCase();
  const cached = edgeDnsCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.ips;
  const resolvers = [
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(key)}&type=A`,
    `https://dns.google/resolve?name=${encodeURIComponent(key)}&type=A`,
  ];
  const results = await Promise.allSettled(resolvers.map(async (endpoint) => {
    const response = await fetch(endpoint, {
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(1800),
    });
    if (!response.ok) return [];
    const data = await response.json();
    return (Array.isArray(data.Answer) ? data.Answer : [])
      .filter((record) => record.type === 1 && typeof record.data === 'string')
      .map((record) => record.data);
  }));
  const discovered = [];
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    for (const ip of normalizeCleanIPs(result.value, 16)) {
      if (!discovered.includes(ip)) discovered.push(ip);
    }
  }
  edgeDnsCache.set(key, { ips: discovered, expires: Date.now() + 300000 });
  if (edgeDnsCache.size > 200) {
    const oldest = edgeDnsCache.keys().next().value;
    if (oldest) edgeDnsCache.delete(oldest);
  }
  return discovered;
}

// Only distinct, real address/port pairs are emitted. If DNS cannot provide
// enough addresses, we return the available count rather than fabricate entries.
function variants(u, host, routes) {
  return buildCandidates({ user: u, host, cleanRoutes: routes, count: u.cfg_count || 10, path: '/panel/vless' });
}

function clashYaml(u, items, host) {
  const tuning = routeProfileSettings(u.route_profile);
  const px = items.map((x) => `  - {name: ${JSON.stringify(x.remark)}, type: vless, server: ${JSON.stringify(x.addr)}, port: ${x.port}, uuid: ${u.id}, tls: true, servername: ${JSON.stringify(host)}, alpn: [http/1.1], network: ws, udp: true, client-fingerprint: chrome, ws-opts: {path: ${JSON.stringify(x.path)}, headers: {Host: ${JSON.stringify(host)}}}}`);
  const names = items.map((x) => JSON.stringify(x.remark)).join(', ');
  return `proxies:\n${px.join('\n')}\nproxy-groups:\n  - {name: ZERYNX, type: select, proxies: [AUTO, ${names}]}\n  - {name: AUTO, type: url-test, url: "https://www.gstatic.com/generate_204", interval: ${tuning.interval}, tolerance: ${tuning.tolerance}, proxies: [${names}]}\nrules:\n  - MATCH,ZERYNX\n`;
}

function singboxJson(u, items, host) {
  const tuning = routeProfileSettings(u.route_profile);
  const vs = items.map((x) => ({
    type: 'vless', tag: x.remark, server: x.addr, server_port: x.port, uuid: u.id,
    tls: { enabled: true, server_name: host, utls: { enabled: true, fingerprint: 'chrome' }, alpn: ['http/1.1'] },
    transport: { type: 'ws', path: x.path, headers: { Host: host } },
  }));
  const tags = vs.map((v) => v.tag);
  return JSON.stringify({
    outbounds: [
      { type: 'selector', tag: 'ZERYNX', outbounds: ['AUTO', ...tags], default: 'AUTO' },
      { type: 'urltest', tag: 'AUTO', outbounds: tags, url: 'https://www.gstatic.com/generate_204', interval: tuning.singboxInterval },
      ...vs, { type: 'direct', tag: 'direct' },
    ],
  }, null, 1);
}

async function sub(req, env, url) {
  const tok = url.pathname.slice(5);
  const u = /^[a-f0-9]{24}$/.test(tok) ? await env.DB.prepare('SELECT * FROM zx_users WHERE sub_token=?').bind(tok).first() : null;
  if (!u) return new Response('Not found', { status: 404 });
  const ua = req.headers.get('User-Agent') || '';
  const fmt = url.searchParams.get('format');
  const wantsHtml = !fmt && !url.searchParams.has('raw') && (req.headers.get('Accept') || '').includes('text/html') && !APP_UA.test(ua);
  const isActive = active(u);
  // Client subscription refreshes must receive no usable config after revocation.
  // Keep the private HTML dashboard available so the owner can see its status.
  if (!isActive && !wantsHtml) {
    return new Response('subscription inactive', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  const configuredIps = normalizeCleanIPs(await sget(env, 'clean_ips'), 100);
  const wanted = Math.max(1, Math.min(186, Math.floor(Number(u.cfg_count) || 10)));
  const poolRoutes = isActive ? await getRoutePool(env) : [];
  const knownRoutes = new Set([...poolRoutes.map(x => x.ip + ':' + x.port), ...configuredIps.map(ip => ip + ':443'), url.hostname + ':443']);
  const discoveredIps = isActive && knownRoutes.size < wanted ? await discoverEdgeIPv4(url.hostname) : [];
  const routes = selectRouteCandidates(poolRoutes, configuredIps, discoveredIps, wanted, u.route_profile);
  const items = isActive
    ? variants(u, url.host, routes)
    : [{ addr: url.host, port: 443, fp: 'chrome', path: '/vless', ed: false, remark: `ZERYNX ${u.name} expired or disabled`, link: `vless://${u.id}@${url.host}:443?encryption=none&security=tls&sni=${url.host}&type=ws&host=${url.host}&path=%2Fvless#${encodeURIComponent('ZERYNX expired or disabled')}` }];
  if (wantsHtml) return subPage(u, url, isActive ? items.length : 0);
  const info = ['upload=0', `download=${u.used}`];
  if (u.quota) info.push(`total=${u.quota}`);
  if (u.expire) info.push(`expire=${u.expire}`);
  const h = { 'Subscription-Userinfo': info.join('; '), 'Profile-Update-Interval': '6', 'Cache-Control': 'no-store', 'Profile-Title': 'ZERYNX', 'Profile-Web-Page-Url': `${url.origin}/sub/${tok}` };
  if (fmt === 'clash' || (!fmt && /clash|mihomo|stash|flclash/i.test(ua))) return new Response(clashYaml(u, items, url.host), { headers: { ...h, 'Content-Type': 'text/yaml; charset=utf-8' } });
  if (fmt === 'singbox' || (!fmt && /sing-?box/i.test(ua))) return new Response(singboxJson(u, items, url.host), { headers: { ...h, 'Content-Type': 'application/json; charset=utf-8' } });
  const body = items.map((x) => x.link).join('\n');
  if (fmt === 'raw') return new Response(body, { headers: { ...h, 'Content-Type': 'text/plain; charset=utf-8' } });
  return new Response(btoa(body), { headers: { ...h, 'Content-Type': 'text/plain; charset=utf-8' } });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gb = (b) => (b / GB).toFixed(b >= 10 * GB ? 1 : 2);

function subPage(u, url, availableCount = 0) {
  const subUrl = `${url.origin}/panel/sub/${u.sub_token}`;
  const q = encodeURIComponent(subUrl);
  const on = active(u);
  const left = u.expire ? Math.max(0, Math.ceil((u.expire - now()) / 86400)) : null;
  const waiting = u.start_on_use && !u.expire && u.exp_days;
  const pct = u.quota ? Math.min(100, (u.used / u.quota) * 100) : 0;
  const n = availableCount;
  const apps = [
    ['Hiddify', `hiddify://import/${subUrl}#ZERYNX`],
    ['v2rayNG', `v2rayng://install-sub?url=${q}&name=ZERYNX`],
    ['Clash / FlClash', `clash://install-config?url=${encodeURIComponent(subUrl + '?format=clash')}`],
    ['sing-box', `sing-box://import-remote-profile?url=${q}#ZERYNX`],
  ];
  const html = `<!DOCTYPE html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#050b18"><meta name="color-scheme" content="dark"><meta name="description" content="صفحه مدیریت اشتراک ZERYNX"><title>اشتراک ZERYNX · ${esc(u.name)}</title>
<style>
:root{color-scheme:dark;--bg:#030712;--panel:rgba(10,20,40,.88);--line:rgba(64,145,255,.24);--ink:#eef6ff;--muted:#91a8c9;--blue:#168bff;--cyan:#43d7ff;--green:#35e0a1;--red:#ff718d}
*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:34px 16px;background:radial-gradient(ellipse at 50% -15%,rgba(0,110,255,.28),transparent 52%),radial-gradient(circle at 5% 90%,rgba(0,214,255,.10),transparent 28%),var(--bg);color:var(--ink);font-family:Tahoma,system-ui,sans-serif;line-height:1.8;display:flex;align-items:center;justify-content:center;overflow-x:hidden}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.15;background-image:linear-gradient(rgba(79,150,255,.12) 1px,transparent 1px),linear-gradient(90deg,rgba(79,150,255,.12) 1px,transparent 1px);background-size:42px 42px;mask-image:linear-gradient(to bottom,#000,transparent 80%)}
.shell{position:relative;width:min(680px,100%)}.topline{display:flex;justify-content:space-between;align-items:center;margin:0 4px 14px;color:var(--muted);font-size:11px;letter-spacing:2px}.brand{font-weight:900;color:#f5f9ff;letter-spacing:8px;font-size:17px}.brand b{color:var(--cyan)}.card{background:linear-gradient(145deg,rgba(13,27,53,.96),rgba(4,10,23,.97));border:1px solid var(--line);border-radius:25px;padding:clamp(20px,5vw,36px);box-shadow:0 25px 90px rgba(0,0,0,.48),0 0 50px rgba(0,116,255,.10);backdrop-filter:blur(18px)}
.hero{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.eyebrow{font-size:10px;letter-spacing:3px;color:var(--cyan);font-weight:700}.hero h1{font-size:clamp(24px,5vw,34px);margin:5px 0 0;letter-spacing:-1px}.username{color:var(--muted);font-size:14px;margin-top:3px}.status{white-space:nowrap;border:1px solid ${on ? 'rgba(53,224,161,.4)' : 'rgba(255,113,141,.4)'};background:${on ? 'rgba(53,224,161,.09)' : 'rgba(255,113,141,.09)'};color:${on ? 'var(--green)' : 'var(--red)'};border-radius:99px;padding:5px 13px;font-size:12px;font-weight:700}
.rule{height:1px;background:linear-gradient(90deg,transparent,var(--line),transparent);margin:24px 0}.usage-head{display:flex;justify-content:space-between;gap:12px;align-items:end}.label{font-size:12px;color:var(--muted)}.usage{font-size:22px;font-weight:800;direction:ltr;text-align:left}.usage small{font-size:12px;color:var(--muted);font-weight:400}.meter{height:11px;border-radius:20px;background:#101d36;overflow:hidden;margin:13px 0 8px;border:1px solid rgba(111,166,255,.12)}.meter i{display:block;height:100%;width:${pct}%;border-radius:20px;background:linear-gradient(90deg,#0878ff,#42dcff);box-shadow:0 0 18px rgba(45,179,255,.55)}.meter-foot{display:flex;justify-content:space-between;color:var(--muted);font-size:11px}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:22px}.stat{background:rgba(13,31,60,.65);border:1px solid rgba(87,148,226,.15);border-radius:15px;padding:13px;min-width:0}.stat span{display:block;color:var(--muted);font-size:11px}.stat strong{display:block;margin-top:4px;font-size:15px;overflow-wrap:anywhere}.section-title{font-size:13px;margin:24px 0 10px;color:#dcecff}.apps{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}.app{display:flex;justify-content:center;align-items:center;gap:8px;text-decoration:none;text-align:center;color:#eaf7ff;border:1px solid rgba(46,157,255,.36);background:linear-gradient(135deg,rgba(15,88,171,.25),rgba(8,25,52,.75));border-radius:13px;padding:12px 9px;font-size:13px;font-weight:700;transition:.18s}.app:hover{border-color:var(--cyan);transform:translateY(-2px);box-shadow:0 8px 25px rgba(0,145,255,.14)}
.subbox{display:flex;align-items:center;gap:8px;border:1px dashed rgba(88,157,255,.35);background:rgba(2,8,20,.65);border-radius:13px;padding:10px;margin-top:12px}.suburl{direction:ltr;text-align:left;overflow-wrap:anywhere;flex:1;color:#a9c9ef;font-size:11px}.copy{border:0;border-radius:10px;background:linear-gradient(135deg,#0878ed,#16b9e8);color:white;padding:9px 13px;font:inherit;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap}.copy:hover{filter:brightness(1.12)}.hint{color:var(--muted);font-size:11px;margin:12px 2px 0}.foot{display:flex;justify-content:space-between;gap:12px;color:#617a9f;font-size:10px;margin:15px 5px 0;letter-spacing:1px}
@media(max-width:480px){body{padding:20px 12px}.hero{display:block}.status{display:inline-block;margin-top:12px}.stats{grid-template-columns:1fr 1fr}.stat:last-child{grid-column:1/-1}.subbox{align-items:stretch;flex-direction:column}.copy{width:100%}.foot{font-size:9px}}
</style></head><body><main class="shell"><div class="topline"><span class="brand">ZERYN<b>X</b></span><span>SECURE SUBSCRIPTION</span></div><section class="card">
<div class="hero"><div><div class="eyebrow">PERSONAL ACCESS PORTAL</div><h1>اشتراک شما</h1><div class="username">${esc(u.name)}</div></div><span class="status">${on ? '● فعال' : '● غیرفعال / منقضی'}</span></div>
<div class="rule"></div><div class="usage-head"><div><div class="label">مصرف ترافیک</div><div class="usage">${gb(u.used)} <small>GB</small></div></div><div class="label">${u.quota ? `از ${gb(u.quota)} گیگابایت` : 'سقف نامحدود'}</div></div>
<div class="meter"><i></i></div><div class="meter-foot"><span>${u.quota ? `${pct.toFixed(1)}٪ استفاده‌شده` : 'مصرف بدون محدودیت حجمی'}</span><span>${u.quota ? `${gb(Math.max(0,u.quota-u.used))} GB باقی‌مانده` : '∞'}</span></div>
<div class="stats"><div class="stat"><span>وضعیت اعتبار</span><strong>${waiting ? 'شروع با اولین اتصال' : left === null ? 'بدون انقضا' : `${left} روز باقی‌مانده`}</strong></div><div class="stat"><span>مسیرهای موجود</span><strong>${n} مسیر</strong></div><div class="stat"><span>آخرین اتصال</span><strong>${u.last_seen ? new Date(u.last_seen*1000).toLocaleDateString('fa-IR') : 'هنوز متصل نشده'}</strong></div></div>
<div class="section-title">اتصال سریع به برنامه</div><div class="apps">${apps.map((a) => `<a class="app" href="${esc(a[1])}">↗ ${esc(a[0])}</a>`).join('')}</div>
<div class="section-title">لینک اختصاصی اشتراک</div><div class="subbox"><div class="suburl" id="suburl">${esc(subUrl)}</div><button class="copy" id="copy" type="button">کپی لینک</button></div><p class="hint">این لینک محرمانه است؛ آن را فقط در برنامه‌ی کلاینت خود وارد کنید و در اختیار دیگران قرار ندهید.</p>
</section><div class="foot"><span>© 2026 ZERYNX SYSTEMS</span><span>LEARN · BUILD · PROTECT</span></div></main><script>document.getElementById('copy').addEventListener('click',async function(){const t=document.getElementById('suburl').textContent;try{await navigator.clipboard.writeText(t)}catch(e){const x=document.createElement('textarea');x.value=t;document.body.appendChild(x);x.select();document.execCommand('copy');x.remove()}this.textContent='کپی شد ✓';setTimeout(()=>this.textContent='کپی لینک',1800)})</script></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function landing() {
  return new Response('<!DOCTYPE html><meta charset="utf-8"><title>ZERYNX</title><body style="background:#02040a;color:#2ab8ff;letter-spacing:.4em;font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0"><h1>ZERYNX</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

/* ---------- VLESS parsing ---------- */
const HEX = [...Array(256)].map((_, i) => i.toString(16).padStart(2, '0'));
function uuidOf(b) {
  const h = [...b].map((x) => HEX[x]).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function parseVless(b) {
  if (!(b instanceof Uint8Array) || b.length < 24) return null;
  const uuid = uuidOf(b.subarray(1, 17));
  let i = 18 + b[17];
  if (i + 4 > b.length) return null;
  const cmd = b[i++];
  if (cmd !== 1 && cmd !== 2) return null;
  const port = (b[i] << 8) | b[i + 1];
  i += 2;
  const at = b[i++];
  let addr;
  if (at === 1) { if (i + 4 > b.length) return null; addr = [...b.subarray(i, i + 4)].join('.'); i += 4; }
  else if (at === 2) { if (i >= b.length) return null; const l = b[i++]; if (!l || i + l > b.length) return null; addr = dec.decode(b.subarray(i, i + l)); i += l; }
  else if (at === 3) { if (i + 16 > b.length) return null; const g = []; for (let k = 0; k < 8; k++) g.push(((b[i + 2 * k] << 8) | b[i + 2 * k + 1]).toString(16)); addr = g.join(':'); i += 16; }
  else return null;
  if (!addr || !(port > 0)) return null;
  return { ver: b[0], uuid, cmd, port, addr, payload: b.subarray(i) };
}

function b64uDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/* ---------- user lookup, IP limit ---------- */
const cache = new Map();
async function getUser(env, id) {
  const c = cache.get(id);
  if (c && Date.now() - c.t < 1000) return c.u;
  const u = await env.DB.prepare('SELECT * FROM zx_users WHERE id=?').bind(id).first();
  if (cache.size > 500) cache.clear();
  cache.set(id, { u, t: Date.now() });
  return u;
}
const ipSeen = new Map();
function clearIpCache(uid) {
  const prefix = uid + '|';
  for (const key of ipSeen.keys()) if (key.startsWith(prefix)) ipSeen.delete(key);
}
async function ipOk(env, u, ip) {
  if (!u.ip_limit || !ip) return true;
  const k = u.id + '|' + ip, t = now();
  if (t - (ipSeen.get(k) || 0) < 60) return true;
  const result = await env.DB.prepare(IP_ADMIT_SQL)
    .bind(u.id, ip, t, u.id, t, u.id, ip, u.id, t - IP_WINDOW, ip, u.ip_limit).run();
  if (!result?.meta?.changes) return false;
  if (ipSeen.size > 2000) ipSeen.clear();
  ipSeen.set(k, t);
  if (Math.random() < 0.01) await env.DB.prepare('DELETE FROM zx_ips WHERE t<?').bind(t - 86400).run();
  return true;
}

/* ---------- exact accounting: atomic reservation pool per user ---------- */
// Every byte a user may transfer is first *reserved* in D1 with one atomic UPDATE that refuses to exceed the total
// quota, the daily quota, expiry or a disabled flag. Connections of the same user inside one isolate share one pool,
// so a browsing burst costs a handful of writes. Unused budget is refunded when the last connection closes.
const pools = new Map();
const dailyPending = new Map();
function addDaily(bytes, timestamp = now()) {
  if (!bytes) return;
  const day = new Date(timestamp * 1000).toISOString().slice(0, 10);
  dailyPending.set(day, (dailyPending.get(day) || 0) + bytes);
}
const alive = (r, t) => !!r && !!r.enabled && !(r.expire && r.expire <= t);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function poolOf(uid) {
  let P = pools.get(uid);
  if (!P || P.finalizing) {
    P = { uid, budget: 0, grant: 0, conns: 0, block: 128 * KB, pending: null, denied: 0, pend: 0, dead: false, limited: false, finalizing: false, lastFlush: Date.now(), lastAccessCheck: 0, takeLock: Promise.resolve() };
    pools.set(uid, P);
  }
  return P;
}

async function reserve(env, P, want) {
  for (let i = 0; i < 4; i++) {
    const t = now(), dn = Math.floor(t / 86400);
    try {
      const r = await env.DB.prepare(RESERVE_SQL).bind(want, dn, want, dn, t, P.uid, t, want, dn, want).first();
      if (r) {
        let rem = Infinity;
        if (r.quota) rem = r.quota - r.used;
        if (r.daily_quota) rem = Math.min(rem, r.daily_quota - r.day_used);
        P.block = Math.max(32 * KB, Math.min(P.block * 2, 4 * MB, Math.floor(rem / 4)));
        return want;
      }
      const s = await env.DB.prepare('SELECT quota,used,daily_quota,day,day_used,enabled,expire FROM zx_users WHERE id=?').bind(P.uid).first();
      if (!s || !s.enabled || (s.expire && s.expire <= t)) return 0;
      let rem = Infinity;
      if (s.quota) rem = s.quota - s.used;
      if (s.daily_quota) rem = Math.min(rem, s.daily_quota - (s.day === dn ? s.day_used : 0));
      if (rem <= 0) return 0;
      want = Math.min(want, rem);
    } catch (e) { await sleep(150); }
  }
  return 0;
}

async function flushPool(env, P, final) {
  const t = now(), dn = Math.floor(t / 86400);
  const d = P.pend; P.pend = 0;
  try {
    if (final && P.budget > 0) {
      const rf = P.budget; P.budget = 0;
      await env.DB.prepare(REFUND_SQL).bind(rf, dn, rf, t, P.uid).run();
    }
    if (d > 0 || !P.limited) {
      const r = await env.DB.prepare('UPDATE zx_users SET used = used + ?, last_seen = ? WHERE id = ? RETURNING enabled, expire').bind(d, t, P.uid).first();
      P.dead = !alive(r, t);
    } else if (!final) {
      const r = await env.DB.prepare('SELECT enabled, expire FROM zx_users WHERE id=?').bind(P.uid).first();
      P.dead = !alive(r, t);
    }
  } catch (e) {
    P.pend += d;
    console.error('[ZERYNX accounting flush failure]', { uid: P.uid, final: !!final, message: String(e?.message || e || 'unknown').slice(0, 240) });
  }
}
async function flushDaily(env, force) {
  for (const [day, amount] of [...dailyPending.entries()]) {
    if (amount <= 0 || (!force && amount < 4 * MB)) continue;
    dailyPending.delete(day);
    try { await env.DB.prepare(DAILY_SQL).bind(day, amount).run(); }
    catch (e) {
      dailyPending.set(day, (dailyPending.get(day) || 0) + amount);
      console.error('[ZERYNX daily accounting failure]', { day, message: String(e?.message || e || 'unknown').slice(0, 240) });
    }
  }
}

/* ---------- relay ---------- */
async function doh(q) {
  for (const u of DOH) {
    try {
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/dns-message', accept: 'application/dns-message' }, body: q, signal: AbortSignal.timeout(4000) });
      if (r.ok && (r.headers.get('content-type') || '').includes('application/dns-message')) {
        const data = new Uint8Array(await r.arrayBuffer());
        if (data.length >= 12 && data.length <= 65535) return data;
      }
    } catch (e) { /* try next resolver */ }
  }
  return null;
}

async function ws(req, env, requestId) {
  const ip = req.headers.get('CF-Connecting-IP') || '';
  const admission = relayAdmission(ip, env);
  if (!admission.ok) return new Response(JSON.stringify({ok:false,error:admission.reason,request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':'10','X-Request-ID':requestId}});
  let client, server;
  try { [client, server] = Object.values(new WebSocketPair()); server.binaryType = 'arraybuffer'; server.accept({ allowHalfOpen: true }); }
  catch (e) { admission.release(); throw e; }
  const early = req.headers.get('Sec-WebSocket-Protocol');
  const tick = Math.max(5000, Math.min(120000, Number(env.TICK_MS) || 30000));
  const st = { user: null, ver: 0, P: null, writer: null, remote: null, udp: false, sent: false, got: false, closed: false, dstat: 0, admitted: true, handshakeTimer: null };
  let queue = null;
  const enqueue = (c) => queue.enqueue(c).catch(async (e) => {
    console.error('[ZERYNX relay message failure]', { request_id: requestId, name: e?.name || 'Error', message: String(e?.message || e || 'unknown').slice(0, 240) });
    await shut();
  });

  async function shut() {
    if (st.closed) return;
    st.closed = true;
    if (queue) queue.close();
    if (st.handshakeTimer) { clearTimeout(st.handshakeTimer); st.handshakeTimer = null; }
    if (st.admitted) { st.admitted = false; admission.release(); }
    try { server.close(1000); } catch (e) {}
    try { st.remote && st.remote.close(); } catch (e) {}
    const P = st.P;
    addDaily(st.dstat); st.dstat = 0;
    if (P) {
      P.conns--;
      if (P.conns <= 0 && !P.finalizing) {
        P.finalizing = true;
        await P.takeLock.catch(() => {});
        if (P.pending) await P.pending.catch(() => {});
        await flushPool(env, P, true);
        await flushDaily(env, true);
        if (P.conns <= 0 && !P.budget && !P.pend && !P.pending && pools.get(P.uid) === P) pools.delete(P.uid);
      }
    }
  }
  const handshakeTimeout = Math.max(3000, Math.min(30000, Number(env.HANDSHAKE_TIMEOUT_MS) || 12000));
  st.handshakeTimer = setTimeout(() => { if (!st.user) void shut(); }, handshakeTimeout);
  const queueLimit = Math.max(65536, Math.min(4 * MB, Number(env.MAX_RELAY_QUEUE_BYTES) || MB));
  queue = createBoundedSerialQueue(onData, queueLimit, shut);
  const send = async (d) => {
    try {
      const backpressureDeadline = Date.now() + 30000;
      while (!st.closed && Number(server.bufferedAmount) > MB) {
        if (Date.now() >= backpressureDeadline) return shut();
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (st.closed) return;
      if (st.sent) return server.send(d);
      st.sent = true;
      const o = new Uint8Array(2 + d.length);
      o[0] = st.ver; o[1] = 0; o.set(d, 2);
      server.send(o);
    } catch (e) {
      console.error('[ZERYNX relay send failure]', { request_id: requestId, message: String(e?.message || e || 'unknown').slice(0, 240) });
      await shut();
    }
  };

  function refill(need) {
    const P = st.P;
    if (!P.pending && !(P.denied && Date.now() - P.denied < 2000)) {
      P.pending = reserve(env, P, Math.max(P.block, need))
        .then((g) => { if (g > 0) { P.budget += g; P.grant = g; P.denied = 0; } else P.denied = Date.now(); }, () => { P.denied = Date.now(); })
        .then(() => { P.pending = null; });
    }
    return P.pending || Promise.resolve();
  }
  // Returns how many of n bytes may pass (n, a partial tail, or 0).
  async function take(n) {
    const P = st.P;
    const previous = P.takeLock;
    let release;
    const current = new Promise(resolve => { release = resolve; });
    P.takeLock = previous.then(() => current);
    await previous;
    try {
    // Revalidate once per user every three seconds, shared by that user's
    // sessions in this isolate. This prevents stale reserved bytes from
    // keeping a revoked/disabled subscription alive.
    if (Date.now() - (P.lastAccessCheck || 0) >= 3000) {
      P.lastAccessCheck = Date.now();
      try {
        const access = await env.DB.prepare('SELECT enabled, expire FROM zx_users WHERE id=?').bind(P.uid).first();
        P.dead = !alive(access, now());
      } catch {
        P.dead = true; // fail closed when access cannot be verified
      }
    }
    if (P.dead) return 0;
    st.dstat += n;
    if (!P.limited) {
      P.pend += n;
      if (P.pend >= 8 * MB || Date.now() - P.lastFlush >= tick) {
        P.lastFlush = Date.now();
        await flushPool(env, P, false);
        if (P.dead) { st.dstat -= n; return 0; }
      }
      return n;
    }
    for (;;) {
      if (P.budget >= n) break;
      if (P.denied && Date.now() - P.denied < 2000) { const k = P.budget; P.budget = 0; st.dstat -= n - k; return k; }
      await refill(n);
    }
    P.budget -= n;
    if (P.budget < P.grant / 2) refill(0);
    if (Date.now() - P.lastFlush >= tick) {
      P.lastFlush = Date.now();
      await flushPool(env, P, false);
      if (P.dead) { P.budget += n; st.dstat -= n; return 0; }
    }
    return n;
    } finally { release(); }
  }

  async function dns(data) {
    let i = 0;
    while (i + 2 <= data.length) {
      const l = (data[i] << 8) | data[i + 1];
      if (l < 12 || l > 4096 || i + 2 + l > data.length) return shut();
      const qd = data.subarray(i + 2, i + 2 + l);
      i += 2 + l;
      const a = await doh(qd);
      if (!a) continue;
      const k = await take(a.length);
      if (k < a.length) return shut();
      const o = new Uint8Array(2 + a.length);
      o[0] = a.length >> 8; o[1] = a.length & 255; o.set(a, 2);
      await send(o);
    }
  }

  const hasProxy = async () => !!((await sget(env, 'proxy_ip')) || env.PROXY_IP);
  async function open(host, port, first, viaProxy) {
    let sock;
    try {
      let h = host, p = port;
      if (viaProxy) {
        const pip = (await sget(env, 'proxy_ip')) || env.PROXY_IP || '';
        if (!pip) return shut();
        const [ph, pp] = pip.split(':');
        h = ph; p = Number(pp) || port;
      }
      sock = connect({ hostname: h, port: p });
      let timeoutId;
      const connectTimeout = Math.max(2500, Math.min(12000, Number(env.CONNECT_TIMEOUT_MS) || 5000));
      try { await Promise.race([sock.opened, new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error('socket_open_timeout')), connectTimeout); })]); }
      finally { clearTimeout(timeoutId); }
    } catch (e) {
      try { sock && sock.close(); } catch (x) {}
      if (!viaProxy && (await hasProxy())) return open(host, port, first, true);
      return shut();
    }
    if (st.closed) { try { sock.close(); } catch (e) {} return; }
    st.remote = sock;
    st.got = false;
    st.writer = sock.writable.getWriter();
    try { if (first.length) await st.writer.write(first); } catch (e) { return shut(); }
    sock.readable.pipeTo(new WritableStream({
      async write(chunk) {
        st.got = true;
        const k = await take(chunk.length);
        if (k <= 0) return shut();
        await send(k < chunk.length ? chunk.subarray(0, k) : chunk);
        if (k < chunk.length) shut();
      },
      async close() { await shut(); },
      async abort() { await shut(); },
    })).catch(async (e) => {
      console.error('[ZERYNX relay stream failure]', { request_id: requestId, message: String(e?.message || e || 'unknown').slice(0, 240) });
      await shut();
    });
  }

  async function onData(c) {
    if (st.closed) return;
    if (st.udp) { const k = await take(c.length); if (k < c.length) return shut(); return dns(c); }
    if (st.writer) {
      const k = await take(c.length);
      if (k <= 0) return shut();
      await st.writer.write(k < c.length ? c.subarray(0, k) : c);
      if (k < c.length) shut();
      return;
    }
    const h = parseVless(c);
    if (!h) return shut();
    let u = await getUser(env, h.uuid);
    if (!u || !u.enabled) return shut();
    if (u.start_on_use && !u.expire && u.exp_days) {
      const r = await env.DB.prepare(START_EXPIRY_SQL).bind(now() + u.exp_days * 86400, u.id).first();
      u = { ...u, expire: r?.expire || (await getUser(env, u.id))?.expire || 0 };
      cache.delete(u.id);
    }
    if (u.expire && u.expire <= now()) return shut();
    if (!(await ipOk(env, u, ip))) return shut();
    if (st.closed) return;
    if (!isAllowedTarget(h.addr, h.port) && h.cmd === 1) return shut();
    st.user = u; st.ver = h.ver;
    if (st.handshakeTimer) { clearTimeout(st.handshakeTimer); st.handshakeTimer = null; }
    const P = poolOf(u.id);
    P.conns++; P.dead = false; P.limited = !!(u.quota || u.daily_quota);
    st.P = P;
    if (P.limited && !P.budget) { await refill(1); if (P.denied && !P.budget) return shut(); }
    if (h.cmd === 2) {
      if (h.port !== 53) return shut();
      st.udp = true;
      const k = await take(h.payload.length);
      if (k < h.payload.length) return shut();
      return dns(h.payload);
    }
    if (h.cmd !== 1) return shut();
    if (h.payload.length) {
      const k = await take(h.payload.length);
      if (k < h.payload.length) return shut();
    }
    return open(h.addr, h.port, h.payload, false);
  }

  server.addEventListener('message', async (e) => {
    if (typeof e.data === 'string') return;
    try {
      const data = e.data instanceof ArrayBuffer ? new Uint8Array(e.data) :
        ArrayBuffer.isView(e.data) ? new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength) :
        (typeof Blob !== 'undefined' && e.data instanceof Blob) ? new Uint8Array(await e.data.arrayBuffer()) : null;
      if (!data) return await shut();
      await enqueue(data);
    } catch (error) {
      console.error('[ZERYNX relay event failure]', { request_id: requestId, name: error?.name || 'Error', message: String(error?.message || error || 'unknown').slice(0, 240) });
      await shut();
    }
  });
  server.addEventListener('close', async () => { await shut(); });
  server.addEventListener('error', async (error) => {
    console.error('[ZERYNX relay websocket error]', { request_id: requestId, message: String(error?.message || error || 'unknown').slice(0, 240) });
    await shut();
  });
  if (early) {
    try { const d = b64uDecode(early); if (d.length >= 24) await enqueue(d); }
    catch (e) { /* not early data */ }
  }
  return new Response(null, { status: 101, webSocket: client, ...(early ? { headers: { 'Sec-WebSocket-Protocol': early } } : {}) });
}
