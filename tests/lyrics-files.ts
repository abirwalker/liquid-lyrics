import { fetchLyrics } from '../src/lyrics/chain';
import { importChoices, importTarget, matchLyricsFile } from '../src/lyrics/import-targets';
import { fromEnhancedLRC, fromLYS, fromQRC, fromSubtitles, fromYRC, parseLyricsFile, USER_FILE_SOURCE } from '../src/lyrics/file-formats';
import { importLyricsFile, importPastedLyrics } from '../src/renderer/lyrics-file';
import { previewFiles } from '../src/renderer/lyrics-file-preview';
import { LyricsCache } from '../src/storage/cache';
import { isMarkedInstrumental, setMarkedInstrumental } from '../src/storage/instrumental-marks';
import { createLyricsFileStore } from '../src/storage/lyrics-files';
import { isValidResult, type LyricsResult } from '../src/types/types';

const words = (result: LyricsResult | null | undefined, line = 0) =>
  result?.lines[line]?.segments.filter(segment => segment.text.trim()).map(segment =>
    `${segment.text}@${segment.startMs}-${segment.endMs}`).join(' ');

export async function runLyricsFileChecks() {
  let checks = 0;
  function check(ok: unknown, message: string) {
    if (!ok) throw new Error(message);
    checks++;
  }

  const track = { uri: 'spotify:track:first', metadata: { title: 'Northern Lights', artist_name: 'Coast', duration: '185000' } };
  const locked = importTarget(track)!;
  track.metadata.title = 'Another song';
  check(locked.song === 'Northern Lights', 'The target retains its title when playback changes');
  const queue = { nextTracks: [{ contextTrack: { ...track, uri: 'spotify:track:second' } }] };
  const choices = importChoices(locked, queue, [locked, { ...locked, spotifyId: 'live', durationMs: 240000 }]);
  check(choices.length === 3 && choices[0] === locked, 'Queue entries and recent songs use unique Spotify IDs');
  check(matchLyricsFile('Coast - Another_song.lrc', '', choices)?.spotifyId === 'second', 'An artist and title filename matches');
  check(!matchLyricsFile('Northern Lights.txt', '', choices), 'Ambiguous recordings need a manual choice');
  check(matchLyricsFile('01.lrc', '[ti:Northern Lights]\n[ar:Coast]\n[length:03:05]', choices) === locked,
    'Tagged title, artist and length identify a recording');
  check(!matchLyricsFile('Another song.lrc', '[ar:Other]', choices), 'A conflicting artist prevents a match');

  const titleOnly = '[ti:Another song]';
  check(!matchLyricsFile('Other - Another song.lrc', titleOnly, choices) &&
    !matchLyricsFile('Another song - Other.lrc', titleOnly, choices) &&
    !matchLyricsFile('01 - Another song - Other.lrc', titleOnly, choices) &&
    !matchLyricsFile('21 Coast - Another song.lrc', titleOnly, choices),
    'A title tag alone cannot override a different artist in either filename order');
  check(matchLyricsFile('Coast - Another song.lrc', titleOnly, choices)?.spotifyId === 'second' &&
    matchLyricsFile('01 - Coast - Another song.lrc', titleOnly, choices)?.spotifyId === 'second' &&
    matchLyricsFile('01.lrc', titleOnly, choices)?.spotifyId === 'second',
    'Consistent and numbered files can still use the title tag');

  const lrc = parseLyricsFile('song.lrc', '﻿[ar:Artist]\n[00:01.00]Hello there\n[00:03.50]Second line\n[00:05.00]\n', 8000);
  check(lrc?.format === 'lrc' && lrc.result.source === USER_FILE_SOURCE && lrc.result.lines.length === 2 &&
    lrc.result.lines[0].timing === 'line' && lrc.result.lines[0].endMs === 3500, 'Plain LRC files read line by line');

  const enhanced = parseLyricsFile('song.lrc',
    '[offset:-100]\n[00:01.00]<00:01.00>Hel<00:01.40>lo <00:02.00>there<00:02.80>\n[00:03.00]v2: <00:03.00>Again <00:03.50>now\n', 6000);
  check(enhanced?.format === 'enhanced-lrc' && isValidResult(enhanced.result), 'Enhanced LRC is valid');
  check(words(enhanced?.result) === 'Hel@1100-1500 lo@1500-2100 there@2100-2900',
    'Enhanced LRC keeps word timing, the offset tag and a closing stamp');
  check(enhanced?.result.lines[1].agent === 'v2' && enhanced.result.lines[1].text === 'Again now' &&
    enhanced.result.lines[1].endMs === 6000, 'A2 voice tags become duet singers and the last word runs to the song end');
  const inline = fromEnhancedLRC('file', '[00:01.00]Hello [00:01.50]there [00:02.00]\n');
  check(words(inline) === 'Hello@1000-1500 there@1500-2000', 'Inline bracket stamps count as word timing');
  check(fromEnhancedLRC('file', '[00:01.00]No word stamps here\n') === null, 'Lines without word stamps stay plain LRC');

  const srt = parseLyricsFile('song.srt',
    '1\r\n00:00:01,000 --> 00:00:02,500\r\nHello <i>there</i>\r\nfriend\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nTom &amp; Jerry\r\n');
  check(srt?.format === 'srt' && srt.result.lines.map(line => line.text).join('|') === 'Hello there friend|Tom & Jerry' &&
    srt.result.lines[0].startMs === 1000 && srt.result.lines[0].endMs === 2500, 'SRT cues become timed lines without their tags');
  check(fromSubtitles('file', '1\n00:00:01,000 --> soon\nBroken\n') === null, 'A broken cue rejects the subtitle file');

  const vtt = parseLyricsFile('song.vtt',
    'WEBVTT\n\nNOTE made by hand\n\n00:01.000 --> 00:03.000\n<00:01.000>Hello <00:02.000>there\n\n00:03.500 --> 00:04.000\nPlain cue\n');
  check(vtt?.format === 'vtt' && words(vtt.result) === 'Hello@1000-2000 there@2000-3000' &&
    vtt.result.lines[1].timing === 'line', 'WebVTT karaoke stamps become word timing, other cues line timing');

  const yrc = parseLyricsFile('song.yrc', '{"t":0,"c":[{"tx":"credits"}]}\n[1000,2000](1000,500,0)Hel(1500,500,0)lo (2000,1000,0)world\n');
  check(yrc?.format === 'yrc' && yrc.result.lines.length === 1 && yrc.result.lines[0].text === 'Hello world' &&
    words(yrc.result) === 'Hel@1000-1500 lo@1500-2000 world@2000-3000', 'YRC word timing skips the JSON credit lines');
  check(words(fromYRC('file', '[1000,1000](1000,1000,0)One\n')) === 'One@1000-2000', 'YRC reads one word');

  const qrc = parseLyricsFile('song.qrc', '[1000,2000]Hel(1000,500)lo (1500,500)world(2000,1000)\n');
  check(qrc?.format === 'qrc' && words(qrc.result) === 'Hel@1000-1500 lo@1500-2000 world@2000-3000', 'QRC word timing');
  const wrapped = parseLyricsFile('song.qrc', '<?xml version="1.0" encoding="utf-8"?><QrcInfos><LyricInfo LyricCount="1">' +
    '<Lyric_1 LyricType="1" LyricContent="[1000,2000]Tom &amp;(1000,500) Jerry(1500,1500)&#10;"/></LyricInfo></QrcInfos>');
  check(wrapped?.format === 'qrc' && wrapped.result.lines[0].text === 'Tom & Jerry', 'QQ Music XML wrapper is unwrapped');
  check(fromQRC('file', 'no lyrics here') === null, 'QRC without lines is rejected');

  const lys = parseLyricsFile('song.lys', '[ti:x]\n[1]Hel(1000,500)lo (1500,500)\n[2]Duet(3000,500)\n[4]Back(3100,500)\n');
  check(lys?.format === 'lys' && words(lys.result) === 'Hel@1000-1500 lo@1500-2000', 'LYS word timing');
  check(lys?.result.lines[1].agent === 'v2' && lys.result.lines[2].segments.every(segment => segment.role === 'x-bg'),
    'LYS properties mark duet and background lines');
  check(fromLYS('file', '[1]Plain words\n') === null, 'LYS lines need word timing');

  const text = parseLyricsFile('song.txt', 'Just words\n\nMore words\n');
  check(text?.format === 'text' && text.result.lines.every(line => line.timing === 'none'), 'Text files read without timing');
  check(parseLyricsFile('notes', 'Untitled words') !== null, 'A file without an extension may be plain text');
  check(parseLyricsFile('song.json', '{"lines":[]}') === null && parseLyricsFile('song.lrc', '[ar:Only tags]\n') === null &&
    parseLyricsFile('song.txt', 'abc\u0000def') === null && parseLyricsFile('song.xml', '<html><body>Hi</body></html>') === null &&
    parseLyricsFile('song.txt', '   \n') === null, 'Files that hold no lyrics are rejected');

  const apple = parseLyricsFile('song.ttml', '<tt xmlns="http://www.w3.org/ns/ttml"><body dur="00:00:05.000"><div>' +
    '<p begin="00:00:01.000" end="00:00:03.000"><span begin="00:00:01.000" end="00:00:02.000">Hello</span> ' +
    '<span begin="00:00:02.000" end="00:00:03.000">there</span></p>' +
    '<p begin="00:00:03.000" end="00:00:04.500">Line two</p></div></body></tt>');
  check(apple?.format === 'ttml' && apple.result.source === USER_FILE_SOURCE &&
    words(apple.result) === 'Hello@1000-2000 there@2000-3000' && apple.result.lines[1].timing === 'line',
    'TTML files keep word and line timing');
  const amll = parseLyricsFile('song.ttml', '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">' +
    '<head><metadata><ttm:agent type="person" xml:id="v1"/><ttm:agent type="other" xml:id="v2"/></metadata></head>' +
    '<body dur="00:05.000"><div begin="00:01.000" end="00:04.000">' +
    '<p begin="00:01.000" end="00:02.500" ttm:agent="v1"><span begin="00:01.000" end="00:02.000">Lead</span>' +
    '<span ttm:role="x-bg"><span begin="00:02.000" end="00:02.500">(oh)</span></span></p>' +
    '<p begin="00:03.000" end="00:04.000" ttm:agent="v2"><span begin="00:03.000" end="00:04.000">Reply</span></p>' +
    '</div></body></tt>');
  check(amll?.format === 'ttml' && amll.result.lines.length === 2 &&
    amll.result.lines[0].segments.some(segment => segment.role === 'x-bg') && amll.result.lines[1].agent === 'v2',
    'TTML from AMLL tools keeps container timing, background vocals and duets');
  check(parseLyricsFile('song.ttml', '<tt xmlns="http://www.w3.org/ns/ttml"><body><div begin="00:10.000" end="00:20.000">' +
    '<p begin="00:01.000" end="00:02.000">Relative</p></div></body></tt>') === null,
    'TTML whose lines sit outside their section is rejected, not shown at the wrong time');

  const store = createLyricsFileStore('liquid-lyrics-files-test', 'liquid-lyrics:lyrics-files-test');
  await store.clear();
  const submit = document.createElement('button');
  const batch = await previewFiles([new File(['First fixture'], 'Another song.txt'),
    new File(['Second fixture'], 'unmatched.txt')], choices, submit, store);
  document.body.append(batch.list);
  const [first, second] = batch.list.querySelectorAll<HTMLInputElement>('[role="combobox"]');
  check(first.parentElement?.querySelector('.ll-song-cover:empty') && !second.parentElement?.querySelector('.ll-song-cover'),
    'Only matched songs show a cover placeholder when artwork is missing');
  check(first.value.startsWith('Another song') && !second.value && submit.disabled, 'Unmatched files require an explicit decision');
  const search = (text: string) => {
    second.click();
    second.value = text;
    second.dispatchEvent(new Event('input'));
  };
  const key = (key: string) => second.dispatchEvent(new KeyboardEvent('keydown', { key }));
  search('coast another');
  key('Enter');
  check(submit.disabled && (await batch.save()).failed && store.count() === 0, 'Duplicate assignments cannot overwrite one another');
  search('unknown song');
  key('Enter');
  check(!batch.list.querySelector('[role="option"]:not([hidden])') && submit.disabled, 'Empty results cannot change the assignment');
  key('Escape');
  check(second.value === first.value, 'Escape restores the previous song');
  second.click();
  batch.list.querySelector<HTMLElement>('[role="option"]')!.click();
  check(!submit.disabled && submit.textContent === 'Import 1 file', 'Skipping a duplicate permits importing the other file');
  search('northern');
  key('ArrowDown');
  check(batch.list.querySelector('.ll-active')?.textContent?.includes('4:00'), 'Arrow keys distinguish versions by duration');
  key('ArrowUp');
  key('Enter');
  check(!submit.disabled && store.count() === 0, 'Preview does not write before confirmation');
  check((await batch.save()).ids.length === 2 && (await store.get('first'))?.name === 'unmatched.txt',
    'Import stores each file against the chosen track');
  batch.list.remove();
  const replace = await previewFiles([new File(['New fixture'], 'new.txt')], choices, submit, store);
  check(submit.disabled && (await replace.save()).failed, 'Replacement requires consent');
  const consent = replace.list.querySelector('input')!;
  consent.checked = true;
  consent.dispatchEvent(new Event('change'));
  check(!submit.disabled && !(await replace.save()).failed && (await store.get('first'))?.name === 'new.txt',
    'Confirmed single import replaces only the locked track');
  await store.clear();
  const entry = { spotifyId: 'fileTrack', name: 'song.lrc', format: lrc!.format, result: lrc!.result, savedAt: 1 };
  check(await store.set(entry) && store.has('fileTrack') && store.count() === 1, 'Saving a file indexes its song');
  check((await store.get('fileTrack'))?.result.lines[0].text === 'Hello there', 'A saved file reads back whole');
  check(!store.has(undefined) && (await store.get('otherTrack')) === null, 'Songs without a file read nothing');
  check(!(await store.set({ ...entry, result: { source: 'file', instrumental: false, lines: [null] } as never })) &&
    store.count() === 1, 'Malformed lyrics are not saved');
  await store.remove('fileTrack');
  check(!store.has('fileTrack') && (await store.get('fileTrack')) === null, 'Removing a file forgets it');
  localStorage.setItem('liquid-lyrics:lyrics-files-test', JSON.stringify(['ghostTrack']));
  check(store.has('ghostTrack') && (await store.get('ghostTrack')) === null && !store.has('ghostTrack'),
    'An index entry with no saved file is dropped');
  await store.set(entry);
  await store.set({ ...entry, spotifyId: 'secondTrack' });
  await store.clear();
  check(store.count() === 0 && (await store.get('secondTrack')) === null, 'Removing all files clears both stores');

  const originalFetch = globalThis.fetch;
  try {
    await store.set(entry);
    setMarkedInstrumental('fileTrack', true);
    let requests = 0;
    globalThis.fetch = async () => { requests++; return new Response(null, { status: 404 }); };
    const query = { song: 'Test', artist: 'Artist', spotifyId: 'fileTrack' };
    const cache = new LyricsCache();
    const fromFile = await fetchLyrics(query, undefined, cache, undefined, store);
    check(fromFile?.source === USER_FILE_SOURCE && fromFile.lines[0].text === 'Hello there' && requests === 0,
      "The user's file wins over marks and providers without a lookup");
    check(!(await cache.get(query)).hit, "The user's file is not copied into the lyrics cache");
    await store.set({ ...entry, format: 'ttml', name: 'old.ttml', result: {
      ...entry.result, lang: 'en', romanization: 'apple',
      lines: entry.result.lines.map(line => ({ ...line, roman: line.text })),
    } });
    const oldFile = await fetchLyrics(query, undefined, cache, undefined, store);
    check(oldFile?.source === USER_FILE_SOURCE && !oldFile.romanization && oldFile.lines.every(line => !line.roman) &&
      (await store.get('fileTrack'))?.result.romanization === 'apple' && requests === 0,
      'Saved TTML copies are hidden on read without rewriting the imported file');
    const aborted = new AbortController();
    aborted.abort();
    check((await fetchLyrics(query, aborted.signal, cache, undefined, store)) === null, 'An aborted load returns nothing');
    setMarkedInstrumental('fileTrack', false);
    await store.remove('fileTrack');

    const file = new File(['[00:01.00]From disk\n'], 'disk.lrc');
    setMarkedInstrumental('importTrack', true);
    const imported = await importLyricsFile(file, 'importTrack', 5000, store);
    check(imported.ok && imported.message.includes('disk.lrc') && imported.message.includes('line by line') &&
      store.has('importTrack') && !isMarkedInstrumental('importTrack'), 'Importing saves the file and clears the instrumental mark');
    const empty = await importLyricsFile(new File(['{}'], 'data.json'), 'importTrack', 5000, store);
    check(!empty.ok && (await store.get('importTrack'))?.name === 'disk.lrc', 'An unreadable file keeps the earlier one');
    const huge = await importLyricsFile(new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'huge.lrc'), 'importTrack', 5000, store);
    check(!huge.ok && huge.message.includes('too big'), 'Files over the size limit are refused before reading');
    const pasted = await importPastedLyrics('[00:01.00]<00:01.00>Pasted <00:01.50>words<00:02.00>\n', 'pasteTrack', 5000, store);
    check(pasted.ok && pasted.message.includes('word by word') && (await store.get('pasteTrack'))?.name === 'Pasted lyrics',
      'Pasted lyrics save like a file');
    const blank = await importPastedLyrics('   \n', 'pasteTrack', 5000, store);
    check(!blank.ok && (await store.get('pasteTrack'))?.format === 'enhanced-lrc', 'Blank pasted text keeps the earlier lyrics');
  } finally {
    globalThis.fetch = originalFetch;
    setMarkedInstrumental('fileTrack', false);
    setMarkedInstrumental('importTrack', false);
    await store.clear();
    localStorage.removeItem('liquid-lyrics:lyrics-files-test');
  }
  return { checks };
}
