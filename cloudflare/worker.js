// Runs the existing sync function on Cloudflare, one Durable Object holding the data.
import { DurableObject } from 'cloudflare:workers';
import handler from '../netlify/functions/sync.mjs';
import { setStorage } from './blobs.js';

export class SyncStore extends DurableObject {
  fetch(request) { setStorage(this.ctx.storage); return handler(request, {}); }
}

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname === '/api/sync')
      return env.SYNC.get(env.SYNC.idFromName('main')).fetch(request);
    return env.ASSETS.fetch(request);
  }
};
