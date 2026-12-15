import { logger } from '../utils/logger';
import { loadPinnedModule, matchesPin, npmFileUrls, IntegrityError, type PinnedModule, type PinnedModuleLoader } from './pinned-module';

export const LINDERA_CACHE_NAME = 'liquid-lyrics-romanizer';
export const LINDERA_GLUE_MODULE: PinnedModule = {
  name: 'lindera-wasm-web-unidic@2.0.0 loader',
  urls: npmFileUrls('lindera-wasm-web-unidic@2.0.0', 'lindera_wasm.js'),
  sha256: 'gtMib0EZN6dWckQk8gOq9nS26uohFo6burwno0v26QI=',
  format: 'esm',
};
export const LINDERA_WASM_URL = 'https://cdn.jsdelivr.net/npm/lindera-wasm-web-unidic@2.0.0/lindera_wasm_bg.wasm';
export const LINDERA_WASM_FALLBACK_URL = 'https://unpkg.com/lindera-wasm-web-unidic@2.0.0/lindera_wasm_bg.wasm';
// SHA-256 of lindera_wasm_bg.wasm as published on npm. Checked after every download and before
// every use of the saved copy, so a changed file is never run or kept.
export const LINDERA_WASM_SHA256 = 'mxdA/aIJ+L4EDP7U5MlQ7BRph+yDuNQf1v87oJD4Uq0=';
// Exact uncompressed byte length of lindera-wasm-web-unidic@2.0.0/lindera_wasm_bg.wasm;
// needed for accurate streaming progress when CDNs send Brotli-compressed Content-Length.
export const LINDERA_WASM_BYTES = 46_883_517;

export interface LinderaToken {
  surface: string;
  phonologicalSurfaceForm?: string;
  reading?: string;
  partOfSpeech?: string;
  partOfSpeechSubcategory1?: string;
  orthographicBaseForm?: string;
}

export interface LinderaTokenizer {
  tokenize(text: string): LinderaToken[];
  free?(): void;
}

export type JapaneseDictStatus = 'unknown' | 'not-downloaded' | 'downloading' | 'ready' | 'failed';

export interface JapaneseDictState {
  readonly status: JapaneseDictStatus;
  readonly loadedBytes: number;
  readonly totalBytes: number;
  readonly progress: number | null;
  readonly sizeBytes: number | null;
  readonly error: string | null;
}

export interface LinderaStoreDeps {
  caches?: Pick<CacheStorage, 'open'> | null;
  fetch?: typeof globalThis.fetch;
  loadModule?: PinnedModuleLoader;
  wasmUrls?: readonly string[];
  /** Base64 SHA-256 the dictionary must match; tests pass the hash of their stand-in bytes. */
  wasmSha256?: string;
}

interface LinderaModule {
  default(input: { module_or_path: BufferSource | Response }): Promise<unknown>;
  TokenizerBuilder: new () => {
    setMode(mode: string): void;
    setDictionary(dict: string): void;
    build(): LinderaTokenizer;
  };
}

