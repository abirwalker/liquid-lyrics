import type { LyricsQuery, LyricsResult } from '../types/types';
import { isValidResult } from '../types/types';

export const POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const NEGATIVE_TTL_MS = 60 * 60 * 1000;           // 1 hour
export const STATIC_TTL_MS = 24 * 60 * 60 * 1000;
export const MEMORY_CAPACITY = 100;
// About 500 songs, since each song is stored under two keys.
export const MAX_STORED_ENTRIES = 1000;
// Lyrics for the current track load at startup, so the cleanup waits until that is done.
const PRUNE_DELAY_MS = 30_000;
const BINI_MATCH_POLICY = 1;
const CACHE_KEY_VERSION = 'v2';
// Lyrics saved before romanization support have none; the update notice offers to fetch them again.
const ROMANIZATION_FORMAT = 1;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

export interface CacheEntry {
  key: string;
  result: LyricsResult | null;
  cachedAt: number;
  expiresAt: number;
  biniMatchPolicy?: number;
  romanizationFormat?: number;
}

export function normalizeString(str: string | undefined): string {
  return (str ?? '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

export function getCacheKeys(query: LyricsQuery): string[] {
  const keys: string[] = [];
  if (query.spotifyId?.trim()) {
    keys.push(`${CACHE_KEY_VERSION}:recording-id:${query.spotifyId.trim()}`);
  }
  const artist = normalizeString(query.artist);
  const song = normalizeString(query.song);
  if (artist && song) {
    keys.push(`${CACHE_KEY_VERSION}:meta:${JSON.stringify([
      artist, song, normalizeString(query.album),
      typeof query.durationMs === 'number' && Number.isFinite(query.durationMs) && query.durationMs > 0
        ? query.durationMs : null,
    ])}`);
  }
  return keys;
}

export class MemoryCache {
  private capacity: number;
  private store = new Map<string, CacheEntry>();

  constructor(capacity = MEMORY_CAPACITY) {
    this.capacity = capacity;
  }

  get(key: string): CacheEntry | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry;
  }

  set(key: string, entry: CacheEntry): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.capacity) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey) this.store.delete(oldestKey);
    }
    this.store.set(key, entry);
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }
}

const DB_NAME = 'liquid-lyrics-cache';
const DB_VERSION = 1;
const STORE_NAME = 'lyrics';

export class IndexedDbStorage {
  private opening: Promise<IDBDatabase | null> | null = null;

  private async getDb(waitForOpen = false): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return null;
    this.opening ??= this.open();
    // Yes/no questions and user-requested clears need the real answer, not a skipped cache.
    if (waitForOpen) return this.opening;

