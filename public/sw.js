'use strict';

const CACHE_NAME = 'clockiflow-shell-v2.3.0';
const APP_SHELL_KEY = '/';
const STATIC_ASSETS = [
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png'
];
const STATIC_ASSET_SET = new Set(STATIC_ASSETS);
const NAV_TIMEOUT_MS = 2500;
const ASSET_TIMEOUT_MS = 4000;

function isSafeOriginResponse(resp, expectedTypePrefix) {
  if (!resp || !resp.ok) return false;
  if (resp.type !== 'basic' && resp.type !== 'default') return false;
  try {
    if (resp.url && new URL(resp.url).origin !== self.location.origin) return false;
  } catch (e) {
    return false;
  }
  if (expectedTypePrefix) {
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes(expectedTypePrefix)) return false;
  }
  return true;
}

// Strip compression/length headers before wrapping a decompressed ArrayBuffer in a new Response
function buildCleanHeaders(origHeaders, byteLength) {
  const headers = new Headers(origHeaders);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  if (Number.isFinite(byteLength)) {
    headers.set('content-length', String(byteLength));
  }
  return headers;
}

function makeResponseFromBuffered(buffered) {
  return new Response(buffered.buf, {
    status: buffered.status,
    statusText: buffered.statusText,
    headers: new Headers(buffered.headers)
  });
}

// Buffers the full body INSIDE the timeout window so mid-stream Wi-Fi drops abort cleanly
// and fall back to Cache Storage instead of serving truncated HTML, and strips any redirected flag.
async function fetchBufferedWithTimeout(url, timeoutMs, cacheMode, expectedTypePrefix) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = (ctrl && Number.isFinite(timeoutMs) && timeoutMs > 0)
    ? setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs)
    : null;
  try {
    const resp = await fetch(new Request(url, { cache: cacheMode || 'no-cache' }), {
      signal: ctrl ? ctrl.signal : undefined
    });
    if (!isSafeOriginResponse(resp, expectedTypePrefix)) {
      if (resp && resp.body && typeof resp.body.cancel === 'function') {
        resp.body.cancel().catch(() => {});
      }
      return null;
    }
    const buf = await resp.arrayBuffer();
    if (expectedTypePrefix === 'text/html' && buf.byteLength < 64) {
      return null;
    }
    return {
      buf,
      status: resp.status,
      statusText: resp.statusText,
      headers: buildCleanHeaders(resp.headers, buf.byteLength)
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    // Core app shell '/' is required for offline mode
    const shell = await fetchBufferedWithTimeout(APP_SHELL_KEY, 10000, 'reload', 'text/html');
    if (!shell) {
      throw new Error('Failed to precache app shell');
    }
    await cache.put(APP_SHELL_KEY, makeResponseFromBuffered(shell));

    // Manifest and icons are best-effort so one missing optional icon never aborts offline install
    await Promise.allSettled(
      STATIC_ASSETS.map(async (assetUrl) => {
        const asset = await fetchBufferedWithTimeout(assetUrl, 8000, 'reload');
        if (asset) {
          await cache.put(assetUrl, makeResponseFromBuffered(asset));
        }
      })
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith('clockiflow-shell-') && k !== CACHE_NAME)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

async function handleNavigate(finishBg) {
  let bgScheduled = false;
  try {
    const cache = await caches.open(CACHE_NAME);
    try {
      // Network-first with a 2.5s total timeout (headers + full body):
      // online updates show immediately while offline & mid-stream drops fall back to cached shell.
      const fresh = await fetchBufferedWithTimeout(APP_SHELL_KEY, NAV_TIMEOUT_MS, 'no-cache', 'text/html');
      if (fresh) {
        bgScheduled = true;
        cache.put(APP_SHELL_KEY, makeResponseFromBuffered(fresh))
          .catch(() => {})
          .finally(finishBg);
        return makeResponseFromBuffered(fresh);
      }
    } catch (e) {
      // Offline, timed out, or dropped mid-body — fall through to cache
    }

    const cached = await cache.match(APP_SHELL_KEY);
    if (cached) return cached;

    return new Response(
      '<!DOCTYPE html><meta charset="utf-8"><title>ClockiFlow Offline</title><body style="background:#17171b;color:#f5f5f7;font-family:system-ui;padding:24px;"><h2>ClockiFlow is offline</h2><p>Connect to the internet once to cache the app on this device.</p></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  } finally {
    if (!bgScheduled) finishBg();
  }
}

async function handleStaticAsset(pathname, finishBg) {
  let bgScheduled = false;
  try {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(pathname);

    const revalidate = (async () => {
      try {
        const fresh = await fetchBufferedWithTimeout(pathname, ASSET_TIMEOUT_MS, 'no-cache');
        if (fresh) {
          await cache.put(pathname, makeResponseFromBuffered(fresh));
          return makeResponseFromBuffered(fresh);
        }
        return null;
      } catch (e) {
        return null;
      }
    })();

    if (cached) {
      bgScheduled = true;
      revalidate.catch(() => {}).finally(finishBg);
      return cached;
    }

    const net = await revalidate;
    if (net) return net;
    return new Response('', { status: 504 });
  } finally {
    if (!bgScheduled) finishBg();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept serverless API or Netlify internal endpoints
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.netlify/')) return;

  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    let finishBg;
    const bgPromise = new Promise((resolve) => { finishBg = resolve; });
    event.waitUntil(bgPromise);
    event.respondWith(handleNavigate(finishBg));
    return;
  }

  if (STATIC_ASSET_SET.has(url.pathname)) {
    let finishBg;
    const bgPromise = new Promise((resolve) => { finishBg = resolve; });
    event.waitUntil(bgPromise);
    event.respondWith(handleStaticAsset(url.pathname, finishBg));
  }
});
