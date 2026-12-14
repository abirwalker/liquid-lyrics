import type { LyricsLine, LyricsSegment } from '../types/types';
import type { LinderaToken, LinderaTokenizer } from './lindera-store';
import { npmFileUrls, type PinnedModule } from './pinned-module';

export const WANAKANA_MODULE: PinnedModule = {
  name: 'wanakana@5.3.1',
  urls: npmFileUrls('wanakana@5.3.1', 'esm/index.js'),
  sha256: '+pz9H4QeVwlNpVqzctAiRid7ouL6ssdxcV3Cgk1OeF8=',
  format: 'esm',
};

export type KanaToRomajiFn = (kana: string) => string;

export type TokenRelationship =
  | 'independent'
  | 'prefix'
  | 'suffix'
  | 'inflection'
  | 'connective'
  | 'auxiliary'
  | 'bound-particle'
  | 'dependent-verb';

export interface TokenReading {
  text: string;
  pos?: string;
  posDetail1?: string;
  baseForm?: string;
  attachNext?: boolean;
  relationshipToPrevious?: TokenRelationship;
}

export interface LineCharReading {
  kana: string;
  tokenIndex: number;
}

export interface LineReading {
  chars: LineCharReading[];
  tokens: TokenReading[];
}

const O_ROW = new Set([...'オコゴソゾトドノホボポモヨョロヲォ']);
const E_ROW = new Set([...'エケゲセゼテデネヘベペメレェ']);
const VOWEL_KATAKANA = 'アイウエオ';
const INFLECTABLE_POS = new Set(['動詞', '形容詞', '助動詞']);
const OPENING_PUNCTUATION = new Set([
  '「', '『', '（', '［', '｛', '〈', '《', '〔', '【', '｢', '(', '[', '{', '<',
]);
const NANI_FOLLOWERS = new Set(['を', 'も', 'か']);
const DIGIT_TOKEN = /^[0-9０-９]+$/;
const HAS_JAPANESE_SCRIPT = /[\u2e80-\u2eff\u2f00-\u2fd5\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff々]/;
const JP_KANA_OR_PUNCT_RUN = /[\u3040-\u30ff\u3000-\u303f\uff01-\uff60ー]+/g;
const LEFTOVER_JP = /[\u2e80-\u2eff\u2f00-\u2fd5\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff々]/;
const CJK_RADICAL = /[\u2e80-\u2eff\u2f00-\u2fd5]/g;
const SMALL_YOON = /[ゃゅょぁぃぅぇぉャュョァィゥェォ]/g;
// Standard Hepburn readings for modern kana digraphs where wanakana emits archaic forms (e.g. di->dei, fe->fye).
const EXTENDED_KANA_ROMAJI: Readonly<Record<string, string>> = {
  ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo',
  てぃ: 'ti', でぃ: 'di', とぅ: 'tu', どぅ: 'du',
  うぃ: 'wi', うぇ: 'we', うぉ: 'wo',
  しぇ: 'she', じぇ: 'je', ちぇ: 'che',
  つぁ: 'tsa', つぃ: 'tsi', つぇ: 'tse', つぉ: 'tso',
  ゔぁ: 'va', ゔぃ: 'vi', ゔぇ: 've', ゔぉ: 'vo',
};
const EXTENDED_KANA_RE = /(っ)?(ふ[ぁぃぇぉ]|[てで]ぃ|[とど]ぅ|う[ぃぇぉ]|[しじち]ぇ|つ[ぁぃぇぉ]|ゔ[ぁぃぇぉ])/g;

