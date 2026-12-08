CREATE TABLE IF NOT EXISTS ip_issue_limits (owner_ip_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL, subscription_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ip_issue_limits_expires_at ON ip_issue_limits(expires_at);
