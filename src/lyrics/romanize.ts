import type { LyricsLine, LyricsResult, LyricsSegment } from '../types/types';
import { logger } from '../utils/logger';

export type RomanizeLanguage = 'ko' | 'zh' | 'yue';
export type ModuleLoader = (url: string) => Promise<unknown>;

// Pinned single-file ESM modules loaded on demand so none of their dictionaries inflate the extension bundle.
export const ROMANIZER_CDN_URLS: Readonly<Record<RomanizeLanguage, string>> = {
  ko: 'https://cdn.jsdelivr.net/npm/koroman@1.0.16/+esm',
  zh: 'https://cdn.jsdelivr.net/npm/pinyin-pro@3.29.5/+esm',
  yue: 'https://cdn.jsdelivr.net/npm/to-jyutping@3.1.1/+esm',
};

const HANGUL = /\p{Script=Hangul}/u;
const HANGUL_RUN = /\p{Script=Hangul}+/gu;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAN = /\p{Script=Han}/u;
const HAN_RUN = /\p{Script=Han}+/gu;
const WORD_CHAR = /[\p{L}\p{N}]/u;
// Cantonese-only words that almost never appear in Mandarin lyrics.
const CANTONESE_HINT = /[嘅咗佢唔喺啲冇嘢咁嗰睇]/u;

type TextConverter = (run: string) => string;

function isBackgroundSegment(segment: LyricsSegment): boolean {
  return segment.role === 'x-bg' || segment.role === 'background';
}

function leadTextOf(line: LyricsLine): string {
  if (!line.segments.some(isBackgroundSegment)) return line.text;
  const lead = line.segments.filter(segment => !isBackgroundSegment(segment))
    .map(segment => segment.text).join('').trim();
  return lead || line.text;
}

function replaceHanRuns(text: string, convertRun: TextConverter): string {
  return text.replace(HAN_RUN, (run, offset: number, full: string) => {
    const converted = convertRun(run).replace(/\s+/g, ' ').trim();
    if (!converted) return run;
    const before = offset > 0 ? full[offset - 1] : '';
    const after = full[offset + run.length] ?? '';
    const padLeft = before && WORD_CHAR.test(before) ? ' ' : '';
    const padRight = after && WORD_CHAR.test(after) ? ' ' : '';
    return `${padLeft}${converted}${padRight}`;
  });
}

function extractConverter(language: RomanizeLanguage, mod: unknown): TextConverter | null {
  if (!mod || typeof mod !== 'object') return null;
  const record = mod as Record<string, unknown>;
  const fallback = record.default && typeof record.default === 'object'
    ? record.default as Record<string, unknown> : null;
  if (language === 'ko') {
    const fn = typeof record.romanize === 'function' ? record.romanize
      : typeof fallback?.romanize === 'function' ? fallback.romanize : null;
    return fn ? (run: string) => String((fn as (text: string) => unknown)(run)) : null;
  }
  if (language === 'zh') {
    const fn = typeof record.pinyin === 'function' ? record.pinyin
      : typeof fallback?.pinyin === 'function' ? fallback.pinyin : null;
    return fn ? (run: string) => String((fn as (text: string, options: { toneType: 'none' }) => unknown)(run, { toneType: 'none' })) : null;
  }
  const fn = typeof record.getJyutpingText === 'function' ? record.getJyutpingText
    : typeof fallback?.getJyutpingText === 'function' ? fallback.getJyutpingText : null;
  return fn
    ? (run: string) => String((fn as (text: string) => unknown)(run)).replace(/[1-6]/g, '')
    : null;
}

/** Detects which CDN romanizers are needed for a lyric result (skipping tracks that already have romanization or Japanese). */
export function detectRomanizeLanguages(result: LyricsResult | null): RomanizeLanguage[] {
  if (!result || result.instrumental || result.romanization || !result.lines.length) return [];
  const texts = result.lines.map(leadTextOf);
  const hasHangul = texts.some(text => HANGUL.test(text));
  const hasKana = texts.some(text => KANA.test(text));
  const hasHan = texts.some(text => HAN.test(text));
  const langTag = result.lang?.trim().toLowerCase() ?? '';
  const isJapanese = hasKana || langTag === 'ja' || langTag.startsWith('ja-');

  const languages: RomanizeLanguage[] = [];
  if (hasHangul) languages.push('ko');
  // Avoid loading a Chinese dictionary for a stray Hanja character inside a Korean line.
  const hasChineseLine = hasHan && (!hasHangul || texts.some(text => HAN.test(text) && !HANGUL.test(text)));
  if (hasChineseLine && !isJapanese) {
    const isCantonese = langTag === 'yue' || langTag.startsWith('yue-') || langTag === 'zh-hk' ||
      texts.some(text => CANTONESE_HINT.test(text));
    languages.push(isCantonese ? 'yue' : 'zh');
  }
  return languages;
}

export function needsRomanization(result: LyricsResult | null): boolean {
  return detectRomanizeLanguages(result).length > 0;
}

function defaultLoadModule(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url);
}

export function createRomanizer(loadModule: ModuleLoader = defaultLoadModule) {
  const converters = new Map<RomanizeLanguage, Promise<TextConverter | null>>();

  function loadConverter(language: RomanizeLanguage): Promise<TextConverter | null> {
    const cached = converters.get(language);
    if (cached) return cached;
    const loading = loadModule(ROMANIZER_CDN_URLS[language]).then(mod => {
      const converter = extractConverter(language, mod);
      if (!converter) converters.delete(language);
      return converter;
    }).catch((error: unknown) => {
      // Drop failed loads so coming back online or playing the next song can retry.
      converters.delete(language);
      logger.warn(`[Liquid Lyrics] Romanizer (${language}) unavailable:`, error);
      return null;
    });
    converters.set(language, loading);
    return loading;
  }

  return async function romanizeLyrics(result: LyricsResult): Promise<LyricsResult | null> {
    const languages = detectRomanizeLanguages(result);
    if (!languages.length) return null;

    const loaded = new Map<RomanizeLanguage, TextConverter>();
    await Promise.all(languages.map(async language => {
      const converter = await loadConverter(language);
      if (converter) loaded.set(language, converter);
    }));
    if (!loaded.size) return null;

    const ko = loaded.get('ko');
    const han = loaded.get('yue') ?? loaded.get('zh');
    let romanizedCount = 0;

    const lines = result.lines.map(line => {
      const source = leadTextOf(line);
      const lineHasHangul = Boolean(ko && HANGUL.test(source));
      const lineHasHan = Boolean(han && HAN.test(source));
      if (!lineHasHangul && !lineHasHan) return line;

      let out = source;
      try {
        // Replace Hangul runs only so English words keep their original casing and punctuation.
        if (lineHasHangul && ko) out = out.replace(HANGUL_RUN, run => ko(run));
        if (lineHasHan && han) out = replaceHanRuns(out, han);
      } catch {
        return line;
      }

      const cleaned = out.replace(/[ \t]{2,}/g, ' ').trim();
      // Never show a half-converted line with target-script characters left behind.
      if (!cleaned || cleaned === source || (lineHasHangul && HANGUL.test(cleaned)) || (lineHasHan && HAN.test(cleaned))) {
        return line;
      }
      romanizedCount++;
      return { ...line, roman: cleaned };
    });

    if (romanizedCount === 0) return null;
    return { ...result, romanization: 'liquid-lyrics', lines };
  };
}

export const romanizeLyrics = createRomanizer();
