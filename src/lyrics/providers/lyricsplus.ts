import type { LyricsLine, LyricsProvider, LyricsQuery, LyricsResult, LyricsSegment } from '../../types/types';
import { isRecord, isValidResult, normalizeCollapsedTiming, getSongwriters } from '../../types/types';
import { cleanTitle, getPrimaryArtist } from '../cleaner';
import { normalizeMatchText, scoreCandidate } from './matching';
import { fetchFrom, rethrowIfUnreachable } from './request';

const API = 'https://lyricsplus.binimum.org/v2/lyrics/get';

function milliseconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function durationMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value * 1000);
  if (typeof value !== 'string' || !/^\d+(?::[0-5]?\d){1,2}(?:\.\d+)?$/.test(value)) return undefined;
  return Math.round(value.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000);
}

function lineFromBody(value: unknown): LyricsLine | null {
  if (!isRecord(value) || typeof value.text !== 'string' || !value.text.trim()) return null;
  const text = value.text;
  const startMs = milliseconds(value.time);
  const duration = milliseconds(value.duration);
  const endMs = startMs !== null && duration !== null ? startMs + duration : null;
  const rawSyllables = Array.isArray(value.syllabus) ? value.syllabus : [];
  const segments: LyricsSegment[] = rawSyllables.filter(isRecord).map(syllable => {
    const start = milliseconds(syllable.time);
    const length = milliseconds(syllable.duration);
    return {
      text: typeof syllable.text === 'string' ? syllable.text : '',
      startMs: start,
      endMs: start !== null && length !== null ? start + length : null,
      role: null,
    };
  });
  const wordTimed = startMs !== null && segments.length > 0 &&
    segments.every(segment => segment.text && segment.startMs !== null && segment.endMs !== null) &&
    segments.map(segment => segment.text).join('') === text;
  return {
    text,
    timing: startMs === null ? 'none' : wordTimed ? 'word' : 'line',
    startMs,
    endMs,
    segments: wordTimed ? segments : [{ text, startMs: null, endMs: null, role: null }],
    agent: null,
  };
}

export function adaptLyricsPlus(body: unknown, query: LyricsQuery): LyricsResult | null {
  if (!isRecord(body) || !Array.isArray(body.lyrics)) return null;
  const metadata = isRecord(body.metadata) ? body.metadata : null;
  if (!metadata) return null;
  const title = typeof metadata.title === 'string' ? metadata.title : '';
  const artist = typeof metadata.artist === 'string' ? metadata.artist : '';
  const album = typeof metadata.album === 'string' ? metadata.album : '';
  if (scoreCandidate(query, {
    titles: [title], artists: [artist], albums: album ? [album] : [],
    durationMs: durationMs(metadata.totalDuration),
  }) === null) return null;
  const lines = body.lyrics.map(lineFromBody).filter((line): line is LyricsLine => line !== null);
  lines.sort((a, b) => (a.startMs ?? Number.MAX_SAFE_INTEGER) - (b.startMs ?? Number.MAX_SAFE_INTEGER));
  const songwriters = getSongwriters(metadata.songWriters);
  const result: LyricsResult = { source: 'lyricsplus', instrumental: false, lines,
    ...(songwriters.length ? { songwriters } : {}) };
  return isValidResult(result) ? normalizeCollapsedTiming(result) : null;
}

function matchesBroadResult(
  body: unknown, title: string, originalTitle: string, artists: string, expectedDurationMs: number | null,
): boolean {
  if (!isRecord(body) || !isRecord(body.metadata)) return false;
  const metadata = body.metadata;
  const actualDurationMs = durationMs(metadata.totalDuration);
  const actualTitle = typeof metadata.title === 'string' && typeof metadata.artist === 'string'
    ? normalizeMatchText(cleanTitle(stripArtistCredit(metadata.title, artists))) : '';
  return (actualTitle === normalizeMatchText(title) || actualTitle === normalizeMatchText(originalTitle)) &&
    typeof metadata.artist === 'string' &&
    normalizeMatchText(getPrimaryArtist(metadata.artist)) === normalizeMatchText(getPrimaryArtist(artists)) &&
    (expectedDurationMs === null || (actualDurationMs !== undefined &&
      Math.abs(actualDurationMs - expectedDurationMs) <= 4000));
}

