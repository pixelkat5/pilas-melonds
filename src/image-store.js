// Chunked persistence for the big disk images (NAND, SD, DLDI SD).
//
// IDBFS stores a file as one IndexedDB value, so a game that writes a few bytes to a 512 MB SD image
// made every sync clone and rewrite all of it on the main thread (seconds of freeze on phones).
// Here writes to those files are tracked per chunk and only the chunks that changed are stored.

const chunkBytes = 1024 * 1024;
const dbName = "pilas-image-chunks";
const storeName = "chunks";
const batchChunks = 16;

const metaKey = (path) => `${path}#meta`;
const chunkKey = (path, index) => `${path}#${index}`;

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function isAllZero(bytes) {
  const words = bytes.byteOffset % 4 === 0 && bytes.byteLength % 4 === 0
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)
    : null;
  if (words) {
    for (let i = 0; i < words.length; i++) if (words[i] !== 0) return false;
    return true;
  }
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));

export class ImageStore {
  constructor(FS, paths) {
    this.FS = FS;
    this.paths = new Set(paths);
    this.dirty = new Map();
    this.active = false;
    this.db = null;
    this.persisting = null;
    this.log = () => {};
  }

  isTracked(path) {
    return this.active && this.paths.has(path);
  }

  hasDirty() {
    for (const set of this.dirty.values()) if (set.size) return true;
    return false;
  }

  // Hooks the in-memory filesystem so writes to tracked files mark their chunks dirty.
  // Returns false when the hooks cannot be installed, in which case nothing is tracked.
  async install() {
    try {
      this.db = await new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(storeName);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });

      // Every in-memory file shares one set of stream and node operations, so a throwaway file gives
      // access to them.
      const probe = "/tmp/.image-store-probe";
      this.FS.writeFile(probe, new Uint8Array(1));
      const node = this.FS.lookupPath(probe).node;
      const streamOps = node.stream_ops;
      const nodeOps = node.node_ops;
      this.FS.unlink(probe);
      if (typeof streamOps?.write !== "function" || typeof nodeOps?.setattr !== "function") return false;

      const originalWrite = streamOps.write;
      streamOps.write = (stream, buffer, offset, length, position, canOwn) => {
        const written = originalWrite(stream, buffer, offset, length, position, canOwn);
        if (written > 0 && this.paths.has(stream.path)) this.mark(stream.path, position, written);
        return written;
      };

      const originalSetattr = nodeOps.setattr;
      nodeOps.setattr = (target, attr) => {
        originalSetattr(target, attr);
        if (attr.size !== undefined) {
          const path = this.FS.getPath(target);
          if (this.paths.has(path)) this.markAll(path, target.usedBytes);
        }
      };

      this.active = true;
      return true;
    } catch (error) {
      console.warn(error);
      return false;
    }
  }

  mark(path, position, length) {
    let set = this.dirty.get(path);
    if (!set) this.dirty.set(path, set = new Set());
    const first = Math.floor(position / chunkBytes);
    const last = Math.floor((position + length - 1) / chunkBytes);
    for (let i = first; i <= last; i++) set.add(i);
  }

  markAll(path, size) {
    this.mark(path, 0, Math.max(size, 1));
    // A shrunk file still needs its old tail chunks removed, which persist() handles by size.
  }

  // Restores a file from the chunk store. Returns false when nothing is stored for it.
  async load(path) {
    if (!this.db) return false;
    const meta = await wrap(this.db.transaction(storeName).objectStore(storeName).get(metaKey(path)));
    if (!meta) return false;

    const bytes = new Uint8Array(meta.size);
    const range = IDBKeyRange.bound(`${path}#`, `${path}#￿`);
    await new Promise((resolve, reject) => {
      const cursorRequest = this.db.transaction(storeName).objectStore(storeName).openCursor(range);
      cursorRequest.onerror = () => reject(cursorRequest.error);
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve();
          return;
        }
        const index = Number(String(cursor.key).slice(path.length + 1));
        if (Number.isInteger(index)) {
          const start = index * chunkBytes;
          if (start < bytes.length) bytes.set(cursor.value.subarray(0, bytes.length - start), start);
        }
        cursor.continue();
      };
    });

    this.FS.writeFile(path, bytes, { canOwn: true });
    this.dirty.delete(path);
    return true;
  }

  // Treats the current in-memory content as unsaved so the next persist stores all of it.
  adopt(path) {
    try {
      const node = this.FS.lookupPath(path).node;
      this.markAll(path, node.usedBytes);
      return node.usedBytes;
    } catch {
      return 0;
    }
  }

  persist() {
    if (!this.persisting) {
      this.persisting = this.persistNow().finally(() => {
        this.persisting = null;
      });
    }
    return this.persisting;
  }

  async persistNow() {
    if (!this.db) return;
    for (const path of [...this.dirty.keys()]) {
      const set = this.dirty.get(path);
      if (!set?.size) continue;

      let node;
      try {
        node = this.FS.lookupPath(path).node;
      } catch {
        this.dirty.delete(path);
        continue;
      }

      // Writes that land while this runs mark a fresh set and are picked up next time.
      const indexes = [...set].sort((a, b) => a - b);
      this.dirty.set(path, new Set());
      const startedAt = performance.now();
      let stored = 0;

      try {
        for (let i = 0; i < indexes.length; i += batchChunks) {
          const tx = this.db.transaction(storeName, "readwrite");
          const store = tx.objectStore(storeName);
          for (const index of indexes.slice(i, i + batchChunks)) {
            const start = index * chunkBytes;
            const end = Math.min(start + chunkBytes, node.usedBytes);
            if (start >= node.usedBytes) {
              store.delete(chunkKey(path, index));
            } else {
              // Copy first: cloning a view would clone the whole underlying buffer.
              const chunk = node.contents.slice(start, end);
              if (isAllZero(chunk)) store.delete(chunkKey(path, index));
              else {
                store.put(chunk, chunkKey(path, index));
                stored++;
              }
            }
          }
          if (i + batchChunks >= indexes.length) store.put({ size: node.usedBytes }, metaKey(path));
          await transactionDone(tx);
          if (i + batchChunks < indexes.length) await yieldToBrowser();
        }
      } catch (error) {
        // Put the chunks back so they are retried.
        const retry = this.dirty.get(path) || new Set();
        for (const index of indexes) retry.add(index);
        this.dirty.set(path, retry);
        throw error;
      }

      this.log(`${path} ${indexes.length} chunks, ${stored} stored, ${Math.round(performance.now() - startedAt)}ms`);
    }
  }
}
