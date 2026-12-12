import { isRecord } from '../types/types';

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SPOTIFY_ID = /^[0-9A-Za-z]{22}$/;
const ISRC = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
const ISRC_TIMEOUT_MS = 1500;
const MAX_CACHED_ISRCS = 100;

export function normalizeIsrc(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/-/g, '').trim().toUpperCase();
  return ISRC.test(cleaned) ? cleaned : undefined;
}

export function spotifyIdToGid(id: string): string | null {
  if (!SPOTIFY_ID.test(id)) return null;
  let value = 0n;
  for (const ch of id) {
    value = value * 62n + BigInt(BASE62.indexOf(ch));
  }
  const hex = value.toString(16);
  // Real Spotify GIDs are 16 bytes; reject synthetic base62 values that overflow 128 bits.
  return hex.length <= 32 ? hex.padStart(32, '0') : null;
}

export function parseSpotifyIsrc(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.external_id)) return undefined;
  for (const entry of body.external_id) {
    if (!isRecord(entry)) continue;
    if (typeof entry.type === 'string' && entry.type.toLowerCase() === 'isrc') {
      const isrc = normalizeIsrc(entry.id);
      if (isrc) return isrc;
    }
  }
  return undefined;
}

export type IsrcResolver = (
  id: string | undefined,
  signal?: AbortSignal,
) => string | undefined | Promise<string | undefined>;

export function createSpotifyIsrcLookup(
  getApi = () => globalThis.Spicetify?.Platform?.RequestBuilder,
): IsrcResolver {
  const cache = new Map<string, string>();
  const pending = new Map<string, Promise<string | undefined>>();

  return (id: string | undefined, signal?: AbortSignal) => {
    if (!id || signal?.aborted) return undefined;
    const cached = cache.get(id);
    if (cached) return cached;
    const gid = spotifyIdToGid(id);
    if (!gid) return undefined;
    const api = getApi();
    const builder = typeof api?.getInstance === 'function' ? api.getInstance() : api;
    const buildRequest = typeof builder?.build === 'function' ? () => builder.build!() : null;
    if (!buildRequest) return undefined;

    const inFlight = pending.get(id);
    if (inFlight) return inFlight;

    const timeout = AbortSignal.timeout(ISRC_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let rejectOnAbort: (() => void) | null = null;

    const request = Promise.resolve()
      .then(() => {
        const aborted = new Promise<never>((_, reject) => {
          rejectOnAbort = () => reject(new DOMException('ISRC request aborted', 'AbortError'));
          requestSignal.addEventListener('abort', rejectOnAbort, { once: true });
        });
        let built = buildRequest()
          .withHost('https://spclient.wg.spotify.com')
          .withPath(`/metadata/4/track/${gid}`);
        // Request JSON so spclient does not answer with raw protobuf bytes.
        if (typeof built.withHeaders === 'function') {
          built = built.withHeaders([['Accept', 'application/json']]);
        }
        if (typeof built.withEndpointIdentifier === 'function') {
          built = built.withEndpointIdentifier('/metadata/4/track/{gid}');
        }
        if (typeof built.withAbortSignal === 'function') {
          built = built.withAbortSignal(requestSignal);
        }
        return Promise.race([built.send(), aborted]);
      })
      .then(response => {
        if (requestSignal.aborted) return undefined;
        const isrc = parseSpotifyIsrc(response?.body);
        if (isrc) {
          if (cache.size >= MAX_CACHED_ISRCS) cache.delete(cache.keys().next().value!);
          cache.set(id, isrc);
        }
        return isrc;
      })
      .catch(() => undefined)
      .finally(() => {
        if (rejectOnAbort) requestSignal.removeEventListener('abort', rejectOnAbort);
        pending.delete(id);
      });

    pending.set(id, request);
    return request;
  };
}

export const lookupSpotifyIsrc = createSpotifyIsrcLookup();
