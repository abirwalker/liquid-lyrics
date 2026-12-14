import type { LyricsLine, LyricsResult, LyricsSegment } from '../types/types';
import { logger } from '../utils/logger';
import { linderaStore, type LinderaTokenizer } from './lindera-store';
import { loadPinnedModule, npmFileUrls, type PinnedModule, type PinnedModuleLoader } from './pinned-module';
import { romanizeJapaneseLine, WANAKANA_MODULE, type KanaToRomajiFn } from './romanize-jp';

export type RomanizeLanguage = 'ja' | 'ko' | 'zh' | 'yue';
export type ModuleLoader = PinnedModuleLoader;

export interface JapaneseRomanizerDeps {
  loadTokenizer(): Promise<LinderaTokenizer | null>;
  loadToRomaji(): Promise<KanaToRomajiFn | null>;
}

// Single-file builds loaded on demand so none of their dictionaries inflate the extension bundle.
// Each is pinned to the SHA-256 of the file published on npm; a copy that doesn't match never runs.
export const ROMANIZER_MODULES: Readonly<Record<Exclude<RomanizeLanguage, 'ja'>, PinnedModule>> = {
  ko: {
    name: 'koroman@1.0.16',
    urls: npmFileUrls('koroman@1.0.16', 'src/koroman.core.js'),
    sha256: '7BiR71Wm7JLR/ZRH6V+bC6mxLKqkCQc3jpqGPXvfvX4=',
    format: 'esm',
  },
  zh: {
    name: 'pinyin-pro@3.29.5',
    urls: npmFileUrls('pinyin-pro@3.29.5', 'dist/index.js'),
    sha256: 'pIgXNHB2is4HTDxP/7uIDoNSOzqpWYqBR8kw5/LVx9w=',
    format: 'umd',
  },
  yue: {
    name: 'to-jyutping@3.1.1',
    urls: npmFileUrls('to-jyutping@3.1.1', 'dist/index.mjs'),
    sha256: 'GY5s4JSD7SaPx784Ncno39bGjbpjXDZEFiQ8PEZc2gs=',
    format: 'esm',
  },
};

const HANGUL = /\p{Script=Hangul}/u;
const HANGUL_RUN = /\p{Script=Hangul}+/gu;
const PURE_HANGUL = /^\p{Script=Hangul}+$/u;
const HANGUL_END_SPACE = /^\p{Script=Hangul}+\s+$/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAN = /\p{Script=Han}/u;
const HAN_RUN = /\p{Script=Han}+/gu;
const PURE_HAN = /^\p{Script=Han}+$/u;
const HAN_END_SPACE = /^\p{Script=Han}+\s+$/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const JAMO_SYLLABLE = /[\u1100-\u1112]?[\u1161-\u1175][\u11A8-\u11C2]?/g;
// Cantonese-only words that almost never appear in Mandarin lyrics.
const CANTONESE_HINT = /[嘅咗佢唔喺啲冇嘢咁嗰睇]/u;

interface LanguageRomanizer {
  convertRun(run: string): string;
  /** Per-character or per-syllable romanization for a continuous Hangul/Han run when 1-to-1 aligned. */
  convertUnits?(run: string): string[] | null;
}

function isBackgroundSegment(segment: LyricsSegment): boolean {
  return segment.role === 'x-bg' || segment.role === 'background';
}

function leadTextOf(line: LyricsLine): string {
  if (!line.segments.some(isBackgroundSegment)) return line.text;
  const lead = line.segments.filter(segment => !isBackgroundSegment(segment))
    .map(segment => segment.text).join('').trim();
  return lead || line.text;
}