const VOWEL_OF: Record<string, string> = {
  ぁ: 'あ', あ: 'あ', か: 'あ', が: 'あ', さ: 'あ', ざ: 'あ', た: 'あ', だ: 'あ',
  な: 'あ', は: 'あ', ば: 'あ', ぱ: 'あ', ま: 'あ', や: 'あ', ゃ: 'あ', ら: 'あ',
  わ: 'あ', ゎ: 'あ',
  ぃ: 'い', い: 'い', き: 'い', ぎ: 'い', し: 'い', じ: 'い', ち: 'い', ぢ: 'い',
  に: 'い', ひ: 'い', び: 'い', ぴ: 'い', み: 'い', り: 'い',
  ぅ: 'う', う: 'う', く: 'う', ぐ: 'う', す: 'う', ず: 'う', つ: 'う', づ: 'う',
  ぬ: 'う', ふ: 'う', ぶ: 'う', ぷ: 'う', む: 'う', ゆ: 'う', ゅ: 'う', る: 'う',
  ぇ: 'え', え: 'え', け: 'え', げ: 'え', せ: 'え', ぜ: 'え', て: 'え', で: 'え',
  ね: 'え', へ: 'え', べ: 'え', ぺ: 'え', め: 'え', れ: 'え',
  ぉ: 'お', お: 'お', こ: 'お', ご: 'お', そ: 'お', ぞ: 'お', と: 'お', ど: 'お',
  の: 'お', ほ: 'お', ぼ: 'お', ぽ: 'お', も: 'お', よ: 'お', ょ: 'お', ろ: 'お',
};

const HOMOPHONE_ANCHORS: Record<string, string> = {
  ず: '[ずづ]',
  づ: '[ずづ]',
  じ: '[じぢ]',
  ぢ: '[じぢ]',
};

const DIGITS_KANA = ['ぜろ', 'いち', 'に', 'さん', 'よん', 'ご', 'ろく', 'なな', 'はち', 'きゅう'];
const HUNDREDS_KANA = ['', 'ひゃく', 'にひゃく', 'さんびゃく', 'よんひゃく', 'ごひゃく', 'ろっぴゃく', 'ななひゃく', 'はっぴゃく', 'きゅうひゃく'];
const THOUSANDS_KANA = ['', 'せん', 'にせん', 'さんぜん', 'よんせん', 'ごせん', 'ろくせん', 'ななせん', 'はっせん', 'きゅうせん'];

