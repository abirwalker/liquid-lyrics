import type { LyricsQuery, LyricsResult } from '../types/types';
import { getSongwriters } from '../types/types';
import { logger as defaultLogger } from '../utils/logger';
import { ProviderUnavailable } from '../lyrics/providers/request';
import { lookupSpotifyIsrc, type IsrcResolver } from './isrc';

// Short outages (a server restart, a network switch) usually clear within seconds.
const RETRY_DELAYS_MS = [5000, 20000];

export interface LyricsLogger {
  info(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export function extractQuery(item: unknown): LyricsQuery | null {
  if (!item || typeof item !== 'object') return null;
  const raw = item as Record<string, any>;

  const meta = raw.metadata;
  if (meta?.is_advertisement === 'true' || meta?.is_advertisement === true) {
    return null;
  }

  const song = (typeof raw.name === 'string' && raw.name.trim()) ||
               (typeof meta?.title === 'string' && meta.title.trim()) || '';

  let artist = '';
  if (Array.isArray(raw.artists) && raw.artists.length > 0) {
    artist = raw.artists
      .map((a: any) => (typeof a?.name === 'string' ? a.name.trim() : ''))
      .filter(Boolean)
      .join(', ');
  }
  if (!artist && typeof meta?.artist_name === 'string') {
    artist = meta.artist_name.trim();
  }

  if (!song || !artist) return null;

  const album = (typeof raw.album?.name === 'string' && raw.album.name.trim()) ||
                (typeof meta?.album_title === 'string' && meta.album_title.trim()) ||
                undefined;

  let durationMs: number | undefined;
  if (typeof raw.duration?.milliseconds === 'number' && Number.isSafeInteger(raw.duration.milliseconds)) {
    durationMs = raw.duration.milliseconds;
  } else if (meta?.duration) {
    const parsed = Number(meta.duration);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      durationMs = parsed;
    }
  }

  let spotifyId: string | undefined;
  if (typeof raw.uri === 'string' && raw.uri.startsWith('spotify:track:')) {
    const parts = raw.uri.split(':');
    if (parts[2]) spotifyId = parts[2];
  }

  const imageUri = typeof meta?.image_url === 'string' && meta.image_url.startsWith('spotify:image:')
    ? meta.image_url
    : undefined;

  return {
    song,
    artist,
    album,
    durationMs,
    spotifyId,
    imageUri,
  };
}


export interface LyricsControllerOptions {
  logger?: LyricsLogger;
  onLyricsLoaded?: (result: LyricsResult | null, query: LyricsQuery) => void;
  retryDelaysMs?: readonly number[];
  resolveIsrc?: IsrcResolver;
}

type LoadOptions = { force?: boolean; skipCache?: boolean; probeAll?: boolean; attempt?: number };

export interface LyricsState {
  readonly item: unknown;
  readonly query: LyricsQuery | null;
  readonly status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'unreachable' | 'error';
  readonly result: LyricsResult | null;
  readonly error: string | null;
}

export function createLyricsController(
  fetcher: (query: LyricsQuery, signal?: AbortSignal) => Promise<LyricsResult | null>,
  loggerOrOptions: LyricsLogger | LyricsControllerOptions = defaultLogger,
) {
  const logger: LyricsLogger =
    typeof (loggerOrOptions as any)?.info === 'function'
      ? (loggerOrOptions as LyricsLogger)
      : (loggerOrOptions as LyricsControllerOptions)?.logger ?? defaultLogger;

  const callbacks =
    typeof (loggerOrOptions as any)?.info === 'function'
      ? {}
      : (loggerOrOptions as LyricsControllerOptions);

  const retryDelaysMs = callbacks.retryDelaysMs ?? RETRY_DELAYS_MS;
  const resolveIsrc = callbacks.resolveIsrc ?? lookupSpotifyIsrc;
  let activeUri: string | null = null;
  let activeAbort: AbortController | null = null;
  let cancelRetry: (() => void) | null = null;
  let state: LyricsState = Object.freeze({ item: null, query: null, status: 'idle', result: null, error: null });
  const subscribers = new Set<(state: LyricsState) => void>();

  function notify(subscriber: (state: LyricsState) => void) {
    try {
      subscriber(state);
    } catch (error) {
      logger.error('[Liquid Lyrics] View update failed:', error);
    }
  }

  function publish(next: LyricsState) {
    state = Object.freeze(next);
    const published = state;
    for (const subscriber of [...subscribers]) {
      if (state !== published) break;
      if (subscribers.has(subscriber)) notify(subscriber);
    }
  }

  function subscribe(subscriber: (state: LyricsState) => void) {
    subscribers.add(subscriber);
    notify(subscriber);
    return () => { subscribers.delete(subscriber); };
  }

  function setSongwriters(query: LyricsQuery, names: string[]) {
    const songwriters = getSongwriters(names);
    if (state.query !== query || !state.result || state.result.instrumental ||
        state.result.songwriters?.length || !songwriters.length) return;
    publish({ ...state, result: { ...state.result, songwriters } });
  }

  function setRomanization(query: LyricsQuery, romanized: LyricsResult) {
    if (state.query !== query || !state.result || state.result.instrumental ||
        state.result.romanization || !romanized.romanization) return;
    publish({ ...state, result: { ...romanized,
      ...(state.result.songwriters ? { songwriters: state.result.songwriters } : {}) } });
  }

  function clearRomanization() {
    if (!state.result || state.result.romanization !== 'liquid-lyrics') return;
    const { romanization: _r, ...rest } = state.result;
    const lines = rest.lines.map(({ roman: _lineRoman, ...line }) => ({
      ...line,
      segments: line.segments.map(({ roman: _segRoman, ...segment }) => segment),
    }));
    publish({ ...state, result: { ...rest, lines } });
  }

  // After the timed retries run out, coming back online still retries once more.
  function scheduleRetry(item: unknown, options: LoadOptions) {
    const attempt = options.attempt ?? 0;
    const retry = () => {
      cancelRetry?.();
      void loadTrack(item, { ...options, force: true, attempt: attempt + 1 });
    };
    const delay = retryDelaysMs[attempt];
    const timer = delay === undefined ? undefined : setTimeout(retry, delay);
    const events = typeof window === 'undefined' ? null : window;
    events?.addEventListener('online', retry);
    cancelRetry = () => {
      clearTimeout(timer);
      events?.removeEventListener('online', retry);
      cancelRetry = null;
    };
  }

  async function loadTrack(item: unknown, options: LoadOptions = {}): Promise<LyricsResult | null> {
    const raw = item as Record<string, any> | null;
    const uri = typeof raw?.uri === 'string' ? raw.uri : null;

    if (!options.force && uri && uri === activeUri) {
      return null;
    }
    cancelRetry?.();

    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }

    activeUri = uri;

    const extracted = extractQuery(item);
    const baseQuery: LyricsQuery | null = extracted && (options.skipCache || options.probeAll)
      ? { ...extracted, ...(options.skipCache ? { skipCache: true } : {}), ...(options.probeAll ? { probeAll: true } : {}) }
      : extracted;
    const abort = baseQuery ? new AbortController() : null;
    activeAbort = abort;
    // A retry keeps the current message on screen instead of flashing the loading state.
    if (!options.attempt) publish({ item, query: baseQuery, status: baseQuery ? 'loading' : 'idle', result: null, error: null });

    if (!baseQuery || !abort || abort.signal.aborted || activeAbort !== abort) {
      return null;
    }

    let query = baseQuery;
    if (!query.isrc && query.spotifyId) {
      let isrc: string | undefined;
      try {
        const resolved = resolveIsrc(query.spotifyId, abort.signal);
        isrc = resolved instanceof Promise ? await resolved : resolved;
      } catch {
        isrc = undefined;
      }
      if (abort.signal.aborted || activeAbort !== abort) return null;
      if (isrc) query = { ...query, isrc };
    }

    const actionLabel = options.attempt ? `Retry ${options.attempt}` : options.force ? 'Refetching track' : 'Track changed';
    logger.info(`[Liquid Lyrics] ${actionLabel}: ${query.artist} - ${query.song}`);
    logger.info('[Liquid Lyrics] Fetching lyrics for:', {
      song: query.song,
      artist: query.artist,
      album: query.album,
      durationMs: query.durationMs,
      spotifyId: query.spotifyId,
      isrc: query.isrc,
    });

    try {
      const result = await fetcher(query, abort.signal);
      if (abort.signal.aborted) return null;

      if (!result) {
        logger.info(`[Liquid Lyrics] No lyrics found for "${query.song}" by ${query.artist}`);
      } else if (result.instrumental) {
        const cacheLabel = result.cached ? ' [cached]' : '';
        logger.info(`[Liquid Lyrics] Instrumental track (provided by: ${result.source}${cacheLabel})`);
        logger.info('[Liquid Lyrics] Lyrics data:', result);
      } else {
        const wordLines = result.lines.filter((l) => l.timing === 'word').length;
        const syncedLines = result.lines.filter((l) => l.timing === 'line').length;
        const lineCount = result.lines.length;
        const timingDesc = wordLines > 0 ? `${wordLines}/${lineCount} word-synced lines`
          : syncedLines > 0 ? `${syncedLines}/${lineCount} line-synced lines`
            : `${lineCount} static lines`;
        const cacheLabel = result.cached ? ' [cached]' : '';
        logger.info(`[Liquid Lyrics] Lyrics provided by: ${result.source}${cacheLabel} (${timingDesc})`);
        logger.info('[Liquid Lyrics] Lyrics data:', result);
      }

      publish({ item, query, status: result ? 'ready' : 'unavailable', result, error: null });
      if (!abort.signal.aborted) callbacks.onLyricsLoaded?.(result, query);
      return result;
    } catch (error: any) {
      if (!abort.signal.aborted) {
        if (error instanceof ProviderUnavailable) {
          logger.info(`[Liquid Lyrics] Lyrics servers unreachable for "${query.song}", will retry:`, error.message);
          scheduleRetry(item, options);
        } else {
          logger.error(`[Liquid Lyrics] Error fetching lyrics for "${query.song}":`, error?.message ?? error);
        }
        publish({ item, query, status: error instanceof ProviderUnavailable ? 'unreachable' : 'error', result: null,
          error: error instanceof Error ? error.message : String(error) });
        callbacks.onLyricsLoaded?.(null, query);
      }
      return null;
    } finally {
      if (activeAbort === abort) {
        activeAbort = null;
      }
    }
  }

