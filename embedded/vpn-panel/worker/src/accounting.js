/** D1-compatible atomic traffic accounting statements. */
export const RESERVE_SQL = `UPDATE zx_users SET used = used + ?, day_used = (CASE WHEN day = ? THEN day_used ELSE 0 END) + ?, day = ?, last_seen = ?
  WHERE id = ? AND enabled = 1 AND (expire = 0 OR expire > ?) AND (quota = 0 OR used + ? <= quota)
  AND (daily_quota = 0 OR (CASE WHEN day = ? THEN day_used ELSE 0 END) + ? <= daily_quota)
  RETURNING used, quota, day_used, daily_quota`;

export const REFUND_SQL = `UPDATE zx_users SET used = MAX(used - ?, 0), day_used = CASE WHEN day = ? THEN MAX(day_used - ?, 0) ELSE day_used END, last_seen = ? WHERE id = ?`;

export const DAILY_SQL = `INSERT INTO zx_daily (day,bytes) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET bytes = bytes + excluded.bytes`;

export const START_EXPIRY_SQL = 'UPDATE zx_users SET expire=? WHERE id=? AND expire=0 RETURNING expire';
export const expiryAtCreation = (days, startOnUse, timestamp) =>
  days > 0 && !startOnUse ? timestamp + days * 86400 : 0;


/** Atomic concurrent-IP admission. Distinct simultaneous IPs cannot race past the configured cap. */
export const IP_ADMIT_SQL = `INSERT INTO zx_ips (uid, ip, t)
  SELECT ?, ?, ?
  WHERE EXISTS (SELECT 1 FROM zx_users WHERE id = ? AND enabled = 1 AND (expire = 0 OR expire > ?))
    AND (EXISTS (SELECT 1 FROM zx_ips WHERE uid = ? AND ip = ?)
      OR (SELECT COUNT(*) FROM zx_ips WHERE uid = ? AND t > ? AND ip <> ?) < ?)
  ON CONFLICT(uid, ip) DO UPDATE SET t = excluded.t`;
