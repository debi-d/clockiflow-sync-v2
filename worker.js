// Runs the existing sync function on Cloudflare, one Durable Object holding the data.
import { DurableObject } from 'cloudflare:workers';
import handler from '../netlify/functions/sync.mjs';
import { setStorage } from './blobs.js';

export class SyncStore extends DurableObject {
  fetch(request) { setStorage(this.ctx.storage); return handler(request, {}); }
}

// Password lock for the app pages. /api/sync is not behind it (it already needs
// the key), so an expired or missing lock cookie never interrupts syncing.
const PUBLIC = /^\/(manifest\.webmanifest|icon\.svg|icon-192\.png|icon-512\.png)$/;

async function token(key) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('lock:' + key));
  return btoa(String.fromCharCode(...new Uint8Array(d)));
}

const page = (msg, status) => new Response(
  `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>ClockiFlow locked</title><body style="font-family:system-ui;max-width:20rem;margin:20vh auto;padding:0 1rem"><h1>ClockiFlow</h1><p>${msg}</p><form method="post" action="/api/unlock"><input type="password" name="key" autocomplete="current-password" required autofocus> <button>Unlock</button></form>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

async function locked(request, env, url) {
  const key = (env.SYNC_KEY || '').trim();
  if (!key) return new Response('Add the SYNC_KEY secret first.', { status: 503 });
  const want = await token(key);
  if (url.pathname === '/api/unlock') {
    if (request.method !== 'POST') return page('Enter your sync key.', 200);
    const given = String((await request.formData()).get('key') || '').trim();
    if (await token(given) !== want) return page('Wrong key, try again.', 401);
    return new Response(null, { status: 303, headers: { location: '/',
      'set-cookie': `cf_lock=${want}; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax` } });
  }
  const ok = (request.headers.get('cookie') || '').split('; ').includes(`cf_lock=${want}`);
  return ok ? env.ASSETS.fetch(request) : page('Enter your sync key.', 401);
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync')
      return env.SYNC.get(env.SYNC.idFromName('main')).fetch(request);
    if (PUBLIC.test(url.pathname)) return env.ASSETS.fetch(request);
    return locked(request, env, url);
  }
};
