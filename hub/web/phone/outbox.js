// Things done on the phone (captures, ticks, pauses) are saved here first and sent to the Mac
// in order. If the Mac is asleep or Tailscale is off they wait and go later. Nothing is lost.

/** IndexedDB-backed store: list(), put(item), remove(id). */
export function idbStore(name = "assistant", table = "outbox") {
  const open = () =>
    new Promise((resolve, reject) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(table, { keyPath: "id" });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const run = (mode, fn) =>
    open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(table, mode);
          const req = fn(tx.objectStore(table));
          tx.oncomplete = () => resolve(req?.result);
          tx.onerror = () => reject(tx.error);
        }),
    );
  return {
    list: () => run("readonly", (s) => s.getAll()).then((rows) => rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.seq - b.seq)),
    put: (item) => run("readwrite", (s) => s.put(item)),
    remove: (id) => run("readwrite", (s) => s.delete(id)),
  };
}

export function memoryStore() {
  const m = new Map();
  return {
    list: async () => [...m.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.seq - b.seq),
    put: async (item) => void m.set(item.id, item),
    remove: async (id) => void m.delete(id),
  };
}

export const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/**
 * createOutbox({ store, send }) where send(method, path, body) resolves to an HTTP status,
 * or rejects when the Mac can't be reached.
 * Any answer from the Mac (2xx, or a 4xx it will never accept) clears the item;
 * no answer or a 5xx keeps it for the next try.
 */
export function createOutbox({ store, send, now = () => new Date() }) {
  let seq = 0;
  let flushing = null;
  const listeners = new Set();
  const changed = async () => {
    const items = await store.list();
    for (const l of listeners) l(items);
  };

  async function add(method, path, body) {
    const item = { id: newId(), seq: seq++, method, path, body: body ?? null, created_at: now().toISOString(), tries: 0 };
    await store.put(item);
    await changed();
    void flush();
    return item;
  }

  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      let sent = 0;
      for (const item of await store.list()) {
        // A pause whose time has already passed means nothing now.
        if (item.path === "/capture/pause" && item.body?.minutes) {
          const ends = Date.parse(item.created_at) + item.body.minutes * 60_000;
          if (ends < now().getTime()) {
            await store.remove(item.id);
            continue;
          }
        }
        let status;
        try {
          status = await send(item.method, item.path, item.body);
        } catch {
          break; // Mac unreachable: keep this and everything after it, in order.
        }
        if (status >= 500) {
          await store.put({ ...item, tries: item.tries + 1 });
          break;
        }
        await store.remove(item.id);
        sent++;
      }
      return sent;
    })().finally(() => {
      flushing = null;
      void changed();
    });
    return flushing;
  }

  return {
    add,
    flush,
    pending: () => store.list(),
    onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
}
