// IndexedDB store for captured entries. Shared by the service worker, side panel, and dashboard.
const DB_NAME = 'study-guide-capture', STORE = 'entries';
let dbPromise;
function open() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const s = r.result.createObjectStore(STORE, { keyPath: 'id' });
      s.createIndex('session', 'session');
      s.createIndex('status', 'status');
      s.createIndex('hash', 'hash');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbPromise;
}
function run(mode, fn) {
  return open().then(d => new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
export const put = e => { e.updatedAt = Date.now(); return run('readwrite', s => s.put(e)); };
export const get = id => run('readonly', s => s.get(id));
export const del = id => run('readwrite', s => s.delete(id));
export const all = () => run('readonly', s => s.getAll());
export const bySession = session => run('readonly', s => s.index('session').getAll(session));
export const byStatus = status => run('readonly', s => s.index('status').getAll(status));
export const findHash = hash => run('readonly', s => s.index('hash').getAll(hash));
export async function clearSession(session) {
  const items = await bySession(session);
  await run('readwrite', s => { items.forEach(i => s.delete(i.id)); return null; });
}
export async function sessions() {
  return [...new Set((await all()).map(e => e.session))].sort();
}
