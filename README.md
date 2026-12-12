# ZERYNX Config Engine

Independent Cloudflare Worker API for the ZERYNX public Config Center.

This repository contains the Worker control plane, D1 schema, KV namespaces, node radar, subscription metadata and usage accounting. It includes a VLESS-over-WebSocket/TLS TCP relay and a server-side configuration issuer. It does not claim general UDP/QUIC support, a dedicated country exit, or a separately provisioned VPN node where none is configured.

## Deployment automation

The GitHub Actions workflow provisions resources idempotently, applies D1 migrations, deploys the Worker and then synchronizes optional runtime secrets. The workflow does not commit generated IDs or secret values back into the repository.

### One-time GitHub setup

In **Settings → Secrets and variables → Actions**, add:

| Name | Type | Purpose |
|---|---|---|
| `CF_API_TOKEN` | Repository secret | Cloudflare API token used only by the deployment workflow |
| `CF_ACCOUNT_ID` | Repository variable | Cloudflare account ID |
| `WORKER_ADMIN_API_TOKEN` | Repository secret | Optional Worker admin API token |
| `WORKER_USAGE_INGEST_TOKEN` | Repository secret | Optional node telemetry ingestion token |

The Cloudflare token needs only the account-level permissions required to create D1 databases, create KV namespaces, and deploy Workers: D1 Edit, Workers KV Storage Edit, Workers Scripts Edit, plus the account read permission required by Wrangler. Do not use the global Cloudflare API key.

After these one-time values are configured, pushing to `main` or manually running **Actions → ZERYNX Config Engine — Provision, Check & Deploy → Run workflow** will:

1. Check TypeScript and run the repository tests.
2. Find or create the D1 database `zerynx-config-engine`.
3. Find or create KV namespaces `zerynx-config-engine-rate-limit` and `zerynx-config-engine-state`.
4. Generate a temporary `wrangler.toml` with the returned resource IDs and the Worker name `zerynx-config-engine`.
5. Apply all pending D1 migrations.
6. Deploy the Worker.
7. Apply the optional Worker secrets without printing their values.

If the Cloudflare API token or account ID is missing, the workflow stops before provisioning and reports which setting is missing. Resource creation is idempotent: reruns reuse resources with the expected names.

## Protocol and destination security

The VLESS TCP relay validates destination ports and rejects malformed hostnames, private/reserved IPv4 ranges, non-global IPv6 ranges, IPv4-mapped IPv6 destinations that resolve to non-public IPv4, and special-purpose transition ranges before opening an outbound socket. Regression tests cover these cases. The relay is TCP over WebSocket/TLS; it does not claim general UDP/QUIC support.

## Architecture

```text
https://zerynxit.github.io
        |
        | HTTPS /api/v1/*
        v
Cloudflare Worker: zerynx-config-engine
        |
        +---- D1: subscriptions, nodes, usage events, audit
        |
        +---- KV: soft abuse throttling and state namespace
        |
        +---- scheduled radar (every 5 minutes)
        |
        +---- authenticated byte accounting <---- future relay session meter
        |
        +---- future Cloudflare-native protocol relay / data plane (not connected yet)
```

## Current API

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Basic Worker response |
| GET | `/api/v1/health` | Worker and D1 health |
| GET | `/api/v1/radar` | Read cached node health results |
| GET | `/api/v1/capacity` | Read DE/GB plan capacity and active account counts |
| GET | `/api/v1/admin/overview` | Authenticated aggregate subscription, recent usage, node and profile telemetry (requires `ADMIN_API_TOKEN`) |
| POST | `/api/v1/admin/nodes` | Authenticated node create/update/disable |
| GET | `/api/v1/subscriptions/{token}` | Subscription state, expiry and usage |
| POST | `/api/v1/usage/report` | Authenticated node usage event |
| POST | `/api/v1/configs/create` | Rate-limited; deliberately fails closed until the Cloudflare-native data plane and issuer are connected |

All API routes are versioned under `/api/v1`. The public website is the only allowed browser origin by default.

## Radar and 1101 resilience

- Radar probes run on a five-minute Cloudflare Cron Trigger, not on every visitor request.
- Checks are capped at 40 nodes, run in batches of five, and have a three-second timeout.
- Node health probes require HTTPS and an explicit `NODE_HOST_ALLOWLIST`; a node cannot make the Worker fetch arbitrary internet or private-network URLs.
- Public radar reads stored results and cannot trigger probes.
- Request handling has a final exception boundary and database/network errors are caught locally.
- JSON request bodies are size-limited; SQL values are parameterized; redirects are rejected for node health probes.
- Observability is enabled with sampling to limit log volume.

These controls reduce common application-level causes of Error 1101 (uncaught exceptions). They cannot guarantee that Cloudflare runtime, account-level configuration, resource limits or external services will never fail. Error 1102 is a separate resource-limit condition.

## Usage accounting and expiry

- Usage must be measured from the authoritative Cloudflare data-plane upload/download byte counters—not from Worker request sizes or generated config text.
- Each usage report must have a unique `event_id`; D1 uniqueness prevents duplicate events from being counted twice.
- D1 triggers update the subscription byte counter in the same database transaction as an accepted usage event.
- Subscription responses include used bytes, quota, remaining bytes, percentage and seconds remaining.
- Expiry is calculated server-side from UTC timestamps.
- Accurate usage requires the authenticated data-plane meter to be connected. Until it is connected, the system must report no measured traffic rather than invent a number.