export function isKanji(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  return (
    (code >= 0x4e00 && code <= 0x9fcf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    code === 0x3005
  );
}

export function isHiragana(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  return code >= 0x3040 && code <= 0x309f;
}

export function isKatakana(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  return code >= 0x30a0 && code <= 0x30ff;
}

export function isKana(ch: string): boolean {
  return isHiragana(ch) || isKatakana(ch);
}

export function toHiragana(text: string): string {
  return [...text]
    .map(ch => {
      const code = ch.codePointAt(0)!;
      return code >= 0x30a1 && code <= 0x30f6 ? String.fromCharCode(code - 0x60) : ch;
    })
    .join('');
}

function spellLongVowels(kata: string): string {
  let out = '';
  for (const ch of kata) {
    const prev = out.at(-1) ?? '';
    out += ch === 'ー' && O_ROW.has(prev) ? 'ウ' : ch === 'ー' && E_ROW.has(prev) ? 'イ' : ch;
  }
  return out;
}

/**
 * Resolves a token's katakana reading. Uses the lexeme reading when it matches the
 * surface pronunciation apart from long-vowel marks (so 通り keeps トオリ instead of トウリ),
 * otherwise falls back to spelling long vowels as ウ/イ.
 */
export function getReading(token: LinderaToken): string | null {
  const pron = token?.phonologicalSurfaceForm;
  const lex = token?.reading;
  const usable = (value?: string) => !!value && value !== '*';
  if (!usable(pron)) return usable(lex) ? lex! : null;
  const p = [...pron!];
  const l = usable(lex) ? [...lex!] : [];
  // Never substitute the dictionary lemma reading when inflected okurigana differs (e.g. 言い vs 言う).
  const lastSurface = [...(token.surface ?? '')].at(-1) ?? '';
  const lexMatchesOkurigana = !isHiragana(lastSurface) || (l.length > 0 && toHiragana(l.at(-1)!) === lastSurface);
  if (l.length === p.length && lexMatchesOkurigana) {
    const vowelMatch = p.every((c, i) => c === l[i] || (c === 'ー' && VOWEL_KATAKANA.includes(l[i])));
    // Uninflected -kui i-adjectives (e.g. 醜い) pronounce クイ colloquially as キー in UniDic.
    const kuiMatch = token.surface === getBaseForm(token) && p.length >= 2 &&
      p.at(-2) === 'キ' && p.at(-1) === 'ー' && l.at(-2) === 'ク' && l.at(-1) === 'イ' &&
      p.slice(0, -2).every((c, i) => c === l[i]);
    if (vowelMatch || kuiMatch) return lex!;
  }
  return spellLongVowels(pron!);
}

function getBaseForm(token: LinderaToken): string {
  const base = token?.orthographicBaseForm;
  return !base || base === '*' ? token?.surface ?? '' : base;
}

function expandProlongedMark(kana: string): string {
  let out = '';
  let prev = '';
  for (const ch of kana) {
    if (ch === 'ー') {
      out += VOWEL_OF[prev] ?? ch;
    } else {
      out += ch;
      if (isKana(ch)) prev = ch;
    }
  }
  return out;
}

/** Converts an integer (0..999_999_999) into Japanese hiragana readings for counters like 1000年 or 5次元. */
export function integerToJapaneseKana(n: number): string | null {
  if (!Number.isSafeInteger(n) || n < 0 || n > 999_999_999) return null;
  if (n === 0) return DIGITS_KANA[0];
  const under10000 = (value: number): string => {
    let out = '';
    const th = Math.floor(value / 1000);
    const hu = Math.floor((value % 1000) / 100);
    const te = Math.floor((value % 100) / 10);
    const on = value % 10;
    if (th) out += THOUSANDS_KANA[th];
    if (hu) out += HUNDREDS_KANA[hu];
    if (te) out += (te === 1 ? '' : DIGITS_KANA[te]) + 'じゅう';
    if (on) out += DIGITS_KANA[on];
    return out;
  };
  let out = '';
  const oku = Math.floor(n / 100_000_000);
  const man = Math.floor((n % 100_000_000) / 10_000);
  const rest = n % 10_000;
  if (oku) out += under10000(oku) + 'おく';
  if (man) out += under10000(man) + 'まん';
  if (rest) out += under10000(rest);
  return out;
}

function normalizeAsciiDigits(raw: string): string {
  return [...raw].map(ch => {
    const code = ch.codePointAt(0)!;
    return code >= 0xff10 && code <= 0xff19 ? String.fromCharCode(code - 0xff10 + 0x30) : ch;
  }).join('');
}

export function normalizeTokenKana(surface: string, kana: string, pos?: string): string {
  const h = toHiragana(kana);
  if (pos === '助詞') {
    if (h === 'は') return 'わ';
    if (h === 'を') return 'お';
    if (h === 'へ') return 'え';
  }
  // Conjunctions ending in は (もしくは, または, あるいは, では) pronounce the final は as wa.
  if (pos === '接続詞' && h.endsWith('は') && h.length > 1) {
    return h.slice(0, -1) + 'わ';
  }
  if (pos === '感動詞' && (h === 'こんにちは' || h === 'こんばんは')) {
    return h.slice(0, -1) + 'わ';
  }
  if (surface === '言う' && h === 'ゆう') {
    return 'いう';
  }
  return h;
}

function distributeKana(chunk: string[], n: number): string[] {
  const m = chunk.length;
  if (n <= 0) return [];
  const base = Math.floor(m / n);
  const extra = m % n;
  const out: string[] = [];
  let p = 0;
  for (let k = 0; k < n; k++) {
    const len = base + (k >= n - extra ? 1 : 0);
    out.push(chunk.slice(p, p + len).join(''));
    p += len;
  }
  return out;
}

export function alignSurfaceToKana(surface: string, kana: string): string[] {
  const chars = [...surface];
  const reading = [...kana];

  const hasKanji = chars.some(isKanji);
  if (!hasKanji) {
    if (chars.length === reading.length) {
      return chars.map((ch, i) => (isKana(ch) ? toHiragana(reading[i] ?? ch) : ch));
    }
    return distributeKana(reading, chars.length);
  }

  const runs: { start: number; count: number }[] = [];
  let pattern = '^';
  for (let i = 0; i < chars.length; i++) {
    if (isKanji(chars[i])) {
      if (runs.length && runs[runs.length - 1].start + runs[runs.length - 1].count === i) {
        runs[runs.length - 1].count++;
      } else {
        runs.push({ start: i, count: 1 });
        pattern += '(.+)';
      }
    } else if (isKana(chars[i])) {
      const h = toHiragana(chars[i]);
      pattern += HOMOPHONE_ANCHORS[h] ?? h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  pattern += '$';

  const out: string[] = chars.map(ch =>
    isKanji(ch) ? '' : isKana(ch) ? toHiragana(ch) : ch,
  );

  const match = new RegExp(pattern).exec(reading.join(''));
  if (match) {
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r];
      const split = distributeKana([...match[r + 1]], run.count);
      for (let k = 0; k < run.count; k++) out[run.start + k] = split[k];
    }
    return out;
  }

  const japaneseSlots: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (isKanji(chars[i]) || isKana(chars[i])) japaneseSlots.push(i);
  }
  const split = distributeKana(reading, japaneseSlots.length);
  for (let k = 0; k < japaneseSlots.length; k++) {
    out[japaneseSlots[k]] = split[k] || chars[japaneseSlots[k]];
  }
  for (let i = 0; i < out.length; i++) {
    if (out[i] === '') out[i] = chars[i];
  }
  return out;
}