function extractLinderaModule(mod: unknown): LinderaModule | null {
  if (!mod || typeof mod !== 'object') return null;
  const record = mod as Record<string, unknown>;
  if (typeof record.default === 'function' && typeof record.TokenizerBuilder === 'function') {
    return record as unknown as LinderaModule;
  }
  return null;
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function idleState(status: JapaneseDictStatus, error: string | null = null): JapaneseDictState {
  return { status, loadedBytes: 0, totalBytes: LINDERA_WASM_BYTES, progress: null, sizeBytes: null, error };
}

function readyState(sizeBytes: number): JapaneseDictState {
  return { status: 'ready', loadedBytes: sizeBytes, totalBytes: sizeBytes, progress: 1, sizeBytes, error: null };
}

export function createLinderaStore(deps: LinderaStoreDeps = {}) {
  const getCaches = () => (deps.caches !== undefined ? deps.caches : globalThis.caches ?? null);
  const fetchFn = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const loadModule = deps.loadModule ?? loadPinnedModule;
  const wasmUrls = deps.wasmUrls ?? [LINDERA_WASM_URL, LINDERA_WASM_FALLBACK_URL];
  const wasmSha256 = deps.wasmSha256 ?? LINDERA_WASM_SHA256;

  let state: JapaneseDictState = Object.freeze(idleState('unknown'));

  const listeners = new Set<(next: JapaneseDictState) => void>();
  let tokenizer: LinderaTokenizer | null = null;
  let tokenizerPromise: Promise<LinderaTokenizer | null> | null = null;
  let downloadPromise: Promise<boolean> | null = null;
  let downloadAbort: AbortController | null = null;
  let linderaModulePromise: Promise<LinderaModule | null> | null = null;
  // Size of the saved copy once it has passed the hash check this session, so status checks don't re-hash 45 MB.
  let verifiedCacheSize: number | null = null;

  function publish(next: JapaneseDictState): JapaneseDictState {
    state = Object.freeze(next);
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch (error) {
        logger.warn('[Liquid Lyrics] Lindera status listener failed:', error);
      }
    }
    return state;
  }

  function subscribe(listener: (next: JapaneseDictState) => void): () => void {
    listeners.add(listener);
    listener(state);
    return () => { listeners.delete(listener); };
  }

  async function openCache(): Promise<Cache | null> {
    const storage = getCaches();
    if (!storage) return null;
    try {
      return await storage.open(LINDERA_CACHE_NAME);
    } catch (error) {
      logger.warn('[Liquid Lyrics] Cache Storage unavailable:', error);
      return null;
    }
  }

  async function matchCachedWasm(cache: Cache): Promise<Response | null> {
    try {
      return (await cache.match(LINDERA_WASM_URL)) ?? null;
    } catch {
      return null;
    }
  }

  /** Reads the saved dictionary and returns it only if it still matches the pin; a changed copy is deleted. */
  async function readVerifiedCachedWasm(): Promise<Uint8Array<ArrayBuffer> | null> {
    const cache = await openCache();
    if (!cache) return null;
    const cached = await matchCachedWasm(cache);
    if (!cached) {
      verifiedCacheSize = null;
      return null;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(await cached.arrayBuffer());
    } catch (error) {
      logger.warn('[Liquid Lyrics] Could not read the saved Japanese dictionary:', error);
      return null;
    }
    // Only this store writes the saved copy, so one passed check covers the rest of the session.
    if (verifiedCacheSize === bytes.byteLength || await matchesPin(bytes, wasmSha256)) {
      verifiedCacheSize = bytes.byteLength;
      return bytes;
    }
    verifiedCacheSize = null;
    logger.warn('[Liquid Lyrics] Saved Japanese dictionary does not match its pinned SHA-256; deleting it.');
    try {
      await cache.delete(LINDERA_WASM_URL);
    } catch (error) {
      logger.warn('[Liquid Lyrics] Could not delete the changed Japanese dictionary:', error);
    }
    return null;
  }

  /** Size of a saved copy that passes the hash check, or null when there is none. */
  async function verifiedCachedWasmSize(): Promise<number | null> {
    if (verifiedCacheSize !== null) {
      const cache = await openCache();
      if (cache && await matchCachedWasm(cache)) return verifiedCacheSize;
      verifiedCacheSize = null;
      return null;
    }
    return (await readVerifiedCachedWasm())?.byteLength ?? null;
  }

  async function loadLinderaModule(): Promise<LinderaModule | null> {
    if (!linderaModulePromise) {
      linderaModulePromise = loadModule(LINDERA_GLUE_MODULE)
        .then(mod => {
          const parsed = extractLinderaModule(mod);
          if (!parsed) linderaModulePromise = null;
          return parsed;
        })
        .catch((error: unknown) => {
          linderaModulePromise = null;
          logger.warn('[Liquid Lyrics] Lindera ESM glue failed to load:', error);
          return null;
        });
    }
    return linderaModulePromise;
  }

  async function buildTokenizerFromSource(source: BufferSource | Response): Promise<LinderaTokenizer> {
    const mod = await loadLinderaModule();
    if (!mod) throw new Error('Failed to load Lindera JS wrapper');
    await mod.default({ module_or_path: source });
    const builder = new mod.TokenizerBuilder();
    builder.setMode('normal');
    builder.setDictionary('embedded://unidic');
    return builder.build();
  }

  async function refreshStatus(): Promise<JapaneseDictState> {
    if (downloadPromise) return state;
    const cachedSize = await verifiedCachedWasmSize();
    if (cachedSize !== null) {
      return publish(readyState(cachedSize));
    }
    // A tokenizer built this session keeps working even when the cache copy couldn't be saved.
    if (tokenizer) return state;
    return publish(idleState('not-downloaded'));
  }

  async function fetchWasmWithProgress(url: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const response = await fetchFn(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching Japanese dictionary`);

    const contentEncoding = response.headers.get('content-encoding');
    const contentLength = Number(response.headers.get('content-length'));
    const totalBytes = !contentEncoding && Number.isFinite(contentLength) && contentLength > 0
      ? contentLength
      : LINDERA_WASM_BYTES;

    if (!response.body) {
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      publish({
        status: 'downloading',
        loadedBytes: bytes.byteLength,
        totalBytes: Math.max(totalBytes, bytes.byteLength),
        progress: 1,
        sizeBytes: null,
        error: null,
      });
      return bytes;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loadedBytes = 0;
    let lastEmit = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        chunks.push(value);
        loadedBytes += value.byteLength;
        const now = Date.now();
        if (now - lastEmit >= 120 || loadedBytes >= totalBytes) {
          lastEmit = now;
          const denom = Math.max(totalBytes, loadedBytes);
          publish({
            status: 'downloading',
            loadedBytes,
            totalBytes: denom,
            progress: Math.min(1, loadedBytes / denom),
            sizeBytes: null,
            error: null,
          });
        }
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = concatChunks(chunks, loadedBytes);
    // Reject tiny error bodies that slipped past status checks.
    if (bytes.byteLength < 8) throw new Error('Japanese dictionary download was incomplete');
    if (!(await matchesPin(bytes, wasmSha256))) {
      throw new IntegrityError(`Japanese dictionary from ${url} does not match its pinned SHA-256`);
    }
    return bytes;
  }

  function download(): Promise<boolean> {
    if (downloadPromise) return downloadPromise;

    downloadPromise = (async () => {
      const existingSize = await verifiedCachedWasmSize();
      if (existingSize !== null) {
        publish(readyState(existingSize));
        return true;
      }

      // The glue only comes from jsDelivr, so load it first: if it's blocked, a 45 MB download could never build.
      if (!(await loadLinderaModule())) {
        publish(idleState('failed', 'Could not load the dictionary loader'));
        return false;
      }

      const abort = new AbortController();
      downloadAbort = abort;
      publish({
        status: 'downloading',
        loadedBytes: 0,
        totalBytes: LINDERA_WASM_BYTES,
        progress: 0,
        sizeBytes: null,
        error: null,
      });

      let bytes: Uint8Array<ArrayBuffer> | null = null;
      let lastError: unknown = null;
      for (const url of wasmUrls) {
        if (abort.signal.aborted) break;
        try {
          bytes = await fetchWasmWithProgress(url, abort.signal);
          break;
        } catch (error) {
          if (abort.signal.aborted) break;
          lastError = error;
          logger.warn('[Liquid Lyrics] Lindera WASM download failed, trying next source:', url, error);
        }
      }

      if (abort.signal.aborted) {
        publish(idleState('not-downloaded'));
        return false;
      }

      if (!bytes) {
        const message = lastError instanceof Error ? lastError.message : 'Download failed';
        publish(idleState('failed', message));
        return false;
      }

      try {
        const cachedResponse = new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/wasm',
            'Content-Length': String(bytes.byteLength),
          },
        });
        // Build before caching: a cached file that can't build would report "ready" forever.
        tokenizer = await buildTokenizerFromSource(bytes);
        const cache = await openCache();
        try {
          if (cache) {
            await cache.put(LINDERA_WASM_URL, cachedResponse);
            verifiedCacheSize = bytes.byteLength;
          }
        } catch (error) {
          // A full storage quota only costs the next session a re-download; this session can still romanize.
          logger.warn('[Liquid Lyrics] Could not cache Japanese dictionary:', error);
        }
        publish(readyState(bytes.byteLength));
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Initialization failed';
        logger.warn('[Liquid Lyrics] Lindera initialization failed:', error);
        publish(idleState('failed', message));
        return false;
      }
    })().finally(() => {
      downloadPromise = null;
      downloadAbort = null;
    });

    return downloadPromise;
  }

  function cancelDownload(): void {
    downloadAbort?.abort();
  }

  /** Loads Lindera ONLY from the local Cache Storage copy; never starts a network download. */
  async function loadCachedTokenizer(): Promise<LinderaTokenizer | null> {
    if (tokenizer) return tokenizer;
    if (tokenizerPromise) return tokenizerPromise;

    tokenizerPromise = (async () => {
      const cached = await readVerifiedCachedWasm();
      if (!cached) {
        if (!downloadPromise && (state.status === 'unknown' || state.status === 'ready')) {
          publish(idleState('not-downloaded'));
        }
        return null;
      }
      try {
        const built = await buildTokenizerFromSource(cached);
        tokenizer = built;
        publish(readyState(cached.byteLength));
        return built;
      } catch (error) {
        logger.warn('[Liquid Lyrics] Cached Lindera failed to initialize:', error);
        return null;
      }
    })().finally(() => {
      tokenizerPromise = null;
    });

    return tokenizerPromise;
  }

  async function remove(): Promise<void> {
    downloadAbort?.abort();
    if (tokenizer) {
      try { tokenizer.free?.(); } catch { /* ignore */ }
      tokenizer = null;
    }
    verifiedCacheSize = null;
    const cache = await openCache();
    if (cache) {
      try {
        await cache.delete(LINDERA_WASM_URL);
      } catch (error) {
        logger.warn('[Liquid Lyrics] Failed to remove cached Lindera dictionary:', error);
      }
    }
    publish(idleState('not-downloaded'));
  }

  return {
    getState: () => state,
    subscribe,
    refreshStatus,
    download,
    cancelDownload,
    loadCachedTokenizer,
    remove,
  };
}

export const linderaStore = createLinderaStore();
