import test from "node:test";
import assert from "node:assert/strict";
import { adminDashboard } from "../src/admin-dashboard.ts";

test("admin dashboard is a no-store Persian command center with same-origin API access", async () => {
  const response = adminDashboard();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy") || "", /connect-src 'self'/);
  const html = await response.text();
  for (const text of ["مرکز فرماندهی زرینیکس", "مدیریت اشتراک‌های سایت", "گره‌ها و رادار", "ADMIN_API_TOKEN", "/api/v1/admin/subscriptions", "/api/v1/admin/events"]) {
    assert.ok(html.includes(text), "missing dashboard content: " + text);
  }
  assert.doesNotMatch(html, /localStorage|sessionStorage/);
  assert.match(html, /authorization:'Bearer '\+token/);
});