    // A cold open can take longer than a lyrics lookup should wait. Skip the cache for
    // this call only; the open keeps running so later calls use the database.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => { timer = setTimeout(resolve, 500, null); });
    try {
      return await Promise.race([this.opening, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private open(): Promise<IDBDatabase | null> {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            store.createIndex('cachedAt', 'cachedAt', { unique: false });
          }
        };
        req.onsuccess = () => {
          setTimeout(() => void this.prune(), PRUNE_DELAY_MS);
          resolve(req.result);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async some(test: (entry: CacheEntry) => boolean): Promise<boolean> {
    const db = await this.getDb(true);
    if (!db) return false;

    return new Promise((resolve) => {
      try {
        const req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return resolve(false);
          if (test(cursor.value as CacheEntry)) return resolve(true);
          cursor.continue();
        };
        req.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  // get() only drops an expired entry when that song is looked up again, so entries for songs
  // never replayed would stay forever. Walks newest first so the cap keeps recent songs.
  async prune(maxEntries = MAX_STORED_ENTRIES): Promise<void> {
    const db = await this.getDb();
    if (!db) return;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const now = Date.now();
        let kept = 0;
        const req = tx.objectStore(STORE_NAME).index('cachedAt').openCursor(null, 'prev');
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (now > (cursor.value as CacheEntry).expiresAt || ++kept > maxEntries) cursor.delete();
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async get(key: string): Promise<CacheEntry | null> {
    const db = await this.getDb();
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => {
          const entry = req.result as CacheEntry | undefined;
          if (!entry) return resolve(null);
          if (Date.now() > entry.expiresAt) {
            void this.delete(key);
            return resolve(null);
          }
          resolve(entry);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async set(entry: CacheEntry): Promise<void> {
    const db = await this.getDb();
    if (!db) return;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async delete(key: string): Promise<void> {
    const db = await this.getDb();
    if (!db) return;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async clear(): Promise<void> {
    const db = await this.getDb(true);
    if (!db) return;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

}

function isCurrentEntry(entry: CacheEntry): boolean {
  return entry.result === null || (isValidResult(entry.result) &&
    (entry.result.source !== 'binilyrics' || entry.biniMatchPolicy === BINI_MATCH_POLICY));
}

export class LyricsCache {
  private memory: MemoryCache;
  private db: IndexedDbStorage;

  constructor(memoryCapacity = MEMORY_CAPACITY) {
    this.memory = new MemoryCache(memoryCapacity);
    this.db = new IndexedDbStorage();
  }

  async get(query: LyricsQuery): Promise<{ hit: boolean; result: LyricsResult | null }> {
    const keys = getCacheKeys(query);
    if (!keys.length) return { hit: false, result: null };

    // 1. Tier 1: In-Memory LRU (0ms)
    for (const key of keys) {
      const entry = this.memory.get(key);
      if (entry) {
        if (!isCurrentEntry(entry)) {
          this.memory.delete(key);
          continue;
        }
        return { hit: true, result: entry.result };
      }
    }

    // 2. Tier 2: Persistent IndexedDB
    for (const key of keys) {
      const entry = await this.db.get(key);
      if (entry) {
        if (!isCurrentEntry(entry)) {
          await this.db.delete(key);
          continue;
        }
        for (const k of keys) {
          this.memory.set(k, entry);
        }
        return { hit: true, result: entry.result };
      }
    }

    return { hit: false, result: null };
  }

  async set(query: LyricsQuery, result: LyricsResult | null): Promise<void> {
    const keys = getCacheKeys(query);
    if (!keys.length) return;

    if (result !== null && !isValidResult(result)) {
      return;
    }

    const now = Date.now();
    let ttl = POSITIVE_TTL_MS;
    if (result === null) ttl = NEGATIVE_TTL_MS;
    else if (!result.instrumental && !result.lines.some(line => line.timing === 'word')) ttl = STATIC_TTL_MS;
    const expiresAt = now + ttl;

    for (const key of keys) {
      const entry: CacheEntry = {
        key,
        result,
        cachedAt: now,
        expiresAt,
        ...(result?.source === 'binilyrics' ? { biniMatchPolicy: BINI_MATCH_POLICY } : {}),
        ...(result ? { romanizationFormat: ROMANIZATION_FORMAT } : {}),
      };
      this.memory.set(key, entry);
      void this.db.set(entry);
    }
  }

  async delete(query: LyricsQuery): Promise<void> {
    const keys = getCacheKeys(query);
    for (const key of keys) {
      this.memory.delete(key);
      void this.db.delete(key);
    }
  }

  /** Whether any saved lyrics in a non-Latin script were saved before romanization support. */
  async hasLyricsWithoutRomanization(): Promise<boolean> {
    const now = Date.now();
    return this.db.some(entry => entry.romanizationFormat === undefined && now <= entry.expiresAt &&
      entry.result !== null && !entry.result.instrumental &&
      entry.result.lines?.some(line => NON_LATIN_LETTER.test(line.text)));
  }

  async clear(): Promise<void> {
    this.memory.clear();
    await this.db.clear();
  }
}

export const defaultCache = new LyricsCache();
