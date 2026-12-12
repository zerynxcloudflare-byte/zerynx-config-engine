export interface VlessRequest { version:number; uuid:string; hostname:string; port:number; payload:Uint8Array; }
function uuidFromBytes(b:Uint8Array):string { const h=[...b].map(x=>x.toString(16).padStart(2,"0")).join(""); return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20,32)].join("-"); }
function ipv6FromBytes(b:Uint8Array):string { const g:string[]=[]; for(let i=0;i<16;i+=2)g.push(((b[i]<<8)|b[i+1]).toString(16)); return g.join(":"); }
export function parseVlessRequest(input:Uint8Array):VlessRequest {
 if(input.byteLength<24)throw new Error("VLESS_HEADER_TOO_SHORT");
 const version=input[0];if(version!==0)throw new Error("VLESS_VERSION_UNSUPPORTED");
 const uuid=uuidFromBytes(input.subarray(1,17));const addonLength=input[17];let offset=18+addonLength;
 if(input.byteLength<offset+4)throw new Error("VLESS_HEADER_INCOMPLETE");
 const command=input[offset++];if(command!==1)throw new Error("VLESS_TCP_ONLY");
 const port=(input[offset++]<<8)|input[offset++];if(port<1||port>65535)throw new Error("VLESS_INVALID_PORT");
 const type=input[offset++];let hostname="";
 if(type===1){if(input.byteLength<offset+4)throw new Error("VLESS_IPV4_INCOMPLETE");hostname=[...input.subarray(offset,offset+4)].join(".");offset+=4;}
 else if(type===2){if(input.byteLength<offset+1)throw new Error("VLESS_DOMAIN_INCOMPLETE");const n=input[offset++];if(!n||input.byteLength<offset+n)throw new Error("VLESS_DOMAIN_INCOMPLETE");hostname=new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(input.subarray(offset,offset+n));offset+=n;}
 else if(type===3){if(input.byteLength<offset+16)throw new Error("VLESS_IPV6_INCOMPLETE");hostname=ipv6FromBytes(input.subarray(offset,offset+16));offset+=16;}
 else throw new Error("VLESS_ADDRESS_TYPE_UNSUPPORTED");
 hostname=hostname.trim().replace(/^\[|\]$/g,"").toLowerCase();
 if(!hostname||hostname.length>253||/[\s/?#@]/.test(hostname))throw new Error("VLESS_INVALID_HOST");
 return {version,uuid,hostname,port,payload:input.subarray(offset)};
}
export function isAllowedVlessDestination(hostname:string,port:number):boolean {
 const ports=new Set([80,443,2052,2082,2083,2086,2095,2096,8080,8081,8443,8888,5222,5223,5228,10000,4242,4243]);
 if(!Number.isInteger(port)||!ports.has(port))return false;
 const h=String(hostname||"").trim().toLowerCase().replace(/^\\[|\\]$/g,"");
 if(!h||h.length>253||/[\\s/?#@]/.test(h))return false;
 if(h.includes(":")){
  const groups=h.split(":");
  if(groups.length!==8||groups.some(group=>!/^[0-9a-f]{1,4}$/.test(group)))return false;
  const n=groups.map(group=>parseInt(group,16));
  if(n.every(x=>x===0)||(n.slice(0,7).every(x=>x===0)&&n[7]===1))return false;
  if((n[0]&0xfe00)===0xfc00||(n[0]&0xffc0)===0xfe80||(n[0]&0xffc0)===0xfec0||(n[0]&0xff00)===0xff00)return false;
  if(n.slice(0,6).every(x=>x===0))return false;
  if(n[0]===0x2001&&(n[1]&0xfe00)===0)return false;
  if(n[0]===0x2002)return false;
  if(n[0]===0x3fff&&(n[1]&0xf000)===0)return false;
  if(n[0]===0x0064&&n[1]===0xff9b&&n.slice(2,6).every(x=>x===0)){
   const mapped=[n[6]>>>8,n[6]&255,n[7]>>>8,n[7]&255];
   return isAllowedVlessDestination(mapped.join("."),port);
  }
  if(n.slice(0,5).every(x=>x===0)&&n[5]===0xffff){
   const mapped=[n[6]>>>8,n[6]&255,n[7]>>>8,n[7]&255];
   return isAllowedVlessDestination(mapped.join("."),port);
  }
  return (n[0]&0xe000)===0x2000;
 }
 const parts=h.split(".");
 if(parts.length===4&&parts.every(x=>/^\\d{1,3}$/.test(x))){
  if(parts.some(x=>Number(x)>255||String(Number(x))!==x))return false;
  const [a,b,c]=parts.map(Number);
  return !(a===0||a===10||a===127||a>=224||
   (a===100&&b>=64&&b<=127)||(a===169&&b===254)||
   (a===172&&b>=16&&b<=31)||(a===192&&(b===0||b===168))||
   (a===192&&b===31&&c===196)||(a===192&&b===52&&c===193)||
   (a===192&&b===88&&c===99)||(a===192&&b===175&&c===48)||
   (a===198&&(b===18||b===19||(b===51&&c===100)))||
   (a===203&&b===0&&c===113));
 }
 if(h.endsWith(".")||h.includes(".."))return false;
 if(["localhost","local","internal","test","invalid","example"].some(s=>h===s||h.endsWith("."+s)))return false;
 const labels=h.split(".");
 return labels.length>=2&&labels.every(label=>label.length>0&&label.length<=63&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}
