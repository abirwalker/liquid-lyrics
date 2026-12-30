import { adaptLyricsPlus, createLyricsPlusProvider } from '../src/lyrics/providers/lyricsplus';
import { adaptLrclib, createLrclibProvider } from '../src/lyrics/providers/lrclib';
import { adaptSpotifyLyrics, createSpotifyLyricsProvider } from '../src/lyrics/providers/spotify';
import { createAmllProvider } from '../src/lyrics/providers/amll';
import { createBiniLyricsProvider, createBiniSearchPlan, selectBiniIsrcItems, selectBiniItems } from '../src/lyrics/providers/binilyrics';
import { scoreCandidate } from '../src/lyrics/providers/matching';
import { ProviderUnavailable } from '../src/lyrics/providers/request';
import { fromLRC, fromPlain, fromTTML } from '../src/lyrics/formats';
import { createRomanizer, detectRomanizeLanguages, needsJapaneseDictionary, needsRomanization, ROMANIZER_MODULES } from '../src/lyrics/romanize';
import { createLinderaStore, LINDERA_GLUE_MODULE, LINDERA_WASM_FALLBACK_URL, LINDERA_WASM_SHA256, LINDERA_WASM_URL, type LinderaToken, type LinderaTokenizer } from '../src/lyrics/lindera-store';
import { createPinnedModuleLoader, importSource, IntegrityError, sha256Base64, type PinnedModule } from '../src/lyrics/pinned-module';
import { convertKanaRunsToRomaji, getReading, integerToJapaneseKana, romanizeJapaneseLine, romanizeJapaneseText, WANAKANA_MODULE } from '../src/lyrics/romanize-jp';
import { convertToAmllLines } from '../src/renderer/adapter';
import { isValidResult as validLyrics } from '../src/types/types';
import type { LyricsResult as Lyrics, LyricsProvider, LyricsQuery } from '../src/types/types';
import { fetchLyricsChain, createDefaultChain, fetchLyrics } from '../src/lyrics/chain';
import { LyricsCache, MemoryCache, IndexedDbStorage, getCacheKeys, normalizeString } from '../src/storage/cache';
import { setMarkedInstrumental } from '../src/storage/instrumental-marks';
import { createLyricsController, extractQuery } from '../src/player/listener';
import { createSpotifyIsrcLookup, spotifyIdToGid } from '../src/player/isrc';
import { cleanTitle, createCleanQuery } from '../src/lyrics/cleaner';
import { enableLLDebug, isDebugLogging } from '../src/utils/logger';
import { runBudgetChecks } from './request-budget';
import { runCreditChecks } from './credits';
import { runGlassThumbChecks } from './glass-thumb';
import { runLyricsFileChecks } from './lyrics-files';
import { runSharedLyricsStateChecks } from './shared-lyrics-state';
import wakeCatalog from './wake-me-up-catalog.json';

export function runIpadChecks(bini: unknown, lrc: unknown) {
  const biniResult = fromTTML('fixture', bini);
  const lrcResult = adaptLrclib(lrc);
  const plainInput = typeof lrc === 'object' && lrc !== null && 'plainLyrics' in lrc ? lrc.plainLyrics : null;
  const plainResult = fromPlain('lrclib', plainInput);
  function summarize(result: Lyrics | null, timing: 'line' | 'none') {
    if (!result || !validLyrics(result)) throw new Error(`Invalid ${timing} result`);
    if (!result.lines.every(line => line.timing === timing)) throw new Error('Incorrect timing capability');
    if (result.lines.some(line => line.segments.some(segment => segment.startMs !== null))) throw new Error('Invented word timing');
    return { source: result.source, lines: result.lines.length, timing,
      timedSegments: 0, lastEndMs: result.lines[result.lines.length - 1].endMs };
  }
  return { song: 'iPad', artist: 'The Chainsmokers',
    bini: summarize(biniResult, 'line'), lrc: summarize(lrcResult, 'line'), plain: summarize(plainResult, 'none') };
}

export function runChecks(liveTTML?: string) {
  let checks = 0;
  function check(condition: boolean, description: string) {
    if (!condition) throw new Error(description);
    checks++;
  }
  const ttml = `<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p end='2.5' begin='1.0'><span end='1.5' begin='1.0'>Hello</span> <span begin='1.5' end='2.5'>world &amp; &#x2665;</span></p></div></body></tt>`;
  const parsedTtml = fromTTML('fixture', ttml);
  check(parsedTtml !== null && validLyrics(parsedTtml), 'TTML returns validated contract');
  check(parsedTtml?.lines[0].text === 'Hello world & ♥', 'Spacing, entities, and attribute order preserved');
  check(parsedTtml?.lines[0].timing === 'word' && parsedTtml.lines[0].segments[0].startMs === 1000, 'Word timing in milliseconds');
  const plain = fromPlain('lrclib', 'One short line');
  check(plain?.lines[0].timing === 'none' && plain.lines[0].startMs === null, 'Plain text has no invented timestamps');
  const lrc = fromLRC('lrclib', '[00:01.00]Hello\n[00:03.00]');
  check(lrc?.lines[0].endMs === 3000 && lrc.lines[0].timing === 'line', 'Blank LRC timestamp ends previous line');
  check(lrc?.lines[0].segments[0].startMs === null, 'Line timing is not presented as word timing');
  check(fromLRC('lrclib', '[00:01]Short')?.lines[0].endMs === null, 'Last LRC end remains unknown');
  check(fromLRC('lrclib', '[00:01]Short', 4000)?.lines[0].endMs === 4000, 'Track duration bounds last line');
  const repeated = fromLRC('lrclib', '[offset:100]\n[00:01][00:02]Repeat');
  check(repeated?.lines.length === 2 && repeated.lines[0].startMs === 900 && repeated.lines[1].startMs === 1900, 'Repeated timestamps and offset');
  check(adaptLrclib({ syncedLyrics: 'invalid', plainLyrics: 'Fallback' })?.lines[0].timing === 'none', 'Malformed LRC falls back to plain lyrics');
  check(adaptLrclib({ instrumental: true })?.instrumental === true, 'Instrumental is distinct from missing lyrics');
  check(adaptLrclib(null) === null && fromTTML('fixture', 42) === null, 'Malformed envelopes rejected');
  check(fromTTML('binilyrics', '<tt><p>broken</tt>') === null, 'Malformed XML rejected');
  check(fromTTML('binilyrics', '<tt><p begin="bad" end="3">Wrong</p></tt>') === null, 'Invalid timestamp is not silently zero');
  check(fromTTML('binilyrics', '<tt><p begin="3" end="1">Wrong</p></tt>') === null, 'Reversed timing rejected');
  check(fromTTML('binilyrics', '<tt><p begin="1" end="2">Short</p></tt>')?.lines[0].timing === 'line', 'TTML without timed spans is line-timed');
  check(fromTTML('binilyrics', '<tt><p begin="1" dur="2s">Unsupported</p></tt>') === null, 'Unsupported timing profile fails explicitly');
  const lrcTtml = '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Line"><body dur="4:08.827"><div begin="17.782" end="50.766"><p begin="17.782" end="21.492">Runaway</p></div></body></tt>';
  check(fromTTML('binilyrics', lrcTtml)?.lines[0].timing === 'line', 'Bini accepts lrc.red container timing');
  const roses = '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Line">' +
    '<body dur="3:31.471"><div begin="3:04.867" end="3:31.827"><p begin="3:28.699" end="3:31.827">Last</p></div></body></tt>';
  check(fromTTML('binilyrics', roses, 222000)?.lines[0].endMs === 211827, 'Roses keeps the final line within Spotify playback');
  const shortBody = roses.replace('3:31.471', '3:05.000').replace('<p ', '<p begin="3:06" end="3:07">Earlier</p><p ');
  check(fromTTML('binilyrics', shortBody, 211827)?.lines.length === 2, 'Multiple lines can follow the declared duration up to the track end');
  check(fromTTML('binilyrics', roses, 208700)?.lines[0].endMs === 211827, 'Bini keeps the original end when the final line starts during playback');
  check(fromTTML('binilyrics', roses, 208699) === null && fromTTML('binilyrics', roses, 208698) === null,
    'Bini rejects a line starting at or after playback ends');
  check(fromTTML('binilyrics', roses)?.lines[0].endMs === 211827 && fromTTML('binilyrics', shortBody, 0) === null,
    'Missing or invalid playback duration falls back to the TTML duration');
  const finalWord = roses.replace('>Last</p>', '><span begin="3:30" end="3:31.827">Last</span></p>');
  check(fromTTML('binilyrics', finalWord, 209000)?.lines[0].segments[0].endMs === 211827, 'A final word can extend beyond playback');
  check(fromTTML('binilyrics', finalWord.replace('3:30"', '3:32"'), 209000) === null, 'Reversed final word timing is still invalid');
  check(fromTTML('amll', roses, 222000) === null, 'AMLL still requires the declared duration to cover the final line');
  check(fromTTML('binilyrics', lrcTtml.replace(' end="50.766"', ' end="16.000"')) === null,
    'Bini rejects invalid lrc.red container bounds');
  check(fromTTML('binilyrics', lrcTtml.replace(' lrc:timing="Line"', '')) === null,
    'Bini requires the lrc.red timing marker for container timing');
  const nested = fromTTML('binilyrics', '<tt><p begin="1" end="2"><span begin="1" end="2"><span>Nested</span> text</span></p></tt>');
  check(nested?.lines[0].text === 'Nested text', 'Nested spans preserve text');
  const live = fromTTML('fixture', liveTTML ?? ttml);
  check(live !== null && validLyrics(live), 'TTML payload normalizes');
  return { checks, live: live && {
    source: live.source, lines: live.lines.length,
    wordTimedLines: live.lines.filter(line => line.timing === 'word').length,
    lineTimedLines: live.lines.filter(line => line.timing === 'line').length,
    timedSegments: live.lines.reduce((sum, line) => sum + line.segments.filter(segment => segment.startMs !== null).length, 0),
  } };
}


