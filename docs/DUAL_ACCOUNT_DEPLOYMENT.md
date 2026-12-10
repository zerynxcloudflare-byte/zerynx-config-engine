# Dual-account GitHub and Cloudflare deployment

## Source and mirror

- Canonical engine source and Cloudflare deployment controller: `zerynxcloudflare-byte/zerynx-config-engine`.
- Exact mirror: `ZerynxIT/zerynx-config-engine`.
- Public website remains in `ZerynxIT/ZerynxIT.github.io`.
- Existing VPN panel source remains in `ZerynxIT/ZERYNX-VPN`; no extra generated-output repository is created.

The dedicated `mirror-primary.yml` workflow mirrors the complete `main` branch to the primary account on every push, including documentation and workflow changes, using a force-with-lease update. This is intentional: the primary repository is a mirror, not a second independent development line. Make engine changes in the operator repository.

## Required repository settings in the operator repository

In `zerynxcloudflare-byte/zerynx-config-engine` → Settings → Secrets and variables → Actions:

| Name | Type | Purpose |
|---|---|---|
| `PRIMARY_GITHUB_TOKEN` | Secret | Fine-grained token owned by ZERYNXIT; Contents read/write on `ZerynxIT/zerynx-config-engine` and Contents read on private `ZERYNXIT/ZERYNX-VPN`. |
| `CF_API_TOKEN` | Secret | Cloudflare API token created by an active member of the intended Cloudflare account. |
| `CF_ACCOUNT_ID` | Variable | Active Cloudflare account ID. |
| `WORKER_ADMIN_API_TOKEN` | Secret | Engine admin endpoint token. |
| `WORKER_USAGE_INGEST_TOKEN` | Secret | Optional trusted usage-ingest token. |
| `CONFIG_ENGINE_ADMIN_TOKEN` | Secret | Must exactly match `WORKER_ADMIN_API_TOKEN` for panel telemetry. |

The primary GitHub token is never written to source files or printed. Do not use a Cloudflare Global API Key.

## Workflows

- `mirror-primary.yml`: mirrors the complete engine repository to the primary GitHub account on every push.
- `deploy.yml`: provisions/migrates/tests/deploys the Config Engine. The Cloudflare deploy job is guarded so it runs only in the operator repository.
- `deploy-vpn-panel.yml`: checks the private panel source every six hours and deploys only when its source revision changes; manual dispatch forces a deployment. It deploys the existing `zerynx-vpn` and `zerynx-control-hub` Worker names, reuses the panel D1, and saves URLs only after live/D1 checks pass.
- Recovery and post-recovery workflows are also guarded to run only from the operator repository.
- The panel repository's old Cloudflare deploy and recovery jobs are disabled. Its quality workflow remains available.

## Important credential boundary

Cloudflare error 9109 / “User was deactivated” is an account authorization failure, not a source-code defect. The deployment scripts deliberately stop immediately on this response rather than retrying and adding load. Replace `CF_API_TOKEN` with a token created by an active member of the intended Cloudflare account. Rate-limit responses such as 10429 receive bounded exponential/backoff retries.

## Safety

No production D1 or KV resource is deleted. Panel deployment is serialized with engine deployment in this repository. A successful GitHub workflow is not considered a release until the production health, D1, and configured end-to-end checks pass.
