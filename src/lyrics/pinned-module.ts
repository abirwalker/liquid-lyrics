import { logger } from '../utils/logger';

/**
 * A file from one exact npm package version, pinned to the SHA-256 of the bytes published on npm.
 * jsDelivr's /npm/ and unpkg both serve package files unchanged, so either mirror must match the pin.
 */
export interface PinnedFile {
  readonly name: string;
  /** Mirrors tried in order; a mirror whose copy fails the hash check is skipped. */
  readonly urls: readonly string[];
  /**
   * Base64 SHA-256 of the file inside the npm tarball. When moving to a new version, take it from
   * the file in `npm pack <pkg>@<version>`: `openssl dgst -sha256 -binary <file> | base64`.
   */
  readonly sha256: string;
}

export interface PinnedModule extends PinnedFile {
  /** `umd` files run with a CommonJS shim, so they export instead of writing a global. */
  readonly format: 'esm' | 'umd';
}

export type PinnedModuleLoader = (module: PinnedModule) => Promise<unknown>;

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

const MODULE_TIMEOUT_MS = 30_000;

export function npmFileUrls(pkg: string, path: string): readonly string[] {
  return [`https://cdn.jsdelivr.net/npm/${pkg}/${path}`, `https://unpkg.com/${pkg}/${path}`];
}

export async function sha256Base64(data: BufferSource): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function matchesPin(data: BufferSource, sha256: string): Promise<boolean> {
  try {
    return (await sha256Base64(data)) === sha256;
  } catch (error) {
    // Without Web Crypto nothing can be checked, so nothing is trusted.
    logger.warn('[Liquid Lyrics] Could not hash a download:', error);
    return false;
  }
}

export interface PinnedFetchDeps {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

/** Downloads a pinned file and returns its bytes only when they match the pin. */
export async function fetchPinnedFile(file: PinnedFile, deps: PinnedFetchDeps = {}): Promise<Uint8Array<ArrayBuffer>> {
  const fetchFn = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  let lastError: unknown = null;
  for (const url of file.urls) {
    if (deps.signal?.aborted) break;
    try {
      const response = await fetchFn(url, { signal: deps.signal ?? AbortSignal.timeout(MODULE_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!(await matchesPin(bytes, file.sha256))) {
        throw new IntegrityError(`${file.name} from ${url} does not match its pinned SHA-256`);
      }
      return bytes;
    } catch (error) {
      lastError = error;
      logger.warn(`[Liquid Lyrics] ${file.name} could not be used from ${url}:`, error);
    }
  }
  throw lastError ?? new Error(`${file.name} download was cancelled`);
}

const UMD_SHIM_HEAD = 'const module = { exports: {} }; const exports = module.exports;\n';
const UMD_SHIM_TAIL = '\nexport default module.exports;\n';

export function moduleSource(module: PinnedModule, bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes);
  return module.format === 'umd' ? `${UMD_SHIM_HEAD}${text}${UMD_SHIM_TAIL}` : text;
}

/** Runs checked source from a blob: URL, so the code that runs is exactly the code that was hashed. */
export async function importSource(source: string): Promise<unknown> {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface PinnedModuleLoaderDeps extends PinnedFetchDeps {
  importSource?: (source: string) => Promise<unknown>;
}

export function createPinnedModuleLoader(deps: PinnedModuleLoaderDeps = {}): PinnedModuleLoader {
  const run = deps.importSource ?? importSource;
  return async module => run(moduleSource(module, await fetchPinnedFile(module, deps)));
}

export const loadPinnedModule = createPinnedModuleLoader();
