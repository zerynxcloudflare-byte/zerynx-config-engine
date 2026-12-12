/**
 * ZERYNX generation engine v2.7.0.
 * Builds a bounded, deterministic candidate matrix from validated real addresses.
 * Candidate count never exceeds the actual address × supported-port capacity.
 */
export const ENGINE_VERSION = '2.8.0';
export const ROUTE_PROFILES = Object.freeze({
  balanced: Object.freeze({ interval: 120, tolerance: 50, singboxInterval: '5m' }),
  weak_network: Object.freeze({ interval: 180, tolerance: 100, singboxInterval: '3m' }),
  low_latency: Object.freeze({ interval: 60, tolerance: 25, singboxInterval: '1m' }),
  stable: Object.freeze({ interval: 180, tolerance: 75, singboxInterval: '3m' }),
  mobile: Object.freeze({ interval: 150, tolerance: 90, singboxInterval: '2m' }),
});

export function normalizeRouteProfile(value) {
  const key = String(value || 'balanced').trim().toLowerCase().replace(/-/g, '_');
  return Object.prototype.hasOwnProperty.call(ROUTE_PROFILES, key) ? key : 'balanced';
}

export function routeProfileSettings(value) {
  return ROUTE_PROFILES[normalizeRouteProfile(value)];
}
export const PORTS = Object.freeze([443, 8443, 2053, 2083, 2087, 2096]);
export const MAX_CANDIDATES = 186;
export const GENERATOR_STRATEGIES = Object.freeze(['balanced', 'address-first']);

function ipv4ToNumber(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  if (parts.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((value, part) => value * 256 + Number(part), 0);
}

export function isPublicIPv4(ip) {
  const value = ipv4ToNumber(ip);
  if (value === null) return false;
  const a = Math.floor(value / 0x1000000);
  const b = Math.floor(value / 0x10000) & 255;
  const c = Math.floor(value / 0x100) & 255;
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 192 && b === 31 && c === 196) ||
    (a === 192 && b === 52 && c === 193) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 175 && c === 48) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

export function normalizeCleanIPs(value, limit = 30) {
  const numericLimit = Number(limit);
  const cap = Math.max(0, Math.min(100, Number.isFinite(numericLimit) ? Math.floor(numericLimit) : 0));
  if (!cap) return [];
  const entries = Array.isArray(value)
    ? value.flatMap(item => String(item ?? '').split(/[\s,]+/))
    : String(value || '').split(/[\s,]+/);
  const unique = new Set();
  for (const entry of entries) {
    const ip = entry.trim();
    if (isPublicIPv4(ip)) unique.add(ip);
    if (unique.size >= cap) break;
  }
  return [...unique];
}

const safeName = value =>
  String(value || 'user').replace(/[^\p{L}\p{N}._ -]/gu, '').trim().slice(0, 40) || 'user';

