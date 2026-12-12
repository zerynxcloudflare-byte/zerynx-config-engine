const CONFIG_ENGINE_BASE = 'https://zerynx-vless-prod.pite-harry.workers.dev';
let cachedOverview = null;
let cacheExpiresAt = 0;
let overviewInFlight = null;
const ENDPOINTS = Object.freeze({
  health: '/api/v1/health',
  capacity: '/api/v1/capacity',
  radar: '/api/v1/radar',
});

async function readEndpoint(fetcher, base, path, adminToken = '') {
  try {
    const response = await fetcher(base + path, {
      method: 'GET',
      headers: { accept: 'application/json', 'cache-control': 'no-cache', ...(adminToken ? { authorization: 'Bearer ' + adminToken } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok || !data || data.ok !== true) {
      return {
        ok: false,
        http_status: response.status,
        error: data?.error || data?.status || 'UPSTREAM_UNHEALTHY',
      };
    }
    return { ok: true, http_status: response.status, data };
  } catch (error) {
    return {
      ok: false,
      http_status: 0,
      error: error?.name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
    };
  }
}

/**
 * Read-only, bounded bridge used by the authenticated ZERYNX-VPN Control Hub.
 * The upstream hostname is intentionally fixed: callers cannot turn this into
 * an arbitrary URL proxy or SSRF primitive.
 */
async function loadOverview(fetcher, adminToken) {
  const entries = await Promise.all(
    Object.entries(ENDPOINTS).map(async ([key, path]) => [
      key,
      await readEndpoint(fetcher, CONFIG_ENGINE_BASE, path),
    ]),
  );
  const overview = adminToken
    ? await readEndpoint(fetcher, CONFIG_ENGINE_BASE, '/api/v1/admin/overview', adminToken)
    : { ok: false, http_status: 0, error: 'ADMIN_TOKEN_NOT_CONFIGURED' };
  entries.push(['overview', overview]);
  const services = Object.fromEntries(entries);
  const healthy = services.health.ok && services.capacity.ok;
  return {
    ok: true,
    service: 'ZERYNX Config Engine',
    status: healthy ? 'operational' : 'degraded',
    checked_at: new Date().toISOString(),
    endpoints: services,
  };
}

export async function getConfigEngineOverview(fetcher = fetch, adminToken = '') {
  // Coalesce dashboard fan-out inside each isolate and reuse only this
  // non-sensitive read model for a few seconds. Tests can inject a fetcher
  // without sharing cache state.
  if (fetcher !== fetch) return loadOverview(fetcher, adminToken);
  if (cachedOverview && Date.now() < cacheExpiresAt) return { ...cachedOverview, cached: true };
  if (overviewInFlight) return overviewInFlight;
  overviewInFlight = loadOverview(fetcher, adminToken).then(result => {
    cachedOverview = result;
    cacheExpiresAt = Date.now() + (result.status === 'operational' ? 8000 : 2500);
    return result;
  }).finally(() => { overviewInFlight = null; });
  return overviewInFlight;
}


/**
 * Authenticated, fixed-origin bridge for site subscriptions.
 * The browser never receives CONFIG_ENGINE_ADMIN_TOKEN and cannot choose an
 * upstream URL. Query parameters are normalized before being forwarded.
 */
export async function listSiteSubscriptions(fetcher = fetch, adminToken = '', filters = {}) {
  if (!adminToken) return { ok: false, error: 'ADMIN_TOKEN_NOT_CONFIGURED' };
  const limit = Math.max(1, Math.min(100, Math.floor(Number(filters.limit) || 50)));
  const status = ['active', 'expired', 'revoked', 'suspended'].includes(String(filters.status || '').toLowerCase())
    ? String(filters.status).toLowerCase() : '';
  const query = String(filters.q || '').trim().slice(0, 80);
  const params = new URLSearchParams({ limit: String(limit) });
  if (status) params.set('status', status);
  if (query) params.set('q', query);
  return readEndpoint(fetcher, CONFIG_ENGINE_BASE, '/api/v1/admin/subscriptions?' + params.toString(), adminToken);
}

export async function revokeSiteSubscription(fetcher = fetch, adminToken = '', id = '') {
  if (!adminToken) return { ok: false, error: 'ADMIN_TOKEN_NOT_CONFIGURED' };
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(String(id))) return { ok: false, error: 'INVALID_SUBSCRIPTION_ID' };
  try {
    const response = await fetcher(CONFIG_ENGINE_BASE + '/api/v1/admin/subscriptions/' + encodeURIComponent(id) + '/revoke', {
      method: 'POST',
      headers: { accept: 'application/json', authorization: 'Bearer ' + adminToken, 'cache-control': 'no-cache' },
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok || !data || data.ok !== true) {
      return { ok: false, http_status: response.status, error: data?.error || 'UPSTREAM_UNHEALTHY' };
    }
    return { ok: true, http_status: response.status, data };
  } catch (error) {
    return { ok: false, http_status: 0, error: error?.name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE' };
  }
}
