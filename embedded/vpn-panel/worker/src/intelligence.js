import { isPublicIPv4, normalizeCleanIPs, PORTS } from './engine.js';
export const RADAR_POOL_LIMIT = 156;
export const RADAR_TTL_SECONDS = 4 * 60 * 60;
const MAX_LATENCY_MS = 8000, allowedPorts = new Set(PORTS);
const CLOUDFLARE_CIDRS = [
  ["173.245.48.0",20],["103.21.244.0",22],["103.22.200.0",22],["103.31.4.0",22],
  ["141.101.64.0",18],["108.162.192.0",18],["190.93.240.0",20],["188.114.96.0",20],
  ["197.234.240.0",22],["198.41.128.0",17],["162.158.0.0",15],["104.16.0.0",13],
  ["104.24.0.0",14],["172.64.0.0",13],["131.0.72.0",22]
].map(([base,bits]) => {
  const octets=base.split(".").map(Number);
  const number=(((octets[0]*256+octets[1])*256+octets[2])*256+octets[3])>>>0;
  const mask=(0xffffffff << (32-bits))>>>0;
  return {network:number&mask,mask};
});
export function isCloudflareEdgeIPv4(value) {
  const parts=String(value||"").split(".");
  if(parts.length!==4||parts.some(part=>!/^\d{1,3}$/.test(part)||Number(part)>255))return false;
  const number=parts.reduce((n,part)=>n*256+Number(part),0)>>>0;
  return CLOUDFLARE_CIDRS.some(range=>(number&range.mask)===range.network);
}
export function normalizeRadarCandidates(input, timestamp = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(input)) return [];
  const seen = new Set(), out = [];
  for (const raw of input.slice(0, RADAR_POOL_LIMIT * 3)) {
    const ip = String(raw?.ip || '').trim(), port = Number(raw?.port);
    const latency = Number(raw?.latency_ms ?? raw?.latencyMs);
    const successes = Number(raw?.successes), attempts = Number(raw?.attempts);
    const healthy = raw?.healthy === true || raw?.ok === true, key = ip + ':' + port;
    if (!isCloudflareEdgeIPv4(ip) || !allowedPorts.has(port) || seen.has(key) || !healthy ||
        !Number.isFinite(latency) || latency < 1 || latency > MAX_LATENCY_MS ||
        attempts !== 3 || !Number.isInteger(successes) || successes < 2 || successes > attempts) continue;
    seen.add(key);
    const stability = successes / attempts;
    const score = Math.round((stability * 700 + Math.max(0, 300 - latency * 2) + (port === 443 ? 5 : 0)) * 100) / 100;
    out.push({ ip, port, latency_ms: Math.round(latency), successes, attempts, score,
      checked_at: timestamp, expires_at: timestamp + RADAR_TTL_SECONDS, source: 'github-actions' });
  }
  return out.sort((a,b) => b.score-a.score || a.latency_ms-b.latency_ms).slice(0,RADAR_POOL_LIMIT);
}
export function rankRouteCandidates(rows, limit = RADAR_POOL_LIMIT, timestamp = Math.floor(Date.now()/1000), profile = 'balanced') {
  const cap = Math.max(0,Math.min(RADAR_POOL_LIMIT,Math.floor(Number(limit)||0))),seen=new Set();
  return (Array.isArray(rows)?rows:[]).filter(row=>{
    const ip=String(row?.ip||'').trim(),port=Number(row?.port??443),lat=Number(row?.latency_ms);
    const checked=Number(row?.checked_at),expires=Number(row?.expires_at);
    const successes=Number(row?.successes??2),attempts=Number(row?.attempts??3),key=ip+':'+port;
    if(!isCloudflareEdgeIPv4(ip)||!allowedPorts.has(port)||seen.has(key)||!Number.isFinite(lat)||lat<1||lat>MAX_LATENCY_MS||
      !Number.isFinite(checked)||!Number.isFinite(expires)||expires<=timestamp||checked>timestamp+60||
      timestamp-checked>RADAR_TTL_SECONDS||!Number.isInteger(successes)||!Number.isInteger(attempts)||
      attempts<1||successes<1||successes>attempts)return false;
    seen.add(key);return true;
  }).map(row=>{
    const latency=Number(row.latency_ms),age=Math.max(0,timestamp-Number(row.checked_at));
    const fresh=Math.max(0,1-age/RADAR_TTL_SECONDS),stability=Number(row.successes??2)/Number(row.attempts??3);
    const latencyQuality=Math.max(0,1-Math.min(latency,500)/500);
    const profileKey=String(profile||'balanced').trim().toLowerCase().replace(/_/g,'-');
    const weights=profileKey==='low-latency'?[0.72,0.18,0.10]:profileKey==='stable'?[0.20,0.65,0.15]:profileKey==='mobile'?[0.35,0.50,0.15]:profileKey==='weak-network'?[0.30,0.55,0.15]:[0.45,0.40,0.15];
    const score=Math.round((latencyQuality*1000*weights[0]+stability*1000*weights[1]+fresh*1000*weights[2]+(Number(row.port??443)===443?4:0))*100)/100;
    return {ip:row.ip,port:Number(row.port??443),latency_ms:Math.round(latency),
      successes:Number(row.successes??2),attempts:Number(row.attempts??3),stability_pct:Math.round(stability*100),
      score,
      checked_at:Number(row.checked_at),expires_at:Number(row.expires_at),source:String(row.source||'unknown')};
  }).sort((a,b)=>b.score-a.score||a.latency_ms-b.latency_ms).slice(0,cap);
}
export function summarizeRadar(rows,timestamp=Math.floor(Date.now()/1000)){
  const ranked=rankRouteCandidates(rows,RADAR_POOL_LIMIT,timestamp),lat=ranked.map(x=>x.latency_ms).sort((a,b)=>a-b);
  return {healthy:ranked.length,median_latency_ms:lat.length?lat[Math.floor(lat.length/2)]:null,
    best_latency_ms:lat[0]??null,expires_at:ranked.length?Math.min(...ranked.map(x=>x.expires_at)):null};
}
export function selectRouteCandidates(poolRows,configuredIps,discoveredIps=[],limit=186,profile='balanced'){
  const cap=Math.max(0,Math.min(186,Math.floor(Number(limit)||0)));if(!cap)return [];
  const pool=rankRouteCandidates(poolRows,RADAR_POOL_LIMIT,Math.floor(Date.now()/1000),profile).map(row=>({...row,verified:true}));
  const manual=normalizeCleanIPs(configuredIps,100).map(ip=>({ip,port:443,latency_ms:null,score:0,source:'manual',verified:false}));
  const discovered=normalizeCleanIPs(discoveredIps,16).map(ip=>({ip,port:443,latency_ms:null,score:0,source:'dns-discovery',verified:false}));
  const seen=new Set(),out=[];
  for(const row of [...pool,...manual,...discovered]){const key=row.ip+':'+row.port;if(seen.has(key))continue;seen.add(key);out.push(row);if(out.length>=cap)break;}
  return out;
}
export function selectRouteAddresses(poolIps,configuredIps,discoveredIps=[],limit=30){
  const cap=Math.max(0,Math.min(30,Math.floor(Number(limit)||0)));if(!cap)return [];
  const pool=normalizeCleanIPs(poolIps,64),manual=normalizeCleanIPs(configuredIps,64),discovered=normalizeCleanIPs(discoveredIps,64);
  return [...new Set([...pool.slice(0,20),...manual.slice(0,10),...pool.slice(20),...manual.slice(10),...discovered])].slice(0,cap);
}
