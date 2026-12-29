export interface LyricsSegment {
  text: string;
  startMs: number | null;
  endMs: number | null;
  role: string | null;
  roman?: string;
}

export interface LyricsLine {
  text: string;
  timing: 'word' | 'line' | 'none';
  startMs: number | null;
  endMs: number | null;
  segments: LyricsSegment[];
  agent: string | null;
  roman?: string;
}

export interface LyricsResult {
  source: string;
  instrumental: boolean;
  lines: LyricsLine[];
  cached?: boolean;
  songwriters?: string[];
  /** Who romanized the lyrics, for the credits line. */
  romanization?: 'apple' | 'liquid-lyrics';
  /** Language tag from the lyric file (e.g. TTML xml:lang), used to pick a romanizer. */
  lang?: string;
}

export interface LyricsQuery {
  song: string;
  artist: string;
  album?: string;
  durationMs?: number;
  spotifyId?: string;
  isrc?: string;
  imageUri?: string;
  skipCache?: boolean;
  probeAll?: boolean;
}

export interface LyricsProvider {
  readonly id: string;
  fetch(query: LyricsQuery, signal?: AbortSignal): Promise<LyricsResult | null>;
}

export function stripRomanization({ romanization: _credit, ...result }: LyricsResult): LyricsResult {
  const lines = result.lines.map(({ roman: _lineRoman, ...line }) => ({
    ...line,
    segments: line.segments.map(({ roman: _segRoman, ...segment }) => segment),
  }));
  return { ...result, lines };
}

export function hasSyncedLyrics(result: LyricsResult): boolean {
  return !result.instrumental && result.lines.some(line => line.timing !== 'none');
}

export function hasCollapsedTiming(result: LyricsResult): boolean {
  const timed = result.lines.filter(line => line.timing !== 'none');
  return timed.length > 1 && timed.every(line => line.startMs === 0 &&
    line.segments.every(segment => segment.startMs === null || segment.startMs === 0)) &&
    (timed.length > 2 || timed.every(line => line.endMs === null || line.endMs === 0));
}

export function normalizeCollapsedTiming(result: LyricsResult): LyricsResult {
  if (!hasCollapsedTiming(result)) return result;
  return { ...result, lines: result.lines.map(line => ({
    ...line, timing: 'none', startMs: null, endMs: null,
    segments: [{ text: line.text, startMs: null, endMs: null, role: null }],
  })) };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function getSongwriters(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((name): name is string => typeof name === 'string')
    .map(name => name.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validRange(start: unknown, end: unknown): boolean {
  return (start === null || isTime(start)) &&
    (end === null || (isTime(start) && isTime(end) && end >= start));
}

export function isValidResult(value: unknown): value is LyricsResult {
  if (!isRecord(value) || typeof value.source !== 'string' || !value.source.trim() ||
      typeof value.instrumental !== 'boolean' || !Array.isArray(value.lines)) return false;
  if (value.songwriters !== undefined && (!Array.isArray(value.songwriters) ||
      !value.songwriters.every(name => typeof name === 'string' && name.trim()))) return false;
  if (value.romanization !== undefined && value.romanization !== 'apple' && value.romanization !== 'liquid-lyrics') return false;
  if (value.lang !== undefined && (typeof value.lang !== 'string' || !value.lang.trim())) return false;
  if (value.instrumental) return value.lines.length === 0;
  if (!value.lines.length) return false;
  let previousStart = -1;
  for (const line of value.lines) {
    if (!isRecord(line) || typeof line.text !== 'string' || !line.text.trim() ||
        typeof line.timing !== 'string' || !['word', 'line', 'none'].includes(line.timing) ||
        !validRange(line.startMs, line.endMs) ||
        !(line.agent === null || typeof line.agent === 'string') ||
        !(line.roman === undefined || typeof line.roman === 'string') ||
        !Array.isArray(line.segments) || !line.segments.length) return false;
    if ((line.timing === 'none') !== (line.startMs === null)) return false;
    if (isTime(line.startMs)) {
      if (line.startMs < previousStart) return false;
      previousStart = line.startMs;
    }
    let text = '';
    let timedText = false;
    for (const segment of line.segments) {
      if (!isRecord(segment) || typeof segment.text !== 'string' || !segment.text ||
          !validRange(segment.startMs, segment.endMs) ||
          !(segment.role === null || typeof segment.role === 'string') ||
          !(segment.roman === undefined || typeof segment.roman === 'string')) return false;
      if (line.timing !== 'word' && segment.startMs !== null) return false;
      if (segment.text.trim() && segment.startMs !== null) timedText = true;
      text += segment.text;
    }
    if (text !== line.text || (line.timing === 'word' && !timedText)) return false;
  }
  return true;
}