  async function onTrackChange(item: unknown) {
    await loadTrack(item);
  }

  async function refetch(item: unknown = state.item, probeAll = true): Promise<LyricsResult | null> {
    if (!item) return null;
    return loadTrack(item, { force: true, skipCache: true, probeAll });
  }

  function destroy() {
    cancelRetry?.();
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    activeUri = null;
    publish({ item: null, query: null, status: 'idle', result: null, error: null });
    subscribers.clear();
  }

  return {
    onTrackChange,
    refetch,
    destroy,
    getState: () => state,
    subscribe,
    setSongwriters,
    setRomanization,
    clearRomanization,
  };
}

export function initPlayerListener(
  controller: ReturnType<typeof createLyricsController>,
  spicetify: any = (globalThis as any).Spicetify,
) {
  if (!spicetify?.Player) {
    throw new Error('Spicetify.Player is not available');
  }

  const handler = (event?: any) => {
    const item = event?.data?.item ?? spicetify.Player.data?.item;
    controller.onTrackChange(item);
  };

  spicetify.Player.addEventListener('songchange', handler);

  const currentItem = spicetify.Player.data?.item;
  if (currentItem) {
    controller.onTrackChange(currentItem);
  }

  return () => {
    spicetify.Player.removeEventListener('songchange', handler);
    controller.destroy();
  };
}
