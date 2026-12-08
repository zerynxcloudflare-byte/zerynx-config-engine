CREATE TABLE IF NOT EXISTS client_credentials (
 id TEXT PRIMARY KEY,
 subscription_id TEXT NOT NULL UNIQUE,
 uuid_hash TEXT NOT NULL UNIQUE,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_client_credentials_subscription ON client_credentials(subscription_id);