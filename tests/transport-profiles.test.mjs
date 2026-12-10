import test from "node:test";
import assert from "node:assert/strict";
import { TRANSPORT_PROFILES, getTransportProfile } from "../src/transport-profiles.ts";

test("generator exposes eight named transport profiles", () => {
  assert.equal(TRANSPORT_PROFILES.length, 8);
  assert.equal(new Set(TRANSPORT_PROFILES.map((profile) => profile.id)).size, 8);
});

test("each transport profile has bounded and valid timeout and buffer settings", () => {
  for (const profile of TRANSPORT_PROFILES) {
    assert.ok(profile.handshakeTimeoutMs >= 3000 && profile.handshakeTimeoutMs <= 30000);
    assert.ok(profile.connectTimeoutMs >= 2500 && profile.connectTimeoutMs <= 15000);
    assert.ok(profile.clientBufferHighWaterBytes >= 65536 && profile.clientBufferHighWaterBytes <= 1048576);
    assert.ok(profile.maxFrameBytes >= 65536 && profile.maxFrameBytes <= 4194304);
  }
});

test("old numeric subscription links remain backward compatible", () => {
  assert.equal(getTransportProfile("1").id, "balanced");
  assert.equal(getTransportProfile("3").id, "stable");
  assert.equal(getTransportProfile("8").id, "fallback");
});

test("unknown profile safely falls back to balanced", () => {
  assert.equal(getTransportProfile("unknown-profile").id, "balanced");
  assert.equal(getTransportProfile(null).id, "balanced");
});
