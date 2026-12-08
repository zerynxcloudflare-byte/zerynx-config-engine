import test from "node:test";
import assert from "node:assert/strict";
import { parseVlessRequest, isAllowedVlessDestination } from "../src/vless-protocol.ts";
function makeRequest({host="example.com",port=443,command=1,addressType=2,payload=[1,2,3]}={}) {
 const uuid="123e4567-e89b-12d3-a456-426614174000";
 const uuidBytes=uuid.replaceAll("-","").match(/.{2}/g).map(x=>parseInt(x,16));
 const hostBytes=addressType===2?[...new TextEncoder().encode(host)]:addressType===1?host.split(".").map(Number):[];
 const address=addressType===2?[hostBytes.length,...hostBytes]:hostBytes;
 return new Uint8Array([0,...uuidBytes,0,command,port>>8,port&255,addressType,...address,...payload]);
}
test("parses VLESS TCP domain and preserves payload",()=>{const p=parseVlessRequest(makeRequest());assert.equal(p.version,0);assert.equal(p.uuid,"123e4567-e89b-12d3-a456-426614174000");assert.equal(p.hostname,"example.com");assert.equal(p.port,443);assert.deepEqual([...p.payload],[1,2,3]);});
test("parses IPv4 destination",()=>{assert.equal(parseVlessRequest(makeRequest({host:"93.184.216.34",addressType:1,payload:[]})).hostname,"93.184.216.34");});
test("rejects unsupported commands",()=>{assert.throws(()=>parseVlessRequest(makeRequest({command:2})),/VLESS_TCP_ONLY/);});
test("rejects malformed headers",()=>{assert.throws(()=>parseVlessRequest(new Uint8Array([0,1,2])),/VLESS_HEADER_TOO_SHORT/);});
test("blocks private destinations and disallowed ports",()=>{assert.equal(isAllowedVlessDestination("127.0.0.1",443),false);assert.equal(isAllowedVlessDestination("192.168.1.1",443),false);assert.equal(isAllowedVlessDestination("example.com",25),false);assert.equal(isAllowedVlessDestination("example.com",443),true);});