export function shouldAttachRomanization(relationship: TokenRelationship): boolean {
  switch (relationship) {
    case 'prefix':
    case 'suffix':
    case 'inflection':
    case 'connective':
    case 'auxiliary':
    case 'bound-particle':
      return true;
    case 'dependent-verb':
    case 'independent':
      return false;
  }
}

export function classifyTokenRelationship(
  prev: TokenReading | undefined,
  curr: TokenReading,
): TokenRelationship {
  if (!prev) return 'independent';
  if (prev.attachNext) return 'prefix';
  if (prev.pos === '接頭辞') return 'prefix';
  if (prev.pos === '補助記号' && OPENING_PUNCTUATION.has(prev.text)) return 'prefix';
  if (curr.pos === '補助記号') return 'suffix';
  // A trailing sokuon geminates onto the following token (e.g. どっ + から -> dokkara).
  if (prev.text.endsWith('っ') || prev.text.endsWith('ッ')) return 'prefix';
  if (curr.pos === '接尾辞' || curr.posDetail1 === '接尾') return 'suffix';
  if (curr.pos === '助動詞' && INFLECTABLE_POS.has(prev.pos ?? '')) return 'inflection';

  const isConnectiveParticle =
    curr.pos === '助詞' &&
    curr.posDetail1 === '接続助詞' &&
    (curr.text === 'て' || curr.text === 'で' || curr.text === 'ば');
  if (isConnectiveParticle && INFLECTABLE_POS.has(prev.pos ?? '')) return 'connective';

  if (
    curr.pos === '動詞' &&
    curr.baseForm === 'いる' &&
    prev.pos === '助詞' &&
    prev.posDetail1 === '接続助詞' &&
    (prev.text === 'て' || prev.text === 'で')
  ) {
    return 'auxiliary';
  }

  if (
    curr.pos === '動詞' &&
    curr.baseForm === 'なる' &&
    (prev.text === 'なく' || prev.text === 'たく')
  ) {
    return 'auxiliary';
  }

  if (
    curr.pos === '助詞' &&
    curr.posDetail1 === '副助詞' &&
    ((curr.text === 'か' && prev.pos === '代名詞') ||
      (curr.text === 'きり' && prev.pos === '名詞'))
  ) {
    return 'bound-particle';
  }
  if (curr.text === 'たり' && INFLECTABLE_POS.has(prev.pos ?? '')) return 'bound-particle';
  if (curr.pos === '動詞' && curr.posDetail1?.startsWith('非自立')) return 'dependent-verb';
  return 'independent';
}

function resolveTokenRelationship(prev: TokenReading | undefined, curr: TokenReading): TokenRelationship {
  return curr.relationshipToPrevious ?? classifyTokenRelationship(prev, curr);
}