The KV limiter is an abuse-control layer, not a mathematically strict global quota: KV is eventually consistent. Strict per-user or per-IP enforcement at high concurrency should be moved to a Durable Object or Cloudflare Rate Limiting rule before opening high-volume public creation.

## Runtime secrets

- `ADMIN_API_TOKEN` protects node administration.
- `USAGE_INGEST_TOKEN` protects node usage ingestion.

Set them as GitHub repository secrets `WORKER_ADMIN_API_TOKEN` and `WORKER_USAGE_INGEST_TOKEN`; the workflow passes them to Wrangler after deployment. Their values are never stored in source files or printed in logs. Rotate them by updating the GitHub secrets and rerunning deployment.

## Local development

```bash
npm install
npm run db:local
npm run dev
```

Local development uses `wrangler.toml`; production deployment uses the generated configuration created by `scripts/provision-cloudflare.mjs`.

## Important production boundary

The Worker implements a VLESS WebSocket/TLS TCP relay and issues profile-specific client URIs for that relay. Each URI is structurally validated before it is persisted. This is not a promise of UDP/QUIC support, a dedicated geographic exit, or universally low latency: egress location follows the actual Cloudflare runtime path, and end-to-end availability still depends on the deployed Worker, D1 bindings, runtime limits and client network.

The standalone Persian ZERYNX-VPN panel is copied into this repository under `embedded/vpn-panel/` and mounted at `/panel`. It shares this Worker and D1 binding while keeping its own `zx_*` tables. Site-only adapters live in this repository; the independent panel repository is not fetched at build time or runtime. Set the Worker secret `PANEL_BOOTSTRAP_PASSWORD` (minimum 8 characters) before using `/panel`; site Control Hub integration uses the existing `ADMIN_API_TOKEN` secret. The database enforces a maximum of 25 active subscriptions per country, fixed quotas (DE 100 GiB, GB 50 GiB), seven-day validity, and no more than eight profiles per subscription. The public capacity endpoint reports plan availability but does not enable issuance.


## Dedicated configuration probe Worker

A separate, non-deploying probe Worker is defined by `wrangler.probe.toml` and implemented in `src/config-probe.ts`. Configure `ENGINE_BASE_URL` and set the `PROBE_TOKEN` Worker secret before use. `POST /probe` accepts a subscription token and verifies the live engine health endpoint, active subscription feed, VLESS URI headers, TLS/SNI/Host alignment, Chrome fingerprint, HTTP/1.1 ALPN, supported profile path, uniqueness and profile count. It never accepts a caller-supplied target URL. After structural validation, it opens a bounded outbound WebSocket to the engine and sends a minimal VLESS TCP `HEAD` request to the fixed public test target `example.com:80`. It reports a tunnel pass only after receiving an HTTP status line. This small probe request is counted as subscription traffic; it never accepts a caller-supplied destination.

## Runtime verification

Production deployment is gated by independent Worker startup, D1 binding, subscription lifecycle, and VLESS WebSocket/TCP echo checks. A configuration is considered usable only after the deployed Worker completes the end-to-end tunnel test and confirms byte accounting. Production checks validate the actual API and D1 health before any tunnel is considered ready. Release is gated by route verification, API and D1 health, temporary subscription creation, subscription-link retrieval, VLESS WebSocket handshake, raw TCP echo, and exact usage metering, with opt-in request tracing and Cloudflare error-code capture and request tracing for failures, with production health, subscription creation, CORS, VLESS TCP echo and byte metering tested on the same Worker endpoint used by the website, with control-plane startup isolated from VLESS.


## پنل مدیریتی ZERYNX

پس از تنظیم secret با نام `ADMIN_API_TOKEN` روی Worker، داشبورد مدیریتی از مسیر `/admin` در دسترس است. توکن در فرم اتصال وارد می‌شود و فقط در حافظه همان صفحه می‌ماند؛ در URL یا Local Storage ذخیره نمی‌شود.

APIهای مدیریتی احراز هویت‌شده:
- `GET /api/v1/admin/overview`: آمار کلی اشتراک‌ها، مصرف ثبت‌شده، پروفایل‌ها و گره‌ها.
- `GET /api/v1/admin/subscriptions?limit=50&status=active&q=...`: فهرست محدود و قابل جست‌وجوی اشتراک‌ها.
- `POST /api/v1/admin/subscriptions/{id}/revoke`: لغو دسترسی و حذف اعتبارنامه‌ها و پروفایل‌های همان اشتراک.
- `GET /api/v1/admin/nodes`: وضعیت گره‌های ثبت‌شده.
- `GET /api/v1/admin/events?limit=50`: رویدادهای واقعی ممیزی ثبت‌شده در D1.
- `POST /api/v1/admin/nodes`: ثبت یا به‌روزرسانی گره.

لغو اشتراک برگشت‌پذیر نیست؛ رکورد اصلی برای ممیزی باقی می‌ماند، اما پروفایل و اعتبارنامه قابل استفاده آن حذف می‌شوند. «فعال در ۵ دقیقه اخیر» بر اساس گزارش مصرف است و اتصال زنده محسوب نمی‌شود.