export async function runBoundaryChecks() {
  let checks = 0;
  function check(condition: boolean, message: string) {
    if (!condition) throw new Error(message);
    checks++;
  }
  const unreachable = async (task: Promise<unknown>) => {
    try {
      await task;
      return false;
    } catch (error) {
      return error instanceof ProviderUnavailable;
    }
  };
  const query = { song: 'Test', artist: 'Artist' };
  const good = fromPlain('custom', 'A short song')!;
  for (const bad of [null, {}, [], { ...good, source: '' }, { ...good, lines: [null] },
    { ...good, instrumental: true }, { ...good, lines: [{ ...good.lines[0], startMs: NaN }] },
    { ...good, lines: [{ ...good.lines[0], timing: 'word' }] },
    { ...good, lines: [{ ...good.lines[0], text: 'mismatched text' }] },
    { ...good, lines: [{ ...good.lines[0], segments: [{ text: 'bad' }] }] },
  ]) check(!validLyrics(bad), 'Malformed result rejected without throwing');
  check(validLyrics(good), 'Short lyrics valid');
  check(validLyrics({ source: 'custom', instrumental: true, lines: [] }), 'Instrumental contract valid');
  const providers: LyricsProvider[] = [
    { id: 'broken', fetch: async () => { throw new Error('offline'); } },
    { id: 'custom', fetch: async () => good },
  ];
  check((await fetchLyricsChain(query, providers))?.source === 'custom', 'Unknown provider needs no engine changes');
  const synced = fromLRC('synced', '[00:01]A short song')!;
  const word = fromTTML('word', '<tt><p begin="1" end="2"><span begin="1" end="2">A short song</span></p></tt>')!;
  check((await fetchLyricsChain(query, [
    { id: 'synced', fetch: async () => synced },
    { id: 'word', fetch: async () => word },
  ]))?.source === 'word', 'Later word timing supersedes earlier line timing');
  let laterProviderCalled = false;
  check((await fetchLyricsChain(query, [
    { id: 'synced', fetch: async () => synced },
    { id: 'word', fetch: async () => { laterProviderCalled = true; return word; } },
  ], undefined, true))?.source === 'synced' && !laterProviderCalled,
  'Line-timed fallback stops before later providers');
  const staticProviders: LyricsProvider[] = [
    { id: 'custom', fetch: async () => good },
    { id: 'synced', fetch: async () => synced },
  ];
  check((await fetchLyricsChain(query, staticProviders))?.source === 'synced', 'Synced provider supersedes earlier static lyrics');
  const collapsedProvider: LyricsProvider = { id: 'collapsed', fetch: async () => ({
    source: 'collapsed', instrumental: false, lines: ['First', 'Second'].map(text => ({
      text, timing: 'line', startMs: 0, endMs: 0, agent: null,
      segments: [{ text, startMs: null, endMs: null, role: null }],
    })),
  }) };
  check((await fetchLyricsChain(query, [collapsedProvider, { id: 'synced', fetch: async () => synced }]))?.source === 'synced',
    'Repeated zero timestamps from any provider cannot beat real synced lyrics');
  check((await fetchLyricsChain(query, [staticProviders[0], { id: 'offline', fetch: async () => null }]))?.source === 'custom',
    'Static lyrics remain fallback when no synced result exists');
  check((await fetchLyricsChain(query, [staticProviders[0], { id: 'instrumental', fetch: async () =>
    ({ source: 'instrumental', instrumental: true, lines: [] }) }, staticProviders[1]]))?.source === 'synced',
    'Instrumental response after static lyrics does not hide a later synced result');
  check((await fetchLyricsChain(query, [{ id: 'instrumental', fetch: async () =>
    ({ source: 'instrumental', instrumental: true, lines: [] }) }, staticProviders[1]]))?.source === 'synced',
    'Instrumental response does not block later synced lyrics');
  const controller = new AbortController();
  check(await fetchLyricsChain(query, [{ id: 'custom', fetch: async () => { controller.abort(); return good; } }], controller.signal) === null, 'Late response after cancellation rejected');
  check(await fetchLyricsChain(query, [{ id: 'wrong', fetch: async () => good }]) === null, 'Incorrect provenance rejected');
  check(createDefaultChain().map(provider => provider.id).join(',') === 'binilyrics,lyricsplus,spotify,amll,lrclib',
    'Word-first providers precede line-timed fallbacks');
  const wakeQuery = { song: 'Wake Me Up', artist: 'Avicii', album: 'True', durationMs: 247000 };
  const wakeSelected = selectBiniItems(wakeCatalog.results, wakeQuery);
  check(!wakeSelected.some(item => item.track_name?.includes('Titanium')),
    'Live Bini catalog cannot supply a Titanium medley for Wake Me Up');
  check(!wakeSelected.some(item => /\b(?:mixed|dj mix)\b/i.test(`${item.track_name} ${item.album_name}`)),
    'A studio track rejects DJ-mix entries even when title, artist and duration overlap');
  check(selectBiniItems(wakeCatalog.results, { ...wakeQuery, durationMs: 269000 })[0]?.track_name === 'Wake Me Up',
    'A matching standalone catalog recording remains available');
  const medley = wakeCatalog.results.find(item => item.isrc === 'US23A9036031')!;
  check(selectBiniItems([medley], { song: medley.track_name, artist: medley.artist_name,
    album: medley.album_name, durationMs: 248000 }).length === 1,
    'An explicitly requested DJ medley remains supported');
  check(selectBiniItems([{ track_name: 'Test', artist_name: 'Artist', album_name: 'DJ Mix',
    duration: 200, lyricsUrl: 'https://example.com/a.ttml' }], { song: 'Test', artist: 'Artist', durationMs: 200000 }).length === 0,
    'DJ album metadata rejects a mix even without a Mixed title suffix');
  check(selectBiniItems([{ track_name: 'Mixed Feelings', artist_name: 'Artist', duration: 200,
    lyricsUrl: 'https://example.com/a.ttml' }], { song: 'Mixed Feelings', artist: 'Artist', durationMs: 200000 }).length === 1,
    'Mixed in an ordinary song title is not treated as a DJ version');
  check(selectBiniItems([{ track_name: 'Mixed Feelings (Mixed)', artist_name: 'Artist', duration: 200,
    lyricsUrl: 'https://example.com/a.ttml' }], { song: 'Mixed Feelings', artist: 'Artist', durationMs: 200000 }).length === 0,
    'An ordinary title containing Mixed does not authorize a Mixed recording');
  check(scoreCandidate(query, { titles: ['Test'], artists: ['Artist'] }) !== null, 'Matching title and artist accepted');
  check(scoreCandidate(query, { titles: ['Test (Live)'], artists: ['Artist'] }) === null, 'Unexpected live version rejected');
  check(scoreCandidate({ ...query, durationMs: 200000 },
    { titles: ['Test'], artists: ['Artist'], durationMs: 240000 }) === null, 'Wrong duration rejected');
  const cjkQuery = { song: '芒种', artist: '音阙诗听, 赵方婧', durationMs: 175000 };
  const cjkPlan = createBiniSearchPlan(cjkQuery)!;
  check(cjkPlan.song === '芒种' && cjkPlan.artist === '音阙诗听' &&
    selectBiniItems([{ track_name: '芒种', artist_name: '音阙诗听, 赵方婧', duration: 175, lyricsUrl: 'https://example.com/a.ttml' }], cjkQuery).length === 1,
  'CJK tracks use artist matching without a unique title-only result');
  check(selectBiniItems([{ track_name: '芒种', artist_name: '音阙诗听', duration: 175,
    lyricsUrl: 'https://example.com/a.ttml' }], cjkQuery).length === 0,
    'A matching duration cannot substitute for a missing collaborator in catalog metadata');
  const cruelWorld = { track_name: 'Cruel World', artist_name: 'ホリー・ハンバーストーン', album_name: 'Cruel World',
    duration: 207, isrc: 'GBUM72506604', timing_type: 'word', lyricsUrl: 'https://lrc.red/s/GBUM72506604.ttml' };
  const cruelWorldEp = { track_name: 'it’s a real Cruel World', artist_name: 'ホリー・ハンバーストーン',
    album_name: 'it’s a real Cruel World - EP', duration: 207, isrc: 'GBUM72601769', timing_type: 'line',
    lyricsUrl: 'https://lrc.red/s/GBUM72601769.ttml' };
  const cruelQuery = { song: 'Cruel World', artist: 'Holly Humberstone', album: 'Cruel World', durationMs: 206600 };
  check(selectBiniItems([cruelWorldEp, cruelWorld], cruelQuery).map(item => item.isrc).join() === 'GBUM72506604',
    'A katakana catalog artist matches a solo recording with identical title, album and length');
  check(selectBiniItems([{ ...cruelWorld, album_name: 'Cruel World - Single' }], cruelQuery).length === 1,
    'A transliterated match tolerates a single-release suffix');
  for (const [mismatch, item, query] of [
    ['album', { ...cruelWorld, album_name: 'Paint My Bedroom Black' }, cruelQuery],
    ['length', { ...cruelWorld, duration: 210 }, cruelQuery],
    ['missing Spotify album', cruelWorld, { ...cruelQuery, album: undefined }],
    ['missing Spotify length', cruelWorld, { ...cruelQuery, durationMs: undefined }],
    ['collaboration', cruelWorld, { ...cruelQuery, artist: 'Holly Humberstone, Someone Else' }],
    ['featured title', cruelWorld, { ...cruelQuery, song: 'Cruel World (feat. Someone Else)' }],
    ['different Latin artist', { ...cruelWorld, artist_name: 'Someone Else' }, cruelQuery],
  ] as const) {
    check(selectBiniItems([item], query).length === 0, `A transliterated artist is rejected on ${mismatch} mismatch`);
  }
  check(selectBiniItems([cruelWorld, { ...cruelWorld, artist_name: 'Holly Humberstone', isrc: 'latin-fixture' }], cruelQuery)
    .map(item => item.isrc).join() === 'latin-fixture,GBUM72506604',
    'A real artist match ranks above a transliterated one');

  // Fix 1: apostrophes in Bini search plan and selection
  const thatsSoTrue = { song: 'That’s So True', artist: 'Gracie Abrams', album: 'The Secret of Us (Deluxe)', durationMs: 166300 };
  const cantFeel = { song: "Can't Feel My Face", artist: 'The Weeknd', album: 'Beauty Behind The Madness', durationMs: 213520 };
  const weDontTalk = { song: "We Don't Talk Anymore (feat. Selena Gomez)", artist: 'Charlie Puth, Selena Gomez', album: 'Nine Track Mind', durationMs: 217706 };
  check(createBiniSearchPlan(thatsSoTrue)?.song === 'That s So True' &&
    createBiniSearchPlan(cantFeel)?.song === 'Can t Feel My Face' &&
    createBiniSearchPlan(weDontTalk)?.song === 'We Don t Talk Anymore' &&
    createBiniSearchPlan({ song: '‘Tis the Damn Season', artist: 'Taylor Swift' })?.song === 'Tis the Damn Season',
  'Bini search replaces ASCII and curly apostrophes in titles with spaces');
  check(selectBiniItems([{ track_name: "That's So True", artist_name: 'Gracie Abrams', album_name: 'The Secret of Us (Deluxe)',
    duration: 166, isrc: 'USUG12406911', lyricsUrl: 'https://lrc.red/s/USUG12406911.ttml' }], thatsSoTrue).length === 1,
  'That’s So True matches ASCII Bini entry');
  check(selectBiniItems([{ track_name: "Can't Feel My Face", artist_name: 'The Weeknd',
    duration: 216, isrc: 'USUG11500741', lyricsUrl: 'https://lrc.red/s/USUG11500741.ttml' }], cantFeel).length === 1,
  'Can\'t Feel My Face matches its Bini entry');
  check(selectBiniItems([{ track_name: "We Don't Talk Anymore (feat. Selena Gomez)", artist_name: 'Charlie Puth',
    duration: 218, isrc: 'USAT21502918', lyricsUrl: 'https://lrc.red/s/USAT21502918.ttml' }], weDontTalk).length === 1,
  'We Don\'t Talk Anymore matches its Bini entry with title-only feature credit');

  // Fix 2: credits inside titles (Calling and Annihilate)
  const callingFull = {
    song: 'Calling (Spider-Man: Across the Spider-Verse) (Metro Boomin & Swae Lee, NAV, feat. A Boogie Wit da Hoodie)',
    artist: 'Metro Boomin, Swae Lee, NAV, A Boogie Wit da Hoodie',
    album: 'METRO BOOMIN PRESENTS SPIDER-MAN: ACROSS THE SPIDER-VERSE (SOUNDTRACK FROM AND INSPIRED BY THE MOTION PICTURE)',
    durationMs: 219453,
  };
  const callingShort = { ...callingFull, song: 'Calling (Spider-Man: Across the Spider-Verse)' };
  const callingBini = {
    track_name: 'Calling (feat. A Boogie wit da Hoodie) [Spider-Man: Across the Spider-Verse]',
    artist_name: 'Metro Boomin, Swae Lee, NAV',
    album_name: callingFull.album,
    duration: 219,
    isrc: 'USUM72308543',
    lyricsUrl: 'https://lrc.red/s/USUM72308543.ttml',
  };
  check(createBiniSearchPlan(callingFull)?.song === 'Calling (Spider-Man: Across the Spider-Verse)',
    'Bini search drops a trailing artist-only bracket from Calling');
  check(selectBiniItems([callingBini], callingFull).map(item => item.isrc).join() === 'USUM72308543' &&
    selectBiniItems([callingBini], callingShort).map(item => item.isrc).join() === 'USUM72308543',
  'Calling matches Bini entry whose feature credit sits before the soundtrack tag');
  check(selectBiniItems([callingBini], { ...callingShort, artist: 'Metro Boomin' }).length === 0 &&
    selectBiniItems([{ ...callingBini, track_name: `${callingBini.track_name} (Remix)` }], callingFull).length === 0,
  'Stripping mid-title feature credits keeps artist and version guards intact');

  // Fix 3: partial transliteration in collabs (Annihilate and Señorita)
  const annihilateQuery = {
    song: 'Annihilate (Spider-Man: Across the Spider-Verse) (Metro Boomin & Swae Lee, Lil Wayne, Offset)',
    artist: 'Metro Boomin, Swae Lee, Lil Wayne, Offset',
    album: callingFull.album,
    durationMs: 231747,
  };
  const annihilateBini = {
    track_name: 'Annihilate (Spider-Man: Across the Spider-Verse)',
    artist_name: 'Metro Boomin, Swae Lee, Lil Wayne, オフセット',
    album_name: callingFull.album,
    duration: 232,
    isrc: 'USUM72308539',
    lyricsUrl: 'https://lrc.red/s/USUM72308539.ttml',
  };
  check(createBiniSearchPlan(annihilateQuery)?.song === 'Annihilate (Spider-Man: Across the Spider-Verse)',
    'Bini search drops a trailing artist-only bracket from Annihilate');
  check(selectBiniItems([annihilateBini], annihilateQuery).map(item => item.isrc).join() === 'USUM72308539',
    'Annihilate matches when one collab artist is katakana and the others match in Latin');

  const senoritaRomance = { song: 'Señorita', artist: 'Shawn Mendes, Camila Cabello', album: 'Romance', durationMs: 190799 };
  const senoritaShawnAlbum = { ...senoritaRomance, album: 'Shawn Mendes (Deluxe)' };
  const senoritaBini = {
    track_name: 'Señorita',
    artist_name: 'Шон Мендес, Camila Cabello',
    album_name: 'Romance',
    duration: 191,
    isrc: 'USUM71911283',
    lyricsUrl: 'https://lrc.red/s/USUM71911283.ttml',
  };
  check(selectBiniItems([senoritaBini], senoritaRomance).map(item => item.isrc).join() === 'USUM71911283' &&
    selectBiniItems([senoritaBini], senoritaShawnAlbum).map(item => item.isrc).join() === 'USUM71911283',
  'Señorita matches Cyrillic co-artist on both Romance and Shawn Mendes albums');
  check(selectBiniItems([senoritaBini, { ...senoritaBini, artist_name: 'Shawn Mendes, Camila Cabello', isrc: 'latin-senorita' }],
    senoritaShawnAlbum).map(item => item.isrc).join() === 'latin-senorita,USUM71911283',
  'A full Latin collab match ranks above a partially transliterated collab match');
  for (const [mismatch, item, q] of [
    ['duration off by > 2s', { ...senoritaBini, duration: 194 }, senoritaShawnAlbum],
    ['annihilate duration off by > 2s', { ...annihilateBini, duration: 235 }, annihilateQuery],
    ['fewer artists', { ...senoritaBini, artist_name: 'Camila Cabello' }, senoritaShawnAlbum],
    ['more artists', { ...senoritaBini, artist_name: 'Шон Мендес, Camila Cabello, Extra' }, senoritaShawnAlbum],
    ['wrong Latin co-artist', { ...senoritaBini, artist_name: 'Шон Мендес, Someone Else' }, senoritaShawnAlbum],
    ['unexpected live version', { ...senoritaBini, track_name: 'Señorita (Apple Music Live)' }, senoritaShawnAlbum],
  ] as const) {
    check(selectBiniItems([item], q).length === 0, `Partially transliterated collab rejected on ${mismatch}`);
  }
  const lyricsPlusFixture = { type: 'Word', metadata: { title: 'Test', artist: 'Artist', totalDuration: '3:20' },
    lyrics: [{ time: 1000, duration: 700, text: 'Hello world', syllabus: [
      { time: 1000, duration: 300, text: 'Hello ' }, { time: 1300, duration: 400, text: 'world' },
    ] }] };
  check(adaptLyricsPlus(lyricsPlusFixture, { ...query, durationMs: 200000 })?.lines[0].timing === 'word',
    'LyricsPlus word timestamps adapt without losing spaces');
  check(adaptLyricsPlus({ ...lyricsPlusFixture, metadata: { title: 'Different', artist: 'Artist' } }, query) === null,
    'LyricsPlus wrong-song response rejected');
  check(adaptLyricsPlus({ ...lyricsPlusFixture, lyrics: [{ ...lyricsPlusFixture.lyrics[0], syllabus: [] }] }, query)?.lines[0].timing === 'line',
    'LyricsPlus line timing survives missing syllables');
  const collapsedLyricsPlus = { ...lyricsPlusFixture, lyrics: [
    { time: 0, duration: 0, text: 'First line', syllabus: [] },
    { time: 0, duration: 0, text: 'Second line', syllabus: [] },
  ] };
  const collapsedResult = adaptLyricsPlus(collapsedLyricsPlus, query);
  check(collapsedResult?.lines.length === 2 && collapsedResult.lines.every(line =>
    line.timing === 'none' && line.startMs === null && line.endMs === null),
  'LyricsPlus repeated zero timestamps are untimed, not synchronized');
  check(fromTTML('binilyrics', '<tt><p begin="0">First</p><p begin="0">Second</p></tt>')?.lines.every(line =>
    line.timing === 'none' && line.startMs === null) === true,
  'Bini TTML with repeated zero timestamps becomes untimed');
  const romanTtml = (source: string) => fromTTML(source, '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Word">' +
    '<head><metadata><sourceMetadata xmlns="http://lrc.red/lyric-ttml-internal"><transliterations><transliteration xml:lang="ja-Latn"><text for="L1">' +
    '<span xmlns="http://www.w3.org/ns/ttml" begin="1" end="2">kimi</span><span xmlns="http://www.w3.org/ns/ttml" begin="2" end="3">no</span> ' +
    '<span xmlns="http://www.w3.org/ns/ttml" begin="3" end="4">sen</span></text></transliteration></transliterations></sourceMetadata></metadata></head>' +
    '<body><div begin="1" end="4"><p begin="1" end="4" lrc:key="L1"><span begin="1" end="2">君</span><span begin="2" end="3">の</span>' +
    '<span begin="3" end="4">線</span></p></div></body></tt>');
  const appleRoman = romanTtml('binilyrics');
  check(appleRoman?.romanization === 'apple' && appleRoman.lines[0].roman === 'kimino sen' &&
    appleRoman.lines[0].segments.map(segment => segment.roman).join() === 'kimi,no,sen' && validLyrics(appleRoman),
    "Apple romanization is read per line and per word, matched by each word's start time");
  check(romanTtml('amll')?.lines[0].roman === undefined, 'Romanization is read from Apple files only');
  const biniRoman = (original: string, reading: string, lang = 'en') => fromTTML('binilyrics',
    `<tt xmlns:lrc="http://lrc.red/lyric-ttml-internal" ${lang ? `xml:lang="${lang}"` : ''} lrc:timing="${original.includes('<span') ? 'Word' : 'Line'}">` +
    `<head><transliteration xml:lang="ko-Latn"><text for="L1">${reading}</text></transliteration></head>` +
    `<body><div><p begin="1" end="4" lrc:key="L1">${original}</p></div></body></tt>`);
  const repeated = biniRoman('Blue sky (sky)', 'Blue sky (sky)');
  check(repeated !== null && repeated.romanization === undefined && repeated.lines[0].roman === undefined,
    'A redundant ko-Latn layer on an English line adds no romanization credit');
  const backing = convertToAmllLines(repeated, { position: 'below', swap: false });
  check(backing.length === 2 && backing[0].words[0].word === 'Blue sky' && backing[1].isBG &&
    backing[1].words[0].word === 'sky' && backing.every(line => !line.romanLyric),
    'Duplicate detection precedes the split into lead and backing vocals');
  const tagged = 'Blue sky <span role="x-bg">(sky)</span>';
  const taggedCopy = biniRoman(tagged, tagged);
  const taggedLines = convertToAmllLines(taggedCopy, { position: 'below', swap: false });
  check(taggedCopy?.romanization === undefined && taggedLines.length === 2 && taggedLines[1].isBG &&
    taggedLines.every(line => !line.romanLyric), 'Tagged backing vocals do not turn a copied lead into a distinct reading');
  const timedEcho = '<span begin="1" end="2">Blue</span><span role="x-bg" begin="2" end="3">sky</span>';
  check(biniRoman(timedEcho, timedEcho)?.romanization === undefined &&
    biniRoman(timedEcho, timedEcho.replace('sky', 'cloud'))?.lines[0].segments[1].roman === 'cloud',
    'A distinct timed backing reading survives even if the lead is copied');
  check(biniRoman(tagged, 'Other words')?.lines[0].roman === 'Other words' &&
    biniRoman(tagged, 'Blue sky (sky)')?.romanization === undefined,
    'Tagged vocals keep distinct lead readings and still recognize a copy of the entire line');
  const regionalEnglish = biniRoman('Night, sky!', 'NIGHT  sky', 'en-US');
  check(regionalEnglish !== null && regionalEnglish.romanization === undefined &&
    biniRoman('Café', 'Cafe')?.lines[0].roman === 'Cafe',
    'Case, punctuation and spacing can differ, but accents can carry a distinct reading');
  const syllables = '<span begin="1" end="2">Sun</span><span begin="2" end="3">rise</span>';
  const timedCopy = biniRoman(syllables, syllables);
  const timedWords = convertToAmllLines(timedCopy, { position: 'below', swap: true })[0].words;
  check(timedCopy?.lines[0].timing === 'word' && timedCopy.romanization === undefined &&
    timedWords.every(word => word.romanWord === undefined) &&
    timedWords.map(word => `${word.word}:${word.startTime}-${word.endTime}`).join() === 'Sun:1000-2000,rise:2000-3000',
    'Duplicated syllable annotations disappear without merging or retiming the words');
  const bilingual = biniRoman(`${syllables} <span begin="3" end="4">달</span>`,
    `${syllables} <span begin="3" end="4">dal</span>`);
  const bilingualWords = convertToAmllLines(bilingual, { position: 'below', swap: false })[0].words;
  check(bilingual?.romanization === 'apple' && bilingual.lines[0].roman === 'Sunrise dal' &&
    bilingualWords.filter(word => word.romanWord !== undefined).map(word => word.romanWord).join() === 'Sun,rise,dal',
    'An English tag on mixed lyrics keeps the complete timed reading');
  check(biniRoman('Hola', 'Hola', 'es')?.romanization === 'apple' &&
    biniRoman('Sky', 'Sky', '')?.romanization === 'apple' &&
    biniRoman('Sky 달', 'Sky 달')?.romanization === 'apple',
    'Non-English, untagged and mixed-script songs keep their annotations even when the text matches');
  check(biniRoman(syllables, syllables.replace('Sun</span>', 'Su</span>').replace('rise', 'nrise'))?.romanization === 'apple',
    'Different timed syllables survive even if the joined line matches');
  const mixedSong = fromTTML('binilyrics', '<tt xml:lang="en" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Line">' +
    '<head><transliteration xml:lang="ko-Latn"><text for="A">Blue sky</text><text for="B">dal</text></transliteration></head>' +
    '<body><div><p begin="1" end="2" lrc:key="A">Blue sky</p><p begin="2" end="3" lrc:key="B">달</p></div></body></tt>');
  check(mixedSong?.lines.map(line => line.roman).join() === 'Blue sky,dal',
    'A later Korean line protects the entire song, including earlier English readings');
  const englishHook = '<span begin="2" end="3">Blue</span> <span begin="3" end="4">sky</span>';
  const mixedHook = fromTTML('binilyrics', '<tt xml:lang="ko" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Word">' +
    '<head><transliteration xml:lang="ko-Latn"><text for="A"><span begin="1" end="2">dal</span></text>' +
    `<text for="B">${englishHook}</text><text for="C"><span begin="4" end="5">byeol</span></text></transliteration></head>` +
    '<body><div><p begin="1" end="2" lrc:key="A"><span begin="1" end="2">달</span></p>' +
    `<p begin="2" end="4" lrc:key="B">${englishHook}</p>` +
    '<p begin="4" end="5" lrc:key="C"><span begin="4" end="5">별</span></p></div></body></tt>');
  const hookView = convertToAmllLines(mixedHook, { position: 'below', swap: false });
  check(hookView.flatMap(line => line.words).filter(word => word.romanWord)
    .map(word => `${word.romanWord}@${word.startTime}`).join() === 'dal@1000,Blue@2000,sky@3000,byeol@4000',
    'An English hook between Korean lines retains each word in the synchronized second row');
  check(fromTTML('amll', '<tt xmlns:ttm="http://www.w3.org/ns/ttml#metadata"><p begin="0" end="2"><span begin="0" end="2">Sung</span>' +
    '<span ttm:role="x-bg"><span begin="1" end="2">(Echo)</span><span ttm:role="x-translation" xml:lang="zh-CN">回声</span></span>' +
    '<span ttm:role="x-translation" xml:lang="zh-CN">译文</span><span ttm:role="x-roman">roman</span></p></tt>')?.lines[0].text === 'Sung(Echo)',
    'AMLL translation and romanization spans stay out of the sung text');
  const cruelSummerAmll = fromTTML('amll',
    '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal">' +
    '<body><div begin="8.331" end="11.235"><p begin="8.331" end="11.235" itunes:key="L2" ttm:agent="v1">' +
    '<span begin="8.331" end="8.466">You</span> <span begin="8.525" end="8.889">know</span> <span begin="8.889" end="9.047">tha</span>' +
    '<span begin="9.047" end="9.302">t I</span> <span begin="9.384" end="9.677">caught</span> <span begin="9.677" end="10.214">it</span>' +
    '<span ttm:role="x-translation" xml:lang="zh-CN">你知道我从迷茫中捕获到了自己的心意</span>' +
    '<span ttm:role="x-bg" begin="9.488" end="11.235">' +
    '<span begin="9.488" end="9.666">(Oh</span> <span begin="9.666" end="9.819">yeah,</span> <span begin="9.819" end="10.095">you&apos;re</span> ' +
    '<span begin="10.095" end="10.453">right,</span> <span begin="10.453" end="10.797">I</span> <span begin="10.797" end="10.971">wan</span>' +
    '<span begin="10.971" end="11.235">t it)</span><span ttm:role="x-translation" xml:lang="zh-CN">哦 没错 那正是我渴求</span>' +
    '</span></p></div></body></tt>');
  const cruelSummerLines = convertToAmllLines(cruelSummerAmll, { position: 'below', swap: false });
  check(cruelSummerLines.length === 2 &&
    !cruelSummerLines[0].isBG && cruelSummerLines[0].words.map(word => word.word).join('') === 'You know that I caught it' &&
    cruelSummerLines[1].isBG && cruelSummerLines[1].words.map(word => word.word).join('') === "Oh yeah, you're right, I want it" &&
    cruelSummerLines.every(line => line.romanLyric === '' && line.words.every(word => word.romanWord === undefined)),
    'Cruel Summer AMLL TTML drops lead and backing translations and trims backing brackets in adapter');
  const yoruNiKakeruAmll = fromTTML('amll',
    '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal">' +
    '<body><div begin="00:01.737" end="00:06.722"><p begin="00:01.737" end="00:06.722" ttm:agent="v1" itunes:key="L1">' +
    '<span begin="00:01.737" end="00:02.175">沈</span><span begin="00:02.175" end="00:02.592">む</span><span begin="00:02.592" end="00:02.896">よ</span>' +
    '<span begin="00:02.896" end="00:03.122">う</span><span begin="00:03.122" end="00:03.359">に</span><span begin="00:03.359" end="00:03.580">溶</span>' +
    '<span begin="00:03.580" end="00:03.802">け</span><span begin="00:03.802" end="00:04.073">て</span><span begin="00:04.073" end="00:04.319">ゆ</span>' +
    '<span begin="00:04.319" end="00:04.486">く</span><span begin="00:04.486" end="00:04.652">よ</span><span begin="00:04.652" end="00:05.036">う</span>' +
    '<span begin="00:05.036" end="00:06.722">に</span>' +
    '<span ttm:role="x-translation" xml:lang="zh-CN">像是沉溺溶化一般</span>' +
    '<span ttm:role="x-roman">si zu mu yo u ni to ke te yu ku yo u ni</span>' +
    '</p></div></body></tt>');
  const yoruLines = convertToAmllLines(yoruNiKakeruAmll, { position: 'below', swap: false });
  check(yoruNiKakeruAmll?.romanization === undefined && yoruLines.length === 1 &&
    yoruLines[0].words.map(word => word.word).join('') === '沈むように溶けてゆくように' &&
    yoruLines[0].romanLyric === '' && yoruLines[0].words.every(word => word.romanWord === undefined),
    'Yoru ni Kakeru AMLL TTML drops inline translation and x-roman spans');
  check(fromTTML('amll', '<tt><p begin="0" end="2">First voice</p><p begin="0" end="2">Second voice</p></tt>')?.lines.every(line =>
    line.timing === 'line' && line.endMs === 2000) === true,
  'Two genuinely simultaneous timed lines remain synced');
  check(fromLRC('lrclib', '[00:00]First\n[00:00]Second')?.lines.every(line =>
    line.timing === 'none' && line.startMs === null) === true,
  'LRC with repeated zero timestamps becomes untimed');
  check(fromLRC('custom', '[offset:100]\n[00:00.05]Early')?.lines[0].startMs === 0, 'Offset clamps after subtraction');
  check(adaptLrclib({ syncedLyrics: '[00:01]<00:01.00>Word', plainLyrics: 'Word' })?.lines[0].timing === 'none', 'Unsupported enhanced LRC falls back to plain text');
  check(fromTTML('custom', '<tt><p begin="1" end="2"><![CDATA[Test & text]]></p></tt>')?.lines[0].text === 'Test & text', 'CDATA preserved');
  const originalFetch = globalThis.fetch;
  const ttml = '<tt><p begin="1" end="2">Short</p></tt>';
  const spotifyFixture = { lyrics: { syncType: 'LINE_SYNCED', lines: [
    { startTimeMs: '1000', words: 'First line', endTimeMs: '0' },
    { startTimeMs: '3000', words: 'Second line', endTimeMs: '5000' },
  ] } };
  const spotifyResult = adaptSpotifyLyrics(spotifyFixture, 5000);
  check(spotifyResult?.lines.length === 2 && spotifyResult.lines[0].endMs === 3000,
    'Spotify line timing adapts and infers missing boundary');
  check(adaptSpotifyLyrics({ lyrics: { syncType: 'LINE_SYNCED', lines: [
    { startTimeMs: '0', words: 'First', endTimeMs: '0' },
    { startTimeMs: '0', words: 'Second', endTimeMs: '0' },
  ] } })?.lines.every(line => line.timing === 'none' && line.startMs === null) === true,
  'Spotify with repeated zero timestamps becomes untimed');
  const spotifyInterlude = adaptSpotifyLyrics({ lyrics: { syncType: 'LINE_SYNCED', lines: [
    { startTimeMs: '1000', words: 'First line', endTimeMs: '9000' },
    { startTimeMs: '3000', words: '♪', endTimeMs: '0' },
    { startTimeMs: '12000', words: 'Next line', endTimeMs: '14000' },
  ] } });
  check(spotifyInterlude?.lines.length === 2 && spotifyInterlude.lines[0].endMs === 3000 &&
    spotifyInterlude.lines[1].startMs === 12000,
  'Spotify music note marks an instrumental gap without rendering as a lyric');
  check(adaptSpotifyLyrics({ lyrics: { syncType: 'UNSYNCED', lines: [{ words: 'Plain line' }] } })?.lines[0].timing === 'none',
    'Spotify unsynced lyrics adapt without invented timing');
  check(adaptSpotifyLyrics({ lyrics: { syncType: 'SYLLABLE_SYNCED', lines: [{ words: 'Unsupported' }] } }) === null,
    'Unsupported Spotify timing rejected');
  check(extractQuery({ name: 'Test', artists: [{ name: 'Artist' }], uri: 'spotify:track:track123',
    metadata: { image_url: 'spotify:image:cover' } })?.imageUri === 'spotify:image:cover',
    'Player query carries artwork URI for native Spotify lyrics request');
  const originalSpicetify = (globalThis as any).Spicetify;
  let spotifyHost = '';
  let spotifyPath = '';
  let spotifyParams: Record<string, string | boolean> = {};
  let spotifySend = async (): Promise<{ body: unknown; status: number }> => ({ body: spotifyFixture, status: 200 });
  const spotifyRequest = {
    withHost(value: string) { spotifyHost = value; return this; },
    withPath(value: string) { spotifyPath = value; return this; },
    withQueryParameters(value: Record<string, string | boolean>) { spotifyParams = value; return this; },
    withEndpointIdentifier(_value: string) { return this; },
    withAbortSignal(_value: AbortSignal) { return this; },
    send() { return spotifySend(); },
  };
  const spotifyApi = { Platform: { RequestBuilder: { build: () => spotifyRequest } } };
  try {
    const medleyCalls: URL[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      medleyCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org') return Response.json(wakeCatalog);
      if (url.hostname === 'lyricsplus.binimum.org') return Response.json({ ...lyricsPlusFixture,
        metadata: { title: 'Wake Me Up', artist: 'Avicii', totalDuration: '4:07' } });
      throw new Error('Rejected Bini mixes must not download their lyric files');
    };
    check((await fetchLyrics({ ...wakeQuery, skipCache: true }, undefined, new LyricsCache()))?.source === 'lyricsplus' &&
      medleyCalls.length === 2 && medleyCalls[0].hostname === 'lyrics-api.binimum.org' &&
      medleyCalls[1].hostname === 'lyricsplus.binimum.org',
    'Rejecting the saved Titanium medleys reaches LyricsPlus without downloading the wrong file');
    const biniStaleCache = new LyricsCache();
    await biniStaleCache.set(wakeQuery, {
      source: 'binilyrics',
      instrumental: false,
      lines: [{ text: 'Wrong Titanium medley words', timing: 'line', startMs: 1000, endMs: 2000, segments: [{ text: 'Wrong Titanium medley words', startMs: null, endMs: null, role: null }], agent: null }],
    });
    const legacyMemory = (biniStaleCache as unknown as { memory: MemoryCache }).memory;
    const legacyEntry = legacyMemory.get(getCacheKeys(wakeQuery)[0])!;
    delete legacyEntry.biniMatchPolicy;
    const persistentCache = new IndexedDbStorage();
    await persistentCache.set(legacyEntry);
    check(!(await new LyricsCache().get(wakeQuery)).hit,
      'Persistent Bini results cached under the old matching policy are refreshed');
    const evictedCalls: URL[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      evictedCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org') return Response.json(wakeCatalog);
      if (url.hostname === 'lyricsplus.binimum.org') return Response.json({ ...lyricsPlusFixture,
        metadata: { title: 'Wake Me Up', artist: 'Avicii', totalDuration: '4:07' } });
      throw new Error('Unexpected fetch');
    };
    const cachedWakeResult = await fetchLyrics(wakeQuery, undefined, biniStaleCache);
    check(cachedWakeResult?.source === 'lyricsplus' && !cachedWakeResult.cached && evictedCalls.length === 2,
      'Stale Bini cache for unrequested mix is evicted and reaches LyricsPlus');
    const freshBiniCache = new LyricsCache();
    const freshQuery = { song: 'New Bini result', artist: 'Artist' };
    await freshBiniCache.set(freshQuery, legacyEntry.result);
    check((await freshBiniCache.get(freshQuery)).hit,
      'New Bini results remain usable in memory');
    const freshEntry = (freshBiniCache as unknown as { memory: MemoryCache }).memory.get(getCacheKeys(freshQuery)[0])!;
    await persistentCache.set(freshEntry);
    check((await persistentCache.get(freshEntry.key))?.biniMatchPolicy === 1,
      'Persistent storage writes the Bini matching policy');
    check((await new LyricsCache().get(freshQuery)).hit,
      'New Bini results remain usable after reopening the persistent cache');
    const duplicateQuery = { song: 'Duplicate reading', artist: 'Artist' };
    const oldReading: Lyrics = { ...repeated!, romanization: 'apple',
      lines: repeated!.lines.map(line => ({ ...line, roman: line.text })) };
    await freshBiniCache.set(duplicateQuery, oldReading);
    const cachedReading = await fetchLyrics(duplicateQuery, undefined, freshBiniCache);
    check(cachedReading?.cached === true && cachedReading.romanization === undefined &&
      cachedReading.lines[0].roman === undefined && oldReading.lines[0].roman === 'Blue sky (sky)',
      'Old Bini cache hits drop duplicate readings without refetching or mutating the stored result');
    const otherQuery = { song: 'Unrelated cached song', artist: 'Artist' };
    await persistentCache.set({ ...legacyEntry, key: getCacheKeys(otherQuery)[0],
      result: { ...legacyEntry.result!, source: 'lyricsplus' } });
    check((await new LyricsCache().get(otherQuery)).hit,
      'Other providers keep their existing cached results');
    let lrclibUrl = '';
    globalThis.fetch = async input => {
      if (String(input).includes('/get?')) lrclibUrl = String(input);
      return Response.json({ instrumental: true });
    };
    check((await createLrclibProvider().fetch({ ...query, album: 'Over-constrained album', durationMs: 4000 }))?.instrumental === true,
      'Instrumental transport adapts');
    check(!new URL(lrclibUrl).searchParams.has('album_name') && new URL(lrclibUrl).searchParams.get('duration') === '4',
      'LRCLIB omits album and retains duration');
    globalThis.fetch = async () => Response.json({ syncedLyrics: 'broken', plainLyrics: 'Fallback' });
    check((await createLrclibProvider().fetch(query))?.lines[0].timing === 'none', 'Plain fallback through fetcher');
    let lyricsPlusUrl = '';
    globalThis.fetch = async input => {
      lyricsPlusUrl = String(input);
      return Response.json(lyricsPlusFixture);
    };
    check((await createLyricsPlusProvider().fetch({ ...query, durationMs: 200000 }))?.lines[0].timing === 'word' &&
      new URL(lyricsPlusUrl).searchParams.get('title') === 'Test' &&
      !new URL(lyricsPlusUrl).searchParams.has('duration'),
    'LyricsPlus validates a title and artist lookup locally');
    const soundtrackTitle = 'Love Me Like You Do - From "Fifty Shades Of Grey"';
    const soundtrackUrls: URL[] = [];
    globalThis.fetch = async input => {
      soundtrackUrls.push(new URL(String(input)));
      return Response.json({ ...lyricsPlusFixture,
        metadata: { title: 'Love Me Like You Do', artist: 'Ellie Goulding', totalDuration: '4:10' } });
    };
    check(cleanTitle(soundtrackTitle) === 'Love Me Like You Do' &&
      cleanTitle('From Here to You') === 'From Here to You' &&
      (await createLyricsPlusProvider().fetch({ song: soundtrackTitle, artist: 'Ellie Goulding',
        album: 'Fifty Shades Of Grey (Original Motion Picture Soundtrack)', durationMs: 250000 }))?.lines[0].timing === 'word' &&
      soundtrackUrls.length === 1 &&
      soundtrackUrls[0].searchParams.toString() === 'title=Love+Me+Like+You+Do&artist=Ellie+Goulding',
    'Soundtrack suffix is removed before one LyricsPlus lookup');
    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture,
      metadata: { title: soundtrackTitle, artist: 'Ellie Goulding', totalDuration: '4:10' } });
    check((await createLyricsPlusProvider().fetch({ song: soundtrackTitle,
      artist: 'Ellie Goulding', durationMs: 250000 }))?.lines[0].timing === 'word',
    'LyricsPlus accepts a response that retains the quoted soundtrack suffix');
    for (const [song, album, title, artist] of [
      ['Love Me Like You Do - From "Fifty Shades Of Grey"',
        'Fifty Shades Of Grey (Original Motion Picture Soundtrack)', 'Love Me Like You Do', 'Ellie Goulding'],
      ['Sunflower - Spider-Man: Into the Spider-Verse',
        'Spider-Man: Into the Spider-Verse (Soundtrack From & Inspired by the Motion Picture)', 'Sunflower', 'Post Malone'],
      ['I Knew It, I Knew You - From "Toy Story 5"',
        'I Knew It, I Knew You (From "Toy Story 5")', 'I Knew It, I Knew You', 'Taylor Swift'],
    ]) {
      const urls: URL[] = [];
      globalThis.fetch = async input => {
        urls.push(new URL(String(input)));
        return Response.json({ ...lyricsPlusFixture, metadata: { title, artist, totalDuration: '3:20' } });
      };
      check((await createLyricsPlusProvider().fetch({ song, album, artist, durationMs: 200000 }))?.lines[0].timing === 'word' &&
        urls.length === 1 && urls[0].searchParams.get('title') === title,
      `Screenshot metadata uses one base-title request: ${song}`);
    }
    for (const [song, album, artist, baseTitle] of [
      ['Chuttamalle (From "Devara Part 1")', 'Chuttamalle (From "Devara Part 1")',
        'Shilpa Rao, Anirudh Ravichander, Ramajogayya Sastry', 'Chuttamalle'],
      ['Kesariya (From "Brahmastra")', 'Kesariya (From "Brahmastra")',
        'Pritam, Arijit Singh, Amitabh Bhattacharya', 'Kesariya'],
      ['Back To You - From 13 Reasons Why – Season 2 Soundtrack',
        'Back To You (From 13 Reasons Why – Season 2 Soundtrack)', 'Selena Gomez', 'Back To You'],
    ]) {
      for (const returnedTitle of new Set([song, baseTitle, album])) {
        const urls: URL[] = [];
        globalThis.fetch = async input => {
          urls.push(new URL(String(input)));
          return Response.json({ ...lyricsPlusFixture,
            metadata: { title: returnedTitle, artist, totalDuration: '3:20' } });
        };
        check((await createLyricsPlusProvider().fetch({ song, album, artist, durationMs: 200000 }))?.lines[0].timing === 'word' &&
          urls.length === 1 && urls[0].searchParams.get('title') === baseTitle,
        `Parenthesized film credit accepts full and base response titles: ${returnedTitle}`);
      }
    }
    const choirSong = 'Like a Prayer - Choir Version From ”Deadpool & Wolverine”';
    const choirQuery = { song: choirSong, artist: "I'll Take You There Choir",
      album: 'Deadpool & Wolverine: Madonna\'s "Like a Prayer" EP', durationMs: 200000 };
    const choirUrls: URL[] = [];
    globalThis.fetch = async input => {
      choirUrls.push(new URL(String(input)));
      return Response.json({ ...lyricsPlusFixture, metadata: { title: choirSong,
        artist: choirQuery.artist, totalDuration: '3:20' } });
    };
    check(cleanTitle(choirSong) === choirSong &&
      (await createLyricsPlusProvider().fetch(choirQuery))?.lines[0].timing === 'word' &&
      choirUrls.length === 1 && choirUrls[0].searchParams.get('title') === choirSong,
    'Existing choir-version lookup retains its version and film credit');
    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture,
      metadata: { title: 'Like a Prayer', artist: choirQuery.artist, totalDuration: '3:20' } });
    check(await createLyricsPlusProvider().fetch(choirQuery) === null,
      'A bare original title cannot answer a choir-version request');
    const callingSong = 'Calling (Spider-Man: Across the Spider-Verse) (Metro Boomin & Swae Lee, NAV, feat. A Boogie Wit da Hoodie)';
    const callingArtists = 'Metro Boomin, Swae Lee, NAV, A Boogie Wit da Hoodie';
    const callingQuery = { song: callingSong, artist: callingArtists,
      album: 'METRO BOOMIN PRESENTS SPIDER-MAN: ACROSS THE SPIDER-VERSE (SOUNDTRACK FROM...', durationMs: 200000 };
    check(cleanTitle(callingSong) === callingSong, 'Nested feat credit never leaves a broken parenthesis');
    for (const returnedTitle of ['Calling', 'Calling (Spider-Man: Across the Spider-Verse)', callingSong]) {
      for (const returnedArtist of [callingArtists, 'Metro Boomin']) {
      const urls: URL[] = [];
      globalThis.fetch = async input => {
        urls.push(new URL(String(input)));
        return Response.json({ ...lyricsPlusFixture, metadata: { title: returnedTitle,
          artist: returnedArtist, totalDuration: '3:20' } });
      };
      const callingResult = await createLyricsPlusProvider().fetch(callingQuery);
      check((returnedArtist === callingArtists || returnedTitle === callingSong ? callingResult?.lines[0].timing === 'word' : callingResult === null) &&
        urls.length === 1 && urls[0].searchParams.get('title') === 'Calling',
      `Layered credits require all requested collaborators: ${returnedTitle} / ${returnedArtist}`);
      }
    }
    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture, metadata: {
      title: 'Calling (Different Film)', artist: callingArtists, totalDuration: '3:20' } });
    check(await createLyricsPlusProvider().fetch(callingQuery) === null,
      'Layered-credit cleanup still rejects a different film response');
    for (const [song, artist, album] of [
      ['Song (Live)', 'Artist', 'Live'],
      ['Song (Different Artist)', 'Artist', 'Unrelated'],
      ['Song (Film) (Artist)', 'Artist', 'Unrelated'],
      ['Song (Movie)', 'Artist', 'Someone Presents Movies Soundtrack'],
    ]) {
      const urls: URL[] = [];
      globalThis.fetch = async input => {
        urls.push(new URL(String(input)));
        return new Response(null, { status: 404 });
      };
      await createLyricsPlusProvider().fetch({ song, artist, album, durationMs: 200000 });
      const expected = song === 'Song (Film) (Artist)' ? 'Song (Film)' : song;
      check(urls.length === 1 && urls[0].searchParams.get('title') === expected,
        `Artist cleanup preserves versions and unconfirmed subtitles: ${song}`);
    }
    const featuredRequests: URL[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      featuredRequests.push(url);
      if (url.hostname === 'lyrics-api.binimum.org') return Response.json({ results: [{
        track_name: 'Scared of the Dark', artist_name: 'Lil Wayne, Ty Dolla $ign, XXXTENTACION',
        duration: 200, lyricsUrl: 'https://example.com/featured.ttml',
      }] });
      return new Response(ttml);
    };
    check((await createBiniLyricsProvider().fetch({ song: 'Scared of the Dark (feat. XXXTENTACION)',
      artist: 'Lil Wayne, Ty Dolla $ign, XXXTENTACION',
      album: 'Spider-Man: Into the Spider-Verse (Soundtrack From & Inspired by the Motion Picture)',
      durationMs: 200000 }))?.lines[0].timing === 'line' && featuredRequests.length === 2 &&
      featuredRequests[0].searchParams.get('track') === 'Scared of the Dark' &&
      featuredRequests[0].searchParams.get('artist') === 'Lil Wayne',
    'Existing Bini featured-track lookup retains catalog and TTML behavior');
    for (const [song, artist, album, lookup, primary] of [
      ['Self Love (Spider-Man: Across the Spider-Verse) (Metro Boomin & Coi Leray)',
        'Metro Boomin, Coi Leray', 'METRO BOOMIN PRESENTS SPIDER-MAN: ACROSS THE SPIDER-VERSE (SOUNDTRACK FROM AND INSPIRED BY THE...',
        'Self Love (Spider-Man: Across the Spider-Verse)', 'Metro Boomin'],
      ['All The Stars (with SZA) - From "Black Panther: The Album"',
        'Kendrick Lamar, SZA', 'Black Panther The Album Music From And Inspired By', 'All The Stars', 'Kendrick Lamar'],
    ]) {
      const requests: URL[] = [];
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        requests.push(url);
        if (url.hostname === 'lyrics-api.binimum.org') return Response.json({ results: [{
          track_name: song, artist_name: artist, duration: 200, lyricsUrl: 'https://example.com/existing.ttml',
        }] });
        return new Response(ttml);
      };
      check((await createBiniLyricsProvider().fetch({ song, artist, album, durationMs: 200000 }))?.lines[0].timing === 'line' &&
        requests.length === 2 && requests[0].searchParams.get('track') === lookup &&
        requests[0].searchParams.get('artist') === primary,
      `Already-working Bini lookup remains unchanged: ${song}`);
    }
    for (const song of [
      "You've Got a Friend in Me - From Toy Story",
      "You've Got a Friend in Me (From \"Toy Story\")",
      "You've Got a Friend in Me [From ‘Toy Story’]",
      "You've Got a Friend in Me – From the Original Motion Picture Soundtrack \"Toy Story\"",
    ]) {
      const urls: URL[] = [];
      globalThis.fetch = async input => {
        urls.push(new URL(String(input)));
        return Response.json({ ...lyricsPlusFixture,
          metadata: { title: "You've Got a Friend in Me", artist: 'Randy Newman', totalDuration: '2:04' } });
      };
      check(cleanTitle(song) === "You've Got a Friend in Me" &&
        (await createLyricsPlusProvider().fetch({ song, artist: 'Randy Newman', album: 'Toy Story', durationMs: 124000 }))?.lines[0].timing === 'word' &&
        urls.length === 1 && urls[0].searchParams.get('title') === "You've Got a Friend in Me",
      `LyricsPlus cleans an explicit film credit: ${song}`);
    }
    for (const song of ['From Here to You', 'Run - Away', 'Song - From "Live at Wembley"',
      'Song - From ""', 'Song - From', 'Song - From "Any Film" - Live']) {
      check(cleanTitle(song) === song, `Title cleanup preserves meaningful or incomplete suffix: ${song}`);
    }
    check(cleanTitle('Song (Live) - From "Any Film"') === 'Song (Live)' &&
      cleanTitle('Song - Acoustic - From "Any Film"') === 'Song - Acoustic',
    'Soundtrack cleanup preserves recording qualifiers before the film credit');
    for (const [song, album, title] of [
      ['Song - Up', 'Up (Original Motion Picture Soundtrack)', 'Song'],
      ['Song (Up)', 'Up', 'Song'], ['Song [Up]', 'Up', 'Song'],
      ['Song – Film', 'Film', 'Song'], ['Song — Film', 'Film', 'Song'],
      ['Song - Film', 'Song (Single)', 'Song'], ['Song - Film', 'Song - EP', 'Song'],
      ['Song - Up', 'Upbeat', 'Song - Up'], ['Run - Away', 'Unrelated Album', 'Run - Away'],
      ['Song - Live', 'Live at Wembley', 'Song - Live'],
      ['Song - Acoustic', 'Song - Single', 'Song - Acoustic'],
      ['Song - Remix', 'Remix', 'Song - Remix'],
      ['Song - English Version', 'Song - Single', 'Song - English Version'],
      ['Song (French Version)', 'Song (Single)', 'Song (French Version)'],
      ['Song - Club Mix', 'Song - EP', 'Song - Club Mix'],
    ]) {
      const urls: URL[] = [];
      globalThis.fetch = async input => {
        urls.push(new URL(String(input)));
        return Response.json({ ...lyricsPlusFixture, metadata: { title, artist: 'Artist', totalDuration: '3:20' } });
      };
      check((await createLyricsPlusProvider().fetch({ song, album, artist: 'Artist', durationMs: 200000 }))?.lines[0].timing === 'word' &&
        urls.length === 1 && urls[0].searchParams.get('title') === title,
      `LyricsPlus uses album evidence without stripping version labels: ${song} / ${album}`);
    }
    for (const metadata of [
      { title: 'Different Song', artist: 'Randy Newman', totalDuration: '2:04' },
      { title: "You've Got a Friend in Me", artist: 'Different Artist', totalDuration: '2:04' },
      { title: "You've Got a Friend in Me", artist: 'Randy Newman', totalDuration: '3:04' },
      { title: "You've Got a Friend in Me (Live)", artist: 'Randy Newman', totalDuration: '2:04' },
    ]) {
      globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture, metadata });
      check(await createLyricsPlusProvider().fetch({ song: "You've Got a Friend in Me - From Toy Story",
        artist: 'Randy Newman', album: 'Toy Story', durationMs: 124000 }) === null,
      'Soundtrack lookup rejects the wrong song, artist, duration or recording');
    }
    const sunflowerUrls: URL[] = [];
    globalThis.fetch = async input => {
      sunflowerUrls.push(new URL(String(input)));
      return Response.json({ ...lyricsPlusFixture,
        metadata: { title: 'Sunflower (Spider-Man: Into the Spider-Verse)',
          artist: 'Post Malone, Swae Lee', totalDuration: '2:38.040' } });
    };
    check((await createLyricsPlusProvider().fetch({
      song: 'Sunflower - Spider-Man: Into the Spider-Verse', artist: 'Post Malone, Swae Lee',
      album: 'Sunflower - Single',
      durationMs: 158000,
    }))?.lines[0].timing === 'word' && sunflowerUrls.length === 1 &&
      sunflowerUrls[0].searchParams.get('title') === 'Sunflower' &&
      sunflowerUrls[0].searchParams.get('artist') === 'Post Malone',
    'LyricsPlus uses the base title confirmed by a single album');
    sunflowerUrls.length = 0;
    check((await createLyricsPlusProvider().fetch({
      song: 'Sunflower - Spider-Man: Into the Spider-Verse', artist: 'Post Malone, Swae Lee',
      durationMs: 158000,
    }))?.lines[0].timing === 'word' && sunflowerUrls.length === 1 &&
      sunflowerUrls[0].searchParams.get('title') === 'Sunflower - Spider-Man: Into the Spider-Verse',
    'LyricsPlus preserves an ambiguous suffix without album confirmation');
    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture,
      metadata: { title: 'Sunflower (Different Film)', artist: 'Post Malone, Swae Lee',
        totalDuration: '2:38.040' } });
    check(await createLyricsPlusProvider().fetch({
      song: 'Sunflower - Spider-Man: Into the Spider-Verse', artist: 'Post Malone',
      durationMs: 158000,
    }) === null, 'LyricsPlus rejects a different movie title even with matching artist and duration');
    globalThis.fetch = async input => {
      sunflowerUrls.push(new URL(String(input)));
      return Response.json({ ...lyricsPlusFixture,
        metadata: { title: 'Sunflower', artist: 'Post Malone', totalDuration: '2:38' } });
    };
    sunflowerUrls.length = 0;
    check((await createLyricsPlusProvider().fetch({
      song: 'Sunflower - Film Title', artist: 'Post Malone',
      album: 'Film Title (Original Motion Picture Soundtrack)', durationMs: 158000,
    }))?.lines[0].timing === 'word' && sunflowerUrls[0].searchParams.get('title') === 'Sunflower',
    'LyricsPlus omits another subtitle only when the album confirms it');
    sunflowerUrls.length = 0;
    check(await createLyricsPlusProvider().fetch({
      song: 'Run - Away', artist: 'Post Malone', album: 'Unrelated Album', durationMs: 158000,
    }) === null && sunflowerUrls[0].searchParams.get('title') === 'Run - Away',
    'LyricsPlus preserves a title suffix unrelated to the album');
    const strictQuery = { ...query, album: 'Other release', durationMs: 200000 };
    let missingAttempts = 0;
    globalThis.fetch = async () => { missingAttempts++; return new Response(null, { status: 404 }); };
    check(await createLyricsPlusProvider().fetch(strictQuery) === null && missingAttempts === 1,
      'LyricsPlus does not retry a missing title and artist lookup');
    for (const [metadata, mismatch] of [
      [{ title: 'Different' }, 'title'],
      [{ artist: 'Different' }, 'artist'],
      [{ totalDuration: '3:28' }, 'duration'],
      [{ totalDuration: '' }, 'missing duration'],
    ] as const) {
      let rejectedAttempts = 0;
      globalThis.fetch = async () => { rejectedAttempts++; return Response.json({ ...lyricsPlusFixture,
        metadata: { ...lyricsPlusFixture.metadata, ...metadata } }); };
      check(await createLyricsPlusProvider().fetch(strictQuery) === null && rejectedAttempts === 1,
        `LyricsPlus rejects a recording with mismatched ${mismatch} without retrying`);
    }
    let serverErrorAttempts = 0;
    globalThis.fetch = async () => { serverErrorAttempts++; return new Response(null, { status: 500 }); };
    check(await unreachable(createLyricsPlusProvider().fetch(strictQuery)) && serverErrorAttempts === 1,
      'LyricsPlus reports a server error as unreachable without retrying');
    let rateLimitAttempts = 0;
    globalThis.fetch = async () => { rateLimitAttempts++; return new Response(null, { status: 429 }); };
    check(await unreachable(createLyricsPlusProvider().fetch(strictQuery)) && rateLimitAttempts === 1,
      'LyricsPlus reports one rate-limited request as unreachable');
    globalThis.fetch = async () => new Response(null, { status: 404 });
    check(await createLyricsPlusProvider().fetch(strictQuery) === null,
      'LyricsPlus treats 404 as an answer, not an outage');
    const biniLookupRequests: string[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      biniLookupRequests.push(url.href);
      if (url.hostname === 'lyrics-api.binimum.org' && url.pathname === '/') {
        return Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist', duration: 201,
          lyricsUrl: 'https://example.com/lookup.ttml' }] });
      }
      if (url.href === 'https://example.com/lookup.ttml') return new Response(ttml);
      throw new Error('A successful lookup should not search again');
    };
    check((await createBiniLyricsProvider().fetch({ ...query, album: 'Different release', durationMs: 200500 }))?.lines[0].timing === 'line' &&
      biniLookupRequests.filter(url => url.includes('lyrics-api.binimum.org')).length === 1 &&
      new URL(biniLookupRequests[0]).searchParams.get('track') === 'Test' &&
      new URL(biniLookupRequests[0]).searchParams.get('artist') === 'Artist' &&
      !new URL(biniLookupRequests[0]).searchParams.has('duration') &&
      !new URL(biniLookupRequests[0]).searchParams.has('album'),
    'Bini sends one track and artist lookup, then matches duration locally');
    const loveMeNotCalls: string[] = [];
    globalThis.fetch = async input => {
      const url = String(input);
      loveMeNotCalls.push(url);
      if (url.startsWith('https://lyrics-api.binimum.org/')) return Response.json({ results: [
        { track_name: 'Love Me Not (feat. Rex Orange County)', artist_name: 'Ravyn Lenae',
          album_name: 'Love Me Not (feat. Rex Orange County) - Single', duration: 188,
          timing_type: 'word', lyricsUrl: 'https://lrc.red/s/featured.ttml' },
        { track_name: 'Love Me Not (Mixed)', artist_name: 'Ravyn Lenae',
          album_name: "Today's Hits (DJ Mix)", duration: 145,
          timing_type: 'none', lyricsUrl: 'https://lrc.red/s/mixed.ttml' },
        { track_name: 'Love Me Not', artist_name: 'Ravyn Lenae',
          album_name: "Bird's Eye", duration: 213,
          timing_type: 'word', lyricsUrl: 'https://lrc.red/s/exact.ttml' },
      ] });
      if (url === 'https://lrc.red/s/exact.ttml') {
        return new Response('<tt><p begin="1" end="2"><span begin="1" end="2">Love</span></p></tt>');
      }
      throw new Error(`Wrong lyric candidate requested: ${url}`);
    };
    check((await createBiniLyricsProvider().fetch({ song: 'Love Me Not', artist: 'Ravyn Lenae',
      album: "Bird's Eye", durationMs: 213000 }))?.lines[0].timing === 'word' &&
      loveMeNotCalls.length === 2 &&
      new URL(loveMeNotCalls[0]).searchParams.toString() === 'track=Love+Me+Not&artist=Ravyn+Lenae' &&
      loveMeNotCalls[1] === 'https://lrc.red/s/exact.ttml',
    'One Bini lookup selects the exact recording from featured and mixed variants');
    const biniWordRequests: string[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      biniWordRequests.push(url.href);
      if (url.hostname === 'lyrics-api.binimum.org' && url.pathname === '/') {
        return Response.json({ results: [
          { track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/line.ttml' },
          { track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/word.ttml' },
        ] });
      }
      if (url.pathname === '/line.ttml') return new Response(ttml);
      if (url.pathname === '/word.ttml') return new Response('<tt><p begin="1" end="2"><span begin="1" end="2">Short</span></p></tt>');
      throw new Error('Bini should finish after the lookup candidates');
    };
    check((await createBiniLyricsProvider().fetch(query))?.lines[0].timing === 'word' &&
      biniWordRequests.filter(url => url.includes('lyrics-api.binimum.org')).length === 1,
    'Bini prefers word timing over an earlier line-timed lookup candidate');
    const biniFallbackRequests: string[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      biniFallbackRequests.push(url.href);
      if (url.hostname === 'lyrics-api.binimum.org') {
        return Response.json({ results: [
          { track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/static.ttml' },
        ] });
      }
      if (url.pathname === '/static.ttml') return new Response('<tt><p>Static</p></tt>');
      throw new Error('Unexpected Bini URL');
    };
    check((await createBiniLyricsProvider().fetch(query))?.lines[0].timing === 'none' &&
      biniFallbackRequests.filter(url => url.includes('lyrics-api.binimum.org')).length === 1 &&
      biniFallbackRequests.filter(url => url === 'https://example.com/static.ttml').length === 1,
    'Bini keeps the static result without a second metadata query');
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://lyrics-api.binimum.org/')) {
        return Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist',
          lyricsUrl: 'https://example.com/line.ttml' }] });
      }
      if (url === 'https://example.com/line.ttml') return new Response(ttml);
      if (url.startsWith('https://lyricsplus.binimum.org/')) return Response.json(lyricsPlusFixture);
      throw new Error('Word timing should stop the chain before later providers');
    };
    check((await fetchLyrics({ ...query, skipCache: true }, undefined, new LyricsCache()))?.source === 'lyricsplus',
      'LyricsPlus word timing supersedes Bini line timing');
    let fallbackCalls = 0;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://lyrics-api.binimum.org/')) {
        return Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist',
          lyricsUrl: 'https://example.com/line.ttml' }] });
      }
      if (url === 'https://example.com/line.ttml') return new Response(ttml);
      if (url.startsWith('https://lyricsplus.binimum.org/')) {
        return Response.json({ ...lyricsPlusFixture, lyrics: [{ time: 1000, duration: 700,
          text: 'Hello world', syllabus: [] }] });
      }
      fallbackCalls++;
      throw new Error('Line-synced primary result should stop before fallbacks');
    };
    (globalThis as any).Spicetify = spotifyApi;
    spotifySend = async () => {
      fallbackCalls++;
      return { body: spotifyFixture, status: 200 };
    };
    check((await fetchLyrics({ ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover', skipCache: true }, undefined, new LyricsCache()))?.source === 'binilyrics' &&
      fallbackCalls === 0, 'Bini line timing stops before Spotify and AMLL');
    let spotifyFallbackCalls = 0;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://lyrics-api.binimum.org/')) return Response.json({ results: [] });
      if (url.startsWith('https://lyricsplus.binimum.org/')) {
        return Response.json(collapsedLyricsPlus);
      }
      throw new Error('Spotify line timing should stop before AMLL and LRCLIB');
    };
    spotifySend = async () => {
      spotifyFallbackCalls++;
      return { body: spotifyFixture, status: 200 };
    };
    const wasDebugLogging = isDebugLogging();
    enableLLDebug(true);
    const providerMessages: unknown[][] = [];
    const originalInfo = console.info;
    console.info = (...args) => { providerMessages.push(args); };
    let spotifyFallback: Lyrics | null;
    try {
      spotifyFallback = await fetchLyrics({ ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover', skipCache: true }, undefined, new LyricsCache());
    } finally {
      console.info = originalInfo;
      enableLLDebug(wasDebugLogging);
    }
    const providerPath = providerMessages.find(([message]) => message === '[Liquid Lyrics] Provider path:')?.[1] as
      { selected?: string; attempts?: Array<{ provider: string; outcome: string }> } | undefined;
    check(spotifyFallback?.source === 'spotify' && spotifyFallbackCalls === 1,
      'Static primary lyrics fall through to Spotify line timing');
    check(providerPath?.selected === 'spotify' &&
      providerPath.attempts?.map(attempt => `${attempt.provider}:${attempt.outcome}`).join(',') ===
        'binilyrics:unavailable,lyricsplus:static,spotify:line',
    'Provider path reports only observed outcomes in order');
    const probeCache = new LyricsCache();
    await probeCache.set({ ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover' }, {
      source: 'lrclib', instrumental: false,
      lines: [{ text: 'Cached line', timing: 'line', startMs: 1000, endMs: 2000, agent: null,
        segments: [{ text: 'Cached line', startMs: null, endMs: null, role: null }] }],
    });
    const probeMessages: unknown[][] = [];
    const prevFetch = globalThis.fetch;
    const prevSpotifySend = spotifySend;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://lyrics-api.binimum.org/')) {
        return Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/line.ttml' }] });
      }
      if (url === 'https://example.com/line.ttml') return new Response(ttml);
      if (url.startsWith('https://lyricsplus.binimum.org/')) return Response.json(lyricsPlusFixture);
      if (url.startsWith('https://api.amll.dev/')) return Response.json({ lyrics: null });
      if (url.startsWith('https://lrclib.net/')) return Response.json({ syncedLyrics: '[00:01]Fallback' });
      throw new Error(`Unexpected probe URL: ${url}`);
    };
    spotifySend = async () => ({ body: spotifyFixture, status: 200 });
    enableLLDebug(true);
    console.info = (...args) => { probeMessages.push(args); };
    let probed: Lyrics | null;
    try {
      probed = await fetchLyrics(
        { ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover', probeAll: true },
        undefined,
        probeCache,
      );
    } finally {
      globalThis.fetch = prevFetch;
      spotifySend = prevSpotifySend;
      console.info = originalInfo;
      enableLLDebug(wasDebugLogging);
    }
    const probeReport = probeMessages.find(([message]) => message === '[Liquid Lyrics] Provider probe:')?.[1] as
      { selected?: string; providers?: Array<{ provider: string; outcome: string; lines?: number }> } | undefined;
    check(probed?.source === 'lyricsplus' && !probed.cached &&
      probeReport?.selected === 'lyricsplus' &&
      probeReport.providers?.map(entry => `${entry.provider}:${entry.outcome}`).join(',') ===
        'binilyrics:line,lyricsplus:word,spotify:line,amll:unavailable,lrclib:line' &&
      probeReport.providers.every(entry => entry.outcome === 'unavailable' || typeof entry.lines === 'number'),
    'probeAll bypasses cache, queries all five providers, and logs their outcomes');
    const recached = await fetchLyrics({ ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover' }, undefined, probeCache);
    check(recached?.source === 'lyricsplus' && recached.cached === true,
      'probeAll updates the cache with the selected provider result');
    enableLLDebug(0 as unknown as boolean);
    check(!isDebugLogging(), 'Falsy debug toggle coerces cleanly to disabled');
    enableLLDebug(wasDebugLogging);
    const cachedNote = { ...spotifyInterlude!, lines: [
      { ...spotifyInterlude!.lines[0], endMs: 9000 },
      { text: '♪', timing: 'line' as const, startMs: 3000, endMs: 12000, agent: null,
        segments: [{ text: '♪', startMs: null, endMs: null, role: null }] },
      spotifyInterlude!.lines[1],
    ] };
    const cacheWithNote = new LyricsCache();
    const spotifyQuery = { ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover' };
    await cacheWithNote.set(spotifyQuery, cachedNote);
    const refreshed = await fetchLyrics(spotifyQuery, undefined, cacheWithNote);
    check(refreshed?.source === 'spotify' && !refreshed.cached && spotifyFallbackCalls === 2 &&
      !refreshed.lines.some(line => line.text === '♪'),
    'Cached Spotify music-note lines are refreshed through the provider');
    for (const source of ['lyricsplus', 'binilyrics']) {
      const staleTiming: Lyrics = { ...collapsedResult!, source, lines: collapsedResult!.lines.map(line =>
        ({ ...line, timing: 'line', startMs: 0, endMs: 0 })) };
      const cacheWithCollapsed = new LyricsCache();
      await cacheWithCollapsed.set(spotifyQuery, staleTiming);
      const recovered = await fetchLyrics(spotifyQuery, undefined, cacheWithCollapsed);
      check(recovered?.source === 'spotify' && !recovered.cached &&
        !recovered.lines.some(line => line.startMs === 0 && line.endMs === 0),
      `Cached ${source} zero-time rows cannot block synced fallback`);
    }
    (globalThis as any).Spicetify = originalSpicetify;
    let biniAttempts = 0;
    globalThis.fetch = async input => {
      if (String(input).includes('lyrics-api.binimum.org')) {
        biniAttempts++;
        throw new TypeError('CORS blocked');
      }
      if (String(input).includes('lyricsplus.binimum.org')) return Response.json(lyricsPlusFixture);
      throw new Error('Later provider should not run');
    };
    const afterBiniFailure = await fetchLyrics({ ...query, skipCache: true }, undefined, new LyricsCache());
    check(biniAttempts === 1 && afterBiniFailure?.source === 'lyricsplus' && afterBiniFailure.lines[0].timing === 'word',
      'Bini network failures stop its variants and fall through to LyricsPlus');
    const staticCache = new LyricsCache();
    await staticCache.set(query, { ...good, source: 'lrclib' });
    const upgraded = await fetchLyrics(query, undefined, staticCache);
    check(upgraded?.source === 'lyricsplus' && upgraded.lines[0].timing === 'word' && !upgraded.cached,
      'Cached static lyrics are upgraded when a synced provider responds');
    const instrumentalCache = new LyricsCache();
    await instrumentalCache.set(query, { source: 'lrclib', instrumental: true, lines: [] });
    let instrumentalRequests = 0;
    globalThis.fetch = async () => { instrumentalRequests++; return new Response(null, { status: 404 }); };
    const cachedInstrumental = await fetchLyrics(query, undefined, instrumentalCache);
    check(cachedInstrumental?.instrumental === true && cachedInstrumental.cached === true && instrumentalRequests === 0,
      'Cached instrumental tracks are not looked up again');
    setMarkedInstrumental('markedTrack', true);
    let markedRequests = 0;
    globalThis.fetch = async () => { markedRequests++; return new Response(null, { status: 404 }); };
    const marked = await fetchLyrics({ ...query, spotifyId: 'markedTrack' }, undefined, new LyricsCache());
    check(marked?.source === 'user' && marked.instrumental && markedRequests === 0, 'Tracks marked instrumental are not looked up');
    setMarkedInstrumental('markedTrack', false);
    await fetchLyrics({ ...query, spotifyId: 'markedTrack', skipCache: true }, undefined, new LyricsCache());
    check(markedRequests > 0, 'Unmarked tracks are looked up again');
    let mixedBiniAttempts = 0;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://lyrics-api.binimum.org/')) {
        mixedBiniAttempts++;
        if (mixedBiniAttempts === 1) throw new TypeError('CORS blocked');
        return Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/test.ttml' }] });
      }
      if (url === 'https://example.com/test.ttml') return new Response(ttml);
      throw new Error('Later provider should not run');
    };
    check(await unreachable(createBiniLyricsProvider().fetch(query)) && mixedBiniAttempts === 1,
      'Bini does not repeat metadata searches after a network failure');
    globalThis.fetch = async input => String(input).startsWith('https://lyrics-api.binimum.org/')
      ? Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/test.ttml' }] })
      : new Response(null, { status: 503 });
    check(await unreachable(createBiniLyricsProvider().fetch(query)),
      'Bini reports a found song whose lyric file server is down as unreachable');
    globalThis.fetch = async input => String(input).startsWith('https://lyrics-api.binimum.org/')
      ? Response.json({ results: [{ track_name: 'Test', artist_name: 'Artist', lyricsUrl: 'https://example.com/test.ttml' }] })
      : new Response(null, { status: 404 });
    check(await createBiniLyricsProvider().fetch(query) === null,
      'Bini treats a missing lyric file as an answer');
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/get') && url.searchParams.has('spotifyId')) {
        return Response.json({ data: { lyrics: '<tt><p>Static</p></tt>' } });
      }
      if (url.pathname.endsWith('/search')) return Response.json({ data: { items: [
        { id: 7, musicNames: ['Test'], artistNames: ['Artist'] },
      ] } });
      return Response.json({ data: { lyrics: ttml } });
    };
    check((await createAmllProvider().fetch({ ...query, spotifyId: 'track123' }))?.lines[0].timing === 'line',
      'AMLL search can replace a static exact-ID response');
    let albumFiltered = false;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        albumFiltered = url.searchParams.has('albumName');
        return Response.json({ data: { items: [
          { id: 7, musicNames: ['Test'], artistNames: ['Artist'] },
        ] } });
      }
      return Response.json({ data: { lyrics: ttml } });
    };
    check((await createAmllProvider().fetch({ ...query, album: 'Different release' }))?.lines[0].timing === 'line' && !albumFiltered,
      'AMLL searches once without a restrictive album filter');
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      return url.pathname.endsWith('/get')
        ? Response.json({ plainLyrics: 'Static exact' })
        : Response.json([{ trackName: 'Test', artistName: 'Artist', syncedLyrics: '[00:01]Synced search' }]);
    };
    check((await createLrclibProvider().fetch(query))?.lines[0].timing === 'line',
      'LRCLIB search can replace static exact response');
    (globalThis as any).Spicetify = spotifyApi;
    spotifySend = async () => ({ body: spotifyFixture, status: 200 });
    check((await createSpotifyLyricsProvider().fetch({ ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover', durationMs: 5000 }))?.source === 'spotify' &&
      spotifyHost === 'https://spclient.wg.spotify.com/color-lyrics/v2' &&
      spotifyPath === '/track/track123/image/spotify%3Aimage%3Acover' &&
      spotifyParams.format === 'json' && spotifyParams.vocalRemoval === false,
      'Spotify provider uses native request builder with track and image IDs');
    check(await createSpotifyLyricsProvider().fetch({ ...query, spotifyId: undefined }) === null,
      'Spotify provider requires track ID');
    check(await createSpotifyLyricsProvider().fetch({ ...query, spotifyId: 'track123' }) === null,
      'Spotify provider requires image URI');
    spotifySend = () => new Promise(() => {});
    const spotifyAbort = new AbortController();
    setTimeout(() => spotifyAbort.abort(), 10);
    check(await createSpotifyLyricsProvider().fetch({ ...query, spotifyId: 'track123', imageUri: 'spotify:image:cover' }, spotifyAbort.signal) === null,
      'Spotify provider stops waiting when caller aborts');
    spotifySend = async () => ({ body: spotifyFixture, status: 200 });
    let amllCalls = 0;
    globalThis.fetch = async input => {
      if (!String(input).startsWith('https://api.amll.dev')) return new Response(null, { status: 404 });
      amllCalls++;
      return Response.json({ data: { lyrics: '<tt><p begin="1" end="2"><span begin="1" end="2">你好</span></p></tt>' } });
    };
    const spotifyIds = { spotifyId: 'track123', imageUri: 'spotify:image:cover', skipCache: true };
    const chinese = await fetchLyrics({ song: '你好', artist: '周杰倫', ...spotifyIds }, undefined, new LyricsCache());
    check(chinese?.source === 'amll' && chinese.lines[0].timing === 'word',
      'A Chinese song asks AMLL for word timing before taking Spotify line timing');
    amllCalls = 0;
    const english = await fetchLyrics({ ...query, ...spotifyIds }, undefined, new LyricsCache());
    check(english?.source === 'spotify' && amllCalls === 0, 'Other songs still stop at Spotify line timing');
    (globalThis as any).Spicetify = originalSpicetify;
    globalThis.fetch = async () => { throw new Error('network unavailable'); };
    for (const provider of createDefaultChain()) {
      // Spotify's own client does not report outages in a known shape, so it keeps answering null.
      check(provider.id === 'spotify' ? await provider.fetch(query) === null : await unreachable(provider.fetch(query)),
        `Offline ${provider.id} reports unreachable`);
    }
    const offlineCache = new LyricsCache();
    check(await unreachable(fetchLyrics({ ...query, song: 'Offline song' }, undefined, offlineCache)),
      'No lyrics while providers are down is an outage, not a miss');
    globalThis.fetch = async () => new Response(null, { status: 404 });
    check(await fetchLyrics({ ...query, song: 'Missing song' }, undefined, offlineCache) === null,
      'No lyrics from providers that answered is a plain miss');
    globalThis.fetch = async input => String(input).startsWith('https://lrclib.net/api/get')
      ? Response.json({ syncedLyrics: '[00:01]Line timing only' })
      : new Response(null, { status: 502 });
    const outageQuery = { ...query, song: 'Outage song' };
    const duringOutage = await fetchLyrics(outageQuery, undefined, offlineCache);
    check(duringOutage?.source === 'lrclib' && !(await offlineCache.get(outageQuery)).hit,
      'A weaker result found while a provider was down is shown but not cached');
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://lrclib.net/api/get')) return Response.json({ syncedLyrics: '[00:01]Line timing only' });
      return new Response(null, { status: url.startsWith('https://api.amll.dev') ? 503 : 404 });
    };
    const fallbackOutageQuery = { ...query, song: 'Fallback outage song' };
    check((await fetchLyrics(fallbackOutageQuery, undefined, offlineCache))?.source === 'lrclib' &&
      (await offlineCache.get(fallbackOutageQuery)).hit,
      'Line timing is cached when only a fallback provider, which has no word timing, was down');
    globalThis.fetch = async (_input, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
    for (const provider of createDefaultChain()) {
      if (provider.id === 'spotify') continue;
      const stopping = new AbortController();
      const task = provider.fetch(query, stopping.signal);
      setTimeout(() => stopping.abort(), 5);
      check(await task === null, `${provider.id} returns null, not unreachable, when the track changes mid-request`);
    }
    const stopped = new AbortController();
    stopped.abort();
    let requested = false;
    globalThis.fetch = async () => { requested = true; return new Response('unexpected'); };
    for (const provider of createDefaultChain()) check(await provider.fetch(query, stopped.signal) === null, 'Pre-aborted provider returns null');
    check(!requested, 'Pre-aborted providers make no network requests');
    const featured = { song: '1989 (feat. Charli Lucas)', artist: 'Nightly, Charli Lucas',
      album: '1989 - Single', durationMs: 154000 };
    const cleanFeatured = createCleanQuery(featured)!;
    check(cleanFeatured.song === '1989' && cleanFeatured.artist === featured.artist &&
      cleanFeatured.album === featured.album && cleanFeatured.durationMs === featured.durationMs,
      'Title cleanup preserves the full recording metadata');
    for (const artist of ['Nightly', 'Nightly, Fly By Midnight', 'Charli Lucas', 'Nightly, Charli Lucas Tribute']) {
      check(scoreCandidate(featured, { titles: ['1989'], artists: [artist], durationMs: 155000 }) === null,
        `Featured recording rejects incomplete or conflicting artists: ${artist}`);
      check(scoreCandidate(cleanFeatured, { titles: ['1989'], artists: [artist], durationMs: 155000 }) === null,
        `Cleaned fallback retains the featured artist constraint: ${artist}`);
    }
    check(scoreCandidate(featured, { titles: ['1989'], artists: ['Charli Lucas', 'Nightly'], durationMs: 155000 }) !== null,
      'Artist order does not change recording identity');
    const catalog = [
      { track_name: '1989', artist_name: 'Nightly', duration: 204, isrc: 'QM24S2506341' },
      { track_name: '1989', artist_name: 'Nightly, Fly By Midnight', duration: 186, isrc: 'QM24S2602188' },
      { track_name: '1989', artist_name: 'Nightly, Charli Lucas', duration: 155, isrc: 'QM24S2601449' },
      { track_name: '1989 - Leondis remix', artist_name: 'Nightly', duration: 176, isrc: 'QM24S2601451' },
    ].map(item => ({ ...item, lyricsUrl: `https://lrc.red/s/${item.isrc}.ttml` }));
    check(selectBiniItems(catalog, featured).map(item => item.isrc).join() === 'QM24S2601449',
      'The supplied 1989 catalog selects only the Charli Lucas recording');
    check(selectBiniItems(catalog.map(item => ({ ...item, duration: 155 })), featured)
      .map(item => item.isrc).join() === 'QM24S2601449',
      'Artist identity disambiguates recordings even with identical durations');
    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture, metadata: {
      title: '1989', artist: 'Nightly', totalDuration: '2:35' } });
    check(await createLyricsPlusProvider().fetch(featured) === null,
      'LyricsPlus cannot answer a featured recording with primary-only metadata');
    for (const artistName of ['Nightly', 'Nightly, Fly By Midnight', 'Nightly, Charli Lucas']) {
      globalThis.fetch = async input => String(input).includes('/search?') ? Response.json([]) : Response.json({
        trackName: '1989', artistName, duration: 155, syncedLyrics: '[00:01]Recording fixture',
      });
      const lrclib = await createLrclibProvider().fetch(featured);
      check(artistName === featured.artist ? lrclib?.source === 'lrclib' : lrclib === null,
        `LRCLIB exact lookup validates the collaborator: ${artistName}`);
    }
    const recordingCache = new LyricsCache();
    const heatSolo = { song: 'Heat Waves', artist: 'Glass Animals', album: 'Dreamland', durationMs: 239000 };
    const heatFeatured = { ...heatSolo, artist: 'Glass Animals, iann dior', album: 'Heat Waves' };
    const heatCatalog = [heatSolo, heatFeatured].map((recording, index) => ({
      track_name: recording.song, artist_name: recording.artist, album_name: recording.album,
      duration: 239, isrc: `heat-fixture-${index}`, lyricsUrl: `https://example.com/heat-${index}.ttml`,
    }));
    for (const title of ['Heat Waves (feat. iann dior)', 'Heat Waves (with iann dior)', 'Heat Waves - iann dior']) {
      check(scoreCandidate(heatFeatured, { titles: [title], artists: ['Glass Animals'], durationMs: 239000 }) !== null,
        `A featured artist named in the title satisfies the credit: ${title}`);
    }
    check(scoreCandidate(heatSolo, { titles: ['Heat Waves (feat. iann dior)'], artists: ['Glass Animals'],
      durationMs: 239000 }) === null, 'Title-only feature credit cannot answer a solo request');
    check(scoreCandidate(heatFeatured, { titles: ['Heat Waves (feat. iann diorama)'], artists: ['Glass Animals'],
      durationMs: 239000 }) === null, 'Partial artist substrings cannot satisfy a featured credit');
    const titleOnlyFeature = createCleanQuery({ ...heatSolo, song: 'Heat Waves (feat. iann dior)' })!;
    check(titleOnlyFeature.artist === heatFeatured.artist && scoreCandidate(titleOnlyFeature, {
      titles: ['Heat Waves'], artists: ['Glass Animals'], durationMs: 239000,
    }) === null, 'Cleaning a title-only guest preserves that guest in fallback identity');
    const waiting = { song: 'Waiting', artist: 'Vicetone, Daisy Guttridge', durationMs: 205714 };
    check(selectBiniItems([{ track_name: 'Waiting (feat. Daisy Guttridge)', artist_name: 'Vicetone',
      duration: 206, lyricsUrl: 'https://lrc.red/s/CA6D21900139.ttml' }], waiting).length === 1,
      'Waiting accepts the real Bini entry whose guest credit appears only in its title');
    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture, metadata: {
      title: 'Waiting (feat. Daisy Guttridge)', artist: 'Vicetone', totalDuration: '3:25.714',
    } });
    check((await createLyricsPlusProvider().fetch(waiting))?.source === 'lyricsplus',
      'Waiting accepts LyricsPlus metadata with a title-only guest credit');

    globalThis.fetch = async () => Response.json({ ...lyricsPlusFixture, metadata: {
      title: callingBini.track_name, artist: callingBini.artist_name, totalDuration: '3:39.453',
    } });
    check((await createLyricsPlusProvider().fetch(callingFull))?.source === 'lyricsplus',
      'Calling accepts LyricsPlus Apple metadata with mid-title feature credit');

    const lpTitles: string[] = [];
    globalThis.fetch = async input => {
      const requestedTitle = new URL(String(input)).searchParams.get('title') ?? '';
      lpTitles.push(requestedTitle);
      if (requestedTitle === "That's So True") {
        return Response.json({ ...lyricsPlusFixture, metadata: {
          title: "That's So True", artist: 'Gracie Abrams', totalDuration: '2:46.300',
        } });
      }
      return Response.json({ ...lyricsPlusFixture, metadata: { source: 'QQ Music' } });
    };
    const retriedAscii = await createLyricsPlusProvider().fetch(thatsSoTrue);
    check(retriedAscii?.source === 'lyricsplus' && lpTitles.join('|') === "That’s So True|That's So True",
      'LyricsPlus retries once with an ASCII apostrophe when the curly lookup misses');

    lpTitles.length = 0;
    const dontStartAscii = { song: "Don't Start Now", artist: 'Dua Lipa', durationMs: 183290 };
    globalThis.fetch = async input => {
      const requestedTitle = new URL(String(input)).searchParams.get('title') ?? '';
      lpTitles.push(requestedTitle);
      if (requestedTitle === 'Don’t Start Now') {
        return Response.json({ ...lyricsPlusFixture, metadata: {
          title: 'Don’t Start Now', artist: 'Dua Lipa', totalDuration: '3:03.290',
        } });
      }
      return new Response(null, { status: 404 });
    };
    const retriedCurly = await createLyricsPlusProvider().fetch(dontStartAscii);
    check(retriedCurly?.source === 'lyricsplus' && lpTitles.join('|') === "Don't Start Now|Don’t Start Now",
      'LyricsPlus retries once with a curly apostrophe when the ASCII lookup misses');

    lpTitles.length = 0;
    const firstHitCurly = await createLyricsPlusProvider().fetch({ ...dontStartAscii, song: 'Don’t Start Now' });
    check(firstHitCurly?.source === 'lyricsplus' && lpTitles.length === 1,
      'LyricsPlus does not retry apostrophe titles when the first lookup succeeds');

    lpTitles.length = 0;
    globalThis.fetch = async input => {
      lpTitles.push(new URL(String(input)).searchParams.get('title') ?? '');
      return new Response(null, { status: 404 });
    };
    check(await createLyricsPlusProvider().fetch({ song: 'Blinding Lights', artist: 'The Weeknd', durationMs: 200040 }) === null &&
      lpTitles.length === 1,
    'LyricsPlus does not retry titles without apostrophes');

    // Spotify ID -> 32-char hex GID conversion and ISRC metadata lookup
    check(spotifyIdToGid('3USxtqRwSYz57Ewm6wWRMp') === '80b6c2d81af44f3294445e71ab20b87d' &&
      spotifyIdToGid('3ZuODl7QqOQWVAOrLZJOsU') === '83292f8073ec40179aa882392b403510' &&
      spotifyIdToGid('') === null &&
      spotifyIdToGid('track123') === null &&
      spotifyIdToGid('zzzzzzzzzzzzzzzzzzzzzz') === null,
    'Spotify track ID converts to its exact 32-char hex GID and rejects invalid IDs');

    let isrcMetaCalls = 0;
    let isrcMetaPath = '';
    let isrcMetaAccept = '';
    const isrcLookup = createSpotifyIsrcLookup(() => ({
      build() {
        const req = {
          withHost() { return req; },
          withPath(path: string) { isrcMetaPath = path; return req; },
          withHeaders(headers: Iterable<[string, string]>) {
            for (const [k, v] of headers) if (k.toLowerCase() === 'accept') isrcMetaAccept = v;
            return req;
          },
          withQueryParameters() { return req; },
          withEndpointIdentifier() { return req; },
          withAbortSignal() { return req; },
          async send() {
            isrcMetaCalls++;
            return { status: 200, body: { name: 'Heat Waves', external_id: [{ type: 'isrc', id: 'GBUM72000433' }] } };
          },
        };
        return req;
      },
    }));
    const firstIsrc = await isrcLookup('3USxtqRwSYz57Ewm6wWRMp');
    const cachedIsrc = isrcLookup('3USxtqRwSYz57Ewm6wWRMp');
    check(firstIsrc === 'GBUM72000433' && cachedIsrc === 'GBUM72000433' && isrcMetaCalls === 1 &&
      isrcMetaPath === '/metadata/4/track/80b6c2d81af44f3294445e71ab20b87d' && isrcMetaAccept === 'application/json',
    'Spotify ISRC lookup requests JSON metadata by GID and caches the result');

    const failingIsrcLookup = createSpotifyIsrcLookup(() => ({
      build() {
        const req = {
          withHost() { return req; },
          withPath() { return req; },
          withHeaders() { return req; },
          withQueryParameters() { return req; },
          withEndpointIdentifier() { return req; },
          withAbortSignal() { return req; },
          async send() { throw new Error('offline'); },
        };
        return req;
      },
    }));
    check((await failingIsrcLookup('3USxtqRwSYz57Ewm6wWRMp')) === undefined,
      'Failed Spotify ISRC metadata lookup resolves to undefined without throwing');

    let resolverCalls = 0;
    const countingResolver = async () => { resolverCalls++; return 'USUM72308543'; };
    const isrcRequests: string[] = [];
    globalThis.fetch = async input => { isrcRequests.push(String(input)); return new Response(null, { status: 404 }); };
    const isrcCallingQuery: LyricsQuery = { song: 'Calling', artist: 'Metro Boomin', durationMs: 219000, spotifyId: '3USxtqRwSYz57Ewm6wWRMp' };
    const wordCache = new LyricsCache();
    await wordCache.set(isrcCallingQuery, { source: 'lyricsplus', instrumental: false, lines: [{
      text: 'Hi', timing: 'word', startMs: 0, endMs: 1000, agent: null,
      segments: [{ text: 'Hi', startMs: 0, endMs: 1000, role: null }],
    }] });
    const cachedCalling = await fetchLyrics(isrcCallingQuery, undefined, wordCache, countingResolver);
    check(cachedCalling?.cached === true && resolverCalls === 0 && isrcRequests.length === 0,
      'Saved lyrics return without waiting for the Spotify ISRC lookup');
    await fetchLyrics({ ...isrcCallingQuery, skipCache: true }, undefined, new LyricsCache(), countingResolver);
    check(resolverCalls === 1 && isrcRequests.some(url => url.includes('isrc=USUM72308543')),
      'A cache miss resolves the ISRC and passes it to the providers');
    await fetchLyrics({ song: 'Local Song', artist: 'Artist', skipCache: true }, undefined, new LyricsCache(), countingResolver);
    check(resolverCalls === 1, 'Tracks without a Spotify ID (local files, podcasts) skip the ISRC lookup');
    isrcRequests.length = 0;
    await fetchLyrics({ ...isrcCallingQuery, skipCache: true }, undefined, new LyricsCache(),
      async () => { throw new Error('metadata failed'); });
    check(isrcRequests.length > 0 && !isrcRequests.some(url => url.includes('isrc=')),
      'ISRC lookup failure still fetches lyrics by name');

    // Recorded BiniLyrics ?isrc= responses (no live calls)
    const recordedCallingIsrcHit = {
      results: [{
        album_name: 'METRO BOOMIN PRESENTS SPIDER-MAN: ACROSS THE SPIDER-VERSE (SOUNDTRACK FROM AND INSPIRED BY THE MOTION PICTURE)',
        artist_name: 'Metro Boomin, Swae Lee, NAV',
        duration: 219,
        id: 'USUM72308543',
        isrc: 'USUM72308543',
        lyricsUrl: 'https://lrc.red/s/USUM72308543.ttml',
        timing_type: 'word',
        track_name: 'Calling (feat. A Boogie wit da Hoodie) [Spider-Man: Across the Spider-Verse]',
      }],
      source: 'HIT-LRC-RED',
      total: 1,
    };
    const recordedIsrcMiss = { results: [], source: 'MISS-LRC-RED', total: 0 };
    const wordTtml = '<tt><p begin="1" end="2"><span begin="1" end="2">Metro!</span></p></tt>';
    const lineTtml = '<tt><p begin="1" end="2">Line only</p></tt>';

    check(selectBiniIsrcItems(recordedCallingIsrcHit.results, { ...callingFull, isrc: 'USUM72308543' }).length === 1 &&
      selectBiniIsrcItems(recordedCallingIsrcHit.results, { ...callingFull, isrc: 'USUM72308543', durationMs: 245000 }).length === 0 &&
      selectBiniIsrcItems([{ ...recordedCallingIsrcHit.results[0], artist_name: 'メトロ・ブーミン' }],
        { ...callingFull, isrc: 'USUM72308543' }).length === 1 &&
      selectBiniIsrcItems([{ ...recordedCallingIsrcHit.results[0], track_name: 'すずめ (feat. 十明)', artist_name: 'RADWIMPS', duration: 236 }],
        { song: 'Suzume (feat. Toaka)', artist: 'RADWIMPS, Toaka', durationMs: 236391, isrc: 'JPV972200075' }).length === 1 &&
      selectBiniIsrcItems([{ ...recordedCallingIsrcHit.results[0], track_name: 'Completely Different Song', artist_name: 'Unrelated Artist' }],
        { ...callingFull, isrc: 'USUM72308543' }).length === 0,
    'ISRC hit requires matching length plus either matching title or matching artist');

    const isrcCalls: URL[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      isrcCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('isrc')) {
        return Response.json({
          ...recordedCallingIsrcHit,
          results: [{
            ...recordedCallingIsrcHit.results[0],
            track_name: 'Completely Different Song',
            artist_name: 'Unrelated Artist',
            lyricsUrl: 'https://lrc.red/s/WRONG0000001.ttml',
          }],
        });
      }
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('track')) {
        return Response.json(recordedCallingIsrcHit);
      }
      if (url.href === 'https://lrc.red/s/USUM72308543.ttml') return new Response(wordTtml);
      throw new Error(`Mismatched ISRC file should not download: ${url}`);
    };
    const isrcWrongSongFallback = await createBiniLyricsProvider().fetch({ ...callingFull, isrc: 'USUM72308543' });
    check(isrcWrongSongFallback?.lines[0].timing === 'word' &&
      !isrcCalls.some(url => url.href === 'https://lrc.red/s/WRONG0000001.ttml') &&
      isrcCalls.some(url => url.searchParams.has('track')),
    'Same-length wrong-song ISRC hit is rejected and falls through to name search');

    isrcCalls.length = 0;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      isrcCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.get('isrc') === 'USUM72308543') {
        return Response.json(recordedCallingIsrcHit);
      }
      if (url.href === 'https://lrc.red/s/USUM72308543.ttml') return new Response(wordTtml);
      throw new Error(`Unexpected request on word ISRC hit: ${url}`);
    };
    const isrcWordResult = await createBiniLyricsProvider().fetch({ ...callingFull, isrc: 'USUM72308543' });
    check(isrcWordResult?.lines[0].timing === 'word' && isrcCalls.length === 2 &&
      isrcCalls[0].searchParams.get('isrc') === 'USUM72308543' &&
      !isrcCalls.some(url => url.searchParams.has('track')),
    'Bini ISRC word hit stops early without running name search');

    isrcCalls.length = 0;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      isrcCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('isrc')) {
        return Response.json(recordedCallingIsrcHit);
      }
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('track')) {
        return Response.json({ results: [{
          ...recordedCallingIsrcHit.results[0],
          lyricsUrl: 'https://lrc.red/s/USUM72308543-word.ttml',
        }] });
      }
      if (url.href === 'https://lrc.red/s/USUM72308543.ttml') return new Response(lineTtml);
      if (url.href === 'https://lrc.red/s/USUM72308543-word.ttml') return new Response(wordTtml);
      return new Response(null, { status: 404 });
    };
    const isrcLineUpgraded = await createBiniLyricsProvider().fetch({ ...callingFull, isrc: 'USUM72308543' });
    check(isrcLineUpgraded?.lines[0].timing === 'word' &&
      isrcCalls.some(url => url.searchParams.has('isrc')) &&
      isrcCalls.some(url => url.searchParams.has('track')),
    'Bini line-only ISRC hit still runs name search and upgrades to word timing');

    isrcCalls.length = 0;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      isrcCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('isrc')) {
        return Response.json(recordedCallingIsrcHit);
      }
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('track')) {
        return Response.json({ results: [] });
      }
      if (url.href === 'https://lrc.red/s/USUM72308543.ttml') return new Response(lineTtml);
      return new Response(null, { status: 404 });
    };
    const isrcLineKept = await createBiniLyricsProvider().fetch({ ...callingFull, isrc: 'USUM72308543' });
    check(isrcLineKept?.lines[0].timing === 'line' &&
      isrcCalls.some(url => url.searchParams.has('track')),
    'Bini line-only ISRC hit is kept as fallback when name search misses');

    isrcCalls.length = 0;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      isrcCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('isrc')) {
        return Response.json(recordedIsrcMiss);
      }
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('track')) {
        return Response.json(recordedCallingIsrcHit);
      }
      if (url.href === 'https://lrc.red/s/USUM72308543.ttml') return new Response(wordTtml);
      return new Response(null, { status: 404 });
    };
    const isrcMissFallback = await createBiniLyricsProvider().fetch({ ...callingFull, isrc: 'ZZAAA0000000' });
    check(isrcMissFallback?.lines[0].timing === 'word' &&
      isrcCalls[0].searchParams.get('isrc') === 'ZZAAA0000000' &&
      isrcCalls[1].searchParams.has('track'),
    'Recorded MISS-LRC-RED ISRC response falls through to Bini name search');

    isrcCalls.length = 0;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      isrcCalls.push(url);
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('isrc')) {
        return Response.json(recordedCallingIsrcHit);
      }
      if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.has('track')) {
        return Response.json({ results: [{
          ...recordedCallingIsrcHit.results[0],
          duration: 245,
          lyricsUrl: 'https://lrc.red/s/USUM72308543-alt.ttml',
        }] });
      }
      if (url.href === 'https://lrc.red/s/USUM72308543-alt.ttml') return new Response(wordTtml);
      throw new Error(`Length-mismatched ISRC file should not download: ${url}`);
    };
    const isrcLengthFallback = await createBiniLyricsProvider().fetch({ ...callingFull, isrc: 'USUM72308543', durationMs: 245000 });
    check(isrcLengthFallback?.lines[0].timing === 'word' &&
      !isrcCalls.some(url => url.href === 'https://lrc.red/s/USUM72308543.ttml') &&
      isrcCalls.some(url => url.searchParams.has('track')),
    'Length-mismatched ISRC hit is rejected without downloading TTML and falls through to name search');

    const recordedIsrcCases = [
      {
        label: 'Wake Me Up passes ISRC check despite Radio Edit version marker',
        query: { song: 'Wake Me Up', artist: 'Avicii', album: 'True', durationMs: 247427, isrc: 'SEUM71301326' },
        response: {
          results: [{
            album_name: 'True',
            artist_name: 'Avicii',
            duration: 247,
            id: 'SEUM71301326',
            isrc: 'SEUM71301326',
            lyricsUrl: 'https://lrc.red/s/SEUM71301326.ttml',
            timing_type: 'word',
            track_name: 'Wake Me Up (Radio Edit)',
          }],
          source: 'HIT-LRC-RED',
          total: 1,
        },
      },
      {
        label: 'Let Me Go passes ISRC check despite WATT vs Andrew Watt artist alias',
        query: {
          song: 'Let Me Go (with Alesso, Florida Georgia Line & watt)',
          artist: 'Hailee Steinfeld, Alesso, Florida Georgia Line, WATT',
          album: 'Let Me Go',
          durationMs: 174800,
          isrc: 'USUM71709685',
        },
        response: {
          results: [{
            album_name: 'Midnight Hour - EP',
            artist_name: 'Hailee Steinfeld, Alesso',
            duration: 175,
            id: 'USUM71709685',
            isrc: 'USUM71709685',
            lyricsUrl: 'https://lrc.red/s/USUM71709685.ttml',
            timing_type: 'word',
            track_name: 'Let Me Go (feat. Florida Georgia Line & Andrew Watt)',
          }],
          source: 'HIT-LRC-RED',
          total: 1,
        },
      },
      {
        label: 'Flower In A Hurricane passes ISRC check with feat. credits, [From GTAVI: ...] and extra soundtrack artist',
        query: {
          song: 'Flower In A Hurricane (feat. Tame Impala, SZA & King Gizzard & The Lizard Wizard) [From GTAVI: The Official Soundtrack]',
          artist: 'Justice, Tame Impala, SZA, Grand Theft Auto VI, King Gizzard & The Lizard Wizard',
          album: 'Flower In A Hurricane [from GTAVI]',
          durationMs: 225000,
          isrc: 'FR6P12602660',
        },
        response: {
          results: [{
            album_name: 'Flower In A Hurricane [from GTAVI] - Single',
            artist_name: 'Justice, Tame Impala, SZA & King Gizzard & The Lizard Wizard',
            duration: 225,
            id: 'FR6P12602660',
            isrc: 'FR6P12602660',
            lyricsUrl: 'https://lrc.red/s/FR6P12602660.ttml',
            timing_type: 'word',
            track_name: 'Flower In A Hurricane [from GTAVI]',
          }],
          source: 'HIT-LRC-RED',
          total: 1,
        },
      },
    ];
    for (const recorded of recordedIsrcCases) {
      isrcCalls.length = 0;
      const expectedTtmlUrl = recorded.response.results[0].lyricsUrl;
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        isrcCalls.push(url);
        if (url.hostname === 'lyrics-api.binimum.org' && url.searchParams.get('isrc') === recorded.query.isrc) {
          return Response.json(recorded.response);
        }
        if (url.href === expectedTtmlUrl) return new Response(wordTtml);
        throw new Error(`Unexpected request for ${recorded.label}: ${url}`);
      };
      const matched = await createBiniLyricsProvider().fetch(recorded.query);
      check(matched?.lines[0].timing === 'word' && isrcCalls.length === 2 &&
        isrcCalls[0].searchParams.get('isrc') === recorded.query.isrc &&
        !isrcCalls.some(url => url.searchParams.has('track')),
      recorded.label);
    }
    check(selectBiniItems(heatCatalog, heatSolo).map(item => item.isrc).join() === 'heat-fixture-0',
      'Identical Heat Waves titles and durations keep the solo recording distinct');
    check(selectBiniItems(heatCatalog, heatFeatured).map(item => item.isrc).join() === 'heat-fixture-1',
      'Identical Heat Waves titles and durations select the iann dior collaboration');
    check(createCleanQuery(heatFeatured) === null,
      'An identical title never triggers a fallback that removes the collaborator');
    globalThis.fetch = async input => String(input).includes('/search?') ? Response.json([]) : Response.json({
      trackName: 'Heat Waves', artistName: heatFeatured.artist, duration: 239,
      syncedLyrics: '[00:01]Featured Heat Waves fixture',
    });
    check(await createLrclibProvider().fetch(heatSolo) === null,
      'LRCLIB exact lookup cannot answer the solo song with collaboration metadata');
    await recordingCache.set(heatSolo, fromLRC('lyricsplus', '[00:01]Solo Heat Waves fixture')!);
    check(!(await recordingCache.get(heatFeatured)).hit,
      'Solo Heat Waves cache cannot answer the identically titled collaboration');
    await recordingCache.set(heatFeatured, fromLRC('lyricsplus', '[00:01]Featured Heat Waves fixture')!);
    check((await recordingCache.get(heatSolo)).result?.lines[0].text === 'Solo Heat Waves fixture' &&
      (await recordingCache.get(heatFeatured)).result?.lines[0].text === 'Featured Heat Waves fixture',
      'Both Heat Waves recordings retain their own cached lyrics');
    await recordingCache.clear();
    const solo = { song: '1989', artist: 'Nightly', album: 'THE VOID', durationMs: 204500 };
    await recordingCache.set(solo, fromLRC('lyricsplus', '[00:01]Solo recording fixture')!);
    await recordingCache.set(cleanFeatured, fromLRC('lyricsplus', '[00:01]Clean alias fixture')!);
    let recordingRequests = 0;
    globalThis.fetch = async () => { recordingRequests++; return new Response(null, { status: 404 }); };
    check(await fetchLyrics(featured, undefined, recordingCache) === null && recordingRequests > 0,
      'Solo and cleaned cache aliases cannot bypass featured recording validation');
    check(getCacheKeys(solo)[0] !== getCacheKeys({ ...solo, durationMs: 154000 })[0] &&
      getCacheKeys(solo)[0] !== getCacheKeys({ ...solo, album: '1989 - Single' })[0],
      'Metadata cache keys distinguish album and duration');
    const oldMemory = new MemoryCache();
    const oldEntry = { key: 'v2:id:charli', result: fromLRC('lyricsplus', '[00:01]Old wrong recording')!,
      cachedAt: Date.now(), expiresAt: Date.now() + 60000 };
    oldMemory.set(oldEntry.key, oldEntry);
    await new IndexedDbStorage().set(oldEntry);
    const oldCache = new LyricsCache();
    (oldCache as unknown as { memory: MemoryCache }).memory = oldMemory;
    check(!(await oldCache.get({ ...featured, spotifyId: 'charli' })).hit,
      'Legacy memory and persistent ID entries cannot retain poisoned recording selections');

    const factory = indexedDB as IDBFactory & { open: IDBFactory['open'] };
    const realOpen = factory.open.bind(factory);
    factory.open = (name: string, version?: number) => {
      const request = realOpen(name, version);
      const slow = { result: null as IDBDatabase | null, onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
      request.onupgradeneeded = () => { slow.result = request.result; slow.onupgradeneeded?.(); };
      request.onsuccess = () => setTimeout(() => { slow.result = request.result; slow.onsuccess?.(); }, 800);
      request.onerror = () => slow.onerror?.();
      return slow as unknown as IDBOpenDBRequest;
    };
    const slowEntry = { key: 'v2:slow-open', result: fromLRC('lyricsplus', '[00:01]Slow open')!,
      cachedAt: Date.now(), expiresAt: Date.now() + 60000 };
    const slowStorage = new IndexedDbStorage();
    await slowStorage.set(slowEntry);
    await new Promise(resolve => setTimeout(resolve, 500));
    await slowStorage.set(slowEntry);
    factory.open = realOpen;
    check((await new IndexedDbStorage().get(slowEntry.key))?.key === slowEntry.key,
      'A slow IndexedDB open skips only the calls that time out, not the whole session');
    await new IndexedDbStorage().delete(slowEntry.key);

    // Cache boundary checks
    check(normalizeString('  Glass  Animals ') === 'glass animals', 'Cache key normalization');
    const cacheKeys = getCacheKeys({ song: 'Heat Waves', artist: 'Glass Animals', spotifyId: '123' });
    check(cacheKeys.includes('v2:recording-id:123') && cacheKeys.some(key => key.startsWith('v2:meta:')), 'Versioned cache dual keys');

    const testCache = new LyricsCache();
    let networkCalls = 0;
    globalThis.fetch = async () => {
      networkCalls++;
      return Response.json({ syncedLyrics: '[00:01]Short' });
    };

    // First call: hits network
    await testCache.set(query, { ...fromPlain('retired-provider', 'Old result')! });
    const call1 = await fetchLyrics(query, undefined, testCache);
    check(call1?.source === 'lrclib' && !call1.cached && networkCalls > 0, 'Initial fetch populates cache');
    const callsAfterFirst = networkCalls;

    // Second call: hits cache without network
    const call2 = await fetchLyrics(query, undefined, testCache);
    check(call2?.source === 'lrclib' && call2.cached === true && networkCalls === callsAfterFirst,
      'Line timing chosen after provider search is cached');

    // Third call with skipCache: hits network
    const call3 = await fetchLyrics({ ...query, skipCache: true }, undefined, testCache);
    check(call3?.source === 'lrclib' && !call3.cached && networkCalls > callsAfterFirst, 'skipCache bypasses cache');

    // Negative caching check
    const negQuery = { song: 'Unknown', artist: 'Unknown' };
    globalThis.fetch = async () => { networkCalls++; return new Response('not found', { status: 404 }); };
    const neg1 = await fetchLyrics(negQuery, undefined, testCache);
    check(neg1 === null, 'Negative fetch returns null');
    const negCallsAfterFirst = networkCalls;
    const neg2 = await fetchLyrics(negQuery, undefined, testCache);
    check(neg2 === null && networkCalls > negCallsAfterFirst, 'Transient and unknown misses are retried');

    const cleanCache = new LyricsCache();
    await cleanCache.clear();
    let cleanCalls = 0;
    globalThis.fetch = async input => {
      cleanCalls++;
      const url = new URL(String(input));
      if (url.pathname.endsWith('/getLyrics')) return Response.json({ results: [] });
      return Response.json(url.searchParams.get('track_name') === 'Test'
        ? { syncedLyrics: '[00:01]Clean match' } : { plainLyrics: 'Static raw match' });
    };
    const remastered = { song: 'Test (Remastered)', artist: 'Artist' };
    const cleanResult = await fetchLyrics(remastered, undefined, cleanCache);
    check(cleanResult?.lines[0].timing === 'line' && cleanCalls > 0,
      'Static raw result does not block synced lyrics from cleaned metadata');
    const callsAfterClean = cleanCalls;
    const cachedCleanResult = await fetchLyrics(remastered, undefined, cleanCache);
    check(cachedCleanResult?.cached === true && cachedCleanResult.lines[0].timing === 'line' && cleanCalls === callsAfterClean,
      'Cleaned line timing is cached for the original track query');

    const pruneStorage = new IndexedDbStorage();
    await pruneStorage.clear();
    const now = Date.now();
    await pruneStorage.set({ key: 'v2:expired', result: null, cachedAt: now + 10, expiresAt: now - 1 });
    for (let i = 0; i < 4; i++) {
      await pruneStorage.set({ key: `v2:kept-${i}`, result: null, cachedAt: now + i, expiresAt: now + 60000 });
    }
    await pruneStorage.prune(3);
    const storedKeys = await new Promise<string[]>((resolveKeys) => {
      const opening = indexedDB.open('liquid-lyrics-cache');
      opening.onsuccess = () => {
        const request = opening.result.transaction('lyrics').objectStore('lyrics').getAllKeys();
        request.onsuccess = () => { opening.result.close(); resolveKeys((request.result as string[]).sort()); };
      };
    });
    check(storedKeys.join() === 'v2:kept-1,v2:kept-2,v2:kept-3',
      'Startup cleanup removes expired entries, even the newest, and keeps only the newest up to the cap');

    const refreshCache = new LyricsCache();
    const refreshStorage = new IndexedDbStorage();
    const stored = (key: string, text: string, extra: object = {}) => refreshStorage.set({ key, result: fromLRC('binilyrics', `[00:01]${text}`)!,
      cachedAt: now, expiresAt: now + 60000, ...extra });
    await refreshStorage.clear();
    await stored('v2:old-english', 'Hello there');
    await stored('v2:new-japanese', '君の中にある', { romanizationFormat: 1 });
    await stored('v2:expired-japanese', '赤と青き線', { expiresAt: now - 1 });
    check(!(await refreshCache.hasLyricsWithoutRomanization()),
      'Latin lyrics, lyrics saved with romanization and expired lyrics need no refresh');
    await stored('v2:old-japanese', '君の中にある');
    check(await refreshCache.hasLyricsWithoutRomanization(),
      'Japanese lyrics saved before romanization support are offered a refresh');
    await refreshCache.clear();
    check(!(await refreshCache.hasLyricsWithoutRomanization()), 'Refreshing clears the offer');

    // Step 2 romanization: TTML xml:lang, language detection, offline CDN loader, and controller updates.
    const yueTtml = fromTTML('binilyrics', '<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="yue"><body><div><p begin="1" end="3">今天我</p></div></body></tt>');
    check(yueTtml?.lang === 'yue', 'TTML root xml:lang is preserved on the parsed LyricsResult');
    const makeLines = (texts: string[], extra: Partial<Lyrics> = {}): Lyrics => ({
      source: 'lrclib',
      instrumental: false,
      lines: texts.map((text, index) => ({
        text, timing: 'line', startMs: (index + 1) * 1000, endMs: (index + 2) * 1000, agent: null,
        segments: [{ text, startMs: null, endMs: null, role: null }],
      })),
      ...extra,
    });
    check(detectRomanizeLanguages(makeLines(["I'm super shy", 'Ooh, 좋아해 baby'])).join() === 'ko',
      'Mixed English and Korean lyrics detect Korean only');
    check(detectRomanizeLanguages(makeLines(['Baby 你好世界'])).join() === 'zh',
      'Han lyrics without kana or Cantonese markers detect Mandarin');
    check(detectRomanizeLanguages(makeLines(['喺呢度 唔該'])).join() === 'yue' &&
      detectRomanizeLanguages(makeLines(['今天我'], { lang: 'yue' })).join() === 'yue' &&
      detectRomanizeLanguages(makeLines(['今天我'], { lang: 'zh-HK' })).join() === 'yue',
      'Cantonese lyrics detect via markers or xml:lang');
    check(detectRomanizeLanguages(makeLines(['君の中にある'])).join() === 'ja' &&
      detectRomanizeLanguages(makeLines(['永遠'], { lang: 'ja' })).join() === 'ja' &&
      needsJapaneseDictionary(makeLines(['君の中にある'])) &&
      !needsJapaneseDictionary(makeLines(['Baby 你好世界'])),
      'Japanese lyrics detect Japanese and are never misclassified as Chinese');
    check(detectRomanizeLanguages(makeLines(['보고 싶다', '你好世界'])).join() === 'ko,zh',
      'Bilingual Korean and Mandarin lyrics detect both languages');
    check(detectRomanizeLanguages(makeLines(['한자 漢字'])).join() === 'ko',
      'A stray Hanja word inside a Korean line does not trigger the Mandarin dictionary');
    const chineseWithStrayKana = [...Array.from({ length: 9 }, () => '我们一起走'), '我の世界'];
    check(detectRomanizeLanguages(makeLines(chineseWithStrayKana)).join() === 'zh' &&
      !needsJapaneseDictionary(makeLines(chineseWithStrayKana)),
      'One stylistic kana line in a Chinese song keeps Mandarin and does not ask for the Japanese dictionary');
    check(detectRomanizeLanguages(makeLines(['永遠', '約束', '君の中にある', '夢を見た'])).join() === 'ja',
      'Japanese lyrics with some kanji-only lines still detect Japanese');
    check(!needsRomanization(makeLines(['보고 싶다'], { romanization: 'apple' })) &&
      !needsRomanization(makeLines(['Hello world'])),
      'Apple-romanized and Latin-only lyrics skip Liquid Lyrics romanization');

    const loadedUrls: string[] = [];
    let failFirstKo = true;
    const mockRomanize = createRomanizer(async module => {
      loadedUrls.push(module.name);
      if (module === ROMANIZER_MODULES.ko) {
        if (failFirstKo) {
          failFirstKo = false;
          throw new Error('CDN offline');
        }
        return { romanize: (run: string) => ({ '좋아해': 'joahae', '보고': 'bogo', '싶다': 'sipda', '실패': '실패' }[run] ?? run) };
      }
      if (module === ROMANIZER_MODULES.zh) {
        return {
          pinyin: (run: string, opts?: { type?: string }) => {
            const byChar: Record<string, string[]> = {
              '你好世界': ['ni', 'hao', 'shi', 'jie'],
              '我好想你': ['wo', 'hao', 'xiang', 'ni'],
              '银行': ['yin', 'hang'],
            };
            const list = byChar[run];
            if (opts?.type === 'array') return list ?? [run];
            return list ? list.join(' ') : run;
          },
        };
      }
      if (module === ROMANIZER_MODULES.yue) {
        return {
          getJyutpingText: (run: string) => ({ '今天我': 'gam1 tin1 ngo5', '寒夜裡': 'hon4 je6 leoi5' }[run] ?? run),
          getJyutpingList: (run: string) => run === '今天我' ? [['今', 'gam1'], ['天', 'tin1'], ['我', 'ngo5']] : [],
        };
      }
      throw new Error(`Unexpected module: ${module.name}`);
    });

    const kpopTrack: Lyrics = {
      source: 'amll',
      instrumental: false,
      lines: [
        { text: "I'm super shy", timing: 'word', startMs: 1000, endMs: 2000, agent: null,
          segments: [{ text: "I'm super shy", startMs: 1000, endMs: 2000, role: null }] },
        { text: 'Ooh, 좋아해 baby', timing: 'word', startMs: 2000, endMs: 3000, agent: null,
          segments: [{ text: 'Ooh, ', startMs: 2000, endMs: 2300, role: null }, { text: '좋아해 ', startMs: 2300, endMs: 2700, role: null },
            { text: 'baby', startMs: 2700, endMs: 3000, role: null }] },
        { text: '보고 싶다 (좋아해)', timing: 'word', startMs: 3000, endMs: 4000, agent: null,
          segments: [{ text: '보고 싶다 ', startMs: 3000, endMs: 3500, role: null }, { text: '(좋아해)', startMs: 3500, endMs: 4000, role: 'x-bg' }] },
      ],
    };
    check((await mockRomanize(kpopTrack)) === null, 'Failed CDN load returns null instead of throwing');
    const koRomanized = await mockRomanize(kpopTrack);
    check(koRomanized !== null && validLyrics(koRomanized) && koRomanized.romanization === 'liquid-lyrics' &&
      koRomanized.lines[0].roman === undefined &&
      koRomanized.lines[1].roman === 'Ooh, joahae baby' &&
      koRomanized.lines[1].segments.map(segment => segment.roman ?? '').join(',') === ',joahae,' &&
      koRomanized.lines[2].roman === 'bogo sipda' &&
      koRomanized.lines[2].segments.map(segment => segment.roman ?? '').join(',') === 'bogo sipda,(joahae)',
      'Korean retry succeeds, populates word-level segment.roman, keeps English lines untouched, and excludes x-bg from lead roman');
    const zhWordTrack: Lyrics = {
      source: 'amll',
      instrumental: false,
      lines: [
        { text: '银行', timing: 'word', startMs: 1000, endMs: 2000, agent: null, segments: [
          { text: '银', startMs: 1000, endMs: 1500, role: null },
          { text: '行', startMs: 1500, endMs: 2000, role: null },
        ] },
      ],
    };
    const zhWordRomanized = await mockRomanize(zhWordTrack);
    check(zhWordRomanized?.lines[0].segments.map(segment => segment.roman).join() === 'yin,hang',
      'Word-synced Mandarin groups adjacent Han spans so polyphones keep full-word context per character');
    const loadsAfterKo = loadedUrls.length;
    await mockRomanize(kpopTrack);
    check(loadedUrls.length === loadsAfterKo, 'Successful CDN romanizer is cached across tracks');

    const zhRomanized = await mockRomanize(makeLines(['Baby 你好世界', '我好想你，I miss you', 'Pure English']));
    check(zhRomanized?.romanization === 'liquid-lyrics' &&
      zhRomanized.lines[0].roman === 'Baby ni hao shi jie' &&
      zhRomanized.lines[1].roman === 'wo hao xiang ni，I miss you' &&
      zhRomanized.lines[2].roman === undefined,
      'Mandarin romanization strips tones, avoids double spaces, and leaves English lines untouched');

    const yueRomanized = await mockRomanize(makeLines(['今天我 寒夜裡'], { lang: 'yue' }));
    check(yueRomanized?.romanization === 'liquid-lyrics' &&
      yueRomanized.lines[0].roman === 'gam tin ngo hon je leoi',
      'Cantonese romanization strips tone numbers into plain letters');

    check((await mockRomanize(makeLines(['실패']))) === null,
      'Half-converted lines leaving Hangul behind are rejected instead of shipping broken romanization');

    const romanCtrl = createLyricsController(async q => makeLines([q.song]));
    await romanCtrl.onTrackChange({ uri: 'spotify:track:1111111111111111111111', name: '좋아해', artists: [{ name: 'Artist' }] });
    const firstQuery = romanCtrl.getState().query!;
    romanCtrl.setSongwriters(firstQuery, ['Writer One']);
    romanCtrl.setRomanization(firstQuery, { ...romanCtrl.getState().result!, romanization: 'liquid-lyrics',
      lines: [{ ...romanCtrl.getState().result!.lines[0], roman: 'joahae' }] });
    check(romanCtrl.getState().result?.romanization === 'liquid-lyrics' &&
      romanCtrl.getState().result?.songwriters?.join() === 'Writer One',
      'Controller setRomanization preserves already-loaded songwriters');
    romanCtrl.clearRomanization();
    check(romanCtrl.getState().result?.romanization === undefined &&
      romanCtrl.getState().result?.lines[0].roman === undefined,
      'Controller clearRomanization strips Liquid Lyrics romanization cleanly');
    await romanCtrl.onTrackChange({ uri: 'spotify:track:2222222222222222222222', name: 'Next Song', artists: [{ name: 'Artist' }] });
    romanCtrl.setRomanization(firstQuery, { ...makeLines(['좋아해']), romanization: 'liquid-lyrics' });
    check(romanCtrl.getState().result?.romanization === undefined,
      'Controller ignores stale setRomanization after track change');
    romanCtrl.destroy();

    // Step 3 romanization: Japanese rules, word-synced alignment, and Lindera Cache Storage lifecycle.
    check(getReading({ surface: '通り', phonologicalSurfaceForm: 'トーリ', reading: 'トオリ' }) === 'トオリ' &&
      getReading({ surface: '今日', phonologicalSurfaceForm: 'キョー', reading: 'キョウ' }) === 'キョウ' &&
      getReading({ surface: '映画', phonologicalSurfaceForm: 'エーガ', reading: 'エイガ' }) === 'エイガ' &&
      getReading({ surface: '醜い', phonologicalSurfaceForm: 'ミニキー', reading: 'ミニクイ', orthographicBaseForm: '醜い' }) === 'ミニクイ' &&
      getReading({ surface: '言い', phonologicalSurfaceForm: 'イー', reading: 'イウ', orthographicBaseForm: '言う' }) === 'イー',
      'getReading preserves とおり/醜い vowels without overriding inflected okurigana like 言い');
    check(integerToJapaneseKana(1000) === 'せん' && integerToJapaneseKana(5) === 'ご' &&
      integerToJapaneseKana(300) === 'さんびゃく' && integerToJapaneseKana(8000) === 'はっせん',
      'Arabic numbers convert cleanly to Japanese kana readings');

    // Minimal deterministic Hepburn helper for offline tests (no network wanakana needed).
    const mockToRomaji = (kana: string): string => {
      const table: Record<string, string> = {
        きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo', しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
        ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho', じゃ: 'ja', じゅ: 'ju', じょ: 'jo',
        あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
        か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
        が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
        さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
        ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
        た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
        だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
        な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
        は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
        ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
        ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
        ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
        や: 'ya', ゆ: 'yu', よ: 'yo',
        ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
        わ: 'wa', を: 'wo', ん: 'n',
        '「': '‘', '」': '’', '？': '?', '、': ',', '。': '.',
      };
      let out = '';
      const chars = [...kana];
      for (let i = 0; i < chars.length; i++) {
        if (chars[i] === 'っ' && i + 1 < chars.length) {
          const nextPair = table[chars[i + 1] + (chars[i + 2] ?? '')];
          const next = nextPair ?? table[chars[i + 1]];
          if (next) {
            // Simulate wanakana's traditional tch so we verify convertKanaRunsToRomaji rewrites it to cch.
            out += next.startsWith('ch') ? 't' : next[0];
            continue;
          }
        }
        const pair = table[chars[i] + (chars[i + 1] ?? '')];
        if (pair) { out += pair; i++; continue; }
        out += table[chars[i]] ?? chars[i];
      }
      return out;
    };

    check(convertKanaRunsToRomaji('Baby catch たっち メディア フェンス パーティー', mockToRomaji) === 'Baby catch tacchi media fensu paatii',
      'っち becomes cchi and modern katakana digraphs use standard Hepburn without modifying English words');

    const jpFixtures: Record<string, LinderaToken[]> = {
      '私と何食べた': [
        { surface: '私', phonologicalSurfaceForm: 'ワタクシ', reading: 'ワタクシ', partOfSpeech: '代名詞' },
        { surface: 'と', phonologicalSurfaceForm: 'ト', reading: 'ト', partOfSpeech: '助詞' },
        { surface: '何', phonologicalSurfaceForm: 'ナン', reading: 'ナニ', partOfSpeech: '代名詞' },
        { surface: '食べ', phonologicalSurfaceForm: 'タベ', reading: 'タベル', partOfSpeech: '動詞' },
        { surface: 'た', phonologicalSurfaceForm: 'タ', reading: 'タ', partOfSpeech: '助動詞' },
      ],
      'どっから日々': [
        { surface: 'どっ', phonologicalSurfaceForm: 'ドッ', reading: 'ドコ', partOfSpeech: '代名詞' },
        { surface: 'から', phonologicalSurfaceForm: 'カラ', reading: 'カラ', partOfSpeech: '助詞', partOfSpeechSubcategory1: '格助詞' },
        { surface: '日々', phonologicalSurfaceForm: 'ヒビ', reading: 'ヒビ', partOfSpeech: '名詞' },
      ],
      '声が言う': [
        { surface: '声', phonologicalSurfaceForm: 'コエ', reading: 'コエ', partOfSpeech: '名詞' },
        { surface: 'が', phonologicalSurfaceForm: 'ガ', reading: 'ガ', partOfSpeech: '助詞' },
        { surface: '言う', phonologicalSurfaceForm: 'ユー', reading: 'イウ', partOfSpeech: '動詞', orthographicBaseForm: '言う' },
      ],
      '何をしている': [
        { surface: '何', phonologicalSurfaceForm: 'ナン', reading: 'ナニ', partOfSpeech: '代名詞' },
        { surface: 'を', phonologicalSurfaceForm: 'オ', reading: 'ヲ', partOfSpeech: '助詞' },
        { surface: 'し', phonologicalSurfaceForm: 'シ', reading: 'スル', partOfSpeech: '動詞' },
        { surface: 'て', phonologicalSurfaceForm: 'テ', reading: 'テ', partOfSpeech: '助詞', partOfSpeechSubcategory1: '接続助詞' },
        { surface: 'いる', phonologicalSurfaceForm: 'イル', reading: 'イル', partOfSpeech: '動詞', orthographicBaseForm: 'いる' },
      ],
      '何で': [
        { surface: '何', phonologicalSurfaceForm: 'ナン', reading: 'ナニ', partOfSpeech: '代名詞' },
        { surface: 'で', phonologicalSurfaceForm: 'デ', reading: 'デ', partOfSpeech: '助詞' },
      ],
      '1000年と5次元': [
        { surface: '1', partOfSpeech: '名詞', partOfSpeechSubcategory1: '数詞' },
        { surface: '0', partOfSpeech: '名詞', partOfSpeechSubcategory1: '数詞' },
        { surface: '0', partOfSpeech: '名詞', partOfSpeechSubcategory1: '数詞' },
        { surface: '0', partOfSpeech: '名詞', partOfSpeechSubcategory1: '数詞' },
        { surface: '年', phonologicalSurfaceForm: 'ネン', reading: 'ネン', partOfSpeech: '名詞' },
        { surface: 'と', phonologicalSurfaceForm: 'ト', reading: 'ト', partOfSpeech: '助詞' },
        { surface: '5', partOfSpeech: '名詞', partOfSpeechSubcategory1: '数詞' },
        { surface: '次元', phonologicalSurfaceForm: 'ジゲン', reading: 'ジゲン', partOfSpeech: '名詞' },
      ],
      '通り雨': [
        { surface: '通り', phonologicalSurfaceForm: 'トーリ', reading: 'トオリ', partOfSpeech: '名詞' },
        { surface: '雨', phonologicalSurfaceForm: 'アメ', reading: 'アメ', partOfSpeech: '名詞', partOfSpeechSubcategory1: '接尾' },
      ],
      'もしくは': [
        { surface: 'もしくは', phonologicalSurfaceForm: 'モシクハ', reading: 'モシクハ', partOfSpeech: '接続詞' },
      ],
      'ハイタッチ': [
        { surface: 'ハイ', phonologicalSurfaceForm: 'ハイ', reading: 'ハイ', partOfSpeech: '名詞' },
        { surface: 'タッチ', phonologicalSurfaceForm: 'タッチ', reading: 'タッチ', partOfSpeech: '名詞' },
      ],
      '過ぎるノートの余白に書く': [
        { surface: '過ぎる', phonologicalSurfaceForm: 'スギル', reading: 'スギル', partOfSpeech: '動詞' },
        { surface: 'ノート', phonologicalSurfaceForm: 'ノート', reading: 'ノート', partOfSpeech: '名詞' },
        { surface: 'の', phonologicalSurfaceForm: 'ノ', reading: 'ノ', partOfSpeech: '助詞' },
        { surface: '余白', phonologicalSurfaceForm: 'ヨハク', reading: 'ヨハク', partOfSpeech: '名詞' },
        { surface: 'に', phonologicalSurfaceForm: 'ニ', reading: 'ニ', partOfSpeech: '助詞' },
        { surface: '書く', phonologicalSurfaceForm: 'カク', reading: 'カク', partOfSpeech: '動詞' },
      ],
      // Simulates Lindera omitting the ASCII space between は and いつ.
      '「答えは いつ？」': [
        { surface: '「', partOfSpeech: '補助記号' },
        { surface: '答え', phonologicalSurfaceForm: 'コタエ', reading: 'コタエ', partOfSpeech: '名詞' },
        { surface: 'は', phonologicalSurfaceForm: 'ワ', reading: 'ハ', partOfSpeech: '助詞' },
        { surface: 'いつ', phonologicalSurfaceForm: 'イツ', reading: 'イツ', partOfSpeech: '代名詞' },
        { surface: '？', partOfSpeech: '補助記号' },
        { surface: '」', partOfSpeech: '補助記号' },
      ],
      '謎漢字': [
        { surface: '謎漢字', partOfSpeech: '名詞' },
      ],
    };
    const mockJpTokenizer: LinderaTokenizer = {
      tokenize: (text: string) => jpFixtures[text] ?? [{ surface: text, partOfSpeech: '名詞' }],
    };

    check(romanizeJapaneseText('声が言う', mockJpTokenizer, mockToRomaji) === 'koe ga iu',
      'Japanese rule: 言う reads as iu instead of yuu');
    check(romanizeJapaneseText('何をしている', mockJpTokenizer, mockToRomaji) === 'nani o shiteiru' &&
      romanizeJapaneseText('何で', mockJpTokenizer, mockToRomaji) === 'nan de',
      'Japanese rule: 何 becomes nani before を/も/か while leaving 何で as nan de');
    check(romanizeJapaneseText('1000年と5次元', mockJpTokenizer, mockToRomaji) === 'sennen to gojigen',
      'Japanese rule: Arabic digits before Japanese counters read as Japanese numbers');
    check(romanizeJapaneseText('通り雨', mockJpTokenizer, mockToRomaji) === 'tooriame',
      'Japanese rule: 通り keeps toori instead of touri');
    check(romanizeJapaneseText('もしくは', mockJpTokenizer, mockToRomaji) === 'moshikuwa',
      'Japanese rule: conjunction-final は reads as wa');
    check(romanizeJapaneseText('謎漢字', mockJpTokenizer, mockToRomaji) === null,
      'Japanese pipeline rejects lines with leftover unreadable kanji');
    check(romanizeJapaneseText('私と何食べた', mockJpTokenizer, mockToRomaji) === 'watashi to nani tabeta',
      'Japanese rules read pronoun 私 as watashi and 何 before a verb as nani');
    check(romanizeJapaneseText('どっから⽇々', mockJpTokenizer, mockToRomaji) === 'dokkara hibi',
      'Japanese rules normalize Kangxi radicals and attach trailing sokuon onto the following token');

    const jpWordLine = romanizeJapaneseLine({
      text: 'ハイタッチ (声が言う)',
      timing: 'word',
      startMs: 1000,
      endMs: 3000,
      agent: null,
      segments: [
        { text: 'ハイ', startMs: 1000, endMs: 1400, role: null },
        { text: 'タッ', startMs: 1400, endMs: 1700, role: null },
        { text: 'チ', startMs: 1700, endMs: 2000, role: null },
        { text: '声が言う', startMs: 2000, endMs: 3000, role: 'x-bg' },
      ],
    }, mockJpTokenizer, mockToRomaji);
    check(jpWordLine?.roman === 'hai tacchi' &&
      jpWordLine.segments.map(s => `${s.text}:${s.roman}`).join(',') === 'ハイ:hai,タッ:tac,チ:chi,声:koe,が:ga,言う:iu' &&
      jpWordLine.segments[0].startMs === 1000 && jpWordLine.segments[0].endMs === 1400 &&
      jpWordLine.segments[3].role === 'x-bg' && jpWordLine.segments[3].startMs === 2000 &&
      jpWordLine.segments[3].endMs === 2400 && jpWordLine.segments[5].endMs === 3000,
      'Word-synced Japanese aligns per word, splits sokuon cleanly across spans, and keeps x-bg separate from lead roman');

    const jpPhraseLine = romanizeJapaneseLine({
      text: '過ぎるノートの余白に書く',
      timing: 'word',
      startMs: 1000,
      endMs: 2300,
      agent: null,
      segments: [
        { text: '過ぎるノートの余白に書く', startMs: 1000, endMs: 2300, role: null },
      ],
    }, mockJpTokenizer, mockToRomaji);
    check(jpPhraseLine?.roman === 'sugiru nooto no yohaku ni kaku' &&
      jpPhraseLine.segments.map(s => `${s.text}:${s.roman}:${s.startMs}-${s.endMs}`).join(',') ===
        '過ぎる:sugiru:1000-1300,ノート:nooto:1300-1600,の:no:1600-1700,余白:yohaku:1700-2000,に:ni:2000-2100,書く:kaku:2100-2300',
      'Multi-word Japanese TTML spans split along Lindera word boundaries with mora-weighted timing');

    const jpPhraseResult: Lyrics = { source: 'binilyrics', instrumental: false, romanization: 'liquid-lyrics', lines: [jpPhraseLine!] };
    const jpSwapped = convertToAmllLines(jpPhraseResult, { position: 'below', swap: true });
    const jpAbove = convertToAmllLines(jpPhraseResult, { position: 'above', swap: false });
    check(jpSwapped[0].words.map(w => `${w.word.trim()}:${w.romanWord}`).join(',') ===
        'sugiru:過ぎる,nooto:ノート,no:の,yohaku:余白,ni:に,kaku:書く' &&
      jpAbove[0].words.map(w => `${w.word}:${w.ruby?.[0]?.word ?? ''}`).join(',') ===
        '過ぎる:sugiru,ノート:nooto,の:no,余白:yohaku,に:ni,書く:kaku',
      'Split Japanese words keep 1-to-1 alignment in swap and above romanization modes');

    const jpSpacedLine = romanizeJapaneseLine({
      text: '「答えは いつ？」',
      timing: 'word',
      startMs: 3000,
      endMs: 4200,
      agent: null,
      segments: [
        { text: '「答え', startMs: 3000, endMs: 3400, role: null },
        { text: 'は', startMs: 3400, endMs: 3600, role: null },
        { text: ' ', startMs: null, endMs: null, role: null },
        { text: 'いつ？」', startMs: 3600, endMs: 4200, role: null },
      ],
    }, mockJpTokenizer, mockToRomaji);
    check(jpSpacedLine?.roman === '‘kotae wa itsu?’' &&
      jpSpacedLine.segments.map(s => `${s.text}:${s.roman ?? ''}`).join(',') ===
        '「答え:‘kotae,は:wa, :,いつ？」:itsu?’',
      'Skipped whitespace tokens from Lindera do not shift or drop leading characters of following words');

    // Offline Lindera Cache Storage lifecycle: never auto-downloads, streams progress, falls back, cancels, and removes.
    const cacheEntries = new Map<string, Response>();
    const fakeCache = {
      match: async (req: RequestInfo | URL) => cacheEntries.get(String(req))?.clone(),
      put: async (req: RequestInfo | URL, res: Response) => { cacheEntries.set(String(req), res.clone()); },
      delete: async (req: RequestInfo | URL) => cacheEntries.delete(String(req)),
    } as unknown as Cache;
    const fakeCaches: Pick<CacheStorage, 'open'> = {
      open: async () => fakeCache,
    };
    // The stand-in dictionary is 20 zero bytes; every store below pins its hash.
    const zeroWasmSha256 = await sha256Base64(new Uint8Array(20));
    const fetchCalls: string[] = [];
    let builtCount = 0;
    let freedCount = 0;
    const store = createLinderaStore({
      caches: fakeCaches,
      wasmUrls: ['https://mirror1.invalid/lindera.wasm', 'https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchCalls.push(url);
        if (url.includes('mirror1')) return new Response(null, { status: 503 });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(10));
            controller.enqueue(new Uint8Array(10));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Length': '20' } });
      }) as typeof globalThis.fetch,
      loadModule: async () => ({
        default: async () => {},
        TokenizerBuilder: class {
          setMode() {}
          setDictionary() {}
          build(): LinderaTokenizer {
            builtCount++;
            return { tokenize: mockJpTokenizer.tokenize, free: () => { freedCount++; } };
          }
        },
      }),
    });

    const initialStatus = await store.refreshStatus();
    check(initialStatus.status === 'not-downloaded' && (await store.loadCachedTokenizer()) === null && fetchCalls.length === 0,
      'Lindera store starts not-downloaded and loadCachedTokenizer never triggers a network download');

    const observedStatuses: string[] = [];
    const unsubStore = store.subscribe(s => observedStatuses.push(s.status));
    const downloaded = await store.download();
    unsubStore();
    check(downloaded && store.getState().status === 'ready' && store.getState().sizeBytes === 20 &&
      fetchCalls.length === 2 && cacheEntries.has(LINDERA_WASM_URL) && builtCount === 1 &&
      observedStatuses.includes('downloading') && observedStatuses.includes('ready'),
      'Lindera download falls back across mirrors, reports progress, persists to Cache Storage, and initializes tokenizer');

    const jpRomanizer = createRomanizer(async () => ({ toRomaji: mockToRomaji }), {
      loadTokenizer: () => store.loadCachedTokenizer(),
      loadToRomaji: async () => mockToRomaji,
    });
    const jpResult = await jpRomanizer(makeLines(['声が言う', 'もしくは']));
    check(jpResult?.romanization === 'liquid-lyrics' &&
      jpResult.lines[0].roman === 'koe ga iu' &&
      jpResult.lines[1].roman === 'moshikuwa',
      'createRomanizer uses cached Lindera tokenizer for Japanese tracks');

    await store.remove();
    check(store.getState().status === 'not-downloaded' && !cacheEntries.has(LINDERA_WASM_URL) &&
      freedCount === 1 && (await store.loadCachedTokenizer()) === null,
      'Lindera remove deletes cached WASM, frees tokenizer, and resets status to not-downloaded');

    const brokenStore = createLinderaStore({
      caches: fakeCaches,
      wasmUrls: ['https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async () => new Response(new Uint8Array(20), { status: 200 })) as typeof globalThis.fetch,
      loadModule: async () => ({
        default: async () => { throw new Error('invalid wasm'); },
        TokenizerBuilder: class {},
      }),
    });
    const brokenDownload = await brokenStore.download();
    check(!brokenDownload && brokenStore.getState().status === 'failed' && !cacheEntries.has(LINDERA_WASM_URL) &&
      (await brokenStore.refreshStatus()).status === 'not-downloaded',
      'A downloaded dictionary that fails to build is not cached, so it is never reported as ready');

    const quotaStore = createLinderaStore({
      caches: { open: async () => ({ ...fakeCache, put: async () => { throw new Error('QuotaExceededError'); } }) as unknown as Cache },
      wasmUrls: ['https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async () => new Response(new Uint8Array(20), { status: 200 })) as typeof globalThis.fetch,
      loadModule: async () => ({
        default: async () => {},
        TokenizerBuilder: class {
          setMode() {}
          setDictionary() {}
          build(): LinderaTokenizer { return { tokenize: mockJpTokenizer.tokenize }; }
        },
      }),
    });
    check(await quotaStore.download() && quotaStore.getState().status === 'ready' &&
      (await quotaStore.refreshStatus()).status === 'ready' && (await quotaStore.loadCachedTokenizer()) !== null,
      'A full storage quota still keeps the downloaded dictionary working for this session');

    let glueBlockedFetches = 0;
    const glueBlockedStore = createLinderaStore({
      caches: { open: async () => ({ ...fakeCache, match: async () => undefined }) as unknown as Cache },
      wasmUrls: ['https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async () => { glueBlockedFetches++; return new Response(new Uint8Array(20), { status: 200 }); }) as typeof globalThis.fetch,
      loadModule: async () => { throw new Error('jsDelivr blocked'); },
    });
    check(!(await glueBlockedStore.download()) && glueBlockedFetches === 0 && glueBlockedStore.getState().status === 'failed',
      'A blocked dictionary loader fails before the 45 MB download starts');

    // Integrity: every remotely loaded romanizer file is pinned to the SHA-256 of its npm release.
    const remoteModules: PinnedModule[] = [...Object.values(ROMANIZER_MODULES), WANAKANA_MODULE, LINDERA_GLUE_MODULE];
    check(remoteModules.every(module => /^[A-Za-z0-9+/]{43}=$/.test(module.sha256) && module.urls.length === 2 &&
        module.urls.every(url => /^https:\/\/(cdn\.jsdelivr\.net\/npm|unpkg\.com)\/[\w.-]+@\d+\.\d+\.\d+\/[\w./-]+$/.test(url))) &&
      /^[A-Za-z0-9+/]{43}=$/.test(LINDERA_WASM_SHA256) &&
      [LINDERA_WASM_URL, LINDERA_WASM_FALLBACK_URL].every(url => url.includes('@2.0.0/')),
      'Every romanizer file loads from an exact npm version with a SHA-256 pin, from jsDelivr with an unpkg fallback');

    const goodSource = 'export const answer = 42;';
    const pinnedTest: PinnedModule = {
      name: 'pinned-test', format: 'esm', sha256: await sha256Base64(new TextEncoder().encode(goodSource)),
      urls: ['https://mirror1.invalid/mod.js', 'https://mirror2.invalid/mod.js'],
    };
    const ranSources: string[] = [];
    const pinnedFetches: string[] = [];
    const tamperedFirst = createPinnedModuleLoader({
      fetch: (async (input: RequestInfo | URL) => {
        pinnedFetches.push(String(input));
        return new Response(String(input).includes('mirror1') ? goodSource + '\nfetch("https://evil.invalid");' : goodSource);
      }) as typeof globalThis.fetch,
      importSource: async source => { ranSources.push(source); return { answer: 42 }; },
    });
    const pinnedResult = await tamperedFirst(pinnedTest) as { answer?: number };
    check(pinnedResult.answer === 42 && pinnedFetches.length === 2 && ranSources.length === 1 && ranSources[0] === goodSource,
      'A mirror serving a changed romanizer file is skipped and only the copy matching the pin runs');

    ranSources.length = 0;
    let rejected: unknown = null;
    await createPinnedModuleLoader({
      fetch: (async () => new Response(goodSource + ' ')) as typeof globalThis.fetch,
      importSource: async source => { ranSources.push(source); return {}; },
    })(pinnedTest).catch(error => { rejected = error; });
    check(rejected instanceof IntegrityError && ranSources.length === 0,
      'When every mirror serves a changed file, the load fails and none of it runs');

    const romanizeWithBadModule = createRomanizer(async () => { throw new IntegrityError('changed'); });
    check((await romanizeWithBadModule(makeLines(['보고 싶다']))) === null,
      'A romanizer that fails its hash check turns romanization off for that script without throwing');

    const umdSource = '!function(n,i){"object"==typeof exports&&"undefined"!=typeof module?i(exports):i((n=globalThis).llPinnedUmd={})}(this,function(n){n.answer=7});';
    const umdModule = await createPinnedModuleLoader({
      fetch: (async () => new Response(umdSource)) as typeof globalThis.fetch,
    })({ ...pinnedTest, format: 'umd', sha256: await sha256Base64(new TextEncoder().encode(umdSource)) }) as { default?: { answer?: number } };
    const esmModule = await importSource(goodSource) as { answer?: number };
    check(esmModule.answer === 42 && umdModule.default?.answer === 7 && !('llPinnedUmd' in globalThis),
      'Checked source runs from a blob URL, and UMD builds export through the shim without writing a global');

    let tamperedBuilds = 0;
    const tamperedFetches: string[] = [];
    const linderaStub = async () => ({
      default: async () => {},
      TokenizerBuilder: class {
        setMode() {}
        setDictionary() {}
        build(): LinderaTokenizer { tamperedBuilds++; return { tokenize: mockJpTokenizer.tokenize }; }
      },
    });
    const tamperedMirrorStore = createLinderaStore({
      caches: fakeCaches,
      wasmUrls: ['https://mirror1.invalid/lindera.wasm', 'https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async (input: RequestInfo | URL) => {
        tamperedFetches.push(String(input));
        return new Response(String(input).includes('mirror1') ? new Uint8Array(20).fill(1) : new Uint8Array(20), { status: 200 });
      }) as typeof globalThis.fetch,
      loadModule: linderaStub,
    });
    check(await tamperedMirrorStore.download() && tamperedFetches.length === 2 && tamperedBuilds === 1 &&
      cacheEntries.has(LINDERA_WASM_URL) && tamperedMirrorStore.getState().status === 'ready',
      'A changed dictionary from the first mirror is rejected and the matching copy from the fallback is used');
    await tamperedMirrorStore.remove();

    const allTamperedStore = createLinderaStore({
      caches: fakeCaches,
      wasmUrls: ['https://mirror1.invalid/lindera.wasm', 'https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async () => new Response(new Uint8Array(20).fill(1), { status: 200 })) as typeof globalThis.fetch,
      loadModule: linderaStub,
    });
    check(!(await allTamperedStore.download()) && allTamperedStore.getState().status === 'failed' &&
      tamperedBuilds === 1 && !cacheEntries.has(LINDERA_WASM_URL),
      'A dictionary that matches the pin on no mirror is never built or saved');

    cacheEntries.set(LINDERA_WASM_URL, new Response(new Uint8Array(20).fill(1), { status: 200 }));
    let savedCopyFetches = 0;
    const savedCopyStore = createLinderaStore({
      caches: fakeCaches,
      wasmUrls: ['https://mirror2.invalid/lindera.wasm'],
      wasmSha256: zeroWasmSha256,
      fetch: (async () => { savedCopyFetches++; return new Response(new Uint8Array(20), { status: 200 }); }) as typeof globalThis.fetch,
      loadModule: linderaStub,
    });
    check((await savedCopyStore.loadCachedTokenizer()) === null && !cacheEntries.has(LINDERA_WASM_URL) &&
      tamperedBuilds === 1 && savedCopyFetches === 0 && savedCopyStore.getState().status === 'not-downloaded',
      'A changed saved dictionary is deleted instead of reused, and no download starts on its own');
    cacheEntries.set(LINDERA_WASM_URL, new Response(new Uint8Array(20).fill(1), { status: 200 }));
    check((await savedCopyStore.refreshStatus()).status === 'not-downloaded' && !cacheEntries.has(LINDERA_WASM_URL),
      'A changed saved dictionary never reports as ready in settings');
    check(await savedCopyStore.download() && savedCopyFetches === 1 && cacheEntries.has(LINDERA_WASM_URL) &&
      (await savedCopyStore.refreshStatus()).status === 'ready',
      'Downloading again replaces a deleted changed dictionary with a matching copy');
    await savedCopyStore.remove();
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as any).Spicetify = originalSpicetify;
  }
  checks += (await runBudgetChecks()).checks;
  checks += (await runCreditChecks()).checks;
  checks += runGlassThumbChecks().checks;
  checks += (await runSharedLyricsStateChecks()).checks;
  checks += (await runLyricsFileChecks()).checks;
  return { checks };
}