function hasRomanizationBoundaryAt(chars: LineCharReading[], tokens: TokenReading[], index: number): boolean {
  if (index <= 0 || index >= chars.length) return false;
  const prevC = chars[index - 1];
  const currC = chars[index];
  if (currC.tokenIndex === prevC.tokenIndex) return false;
  const prevTok = tokens[prevC.tokenIndex];
  const currTok = tokens[currC.tokenIndex];
  return !!(prevTok && currTok && !shouldAttachRomanization(resolveTokenRelationship(prevTok, currTok)));
}

export function buildKanaWithTokenBoundaries(
  chars: LineCharReading[],
  tokens: TokenReading[],
  start: number,
  end: number,
  separator = ' ',
): string {
  let seg = '';
  for (let i = start; i < end; i++) {
    const c = chars[i];
    if (!c) break;
    if (i > start && hasRomanizationBoundaryAt(chars, tokens, i)) seg += separator;
    seg += c.kana;
  }
  return seg;
}

export function buildSpacedKana(reading: LineReading): string {
  return buildKanaWithTokenBoundaries(reading.chars, reading.tokens, 0, reading.chars.length);
}

/** Normalizes Kangxi/CJK radical codepoints (e.g. ⽇ -> 日) 1-to-1 so Lindera recognizes them. */
function normalizeCjkRadicals(text: string): string {
  if (!CJK_RADICAL.test(text)) return text;
  return text.replace(CJK_RADICAL, ch => {
    const normalized = ch.normalize('NFKC');
    return [...normalized].length === 1 ? normalized : ch;
  });
}

/** Converts kana/JP-punctuation runs via wanakana while leaving ASCII English words untouched. */
export function convertKanaRunsToRomaji(text: string, toRomaji: KanaToRomajiFn): string {
  return text.replace(JP_KANA_OR_PUNCT_RUN, run => {
    const expanded = expandProlongedMark(toHiragana(run)).replace(
      EXTENDED_KANA_RE,
      (_, sokuon: string | undefined, pair: string) => {
        const rom = EXTENDED_KANA_ROMAJI[pair] ?? pair;
        return (sokuon ? rom[0] : '') + rom;
      },
    );
    // Modern Hepburn/Apple style writes っち/っちゃ/っちゅ/っちょ as cch rather than tch.
    return toRomaji(expanded).replace(/tch/g, 'cch');
  });
}

function findSurfaceInChars(fullChars: string[], surfChars: string[], from: number): number {
  if (surfChars.length === 0) return from;
  for (let pos = from; pos + surfChars.length <= fullChars.length; pos++) {
    let matched = true;
    for (let k = 0; k < surfChars.length; k++) {
      if (fullChars[pos + k] !== surfChars[k]) {
        matched = false;
        break;
      }
    }
    if (matched) return pos;
  }
  return from;
}

