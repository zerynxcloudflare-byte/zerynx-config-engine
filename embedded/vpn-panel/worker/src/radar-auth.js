export function extractBearerToken(header) {
  return String(header || '').replace(/^Bearer\s+/i, '').trim();
}
const ISSUER='https://token.actions.githubusercontent.com',AUDIENCE='zerynx-vpn-radar';
const REPOSITORY='ZerynxIT/ZERYNX-VPN';
const WORKFLOW='ZerynxIT/ZERYNX-VPN/.github/workflows/route-radar.yml@refs/heads/main';
let cache={keys:[],expires:0};
function decode(part){const s=part.replace(/-/g,'+').replace(/_/g,'/'),bin=atob(s+'='.repeat((4-s.length%4)%4));return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin,c=>c.charCodeAt(0))));}
async function jwks(){
 if(cache.expires>Date.now()&&cache.keys.length)return cache.keys;
 const r=await fetch(ISSUER+'/.well-known/jwks',{signal:AbortSignal.timeout(3500)});
 if(!r.ok)throw new Error('oidc_jwks_unavailable');
 const j=await r.json();if(!Array.isArray(j.keys))throw new Error('oidc_jwks_invalid');
 cache={keys:j.keys,expires:Date.now()+600000};return cache.keys;
}
export async function verifyGitHubOidc(token){
 const raw=String(token||'');if(raw.length>8192)throw new Error('oidc_token_malformed');
 const p=raw.split('.');if(p.length!==3||p.some(x=>!x))throw new Error('oidc_token_malformed');
 const h=decode(p[0]),c=decode(p[1]),t=Math.floor(Date.now()/1000);
 if(h.alg!=='RS256'||h.typ!=='JWT'||!h.kid)throw new Error('oidc_algorithm_rejected');
 const aud=Array.isArray(c.aud)?c.aud:[c.aud];
 const exp=Number(c.exp),iat=Number(c.iat),nbf=c.nbf===undefined?iat:Number(c.nbf);
 if(c.iss!==ISSUER||!aud.includes(AUDIENCE)||c.repository!==REPOSITORY||c.sub!=='repo:ZerynxIT/ZERYNX-VPN:ref:refs/heads/main'||c.ref!=='refs/heads/main'||
 c.workflow_ref!==WORKFLOW||!c.jti||!Number.isFinite(exp)||!Number.isFinite(iat)||!Number.isFinite(nbf)||exp<=t||exp<=iat||exp-iat>600||iat>t+60||t-iat>600||nbf>t+60)throw new Error('oidc_claims_rejected');
 const jwk=(await jwks()).find(k=>k.kid===h.kid&&k.kty==='RSA');if(!jwk){cache.expires=0;throw new Error('oidc_signing_key_missing');}
 const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
 const s=p[2].replace(/-/g,'+').replace(/_/g,'/'),sig=Uint8Array.from(atob(s+'='.repeat((4-s.length%4)%4)),c=>c.charCodeAt(0));
 if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,sig,new TextEncoder().encode(p[0]+'.'+p[1])))throw new Error('oidc_signature_invalid');
 return c;
}
