import test from "node:test";
import assert from "node:assert/strict";
import { normalizeEngineBase, validateConfigFeed, buildVlessProbePacket } from "../src/config-probe.ts";
import { parseVlessRequest } from "../src/vless-protocol.ts";

const uuid = "9d2c7f70-5d7a-4e7a-9e77-4d8c1f2a3b4c";
const host = "zerynx-vless-prod.example.workers.dev";
const makeUri = (profile) => {
  const inner = new URL("/api/v1/connect", "https://" + host);
  inner.searchParams.set("profile", profile);
  const params = new URLSearchParams({ encryption:"none", security:"tls", sni:host, fp:"chrome", alpn:"http/1.1", type:"ws", host, path:inner.pathname+inner.search });
  return "vless://"+uuid+"@"+host+":443?"+params.toString()+"#ZERYNX-"+profile;
};

test("probe validates a live-format feed containing unique supported VLESS profiles", () => {
  const encoded = btoa([makeUri("balanced"),makeUri("stable")].join("\n")+"\n");
  const report = validateConfigFeed(encoded,host);
  assert.equal(report.valid,true);
  assert.equal(report.count,2);
  assert.deepEqual(report.profiles.map(x=>x.profile_id),["balanced","stable"]);
});

test("probe rejects tampered host, profile path, duplicate profile and invalid base URL", () => {
  const good = makeUri("balanced");
  assert.throws(()=>validateConfigFeed(btoa(good.replace(host,"attacker.example")),host),/HEADER/);
  assert.throws(()=>validateConfigFeed(btoa(good.replace("%2Fapi%2Fv1%2Fconnect","%2Fadmin")),host),/PATH/);
  assert.throws(()=>validateConfigFeed(btoa(good+"\n"+good),host),/DUPLICATE/);
  assert.throws(()=>normalizeEngineBase("http://"+host),/ENGINE_BASE_URL/);
  assert.throws(()=>normalizeEngineBase("https://user@"+host),/ENGINE_BASE_URL/);
});

test("probe keeps older valid profiles usable and reports missing modern client hints", () => {
  const legacy = makeUri("balanced").replace("&fp=chrome", "").replace("&alpn=http%2F1.1", "");
  const report = validateConfigFeed(btoa(legacy), host);
  assert.equal(report.valid, true);
  assert.deepEqual(report.warnings, ["balanced:legacy_client_hints_missing"]);
});

test("probe constructs a valid bounded VLESS TCP request for its fixed test destination", () => {
  const packet = buildVlessProbePacket(uuid);
  const parsed = parseVlessRequest(packet);
  assert.equal(parsed.uuid, uuid);
  assert.equal(parsed.hostname, "example.com");
  assert.equal(parsed.port, 80);
  assert.ok(new TextDecoder().decode(parsed.payload).includes("Host: example.com"));
  const youtubePacket = parseVlessRequest(buildVlessProbePacket(uuid, "www.youtube.com"));
  assert.equal(youtubePacket.hostname, "www.youtube.com");
  assert.ok(new TextDecoder().decode(youtubePacket.payload).includes("Host: www.youtube.com"));
  const telegramPacket = parseVlessRequest(buildVlessProbePacket(uuid, "telegram.org"));
  assert.equal(telegramPacket.hostname, "telegram.org");
  assert.throws(() => buildVlessProbePacket("bad-uuid"), /UUID/);
  assert.throws(() => buildVlessProbePacket(uuid, "127.0.0.1"), /TARGET/);
  assert.throws(() => buildVlessProbePacket(uuid, "localhost"), /TARGET/);
});