export function tokenizeJapaneseLine(
  fullText: string,
  tokenizer: LinderaTokenizer,
): LineReading {
  const normalizedText = normalizeCjkRadicals(fullText);
  const fullChars = [...normalizedText];
  const tokens = tokenizer.tokenize(normalizedText);
  const chars: LineCharReading[] = [];
  const outTokens: TokenReading[] = [];
  let surfaceOffset = 0;

  const appendSkippedGap = (until: number) => {
    if (until <= surfaceOffset) return;
    const gapChars = fullChars.slice(surfaceOffset, until);
    const gapText = gapChars.join('');
    const tokenIndex = outTokens.length;
    for (const ch of gapChars) {
      chars.push({ kana: ch, tokenIndex });
    }
    outTokens.push({ text: gapText, pos: '空白', relationshipToPrevious: 'independent' });
    surfaceOffset = until;
  };

  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i];
    const surface = tok.surface ?? '';
    const rawSurfChars = [...surface];

    // Lindera omits whitespace tokens, which otherwise shifts chars[] left and drops the first
    // character of words after a space (e.g. "答えは いつ？" -> "tsu?"). Re-insert skipped gaps.
    const alignedOffset = findSurfaceInChars(fullChars, rawSurfChars, surfaceOffset);
    appendSkippedGap(alignedOffset);

    // Combine contiguous digit tokens when immediately followed by Japanese (e.g. 1000年 -> sennen, 5次元 -> gojigen).
    if (DIGIT_TOKEN.test(surface)) {
      let end = i;
      let combinedSurface = surface;
      let combinedLen = rawSurfChars.length;
      while (end + 1 < tokens.length && DIGIT_TOKEN.test(tokens[end + 1].surface ?? '')) {
        const nextChars = [...(tokens[end + 1].surface ?? '')];
        if (findSurfaceInChars(fullChars, nextChars, surfaceOffset + combinedLen) !== surfaceOffset + combinedLen) {
          break;
        }
        end++;
        combinedSurface += tokens[end].surface ?? '';
        combinedLen += nextChars.length;
      }
      const follower = tokens[end + 1]?.surface ?? '';
      const numericKana = follower && HAS_JAPANESE_SCRIPT.test(follower)
        ? integerToJapaneseKana(Number(normalizeAsciiDigits(combinedSurface)))
        : null;
      if (numericKana) {
        const surfChars = [...combinedSurface];
        const perChar = distributeKana([...numericKana], surfChars.length);
        const tokenIndex = outTokens.length;
        for (let j = 0; j < surfChars.length; j++) {
          chars.push({ kana: perChar[j] ?? surfChars[j], tokenIndex });
        }
        const token: TokenReading = {
          text: combinedSurface,
          pos: '名詞',
          posDetail1: '数詞',
          baseForm: combinedSurface,
          attachNext: true,
        };
        outTokens.push({
          ...token,
          relationshipToPrevious: classifyTokenRelationship(outTokens.at(-1), token),
        });
        surfaceOffset += surfChars.length;
        i = end;
        continue;
      }
    }

    const rawReading = getReading(tok);
    const pos = tok.partOfSpeech ?? '';
    const posDetail1 = tok.partOfSpeechSubcategory1 ?? '';
    const baseForm = getBaseForm(tok);
    const nextSurface = tokens[i + 1]?.surface ?? '';
    const nextPos = tokens[i + 1]?.partOfSpeech ?? '';

    let resolvedKana: string;
    const hasKanji = rawSurfChars.some(isKanji);
    if (!hasKanji) {
      resolvedKana = toHiragana(surface);
    } else if (surface === '私' && pos === '代名詞') {
      // UniDic emits formal ワタクシ for the pronoun 私; modern Japanese songs use わたし.
      resolvedKana = 'わたし';
    } else if (surface === '言う' && baseForm === '言う') {
      resolvedKana = 'いう';
    } else if (surface === '何' && rawReading === 'ナン' && (NANI_FOLLOWERS.has(nextSurface) || nextPos === '動詞')) {
      resolvedKana = 'なに';
    } else if (rawReading) {
      resolvedKana = toHiragana(rawReading);
    } else {
      resolvedKana = surface;
    }

    resolvedKana = normalizeTokenKana(surface, resolvedKana, pos);
    const perChar = alignSurfaceToKana(surface, resolvedKana);
    const tokenIndex = outTokens.length;
    for (let j = 0; j < rawSurfChars.length; j++) {
      chars.push({ kana: perChar[j] ?? rawSurfChars[j], tokenIndex });
    }

    const token: TokenReading = { text: surface, pos, posDetail1, baseForm };
    outTokens.push({
      ...token,
      relationshipToPrevious: classifyTokenRelationship(outTokens.at(-1), token),
    });
    surfaceOffset += rawSurfChars.length;
  }

  appendSkippedGap(fullChars.length);
  return { chars, tokens: outTokens };
}

function isBackgroundSegment(segment: LyricsSegment): boolean {
  return segment.role === 'x-bg' || segment.role === 'background';
}

function cleanRomaji(raw: string): string {
  return raw.replace(/[ \t]{2,}/g, ' ').trim();
}

function moraWeight(reading: LineReading, start: number, end: number, text: string): number {
  let kana = '';
  for (let i = start; i < end; i++) {
    kana += reading.chars[i]?.kana ?? '';
  }
  const stripped = kana.replace(/\s+/g, '').replace(SMALL_YOON, '');
  if (stripped.length > 0) return stripped.length;
  return text.replace(/\s+/g, '').length || 1;
}

