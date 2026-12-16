import test from "node:test";
import assert from "node:assert/strict";
import { buildTransportConfigs, validateTransportConfig } from "../src/config-generator.ts";
import { TRANSPORT_PROFILES } from "../src/transport-profiles.ts";

const uuid = "9d2c7f70-5d7a-4e7a-9e77-4d8c1f2a3b4c";
const host = "zerynx-vless-prod.example.workers.dev";

test("builds eight unique VLESS WebSocket TLS profiles with validated worker routes", () => {
  const configs = buildTransportConfigs(uuid, host, TRANSPORT_PROFILES);
  assert.equal(configs.length, 8);
  assert.equal(new Set(configs.map((item) => item.uri)).size, 8);
  const paths = configs.map((item) => new URL(new URL(item.uri).searchParams.get("path") || "", "https://" + host).pathname);
  assert.equal(new Set(paths).size, 8, "all eight profiles must have different URL paths");
  for (const item of configs) {
    assert.equal(validateTransportConfig(item.uri, uuid, host, item.profile_id), true);
    const parsed = new URL(item.uri);
    assert.equal(parsed.searchParams.get("security"), "tls");
    assert.equal(parsed.searchParams.get("type"), "ws");
    assert.equal(parsed.searchParams.get("sni"), host);
    assert.equal(parsed.searchParams.get("fp"), "chrome");
    assert.equal(parsed.searchParams.get("alpn"), "http/1.1");
  }
});

test("rejects malformed UUIDs, host injection and duplicate profile identifiers", () => {
  assert.throws(() => buildTransportConfigs("not-a-uuid", host, TRANSPORT_PROFILES), /UUID/);
  assert.throws(() => buildTransportConfigs(uuid, "evil.example/path", TRANSPORT_PROFILES), /HOST/);
  assert.throws(() => buildTransportConfigs(uuid, "user@evil.example", TRANSPORT_PROFILES), /HOST/);
  assert.throws(() => buildTransportConfigs(uuid, host, [TRANSPORT_PROFILES[0], TRANSPORT_PROFILES[0]]), /PROFILE/);
});

test("rejects a config whose host, transport or profile path was altered", () => {
  const [config] = buildTransportConfigs(uuid, host, TRANSPORT_PROFILES);
  const tampered = config.uri.replace("security=tls", "security=none");
  assert.throws(() => validateTransportConfig(tampered, uuid, host, config.profile_id), /HEADER/);
  const badPath = config.uri.replace("%2Fapi%2Fv1%2Fconnect%2F", "%2Fwrong%2F");
  assert.throws(() => validateTransportConfig(badPath, uuid, host, config.profile_id), /PATH/);
});
