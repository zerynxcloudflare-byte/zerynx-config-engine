import test from "node:test";
import assert from "node:assert/strict";
import { isAllowedVlessDestination, parseVlessRequest } from "../src/vless-protocol.ts";

test("VLESS destination policy accepts valid public IPv4 and hostnames on supported ports",()=>{
 assert.equal(isAllowedVlessDestination("1.1.1.1",443),true);
 assert.equal(isAllowedVlessDestination("8.8.8.8",2053),true);
 assert.equal(isAllowedVlessDestination("example.com",443),true);
 assert.equal(isAllowedVlessDestination("api.example.co.uk",8443),true);
});
test("VLESS destination policy rejects private, loopback and special-use IPv4 ranges",()=>{
 for(const ip of ["0.0.0.0","10.0.0.1","127.0.0.1","169.254.1.1","172.16.0.1","192.168.1.1","100.64.0.1","192.0.0.8","198.18.0.1","198.51.100.1","203.0.113.1","224.0.0.1","240.0.0.1","001.1.1.1","256.1.1.1"])assert.equal(isAllowedVlessDestination(ip,443),false,ip);
});
test("VLESS destination policy rejects malformed and local hostnames",()=>{
 for(const host of ["localhost","node.local","db.internal","printer.test","bad..example.com","-bad.example.com","bad-.example.com","singlelabel","example.com.","bad host","user@example.com"])assert.equal(isAllowedVlessDestination(host,443),false,host);
});
test("VLESS destination policy rejects unsupported ports",()=>{
 for(const port of [0,22,25,53,80.5,65536,NaN])assert.equal(isAllowedVlessDestination("example.com",port),false,String(port));
});
test("VLESS destination policy validates expanded IPv6 and mapped IPv4",()=>{
 assert.equal(isAllowedVlessDestination("2606:4700:4700:0:0:0:0:1111",443),true);
 for(const ip of ["0:0:0:0:0:0:0:0","0:0:0:0:0:0:0:1","fc00:0:0:0:0:0:0:1","fe80:0:0:0:0:0:0:1","ff02:0:0:0:0:0:0:1","0:0:0:0:0:ffff:7f00:1","0:0:0:0:0:ffff:c0a8:101","2001:2:0:0:0:0:0:1","2002:0808:0808:0:0:0:0:1"])assert.equal(isAllowedVlessDestination(ip,443),false,ip);
 assert.equal(isAllowedVlessDestination("0:0:0:0:0:ffff:0808:0808",443),true);
});
test("VLESS parser preserves a valid domain and payload",()=>{
 const uuid=Uint8Array.from([0x9d,0x2c,0x7f,0x70,0x5d,0x7a,0x4e,0x7a,0x9e,0x77,0x4d,0x8c,0x1f,0x2a,0x3b,0x4c]);
 const host=new TextEncoder().encode("example.com"),payload=Uint8Array.from([1,2,3]);
 const header=Uint8Array.from([0,...uuid,0,1,1,187,2,host.length,...host,...payload]);
 const parsed=parseVlessRequest(header);
 assert.equal(parsed.hostname,"example.com");
 assert.equal(parsed.port,443);
 assert.deepEqual([...parsed.payload],[1,2,3]);
});
test("VLESS parser rejects non-TCP commands before opening a socket",()=>{
 const uuid=new Uint8Array(16);
 const header=Uint8Array.from([0,...uuid,0,2,1,187,2,11,...new TextEncoder().encode("example.com")]);
 assert.throws(()=>parseVlessRequest(header),/VLESS_TCP_ONLY/);
});