function resolveSegmentEndMs(segments: LyricsSegment[], index: number, lineEndMs: number | null): number | null {
  const seg = segments[index];
  if (seg.startMs === null) return null;
  if (seg.endMs !== null && seg.endMs > seg.startMs) return seg.endMs;
  const next = segments[index + 1];
  if (next?.startMs !== null && next?.startMs !== undefined && next.startMs > seg.startMs) {
    return lineEndMs !== null && lineEndMs > seg.startMs ? Math.min(next.startMs, lineEndMs) : next.startMs;
  }
  if (lineEndMs !== null && lineEndMs > seg.startMs) return lineEndMs;
  return null;
}

interface WorkingSpan {
  origIndex: number;
  start: number;
  end: number;
  text: string;
  seg: LyricsSegment;
}

// AMLL stops splitting multi-char CJK spans once romanWord is set, which turns phrase-sized TTML
// spans into one giant word. Split those along Lindera word boundaries weighted by sung mora count.
function splitSpanByWordBoundaries(
  span: { index: number; start: number; end: number; text: string },
  origSeg: LyricsSegment,
  endMs: number | null,
  reading: LineReading,
): WorkingSpan[] {
  if (
    origSeg.startMs === null ||
    endMs === null ||
    endMs <= origSeg.startMs ||
    !span.text.trim() ||
    !HAS_JAPANESE_SCRIPT.test(span.text)
  ) {
    return [{ origIndex: span.index, start: span.start, end: span.end, text: span.text, seg: { ...origSeg } }];
  }

  const rawRanges: Array<{ start: number; end: number }> = [];
  let rangeStart = span.start;
  for (let c = span.start + 1; c < span.end; c++) {
    if (hasRomanizationBoundaryAt(reading.chars, reading.tokens, c)) {
      rawRanges.push({ start: rangeStart, end: c });
      rangeStart = c;
    }
  }
  rawRanges.push({ start: rangeStart, end: span.end });

  const surfaceChars = [...span.text];
  const sliceText = (a: number, b: number) => surfaceChars.slice(a - span.start, b - span.start).join('');
  const pieces: Array<{ start: number; end: number; text: string }> = [];
  for (const range of rawRanges) {
    const text = sliceText(range.start, range.end);
    if (!text.trim()) {
      if (pieces.length > 0) {
        const prev = pieces[pieces.length - 1];
        prev.end = range.end;
        prev.text += text;
      } else {
        pieces.push({ start: range.start, end: range.end, text });
      }
    } else if (pieces.length === 1 && !pieces[0].text.trim()) {
      pieces[0].end = range.end;
      pieces[0].text += text;
    } else {
      pieces.push({ start: range.start, end: range.end, text });
    }
  }

  if (pieces.length <= 1) {
    return [{ origIndex: span.index, start: span.start, end: span.end, text: span.text, seg: { ...origSeg } }];
  }

  const weights = pieces.map(p => moraWeight(reading, p.start, p.end, p.text));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || pieces.length;
  const startMs = origSeg.startMs;
  const duration = endMs - startMs;
  let cumWeight = 0;
  let cursorMs = startMs;
  const out: WorkingSpan[] = [];
  for (let p = 0; p < pieces.length; p++) {
    cumWeight += weights[p];
    const subStart = cursorMs;
    const subEnd = p === pieces.length - 1
      ? endMs
      : Math.max(subStart, Math.min(endMs, Math.round(startMs + (cumWeight / totalWeight) * duration)));
    cursorMs = subEnd;
    out.push({
      origIndex: span.index,
      start: pieces[p].start,
      end: pieces[p].end,
      text: pieces[p].text,
      seg: { ...origSeg, text: pieces[p].text, startMs: subStart, endMs: subEnd },
    });
  }
  return out;
}

export function romanizeJapaneseText(
  text: string,
  tokenizer: LinderaTokenizer,
  toRomaji: KanaToRomajiFn,
): string | null {
  if (!HAS_JAPANESE_SCRIPT.test(text)) return null;
  const reading = tokenizeJapaneseLine(text, tokenizer);
  const spacedKana = buildSpacedKana(reading);
  const converted = cleanRomaji(convertKanaRunsToRomaji(spacedKana, toRomaji));
  // Never emit a half-converted line with Japanese characters left behind.
  if (!converted || converted === text || LEFTOVER_JP.test(converted)) return null;
  return converted;
}

