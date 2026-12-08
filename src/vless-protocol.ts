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
 const ports=new Set([80,443,2052,2082,2083,2086,2095,2096,8080,8081,8443,8888,5222,5223,5228,10000,4242,4243]);if(!ports.has(port))return false;
 const h=hostname.toLowerCase().replace(/^\[|\]$/g,"");
 if(!h||h==="localhost"||h.endsWith(".localhost")||h.endsWith(".local")||h.endsWith(".internal"))return false;
 const p=h.split(".");
 if(p.length===4&&p.every(x=>/^\d{1,3}$/.test(x)&&Number(x)<=255)){const [a,b]=p.map(Number);if(a===0||a===10||a===127||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127)||a>=224)return false;}
 if(h.includes(":")){if(h==="::"||h==="::1"||h.startsWith("fc")||h.startsWith("fd")||h.startsWith("fe8")||h.startsWith("fe9")||h.startsWith("fea")||h.startsWith("feb")||h.startsWith("ff")||h.startsWith("::ffff:"))return false;}
 else if(!h.includes("."))return false;
 return true;
}