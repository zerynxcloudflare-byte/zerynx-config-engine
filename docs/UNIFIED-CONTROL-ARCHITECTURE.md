# ZERYNX Unified Control Architecture

Status: architecture baseline and implementation contract. This document does not claim that the control hub UI or cross-worker bridge has shipped.

## Goals

- Keep the public GitHub Pages site fast and static.
- Keep the Config Engine responsible for config issuance, subscription state, VLESS transport, usage accounting, and node health.
- Keep the ZERYNX-VPN Worker responsible for its existing panel, user accounts, route intelligence, subscriptions, and relay.
- Present one authenticated control hub from the existing ZERYNX-VPN panel for operators to manage and observe both systems.
- Target 50 concurrent public-site users plus 50 concurrent panel users without coupling their request paths.
- Target recovery within two hours for recoverable Worker/application incidents, without promising an absolute SLA that Cloudflare or GitHub Actions cannot guarantee.

## Current deployment boundaries

| Component | Current deployment | Data owner |
|---|---|---|
| Public site and Config Center | `https://zerynxit.github.io` | Static files only |
| Config Engine | `zerynx-vless-prod.pite-harry.workers.dev` | Its own D1 and two provisioned KV namespaces |
| ZERYNX-VPN panel/API | Worker named `zerynx-vpn` | Its own D1; optional route-cache KV |
| Subscription delivery | Config Engine subscription/feed endpoints and ZERYNX-VPN `/sub/*` | Each engine owns its own subscription records |

Do not merge the two D1 databases, reuse table names across owners, or let either Worker write directly into the other Worker's D1. The existing public config hostname must remain stable because already-issued profiles refer to it.

## Target topology

```text
Public visitors
   | HTTPS
   v
GitHub Pages: zerynxit.github.io
   | public, versioned API calls only
   v
Config Engine Worker (existing hostname)
   |-- Config Engine D1 (subscriptions, profiles, credentials, usage, audit)
   |-- Config Engine RATE_LIMIT KV
   |-- Config Engine BOT_STATE KV
   |-- VLESS WS/TLS data path

Operator
   | HTTPS + existing panel login/session
   v
ZERYNX-VPN Worker (existing panel URL)
   |-- serves the existing panel and the new Control Hub route
   |-- same-origin /api/control/* proxy endpoints
   |-- server-to-server authenticated requests only
   v
Config Engine admin API
   |-- read-only health/capacity/radar
   |-- audited, allowlisted admin actions
   v
Config Engine D1
```

The Control Hub belongs inside the existing ZERYNX-VPN panel Worker first. Do not create a third production Worker merely to display links or dashboards. A separate hub Worker is justified only if isolation, custom-domain routing, or measured resource contention requires it.

## First implementation slice

The companion ZERYNX-VPN integration branch contains the first read-only Control Hub slice: an authenticated same-origin `GET /api/control/overview` endpoint and a dashboard card that aggregates Config Engine health, capacity, and radar. The bridge uses a fixed upstream hostname, bounded timeouts, redirect rejection, and partial-degradation reporting. It does not expose a server-to-server secret to the browser and does not write to either D1 database. The companion pull request remains separate and must pass its four-pass quality gate before production rollout.

## Security and integration contract

1. Browser code must never receive `CONFIG_ENGINE_ADMIN_TOKEN`, Cloudflare API tokens, or any server-to-server credential.
2. The ZERYNX-VPN Worker authenticates the operator using its existing session mechanism, then calls the Config Engine with a dedicated bearer secret stored as a Worker secret.
3. The Config Engine validates the bearer secret in constant time, checks request method and payload size, and records an audit event for every mutation.
4. The bridge exposes only explicit allowlisted operations. No generic URL proxy, arbitrary SQL, arbitrary fetch, or user-supplied upstream URL.
5. Health, capacity, and radar are read-only calls. Revocation, suspension, quota changes, and node changes require explicit confirmation and an audit record.
6. Secrets are provisioned through GitHub Actions/Cloudflare secrets. Never commit generated IDs, tokens, or production D1 contents.
7. CORS is not an authentication mechanism. The bridge is same-origin and authenticated independently.

## Data ownership

- Config Engine D1 remains authoritative for Config Center subscriptions, profiles, usage, IP issuance limits, and audit history.
- ZERYNX-VPN D1 remains authoritative for its panel users, settings, route pool, relay state, and subscriptions.
- KV is a cache/rate-limit layer only. It must not be the only copy of a subscription, credential, or usage counter.
- Do not replicate raw subscription tokens into the panel database. The Control Hub should show masked identifiers and metadata; reveal a full secret only in a deliberate, authorized workflow.
- New D1/KV resources are not required for the first integration milestone. Existing isolated stores are sufficient. Add resources only after schema/traffic evidence shows a real need.

## Load and latency strategy