export function romanizeJapaneseLine(
  line: LyricsLine,
  tokenizer: LinderaTokenizer,
  toRomaji: KanaToRomajiFn,
): LyricsLine | null {
  const hasBg = line.segments.some(isBackgroundSegment);
  if (line.timing !== 'word' || !line.segments.length) {
    const source = hasBg
      ? line.segments.filter(s => !isBackgroundSegment(s)).map(s => s.text).join('').trim() || line.text
      : line.text;
    const lineRoman = romanizeJapaneseText(source, tokenizer, toRomaji);
    return lineRoman ? { ...line, roman: lineRoman } : null;
  }

  const leadIndices: number[] = [];
  const bgIndices: number[] = [];
  for (let i = 0; i < line.segments.length; i++) {
    if (isBackgroundSegment(line.segments[i])) bgIndices.push(i);
    else leadIndices.push(i);
  }

  const replacements = new Map<number, LyricsSegment[]>();

  const processGroup = (indices: number[]): string | null => {
    const spans: Array<{ index: number; start: number; end: number; text: string }> = [];
    let offset = 0;
    let combined = '';
    for (const index of indices) {
      const text = line.segments[index].text;
      const len = [...text].length;
      spans.push({ index, start: offset, end: offset + len, text });
      combined += text;
      offset += len;
    }
    if (!HAS_JAPANESE_SCRIPT.test(combined)) return null;

    const reading = tokenizeJapaneseLine(combined, tokenizer);
    const fullRoman = cleanRomaji(convertKanaRunsToRomaji(buildSpacedKana(reading), toRomaji));
    if (!fullRoman || fullRoman === combined.trim() || LEFTOVER_JP.test(fullRoman)) return null;

    const working: WorkingSpan[] = [];
    for (const span of spans) {
      const endMs = resolveSegmentEndMs(line.segments, span.index, line.endMs);
      working.push(...splitSpanByWordBoundaries(span, line.segments[span.index], endMs, reading));
    }

    const rawKanas = working.map(w =>
      buildKanaWithTokenBoundaries(reading.chars, reading.tokens, w.start, w.end),
    );

    for (let k = 0; k < working.length; k++) {
      const w = working[k];
      if (w.seg.startMs === null || !w.text.trim()) continue;
      if (!HAS_JAPANESE_SCRIPT.test(w.text) && !HAS_JAPANESE_SCRIPT.test(rawKanas[k])) continue;

      const segKana = rawKanas[k].trim();
      let segRoman: string;
      // If a timed span ends on small っ and the next timed span supplies the geminated consonant,
      // convert both together and strip the next span's romaji so "たっ"+"ち" becomes "tac"+"chi".
      if (/[っッ]$/.test(segKana) && k + 1 < working.length) {
        const nextKana = rawKanas[k + 1].trim();
        const combinedRomaji = cleanRomaji(convertKanaRunsToRomaji(segKana + nextKana, toRomaji));
        const nextRomaji = cleanRomaji(convertKanaRunsToRomaji(nextKana, toRomaji));
        segRoman = nextRomaji && combinedRomaji.endsWith(nextRomaji)
          ? combinedRomaji.slice(0, combinedRomaji.length - nextRomaji.length).trim()
          : cleanRomaji(convertKanaRunsToRomaji(segKana, toRomaji));
      } else {
        segRoman = cleanRomaji(convertKanaRunsToRomaji(segKana, toRomaji));
      }
      if (segRoman && !LEFTOVER_JP.test(segRoman)) w.seg.roman = segRoman;
    }

    for (const w of working) {
      const bucket = replacements.get(w.origIndex);
      if (bucket) bucket.push(w.seg);
      else replacements.set(w.origIndex, [w.seg]);
    }

    return fullRoman;
  };

  const leadRoman = processGroup(leadIndices);
  if (bgIndices.length) processGroup(bgIndices);
  if (!leadRoman) return null;
  const segments = line.segments.flatMap((seg, i) => replacements.get(i) ?? [{ ...seg }]);
  return { ...line, roman: leadRoman, segments };
}
