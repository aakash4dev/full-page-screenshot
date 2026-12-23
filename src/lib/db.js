// Captures are kept in IndexedDB, which the service worker and the extension
// pages share. It holds image Blobs directly and has no 10 MB cap, unlike
// chrome.storage.local.
//
// A capture record:
//   { id, url, title, createdAt,
//     viewport: { w, h }, clip: { x, y, w, h }, contentHeight,
//     frames: [{ y, blob }]        screens as captured, until stitched
//     image, thumb                 stitched result and a small preview
//     width, height, scaled,       size of the stitched image
//     edits }                      { shapes, crop } drawn on the review page

const DB_NAME = 'full-page-screenshot';
const STORE = 'captures';
export const KEEP_IMAGES = 10; // newest captures that keep their image
export const KEEP_HISTORY = 50; // newest captures listed in History

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
      store.createIndex('createdAt', 'createdAt');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      Promise.resolve(fn(store)).then((r) => { result = r; }, reject);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

const done = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export function putCapture(record) {
  return tx('readwrite', (s) => done(s.put(record)));
}

export function getCapture(id) {
  return tx('readonly', (s) => done(s.get(id)));
}

export function deleteCapture(id) {
  return tx('readwrite', (s) => done(s.delete(id)));
}

export function clearCaptures() {
  return tx('readwrite', (s) => done(s.clear()));
}

// Newest first.
export async function listCaptures() {
  const all = await tx('readonly', (s) => done(s.index('createdAt').getAll()));
  return all.reverse();
}

// Drop the images of older captures and forget the oldest ones entirely, so
// the database doesn't grow without end.
export async function prune() {
  const all = await listCaptures();
  await tx('readwrite', async (s) => {
    for (const [i, rec] of all.entries()) {
      if (i >= KEEP_HISTORY) s.delete(rec.id);
      else if (i >= KEEP_IMAGES && (rec.image || rec.frames)) s.put({ ...rec, image: null, frames: null, edits: null });
    }
  });
}