- Keep static assets on GitHub Pages and panel assets on the existing Worker's Assets binding.
- Keep public issuance, panel API, and WebSocket traffic as separate route classes with independent limits and timeouts.
- Never run radar scans, route discovery, migrations, or bulk cleanup in a visitor request.
- Cache only non-sensitive read models such as health summaries and capacity for a short TTL; never cache private subscription feeds.
- Use bounded request bodies, bounded result sets, prepared SQL, D1 batch writes, explicit timeouts, and fail-fast 429/503 responses.
- Keep the existing relay concurrency controls visible in the panel. Validate the configured 160 global / 24 per-IP limits with a controlled load test before changing them.
- Use KV for soft throttling only. For strict globally consistent admission control, evaluate Durable Objects or Cloudflare Rate Limiting after a free-tier feasibility check; do not silently introduce a paid dependency.
- The 50 + 50 target is a test target, not a capacity guarantee. Measure p50/p95/p99 latency, error rate, Worker CPU, D1 latency, and active WebSocket count under a repeatable test.

## 1101 recovery design

### Existing protection to retain
- Keep the existing Config Engine health checks, scheduled watchdog, cooldown/anti-loop guard, and same-name rebuild workflow.
- Keep the ZERYNX-VPN Worker's request exception boundary, request IDs, stage-specific logs, and live health endpoint.
- Keep D1 and KV persistent; recovery must rebuild Worker code/configuration, not delete databases or subscriptions.

### Required escalation path
1. Detect: probe root, database health, capacity, and a lightweight authenticated integration check.
2. Confirm: require three failed probe rounds to reduce false positives.
3. Contain: pause expensive background work and return bounded 503/Retry-After responses; do not start concurrent repair loops.
4. Repair: redeploy the last known-good Worker artifact with the same stable hostname and existing bindings.
5. Verify: run four independent passes for root, D1/schema, API/capacity, and VLESS WebSocket/TCP plus usage accounting.
6. Escalate: if recovery has not passed within 30 minutes, alert the operator and attempt the documented rollback path; preserve D1/KV and all subscription records.
7. Close: mark recovery complete only after all checks pass; retain request IDs, run IDs, and a concise incident record.

A two-hour recovery target is an operational objective, not a guarantee. GitHub Actions scheduling, Cloudflare account incidents, quota exhaustion, and external network failures are outside the Worker's control. A true blue/green fallback needs a stable custom domain or another tested indirection layer; changing the current workers.dev hostname would break already-issued profiles and is prohibited without a migration plan.

## Test gates — every subsystem gets four passes

| Subsystem | Pass 1 | Pass 2 | Pass 3 | Pass 4 |
|---|---|---|---|---|
| Config Engine | typecheck + unit tests | D1/schema tests | production API smoke | VLESS WS/TCP + exact byte metering |
| ZERYNX-VPN | syntax/static checks | unit/accounting/radar tests | D1 + login/API smoke | controlled relay concurrency + subscription output |
| Bridge | auth allow/deny | payload/schema/timeout | cross-worker integration | replay/abuse and audit verification |
| Control Hub UI | route/auth guard | rendering/accessibility | API failure/empty states | mobile + desktop end-to-end |
| Recovery | YAML/script lint | simulated health failure | rollback/redeploy rehearsal | full post-recovery production verification |
| Capacity | baseline | 25 + 25 | 50 + 50 | soak test with p95/p99 and error budget |

A test is not counted as passed because a workflow merely started. Save the actual assertion results and logs for all four passes. Do not run destructive failure injection against production; use a staging Worker or mocked health endpoint.

## Delivery sequence

1. **Baseline and guardrails:** record deployed Worker versions, current health, D1 bindings, KV bindings, existing limits, and subscription-host dependencies.
2. **Bridge contract:** implement read-only health/capacity/radar proxy first; add secret-based server-to-server authentication and tests.
3. **Control Hub UI:** add a protected integration dashboard to the existing ZERYNX-VPN panel; show service state, capacity, recent incidents, and links to the public site/config center.
4. **Audited management:** add allowlisted subscription and node actions only after read-only integration passes; use explicit confirmations and audit events.
5. **Recovery hardening:** add tested rollback and escalation without deleting persistent stores or changing the public hostname.
6. **Capacity validation:** run the 25+25, 50+50, and soak suites in a controlled environment; tune only from measured bottlenecks.
7. **Production rollout:** deploy bridge and UI behind a feature flag; verify all four passes per subsystem before enabling mutations.

## Rollback rules

- Roll back Worker code only; never roll back or delete persistent D1/KV as part of a routine Worker rollback.
- Preserve the Config Engine workers.dev hostname.
- Keep the public Config Center usable if the Control Hub is unavailable.
- If the bridge fails, disable the bridge feature flag and leave both underlying services independently operational.
- Never change protocol/data-plane files as part of a dashboard-only release.
