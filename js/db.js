// Úložiště v telefonu (IndexedDB). Data zůstávají v zařízení i bez internetu.
const DB_NAME = 'uctenky';
const VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('receipts')) db.createObjectStore('receipts', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const req2p = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export const db = {
  allReceipts: () => tx('receipts', 'readonly', (s) => req2p(s.getAll())),
  getReceipt: (id) => tx('receipts', 'readonly', (s) => req2p(s.get(id))),
  putReceipt: (r) => tx('receipts', 'readwrite', (s) => { s.put(stripTransient(r)); }),
  deleteReceipt: (id) => tx('receipts', 'readwrite', (s) => { s.delete(id); }),

  getFile: (id) => tx('files', 'readonly', (s) => req2p(s.get(id))),
  putFile: (id, blob) => tx('files', 'readwrite', (s) => { s.put({ id, blob, type: blob.type }); }),
  deleteFile: (id) => tx('files', 'readwrite', (s) => { s.delete(id); }),

  getMeta: (key) => tx('meta', 'readonly', (s) => req2p(s.get(key))),
  setMeta: (key, value) => tx('meta', 'readwrite', (s) => { s.put(value, key); }),
};

function stripTransient(r) {
  const copy = { ...r };
  delete copy._idx;
  return copy;
}

export function newId() {
  return (crypto.randomUUID && crypto.randomUUID()) ||
    Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// Požádá prohlížeč, aby data nemazal (Safari jinak může data webu po čase uvolnit).
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
    return await navigator.storage?.persisted?.();
  } catch {
    return false;
  }
}
