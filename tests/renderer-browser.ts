import { LyricsView } from '../src/renderer/lyrics-view';
import { applyLiquidGlass, setLiquidGlassOn } from '../src/storage/experiments';
import { showLyricsFileSheet } from '../src/renderer/lyrics-file-sheet';
import { closeSettings, openSettings } from '../src/renderer/settings-panel';
import type { Origin } from '../src/renderer/glass-morph';
import { showUpdateNotice } from '../src/renderer/update-notice';
import { adaptSpotifyLyrics } from '../src/lyrics/providers/spotify';
import type { LyricsResult } from '../src/types/types';

let progress = 12500;
let playing = true;
let autoAdvance = false;
let autoAdvanceStart = 0;
let autoAdvanceBase = 0;
const seeks: number[] = [];
// Spotify keeps reporting the old position for a moment after a seek.
let seekLagMs = 0;
let staleUntil = 0;
let staleBase = 0;
let staleStart = 0;
const visibility: boolean[] = [];
globalThis.Spicetify = {
  Player: {
    data: {},
    getProgress: () => {
      if (performance.now() < staleUntil) {
        return Math.round(staleBase + (autoAdvance && playing ? performance.now() - staleStart : 0));
      }
      if (autoAdvance && playing) {
        return Math.round(autoAdvanceBase + (performance.now() - autoAdvanceStart));
      }
      return progress;
    },
    getDuration: () => 60000,
    isPlaying: () => playing,
    seek: (time) => {
      if (seekLagMs > 0) {
        staleBase = autoAdvance && playing ? Math.round(autoAdvanceBase + (performance.now() - autoAdvanceStart)) : progress;
        staleStart = performance.now();
        staleUntil = staleStart + seekLagMs;
      }
      seeks.push(time);
      progress = time;
      autoAdvanceBase = time;
      autoAdvanceStart = performance.now();
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  },
  showNotification: (message) => console.warn(message),
};

document.body.innerHTML = '<header>Liquid Lyrics · renderer test fixture</header><div class="Root__main-view"><main class="main-view-container"><div id="original" style="display:flex">Original Spotify content</div></main></div>';
const style = document.createElement('style');
style.textContent = `html,body{margin:0;background:#101010;color:white;font:14px "Segoe UI",sans-serif} header{height:40px;padding:12px 24px;box-sizing:border-box;color:#aaa}.Root__main-view{padding:0 24px 24px}.main-view-container{width:100%;height:800px;position:relative;overflow:hidden;border-radius:8px}`;
document.head.append(style);
const view = new LyricsView({ onClose: () => view.unmount(), onVisibilityChange: (state) => visibility.push(state), onOpenSettings: from => openFixtureSettings(from) });
let removeNotes: (() => void) | null = null;
function openFixtureSettings(from?: Origin) {
  openSettings({ version: '1.0.0', reloadLyrics: () => {}, applyRomanization: () => view.refreshRomanization(),
    addLyricsFile: async () => null,
    showWhatsNew: notesFrom => { removeNotes?.(); removeNotes = showUpdateNotice('1.0.0', ['A change'], undefined, notesFrom); } }, from);
}
const texts = [
  'The morning light moves slowly through the open window',
  'We take a breath and let the silence answer',
  'Every little turn brings us closer to the place we started',
  'I can hear you from the other side of the room',
  'And we are here again',
  '雨上がりの空に光が差している',
  'AReallyLongUnbrokenWordThatMustStayInsideTheVisibleReadingArea',
  'Let the last note settle',
];
function fixture(timing: 'line' | 'word' | 'none' = 'line'): LyricsResult {
  return { source: 'synthetic browser fixture', instrumental: false, lines: texts.map((text, i) => {
    const startMs = timing === 'none' ? null : i * 4000;
    const endMs = timing === 'none' ? null : (i + 1) * 4000;
    const words = timing === 'word' ? text.split(/(?<=\s)/) : [text];
    return { text, timing, startMs, endMs, agent: i % 2 ? 'v2' : 'v1', segments: words.map((word, j) => ({
      text: word, role: null,
      startMs: timing === 'word' ? i * 4000 + j * 4000 / words.length : null,
      endMs: timing === 'word' ? i * 4000 + (j + 1) * 4000 / words.length : null,
    })) };
  }) };
}
function spotifyInterludeFixture(): LyricsResult {
  return adaptSpotifyLyrics({ lyrics: { syncType: 'LINE_SYNCED', lines: [
    { startTimeMs: '1000', endTimeMs: '9000', words: 'First line' },
    { startTimeMs: '3000', endTimeMs: '0', words: '♪' },
    { startTimeMs: '12000', endTimeMs: '14000', words: 'Next line' },
  ] } })!;
}
function backgroundFixture(): LyricsResult {
  return { source: 'amll', instrumental: false, lines: [
    { text: "Slittin' my throat (How long?)", timing: 'word', startMs: 0, endMs: 4000, agent: null, segments: [
      { text: "Slittin' my throat ", startMs: 0, endMs: 2600, role: null },
      { text: '(How long?)', startMs: 1800, endMs: 3600, role: 'x-bg' },
    ] },
    { text: 'Next verse', timing: 'line', startMs: 5000, endMs: 8000, agent: null,
      segments: [{ text: 'Next verse', startMs: null, endMs: null, role: null }] },
  ] };
}
function overlappingTaggedBackingFixture(): LyricsResult {
  return { source: 'binilyrics', instrumental: false, lines: [
    { text: 'Lead one (Oh, no, no)', timing: 'word', startMs: 130130, endMs: 134447, agent: null,
      segments: [
        { text: 'Lead one', startMs: 130130, endMs: 133244, role: null },
        { text: '(Oh, ', startMs: 132965, endMs: 133333, role: 'x-bg' },
        { text: 'no, ', startMs: 133333, endMs: 133837, role: 'x-bg' },
        { text: 'no)', startMs: 133837, endMs: 134447, role: 'x-bg' },
      ] },
    { text: 'Lead two (Your body)', timing: 'word', startMs: 133816, endMs: 139335, agent: null,
      segments: [
        { text: 'Lead two', startMs: 133816, endMs: 138208, role: null },
        { text: '(Your ', startMs: 137821, endMs: 138219, role: 'x-bg' },
        { text: 'body)', startMs: 138219, endMs: 139335, role: 'x-bg' },
      ] },
    { text: 'Next lead', timing: 'word', startMs: 138458, endMs: 142985, agent: null,
      segments: [{ text: 'Next lead', startMs: 138458, endMs: 142985, role: null }] },
  ] };
}
function bracketFixture(first: boolean): LyricsResult {
  const text = first ? "(How long?) Slittin' my throat" : "Slittin' my throat (How long?)";
  return { source: 'lyricsplus', instrumental: false, lines: [
    { text, timing: 'line', startMs: 0, endMs: 4000, agent: null,
      segments: [{ text, startMs: null, endMs: null, role: null }] },
    { text: 'Next verse', timing: 'line', startMs: 5000, endMs: 8000, agent: null,
      segments: [{ text: 'Next verse', startMs: null, endMs: null, role: null }] },
  ] };
}
function sunflowerFixture(): LyricsResult {
  return { source: 'lyricsplus', instrumental: false, lines: [
    { text: "You're the sunflower (Yeah, yeah)", timing: 'word', startMs: 0, endMs: 4200,
      agent: null, segments: [
        { text: "You're ", startMs: 0, endMs: 800, role: null },
        { text: 'the ', startMs: 800, endMs: 1200, role: null },
        { text: 'sunflower ', startMs: 1200, endMs: 2700, role: null },
        { text: '(Yeah, ', startMs: 2700, endMs: 3400, role: null },
        { text: 'yeah)', startMs: 3400, endMs: 4200, role: null },
      ] },
    { text: 'Next verse', timing: 'line', startMs: 5000, endMs: 8000, agent: null,
      segments: [{ text: 'Next verse', startMs: null, endMs: null, role: null }] },
  ] };
}
function standaloneBackingFixture(): LyricsResult {
  const rows: Array<[string, number, number]> = [
    ['Lead one', 14178, 16311],
    ['(Backing one)', 16564, 18563],
    ['Lead two', 74219, 76071],
    ['(Backing two)', 76578, 79276],
    ['Next lead', 78959, 80891],
  ];
  return { source: 'binilyrics', instrumental: false, lines: rows.map(([text, startMs, endMs]) => ({
    text, timing: 'line', startMs, endMs, agent: null,
    segments: [{ text, startMs: null, endMs: null, role: null }],
  })) };
}
function forwardBackingFixture(): LyricsResult {
  const rows: Array<[string, number, number]> = [
    ['Distant thought', 0, 1000],
    ['(Come closer tonight)', 1200, 1800],
    ['Come closer tonight', 1600, 2800],
  ];
  return { source: 'binilyrics', instrumental: false, lines: rows.map(([text, startMs, endMs]) => ({
    text, timing: 'line', startMs, endMs, agent: null,
    segments: [{ text, startMs: null, endMs: null, role: null }],
  })) };
}
function rockabyeShapeFixture(): LyricsResult {
  const rows: Array<[string, number, number]> = [
    ['Lead one (Backing one)', 43732, 46616],
    ['Lead two (Backing two)', 46626, 50654],
    ['Lead three', 50826, 53055],
    ['Lead four (Backing four)', 53197, 56044],
    ['Next section', 56452, 59967],
  ];
  return { source: 'binilyrics', instrumental: false, lines: rows.map(([text, startMs, endMs]) => ({
    text, timing: 'line', startMs, endMs, agent: null,
    segments: [{ text, startMs: null, endMs: null, role: null }],
  })) };
}
function pausedBackingFixture(): LyricsResult {
  return { source: 'binilyrics', instrumental: false, lines: [
    { text: 'Lead one (Backing one)', timing: 'word', startMs: 157308, endMs: 160904, agent: null,
      segments: [
        { text: 'Lead one ', startMs: 157308, endMs: 158600, role: null },
        { text: '(Backing one)', startMs: 158600, endMs: 160904, role: null },
      ] },
    { text: '(Backing two) Lead two', timing: 'word', startMs: 160877, endMs: 164682, agent: null,
      segments: [
        { text: '(Backing two) ', startMs: 160877, endMs: 162000, role: null },
        { text: 'Lead two', startMs: 162000, endMs: 164682, role: null },
      ] },
    { text: 'Next line', timing: 'word', startMs: 166552, endMs: 168302, agent: null,
      segments: [{ text: 'Next line', startMs: 166552, endMs: 168302, role: null }] },
  ] };
}
// AMLL emphasizes words held 1 s or longer with 2-7 letters ("Sugar,", "forever").
function emphasisFixture(): LyricsResult {
  const line = (startMs: number, words: Array<[string, number]>) => {
    let at = startMs;
    const segments = words.map(([text, ms]) => ({ text, startMs: at, endMs: (at += ms), role: null }));
    return { text: words.map(([text]) => text).join(''), timing: 'word' as const, startMs, endMs: at, agent: null, segments };
  };
  return { source: 'amll', instrumental: false, lines: [
    line(0, [['Sugar, ', 1400], ["don't ", 300], ['you ', 300], ['be ', 300], ['running ', 300], ['away ', 300],
      ['for ', 300], ['long, ', 300], ['please', 300]]),
    line(4000, [['Take ', 500], ['off ', 500], ['your ', 500], ['shoes ', 500], ['and ', 500], ['stay', 500]]),
    line(8000, [['Is ', 300], ['that ', 300], ['forever ', 1400], ['now', 1000]]),
    line(12000, [['Last ', 1000], ['line ', 1000], ['here', 1000]]),
    line(16000, [['Is ', 300], ['that ', 300], ['a ', 300], ['com', 300], ['pro', 300], ['mise?', 1400]]),
  ] };
}
function romanizedFixture(): LyricsResult {
  return { source: 'binilyrics', instrumental: false, romanization: 'apple', lines: [
    { text: '君の', timing: 'word', startMs: 1000, endMs: 3000, agent: null, roman: 'kimi no', segments: [
      { text: '君', startMs: 1000, endMs: 2000, role: null, roman: 'kimi' },
      { text: 'の', startMs: 2000, endMs: 3000, role: null, roman: 'no' },
    ] },
    { text: '空へ', timing: 'line', startMs: 3500, endMs: 6000, agent: null, roman: 'sora e', segments: [
      { text: '空へ', startMs: null, endMs: null, role: null },
    ] },
  ] };
}
applyLiquidGlass();
view.mount();
view.setLyrics(fixture());

function measure() {
  const host = document.querySelector<HTMLElement>('.main-view-container')!;
  const player = document.querySelector<HTMLElement>('.ll-player')!;
  const hostRect = host.getBoundingClientRect();
  const playerRect = player.getBoundingClientRect();
  const lines = [...player.querySelectorAll<HTMLElement>('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)')].map((line) => {
    const main = line.querySelector('.FmKaba_lyricMainLine')!;
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    const bounds: DOMRect[] = [];
    while (walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      bounds.push(...[...range.getClientRects()].filter((rect) => rect.width > 0));
    }
    return { text: main.textContent, rect: line.getBoundingClientRect().toJSON(),
      textLeft: Math.min(...bounds.map(r => r.left)), textRight: Math.max(...bounds.map(r => r.right)),
      opacity: getComputedStyle(line).opacity, filter: getComputedStyle(line.parentElement!).filter };
  });
  return { host: hostRect.toJSON(), player: playerRect.toJSON(), font: getComputedStyle(player).font,
    padding: getComputedStyle(player).getPropertyValue('--lyric-line-padding-x'), lines };
}

Object.assign(window, { fixture: {
  view, fixture, spotifyInterludeFixture, backgroundFixture, overlappingTaggedBackingFixture, bracketFixture, sunflowerFixture, standaloneBackingFixture,
  forwardBackingFixture, rockabyeShapeFixture, pausedBackingFixture, emphasisFixture, romanizedFixture,
  measure, seeks, visibility, closeSettings, setLiquidGlassOn,
  openSettings: () => openFixtureSettings(),
  closeNotes: () => { removeNotes?.(); removeNotes = null; },
  openImport: () => {
    const target = { song: 'Fixture song', artist: 'Fixture artist', spotifyId: 'test' };
    showLyricsFileSheet({ target, choices: [target], files: [], beforePick: () => view.exitFullscreen(true),
      saved: () => {}, remove: async () => {} });
  },
  setSeekLag: (ms: number) => { seekLagMs = ms; },
  setProgress: (time: number) => { progress = time; autoAdvanceBase = time; autoAdvanceStart = performance.now(); },
  setAutoAdvance: (enabled: boolean) => {
    if (autoAdvance && playing && !enabled) {
      progress = Math.round(autoAdvanceBase + (performance.now() - autoAdvanceStart));
    }
    autoAdvance = enabled;
    autoAdvanceBase = progress;
    autoAdvanceStart = performance.now();
  },
  setPlaying: (state: boolean) => {
    if (autoAdvance && playing && !state) {
      progress = Math.round(autoAdvanceBase + (performance.now() - autoAdvanceStart));
    } else if (autoAdvance && !playing && state) {
      autoAdvanceBase = progress;
      autoAdvanceStart = performance.now();
    }
    playing = state;
  },
  resize: (height: number) => { document.querySelector<HTMLElement>('.main-view-container')!.style.height = `${height}px`; },
  artwork: () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#d3b592'; context.fillRect(0, 0, 128, 128);
    context.fillStyle = '#687847'; context.fillRect(0, 0, 64, 84);
    context.fillStyle = '#5e3939'; context.fillRect(70, 50, 58, 78);
    view.updateTrack({ metadata: { image_url: canvas.toDataURL() } });
  },
} });
