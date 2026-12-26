import type { LyricsResult } from '../types/types';
import { isValidResult } from '../types/types';
import type { LyricsFileFormat } from '../lyrics/file-formats';

// Kept apart from the lyrics cache so a user's file never expires and survives cache clears.
// The list of songs with a file lives in localStorage, so a song without one is answered at once;
// only a song with a file waits for IndexedDB to open.
const INDEX_KEY = 'liquid-lyrics:lyrics-files';
const DB_NAME = 'liquid-lyrics-files';
const DB_VERSION = 1;
const STORE_NAME = 'files';

export interface LyricsFileEntry {
  spotifyId: string;
  /** The file's own name, shown in Settings. */
  name: string;
  format: LyricsFileFormat;
  result: LyricsResult;
  savedAt: number;
}

function isEntry(value: unknown, spotifyId: string): value is LyricsFileEntry {
  const entry = value as Partial<LyricsFileEntry> | undefined;
  return entry?.spotifyId === spotifyId && typeof entry.name === 'string' &&
    typeof entry.format === 'string' && isValidResult(entry.result);
}

export function createLyricsFileStore(dbName = DB_NAME, indexKey = INDEX_KEY) {
  let opening: Promise<IDBDatabase | null> | null = null;

  function readIndex(): Set<string> {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(indexKey) ?? '[]');
      return new Set(Array.isArray(stored) ? stored.filter(id => typeof id === 'string') : []);
    } catch {
      return new Set();
    }
  }

  function writeIndex(ids: Set<string>) {
    if (ids.size) localStorage.setItem(indexKey, JSON.stringify([...ids]));
    else localStorage.removeItem(indexKey);
  }

  function setIndexed(spotifyId: string, indexed: boolean) {
    const ids = readIndex();
    if (indexed) ids.add(spotifyId);
    else ids.delete(spotifyId);
    writeIndex(ids);
  }

  // Unlike the cache, there is no time limit: a song with a file must show the file, not race past it.
  function getDb(): Promise<IDBDatabase | null> {
    opening ??= new Promise(resolve => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      try {
        const req = indexedDB.open(dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE_NAME)) req.result.createObjectStore(STORE_NAME, { keyPath: 'spotifyId' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return opening;
  }

  async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest,
    done: (request: IDBRequest) => T, fallback: T): Promise<T> {
    const db = await getDb();
    if (!db) return fallback;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, mode);
        const request = work(tx.objectStore(STORE_NAME));
        tx.oncomplete = () => resolve(done(request));
        tx.onerror = () => resolve(fallback);
        tx.onabort = () => resolve(fallback);
      } catch {
        resolve(fallback);
      }
    });
  }

  return {
    has(spotifyId: string | undefined): boolean {
      return spotifyId !== undefined && readIndex().has(spotifyId);
    },

    count(): number {
      return readIndex().size;
    },

    async get(spotifyId: string | undefined): Promise<LyricsFileEntry | null> {
      if (!spotifyId || !readIndex().has(spotifyId)) return null;
      // null when the database couldn't be read this time; undefined when the file isn't in it.
      const value = await run<unknown>('readonly', store => store.get(spotifyId), request => request.result, null);
      if (isEntry(value, spotifyId)) return value;
      // The file is gone (Spotify or the system cleared storage), so the song searches again.
      if (value === undefined) setIndexed(spotifyId, false);
      return null;
    },

    /** Saves the file for the song; false when storage refused it, so nothing claims a file it lacks. */
    async set(entry: LyricsFileEntry): Promise<boolean> {
      if (!isEntry(entry, entry.spotifyId)) return false;
      const saved = await run('readwrite', store => store.put(entry), () => true, false);
      if (saved) setIndexed(entry.spotifyId, true);
      return saved;
    },

    async remove(spotifyId: string): Promise<void> {
      setIndexed(spotifyId, false);
      await run('readwrite', store => store.delete(spotifyId), () => true, false);
    },

    async clear(): Promise<void> {
      writeIndex(new Set());
      await run('readwrite', store => store.clear(), () => true, false);
    },
  };
}

export type LyricsFileStore = ReturnType<typeof createLyricsFileStore>;

export const lyricsFiles = createLyricsFileStore();