function validHostname(value) {
  const host = String(value || '').toLowerCase();
  if (!host || host.length > 253 || host.endsWith('.')) return false;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every(label =>
    label.length >= 1 && label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}

function validUUID(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function normalizeCleanRoutes(routes, limit = MAX_CANDIDATES) {
  const cap = Math.max(0, Math.min(MAX_CANDIDATES, Math.floor(Number(limit) || 0)));
  if (!cap) return [];
  const seen = new Set(), output = [];
  for (const raw of Array.isArray(routes) ? routes : []) {
    const addr = String(raw?.ip || raw?.addr || '').trim(), port = Number(raw?.port);
    if (!isPublicIPv4(addr) || !PORTS.includes(port)) continue;
    const key = addr + ':' + port;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ addr, port,
      latency_ms: Number.isFinite(Number(raw?.latency_ms)) ? Math.max(0, Math.round(Number(raw.latency_ms))) : null,
      score: Number.isFinite(Number(raw?.score)) ? Number(raw.score) : 0,
      source: String(raw?.source || 'radar').slice(0, 32) });
    if (output.length >= cap) break;
  }
  return output;
}
export function candidateCapacity({ host, cleanIPs = [], cleanRoutes = [] }) {
  const hostname = String(host || '').toLowerCase();
  if (!validHostname(hostname)) throw new TypeError('Invalid subscription hostname');
  const pairs = new Set(normalizeCleanRoutes(cleanRoutes).map(x => x.addr + ':' + x.port));
  for (const ip of normalizeCleanIPs(cleanIPs, 100)) pairs.add(ip + ':443');
  pairs.add(hostname + ':443');
  return Math.min(MAX_CANDIDATES, pairs.size);
}
export function buildCandidates({ user, host, cleanIPs = [], cleanRoutes = [], count = 10, strategy = 'balanced', path = '/vless' }) {
  const hostname = String(host || '').toLowerCase();
  if (!validHostname(hostname)) throw new TypeError('Invalid subscription hostname');
  const id = String(user?.id || '').toLowerCase();
  if (!validUUID(id)) throw new TypeError('Invalid user UUID');
  if (!GENERATOR_STRATEGIES.includes(strategy)) throw new TypeError('Unsupported generation strategy');
  if (typeof path !== 'string' || !/^\/[A-Za-z0-9/_-]{1,80}$/.test(path)) throw new TypeError('Invalid transport path');
  const routes = normalizeCleanRoutes(cleanRoutes), seen = new Set(routes.map(x => x.addr + ':' + x.port));
  for (const ip of normalizeCleanIPs(cleanIPs, 100)) {
    const key = ip + ':443';
    if (!seen.has(key)) { routes.push({ addr: ip, port: 443, source: 'manual', latency_ms: null, score: 0 }); seen.add(key); }
  }
  const fallbackKey = hostname + ':443';
  if (!seen.has(fallbackKey)) routes.push({ addr: hostname, port: 443, source: 'worker-host', latency_ms: null, score: 0 });
  const numericCount = Number(count);
  const max = Math.max(1, Math.min(MAX_CANDIDATES, Number.isFinite(numericCount) ? Math.floor(numericCount) : 10));
  // Balanced mode rotates across distinct edge addresses before adding
  // secondary ports for an address. This avoids filling the first part of a
  // subscription with several ports on one IP while other healthy edges wait.
  let orderedRoutes = routes;
  if (strategy === 'balanced') {
    const byAddress = new Map();
    for (const route of routes) {
      const key = route.addr;
      if (!byAddress.has(key)) byAddress.set(key, []);
      byAddress.get(key).push(route);
    }
    orderedRoutes = [];
    const groups = [...byAddress.values()];
    for (let round = 0; round < Math.max(0, ...groups.map(group => group.length)); round++) {
      for (const group of groups) if (group[round]) orderedRoutes.push(group[round]);
    }
  }
  const selected = orderedRoutes.slice(0, max), displayName = safeName(user?.name), output = [];
  for (const route of selected) {
    const addr = route.addr, port = route.port, number = output.length + 1;
    const remark = 'ZERYNX ' + displayName + ' ' + String(number).padStart(3, '0');
    const query = new URLSearchParams({ encryption: 'none', security: 'tls', sni: hostname, fp: 'chrome',
      alpn: 'http/1.1', type: 'ws', host: hostname, path });
    const link = 'vless://' + id + '@' + addr + ':' + port + '?' + query.toString() + '#' + encodeURIComponent(remark);
    const parsed = new URL(link);
    if (parsed.protocol !== 'vless:' || parsed.username !== id || parsed.hostname !== addr ||
        Number(parsed.port) !== port || parsed.searchParams.get('sni') !== hostname ||
        parsed.searchParams.get('type') !== 'ws' || parsed.searchParams.get('path') !== path) {
      throw new Error('Generated candidate failed integrity validation');
    }
    output.push({ addr, port, fp: 'chrome', path, ed: false, remark, link,
      latency_ms: route.latency_ms, score: route.score, source: route.source });
  }
  return output;
}

const BLOCKED_DESTINATION_PORTS = new Set([25]);

function isPublicIPv6(value) {
  const groups = String(value || '').toLowerCase().split(':');
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return false;
  const n = groups.map(group => parseInt(group, 16));
  if (n.every(x => x === 0)) return false;
  if (n.slice(0, 7).every(x => x === 0) && n[7] === 1) return false;
  if ((n[0] & 0xfe00) === 0xfc00 || (n[0] & 0xffc0) === 0xfe80 ||
      (n[0] & 0xffc0) === 0xfec0 || (n[0] & 0xff00) === 0xff00) return false;
  if (n.slice(0, 6).every(x => x === 0)) return false;
  if (n[0] === 0x2001 && (n[1] & 0xfe00) === 0) return false;
  if (n[0] === 0x2002) return false;
  if (n[0] === 0x3fff && (n[1] & 0xf000) === 0) return false;
  if (n[0] === 0x0064 && n[1] === 0xff9b && n.slice(2, 6).every(x => x === 0)) {
    const translated = [n[6] >>> 8, n[6] & 255, n[7] >>> 8, n[7] & 255].join('.');
    return isPublicIPv4(translated);
  }
  if (n.slice(0, 5).every(x => x === 0) && n[5] === 0xffff) {
    const mapped = [n[6] >>> 8, n[6] & 255, n[7] >>> 8, n[7] & 255].join('.');
    return isPublicIPv4(mapped);
  }
  return (n[0] & 0xe000) === 0x2000;
}

export function isAllowedTarget(address, port) {
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535 ||
      BLOCKED_DESTINATION_PORTS.has(numericPort)) return false;
  const host = String(address || '').trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (host.includes(':')) return isPublicIPv6(host);
  const normalized = host.endsWith('.') ? host.slice(0, -1) : host;
  if (/^[0-9.]+$/.test(normalized)) return isPublicIPv4(normalized);
  if (['localhost', 'local', 'internal', 'test', 'invalid', 'example']
    .some(suffix => normalized === suffix || normalized.endsWith('.' + suffix))) return false;
  const labels = normalized.split('.');
  return labels.length >= 2 && labels.every(label =>
    label.length > 0 && label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}