function replaceHanRuns(text: string, convertRun: (run: string) => string): string {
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

function extractRomanizer(language: Exclude<RomanizeLanguage, 'ja'>, mod: unknown): LanguageRomanizer | null {
  if (!mod || typeof mod !== 'object') return null;
  const record = mod as Record<string, unknown>;
  const fallback = record.default && typeof record.default === 'object'
    ? record.default as Record<string, unknown> : null;
  const pick = (name: string) =>
    typeof record[name] === 'function' ? record[name] as (...args: any[]) => unknown
      : typeof fallback?.[name] === 'function' ? fallback[name] as (...args: any[]) => unknown : null;

  if (language === 'ko') {
    const romanize = pick('romanize');
    if (!romanize) return null;
    const splitJamos = pick('splitHangulToJamos');
    const applyRules = pick('applyPronunciationRules');
    const applyMapping = pick('applyRomanMapping');
    const convertRun = (run: string) => String(romanize(run));
    const convertUnits = splitJamos && applyRules && applyMapping ? (run: string): string[] | null => {
      const split = splitJamos(run) as { jamoString?: unknown } | null;
      if (typeof split?.jamoString !== 'string') return null;
      const pronounced = String(applyRules(split.jamoString));
      const syllables = pronounced.match(JAMO_SYLLABLE);
      if (!syllables || syllables.length !== [...run].length) return null;
      const mapped = syllables.map(syllable => String(applyMapping(syllable)));
      return mapped.join('') === convertRun(run) ? mapped : null;
    } : undefined;
    return { convertRun, convertUnits };
  }

  if (language === 'zh') {
    const pinyin = pick('pinyin');
    if (!pinyin) return null;
    return {
      convertRun: (run: string) => String(pinyin(run, { toneType: 'none' })),
      convertUnits: (run: string) => {
        const list = pinyin(run, { toneType: 'none', type: 'array' });
        if (!Array.isArray(list) || list.length !== [...run].length) return null;
        const units = list.map(item => String(item).trim());
        return units.every(Boolean) ? units : null;
      },
    };
  }

  const getJyutpingText = pick('getJyutpingText');
  if (!getJyutpingText) return null;
  const getJyutpingList = pick('getJyutpingList');
  return {
    convertRun: (run: string) => String(getJyutpingText(run)).replace(/[1-6]/g, ''),
    convertUnits: getJyutpingList ? (run: string) => {
      const list = getJyutpingList(run);
      if (!Array.isArray(list) || list.length !== [...run].length) return null;
      const units = list.map(entry => Array.isArray(entry) && typeof entry[1] === 'string'
        ? entry[1].replace(/[1-6]/g, '').trim() : '');
      return units.every(Boolean) ? units : null;
    } : undefined,
  };
}

function romanizeText(text: string, ko: LanguageRomanizer | undefined, han: LanguageRomanizer | undefined): string | null {
  const hasHangul = Boolean(ko && HANGUL.test(text));
  const hasHan = Boolean(han && HAN.test(text));
  if (!hasHangul && !hasHan) return null;

  let out = text;
  try {
    // Replace Hangul runs only so English words keep their original casing and punctuation.
    if (hasHangul && ko) out = out.replace(HANGUL_RUN, run => ko.convertRun(run));
    if (hasHan && han) out = replaceHanRuns(out, han.convertRun);
  } catch {
    return null;
  }

  const cleaned = out.replace(/[ \t]{2,}/g, ' ').trim();
  // Never show a half-converted line with target-script characters left behind.
  if (!cleaned || cleaned === text || (hasHangul && HANGUL.test(cleaned)) || (hasHan && HAN.test(cleaned))) {
    return null;
  }
  return cleaned;
}

function romanizeWordSegments(
  segments: LyricsSegment[],
  ko: LanguageRomanizer | undefined,
  han: LanguageRomanizer | undefined,
): LyricsSegment[] {
  const updated = segments.map(segment => ({ ...segment }));
  const assignGroup = (indices: number[], romanizer: LanguageRomanizer, joinWith: string) => {
    const pieces = indices.map(index => updated[index].text.trim());
    const joined = pieces.join('');
    let units: string[] | null = null;
    try {
      units = romanizer.convertUnits?.(joined) ?? null;
    } catch {
      units = null;
    }
    if (units && units.length === [...joined].length) {
      let cursor = 0;
      for (let k = 0; k < indices.length; k++) {
        const count = [...pieces[k]].length;
        const slice = units.slice(cursor, cursor + count).join(joinWith).trim();
        cursor += count;
        if (slice) updated[indices[k]].roman = slice;
      }
      return;
    }
    let full = '';
    try {
      full = romanizer.convertRun(joined).replace(/\s+/g, ' ').trim();
    } catch {
      return;
    }
    if (!full || HANGUL.test(full) || HAN.test(full)) return;
    updated[indices[0]].roman = full;
    for (let k = 1; k < indices.length; k++) updated[indices[k]].roman = '';
  };

  for (let i = 0; i < updated.length; i++) {
    const segment = updated[i];
    if (segment.startMs === null || !segment.text.trim()) continue;
    const isBg = isBackgroundSegment(segment);

    // Group adjacent pure-Hangul or pure-Han timed spans so syllable-split words keep pronunciation and polyphone context.
    if (ko && PURE_HANGUL.test(segment.text)) {
      const group = [i];
      while (i + 1 < updated.length && updated[i + 1].startMs !== null && isBackgroundSegment(updated[i + 1]) === isBg) {
        if (PURE_HANGUL.test(updated[i + 1].text)) group.push(++i);
        else if (HANGUL_END_SPACE.test(updated[i + 1].text)) { group.push(++i); break; }
        else break;
      }
      if (group.length > 1) {
        assignGroup(group, ko, '');
        continue;
      }
    } else if (han && PURE_HAN.test(segment.text)) {
      const group = [i];
      while (i + 1 < updated.length && updated[i + 1].startMs !== null && isBackgroundSegment(updated[i + 1]) === isBg) {
        if (PURE_HAN.test(updated[i + 1].text)) group.push(++i);
        else if (HAN_END_SPACE.test(updated[i + 1].text)) { group.push(++i); break; }
        else break;
      }
      if (group.length > 1) {
        assignGroup(group, han, ' ');
        continue;
      }
    }

    const trimmed = segment.text.trim();
    const converted = romanizeText(trimmed, ko, han);
    if (converted) segment.roman = converted;
  }
  return updated;
}

/** Detects which CDN romanizers are needed for a lyric result (skipping tracks that already have romanization). */
export function detectRomanizeLanguages(result: LyricsResult | null): RomanizeLanguage[] {
  if (!result || result.instrumental || result.romanization || !result.lines.length) return [];
  const texts = result.lines.map(leadTextOf);
  const hasHangul = texts.some(text => HANGUL.test(text));
  const hasKana = texts.some(text => KANA.test(text));
  const hasHan = texts.some(text => HAN.test(text));
  const langTag = result.lang?.trim().toLowerCase() ?? '';
  // A stylistic の in a few lines of a Chinese song must not switch the whole track to Japanese.
  const cjkLines = texts.filter(text => HAN.test(text) || KANA.test(text)).length;
  const kanaLines = texts.filter(text => KANA.test(text)).length;
  const isJapanese = (hasKana && kanaLines >= cjkLines * 0.2) || langTag === 'ja' || langTag.startsWith('ja-');

  const languages: RomanizeLanguage[] = [];
  if (isJapanese && (hasKana || hasHan)) languages.push('ja');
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

export function needsJapaneseDictionary(result: LyricsResult | null): boolean {
  return detectRomanizeLanguages(result).includes('ja');
}

function extractToRomaji(mod: unknown): KanaToRomajiFn | null {
  if (!mod || typeof mod !== 'object') return null;
  const record = mod as Record<string, unknown>;
  const fallback = record.default && typeof record.default === 'object'
    ? record.default as Record<string, unknown> : null;
  const fn = typeof record.toRomaji === 'function' ? record.toRomaji
    : typeof fallback?.toRomaji === 'function' ? fallback.toRomaji : null;
  return fn ? (kana: string) => String((fn as (input: string) => unknown)(kana)) : null;
}

export function createRomanizer(
  loadModule: ModuleLoader = loadPinnedModule,
  japaneseDeps?: JapaneseRomanizerDeps,
) {
  const romanizers = new Map<Exclude<RomanizeLanguage, 'ja'>, Promise<LanguageRomanizer | null>>();
  let wanakanaPromise: Promise<KanaToRomajiFn | null> | null = null;

  function loadRomanizer(language: Exclude<RomanizeLanguage, 'ja'>): Promise<LanguageRomanizer | null> {
    const cached = romanizers.get(language);
    if (cached) return cached;
    const loading = loadModule(ROMANIZER_MODULES[language]).then(mod => {
      const romanizer = extractRomanizer(language, mod);
      if (!romanizer) romanizers.delete(language);
      return romanizer;
    }).catch((error: unknown) => {
      // Drop failed loads so coming back online or playing the next song can retry.
      romanizers.delete(language);
      logger.warn(`[Liquid Lyrics] Romanizer (${language}) unavailable:`, error);
      return null;
    });
    romanizers.set(language, loading);
    return loading;
  }

  function loadToRomaji(): Promise<KanaToRomajiFn | null> {
    if (japaneseDeps) return japaneseDeps.loadToRomaji();
    if (!wanakanaPromise) {
      wanakanaPromise = loadModule(WANAKANA_MODULE)
        .then(mod => {
          const fn = extractToRomaji(mod);
          if (!fn) wanakanaPromise = null;
          return fn;
        })
        .catch((error: unknown) => {
          wanakanaPromise = null;
          logger.warn('[Liquid Lyrics] Romanizer (wanakana) unavailable:', error);
          return null;
        });
    }
    return wanakanaPromise;
  }

  async function loadJapanese(): Promise<{ tokenizer: LinderaTokenizer; toRomaji: KanaToRomajiFn } | null> {
    // Only uses an already-downloaded dictionary; never starts the ~45 MB download silently.
    const tokenizer = await (japaneseDeps ? japaneseDeps.loadTokenizer() : linderaStore.loadCachedTokenizer());
    if (!tokenizer) return null;
    const toRomaji = await loadToRomaji();
    if (!toRomaji) return null;
    return { tokenizer, toRomaji };
  }

  return async function romanizeLyrics(result: LyricsResult): Promise<LyricsResult | null> {
    const languages = detectRomanizeLanguages(result);
    if (!languages.length) return null;

    const wantJa = languages.includes('ja');
    const nonJa = languages.filter((lang): lang is Exclude<RomanizeLanguage, 'ja'> => lang !== 'ja');

    const loaded = new Map<Exclude<RomanizeLanguage, 'ja'>, LanguageRomanizer>();
    let jp: { tokenizer: LinderaTokenizer; toRomaji: KanaToRomajiFn } | null = null;

    await Promise.all([
      ...nonJa.map(async language => {
        const romanizer = await loadRomanizer(language);
        if (romanizer) loaded.set(language, romanizer);
      }),
      ...(wantJa ? [loadJapanese().then(ready => { jp = ready; })] : []),
    ]);
    if (!loaded.size && !jp) return null;

    const ko = loaded.get('ko');
    const han = loaded.get('yue') ?? loaded.get('zh');
    let romanizedCount = 0;

    const lines = result.lines.map(line => {
      if (jp) {
        const jpLine = romanizeJapaneseLine(line, jp.tokenizer, jp.toRomaji);
        if (jpLine) {
          romanizedCount++;
          return jpLine;
        }
      }
      if (!ko && !han) return line;
      const source = leadTextOf(line);
      const lineRoman = romanizeText(source, ko, han);
      if (!lineRoman) return line;
      romanizedCount++;
      if (line.timing === 'word') {
        const segments = romanizeWordSegments(line.segments, ko, han);
        return { ...line, roman: lineRoman, segments };
      }
      return { ...line, roman: lineRoman };
    });

    if (romanizedCount === 0) return null;
    return { ...result, romanization: 'liquid-lyrics', lines };
  };
}

export const romanizeLyrics = createRomanizer();