function stripArtistCredit(song: string, artist: string): string {
  const credit = /\s+\(([^()]+)\)$/.exec(song);
  if (!credit) return song;
  const splitArtists = (value: string) => value.split(/\s*(?:,|&|;|\b(?:feat|ft|with)\.?\s+)\s*/i)
    .map(normalizeMatchText).filter(Boolean);
  const artists = splitArtists(artist);
  const credited = splitArtists(credit[1]);
  return credited.length > 0 && credited.every(name => artists.includes(name))
    ? song.slice(0, credit.index).trim() : song;
}

function alternateApostropheTitle(title: string): string | null {
  if (/[’‘]/.test(title)) return title.replace(/[’‘]/g, "'");
  if (title.includes("'")) return title.replace(/'/g, '’');
  return null;
}

function lookupTitle(song: string, album: string | undefined, artist: string): string {
  const title = cleanTitle(stripArtistCredit(song.trim(), artist));
  const parts = /^(.*)\s+[-–—]\s+(.+)$/.exec(title) ??
    /^(.*)\s+\(([^()]+)\)$/.exec(title) ?? /^(.*)\s+\[([^\[\]]+)\]$/.exec(title);
  if (!parts || !parts[1].trim()) return title;
  const suffix = normalizeMatchText(parts[2]);
  const normalizedAlbum = normalizeMatchText(album);
  if (!suffix || /\b(?:version|mix|edit|remix|stripped|acoustic|live|instrumental|karaoke|sped up|slowed|rework|vip|demo)\b/.test(suffix)) return title;
  const releaseTitle = album?.replace(/\s+(?:[-–—]\s*(?:single|ep)|\((?:single|ep)\))\s*$/i, '');
  const singleTitleMatches = releaseTitle !== album &&
    normalizeMatchText(releaseTitle) === normalizeMatchText(parts[1]);
  const albumHasSoundtrack = /\b(?:soundtrack|original motion picture score)\b/.test(normalizedAlbum) &&
    ` ${normalizedAlbum} `.includes(` ${suffix} `);
  return singleTitleMatches || albumHasSoundtrack || normalizedAlbum === suffix || normalizedAlbum.startsWith(`${suffix} `)
    ? parts[1].trim() : title;
}

export function createLyricsPlusProvider(): LyricsProvider {
  return {
    id: 'lyricsplus',
    async fetch(query: LyricsQuery, signal?: AbortSignal): Promise<LyricsResult | null> {
      const title = lookupTitle(query.song, query.album, query.artist);
      const artist = getPrimaryArtist(query.artist.trim());
      if (!title || !artist || signal?.aborted) return null;
      const originalTitle = stripArtistCredit(query.song, query.artist);
      const expectedDurationMs = typeof query.durationMs === 'number' &&
        Number.isFinite(query.durationMs) && query.durationMs > 0
        ? query.durationMs : null;
      const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000);
      const lookup = async (candidateTitle: string): Promise<LyricsResult | null> => {
        const params = new URLSearchParams({ title: candidateTitle, artist });
        const response = await fetchFrom('lyricsplus', `${API}?${params}`, { signal: deadline, credentials: 'omit' }, signal);
        if (!response.ok) return null;
        const body: unknown = await response.json();
        if (!matchesBroadResult(body, candidateTitle, originalTitle, query.artist, expectedDurationMs)) return null;
        const result = adaptLyricsPlus(body, query);
        return deadline.aborted ? null : result;
      };
      try {
        const first = await lookup(title);
        if (first || deadline.aborted) return first;
        // Apple titles in LyricsPlus mix ASCII and curly apostrophes, so retry once with the other form on a miss.
        const alternate = alternateApostropheTitle(title);
        return alternate ? await lookup(alternate) : null;
      } catch (error) {
        rethrowIfUnreachable('lyricsplus', error, deadline, signal);
        return null;
      }
    },
  };
}
