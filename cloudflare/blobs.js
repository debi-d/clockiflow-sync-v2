// Stand-in for @netlify/blobs on top of Durable Object storage.
// Values are split into chunks because one stored value is limited to 2 MB.
const SIZE = 400000;
let storage;
export const setStorage = (s) => { storage = s; };

export function getStore({ name }) {
  return {
    async getWithMetadata(key) {
      const id = `${name}/${key}`, head = storage.kv.get(id);
      if (!head) return null;
      let text = '';
      for (let i = 0; i < head.parts; i++) text += storage.kv.get(`${id}#${i}`);
      return { data: JSON.parse(text), etag: head.etag, metadata: head.metadata };
    },
    async setJSON(key, data, opts = {}) {
      const id = `${name}/${key}`, head = storage.kv.get(id);
      if ((opts.onlyIfNew && head) || (opts.onlyIfMatch && head?.etag !== opts.onlyIfMatch))
        return { modified: false };
      const text = JSON.stringify(data), parts = Math.ceil(text.length / SIZE);
      const etag = `"${crypto.randomUUID()}"`;
      storage.transactionSync(() => {
        for (let i = 0; i < parts; i++) storage.kv.put(`${id}#${i}`, text.slice(i * SIZE, (i + 1) * SIZE));
        for (let i = parts; i < (head?.parts || 0); i++) storage.kv.delete(`${id}#${i}`);
        storage.kv.put(id, { parts, etag, metadata: opts.metadata || {} });
      });
      return { modified: true, etag };
    }
  };
}
