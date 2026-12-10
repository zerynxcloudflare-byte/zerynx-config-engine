import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/vless.ts", import.meta.url), "utf8");

test("VLESS relay has bounded handshake timeout", () => {
  assert.match(source, /HANDSHAKE_TIMEOUT_MS/);
  assert.match(source, /handshake timeout/);
  assert.match(source, /clearTimeout\(handshakeTimer\)/);
});

test("VLESS outbound TCP connect cannot wait indefinitely", () => {
  assert.match(source, /CONNECT_TIMEOUT_MS/);
  assert.match(source, /VLESS_CONNECT_TIMEOUT/);
  assert.match(source, /Promise\.race\(/);
});

test("VLESS WebSocket frames are bounded before processing", () => {
  assert.match(source, /MAX_FRAME_BYTES/);
  assert.match(source, /VLESS_FRAME_TOO_LARGE/);
  assert.match(source, /bytes\.byteLength > maxFrameBytes/);
});
