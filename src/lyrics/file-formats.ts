import type { LyricsLine as Line, LyricsSegment as Segment, LyricsResult } from '../types/types';
import { isValidResult, normalizeCollapsedTiming } from '../types/types';
import { fromLRC, fromPlain, fromTTML } from './formats';

/** Source of lyrics the user added from a file; formats.ts gives TTML from it container timing. */
export const USER_FILE_SOURCE = 'file';
// Apple's longest word-timed TTML with romanization is well under 1 MB; anything far bigger isn't lyrics.
export const MAX_LYRICS_FILE_BYTES = 2 * 1024 * 1024;

export type LyricsFileFormat = 'ttml' | 'lrc' | 'enhanced-lrc' | 'srt' | 'vtt' | 'yrc' | 'qrc' | 'lys' | 'text';

export const LYRICS_FILE_FORMAT_NAMES: Record<LyricsFileFormat, string> = {
  ttml: 'TTML', lrc: 'LRC', 'enhanced-lrc': 'enhanced LRC', srt: 'SRT', vtt: 'WebVTT',
  yrc: 'YRC', qrc: 'QRC', lys: 'LYS', text: 'plain text',
};

// .xml covers QRC files saved as their XML wrapper and TTML saved with a generic extension.
export const LYRICS_FILE_EXTENSIONS = ['.ttml', '.xml', '.lrc', '.elrc', '.srt', '.vtt', '.yrc', '.qrc', '.lys', '.txt'];

export interface LyricsFile {
  format: LyricsFileFormat;
  result: LyricsResult;
}

// A word whose time is known, with the text it covers. Spaces around it become their own untimed
// segments, the way TTML files keep the spaces between spans.
type TimedPiece = { text: string; startMs: number | null; endMs: number | null };

