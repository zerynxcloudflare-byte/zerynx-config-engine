# ZERYNX Worker Architecture and Recovery Map

This document describes the production topology and the safe operating model. It does not authorize or perform a deployment.

## Production topology

| Component | Runtime | Responsibility | Persistent state |
|---|---|---|---|
| Config Engine | `zerynx-vless-prod` Worker | Config/subscription API, health/capacity/radar read models, VLESS WebSocket-to-TCP data plane, usage metering | Existing engine D1; existing `RATE_LIMIT` and `BOT_STATE` KV bindings |
| VPN Panel | `zerynx-vpn` Worker in the panel repository | Static panel assets, admin/public APIs, panel-side VLESS relay, subscription links, route-pool selection and radar ingestion | Existing panel D1 (`zerynx-panel-db`) and optional route-cache KV |
| Control Hub | `zerynx-control-hub` Worker | Separate authenticated/read-only admin overview and bounded bridge to Config Engine telemetry | Reuses the panel persistence configuration; do not provision a replacement database |
| GitHub Route Radar | GitHub Actions workflow in `ZERYNXIT/ZERYNX-VPN` | Bounded multi-port/TLS/Worker probes; publishes only verified route pairs using short-lived GitHub OIDC | Scan summaries and verified route pool in panel D1 |
| Engine Health Radar | GitHub Actions workflow in this repository | Read-only checks of root, D1/schema health, capacity and stored radar status; detects 1101/HTTP/timeout symptoms | GitHub Actions run summaries only |

The primary GitHub engine repository is a synchronized source mirror. It is not a second production Worker and must not be deployed as a duplicate data plane.

## Request and data flow

1. The website/panel calls the Config Engine over HTTPS.
2. Config creation is validated and persisted in the engine's existing D1.
3. Subscription links resolve to the engine's subscription/feed endpoints.
4. Client VLESS WebSocket sessions enter the Worker data plane, which opens outbound TCP, enforces expiry/quota and records usage.
5. The panel's Route Radar checks candidate routes outside the request path and posts only verified candidates to the panel's authenticated ingest endpoint.
6. The panel selects from fresh verified route records; expired or unverified records must never be treated as healthy.
7. Control Hub reads bounded health/capacity/radar/aggregate telemetry. It must not expose raw config URIs, bearer tokens or full subscription secrets.

## VLESS transport profiles

New subscriptions receive eight named client profiles: Balanced, Low Latency, Stable, Mobile Network, Compatibility, Low Overhead, Reconnect Friendly and Fallback. Each profile selects bounded handshake/connect timeouts, WebSocket outbound-buffer backpressure and maximum frame size. The existing numeric profile identifiers 1–8 remain accepted and map to the corresponding named profiles, so previously issued links continue to work.

These are transport-behavior variants, not eight independent geographic servers. Until real, independently reachable route endpoints are registered and verified by the radar, all profiles use the same Worker hostname and Cloudflare edge service. The profile names must not be presented as proof of a separate country/IP or guaranteed speed increase.

## 1101 and recovery policy

- Separate **liveness** from **readiness**: root/live response, D1 connectivity, schema readiness, and API/data-plane smoke are distinct checks.
- Classify failures: Cloudflare 1101/5xx, D1 unavailable/schema incomplete, timeout, invalid binding, and upstream TCP failure.
- Require three consecutive failed probe rounds before declaring an outage. A single timeout is not enough.
- Apply a 30-minute cooldown to prevent repeated recovery loops.
- Never delete/recreate a Worker, D1 database, KV namespace, hostname, subscription or user record as a routine repair.
- Recovery order after the account is restored: validate credentials and resource IDs; run tests and Wrangler dry-run; verify existing D1/KV bindings; deploy the same Worker script in place; restore secrets; verify root, live, D1/schema, capacity, subscription lookup and real VLESS echo/metering.
- If the account is suspended, only read-only diagnostics and repository-side code/test work are allowed. A deployment attempt is not a repair and must not be retried in a tight loop.

## Current maintenance mode

Cloudflare deployment is intentionally paused. The scheduled engine health radar is read-only. The automatic recovery deployment workflow is disabled until the account is active and a deliberate recovery window is approved.

## Operational invariants

- Preserve the existing D1 IDs and all user/subscription rows.
- Keep the panel D1 separate from the engine D1.
- Keep secrets in GitHub/Cloudflare secret stores; never commit them or request them in chat.
- Keep route probes bounded by node count, concurrency, timeout and payload size.
- Do not increase relay concurrency or queue limits without load tests.
- A green HTTP health endpoint alone does not prove a working VLESS tunnel; require real handshake, TCP echo and exact usage-metering tests.
