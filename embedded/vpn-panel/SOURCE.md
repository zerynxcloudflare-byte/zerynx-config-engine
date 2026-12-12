# Embedded ZERYNX-VPN source

Copied from `ZerynxIT/ZERYNX-VPN` release branch commit `de0f563a212c181b4b06bcdca8f995c749e3d652`.

The panel source is vendored in this repository. There is no runtime or build-time checkout of the independent repository. The independent panel continues to be maintained separately.

Mounted routes:
- `/panel` — embedded Persian panel UI.
- `/panel/api/*` — embedded panel API and local account management.
- `/panel/sub/*` — embedded panel subscription feeds.
- `/panel/vless` — embedded panel's VLESS WebSocket relay.

The embedded copy shares the engine's D1 binding but uses its own `zx_*` tables. Site Control Hub reads the engine's local `/api/v1/*` endpoints and uses `ADMIN_API_TOKEN`; it does not depend on `CONFIG_ENGINE_ADMIN_TOKEN`.

Set Worker secret `PANEL_BOOTSTRAP_PASSWORD` to a unique password of at least 8 characters before using the embedded panel. The embedded panel intentionally rejects the public `admin/admin` bootstrap credential. After first login, the panel forces a password change.

The standalone repo remains the source of shared panel features. Copy updated panel modules into this folder when promoting a new standalone release; keep site-only adapters and the `/panel` route mount in this repository.
