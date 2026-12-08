import { connect } from "cloudflare:sockets";
import { isAllowedVlessDestination, parseVlessRequest } from "./vless-protocol";
interface VlessEnv { DB?: D1Database; }
type UsageState={subscriptionId:string;quotaBytes:number|null;usedBytes:number;expiresAt:string;};
async function sha256(value:string):Promise<string>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("");}
async function eventBytes(data:unknown):Promise<Uint8Array>{if(data instanceof ArrayBuffer)return new Uint8Array(data);if(ArrayBuffer.isView(data))return new Uint8Array(data.buffer,data.byteOffset,data.byteLength);if(typeof Blob!=="undefined"&&data instanceof Blob)return new Uint8Array(await data.arrayBuffer());throw new Error("VLESS_BINARY_FRAMES_REQUIRED");}
export async function handleVlessWebSocket(request:Request,env:VlessEnv):Promise<Response>{
 if(!env.DB)return new Response("Service unavailable",{status:503});
 if(request.headers.get("Upgrade")?.toLowerCase()!=="websocket")return new Response("WebSocket upgrade required",{status:426,headers:{Upgrade:"websocket"}});
 const pair=new WebSocketPair();const client=pair[0];const server=pair[1];server.binaryType="arraybuffer";server.accept({allowHalfOpen:true});
 let upstream:ReturnType<typeof connect>|undefined;let writer:WritableStreamDefaultWriter<Uint8Array>|undefined;let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
 let usage:UsageState|undefined;let initialized=false;let closed=false;let stage="websocket_setup";let uploaded=0;let downloaded=0;let reservedBytes=0;let committedUpload=0;let committedDownload=0;
 let writeQueue:Promise<void>=Promise.resolve();let flushQueue:Promise<void>=Promise.resolve();
 const reserveQuota=(requested:number):number=>{if(!usage||usage.quotaBytes===null)return requested;const remaining=Math.max(0,usage.quotaBytes-usage.usedBytes-reservedBytes);const allowed=Math.min(requested,remaining);reservedBytes+=allowed;return allowed;};
 const shutdown=async(code=1000,reason="closed"):Promise<void>=>{if(closed)return;closed=true;try{await upstream?.close();}catch{}try{if(server.readyState===WebSocket.OPEN||server.readyState===WebSocket.CONNECTING||server.readyState===WebSocket.CLOSING)server.close(code,reason.slice(0,100));}catch{}};
 const flushUsage=(force=false):Promise<void>=>{
  const run=async():Promise<void>=>{if(!usage||closed)return;const up=uploaded-committedUpload;const down=downloaded-committedDownload;if(up+down<=0||(!force&&up+down<4194304))return;
   try{
    const occurredAt=new Date().toISOString();
    await env.DB!.prepare("UPDATE subscriptions SET used_bytes = MIN(COALESCE(quota_bytes, 9223372036854775807), used_bytes + ?), last_usage_at = ?, updated_at = ? WHERE id = ?").bind(up+down,occurredAt,occurredAt,usage.subscriptionId).run();
    committedUpload+=up;committedDownload+=down;
    const latest=await env.DB!.prepare("SELECT status, expires_at, quota_bytes, used_bytes FROM subscriptions WHERE id = ? LIMIT 1").bind(usage.subscriptionId).first<Record<string,unknown>>();
    if(!latest||latest.status!=="active"||Date.parse(String(latest.expires_at))<=Date.now()||(latest.quota_bytes!==null&&Number(latest.used_bytes)>=Number(latest.quota_bytes)))await shutdown(4003,"subscription limit reached");
   }catch(error){console.error("ZERYNX_USAGE_METER_FAILURE",error instanceof Error?error.message:"unknown");await shutdown(1011,"usage meter unavailable");throw error;}
  };
  flushQueue=flushQueue.then(run,run);return flushQueue;
 };
 const startDownloadPump=async():Promise<void>=>{if(!upstream)return;reader=upstream.readable.getReader();try{while(!closed){const part=await reader.read();if(part.done)break;if(!part.value?.byteLength)continue;if(server.readyState!==WebSocket.OPEN)break;const allowed=reserveQuota(part.value.byteLength);if(allowed>0){server.send(part.value.subarray(0,allowed));downloaded+=allowed;}if(allowed<part.value.byteLength){stage="quota_exhausted_download";await flushUsage(true);await shutdown(4003,"quota exceeded");break;}await flushUsage(false);}}catch(error){if(!closed)console.error("ZERYNX_VLESS_DOWNLOAD_FAILURE",error instanceof Error?error.message:"unknown");}finally{try{reader?.releaseLock();}catch{}try{await flushUsage(true);}catch{}await shutdown();}};
 server.addEventListener("message",(event:MessageEvent)=>{writeQueue=writeQueue.then(async()=>{
  if(closed)return;const bytes=await eventBytes(event.data);
  if(!initialized){stage="parse_vless_header";const parsed=parseVlessRequest(bytes);if(!isAllowedVlessDestination(parsed.hostname,parsed.port))throw new Error("VLESS_DESTINATION_BLOCKED");
   stage="authenticate_subscription";const uuidHash=await sha256(parsed.uuid.toLowerCase());
   const row=await env.DB!.prepare("SELECT c.subscription_id,s.quota_bytes,s.used_bytes,s.expires_at FROM client_credentials c JOIN subscriptions s ON s.id=c.subscription_id WHERE c.uuid_hash=? AND s.status='active' AND s.expires_at>? AND (s.quota_bytes IS NULL OR s.used_bytes<s.quota_bytes) LIMIT 1").bind(uuidHash,new Date().toISOString()).first<Record<string,unknown>>();
   if(!row)throw new Error("VLESS_AUTH_OR_SUBSCRIPTION_INVALID");
   usage={subscriptionId:String(row.subscription_id),quotaBytes:row.quota_bytes===null?null:Number(row.quota_bytes),usedBytes:Number(row.used_bytes||0),expiresAt:String(row.expires_at)};
   stage="open_outbound_tcp";upstream=connect({hostname:parsed.hostname,port:parsed.port},{allowHalfOpen:true});await upstream.opened;stage="prepare_tcp_writer";writer=upstream.writable.getWriter();
   server.send(new Uint8Array([parsed.version,0]));initialized=true;
   if(parsed.payload.byteLength){stage="write_initial_tcp_payload";const allowed=reserveQuota(parsed.payload.byteLength);if(allowed>0){await writer.write(parsed.payload.subarray(0,allowed));uploaded+=allowed;}if(allowed<parsed.payload.byteLength){stage="quota_exhausted_upload";await flushUsage(true);await shutdown(4003,"quota exceeded");return;}}
   stage="start_tcp_download_pump";void startDownloadPump();await flushUsage(false);stage="active_tunnel";
  }else{if(!writer)throw new Error("VLESS_UPSTREAM_NOT_READY");const allowed=reserveQuota(bytes.byteLength);if(allowed>0){await writer.write(bytes.subarray(0,allowed));uploaded+=allowed;}if(allowed<bytes.byteLength){stage="quota_exhausted_upload";await flushUsage(true);await shutdown(4003,"quota exceeded");return;}await flushUsage(false);}
 }).catch(async error=>{console.error("ZERYNX_VLESS_SESSION_FAILURE",JSON.stringify({stage,message:error instanceof Error?error.message:String(error),stack:error instanceof Error?error.stack:undefined}));try{await flushUsage(true);}catch{}await shutdown(1008,"connection rejected");});});
 server.addEventListener("close",()=>{void flushUsage(true).catch(()=>undefined).finally(()=>shutdown());});
 server.addEventListener("error",()=>{void flushUsage(true).catch(()=>undefined).finally(()=>shutdown(1011,"websocket error"));});
 return new Response(null,{status:101,webSocket:client});
}