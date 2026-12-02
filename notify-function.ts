// @ts-nocheck
// Web Push (RFC 8291 message encryption + RFC 8292 VAPID), using only WebCrypto.
// Runs unchanged in Deno (the Supabase function) and in Node (the local test).
const enc = new TextEncoder();
function b64u(bytes) {
  let s = ''; const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4));
  const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}
// A fresh signing key pair for this server: the public half goes to browsers, the private half stays here.
async function newVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { publicKey: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
}
async function vapidHeader(endpoint, vapid, subject) {
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + vapid.publicKey;
}
// Encrypt a payload for one subscription. Returns the request body.
async function encryptPayload(sub, payload) {
  const uaPublic = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const mine = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', mine.publicKey));
  const theirs = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(typeof payload === 'string' ? payload : JSON.stringify(payload)), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  const header = concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublic.length]), asPublic);
  return concat(header, cipher);
}
// Send one notification. Resolves with the push service's HTTP status.
async function sendPush(sub, payload, vapid, subject) {
  const body = await encryptPayload(sub, payload);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high',
               Authorization: await vapidHeader(sub.endpoint, vapid, subject) },
    body,
  });
  return res.status;
}

// ---------------------------------------------------------------------------
// Chess Coach notifications: stores device subscriptions and sends
// "your move" and take-back notifications for online games.
// ---------------------------------------------------------------------------
const SITE = 'https://dissociatedramlbing.github.io/Chess-Coach/';
const BASE = Deno.env.get('SUPABASE_URL');
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
function serverKey() {
  try {
    const all = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    const k = all.default || Object.values(all)[0];
    if (k) return k;
  } catch (_e) { /* fall through to the legacy key */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}
async function db(path, init = {}) {
  const k = serverKey();
  if (!k) throw new Error('no server key available to the function');
  const headers = { apikey: k, 'Content-Type': 'application/json', ...(init.headers || {}) };
  if (k.startsWith('eyJ')) headers.Authorization = 'Bearer ' + k;   // legacy keys are sent both ways
  const res = await fetch(BASE + '/rest/v1/' + path, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error('database ' + res.status + ': ' + text.slice(0, 200));
  return text ? JSON.parse(text) : null;
}
async function vapidKeys() {
  let rows = await db('push_config?id=eq.1&select=public_key,private_jwk');
  if (!rows.length) {
    const fresh = await newVapidKeys();
    await db('push_config', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' },
      body: JSON.stringify({ id: 1, public_key: fresh.publicKey, private_jwk: fresh.privateJwk }) });
    rows = await db('push_config?id=eq.1&select=public_key,private_jwk');
  }
  return { publicKey: rows[0].public_key, privateJwk: rows[0].private_jwk };
}
// Only real browser push services, so this function cannot be pointed at arbitrary addresses.
function allowedEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname;
    return h === 'fcm.googleapis.com' || h === 'updates.push.services.mozilla.com' ||
      h.endsWith('.push.apple.com') || h.endsWith('.notify.windows.com') || h.endsWith('.push.services.mozilla.com');
  } catch (_e) { return false; }
}
const eq = (v) => 'eq.' + encodeURIComponent(v);

async function notify(code) {
  const rows = await db('games?code=' + eq(code) + '&select=code,white,black,moves,tb,updated,n_key,n_tb');
  if (!rows.length) return { sent: 0, reason: 'no such game' };
  const g = rows[0], moves = Array.isArray(g.moves) ? g.moves : [], tb = g.tb && g.tb.id ? g.tb : null;
  const stamp = String(g.updated);
  let target = null, title = '', body = '';
  const patch = {};
  if (tb && tb.s === 'asked' && tb.n === moves.length && g.n_tb !== tb.id + ':asked') {
    const n = moves.length - tb.to;
    target = tb.by === 'w' ? g.black : g.white;
    title = 'Take-back request';
    body = 'Your opponent asks to take back ' + n + (n === 1 ? ' move' : ' moves') + ' in game ' + code + '. Open the game to accept or refuse.';
    patch.n_tb = tb.id + ':asked'; patch.n_key = stamp;
  } else if (tb && (tb.s === 'accepted' || tb.s === 'refused') && g.n_tb !== tb.id + ':' + tb.s) {
    target = tb.by === 'w' ? g.white : g.black;
    title = tb.s === 'accepted' ? 'Take-back accepted' : 'Take-back refused';
    body = tb.s === 'accepted' ? 'Game ' + code + ' continues from the earlier position.' : 'Game ' + code + ' continues as it was.';
    patch.n_tb = tb.id + ':' + tb.s; patch.n_key = stamp;
  } else if (moves.length > 0 && g.n_key !== stamp) {
    target = moves.length % 2 === 0 ? g.white : g.black;     // whoever is to move now
    title = 'Your move';
    body = 'Your opponent has moved in game ' + code + '.';
    patch.n_key = stamp;
  } else return { sent: 0, reason: 'already notified' };

  await db('games?code=' + eq(code), { method: 'PATCH', body: JSON.stringify(patch) });
  if (!target) return { sent: 0, reason: 'that seat is empty' };
  const subs = await db('push_subs?player=' + eq(target) + '&select=endpoint,sub');
  if (!subs.length) return { sent: 0, reason: 'that player has no devices signed up' };
  const vapid = await vapidKeys();
  let sent = 0; const statuses = [];
  for (const row of subs) {
    try {
      const status = await sendPush(row.sub, { title, body, code, url: SITE }, vapid, SITE);
      statuses.push(status);
      if (status >= 200 && status < 300) sent++;
      else if (status === 404 || status === 410) await db('push_subs?endpoint=' + eq(row.endpoint), { method: 'DELETE' });   // device unsubscribed
    } catch (e) { statuses.push(String(e && e.message || e).slice(0, 80)); }
  }
  return { sent, devices: subs.length, statuses };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    let q = {};
    if (req.method === 'GET') { const u = new URL(req.url); q = { op: u.searchParams.get('op') || 'key', code: u.searchParams.get('code') || '' }; }
    else q = await req.json();
    if (q.op === 'key') return reply({ publicKey: (await vapidKeys()).publicKey });
    if (q.op === 'notify') {
      if (!/^[A-Z0-9]{4}$/.test(q.code || '')) return reply({ error: 'bad game code' }, 400);
      return reply(await notify(q.code));
    }
    if (req.method !== 'POST') return reply({ error: 'unsupported' }, 400);
    if (q.op === 'subscribe') {
      const s = q.sub || {};
      if (typeof q.player !== 'string' || !q.player || q.player.length > 80) return reply({ error: 'bad player' }, 400);
      if (typeof s.endpoint !== 'string' || s.endpoint.length > 1000 || !allowedEndpoint(s.endpoint)) return reply({ error: 'bad endpoint' }, 400);
      if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return reply({ error: 'bad keys' }, 400);
      await db('push_subs', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({ endpoint: s.endpoint, player: q.player, sub: { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }, updated: new Date().toISOString() }) });
      return reply({ ok: true });
    }
    if (q.op === 'unsubscribe') {
      if (typeof q.endpoint !== 'string' || !q.endpoint) return reply({ error: 'bad endpoint' }, 400);
      await db('push_subs?endpoint=' + eq(q.endpoint), { method: 'DELETE' });
      return reply({ ok: true });
    }
    return reply({ error: 'unknown op' }, 400);
  } catch (e) {
    console.error('notify function error:', e && e.message || e);
    return reply({ error: 'server error' }, 500);
  }
});