function pieceSegments(pieces: TimedPiece[]): Segment[] {
  const segments: Segment[] = [];
  for (const piece of pieces) {
    const [, lead, word, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(piece.text.replace(/\s+/g, ' '))!;
    if (lead) segments.push({ text: lead, startMs: null, endMs: null, role: null });
    if (word) segments.push({ text: word, startMs: piece.startMs, endMs: piece.endMs, role: null });
    if (trail) segments.push({ text: trail, startMs: null, endMs: null, role: null });
  }
  while (segments.length && !segments[0].text.trim()) segments.shift();
  while (segments.length && !segments[segments.length - 1].text.trim()) segments.pop();
  // Two pieces can each bring a space, so neighbouring untimed spaces become one.
  return segments.filter((segment, i) => !(segment.startMs === null && segment.text === ' ' &&
    segments[i - 1]?.startMs === null && segments[i - 1]?.text === ' '));
}

function wordLine(pieces: TimedPiece[], agent: string | null = null, role: string | null = null): Line | null {
  // Backing vocals keep the role on their spaces too, as TTML spans pass it to the text inside them.
  const segments = pieceSegments(pieces).map(segment => ({ ...segment, role }));
  const timed = segments.filter(segment => segment.startMs !== null);
  if (!timed.length) return null;
  const startMs = Math.min(...timed.map(segment => segment.startMs!));
  const ends = timed.map(segment => segment.endMs);
  const endMs = ends.every(end => end !== null) ? Math.max(...ends as number[]) : null;
  return { text: segments.map(segment => segment.text).join(''), timing: 'word', startMs, endMs, segments, agent };
}

function staticLine(text: string, startMs: number, endMs: number | null): Line {
  return { text, timing: 'line', startMs, endMs, agent: null, segments: [{ text, startMs: null, endMs: null, role: null }] };
}

function finish(source: string, lines: Line[]): LyricsResult | null {
  lines.sort((a, b) => a.startMs! - b.startMs!);
  const result = { source, instrumental: false, lines };
  return isValidResult(result) ? normalizeCollapsedTiming(result) : null;
}

// LRC stamps: [mm:ss.xx]; enhanced LRC adds <mm:ss.xx> before each word, and some editors write the
// word stamps in square brackets instead.
const LRC_TIME = '(\\d+):([0-5]?\\d(?:\\.\\d+)?)';
const LRC_PREFIX = new RegExp(`^(?:\\[${LRC_TIME}\\])+`);
const LRC_WORD_STAMP = new RegExp(`<${LRC_TIME}>|\\[${LRC_TIME}\\]`, 'g');

function lrcTime(minutes: string, seconds: string, offset: number): number {
  return Math.max(0, Math.round((Number(minutes) * 60 + Number(seconds)) * 1000) - offset);
}

export function fromEnhancedLRC(source: string, input: unknown, durationMs?: number): LyricsResult | null {
  if (typeof input !== 'string' || !/<\d+:\d+(?:\.\d+)?>|\][^\s[][^[\n]*\[\d+:\d+/.test(input)) return null;
  const offset = Number(/\[offset:([+-]?\d+)\]/i.exec(input)?.[1] ?? 0);
  if (!Number.isSafeInteger(offset)) return null;
  const lines: Array<{ line: Line; open: boolean }> = [];
  const boundaries: number[] = [];
  for (const raw of input.split(/\r?\n/)) {
    const trimmed = raw.trim();
    const prefix = LRC_PREFIX.exec(trimmed)?.[0];
    if (!prefix) continue;
    const starts = [...prefix.matchAll(new RegExp(`\\[${LRC_TIME}\\]`, 'g'))].map(stamp => lrcTime(stamp[1], stamp[2], offset));
    boundaries.push(...starts);
    let rest = trimmed.slice(prefix.length);
    // A2 extension voice tags; v2 is the duet voice the renderer already knows.
    const voice = /^v(\d+):\s*/i.exec(rest);
    if (voice) rest = rest.slice(voice[0].length);
    const stamps = [...rest.matchAll(LRC_WORD_STAMP)];
    if (!stamps.length) {
      const text = rest.trim();
      if (text) for (const startMs of starts) lines.push({ line: staticLine(text, startMs, null), open: true });
      continue;
    }
    // Word stamps are absolute, so a line repeated under several prefixes keeps the first.
    const pieces: TimedPiece[] = [{ text: rest.slice(0, stamps[0].index), startMs: starts[0], endMs: null }];
    stamps.forEach((stamp, i) => {
      const startMs = lrcTime(stamp[1] ?? stamp[3], stamp[2] ?? stamp[4], offset);
      pieces[pieces.length - 1].endMs = startMs;
      const end = i + 1 < stamps.length ? stamps[i + 1].index : rest.length;
      pieces.push({ text: rest.slice(stamp.index! + stamp[0].length, end), startMs, endMs: null });
    });
    // A closing stamp with no word after it ends the line's last word.
    const open = pieces[pieces.length - 1].text.trim() !== '';
    const line = wordLine(open ? pieces : pieces.slice(0, -1), voice ? `v${voice[1]}` : null);
    if (line) {
      lines.push({ line, open });
      boundaries.push(...(open ? [] : [pieces[pieces.length - 1].startMs!]));
    }
  }
  boundaries.sort((a, b) => a - b);
  for (const { line, open } of lines) {
    if (!open) continue;
    const lastStart = Math.max(line.startMs!, ...line.segments.map(segment => segment.startMs ?? 0));
    const next = boundaries.find(boundary => boundary > lastStart) ??
      (typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs > lastStart ? durationMs : null);
    line.endMs = next;
    const last = [...line.segments].reverse().find(segment => segment.startMs !== null);
    if (line.timing === 'word' && last && last.endMs === null) last.endMs = next;
  }
  return finish(source, lines.map(({ line }) => line));
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|lrm|rlm);/gi, (_, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(Number(lower.slice(1)));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '' } as Record<string, string>)[lower];
  });
}

