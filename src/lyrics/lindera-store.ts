import { logger } from '../utils/logger';

export const LINDERA_CACHE_NAME = 'liquid-lyrics-romanizer';
export const LINDERA_ESM_URL = 'https://cdn.jsdelivr.net/npm/lindera-wasm-web-unidic@2.0.0/+esm';
export const LINDERA_WASM_URL = 'https://cdn.jsdelivr.net/npm/lindera-wasm-web-unidic@2.0.0/lindera_wasm_bg.wasm';
export const LINDERA_WASM_FALLBACK_URL = 'https://unpkg.com/lindera-wasm-web-unidic@2.0.0/lindera_wasm_bg.wasm';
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
  loadModule?: (url: string) => Promise<unknown>;
  wasmUrls?: readonly string[];
}

interface LinderaModule {
  default(input: { module_or_path: BufferSource | Response }): Promise<unknown>;
  TokenizerBuilder: new () => {
    setMode(mode: string): void;
    setDictionary(dict: string): void;
    build(): LinderaTokenizer;
  };
}

function defaultLoadModule(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url);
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

export function createLinderaStore(deps: LinderaStoreDeps = {}) {
  const getCaches = () => (deps.caches !== undefined ? deps.caches : globalThis.caches ?? null);
  const fetchFn = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const loadModule = deps.loadModule ?? defaultLoadModule;
  const wasmUrls = deps.wasmUrls ?? [LINDERA_WASM_URL, LINDERA_WASM_FALLBACK_URL];

  let state: JapaneseDictState = Object.freeze({
    status: 'unknown',
    loadedBytes: 0,
    totalBytes: LINDERA_WASM_BYTES,
    progress: null,
    sizeBytes: null,
    error: null,
  });

  const listeners = new Set<(next: JapaneseDictState) => void>();
  let tokenizer: LinderaTokenizer | null = null;
  let tokenizerPromise: Promise<LinderaTokenizer | null> | null = null;
  let downloadPromise: Promise<boolean> | null = null;
  let downloadAbort: AbortController | null = null;
  let linderaModulePromise: Promise<LinderaModule | null> | null = null;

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

  async function matchCachedWasm(): Promise<Response | null> {
    const cache = await openCache();
    if (!cache) return null;
    try {
      return (await cache.match(LINDERA_WASM_URL)) ?? null;
    } catch {
      return null;
    }
  }

  async function loadLinderaModule(): Promise<LinderaModule | null> {
    if (!linderaModulePromise) {
      linderaModulePromise = loadModule(LINDERA_ESM_URL)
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
    const cached = await matchCachedWasm();
    if (cached) {
      const lenHeader = Number(cached.headers.get('content-length'));
      const sizeBytes = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : LINDERA_WASM_BYTES;
      return publish({
        status: 'ready',
        loadedBytes: sizeBytes,
        totalBytes: sizeBytes,
        progress: 1,
        sizeBytes,
        error: null,
      });
    }
    // A tokenizer built this session keeps working even when the cache copy couldn't be saved.
    if (tokenizer) return state;
    return publish({
      status: 'not-downloaded',
      loadedBytes: 0,
      totalBytes: LINDERA_WASM_BYTES,
      progress: null,
      sizeBytes: null,
      error: null,
    });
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
    return bytes;
  }

  function download(): Promise<boolean> {
    if (downloadPromise) return downloadPromise;

    downloadPromise = (async () => {
      const existing = await matchCachedWasm();
      if (existing) {
        const lenHeader = Number(existing.headers.get('content-length'));
        const sizeBytes = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : LINDERA_WASM_BYTES;
        publish({
          status: 'ready',
          loadedBytes: sizeBytes,
          totalBytes: sizeBytes,
          progress: 1,
          sizeBytes,
          error: null,
        });
        return true;
      }

      // The glue only comes from jsDelivr, so load it first: if it's blocked, a 45 MB download could never build.
      if (!(await loadLinderaModule())) {
        publish({
          status: 'failed',
          loadedBytes: 0,
          totalBytes: LINDERA_WASM_BYTES,
          progress: null,
          sizeBytes: null,
          error: 'Could not load the dictionary loader',
        });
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
        publish({
          status: 'not-downloaded',
          loadedBytes: 0,
          totalBytes: LINDERA_WASM_BYTES,
          progress: null,
          sizeBytes: null,
          error: null,
        });
        return false;
      }

      if (!bytes) {
        const message = lastError instanceof Error ? lastError.message : 'Download failed';
        publish({
          status: 'failed',
          loadedBytes: 0,
          totalBytes: LINDERA_WASM_BYTES,
          progress: null,
          sizeBytes: null,
          error: message,
        });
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
          if (cache) await cache.put(LINDERA_WASM_URL, cachedResponse);
        } catch (error) {
          // A full storage quota only costs the next session a re-download; this session can still romanize.
          logger.warn('[Liquid Lyrics] Could not cache Japanese dictionary:', error);
        }
        publish({
          status: 'ready',
          loadedBytes: bytes.byteLength,
          totalBytes: bytes.byteLength,
          progress: 1,
          sizeBytes: bytes.byteLength,
          error: null,
        });
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Initialization failed';
        logger.warn('[Liquid Lyrics] Lindera initialization failed:', error);
        publish({
          status: 'failed',
          loadedBytes: 0,
          totalBytes: LINDERA_WASM_BYTES,
          progress: null,
          sizeBytes: null,
          error: message,
        });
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
      const cached = await matchCachedWasm();
      if (!cached) {
        if (!downloadPromise && state.status === 'unknown') {
          publish({
            status: 'not-downloaded',
            loadedBytes: 0,
            totalBytes: LINDERA_WASM_BYTES,
            progress: null,
            sizeBytes: null,
            error: null,
          });
        }
        return null;
      }
      try {
        const built = await buildTokenizerFromSource(cached);
        tokenizer = built;
        const lenHeader = Number(cached.headers.get('content-length'));
        const sizeBytes = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : LINDERA_WASM_BYTES;
        publish({
          status: 'ready',
          loadedBytes: sizeBytes,
          totalBytes: sizeBytes,
          progress: 1,
          sizeBytes,
          error: null,
        });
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
    const cache = await openCache();
    if (cache) {
      try {
        await cache.delete(LINDERA_WASM_URL);
      } catch (error) {
        logger.warn('[Liquid Lyrics] Failed to remove cached Lindera dictionary:', error);
      }
    }
    publish({
      status: 'not-downloaded',
      loadedBytes: 0,
      totalBytes: LINDERA_WASM_BYTES,
      progress: null,
      sizeBytes: null,
      error: null,
    });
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