// SRT writes 00:01:02,500 and WebVTT 00:01:02.500 or 01:02.500.
function subtitleTime(value: string): number | null {
  const match = /^(?:(\d+):)?([0-5]?\d):([0-5]?\d)[.,](\d{1,3})$/.exec(value.trim());
  if (!match) return null;
  const milliseconds = ((Number(match[1] ?? 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 +
    Number(match[4].padEnd(3, '0'));
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

export function fromSubtitles(source: string, input: unknown): LyricsResult | null {
  if (typeof input !== 'string') return null;
  const lines: Line[] = [];
  for (const block of input.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    const rows = block.split('\n');
    const cue = rows.findIndex(row => row.includes('-->'));
    if (cue < 0) continue;
    const [from, to] = rows[cue].split('-->');
    const startMs = subtitleTime(from);
    // WebVTT puts cue settings such as "align:start" after the end time.
    const endMs = subtitleTime(to?.trim().split(/\s+/)[0] ?? '');
    if (startMs === null || endMs === null || endMs < startMs) return null;
    // A cue wrapped over several rows is one sung line.
    const body = rows.slice(cue + 1).join(' ');
    // WebVTT karaoke cues mark each word with <00:01:02.500>; other tags (<i>, <v Singer>) are styling.
    const stamps = [...body.matchAll(/<((?:\d+:)?[0-5]?\d:[0-5]?\d\.\d{1,3})>/g)];
    const clean = (text: string) => decodeEntities(text.replace(/<[^>]*>/g, ''));
    if (stamps.length) {
      const pieces: TimedPiece[] = [{ text: clean(body.slice(0, stamps[0].index)), startMs, endMs: null }];
      stamps.forEach((stamp, i) => {
        const wordStart = subtitleTime(stamp[1]) ?? startMs;
        pieces[pieces.length - 1].endMs = wordStart;
        const end = i + 1 < stamps.length ? stamps[i + 1].index : body.length;
        pieces.push({ text: clean(body.slice(stamp.index! + stamp[0].length, end)), startMs: wordStart, endMs });
      });
      const line = wordLine(pieces);
      if (line) lines.push({ ...line, startMs, endMs: Math.max(endMs, line.endMs ?? endMs) });
      continue;
    }
    const text = clean(body).replace(/\s+/g, ' ').trim();
    if (text) lines.push(staticLine(text, startMs, endMs));
  }
  return finish(source, lines);
}

type KaraokeStamp = { index: number; length: number; startMs: number; endMs: number };

function karaokeStamps(text: string, pattern: RegExp): KaraokeStamp[] {
  return [...text.matchAll(pattern)].map(stamp => ({
    index: stamp.index!, length: stamp[0].length,
    startMs: Number(stamp[1]), endMs: Number(stamp[1]) + Number(stamp[2]),
  }));
}

// YRC (NetEase) times each word before its text: [lineStart,duration](start,duration,0)word.
// QRC (QQ Music) and LYS (Lyricify Syllable) time it after: word(start,duration).
function karaokeLine(body: string, stamps: KaraokeStamp[], timeBefore: boolean, agent: string | null = null,
  role: string | null = null): Line | null {
  const pieces = stamps.map((stamp, i): TimedPiece => {
    const from = timeBefore ? stamp.index + stamp.length : (i ? stamps[i - 1].index + stamps[i - 1].length : 0);
    const to = timeBefore ? (stamps[i + 1]?.index ?? body.length) : stamp.index;
    return { text: body.slice(from, to), startMs: stamp.startMs, endMs: stamp.endMs };
  });
  return wordLine(pieces, agent, role);
}

function fromBracketedLines(source: string, input: unknown, wordStamp: RegExp, timeBefore: boolean): LyricsResult | null {
  if (typeof input !== 'string') return null;
  const lines: Line[] = [];
  for (const raw of input.split(/\r?\n/)) {
    // Tags such as [ti:Title] and NetEase's JSON credit lines ({"t":0,"c":[...]}) aren't sung.
    const match = /^\[(\d+),(\d+)\](.*)$/.exec(raw.trim());
    if (!match) continue;
    const startMs = Number(match[1]);
    const endMs = startMs + Number(match[2]);
    const stamps = karaokeStamps(match[3], wordStamp);
    const line = stamps.length ? karaokeLine(match[3], stamps, timeBefore) : null;
    if (line) lines.push({ ...line, startMs: Math.min(startMs, line.startMs!), endMs: Math.max(endMs, line.endMs ?? endMs) });
    else if (!stamps.length && match[3].trim()) lines.push(staticLine(match[3].trim(), startMs, endMs));
  }
  return finish(source, lines);
}

export function fromYRC(source: string, input: unknown): LyricsResult | null {
  return fromBracketedLines(source, input, /\((\d+),(\d+),-?\d+\)/g, true);
}

export function fromQRC(source: string, input: unknown): LyricsResult | null {
  return fromBracketedLines(source, input, /\((\d+),(\d+)\)/g, false);
}

// Lyricify's line properties: 2 and 5 are the second singer, 3 to 5 are backing vocals.
const LYS_DUET = new Set(['2', '5']);
const LYS_BACKGROUND = new Set(['3', '4', '5']);

export function fromLYS(source: string, input: unknown): LyricsResult | null {
  if (typeof input !== 'string') return null;
  const lines: Line[] = [];
  for (const raw of input.split(/\r?\n/)) {
    const match = /^\[(\d*)\](.*)$/.exec(raw.trim());
    if (!match) continue;
    const stamps = karaokeStamps(match[2], /\((\d+),(\d+)\)/g);
    const line = stamps.length ? karaokeLine(match[2], stamps, false,
      LYS_DUET.has(match[1]) ? 'v2' : null, LYS_BACKGROUND.has(match[1]) ? 'x-bg' : null) : null;
    if (line) lines.push(line);
  }
  return finish(source, lines);
}

/**
 * Reads a lyrics file the user picked. The format comes from the text itself, since files are often
 * saved with the wrong extension; plain text is only taken from a .txt file or one without an extension.
 */
export function parseLyricsFile(name: string, input: string, durationMs?: number): LyricsFile | null {
  if (input.includes('\u0000')) return null;
  let text = input.replace(/^\uFEFF/, '');
  // QQ Music saves QRC lyrics inside an XML wrapper, as one attribute.
  const wrapped = /<QrcInfos[\s>][\s\S]*?LyricContent="([^"]*)"/.exec(text);
  if (wrapped) text = decodeEntities(wrapped[1]);
  const read = (format: LyricsFileFormat, result: LyricsResult | null): LyricsFile | null =>
    result ? { format, result } : null;
  if (/^\s*</.test(text)) return /<tt[\s>]/.test(text) ? read('ttml', fromTTML(USER_FILE_SOURCE, text.trim())) : null;
  if (/^\s*WEBVTT/.test(text)) return read('vtt', fromSubtitles(USER_FILE_SOURCE, text));
  if (/^[\d:.,]+[ \t]*-->/m.test(text)) return read('srt', fromSubtitles(USER_FILE_SOURCE, text));
  if (/^\[\d+,\d+\]\(\d+,\d+,-?\d+\)/m.test(text)) return read('yrc', fromYRC(USER_FILE_SOURCE, text));
  if (/^\[\d+,\d+\][^\n]*\(\d+,\d+\)/m.test(text)) return read('qrc', fromQRC(USER_FILE_SOURCE, text));
  if (/^\[\d*\][^\n]*\(\d+,\d+\)/m.test(text)) return read('lys', fromLYS(USER_FILE_SOURCE, text));
  if (/^\s*\[\d+:\d/m.test(text)) {
    return read('enhanced-lrc', fromEnhancedLRC(USER_FILE_SOURCE, text, durationMs)) ??
      read('lrc', fromLRC(USER_FILE_SOURCE, text, durationMs));
  }
  const extension = /\.[^./\\]+$/.exec(name.toLowerCase())?.[0] ?? '';
  return extension === '.txt' || extension === '' ? read('text', fromPlain(USER_FILE_SOURCE, text)) : null;
}
