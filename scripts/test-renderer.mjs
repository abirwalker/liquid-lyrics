import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import strictAssert, { AssertionError } from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { annotateFailuresOnCi, launchHeadlessChrome, stopChrome } from './lib/chrome.mjs';

annotateFailuresOnCi('Renderer and UI tests');
// Failed checks are collected instead of stopping the run, so one CI run lists every broken check.
const failedChecks = [];
const assert = Object.fromEntries(['ok', 'equal', 'deepEqual'].map(name => [name, (...args) => {
  try {
    strictAssert[name](...args);
  } catch (error) {
    if (!(error instanceof AssertionError)) throw error;
    failedChecks.push(error.message);
    console.error(`Check failed: ${error.message}`);
  }
}]));
const failedSummary = () => `${failedChecks.length} renderer check(s) failed:\n- ${failedChecks.join('\n- ')}`;
const out = resolve('logs/renderer-tests');
await mkdir(out, { recursive: true });
await build({ entryPoints: ['tests/renderer-adapter.test.ts'], bundle: true, platform: 'node', outfile: resolve(out, 'adapter-tests.cjs') });
await import(pathToFileURL(resolve(out, 'adapter-tests.cjs')).href);
const UPDATE_CHANGES = ['Every install runs the newest release.', 'Long forward seeks land on their line.'];
const buildDefine = version => ({ 'process.env.NODE_ENV': '"production"',
  __LIQUID_LYRICS_VERSION__: JSON.stringify(version), __LIQUID_LYRICS_CSS_ID__: JSON.stringify(`ll-test-${version}`),
  __LIQUID_LYRICS_CHANGES__: JSON.stringify(UPDATE_CHANGES) });
await build({ entryPoints: { harness: resolve('tests/renderer-browser.ts'), 'app-harness': resolve('tests/renderer-app.ts') }, bundle: true, outdir: out,
  format: 'iife', platform: 'browser', define: buildDefine('1.0.0') });
// Stand-ins for other installed releases booting in the same page.
const copyVersions = ['0.0.1', '9.9.9'];
for (const version of copyVersions) {
  // Like the release build, the style element is added at the end, after the code that starts the app.
  const injectStyle = `(()=>{const id=${JSON.stringify(`ll-test-${version}`)};document.getElementById(id)||document.head.append(Object.assign(document.createElement('style'),{id}))})();`;
  await build({ entryPoints: { [`copy-${version}`]: resolve('src/app.tsx') }, bundle: true, outdir: out,
    format: 'iife', platform: 'browser', define: buildDefine(version), footer: { js: injectStyle } });
}
const served = ['/harness.js', '/harness.css', '/app-harness.js', '/app-harness.css', ...copyVersions.map(version => `/copy-${version}.js`)];
// Spicetify serves file-installed extensions from /extensions/, under whatever name the user gave the file.
const aliases = {
  '/extensions/lyricsapp.js': 'copy-0.0.1.js',
  '/extensions/LyricsApp.JS': 'copy-0.0.1.js',
  '/extensions/liquid-lyrics%20(1).js': 'copy-9.9.9.js',
  '/gh/abirwalker/liquid-lyrics@v9.9.9/Extension/Build/liquid-lyrics.js': 'copy-9.9.9.js',
  '/gh/untagged/liquid-lyrics@master/Extension/Build/liquid-lyrics.js': 'copy-9.9.9.js',
};
// Published release paths hold the loader, which asks the manifest for the release and loads it
// from beside itself. "untagged" has a release whose tag is not pushed yet; "offline" has nothing.
const loaderPaths = ['v1.3.0', 'v1.4.0']
  .map(release => `/gh/abirwalker/liquid-lyrics@master/Extension/Build/${release}/liquid-lyrics.js`)
  .concat(['untagged', 'offline'].map(repo => `/gh/${repo}/liquid-lyrics@master/Extension/Build/loader.js`));
const manifests = ['abirwalker', 'untagged'].map(repo => `/gh/${repo}/liquid-lyrics@master/manifest.json`);
const server = http.createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  if (loaderPaths.includes(path)) {
    res.setHeader('Content-Type', 'text/javascript');
    return res.end(await readFile(resolve('Extension/Build/loader.js')));
  }
  if (manifests.includes(path)) {
    // jsDelivr allows any origin, and Spotify's page is on another one.
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.end(JSON.stringify({ version: '9.9.9' }));
  }
  const file = aliases[path] ?? (served.includes(path) ? path.slice(1) : null);
  if (!file && path.startsWith('/gh/')) {
    res.statusCode = 404;
    return res.end();
  }
  res.setHeader('Content-Type', file?.endsWith('.js') ? 'text/javascript' : file ? 'text/css' : 'text/html');
  const entry = req.url.startsWith('/app') ? 'app-harness' : 'harness';
  res.end(file ? await readFile(resolve(out, file)) : `<!doctype html><link rel="stylesheet" href="/${entry}.css"><body><script src="/${entry}.js"></script></body>`);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const profile = await mkdtemp(resolve(out, 'chrome-'));
const { chrome, endpoint } = await launchHeadlessChrome({ userDataDir: profile });
const socket = new WebSocket(endpoint);
await new Promise(r => socket.addEventListener('open', r, { once: true }));
let id = 0;
const pending = new Map();
const errors = [];
socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) request?.reject(new Error(JSON.stringify(message.error)));
    else request?.resolve(message.result);
  }
  if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
});
function send(method, params = {}, sessionId) {
  return new Promise((resolveRequest, reject) => {
    const requestId = ++id;
    pending.set(requestId, { resolve: resolveRequest, reject });
    socket.send(JSON.stringify({ id: requestId, method, params, sessionId }));
  });
}
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const { windowId } = await send('Browser.getWindowForTarget', { targetId });
const command = async (method, params) => {
  if (method === 'Emulation.setDeviceMetricsOverride') {
    await send('Browser.setWindowBounds', { windowId, bounds: { width: params.width, height: params.height } }).catch(() => {});
  }
  return send(method, params, sessionId);
};
const evaluate = async expression => {
  const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(expression, tries = 100, stepMs = 50) {
  for (let count = 0; count < tries; count++) {
    if (await evaluate(expression)) return;
    await wait(stepMs);
  }
  throw new Error(`Timed out: ${expression}`);
}
// One CDP round trip on a slow CI runner can outlast a short transition, so mid-animation
// values are sampled every frame inside the page rather than polled from Node.
function sampleFrames(action, measure, durationMs) {
  return evaluate(`(async () => {
    const measure = () => (${measure});
    ${action};
    const samples = [];
    const start = performance.now();
    do {
      await new Promise(r => requestAnimationFrame(r));
      samples.push(measure());
    } while (performance.now() - start < ${durationMs});
    return samples;
  })()`);
}
// Deterministic rAF clock for spring-driven intermediate frame checks on slow (~4-7 fps) CI runners.
// Restores native rAF/cAF in finally and maps any in-flight synthetic IDs onto one native frame so
// native cancelAnimationFrame can always cancel them cleanly.
async function withAnimationClock(run) {
  await evaluate(`(() => {
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCaf = window.cancelAnimationFrame.bind(window);
    let now = 1;
    let nextId = 1;
    const pending = new Map();
    const baseCaf = id => { pending.delete(id); };
    window.requestAnimationFrame = cb => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    };
    window.cancelAnimationFrame = baseCaf;
    window.__llAnimClock = {
      step(dt = 16) {
        now += dt;
        const batch = [...pending.entries()];
        pending.clear();
        const cancelled = new Set();
        const stepCaf = id => { cancelled.add(id); pending.delete(id); };
        window.cancelAnimationFrame = stepCaf;
        try {
          for (const [id, cb] of batch) {
            if (!cancelled.has(id)) cb(now);
          }
        } finally {
          if (window.cancelAnimationFrame === stepCaf) window.cancelAnimationFrame = baseCaf;
        }
      },
      uninstall() {
        window.requestAnimationFrame = origRaf;
        const leftovers = [...pending.entries()];
        pending.clear();
        if (!leftovers.length) {
          window.cancelAnimationFrame = origCaf;
          return;
        }
        const handed = new Map();
        const restoreCaf = () => {
          if (!handed.size && window.cancelAnimationFrame === handoffCaf) window.cancelAnimationFrame = origCaf;
        };
        const handoffCaf = id => {
          const real = handed.get(id);
          if (real !== undefined) {
            handed.delete(id);
            origCaf(real);
            restoreCaf();
          } else {
            origCaf(id);
          }
        };
        window.cancelAnimationFrame = handoffCaf;
        for (const [sid, cb] of leftovers) {
          const real = origRaf(ts => {
            handed.delete(sid);
            restoreCaf();
            cb(ts);
          });
          handed.set(sid, real);
        }
      },
    };
  })()`);
  const clock = {
    step: (measure, count, dt = 16) => evaluate(`(() => {
      const out = [];
      for (let i = 0; i < ${count}; i++) {
        window.__llAnimClock.step(${dt});
        out.push(${measure});
      }
      return out;
    })()`),
    stepUntil: (predicate, maxFrames = 60, dt = 16) => evaluate(`(() => {
      for (let i = 0; i < ${maxFrames}; i++) {
        window.__llAnimClock.step(${dt});
        if (${predicate}) return true;
      }
      return false;
    })()`),
  };
  try {
    return await run(clock);
  } finally {
    await evaluate(`window.__llAnimClock?.uninstall(); delete window.__llAnimClock;`);
  }
}
const sawFrame = (frames, expected) => frames.some(frame => isDeepStrictEqual(frame, expected));
// Fixed sleeps assumed a fast machine; on a ~7 fps CI runner AMLL's scroll springs were still
// moving when they expired. Wait until the lyric rows and credits hold still instead.
// A stage resize makes AMLL rebuild its lines, so the element can be briefly absent on a slow runner;
// lookup and read happen in one evaluation so it cannot vanish in between.
async function fontSizeOf(selector) {
  for (let tries = 0; tries < 100; tries++) {
    const size = await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)});
      return element ? parseFloat(getComputedStyle(element).fontSize) : null; })()`);
    if (size !== null) return size;
    await wait(50);
  }
  throw new Error(`No element to measure: ${selector}`);
}
// Track panel sizes the lyric font in a rAF after each resize; on a slow runner a fixed sleep can
// read the font from the previous viewport. Wait until its recorded size matches the overlay.
function untilPanelMeasured() {
  return until(`(() => { const overlay = document.getElementById('liquid-lyrics-overlay'); if (!overlay) return false;
    const box = overlay.getBoundingClientRect();
    return Math.abs(parseFloat(overlay.style.getPropertyValue('--ll-view-width')) - box.width) < .5 &&
      Math.abs(parseFloat(overlay.style.getPropertyValue('--ll-view-height')) - box.height) < .5; })()`);
}
function settleLayout() {
  return evaluate(`(async () => {
    const probe = () => [document.querySelector('.ll-player .ll-credits')?.getBoundingClientRect().top ?? 0,
      ...fixture.view.player.currentLyricGroups.map(group => group.element.getBoundingClientRect().top)];
    const start = performance.now();
    let last = probe();
    let stillSince = start;
    while (performance.now() - start < 10000) {
      await new Promise(requestAnimationFrame);
      const next = probe();
      const now = performance.now();
      if (next.length !== last.length || next.some((y, i) => Math.abs(y - last[i]) > 0.05)) stillSince = now;
      else if (now - start >= 600 && now - stillSince >= 400) return;
      last = next;
    }
    throw new Error('lyric layout did not settle within 10s');
  })()`);
}
try {
  await command('Runtime.enable');
  await command('Page.enable');
  await command('Emulation.setDeviceMetricsOverride', { width: 1148, height: 964, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}` });
  for (let tries = 0; tries < 100 && !await evaluate('!!window.fixture'); tries++) await wait(100);
  assert.ok(await evaluate('!!window.fixture'), 'fixture loaded');
  // Opens and closes the main view's menu with a track playing, and reports where it went.
  const mainMenuState = (copy = false) => evaluate(`(async () => {
    const saved = Spicetify.Player.data;
    Spicetify.Player.data = { ...saved, item: { ...saved?.item, uri: 'spotify:track:1234567890123456789012' } };
    const button = document.querySelector('.ll-main-actions > button[aria-haspopup="menu"]');
    // The button shows once the view's loop sees a track; when paused it polls every 250 ms.
    for (let i = 0; i < 40 && !button.getClientRects().length; i++) await new Promise(r => setTimeout(r, 25));
    const inPanel = button.parentElement.parentElement.matches('.ll-track-panel');
    button.click();
    const menu = document.querySelector('.ll-track-menu'), view = document.getElementById('liquid-lyrics-overlay').getBoundingClientRect();
    const b = button.getBoundingClientRect(), m = menu.getBoundingClientRect();
    const top = document.elementFromPoint(m.left + m.width / 2, m.top + 12);
    const activeCs = document.activeElement ? getComputedStyle(document.activeElement) : null;
    const focusClean = !activeCs || activeCs.outlineStyle === 'none' || activeCs.outlineColor === 'rgba(255, 255, 255, 0.45)';
    const result = { inPanel, open: !menu.hidden, below: m.top >= b.bottom, above: m.bottom <= b.top,
      onTop: menu.contains(top), byTitle: Math.abs(b.right - document.querySelector('.ll-track-cover').getBoundingClientRect().right) < 1,
      inside: m.left >= view.left && m.right <= view.right && m.top >= view.top && m.bottom <= view.bottom, focusClean };
    if (${copy}) {
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      try {
        Object.defineProperty(navigator, 'clipboard', { configurable: true,
          value: { writeText: async text => { result.link = text; } } });
        [...menu.querySelectorAll('button')].find(b => b.textContent === 'Copy Song Link').click();
        await Promise.resolve();
        const feedback = document.querySelector('.ll-track-feedback');
        const rect = feedback.getBoundingClientRect();
        result.message = feedback.textContent;
        result.insideView = rect.height > 0 && rect.bottom <= view.bottom && rect.top >= view.top &&
          Math.abs(rect.left + rect.width / 2 - (view.left + view.width / 2)) <= 1;
      } finally {
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
        else delete navigator.clipboard;
      }
    } else button.click();
    Spicetify.Player.data = saved;
    return result;
  })()`);
  const firstMenu = await mainMenuState(true);
  assert.equal(firstMenu.link, 'https://open.spotify.com/track/1234567890123456789012', 'main view copies the song URL');
  assert.equal(firstMenu.message, 'Song link copied', 'main view confirms the copy');
  assert.ok(firstMenu.insideView, 'copy confirmation stays centered inside the main view above the playback bar');
  await evaluate(`document.activeElement?.blur(); document.getElementById('liquid-lyrics-overlay').dispatchEvent(new PointerEvent('pointermove', { bubbles: true }))`);
  assert.equal(await evaluate(`document.getElementById('liquid-lyrics-overlay').classList.contains('ll-pointer-active')`), true,
    'moving the pointer over the lyrics shows the main-view menu button');
  await until(`!document.getElementById('liquid-lyrics-overlay').classList.contains('ll-pointer-active')`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-main-actions')).pointerEvents`), 'none',
    'the main-view menu button hides again once the pointer rests');
  assert.ok(!firstMenu.inPanel && firstMenu.open && firstMenu.below && firstMenu.inside && firstMenu.onTop && firstMenu.focusClean,
    `main-view menu drops down from the corner without black focus ring before the button ever moves: ${JSON.stringify(firstMenu)}`);
  const feedbackFilter = `getComputedStyle(document.querySelector('.ll-track-feedback')).backdropFilter`;
  await evaluate('fixture.setLiquidGlassOn(true)');
  await evaluate(`window.beforeGlassCopy = Spicetify.Player.data;
    Spicetify.Player.data = { ...beforeGlassCopy, item: { uri: 'spotify:track:1234567890123456789012' } }`);
  await until(`!document.querySelector('.ll-main-actions button').hidden`);
  assert.ok(await evaluate(`(() => {
    const button = document.querySelector('.ll-main-actions button');
    const style = getComputedStyle(button);
    const icon = button.querySelector('svg').getBoundingClientRect();
    return button.offsetWidth === 32 && button.offsetHeight === 32 && Math.abs(icon.width - 20.8) < .1 &&
      style.backgroundImage === 'none' && style.boxShadow === 'none' && style.backdropFilter === 'none';
  })()`), 'main More button keeps its original size and bare icon at rest');
  await evaluate(`document.querySelector('.ll-main-actions button').click()`);
  await until(`getComputedStyle(document.querySelector('.ll-main-menu')).backdropFilter.includes('web-glass-lens-')`);
  await evaluate(`document.querySelector('.ll-main-actions button').click()`);
  await until(`document.querySelector('.ll-main-menu').hidden`);
  await mainMenuState(true);
  await until(`${feedbackFilter}.includes('web-glass-lens-')`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-track-feedback')).getPropertyValue('--ll-glass-material').trim()`),
    'thick', 'copy feedback uses the track menu glass material');
  await until(`document.querySelector('.ll-track-feedback').hidden`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-feedback').style.getPropertyValue('--ll-lens')`), '', 'expired feedback releases its lens');
  await evaluate(`fixture.view.notify('Added lyrics for 2 songs.')`);
  await until(`${feedbackFilter}.includes('web-glass-lens-')`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-feedback').textContent`), 'Added lyrics for 2 songs.', 'import feedback shares the glass surface');
  await command('Emulation.setDeviceMetricsOverride', { width: 448, height: 964, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate(`(() => {
    fixture.view.notify('Play a song first, then add a lyrics file for it.', true);
    const label = document.querySelector('.ll-feedback-label');
    const toast = label.parentElement;
    return label.clientHeight > parseFloat(getComputedStyle(label).lineHeight) * 1.5 &&
      label.scrollWidth <= label.clientWidth && toast.scrollWidth <= toast.clientWidth &&
      toast.offsetWidth <= document.getElementById('liquid-lyrics-overlay').clientWidth - 32;
  })()`), 'a 400px lyrics view shows the entire import instruction across multiple lines');
  await evaluate(`Spicetify.Player.data = beforeGlassCopy; delete window.beforeGlassCopy`);
  await evaluate(`fixture.setLiquidGlassOn(false); localStorage.removeItem('liquid-lyrics:liquid-glass')`);
  const reports = [];
  for (const width of [400, 700, 1100, 1700]) {
    await command('Emulation.setDeviceMetricsOverride', { width: width + 48, height: 964, deviceScaleFactor: 1, mobile: false });
    for (const timing of ['line', 'word']) {
      await evaluate(`fixture.view.setLyrics(fixture.fixture('${timing}')); fixture.setProgress(12500)`);
      await wait(700);
      const report = { width, timing, ...await evaluate('fixture.measure()') };
      reports.push(report);
      for (const line of report.lines) {
        assert.ok(line.textLeft >= report.player.left - 1 && line.textRight <= report.player.right + 1,
          `${width}px ${timing}: text clipped: ${line.text} (${line.textLeft}, ${line.textRight})`);
      }
    }
    if (width === 1100 || width === 400) {
      await evaluate('fixture.artwork()');
      await wait(900);
      const shot = await command('Page.captureScreenshot', { format: 'png' });
      await writeFile(resolve(out, `lyrics-${width}.png`), Buffer.from(shot.data, 'base64'));
    }
  }
  await command('Emulation.setDeviceMetricsOverride', { width: 1148, height: 964, deviceScaleFactor: 1, mobile: false });
  assert.equal(await evaluate("document.querySelector('.ll-background').dataset.ready"), 'true', 'first artwork is visible');
  const transitionState = await evaluate(`(() => {
    const cover = document.createElement('canvas');
    cover.width = cover.height = 128;
    const context = cover.getContext('2d');
    context.fillStyle = '#195a87';
    context.fillRect(0, 0, 128, 128);
    context.fillStyle = '#e89655';
    context.fillRect(0, 0, 64, 64);
    fixture.view.updateTrack({ metadata: { image_url: cover.toDataURL() } });
    return { ready: document.querySelector('.ll-background').dataset.ready,
      artworkUrl: fixture.view.artworkUrl, coverUrl: cover.toDataURL() };
  })()`);
  assert.equal(transitionState.artworkUrl, transitionState.coverUrl, 'new cover was selected');
  assert.equal(transitionState.ready, 'true',
    'previous artwork stays visible while the next cover loads');
  await wait(700);
  assert.equal(await evaluate("document.querySelector('.ll-background').dataset.ready"), 'true',
    'background remains visible through the album transition');
  // Closing before a cover finishes loading must not leave the background hidden on the next open.
  await evaluate(`(() => {
    fixture.view.updateTrack({ metadata: {} });
    const cover = document.createElement('canvas');
    cover.width = cover.height = 128;
    const context = cover.getContext('2d');
    context.fillStyle = '#7a2d5c';
    context.fillRect(0, 0, 128, 128);
    fixture.view.updateTrack({ metadata: { image_url: cover.toDataURL() } });
    fixture.view.unmount();
  })()`);
  await wait(700);
  await evaluate('fixture.view.mount()');
  await until(`document.querySelector('.ll-background').dataset.ready === 'true'`);
  assert.equal(await evaluate("document.querySelector('.ll-background').dataset.ready"), 'true',
    'background shows after closing and reopening during a cover load');
  // Long seeks land on their line without passing it, in either direction.
  const seekOvershoot = async (line, progress) => {
    const path = await evaluate(`new Promise(done => {
      const spring = fixture.view.player.currentLyricGroups[${line}].posY;
      const samples = [spring.currentPosition];
      const t0 = performance.now();
      fixture.setProgress(${progress});
      (function sample() {
        samples.push(spring.currentPosition);
        if (performance.now() - t0 < 2000) requestAnimationFrame(sample); else done({ samples, end: spring.targetPosition });
      })();
    })`);
    const direction = Math.sign(path.end - path.samples[0]);
    assert.ok(Math.abs(path.end - path.samples[0]) > 200, `seek to line ${line} scrolls the lyrics`);
    return Math.max(...path.samples.map(p => (p - path.end) * direction));
  };
  await evaluate(`fixture.view.setLyrics(fixture.fixture('word')); fixture.setProgress(29500)`);
  await wait(1500);
  const backwardOvershoot = await seekOvershoot(1, 4100);
  assert.ok(backwardOvershoot < 1, `long backward seek does not overshoot its line: ${backwardOvershoot.toFixed(1)}px`);
  const forwardOvershoot = await seekOvershoot(7, 28100);
  assert.ok(forwardOvershoot < 1, `long forward seek does not overshoot its line: ${forwardOvershoot.toFixed(1)}px`);
  // Across a whole song, a 5% bounce would be several lines.
  await evaluate(`fixture.view.setLyrics({ source: 'synthetic browser fixture', instrumental: false,
    lines: Array.from({ length: 60 }, (_, i) => ({ text: 'Line number ' + i, timing: 'line', startMs: i * 4000,
      endMs: (i + 1) * 4000, agent: null, segments: [{ text: 'Line number ' + i, startMs: null, endMs: null, role: null }] })) });
    fixture.setProgress(4100)`);
  await wait(1500);
  const songSeekOvershoot = await seekOvershoot(55, 220100);
  assert.ok(songSeekOvershoot < 1, `seek across the song does not overshoot its line: ${songSeekOvershoot.toFixed(1)}px`);
  const spotifyInterludeRows = await evaluate("fixture.spotifyInterludeFixture().lines.map(line => line.text)");
  assert.deepEqual(spotifyInterludeRows, ['First line', 'Next line']);
  await evaluate('fixture.setProgress(6000); fixture.setAutoAdvance(true); fixture.view.setLyrics(fixture.spotifyInterludeFixture())');
  let dotsInfo = null;
  for (let tries = 0; tries < 60; tries++) {
    await wait(50);
    dotsInfo = await evaluate("(() => { const el = document.querySelector('.FmKaba_interludeDots'); return { html: el?.outerHTML, style: el?.getAttribute('style'), computedOpacity: el ? getComputedStyle(el).opacity : null, progress: Spicetify.Player.getProgress() }; })()");
    if (dotsInfo && Number(dotsInfo.computedOpacity) > 0) break;
  }
  await evaluate('fixture.setAutoAdvance(false)');
  assert.ok(dotsInfo && Number(dotsInfo.computedOpacity) > 0,
    `Spotify music note leaves a timed gap for AMLL interlude dots: ${JSON.stringify(dotsInfo)}`);
  await evaluate('fixture.setProgress(5500); fixture.view.setLyrics(fixture.backgroundFixture())');
  await until("document.querySelectorAll('.FmKaba_lyricBgLine').length === 1 && getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity === '0'");
  assert.equal(await evaluate("document.querySelectorAll('.FmKaba_lyricBgLine').length"), 1, 'one backing line');
  assert.equal(await evaluate("document.querySelector('.FmKaba_lyricBgLine .FmKaba_lyricMainLine').textContent"), 'How long?');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity"), '0');
  const enteringOpacity = await sampleFrames('fixture.setProgress(2200)',
    "Number(getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity)", 800);
  assert.ok(enteringOpacity.some(opacity => opacity > 0 && opacity < .4), `backing line fade: ${enteringOpacity}`);
  await until("getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity === '0.4'");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity"), '0.4');
  const backingShot = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(resolve(out, 'lyrics-background.png'), Buffer.from(backingShot.data, 'base64'));
  await evaluate('fixture.setProgress(133500); fixture.view.setLyrics(fixture.overlappingTaggedBackingFixture())');
  const taggedBackingState = index => evaluate(`(() => {
    const group = fixture.view.player.currentLyricGroups[${index}];
    return group?.bgLine && group?.bgWrapper ? { opacity: Number(getComputedStyle(group.bgLine.getElement()).opacity),
      height: group.bgWrapper.getBoundingClientRect().height } : null;
  })()`);
  await until("fixture.view.player.currentLyricGroups[0]?.bgWrapper?.getBoundingClientRect().height > 0");
  assert.ok((await taggedBackingState(0)).height > 0, 'first tagged backing is visible while sung');
  await evaluate('fixture.setProgress(135000)');
  await until("(() => { const g = fixture.view.player.currentLyricGroups[0]; return g?.bgWrapper?.getBoundingClientRect().height === 0 && getComputedStyle(g.bgLine.getElement()).opacity === '0'; })()");
  assert.deepEqual(await taggedBackingState(0), { opacity: 0, height: 0 },
    'first tagged backing hides at its own end while the following lead plays');
  await evaluate('fixture.setProgress(138500)');
  await until("fixture.view.player.currentLyricGroups[1]?.bgWrapper?.getBoundingClientRect().height > 0");
  assert.ok((await taggedBackingState(1)).height > 0, 'second tagged backing is visible while sung');
  await evaluate('fixture.setProgress(139800)');
  await until("(() => { const g = fixture.view.player.currentLyricGroups[1]; return g?.bgWrapper?.getBoundingClientRect().height === 0 && getComputedStyle(g.bgLine.getElement()).opacity === '0'; })()");
  assert.deepEqual(await taggedBackingState(1), { opacity: 0, height: 0 },
    'second tagged backing hides at its own end while the following lead plays');
  for (const first of [true, false]) {
    await evaluate(`fixture.setProgress(800); fixture.view.setLyrics(fixture.bracketFixture(${first}))`);
    await until("document.querySelector('.FmKaba_lyricBgLine')?.classList.contains('FmKaba_active') === true");
    const placement = await evaluate("(() => { const bg = document.querySelector('.FmKaba_lyricBgLine'); const group = bg.closest('.FmKaba_lyricLineWrapper'); return { text: bg.textContent, top: group.firstElementChild.contains(bg), active: bg.classList.contains('FmKaba_active') }; })()");
    assert.equal(placement.text, 'How long?');
    assert.equal(placement.top, first, 'backing position follows bracket order');
    assert.equal(placement.active, true, 'backing appears with lead group');
    const placementShot = await command('Page.captureScreenshot', { format: 'png' });
    await writeFile(resolve(out, `lyrics-line-background-${first ? 'above' : 'below'}.png`), Buffer.from(placementShot.data, 'base64'));
    await evaluate('fixture.setProgress(3100)');
    await wait(500);
    assert.equal(await evaluate("document.querySelector('.FmKaba_lyricBgLine').classList.contains('FmKaba_active')"), true,
      'line-synced backing remains visible through its parent line');
    await evaluate('fixture.setProgress(5500)');
    await until("getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity === '0'");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.FmKaba_lyricBgLine')).opacity"), '0',
      'line-synced backing fades when its parent line ends');
  }
  await evaluate('fixture.setProgress(3000); fixture.view.setLyrics(fixture.sunflowerFixture())');
  await until("document.querySelector('.FmKaba_lyricBgLine')?.classList.contains('FmKaba_active') === true && document.querySelectorAll('.FmKaba_lyricBgLine .FmKaba_lyricMainLine > span').length > 0");
  assert.equal(await evaluate("document.querySelector('.FmKaba_lyricBgLine .FmKaba_lyricMainLine').textContent"), 'Yeah, yeah');
  assert.equal(await evaluate("document.querySelector('.FmKaba_lyricBgLine').classList.contains('FmKaba_active')"), true);
  assert.equal(await evaluate("document.querySelectorAll('.FmKaba_lyricBgLine .FmKaba_lyricMainLine > span').length > 0"), true);
  const sunflowerShot = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(resolve(out, 'lyrics-word-background-sunflower.png'), Buffer.from(sunflowerShot.data, 'base64'));
  await evaluate('fixture.setProgress(14500); fixture.view.setLyrics(fixture.standaloneBackingFixture())');
  await until("(() => { const line = [...document.querySelectorAll('.FmKaba_lyricBgLine')].find(el => el.textContent?.includes('Backing one')); return line && Number(getComputedStyle(line).opacity) === 0.4; })()");
  const separateRows = await evaluate("fixture.view.player.currentLyricGroups.map(group => ({ lead: group.mainLine.getLine().words.map(word => word.word).join(''), backing: group.bgLine?.getLine().words.map(word => word.word).join('') ?? null, leadEnd: group.mainLine.getLine().words.at(-1).endTime, backingStart: group.bgLine?.getLine().words[0].startTime ?? null, backingEnd: group.bgLine?.getLine().words.at(-1).endTime ?? null }))");
  assert.equal(separateRows.length, 3, 'standalone vocals share their preceding lyric groups');
  assert.deepEqual(separateRows.map(row => row.backing), ['Backing one', 'Backing two', null]);
  assert.equal(separateRows[0].leadEnd, 16311);
  assert.equal(separateRows[0].backingStart, 16564);
  assert.equal(separateRows[1].backingEnd, 79276);
  const standaloneState = () => evaluate("(() => { const line = [...document.querySelectorAll('.FmKaba_lyricBgLine')].find(el => el.textContent?.includes('Backing one')); return line ? { active: line.classList.contains('FmKaba_active'), opacity: Number(getComputedStyle(line).opacity), font: parseFloat(getComputedStyle(line).fontSize), mask: line.querySelector('.FmKaba_lyricMainLine > span')?.style.maskPosition ?? '' } : null; })()");
  const beforeBacking = await standaloneState();
  assert.equal(beforeBacking?.active, true, 'background row appears with the lead without a blank slot');
  assert.equal(beforeBacking?.opacity, .4);
  await evaluate('fixture.setProgress(17100)');
  await until("(() => { const line = [...document.querySelectorAll('.FmKaba_lyricBgLine')].find(el => el.textContent?.includes('Backing one')); return line && Number(getComputedStyle(line).opacity) === 0.75; })()");
  const duringBacking = await standaloneState();
  assert.equal(duringBacking?.active, true);
  assert.equal(duringBacking?.opacity, .75, 'background vocal brightens during its own timed phrase');
  assert.ok(duringBacking.font < 58, 'standalone vocal uses smaller type');
  const standaloneShot = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(resolve(out, 'lyrics-standalone-background.png'), Buffer.from(standaloneShot.data, 'base64'));
  await evaluate('fixture.setProgress(19100)');
  await until("(() => { const line = [...document.querySelectorAll('.FmKaba_lyricBgLine')].find(el => el.textContent?.includes('Backing one')); return line && Number(getComputedStyle(line).opacity) === 0; })()");
  assert.equal((await standaloneState())?.opacity, 0, 'standalone vocal fades after its own end');
  await evaluate('fixture.setProgress(17000)');
  await until("(() => { const line = [...document.querySelectorAll('.FmKaba_lyricBgLine')].find(el => el.textContent?.includes('Backing one')); return line && Number(getComputedStyle(line).opacity) === 0.75; })()");
  assert.equal((await standaloneState())?.opacity, .75, 'seek back restores standalone vocal');
  await evaluate('fixture.setProgress(79100)');
  await until("fixture.view.player.currentLyricGroups[1]?.isActive === true && fixture.view.player.currentLyricGroups[1]?.bgWrapper?.getBoundingClientRect().height > 10 && getComputedStyle(fixture.view.player.currentLyricGroups[1].bgWrapper).position === 'relative'");
  const overlappingRows = await evaluate("fixture.view.player.currentLyricGroups.slice(1, 3).map(group => ({ active: group.isActive, start: group.mainLine.getLine().startTime, end: group.mainLine.getLine().endTime }))");
  assert.equal(overlappingRows[0].active, true, 'backing stays active through its supplied end');
  assert.equal(overlappingRows[0].end, 79276);
  assert.equal(overlappingRows[1].start, 78959);
  const backingLayout = () => evaluate("(() => { const group = fixture.view.player.currentLyricGroups[1]; return { height: group.element.getBoundingClientRect().height, wrapperHeight: group.bgWrapper.getBoundingClientRect().height, position: getComputedStyle(group.bgWrapper).position }; })()");
  const beforeBackingEnd = await backingLayout();
  assert.ok(beforeBackingEnd.wrapperHeight > 10, 'the active backing row occupies space');
  const overlapShot = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(resolve(out, 'lyrics-standalone-background-overlap.png'), Buffer.from(overlapShot.data, 'base64'));
  const collapsingBacking = await sampleFrames('fixture.setProgress(79500)',
    "(() => { const group = fixture.view.player.currentLyricGroups[1]; return { height: group.element.getBoundingClientRect().height, wrapperHeight: group.bgWrapper.getBoundingClientRect().height }; })()", 800);
  assert.ok(collapsingBacking.some(layout => layout.height < beforeBackingEnd.height && layout.wrapperHeight > 0),
    `backing row eases out instead of snapping shut: ${JSON.stringify({ beforeBackingEnd, collapsingBacking })}`);
  await until("fixture.view.player.currentLyricGroups[1].bgWrapper.getBoundingClientRect().height === 0 && getComputedStyle(fixture.view.player.currentLyricGroups[1].bgLine.getElement()).opacity === '0'");
  const afterOverlap = await evaluate("fixture.view.player.currentLyricGroups.slice(1, 3).map(group => ({ active: group.isActive, start: group.mainLine.getLine().startTime, end: group.mainLine.getLine().endTime }))");
  assert.equal(await evaluate("getComputedStyle(fixture.view.player.currentLyricGroups[1].bgLine.getElement()).opacity"), '0',
    `backing fades after its own end while the next lead continues: ${JSON.stringify(afterOverlap)}`);
  const afterBackingEnd = await backingLayout();
  assert.equal(afterBackingEnd.wrapperHeight, 0, 'finished backing no longer occupies lyric group height');
  assert.ok(afterBackingEnd.height < beforeBackingEnd.height - 10,
    `the lyric group contracts at the backing end: ${JSON.stringify({ beforeBackingEnd, afterBackingEnd })}`);
  await evaluate('fixture.setProgress(79100)');
  await until(`fixture.view.player.currentLyricGroups[1].element.getBoundingClientRect().height > ${afterBackingEnd.height} + 10 && getComputedStyle(fixture.view.player.currentLyricGroups[1].bgWrapper).position === 'relative'`);
  const restoredBacking = await backingLayout();
  assert.equal(restoredBacking.position, 'relative', 'seeking backward restores backing layout');
  assert.ok(restoredBacking.height > afterBackingEnd.height + 10);
  await evaluate('fixture.setProgress(1700); fixture.view.setLyrics(fixture.forwardBackingFixture())');
  await until("fixture.view.player.currentLyricGroups[1]?.bgLine?.getElement().classList.contains('FmKaba_active') === true");
  const forwardPlacement = await evaluate("(() => { const groups = fixture.view.player.currentLyricGroups; const next = groups[1]; return { count: groups.length, backing: next.bgLine?.getLine().words[0].word, top: next.element.firstElementChild.contains(next.bgLine.getElement()), active: next.bgLine.getElement().classList.contains('FmKaba_active') }; })()");
  assert.deepEqual(forwardPlacement, { count: 2, backing: 'Come closer tonight', top: true, active: true },
    'a stronger following-line word match places backing above that line');
  await evaluate('fixture.setProgress(49000); fixture.view.setLyrics(fixture.rockabyeShapeFixture())');
  await until("getComputedStyle(fixture.view.player.currentLyricGroups[1]?.bgLine?.getElement()).opacity === '0.75'");
  const rockabyeState = () => evaluate("(() => { const group = fixture.view.player.currentLyricGroups[1]; return { opacity: getComputedStyle(group.bgLine.getElement()).opacity, wrapperHeight: group.bgWrapper.getBoundingClientRect().height }; })()");
  assert.equal((await rockabyeState()).opacity, '0.75', 'line-timed bracket backing brightens with its lead');
  for (let time = 49100; time <= 52000; time += 100) {
    await evaluate(`fixture.setProgress(${time})`);
    await wait(30);
  }
  await until("Number(getComputedStyle(fixture.view.player.currentLyricGroups[1].bgLine.getElement()).opacity) < 0.01 && fixture.view.player.currentLyricGroups[1].bgWrapper.getBoundingClientRect().height === 0");
  const rockabyeFinished = await rockabyeState();
  assert.ok(Number(rockabyeFinished.opacity) < .01 && rockabyeFinished.wrapperHeight === 0,
    'line-timed bracket backing is gone before the following lead finishes');
  await evaluate('fixture.setPlaying(true); fixture.setProgress(167000); fixture.view.setLyrics(fixture.pausedBackingFixture())');
  await until("fixture.view.player.currentLyricGroups.slice(0, 2).every(g => g.bgWrapper && getComputedStyle(g.bgWrapper).position === 'absolute')");
  const pausedBackingState = () => evaluate("fixture.view.player.currentLyricGroups.slice(0, 2).map(group => ({ active: group.isActive, bgActive: group.bgWrapper?.classList.contains('FmKaba_bgWrapperActive'), height: group.element.getBoundingClientRect().height, wrapperHeight: group.bgWrapper?.getBoundingClientRect().height, wrapperPosition: group.bgWrapper ? getComputedStyle(group.bgWrapper).position : null, bgOpacity: group.bgLine ? getComputedStyle(group.bgLine.getElement()).opacity : null }))");
  const playingBacking = await pausedBackingState();
  assert.deepEqual(playingBacking.map(row => row.wrapperPosition), ['absolute', 'absolute'],
    'inactive backing rows do not occupy lyric layout while playing');
  await evaluate('fixture.setPlaying(false)');
  await wait(550);
  const pausedBacking = await pausedBackingState();
  assert.deepEqual(pausedBacking.map(row => row.wrapperPosition), ['absolute', 'absolute'],
    'pause keeps inactive backing rows outside lyric layout');
  assert.ok(pausedBacking.every((row, index) => Math.abs(row.height - playingBacking[index].height) < 2),
    `pause changed lyric spacing: ${JSON.stringify({ playingBacking, pausedBacking })}`);
  await evaluate('fixture.setPlaying(true)');
  await wait(550);
  const resumedBacking = await pausedBackingState();
  assert.ok(resumedBacking.every((row, index) => Math.abs(row.height - playingBacking[index].height) < 2),
    'resume preserves the same lyric spacing');
  await evaluate('fixture.setProgress(159000)');
  await until("fixture.view.player.currentLyricGroups[0]?.bgWrapper?.classList.contains('FmKaba_bgWrapperActive') === true && getComputedStyle(fixture.view.player.currentLyricGroups[0].bgWrapper).position === 'relative'");
  const currentBacking = (await pausedBackingState())[0];
  assert.equal(currentBacking.bgActive, true, 'current backing stays in its lyric group');
  assert.equal(currentBacking.wrapperPosition, 'relative');
  await evaluate('fixture.setPlaying(false)');
  await wait(550);
  const pausedCurrentBacking = (await pausedBackingState())[0];
  assert.equal(pausedCurrentBacking.wrapperPosition, 'relative', 'pausing keeps the current vocal in place');
  assert.ok(Math.abs(pausedCurrentBacking.height - currentBacking.height) < 2);
  await evaluate('fixture.setPlaying(true)');
  await evaluate("fixture.view.setLyrics(fixture.fixture()); fixture.setProgress(12500)");
  await until("document.querySelectorAll('.FmKaba_lyricLineWrapper:not(.FmKaba_bottomLineWrapper)').length > 0");
  await evaluate("document.querySelector('.FmKaba_lyricLineWrapper:not(.FmKaba_bottomLineWrapper)').click()");
  assert.equal(await evaluate('fixture.seeks.at(-1)'), 0, 'line click seeks');
  await evaluate("document.querySelector('.ll-player').dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown',bubbles:true}))");
  assert.equal(await evaluate('fixture.seeks.at(-1)'), 4000, 'keyboard seeks');
  // Spotify reports the old position for a moment after a seek. A line seek out of an intro must
  // not jump back to it, and the intro dots must not be left on screen.
  await evaluate(`fixture.view.setLyrics({ source: 'synthetic browser fixture', instrumental: false,
    lines: Array.from({ length: 8 }, (_, i) => ({ text: 'Line number ' + i, timing: 'line', startMs: 10000 + i * 3000,
      endMs: 12800 + i * 3000, agent: null, segments: [{ text: 'Line number ' + i, startMs: null, endMs: null, role: null }] })) });
    fixture.setPlaying(true); fixture.setAutoAdvance(true); fixture.setProgress(2000)`);
  await until("fixture.view.player.interludeDots.phase === 'performing' && getComputedStyle(fixture.view.player.interludeDots.getElement()).opacity > 0.5", 100);
  const staleSeek = await evaluate(`(async () => {
    const player = fixture.view.player, times = [], setTime = player.setCurrentTime.bind(player);
    player.setCurrentTime = (time, seek) => { times.push(time); return setTime(time, seek); };
    fixture.setSeekLag(200);
    document.querySelector('.ll-player').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await new Promise(r => setTimeout(r, 1500));
    fixture.setSeekLag(0);
    player.setCurrentTime = setTime;
    const dots = player.interludeDots;
    return { target: fixture.seeks.at(-1), times, phase: dots.phase, opacity: Number(getComputedStyle(dots.getElement()).opacity) };
  })()`);
  assert.equal(staleSeek.target, 10000, 'keyboard seek leaves the intro');
  assert.ok(staleSeek.times.every(time => time >= 9000), `line seek does not jump back to the old position: ${staleSeek.times.slice(0, 6)}`);
  assert.ok(staleSeek.phase === 'idle' && staleSeek.opacity === 0, `intro dots are hidden after the seek: ${staleSeek.phase} ${staleSeek.opacity}`);
  // A seek to the next line, under a second away, must not count as landed while Spotify still reports the old spot.
  const shortSeek = await evaluate(`(async () => {
    fixture.setProgress(12500);
    await new Promise(r => setTimeout(r, 100));
    const player = fixture.view.player, times = [], setTime = player.setCurrentTime.bind(player);
    player.setCurrentTime = (time, seek) => { times.push(time); return setTime(time, seek); };
    fixture.setSeekLag(300);
    document.querySelector('.ll-player').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await new Promise(r => setTimeout(r, 600));
    fixture.setSeekLag(0);
    player.setCurrentTime = setTime;
    return { target: fixture.seeks.at(-1), times };
  })()`);
  assert.equal(shortSeek.target, 13000, 'keyboard seek picks the next line');
  assert.ok(shortSeek.times.every(time => time >= 12950), `short line seek does not jump back: ${shortSeek.times.slice(0, 6)}`);
  // Two quick presses step two lines, even before Spotify reports the first seek.
  const doubleStep = await evaluate(`(async () => {
    fixture.setProgress(10500);
    await new Promise(r => setTimeout(r, 100));
    fixture.setSeekLag(400);
    const key = () => document.querySelector('.ll-player').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    key(); await new Promise(r => setTimeout(r, 50)); key();
    await new Promise(r => setTimeout(r, 600));
    fixture.setSeekLag(0);
    return fixture.seeks.slice(-2);
  })()`);
  assert.deepEqual(doubleStep, [13000, 16000], `two quick Down presses step two lines: ${doubleStep}`);
  // An old position landing just before the intro ends restarts the dots mid-fade with no time left;
  // AMLL then marks them idle without hiding them.
  await evaluate('fixture.setProgress(2000)');
  await until("fixture.view.player.interludeDots.phase === 'performing' && getComputedStyle(fixture.view.player.interludeDots.getElement()).opacity > 0.5", 100);
  await evaluate('fixture.setProgress(16100)');
  await wait(60);
  await evaluate('fixture.setProgress(9700)');
  await wait(80);
  await evaluate('fixture.setProgress(16300)');
  await wait(1000);
  const lateDots = await evaluate("(() => { const dots = fixture.view.player.interludeDots; return { phase: dots.phase, opacity: Number(getComputedStyle(dots.getElement()).opacity) }; })()");
  assert.ok(lateDots.phase === 'idle' && lateDots.opacity === 0, `intro dots hide after a late old position: ${lateDots.phase} ${lateDots.opacity}`);
  await evaluate('fixture.setAutoAdvance(false)');
  await evaluate("fixture.view.setLyrics(fixture.fixture('none'))");
  assert.equal(await evaluate("document.querySelectorAll('.ll-plain-lyrics > p').length"), 8);
  await evaluate(`document.querySelector('.ll-plain-lyrics > p').dataset.creditFixture = 'plain';
    fixture.view.setSongwriters(['<img src=x onerror=alert(1)>'])`);
  assert.equal(await evaluate("document.querySelector('.ll-plain-lyrics .ll-credits-writers').textContent"),
    '<img src=x onerror=alert(1)>', 'writer names render safely as text');
  assert.equal(await evaluate("document.querySelector('.ll-credits img')"), null);
  assert.equal(await evaluate("document.querySelector('.ll-plain-lyrics > p').dataset.creditFixture"), 'plain',
    'writer update preserves plain lyric elements');
  assert.equal(await evaluate("document.querySelector('.ll-player').hidden"), true);
  assert.equal(await evaluate("getComputedStyle(document.getElementById('liquid-lyrics-overlay'), '::after').backgroundColor"),
    'rgba(0, 0, 0, 0.65)', 'plain lyric contrast is preserved');
  await evaluate(`(() => { const result = fixture.fixture('none'); result.romanization = 'apple';
    result.lines = result.lines.map(line => ({ ...line, roman: 'roman ' + line.text }));
    fixture.view.setLyrics(result); })()`);
  assert.equal(await evaluate(`(() => { const lines = [...document.querySelectorAll('.ll-plain-lyrics > p')];
    return lines.length === 8 && lines.every(p => p.querySelector('.ll-plain-sub')?.textContent === 'roman ' + p.firstChild.textContent); })()`),
    true, 'plain lyrics show romanization under each original line');
  await evaluate('fixture.view.setLyrics(null)');
  assert.equal(await evaluate("document.querySelector('.ll-credits')"), null, 'no stale credits after clearing lyrics');
  const noLyricsCheck = await evaluate(`(() => {
    const status = document.querySelector('.ll-status-msg');
    const player = document.querySelector('.ll-player');
    const sRect = status.getBoundingClientRect();
    const pRect = player.getBoundingClientRect();
    const sStyle = getComputedStyle(status);
    const pStyle = getComputedStyle(player);
    return {
      text: status.textContent,
      cxDelta: Math.abs((sRect.left + sRect.right) / 2 - (pRect.left + pRect.right) / 2),
      cyDelta: Math.abs((sRect.top + sRect.bottom) / 2 - (pRect.top + pRect.bottom) / 2),
      widthDelta: Math.abs(sRect.width - pRect.width),
      statusWeight: sStyle.fontWeight,
      playerWeight: pStyle.fontWeight,
      statusSize: sStyle.fontSize,
      playerSize: pStyle.fontSize,
    };
  })()`);
  assert.ok([
    "Just vibe. We'll bring the lyrics back next track.",
    "You're gonna have to guess this one... if it even has one.",
    "No lyrics for this one, just listen.",
    "Make up your own words. Nobody's judging.",
    "Too mysterious to have written lyrics.",
    "Checked everywhere. Still nothing.",
    "Just nod along like you know every word.",
    "The lyrics are out to lunch.",
    "Lost the words somewhere. Keep the tune.",
    "Freestyle it. We won't tell.",
  ].includes(noLyricsCheck.text), `unexpected no-lyrics message: ${noLyricsCheck.text}`);
  assert.ok(noLyricsCheck.cxDelta < 0.5 && noLyricsCheck.cyDelta < 0.5 && noLyricsCheck.widthDelta < 0.5,
    `status box must align mathematically with lyric player: ${JSON.stringify(noLyricsCheck)}`);
  assert.equal(noLyricsCheck.statusWeight, noLyricsCheck.playerWeight, 'no-lyrics font weight matches lyrics');
  assert.equal(noLyricsCheck.statusSize, noLyricsCheck.playerSize, 'no-lyrics font size matches lyrics');
  await evaluate("fixture.view.setLyrics({source:'test',instrumental:true,lines:[]})");
  const instrumentalText = await evaluate("document.querySelector('.ll-status-msg').textContent");
  assert.ok([
    "Words would only ruin the masterpiece.",
    "All rhythm, zero reading required.",
    "Congratulations, you get a break from singing!",
    "Humming instructions not included.",
    "No words needed. The music's doing the talking.",
    "Air guitar, air drums, whatever you've got.",
    "This one speaks in chords.",
    "The singer took the day off. The band didn't.",
    "Go ahead, conduct the invisible orchestra.",
  ].includes(instrumentalText), `unexpected instrumental message: ${instrumentalText}`);
  await evaluate('fixture.view.unmount()');
  assert.equal(await evaluate("document.querySelector('#original').style.display"), 'flex');
  assert.equal(await evaluate("document.querySelector('#liquid-lyrics-overlay') === null"), true);
  await evaluate('fixture.view.mount(); fixture.view.setLyrics(fixture.fixture())');
  await wait(200);
  for (const [setup, label] of [
    [`const field=document.createElement('input');field.className='escape-probe';document.body.append(field);field.focus();
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`, 'search field outside lyrics'],
    [`const menu=document.createElement('ul');menu.className='escape-probe';menu.setAttribute('role','menu');menu.append(document.createElement('li'));
      document.body.append(menu);menu.firstChild.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`, 'Spotify context menu'],
    [`document.addEventListener('keydown',event=>event.preventDefault(),{once:true});
      document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`, 'Escape already handled'],
    [`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,isComposing:true}))`, 'IME composition'],
  ]) {
    await evaluate(setup);
    assert.equal(await evaluate('fixture.view.getIsVisible()'), true, `Escape from ${label} keeps lyrics open`);
  }
  await evaluate("document.querySelectorAll('.escape-probe').forEach(element => element.remove())");
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
  assert.equal(await evaluate('fixture.view.getIsVisible()'), false);
  await evaluate("document.querySelector('.Root__main-view').className = 'missing'; document.querySelector('main').className = ''; fixture.view.mount(); fixture.view.unmount(); document.querySelector('main').className = 'main-view-container'; document.querySelector('.missing').className = 'Root__main-view'");
  await wait(200);
  assert.equal(await evaluate("document.querySelector('#liquid-lyrics-overlay') === null"), true, 'pending mount cancelled');
  for (const height of [500, 900]) {
    await evaluate(`fixture.resize(${height}); fixture.view.mount(); fixture.view.setLyrics(fixture.fixture()); fixture.setProgress(28500)`);
    await until("(() => { const r = fixture.measure(); const last = r.lines.at(-1)?.rect; return last && last.top >= r.player.top && last.bottom <= r.player.bottom; })()");
    const report = await evaluate('fixture.measure()');
    const last = report.lines.at(-1).rect;
    assert.ok(last.top >= report.player.top && last.bottom <= report.player.bottom, 'last line fully visible');
    await evaluate('fixture.setProgress(0)');
    await until("(() => { const r = fixture.measure(); return r.lines[0] && r.lines[0].rect.top >= r.player.top; })()");
    const firstReport = await evaluate('fixture.measure()');
    assert.ok(firstReport.lines[0].rect.top >= firstReport.player.top, 'first line visible');
  }
  await command('Emulation.setEmulatedMedia', { features: [{name:'prefers-reduced-motion', value:'reduce'}] });
  const lineFilters = () => evaluate("[...document.querySelectorAll('.FmKaba_lyricLineWrapper')].map(el => getComputedStyle(el).filter)");
  let filters = await lineFilters();
  // Existing blur fades out through AMLL's 0.4s filter transition, which a slow runner stretches past any fixed wait.
  for (let tries = 0; tries < 60 && !filters.every(filter => filter === 'none'); tries++) {
    await wait(50);
    filters = await lineFilters();
  }
  assert.ok(filters.every(filter => filter === 'none'), `reduced motion has no blur: ${filters}`);
  assert.equal(await evaluate("getComputedStyle(document.querySelector('[data-bottom-line=true]')).transitionDuration"),
    '0s', 'reduced motion disables the credits transition');
  await command('Emulation.setEmulatedMedia', { features: [] });
  await evaluate("fixture.view.setLyrics(fixture.fixture('word')); fixture.setProgress(12500); fixture.setPlaying(true)");
  await until("!!document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)')");
  const lineWidth = () => evaluate("document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)').getBoundingClientRect().width");
  const playingWidth = await lineWidth();
  await evaluate('fixture.setPlaying(false)');
  await wait(700);
  const pausedWidth = await lineWidth();
  await evaluate('fixture.setPlaying(true)');
  await wait(700);
  const resumedWidth = await lineWidth();
  assert.ok(Math.abs(playingWidth - pausedWidth) < 1 && Math.abs(playingWidth - resumedWidth) < 1,
    `pause/resume changed lyric width: ${playingWidth}, ${pausedWidth}, ${resumedWidth}`);
  await evaluate(`(() => {
    const result = fixture.fixture();
    result.lines.at(-1).endMs = 120000;
    result.songwriters = ['Synthetic Writer'];
    fixture.view.setLyrics(result);
    fixture.setProgress(60000);
    fixture.setPlaying(false);
  })()`);
  await until("(() => { const b = document.querySelector('[data-bottom-line=\"true\"]')?.parentElement ?? document.querySelector('[data-bottom-line=\"true\"]'); const f = b ? getComputedStyle(b).filter : ''; return !![...document.querySelectorAll('.FmKaba_lyricLineWrapper')].at(-1)?.querySelector('.FmKaba_active') && (f === 'blur(0px)' || f === 'none'); })()");
  const longFinal = await evaluate(`(() => {
    const bottom = document.querySelector('[data-bottom-line="true"]')?.parentElement ?? document.querySelector('[data-bottom-line="true"]');
    const content = document.querySelector('[data-bottom-line="true"]');
    const wrappers = [...document.querySelectorAll('.FmKaba_lyricLineWrapper')];
    return { focused: (bottom?.dataset?.focused ?? content?.dataset?.focused) === 'true', filter: bottom ? getComputedStyle(bottom).filter : '',
      lastActive: !!wrappers.at(-1)?.querySelector('.FmKaba_active'),
      previousBlurred: wrappers.slice(0, -1).some(wrapper => getComputedStyle(wrapper).filter !== 'none') };
  })()`);
  assert.equal(longFinal.focused, false, 'supplied final lyric end is preserved');
  assert.equal(longFinal.lastActive, true, 'long final lyric remains active');
  assert.equal(longFinal.filter, 'blur(0px)', 'credits remain readable below an active final lyric');
  assert.equal(longFinal.previousBlurred, true, 'credit fix preserves lyric blur');
  const beforeLyricEndShade = await evaluate("getComputedStyle(document.getElementById('liquid-lyrics-overlay'), '::after').backgroundColor");
  assert.equal(beforeLyricEndShade, 'rgba(0, 0, 0, 0.16)', 'active final lyric uses normal background shade');
  await evaluate('fixture.setProgress(121000)');
  await until("(document.querySelector('.FmKaba_bottomLineWrapper')?.dataset.focused ?? document.querySelector('[data-bottom-line=true]').dataset.focused) === 'true'");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.FmKaba_bottomLineWrapper') ?? document.querySelector('[data-bottom-line=true]')).filter"), 'blur(0px)',
    'credits stay clear when playback crosses the final lyric end');
  assert.equal(await evaluate("document.querySelector('.FmKaba_bottomLineWrapper')?.dataset.focused ?? document.querySelector('[data-bottom-line=true]').dataset.focused"), 'true',
    'credits become focused after the final lyric');
  assert.equal(await evaluate("getComputedStyle(document.getElementById('liquid-lyrics-overlay'), '::after').backgroundColor"),
    beforeLyricEndShade, 'credits focus does not darken the background');
  const creditBlur = async () => {
    const filter = await evaluate("getComputedStyle(document.querySelector('.FmKaba_bottomLineWrapper') ?? document.querySelector('[data-bottom-line=true]')).filter");
    return filter === 'none' ? 0 : parseFloat(filter.slice(5));
  };
  const creditBlurInPage = "(() => { const filter = getComputedStyle(document.querySelector('.FmKaba_bottomLineWrapper') ?? document.querySelector('[data-bottom-line=true]')).filter; return filter === 'none' ? 0 : parseFloat(filter.slice(5)); })()";
  // The reference must be the settled blur; a reading taken mid-transition makes every later intermediate frame look too large.
  const beforeFinalBlur = (await sampleFrames('fixture.setProgress(24000)', creditBlurInPage, 1200)).at(-1);
  assert.equal(await evaluate("getComputedStyle(document.getElementById('liquid-lyrics-overlay'), '::after').backgroundColor"),
    beforeLyricEndShade, 'seeking before the final lyric keeps the background shade');
  assert.ok(beforeFinalBlur > 0, 'credits remain blurred before the final lyric');
  const clearing = await sampleFrames('fixture.setProgress(28000)', creditBlurInPage, 900);
  assert.ok(clearing.some(blur => blur > 0 && blur < beforeFinalBlur), `credits blur eases into clarity: ${clearing}`);
  await until("(getComputedStyle(document.querySelector('.FmKaba_bottomLineWrapper') ?? document.querySelector('[data-bottom-line=true]')).filter) === 'blur(0px)' || (getComputedStyle(document.querySelector('.FmKaba_bottomLineWrapper') ?? document.querySelector('[data-bottom-line=true]')).filter) === 'none'");
  assert.equal(await creditBlur(), 0, 'credits settle clear during the final lyric');
  const reblurring = await sampleFrames('fixture.setProgress(24000)', creditBlurInPage, 900);
  assert.ok(reblurring.some(blur => blur > 0 && blur < beforeFinalBlur), `credits blur eases back when seeking earlier: ${reblurring}`);
  assert.ok(reblurring.at(-1) > 0, 'credit blur returns before the final lyric');
  await evaluate(`(() => {
    const data = fixture.fixture(); data.lines.at(-1).endMs = 120000;
    data.songwriters = ['Synthetic Writer'];
    fixture.setPlaying(true); fixture.setProgress(60000); fixture.view.setLyrics(data);
  })()`);
  await settleLayout();
  const stopMovement = await evaluate(`(async () => {
    const player = fixture.view.player;
    const groups = [player.currentLyricGroups[0], player.currentLyricGroups.at(-2)];
    const initial = groups.map(group => group.posY.getCurrentPosition());
    let maxMovement = 0;
    for (let frame = 0; frame < 45; frame++) {
      player.getElement().dispatchEvent(new WheelEvent('wheel', {deltaY:10000, bubbles:true, cancelable:true}));
      player.update(16);
      await new Promise(requestAnimationFrame);
      groups.forEach((group, index) => {
        maxMovement = Math.max(maxMovement, Math.abs(group.posY.getCurrentPosition() - initial[index]));
      });
    }
    return maxMovement;
  })()`);
  assert.ok(stopMovement < 1, `wheel input at the stop does not make earlier lyrics wobble: ${stopMovement}px`);
  await evaluate('fixture.setPlaying(false)');
  const endLayout = () => evaluate(`(() => {
    const player = document.querySelector('.ll-player').getBoundingClientRect();
    const footer = document.querySelector('.ll-player .ll-credits').getBoundingClientRect();
    const last = fixture.view.player.currentLyricGroups.at(-1).element.getBoundingClientRect();
    const firstLine = document.querySelector('.ll-player .FmKaba_lyricLine').getBoundingClientRect();
    return {
      bottom: footer.bottom - player.top,
      height: player.height,
      lastTop: last.top - player.top,
      footerLeft: footer.left,
      lineLeft: firstLine.left
    };
  })()`);
  for (const [width, height] of [[1100, 900], [700, 500], [400, 800]]) {
    await command('Emulation.setDeviceMetricsOverride', { width: width + 48, height: height + 64, deviceScaleFactor: 1, mobile: false });
    await evaluate(`(() => { fixture.resize(${height}); fixture.setPlaying(false); fixture.setProgress(28500);
      const data = fixture.fixture(); data.songwriters = ['Synthetic Writer One', 'Synthetic Writer Two'];
      fixture.view.setLyrics(data); })()`);
    await settleLayout();
    const lastLine = await endLayout();
    await until(`(() => { const s = getComputedStyle(document.querySelector('.ll-player [data-bottom-line="true"]')); return parseFloat(s.opacity) === 1 && (s.filter === 'none' || s.filter === 'blur(0px)'); })()`);
    const lastLineState = await evaluate(`(() => {
      const bottomLine = document.querySelector('.ll-player [data-bottom-line="true"]');
      const s = getComputedStyle(bottomLine);
      return {
        readable: bottomLine.classList.contains('ll-credits-readable'),
        opacity: parseFloat(s.opacity),
        filter: s.filter
      };
    })()`);
    assert.equal(lastLineState.readable, true, 'credits are readable during last line');
    assert.equal(lastLineState.opacity, 1, 'credits have 100% opacity on last line');
    assert.ok(lastLineState.filter === 'none' || lastLineState.filter === 'blur(0px)', 'credits are unblurred on last line');
    await evaluate('fixture.setProgress(33000)');
    await settleLayout();
    const finished = await endLayout();
    await until(`(() => { const s = getComputedStyle(document.querySelector('.ll-player [data-bottom-line="true"]')); return parseFloat(s.opacity) === 1 && (s.filter === 'none' || s.filter === 'blur(0px)'); })()`);
    const finishedState = await evaluate(`(() => {
      const bottomLine = document.querySelector('.ll-player [data-bottom-line="true"]');
      const s = getComputedStyle(bottomLine);
      return {
        opacity: parseFloat(s.opacity),
        filter: s.filter
      };
    })()`);
    assert.equal(finishedState.opacity, 1, 'credits have 100% opacity after track ends');
    assert.ok(finishedState.filter === 'none' || finishedState.filter === 'blur(0px)', 'credits are unblurred after track ends');
    assert.ok(Math.abs(finished.bottom - finished.height * .7) < 2, `end credits stop at 70%: ${JSON.stringify(finished)}`);
    assert.ok(Math.abs(finished.footerLeft - finished.lineLeft) < 1, `credits align horizontally with lyrics: footerLeft ${finished.footerLeft} vs lineLeft ${finished.lineLeft}`);
    if (lastLine.bottom <= lastLine.height * .7 + 5) {
      assert.ok(Math.abs(lastLine.bottom - finished.bottom) < 5, 'last line ending does not recenter the footer');
    }
    await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:10000, bubbles:true, cancelable:true}))`);
    await settleLayout();
    const scrolledEnd = await endLayout();
    assert.ok(Math.abs(scrolledEnd.bottom - finished.bottom) < 2, 'wheel cannot scroll credits beyond the end');
    await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:-200, bubbles:true, cancelable:true}))`);
    await settleLayout();
    const scrolledBack = await endLayout();
    assert.ok(scrolledBack.lastTop > scrolledEnd.lastTop + 100, 'wheel still scrolls back to earlier lyrics');
    await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:10000, bubbles:true, cancelable:true}))`);
    await settleLayout();
    assert.ok(Math.abs((await endLayout()).bottom - finished.bottom) < 2, 'scrolling returns to the same end limit');
    await evaluate(`fixture.view.setLyrics(fixture.fixture()); fixture.setProgress(33000)`);
    await settleLayout();
    await evaluate(`fixture.view.setSongwriters(['Synthetic Writer One', 'Synthetic Writer Two', 'Synthetic Writer Three'])`);
    await settleLayout();
    const lateWriters = await endLayout();
    assert.ok(Math.abs(lateWriters.bottom - lateWriters.height * .7) < 2, 'late writer names remeasure the scroll end');
    await evaluate('fixture.setProgress(12500)');
    await settleLayout();
    await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:10000, bubbles:true, cancelable:true}))`);
    await settleLayout();
    const earlyScroll = await endLayout();
    assert.ok(Math.abs(earlyScroll.bottom - earlyScroll.height * .7) < 2, 'manual scroll stops at credits during earlier playback too');
  }
  await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:-200, bubbles:true, cancelable:true}))`);
  await settleLayout();
  await evaluate(`(() => {
    const element = document.querySelector('.ll-player');
    const touch = new Touch({identifier:1, target:element, screenX:200, screenY:600, clientX:200, clientY:600});
    element.dispatchEvent(new TouchEvent('touchstart', {touches:[touch], changedTouches:[touch], bubbles:true, cancelable:true}));
  })()`);
  await wait(100);
  await evaluate(`(() => {
    const element = document.querySelector('.ll-player');
    const touch = new Touch({identifier:1, target:element, screenX:200, screenY:0, clientX:200, clientY:0});
    element.dispatchEvent(new TouchEvent('touchmove', {touches:[touch], changedTouches:[touch], bubbles:true, cancelable:true}));
    element.dispatchEvent(new TouchEvent('touchend', {touches:[], changedTouches:[touch], bubbles:true, cancelable:true}));
  })()`);
  await settleLayout();
  const touchEnd = await endLayout();
  assert.ok(Math.abs(touchEnd.bottom - touchEnd.height * .7) < 2, 'touch drag and inertia respect the credit scroll limit');
  await evaluate(`(() => {
    const data = fixture.fixture();
    data.lines.forEach(line => {line.startMs += 8000; line.endMs += 8000;});
    fixture.setPlaying(false); fixture.setProgress(1000); fixture.view.setLyrics(data);
  })()`);
  await settleLayout();
  await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:10000, bubbles:true, cancelable:true}))`);
  await settleLayout();
  const introScroll = await endLayout();
  assert.ok(Math.abs(introScroll.bottom - introScroll.height * .7) < 2, 'intro dots are included in the manual end limit');
  await evaluate(`(() => {
    const data = fixture.fixture(); data.lines[0].endMs = 1000; data.lines[1].startMs = 7000;
    fixture.setProgress(2000); fixture.view.setLyrics(data);
  })()`);
  await settleLayout();
  await evaluate(`document.querySelector('.ll-player').dispatchEvent(new WheelEvent('wheel', {deltaY:10000, bubbles:true, cancelable:true}))`);
  await settleLayout();
  const interludeScroll = await endLayout();
  assert.ok(Math.abs(interludeScroll.bottom - interludeScroll.height * .7) < 2, 'interior dots preserve the manual end limit');
  await evaluate(`(() => {
    const sidebar = document.createElement('div'); sidebar.id = 'artwork-sidebar';
    sidebar.setAttribute('aria-hidden', 'true'); sidebar.style.cssText = 'position:fixed;right:8px;top:40px;width:420px;height:600px;overflow:hidden';
    const panel = document.createElement('aside'); panel.id = 'Desktop_PanelContainer_Id';
    panel.setAttribute('aria-label', 'Now playing view'); panel.style.cssText = 'width:420px;height:600px';
    sidebar.append(panel); document.body.append(sidebar);
    const trigger = document.createElement('button'); trigger.dataset.testid = 'cover-art-button';
    trigger.setAttribute('aria-label', 'Now playing view'); trigger.hidden = true; document.body.append(trigger);
    fixture.artwork();
    window.artworkTestUrl = fixture.view.artworkUrl;
    fixture.view.updateTrack({ name: 'Artwork test track', artists: [{name:'Artist one'}, {name:'Artist two'}], metadata: {image_url:artworkTestUrl} });
  })()`);
  const artworkVisible = () => evaluate("!document.querySelector('.ll-track-panel').hidden");
  const untilArtwork = expected => until(`!document.querySelector('.ll-track-panel').hidden === ${expected}`);
  let previousArtworkSize = null;
  for (const [width, height] of [[400,800], [1119,800], [1120,800], [1500,800], [2200,800],
    [1438,882], [2116,1242], [3398,1962]]) {
    await command('Emulation.setDeviceMetricsOverride', { width: width + 48, height: height + 64, deviceScaleFactor: 1, mobile: false });
    await evaluate(`fixture.resize(${height})`);
    for (const timing of ['line', 'word', 'none']) {
      await evaluate(`fixture.setProgress(12500); fixture.view.setLyrics(fixture.fixture('${timing}'))`);
      await until(timing === 'none' ? "!document.querySelector('.ll-plain-lyrics').hidden" : "document.querySelectorAll('.FmKaba_lyricMainLine').length > 0");
      await wait(150); await untilPanelMeasured(); await untilArtwork(width >= 1120);
      assert.equal(await artworkVisible(), width >= 1120, `${width}px ${timing}: artwork only with enough lyric space`);
      if (width >= 1120) {
        const layout = await evaluate(`(() => {
          const cover = document.querySelector('.ll-track-panel').getBoundingClientRect();
          const stage = document.querySelector('.ll-lyric-stage').getBoundingClientRect();
          return { separated:cover.right < stage.left, lyricWidth:stage.width };
        })()`);
        assert.ok(layout.separated && layout.lyricWidth >= 480, 'artwork leaves a separate readable lyric column');
        const bounds = await evaluate(`(() => {
          const plain = document.querySelector('.ll-plain-lyrics');
          const elements = plain.hidden ? document.querySelectorAll('.FmKaba_lyricMainLine') : plain.querySelectorAll('p');
          const stage = document.querySelector('.ll-lyric-stage').getBoundingClientRect();
          return [...elements].every(element => {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
              const range = document.createRange(); range.selectNodeContents(walker.currentNode);
              if ([...range.getClientRects()].some(rect => rect.width &&
                  (rect.left < stage.left - 1 || rect.right > stage.right + 1))) return false;
            }
            return true;
          });
        })()`);
        assert.equal(bounds, true, `${width}px ${timing}: lyric text stays within the reading column`);
      }
    }
    if (height > 800) {
      const size = await evaluate(`({cover:document.querySelector('.ll-track-cover').getBoundingClientRect().width,
        font:parseFloat(getComputedStyle(document.querySelector('.ll-plain-lyrics')).fontSize)})`);
      if (previousArtworkSize) {
        assert.ok(size.cover > previousArtworkSize.cover && size.font > previousArtworkSize.font,
          'larger views grow both cover and lyric text');
        assert.ok(Math.abs(size.font / size.cover - previousArtworkSize.font / previousArtworkSize.cover) < .01,
          'text-to-cover proportion stays consistent across resolutions');
      }
      previousArtworkSize = size;
    }
  }
  // Use real page zoom here: a DPR-only viewport override cannot catch zoom cancellation.
  await command('Emulation.clearDeviceMetricsOverride');
  await send('Browser.setWindowBounds', { windowId, bounds: { width: 2560, height: 1440 } }).catch(() => {});
  const { targetId: settingsTarget } = await send('Target.createTarget', { url: 'chrome://settings' });
  const { sessionId: settingsSession } = await send('Target.attachToTarget', { targetId: settingsTarget, flatten: true });
  for (let attempt = 0; attempt < 50; attempt++) {
    const api = await send('Runtime.evaluate', { expression: 'typeof chrome.settingsPrivate?.setDefaultZoom', returnByValue: true }, settingsSession);
    if (api.result.value === 'function') break;
    await wait(100);
  }
  const zoomSizes = new Map();
  for (const zoom of [1, 1.2, .8, 1]) {
    const changed = await send('Runtime.evaluate', { expression:
      `new Promise(resolve => chrome.settingsPrivate.setDefaultZoom(${zoom}, resolve))`,
      returnByValue: true, awaitPromise: true }, settingsSession);
    assert.equal(changed.result.value, true, 'isolated browser zoom setting accepted');
    await command('Page.bringToFront');
    await evaluate('fixture.resize(innerHeight - 64)');
    for (const timing of ['line', 'word', 'none']) {
      await evaluate(`fixture.view.setLyrics(fixture.fixture('${timing}'))`);
      await until(timing === 'none' ? "!document.querySelector('.ll-plain-lyrics').hidden" : "document.querySelectorAll('.FmKaba_lyricMainLine').length > 0");
      const zoomLayout = `(() => {
        const panel = document.querySelector('.ll-track-panel');
        const stage = document.querySelector('.ll-lyric-stage').getBoundingClientRect();
        const plain = document.querySelector('.ll-plain-lyrics');
        const elements = plain.hidden ? document.querySelectorAll('.FmKaba_lyricMainLine') : plain.querySelectorAll('p');
        const fits = [...elements].every(element => {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const range = document.createRange(); range.selectNodeContents(walker.currentNode);
            if ([...range.getClientRects()].some(rect => rect.width &&
                (rect.left < stage.left - 1 || rect.right > stage.right + 1))) return false;
          }
          return true;
        });
        return {visible:!panel.hidden, fits, dpr:devicePixelRatio,
          cover:document.querySelector('.ll-track-cover').getBoundingClientRect().width * devicePixelRatio,
          font:parseFloat(getComputedStyle(plain).fontSize) * devicePixelRatio};
      })()`;
      // Zoom changes relayout over several frames on a slow runner; wait until the stage reports readable before measuring.
      await untilPanelMeasured();
      await until(`(() => { const layout = ${zoomLayout}; return layout.visible && layout.fits; })()`);
      const size = await evaluate(zoomLayout);
      assert.ok(Math.abs(size.dpr - zoom) < .01, 'native browser zoom is active');
      assert.ok(size.visible && size.fits, `${zoom}x ${timing}: zoom leaves artwork and lyrics readable`);
      await evaluate(`document.getElementById('artwork-sidebar').setAttribute('aria-hidden','false')`);
      await wait(100);
      const noCoverFont = await fontSizeOf(timing === 'none' ? '.ll-plain-lyrics' : '.FmKaba_lyricMainLine') * await evaluate('devicePixelRatio');
      assert.ok(Math.abs(noCoverFont - size.font) < .02, `${zoom}x ${timing}: default font matches the cover font`);
      await evaluate(`document.getElementById('artwork-sidebar').setAttribute('aria-hidden','true')`);
      await wait(100);
      if (zoomSizes.has(timing)) {
        const baseline = zoomSizes.get(timing);
        if (zoom > 1) assert.ok(size.cover > baseline.cover * 1.1 && size.font > baseline.font * 1.1,
          'zoom in enlarges both cover and font');
        if (zoom < 1) assert.ok(size.cover < baseline.cover * .9 && size.font < baseline.font * .9,
          'zoom out reduces both cover and font');
        if (zoom === 1) assert.ok(Math.abs(size.cover - baseline.cover) < 1 && Math.abs(size.font - baseline.font) < 1,
          'reset zoom restores the original sizes without remount');
      } else zoomSizes.set(timing, size);
    }
  }
  await send('Target.closeTarget', { targetId: settingsTarget });
  const fontLayoutRestore = await evaluate(`(() => {
    const root = document.querySelector('.Root__main-view');
    const sidebar = document.getElementById('artwork-sidebar');
    const styles = {root:root.getAttribute('style'), sidebar:sidebar.getAttribute('style')};
    const grid = document.createElement('div'); grid.id='font-layout-grid';
    grid.style.cssText='display:grid;grid-template-areas:"main-view right-sidebar";grid-template-columns:minmax(0,1fr) 32px;gap:8px';
    root.before(grid); grid.append(root,sidebar);
    root.style.gridArea='main-view'; root.style.minWidth='0';
    sidebar.style.cssText='grid-area:right-sidebar;overflow:hidden';
    return styles;
  })()`);
  for (const [width, height] of [[1438,882], [2116,1242], [3398,1962], [1120,800]]) {
    await command('Emulation.setDeviceMetricsOverride', { width:width+88, height:height+64, deviceScaleFactor:1, mobile:false });
    await evaluate(`fixture.resize(${height})`);
    for (const timing of ['line','word','none']) {
      await evaluate(`document.getElementById('font-layout-grid').style.gridTemplateColumns='minmax(0,1fr) 32px';
        document.getElementById('artwork-sidebar').setAttribute('aria-hidden','true');
        fixture.view.setLyrics(fixture.fixture('${timing}'))`);
      await until(timing === 'none' ? "!document.querySelector('.ll-plain-lyrics').hidden" : "document.querySelectorAll('.FmKaba_lyricMainLine').length > 0");
      await wait(150);
      const readFont = () => fontSizeOf(timing === 'none' ? '.ll-plain-lyrics' : '.FmKaba_lyricMainLine');
      await untilPanelMeasured();
      const referenceFont = await readFont();
      await evaluate(`document.getElementById('font-layout-grid').style.gridTemplateColumns='minmax(0,1fr) 420px';
        document.getElementById('artwork-sidebar').setAttribute('aria-hidden','false')`);
      await wait(100); await untilArtwork(false);
      assert.equal(await artworkVisible(), false, 'NPV opens and hides the artwork');
      await untilPanelMeasured();
      const npvFont = await readFont();
      assert.ok(Math.abs(npvFont - referenceFont) < .02, `${width}px ${timing}: NPV width change preserves font size: ${referenceFont}px -> ${npvFont}px`);
    }
  }
  await evaluate(`(() => {
    const styles=${JSON.stringify(fontLayoutRestore)};
    const root=document.querySelector('.Root__main-view'),sidebar=document.getElementById('artwork-sidebar');
    const grid=document.getElementById('font-layout-grid'); grid.before(root);document.body.append(sidebar);grid.remove();
    if(styles.root === null)root.removeAttribute('style');else root.setAttribute('style',styles.root);
    sidebar.setAttribute('style',styles.sidebar);
  })()`);
  await evaluate('fixture.resize(800)');
  await command('Emulation.setDeviceMetricsOverride', { width: 1548, height: 964, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    const queue = document.createElement('button'); queue.dataset.testid = 'control-button-queue';
    queue.hidden = true; queue.setAttribute('aria-pressed','false'); document.body.append(queue);
    document.getElementById('Desktop_PanelContainer_Id').setAttribute('aria-label','Now playing view');
    document.getElementById('artwork-sidebar').setAttribute('aria-hidden','false');
  })()`);
  await wait(100); await untilArtwork(false);
  assert.equal(await artworkVisible(),false,'visible Now Playing hides artwork before Queue opens');
  await evaluate(`document.querySelector('[data-testid="control-button-queue"]').setAttribute('aria-pressed','true')`);
  await wait(100); await untilArtwork(false);
  assert.equal(await artworkVisible(),false,'open NPV keeps artwork hidden while Queue retains stale NPV label');
  await evaluate(`document.getElementById('Desktop_PanelContainer_Id').setAttribute('aria-label','Queue')`);
  await wait(100); await untilArtwork(false);
  assert.equal(await artworkVisible(),false,'open NPV keeps artwork hidden after Queue content arrives');
  await evaluate(`document.querySelector('[data-testid="control-button-queue"]').remove()`);
  await wait(100); await untilArtwork(false);
  assert.equal(await artworkVisible(),false,'Queue button removal preserves the prior open NPV state');
  for (const [label, hidden, expected] of [['Now playing view','false',false], ['Queue','false',false], ['Now playing view','true',true], ['Queue','false',true], ['','false',false]]) {
    await evaluate(`document.getElementById('Desktop_PanelContainer_Id').setAttribute('aria-label', '${label}'); document.getElementById('artwork-sidebar').setAttribute('aria-hidden', '${hidden}')`);
    await wait(100); await untilArtwork(expected);
    assert.equal(await artworkVisible(), expected, `${label || 'unknown'} sidebar: artwork visibility`);
    const mainMenu = await mainMenuState();
    assert.ok(mainMenu.inPanel === expected && mainMenu.open && mainMenu.inside && mainMenu.onTop &&
      (expected ? mainMenu.above && mainMenu.byTitle : mainMenu.below),
      `${label || 'unknown'} sidebar: main-view menu sits beside the title under the cover, else in the corner: ${JSON.stringify(mainMenu)}`);
  }
  await evaluate(`document.getElementById('artwork-sidebar').setAttribute('aria-hidden','true');
    fixture.view.updateTrack({name:'Second track, same cover', artists:[{name:'New artist'}], metadata:{image_url:artworkTestUrl}})`);
  await wait(100);
  assert.equal(await evaluate("document.querySelector('.ll-track-title').textContent"), 'Second track, same cover');
  assert.equal(await evaluate("document.querySelector('.ll-track-artist').textContent"), 'New artist');
  assert.equal(await evaluate("document.querySelectorAll('.ll-track-cover img').length"), 1, 'reuse decoded cover on same-album track change');
  await evaluate(`fixture.view.updateTrack({name:'LongTitleWithoutSpaces'.repeat(20), artists:[{name:'LongArtistWithoutSpaces'.repeat(15)}], metadata:{image_url:artworkTestUrl}})`);
  await wait(100);
  assert.equal(await evaluate("[...document.querySelectorAll('.ll-track-title,.ll-track-artist')].every(el=>el.scrollWidth <= el.clientWidth + 1)"), true, 'metadata stays within its column');
  await evaluate('fixture.resize(470)'); await wait(100); await untilArtwork(false);
  assert.equal(await artworkVisible(), false, 'short view hides artwork');
  await evaluate('fixture.resize(800); fixture.view.unmount(); fixture.view.mount()'); await wait(200); await untilArtwork(true);
  assert.equal(await artworkVisible(), true, 'observers reconnect after reopening');
  await evaluate('fixture.view.setLyrics(null)');
  const splitNoLyricsCheck = await evaluate(`(() => {
    const status = document.querySelector('.ll-status-msg');
    const player = document.querySelector('.ll-player');
    const sRect = status.getBoundingClientRect();
    const pRect = player.getBoundingClientRect();
    const sStyle = getComputedStyle(status);
    const pStyle = getComputedStyle(player);
    return {
      cxDelta: Math.abs((sRect.left + sRect.right) / 2 - (pRect.left + pRect.right) / 2),
      cyDelta: Math.abs((sRect.top + sRect.bottom) / 2 - (pRect.top + pRect.bottom) / 2),
      widthDelta: Math.abs(sRect.width - pRect.width),
      statusWeight: sStyle.fontWeight,
      playerWeight: pStyle.fontWeight,
      statusSize: sStyle.fontSize,
      playerSize: pStyle.fontSize,
    };
  })()`);
  assert.ok(splitNoLyricsCheck.cxDelta < 0.5 && splitNoLyricsCheck.cyDelta < 0.5 && splitNoLyricsCheck.widthDelta < 0.5,
    `with-track status aligns mathematically with lyric player: ${JSON.stringify(splitNoLyricsCheck)}`);
  assert.equal(splitNoLyricsCheck.statusWeight, splitNoLyricsCheck.playerWeight, 'with-track no-lyrics font weight matches lyrics');
  assert.equal(splitNoLyricsCheck.statusSize, splitNoLyricsCheck.playerSize, 'with-track no-lyrics font size matches lyrics');
  await evaluate(`fixture.view.updateTrack({name:'Missing cover',metadata:{}})`); await wait(100); await untilArtwork(false);
  assert.equal(await artworkVisible(), false, 'missing cover restores lyrics-only layout');
  assert.equal(await evaluate("document.querySelectorAll('.ll-track-cover img').length"), 0, 'old cover removed');
  await evaluate("document.getElementById('artwork-sidebar').remove(); document.querySelector('[data-testid=cover-art-button]').remove()");

  // AMLL 0.7 compatibility. Each check covers a bug that every other check passed with.
  // Highlight masks are sized from AMLL's stored word widths; a wrong width lights only part of a word.
  const maskWidths = () => evaluate(`(() => {
    const rows = [];
    for (const group of fixture.view.player.currentLyricGroups) {
      const line = group.mainLine;
      if (!line.built || !line.getElement().isConnected) continue;
      for (const word of line.splittedWords) {
        const el = word.mainElement;
        if (!el?.isConnected) continue;
        const padding = parseFloat(getComputedStyle(el).paddingLeft) || 0;
        rows.push({ word: word.word.trim(), stored: Math.round(word.width), real: Math.round(el.clientWidth - padding * 2) });
      }
    }
    return { font: getComputedStyle(document.querySelector('.ll-player')).fontSize, rows,
      firstWordEmphasized: !!fixture.view.player.currentLyricGroups[0]?.mainLine.splittedWords[0]?.mainElement.classList.contains('FmKaba_emphasize') };
  })()`);
  const assertMaskWidths = (report, label) => {
    const wrong = report.rows.filter(row => Math.abs(row.stored - row.real) > 1);
    assert.ok(report.rows.length > 0 && wrong.length === 0,
      `${label}: every highlight slice matches its word (${report.font}); wrong: ${JSON.stringify(wrong.slice(0, 4))}`);
  };
  await evaluate('fixture.setAutoAdvance(false); fixture.setPlaying(false); fixture.view.setLyrics(fixture.emphasisFixture()); fixture.setProgress(500)');
  await wait(700);
  const emphasisMasks = await maskWidths();
  assert.ok(emphasisMasks.firstWordEmphasized, 'emphasis fixture starts a line with an emphasized word');
  assertMaskWidths(emphasisMasks, 'line starting with an emphasized word');
  const longWordEmphasis = await evaluate(`fixture.view.player.currentLyricGroups[4].mainLine.splittedWords
    .filter(word => word.mainElement.classList.contains('FmKaba_emphasize')).map(word => word.word).join('')`);
  assert.equal(longWordEmphasis, 'compromise?', 'a long word split into syllables keeps its emphasis when one syllable is held');
  // Emphasized glow and normal word highlights must not be clipped by paint containment or shrunken word padding.
  const glowHeadroom = await evaluate(`(() => {
    const line = document.querySelector('.ll-player .FmKaba_lyricLine:has(.FmKaba_lyricMainLine)');
    const normal = document.querySelector('.ll-player .FmKaba_lyricMainLine > span > span:not(.FmKaba_emphasize)');
    const emphasized = document.querySelector('.ll-player .FmKaba_lyricMainLine span.FmKaba_emphasize');
    const font = parseFloat(getComputedStyle(line).fontSize) || 1;
    const ns = normal ? getComputedStyle(normal) : null;
    const es = emphasized ? getComputedStyle(emphasized) : null;
    return {
      contain: getComputedStyle(line).contain,
      normalInlineEm: ns ? parseFloat(ns.paddingLeft) / font : 0,
      normalBottomEm: ns ? parseFloat(ns.paddingBottom) / font : 0,
      emphInlineEm: es ? parseFloat(es.paddingLeft) / font : 0,
      emphBottomEm: es ? parseFloat(es.paddingBottom) / font : 0,
    };
  })()`);
  assert.ok(!glowHeadroom.contain.includes('paint'),
    `lyric line drops paint containment so glow is not clipped at the line box: ${JSON.stringify(glowHeadroom)}`);
  assert.ok(glowHeadroom.normalInlineEm >= 0.9 && glowHeadroom.normalBottomEm >= 0.9 &&
    glowHeadroom.emphInlineEm >= 0.9 && glowHeadroom.emphBottomEm >= 0.9,
    `normal and emphasized words keep full >=0.9em mask headroom: ${JSON.stringify(glowHeadroom)}`);
  // The lyric font follows the container width, so a resize changes every word's width.
  for (const width of [700, 1148]) {
    await command('Emulation.setDeviceMetricsOverride', { width, height: 964, deviceScaleFactor: 1, mobile: false });
    await wait(700);
    const resized = await maskWidths();
    assertMaskWidths(resized, `after resizing to ${width}px`);
  }

  // A later stylesheet with AMLL 0.6's line rule (an older copy left loaded) must not shift the dim copies.
  await evaluate("document.body.append(Object.assign(document.createElement('style'), { id: 'stale-amll-06', textContent: '.FmKaba_lyricMainLine { margin: -1em; padding: 1em; }' }))");
  await wait(300);
  // Compare the layers, not words: words on the playing line float, and the dim clone does not.
  const dimOffsets = await evaluate(`[...document.querySelectorAll('.ll-player .FmKaba_lyricMainLineDim')].map(dim => {
    const main = [...dim.parentElement.children].find(el => el !== dim && el.classList.contains('FmKaba_lyricMainLine'));
    if (!main) return null;
    const a = main.getBoundingClientRect(), b = dim.getBoundingClientRect();
    return [Math.round(b.left - a.left), Math.round(b.top - a.top)];
  }).filter(Boolean)`);
  await evaluate("document.getElementById('stale-amll-06').remove()");
  assert.ok(dimOffsets.length > 0 && dimOffsets.every(([dx, dy]) => Math.abs(dx) <= 1 && Math.abs(dy) <= 1),
    `dim copies stay on their lines under a stale stylesheet: ${JSON.stringify(dimOffsets)}`);

  // Seeking away from a line mid-emphasis must not leave its word animations running on the inactive line.
  await evaluate('fixture.setProgress(9100); fixture.setPlaying(true); fixture.setAutoAdvance(true)');
  await wait(400);
  const runningWordAnimations = () => evaluate(`fixture.view.player.currentLyricGroups.map((group, index) => ({ index, enabled: group.mainLine.isEnabled,
    running: group.mainLine.splittedWords.flatMap(word => word.elementAnimations).filter(a => a.playState === 'running').length }))`);
  const beforeSeek = await runningWordAnimations();
  assert.ok(beforeSeek[2].enabled && beforeSeek[2].running > 0, `emphasized line is animating before the seek: ${JSON.stringify(beforeSeek)}`);
  await evaluate('fixture.setProgress(4100)');
  await wait(1600);
  const afterSeek = await runningWordAnimations();
  assert.ok(afterSeek.filter(line => !line.enabled).every(line => line.running === 0),
    `inactive lines stop their word animations after a seek: ${JSON.stringify(afterSeek)}`);
  const emphasisScale = await evaluate(`Math.max(1, ...fixture.view.player.currentLyricGroups[2].mainLine.splittedWords
    .flatMap(word => word.subElements).map(el => { const m = getComputedStyle(el).transform; return m === 'none' ? 1 : new DOMMatrix(m).a; }))`);
  assert.ok(emphasisScale < 1.005, `emphasized word is back at normal size on the inactive line (scale ${emphasisScale})`);
  // Hold the fixture clock while Chrome paints. A 900 ms step crosses the line
  // boundary without triggering the player's >1 s seek path.
  await evaluate('fixture.setAutoAdvance(false); fixture.setProgress(11200)');
  const emphasizedLine = 'fixture.view.player.currentLyricGroups[2].mainLine';
  const letterLift = `Math.max(0, ...${emphasizedLine}.splittedWords.flatMap(word => word.subElements)
    .map(el => { const m = getComputedStyle(el).transform; return m === 'none' ? 0 : Math.abs(new DOMMatrix(m).f); }))`;
  await until(`${emphasizedLine}.isEnabled && ${letterLift} > 0.5`);
  await evaluate('fixture.setProgress(12100)');
  await until(`!${emphasizedLine}.isEnabled && fixture.view.player.currentLyricGroups[3].mainLine.isEnabled`);
  // Allow the original 600 ms for the letters to sink, starting at deactivation.
  await wait(600);
  const emphasisLift = await evaluate(letterLift);
  assert.ok(emphasisLift < 0.5, `emphasized letters sink back on the inactive line (lift ${emphasisLift}px)`);

  await command('Emulation.setDeviceMetricsOverride', { width: 1148, height: 964, deviceScaleFactor: 1, mobile: false });
  await evaluate('fixture.resize(800)');
  await evaluate(`fixture.view.setLyrics(fixture.fixture('word')); fixture.setProgress(12500); fixture.view.updateTrack({name:'Full-screen track',artists:[{name:'Fixture Artist'}],metadata:{image_url:artworkTestUrl}});
    window.fullscreenRequests=0; window.originalRequestFullscreen=HTMLElement.prototype.requestFullscreen;
    HTMLElement.prototype.requestFullscreen=function(){window.fullscreenRequests++;return Promise.reject(new Error('Fixture denied full screen'));};
    window.transportCalls=[]; window.volumeChanges=[]; window.fixtureVolume=.5; Spicetify.Player.getVolume=()=>fixtureVolume; Spicetify.Player.setVolume=value=>{fixtureVolume=value;volumeChanges.push(value);}; Spicetify.Player.togglePlay=()=>transportCalls.push('play');
    Spicetify.Player.back=()=>transportCalls.push('previous'); Spicetify.Player.next=()=>transportCalls.push('next');
    window.mainPlayerBefore=document.querySelector('.ll-player'); fixture.setPlaying(true); fixture.view.enterFullscreen();`);
  await wait(300); await until('fullscreenRequests === 1');
  assert.equal(await evaluate('fullscreenRequests'),1,'fullscreen requests browser mode');
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen').parentElement===document.body`),true,'fallback portal fills window');
  assert.equal(await evaluate(`document.querySelector('.ll-player')===mainPlayerBefore`),true,'fullscreen reuses main player');
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen').getBoundingClientRect().width`),1148,'fallback spans viewport');
  assert.equal(await artworkVisible(),true,'fullscreen shows artwork independently of NPV');
  assert.equal(await evaluate(`document.documentElement.classList.contains('ll-liquid-glass')`), false, 'Liquid Glass experiment is off by default');
  assert.equal(await evaluate(`document.querySelectorAll('.ll-fullscreen > canvas:not(.ll-background), .ll-fullscreen [data-web-glass]').length`), 0, 'classic mode renders no WebGL2 glass layer');
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').hidden && document.querySelector('.ll-fullscreen-timeline .ll-glass-thumb').hidden`), true, 'classic mode hides lifted glass slider thumbs');
  await evaluate(`document.querySelector('.ll-fullscreen-controls button[aria-label="Pause"]').click();
    document.querySelector('.ll-fullscreen-controls button[aria-label="Previous track"]').click();
    document.querySelector('.ll-fullscreen-controls button[aria-label="Next track"]').click();
    const range=document.querySelector('.ll-fullscreen-timeline input');range.value='22000';range.dispatchEvent(new Event('input'));range.dispatchEvent(new Event('change'));`);
  assert.deepEqual(await evaluate('transportCalls'),['play','previous','next'],'transport uses Spotify');
  assert.equal(await evaluate('fixture.seeks.at(-1)'),22000,'slider seeks milliseconds');
  await evaluate(`fixture.setProgress(22037)`);
  await until(`Number(document.querySelector('.ll-fullscreen-timeline input').value) === 22037`);
  assert.equal(await evaluate(`Number(document.querySelector('.ll-fullscreen-timeline input').value)`),22037,'timeline preserves progress between whole seconds');
  await wait(220);
  const fillBefore=await evaluate(`parseFloat(getComputedStyle(document.querySelector('.ll-fullscreen-timeline input')).getPropertyValue('--ll-progress'))`);
  const fillDuring=await sampleFrames(`fixture.setProgress(22537)`,
    `(()=>{const e=document.querySelector('.ll-fullscreen-timeline input');return{target:parseFloat(e.style.getPropertyValue('--ll-progress')),easing:e.getAnimations().some(animation=>animation.transitionProperty==='--ll-progress')};})()`,400);
  assert.ok(fillDuring.some(frame=>frame.easing&&frame.target>fillBefore),`timeline interpolates between coarse Spotify samples: ${JSON.stringify({fillBefore,fillDuring})}`);
  await evaluate(`fixture.setPlaying(false);fixture.setProgress(22381)`);
  await until(`Number(document.querySelector('.ll-fullscreen-timeline input').value) === 22381`);
  assert.equal(await evaluate(`Number(document.querySelector('.ll-fullscreen-timeline input').value)`),22381,'paused timeline reflects exact Spotify position');
  await wait(80);
  assert.equal(await evaluate(`Number(document.querySelector('.ll-fullscreen-timeline input').value)`),22381,'paused timeline does not drift');
  const seekRestHeight=await evaluate(`document.querySelector('.ll-fullscreen-timeline input').getBoundingClientRect().height`);
  await evaluate(`document.querySelector('.ll-fullscreen-timeline input').focus()`);
  await command('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await command('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await wait(220); await until('fixture.seeks.at(-1) === 23381');
  assert.equal(await evaluate('fixture.seeks.at(-1)'),23381,'keyboard seeking retains one-second increments');
  let focusedHeight=0;
  for(let tries=0;tries<40&&!(focusedHeight>seekRestHeight*1.5);tries++){
    if(tries)await wait(50);
    focusedHeight=await evaluate(`document.querySelector('.ll-fullscreen-timeline input').getBoundingClientRect().height`);
  }
  assert.ok(focusedHeight>seekRestHeight*1.5,`focused timeline thickens: ${seekRestHeight}px -> ${focusedHeight}px`);
  await writeFile(resolve(out,'timeline-focused.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await evaluate(`document.activeElement.blur();fixture.setPlaying(true)`);
  await wait(220);
  await evaluate(`const volumeSlider=document.querySelector('.ll-fullscreen-volume input');volumeSlider.value='.25';volumeSlider.dispatchEvent(new Event('input'));`);
  assert.deepEqual(await evaluate('volumeChanges'),[.25],'volume uses Spotify API');
  await evaluate(`window.savedPlayerData=Spicetify.Player.data;window.savedPlatform=Spicetify.Platform;
    window.liked=false;window.heartCalls=0;window.trackNavigation=[];
    Spicetify.Player.getHeart=()=>liked;Spicetify.Player.toggleHeart=()=>{liked=!liked;heartCalls++;};
    Spicetify.Player.data={item:{uri:'spotify:track:1234567890123456789012',artists:[{name:'Artist',uri:'spotify:artist:2234567890123456789012'}],album:{name:'Album',uri:'spotify:album:3234567890123456789012'}}};
    Spicetify.Platform={History:{push:path=>trackNavigation.push(path)}};`);
  await until(`!document.querySelector('.ll-track-like').hidden`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-like').hidden`),false,'valid track exposes like control');
  const likeFrames=await sampleFrames(`document.querySelector('.ll-track-like').click()`,
    `({popping:document.querySelector('.ll-track-like').classList.contains('ll-heart-popping'),
      particles:document.querySelectorAll('.ll-track-like .ll-heart-fx .ll-heart-particle').length,
      fading:document.querySelector('.ll-heart-fill').getAnimations().some(animation=>animation.transitionProperty==='opacity')})`,600);
  assert.equal(await evaluate(`liked && document.querySelector('.ll-track-like').getAttribute('aria-pressed')==='true'`),true,'like control uses Spotify saved state');
  assert.ok(likeFrames.some(frame=>frame.popping),'liking triggers micro-bounce');
  assert.ok(likeFrames.some(frame=>frame.particles===7),'liking emits 7 monochrome radial particles');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-track-like svg')).stroke`),'none','liked heart has no extra outline');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-track-like')).backgroundColor`),'rgba(0, 0, 0, 0)','liked heart has no persistent outer circle');
  assert.ok(likeFrames.some(frame=>frame.fading),'heart fill crossfades without moving the symbol');
  await until(`!document.querySelector('.ll-track-like').classList.contains('ll-heart-popping') && !document.querySelector('.ll-track-like .ll-heart-fx')`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-like').classList.contains('ll-heart-popping') || Boolean(document.querySelector('.ll-track-like .ll-heart-fx'))`),false,'like fx cleans up after animation');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-heart-outline')).opacity`),'0','liked heart outline disappears');
  const unlikeFrames=await sampleFrames(`document.querySelector('.ll-track-like').click()`,`({breaking:document.querySelector('.ll-track-like').classList.contains('ll-heart-breaking'),splits:document.querySelectorAll('.ll-track-like .ll-heart-split').length,particles:document.querySelectorAll('.ll-track-like .ll-heart-particle').length})`,200);
  assert.equal(await evaluate('liked'),false,'unlike uses same Spotify API');
  assert.ok(sawFrame(unlikeFrames,{breaking:true,splits:2,particles:6}),`unliking splits heart halves with particle burst: ${JSON.stringify(unlikeFrames.at(-1))}`);
  await wait(460); await until(`!document.querySelector('.ll-track-like').classList.contains('ll-heart-breaking') && !document.querySelector('.ll-track-like .ll-heart-fx')`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-like').classList.contains('ll-heart-breaking') || Boolean(document.querySelector('.ll-track-like .ll-heart-fx'))`),false,'unlike fx cleans up after animation');
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await evaluate(`document.querySelector('.ll-track-like').click()`);
  await wait(35);
  assert.equal(await evaluate(`document.querySelector('.ll-track-like .ll-heart-fx')`),null,'reduced motion skips heart particle fx');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-heart-fill')).transitionDuration`),'0.18s','system motion preference preserves heart crossfade');
  await command('Emulation.setEmulatedMedia',{features:[]});
  await evaluate(`document.querySelector('.ll-track-like').click()`);
  await wait(480); await until(`!(liked && document.querySelector('.ll-track-like').getAttribute('aria-pressed')==='true')`);
  assert.equal(await evaluate(`liked && document.querySelector('.ll-track-like').getAttribute('aria-pressed')==='true'`),false,'sync mock reset to unliked');
  const asyncLikeFrames=await sampleFrames(`window.__syncToggle = Spicetify.Player.toggleHeart;
    Spicetify.Player.toggleHeart = () => { const next = !liked; setTimeout(() => { liked = next; }, 120); };
    document.querySelector('.ll-track-like').click()`,`({pressed:document.querySelector('.ll-track-like').getAttribute('aria-pressed'),popping:document.querySelector('.ll-track-like').classList.contains('ll-heart-popping'),splits:document.querySelectorAll('.ll-track-like .ll-heart-split').length,particles:document.querySelectorAll('.ll-track-like .ll-heart-particle').length})`,200);
  assert.ok(sawFrame(asyncLikeFrames,{pressed:'true',popping:true,splits:0,particles:7}),`async toggleHeart plays like fx immediately instead of inverted unheart: ${JSON.stringify(asyncLikeFrames.at(-1))}`);
  await until('liked === true');
  const asyncUnlikeFrames=await sampleFrames(`document.querySelector('.ll-track-like').click()`,`({pressed:document.querySelector('.ll-track-like').getAttribute('aria-pressed'),breaking:document.querySelector('.ll-track-like').classList.contains('ll-heart-breaking'),splits:document.querySelectorAll('.ll-track-like .ll-heart-split').length,particles:document.querySelectorAll('.ll-track-like .ll-heart-particle').length})`,200);
  assert.ok(sawFrame(asyncUnlikeFrames,{pressed:'false',breaking:true,splits:2,particles:6}),`async toggleHeart plays unheart split fx immediately on unlike: ${JSON.stringify(asyncUnlikeFrames.at(-1))}`);
  await wait(460);
  await evaluate(`Spicetify.Player.toggleHeart = window.__syncToggle; delete window.__syncToggle;`);
  const menuGap = `(()=>{const m=document.querySelector('.ll-track-menu').getBoundingClientRect(),b=document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').getBoundingClientRect();return Math.hypot(m.left+m.width/2-b.left-b.width/2,m.top+m.height/2-b.top-b.height/2);})()`;
  const menuSettled = `(()=>{const m=document.querySelector('.ll-track-menu');return !m.classList.contains('ll-morphing')&&m.style.clipPath===''&&m.style.translate==='';})()`;
  const menuForming = await evaluate(`(()=>{fixture.setLiquidGlassOn(true);document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();const m=document.querySelector('.ll-track-menu'),surf=m.previousElementSibling;return{morphing:m.classList.contains('ll-morphing'),opacity:Number(m.style.opacity),gap:${menuGap},hasSurface:!!surf?.classList.contains('ll-morph-surface'),surfaceFilter:surf?getComputedStyle(surf).backdropFilter:'',menuFilter:getComputedStyle(m).backdropFilter};})()`);
  assert.ok(menuForming.morphing && menuForming.opacity === 1 && menuForming.gap < 2 && menuForming.hasSurface && menuForming.surfaceFilter !== 'none' && menuForming.menuFilter === 'none', `the menu starts as solid glass on its morph surface on its button: ${JSON.stringify(menuForming)}`);
  await until(menuSettled);
  assert.ok(await evaluate(`${menuSettled} && !document.querySelector('.ll-morph-surface')`), 'the grown menu settles exactly in its place and removes its morph surface');
  assert.equal(await evaluate(`document.activeElement.textContent`),'Save to Liked Songs','menu focuses first action');
  const menuRow=await evaluate(`(()=>{const e=document.activeElement,s=getComputedStyle(e);return{height:e.getBoundingClientRect().height,padding:parseFloat(s.paddingLeft),align:s.textAlign};})()`);
  assert.ok(menuRow.height>=40&&menuRow.padding>=12,'track menu keeps readable row padding outside transport button styles');
  assert.ok(['start','left'].includes(menuRow.align),'track menu labels align to leading edge');
  assert.equal(await evaluate(`document.querySelector('.ll-track-menu').getBoundingClientRect().bottom < document.querySelector('.ll-track-actions').getBoundingClientRect().top`),true,'track menu opens upward over artwork instead of playback');
  assert.ok(await evaluate(`(()=>{const m=document.querySelector('.ll-track-menu').getBoundingClientRect(),b=document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').getBoundingClientRect();return Math.abs((m.left+m.right-b.left-b.right)/2)<1;})()`),'track menu centers over the dots');
  await command('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40});
  await command('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40});
  assert.equal(await evaluate(`document.activeElement.textContent`),'Go to song','menu arrow keys move focus');
  await evaluate(`document.activeElement.click()`);
  assert.deepEqual(await evaluate('trackNavigation'),['/track/1234567890123456789012'],'menu opens current track');
  for (const [label,path] of [['Go to artist','/artist/2234567890123456789012'],['Go to album','/album/3234567890123456789012']]) {
    await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();[...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent===${JSON.stringify(label)}).click();`);
    assert.equal(await evaluate('trackNavigation.at(-1)'),path,'menu resolves current '+label);
  }
  await evaluate(`window.instrumentalToggles=0;fixture.view.setInstrumentalToggle({marked:false,toggle:()=>window.instrumentalToggles++});document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();[...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Mark as instrumental').click();`);
  assert.equal(await evaluate('window.instrumentalToggles'),1,'menu offers marking a track without lyrics as instrumental');
  await evaluate(`fixture.view.setInstrumentalToggle({marked:true,toggle:()=>{}});document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();`);
  assert.equal(await evaluate(`[...document.querySelectorAll('.ll-track-menu button')].some(b=>b.textContent==='Unmark instrumental')`),true,'marked track offers unmarking');
  await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();fixture.view.setInstrumentalToggle(null);document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();`);
  assert.equal(await evaluate(`[...document.querySelectorAll('.ll-track-menu button')].some(b=>b.textContent.includes('instrumental'))`),false,'instrumental item is hidden while lyrics show');
  await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();delete window.instrumentalToggles;`);
  await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click()`);
  await wait(180);
  await writeFile(resolve(out,'track-actions-menu.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await evaluate(`[...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Save to Liked Songs').click();`);
  assert.equal(await evaluate(`liked && document.querySelector('.ll-track-like').getAttribute('aria-pressed')==='true'`), true, 'menu item toggles heart');
  await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click()`);
  assert.equal(await evaluate(`document.activeElement.textContent`), 'Remove from Liked Songs', 'liked menu item reflects state');
  assert.equal(await evaluate(`document.activeElement.classList.contains('ll-menu-liked')`), true, 'liked menu item reflects saved state');
  assert.equal(await evaluate(`getComputedStyle(document.activeElement).textShadow`),'none','liked menu has no glow');
  const lensScale = selector => evaluate(`(() => {
    const id = /url\\("?#([^")]+)/.exec(document.querySelector('${selector}').style.getPropertyValue('--ll-lens'))?.[1];
    return Number(document.getElementById(id)?.querySelector('feDisplacementMap')?.getAttribute('scale'));
  })()`);
  const [menuBend, buttonBend] = [await lensScale('.ll-track-menu'), await lensScale('.ll-track-actions > button')];
  assert.ok(menuBend > 50 && buttonBend > 10 && buttonBend < menuBend,
    `menus bend like rust-glass's thick glass and buttons like its regular glass: menu ${menuBend}, button ${buttonBend}`);
  await wait(180);
  await writeFile(resolve(out,'track-actions-menu-liked.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  const menuClosing = await evaluate(`(()=>{const m=document.querySelector('.ll-track-menu'),more=document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]');return{hidden:m.hidden,inert:m.inert,morphing:m.classList.contains('ll-morphing'),opacity:Number(m.style.opacity),expanded:more.getAttribute('aria-expanded')};})()`);
  assert.ok(!menuClosing.hidden && menuClosing.inert && menuClosing.morphing && menuClosing.opacity === 1 && menuClosing.expanded === 'false',
    `a closed menu shrinks back into its button without taking input: ${JSON.stringify(menuClosing)}`);
  await until(`document.querySelector('.ll-track-menu').hidden`);
  assert.equal(await evaluate(`!!document.querySelector('.ll-fullscreen') && document.querySelector('.ll-track-menu').hidden && !document.querySelector('.ll-track-menu').classList.contains('ll-morphing')`),true,'Escape closes menu without exiting full screen');
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  const reducedMenu = await evaluate(`(()=>{document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();const m=document.querySelector('.ll-track-menu');return{opacity:Number(m.style.opacity),translate:m.style.translate,clip:m.style.clipPath};})()`);
  assert.ok(reducedMenu.opacity < .1 && /^-?0(\.00)?px( -?0(\.00)?px)?$/.test(reducedMenu.translate) && /^inset\(0(\.00)?px/.test(reducedMenu.clip),
    `system motion preference keeps the menu fading in, in place: ${JSON.stringify(reducedMenu)}`);
  await until(menuSettled);
  await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click()`);
  await until(`document.querySelector('.ll-track-menu').hidden`);
  await command('Emulation.setEmulatedMedia',{features:[]});
  // Each frame: the bubble's visible box, from its clip, and whether it still touches the button.
  const growFrames = await withAnimationClock(async clock => {
    await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click()`);
    return clock.step(
      `(()=>{const m=document.querySelector('.ll-track-menu'),b=document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').getBoundingClientRect(),r=m.getBoundingClientRect(),inset=/inset\\((\\S+)px (\\S+)px/.exec(m.style.clipPath);if(!inset)return{done:true};const y=parseFloat(inset[1]),x=parseFloat(inset[2]),v={left:r.left+x,right:r.right-x,top:r.top+y,bottom:r.bottom-y};return{done:false,height:v.bottom-v.top,full:r.height,touches:v.left<=b.right&&v.right>=b.left&&v.top<=b.bottom&&v.bottom>=b.top};})()`,
      32,
    );
  });
  const growing = growFrames.filter(f => !f.done && f.height < f.full * .6);
  assert.ok(growing.length >= 3 && growing.every(f => f.touches),
    `the menu grows out of its button, touching it until it is most of the way out: ${JSON.stringify(growFrames.slice(0, 8))}`);
  await until(menuSettled);
  const menuBox = await evaluate(`document.querySelector('.ll-track-menu').getBoundingClientRect().toJSON()`);
  const handOver = await evaluate(`(()=>{[...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Settings').click();const m=document.querySelector('.ll-track-menu'),s=document.querySelector('.ll-settings'),r=s.getBoundingClientRect(),inset=/inset\\((\\S+)px (\\S+)px/.exec(s.style.clipPath);return{menuHidden:m.hidden,menuMorphing:m.classList.contains('ll-morphing'),sheetMorphing:s.classList.contains('ll-morphing'),x:r.left+r.width/2,y:r.top+r.height/2,width:r.width-2*parseFloat(inset[2]),height:r.height-2*parseFloat(inset[1])};})()`);
  assert.ok(handOver.menuHidden && !handOver.menuMorphing && handOver.sheetMorphing, `choosing Settings hands the menu over instead of shrinking it into its button: ${JSON.stringify(handOver)}`);
  assert.ok(Math.hypot(handOver.x - (menuBox.x + menuBox.width / 2), handOver.y - (menuBox.y + menuBox.height / 2)) < 2 &&
    Math.abs(handOver.width - menuBox.width) < 2 && Math.abs(handOver.height - menuBox.height) < 2,
    `settings grow out of the menu they replace: ${JSON.stringify({ handOver, menuBox })}`);
  await until(`!document.querySelector('.ll-settings').classList.contains('ll-morphing')`);
  await evaluate('fixture.closeSettings()');
  await until(`document.querySelector('.ll-settings-backdrop')===null`);
  const plainMenu = await evaluate(`(()=>{fixture.setLiquidGlassOn(false);localStorage.removeItem('liquid-lyrics:liquid-glass');document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();const m=document.querySelector('.ll-track-menu');return{morphing:m.classList.contains('ll-morphing'),animation:getComputedStyle(m).animationName,filter:getComputedStyle(m).backdropFilter,canvasCount:document.querySelectorAll('.ll-fullscreen > canvas:not(.ll-background)').length};})()`);
  assert.ok(!plainMenu.morphing && plainMenu.animation === 'll-track-menu-open' && plainMenu.filter.includes('brightness(0.9)') && plainMenu.canvasCount === 0,
    `with the experiment off, the menu opens in classic grey glass without WebGL2: ${JSON.stringify(plainMenu)}`);
  await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await evaluate(`document.querySelector('.ll-track-menu').hidden`), true, 'with the experiment off, the menu closes at once');
  await evaluate(`window.savedClipboard=Object.getOwnPropertyDescriptor(navigator,'clipboard');window.savedNotification=Spicetify.showNotification;
    window.copyNotifications=[];window.copiedLinks=[];
    Spicetify.showNotification=(...args)=>copyNotifications.push(args);
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copiedLinks.push(text);}}});
    document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();
    [...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Copy Song Link').click();`);
  assert.deepEqual(await evaluate('copiedLinks'),['https://open.spotify.com/track/1234567890123456789012'],'copy writes the selected song link');
  assert.ok(await evaluate(`${feedbackFilter}.includes('blur(') && !${feedbackFilter}.includes('web-glass-lens-')`), 'classic feedback stays independent of Web Glass');
  assert.equal(await evaluate(`(()=>{const e=document.querySelector('.ll-track-feedback');return !e.hidden && e.dataset.state==='success' && e.textContent==='Song link copied' && e.closest('.ll-fullscreen')!==null;})()`),true,'copy confirmation appears inside full screen immediately');
  const feedbackLayout = await evaluate(`(()=>{const e=document.querySelector('.ll-track-feedback');const i=e.querySelector('.ll-feedback-icon svg');const l=e.querySelector('.ll-feedback-label');const er=e.getBoundingClientRect();const ir=i.getBoundingClientRect();const lr=l.getBoundingClientRect();return {centerDelta:Math.abs((er.left+er.width/2)-innerWidth/2),iconW:ir.width,iconH:ir.height,yDelta:Math.abs((ir.top+ir.height/2)-(lr.top+lr.height/2)),radius:getComputedStyle(e).borderRadius,wraps:lr.height>parseFloat(getComputedStyle(l).lineHeight)*1.4};})()`);
  assert.ok(feedbackLayout.centerDelta<=1 && feedbackLayout.iconW>=14 && feedbackLayout.iconH>=14 && feedbackLayout.yDelta<=1.5 && !feedbackLayout.wraps,`copy feedback layout is aligned and single-line: ${JSON.stringify(feedbackLayout)}`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-feedback').getAttribute('role')`),'status','copy confirmation is announced without moving focus');
  await wait(180);
  await writeFile(resolve(out,'track-copy-feedback.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await evaluate(`navigator.clipboard.writeText=()=>new Promise(resolve=>{window.resolveSecondCopy=resolve;});
    document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();
    [...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Copy Song Link').click();`);
  await wait(2400); await until(`document.querySelector('.ll-track-feedback').hidden`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-feedback').hidden`),true,'copy confirmation expires inside full screen');
  await evaluate('resolveSecondCopy()');
  assert.equal(await evaluate(`document.querySelector('.ll-track-feedback').hidden`),false,'previous confirmation expiring keeps a pending copy valid');
  await evaluate(`fixture.setLiquidGlassOn(true); navigator.clipboard.writeText=async()=>{throw new Error('Clipboard denied');};
    document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();
    [...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Copy Song Link').click();`);
  assert.equal(await evaluate(`(()=>{const e=document.querySelector('.ll-track-feedback');return e.dataset.state==='error' && e.textContent==='Could not copy song link' && e.querySelector('.ll-feedback-icon svg')!==null;})()`),true,'clipboard failure receives immediate local feedback with error icon');
  await until(`${feedbackFilter}.includes('web-glass-lens-')`);
  await evaluate(`fixture.setLiquidGlassOn(false); localStorage.removeItem('liquid-lyrics:liquid-glass')`);
  assert.deepEqual(await evaluate('copyNotifications'),[],'copy feedback never queues a Spotify notification');
  await evaluate(`navigator.clipboard.writeText=()=>new Promise(resolve=>{window.finishCopy=resolve;});
    document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();
    [...document.querySelectorAll('.ll-track-menu button')].find(b=>b.textContent==='Copy Song Link').click();
    fixture.view.exitFullscreen();finishCopy();`);
  assert.equal(await evaluate(`(()=>{const left=[...document.querySelectorAll('.ll-track-feedback')];return left.length<=1&&left.every(e=>e.hidden);})()`),true,'exiting disposes feedback before pending clipboard completion');
  assert.deepEqual(await evaluate('copyNotifications'),[],'copy completion after exit does not create a delayed notification');
  await evaluate(`if(savedClipboard)Object.defineProperty(navigator,'clipboard',savedClipboard);else delete navigator.clipboard;
    Spicetify.showNotification=savedNotification;fixture.view.enterFullscreen();`);
  await evaluate(`document.querySelector('.ll-track-like').click()`);
  await evaluate(`document.querySelector('.ll-track-actions > button[aria-haspopup="menu"]').click();Spicetify.Player.data={item:{uri:'spotify:track:4234567890123456789012'}};`);
  await until(`document.querySelector('.ll-track-menu').hidden`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-menu').hidden`),true,'track change closes stale menu');
  await evaluate(`Spicetify.Player.data=savedPlayerData;Spicetify.Platform=savedPlatform;delete Spicetify.Player.getHeart;delete Spicetify.Player.toggleHeart;`);
  await until(`document.querySelector('.ll-track-like').hidden`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-like').hidden`),true,'unsupported saved-track API hides control');
  const muteFading=await sampleFrames(`document.querySelector('.ll-fullscreen-mute-btn').click()`,
    `document.querySelector('.ll-mute-silent').getAnimations().some(animation=>animation.transitionProperty==='opacity')`,400);
  assert.equal(await evaluate('fixtureVolume'),0,'mute sets volume to zero');
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-mute-btn').getAttribute('aria-label')`),'Unmute','mute exposes current action');
  assert.ok(muteFading.some(Boolean),'mute icon crossfades after volume changes immediately');
  await until(`getComputedStyle(document.querySelector('.ll-mute-silent')).opacity==='1'`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-mute-silent')).opacity`),'1','muted icon settles');
  await evaluate(`document.querySelector('.ll-fullscreen-mute-btn').click()`);
  assert.equal(await evaluate('fixtureVolume'),.25,'unmute restores last audible volume');
  await wait(220); await until(`getComputedStyle(document.querySelector('.ll-mute-silent')).opacity==='0'`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-mute-silent')).opacity`),'0','unmute restores speaker icon');
  await evaluate(`window.fixtureRepeat=2; Spicetify.Player.getRepeat=()=>fixtureRepeat;`);
  await until(`document.querySelector('.ll-fullscreen-repeat').getAttribute('aria-label') === 'Repeat one'`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-repeat').getAttribute('aria-label')`),'Repeat one','repeat-one label follows Spotify');
  assert.deepEqual(await evaluate(`(() => {
    const controls = fixture.view.fullscreenControls;
    const observer = new MutationObserver(() => {});
    observer.observe(controls.element, {
      subtree: true, childList: true,
      attributeFilter: ['aria-pressed', 'aria-label', 'aria-valuetext', 'hidden', 'data-mode', 'max', 'disabled'],
    });
    controls.update();
    const changes = observer.takeRecords().map(record => record.attributeName ?? record.target.className);
    observer.disconnect();
    return changes;
  })()`), [], 'unchanged playback leaves glass buttons and timeline labels alone');
  await evaluate('window.fixtureRepeat=1');
  await until(`document.querySelector('.ll-fullscreen-repeat[aria-pressed="true"][data-mode="all"][aria-label="Repeat"]') !== null`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-volume input').style.getPropertyValue('--ll-volume')`),'25%','volume fill follows Spotify');
  const checkVolumeGrabs = async (mode, glassOn) => {
    const geom = await evaluate(`(() => {
      const e = document.querySelector('.ll-fullscreen-volume input'), r = e.getBoundingClientRect();
      const scale = parseFloat(getComputedStyle(e).getPropertyValue('--ll-fullscreen-scale')) || 1;
      const inset = Math.min((14 * scale) / 2, r.width / 2);
      return { left: r.x + inset, width: r.width - inset * 2, y: r.y + r.height / 2, scale };
    })()`);
    const settleVolume = async target => {
      await evaluate(`Spicetify.Player.setVolume(${target}); document.activeElement?.blur();`);
      await until(`Math.abs(Number(document.querySelector('.ll-fullscreen-volume input').value) - ${target}) < .005 && !document.querySelector('.ll-volume-active')`);
      if (glassOn) {
        const expectedX = geom.left + geom.width * target;
        await until(`(() => { const t = document.querySelector('.ll-fullscreen-volume .ll-glass-thumb'), b = t.getBoundingClientRect(); return t.style.getPropertyValue('--ll-thumb-lift') === '0.000' && Math.abs(b.left + b.width / 2 - ${expectedX}) < 1; })()`);
      }
    };
    const clickAt = async x => {
      const point = { x, y: geom.y, button: 'left', clickCount: 1 };
      await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
      await command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
      await evaluate(`document.activeElement?.blur();`);
      await until(`!document.querySelector('.ll-volume-active')${glassOn ? ` && document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-thumb-lift') === '0.000'` : ''}`);
    };
    for (const [target, offsetPx] of [[0, 4], [0.25, -4], [1, -4]]) {
      await settleVolume(target);
      await clickAt(geom.left + geom.width * target + offsetPx * geom.scale);
      assert.ok(Math.abs(await evaluate('fixtureVolume') - target) < .005,
        `${mode}: off-center knob grab at ${Math.round(target * 100)}% keeps volume`);
    }
    await settleVolume(0);
    const startX = geom.left + 4 * geom.scale;
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: geom.y, button: 'left', clickCount: 1 });
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX + geom.width * .25, y: geom.y, button: 'left', buttons: 1 });
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: startX + geom.width * .25, y: geom.y, button: 'left', clickCount: 1 });
    assert.ok(Math.abs(await evaluate('fixtureVolume') - .25) < .015,
      `${mode}: dragging from an off-center 0% grab uses native knob travel`);
    await evaluate(`document.activeElement?.blur();`);
    await until(`!document.querySelector('.ll-volume-active')${glassOn ? ` && document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-thumb-lift') === '0.000'` : ''}`);
    await settleVolume(0);
    await clickAt(geom.left + geom.width * .6);
    assert.ok(Math.abs(await evaluate('fixtureVolume') - .6) < .015,
      `${mode}: clicking the track jumps volume to the clicked point`);
    await settleVolume(1);
    await clickAt(geom.left + geom.width * .35);
    assert.ok(Math.abs(await evaluate('fixtureVolume') - .35) < .015,
      `${mode}: clicking back on the track from 100% jumps volume to the clicked point`);
    await settleVolume(0.25);
  };
  await checkVolumeGrabs('classic', false);
  await evaluate(`fixture.setLiquidGlassOn(true)`);
  await until(`!document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').hidden`);
  await until(`document.querySelector('.ll-fullscreen-exit').style.getPropertyValue('--ll-lens').includes('web-glass-lens-')`);
  const resizeSweep = await evaluate(`(async () => {
    const exit = document.querySelector('.ll-fullscreen-exit');
    const vol = document.querySelector('.ll-fullscreen-volume');
    const idOf = el => /url\\("?#([^")]+)/.exec(el.style.getPropertyValue('--ll-lens'))?.[1] ?? '';
    const before = { exitId: idOf(exit), filters: document.querySelectorAll('filter[id^="web-glass-lens-"]').length };
    const prevWidth = vol.style.width;
    const counts = [];
    for (const w of [152, 164, 176, 188, 200, 212, 224, 144]) {
      vol.style.width = w + 'px';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      counts.push(document.querySelectorAll('filter[id^="web-glass-lens-"]').length);
    }
    vol.style.width = prevWidth;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const exitAfter = idOf(exit), volAfter = idOf(vol);
    return {
      before,
      maxFilters: Math.max(...counts),
      afterFilters: document.querySelectorAll('filter[id^="web-glass-lens-"]').length,
      exitKept: exitAfter === before.exitId && !!document.getElementById(exitAfter),
      volValid: !!volAfter && !!document.getElementById(volAfter),
    };
  })()`);
  assert.ok(resizeSweep.maxFilters <= resizeSweep.before.filters + 1 && resizeSweep.afterFilters <= resizeSweep.before.filters + 1 && resizeSweep.exitKept && resizeSweep.volValid,
    `LiveGlass sweeps stale resize filters without dropping unchanged controls: ${JSON.stringify(resizeSweep)}`);
  await checkVolumeGrabs('liquid-glass', true);
  const volumeRest = await evaluate(`(()=>{const e=document.querySelector('.ll-fullscreen-volume input'),r=e.getBoundingClientRect(),inset=parseFloat(e.style.getPropertyValue('--ll-thumb-inset'))||0,span=r.width-inset*2;return{x:r.x+inset+span*.25,y:r.y+r.height/2,height:r.height,capsuleHeight:e.parentElement.getBoundingClientRect().height};})()`);
  await command('Input.dispatchMouseEvent',{type:'mousePressed',x:volumeRest.x,y:volumeRest.y,button:'left',clickCount:1});
  await until(`document.querySelector('.ll-fullscreen-volume input').getBoundingClientRect().height > ${volumeRest.height * 2}`);
  assert.ok(await evaluate(`document.querySelector('.ll-fullscreen-volume input').getBoundingClientRect().height`)>volumeRest.height*2,'pressed volume track expands');
  assert.ok(await evaluate(`document.querySelector('.ll-fullscreen-volume').getBoundingClientRect().height`)>volumeRest.capsuleHeight,'pressed volume capsule expands');
  const thumbState = parent => evaluate(`(()=>{const t=document.querySelector('${parent} .ll-glass-thumb'),b=t.getBoundingClientRect();return{lift:Number(t.style.getPropertyValue('--ll-thumb-lift')),knob:Number(t.style.getPropertyValue('--ll-knob')),opacity:Number(getComputedStyle(t).opacity),x:b.x+b.width/2,lens:getComputedStyle(t).backdropFilter,webgl:t.dataset.webGlassThumb==='webgl2'};})()`);
  const thumbLifted = (parent, x) => `(()=>{const t=document.querySelector('${parent} .ll-glass-thumb'),b=t.getBoundingClientRect();return Number(t.style.getPropertyValue('--ll-thumb-lift'))>.95&&Math.abs(b.x+b.width/2-${x})<1;})()`;
  await until(thumbLifted('.ll-fullscreen-volume', volumeRest.x));
  const volumeLens = await thumbState('.ll-fullscreen-volume');
  assert.ok(volumeLens.lift > .95 && volumeLens.knob < .05 && (volumeLens.webgl || volumeLens.lens.includes('url(')),
    `held volume knob lifts into a clear lens: ${JSON.stringify(volumeLens)}`);
  assert.ok(Math.abs(volumeLens.x - volumeRest.x) < 1, 'the volume lens sits on the end of the fill under the pointer');
  await writeFile(resolve(out,'volume-active.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:volumeRest.x,y:volumeRest.y,button:'left',clickCount:1});
  await until(`Math.abs(document.querySelector('.ll-fullscreen-volume input').getBoundingClientRect().height - ${volumeRest.height}) < .5`);
  assert.ok(Math.abs(await evaluate(`document.querySelector('.ll-fullscreen-volume input').getBoundingClientRect().height`)-volumeRest.height)<.5,'pointer release restores compact volume');
  await until(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-thumb-lift') === '0.000'`);
  const volumeKnob = await thumbState('.ll-fullscreen-volume');
  assert.ok(volumeKnob.lift === 0 && volumeKnob.knob === 1, 'released volume lens sinks back into a solid knob');
  const volumeDrag = await evaluate(`(()=>{const e=document.querySelector('.ll-fullscreen-volume input'),r=e.getBoundingClientRect(),inset=parseFloat(e.style.getPropertyValue('--ll-thumb-inset'))||0;return{left:r.x+inset,width:r.width-inset*2,y:r.y+r.height/2,changes:volumeChanges.length};})()`);
  const volumeClick = async x => {
    const point = { x, y: volumeDrag.y, button: 'left', clickCount: 1 };
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  };
  await volumeClick(volumeDrag.left + volumeDrag.width * .25 + 4);
  assert.equal(await evaluate('fixtureVolume'), .25, 'grabbing the knob off center keeps its value');
  await volumeClick(volumeDrag.left + volumeDrag.width * .78);
  assert.ok(Math.abs(await evaluate('fixtureVolume') - .78) < .01, 'a quick click sets volume by release');
  await volumeClick(volumeDrag.left + volumeDrag.width * .25);
  assert.ok(Math.abs(await evaluate('fixtureVolume') - .25) < .01, 'a second click can return to the previous volume while the knob is moving');
  await until(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-thumb-lift') === '0.000' && !document.querySelector('.ll-volume-active')`);
  await command('Input.dispatchMouseEvent',{type:'mousePressed',x:volumeDrag.left+volumeDrag.width*.4,y:volumeDrag.y,button:'left',clickCount:1});
  await until(`Math.abs(fixtureVolume - .4) < .02`);
  const dragStart = await evaluate('[volumeChanges.length, performance.now()]');
  for (let step = 1; step <= 12; step++) {
    await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:volumeDrag.left+volumeDrag.width*(.4+step*.025),y:volumeDrag.y,button:'left',buttons:1});
  }
  const dragSent = await evaluate(`[volumeChanges.length - ${dragStart[0]}, performance.now() - ${dragStart[1]}]`);
  assert.ok(dragSent[0] <= Math.ceil(dragSent[1] * 60 / 1000) + 1, `a volume drag sends Spotify at most 60 calls a second: ${dragSent[0]} calls in ${dragSent[1].toFixed(0)} ms`);
  // Halfway between two 1% steps, where a lens chasing the input's value would sit half a step off.
  await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:volumeDrag.left+volumeDrag.width*.505,y:volumeDrag.y,button:'left',buttons:1});
  const volumeFill = `parseFloat(document.querySelector('.ll-fullscreen-volume input').style.getPropertyValue('--ll-fill'))`;
  await until(`Math.abs(${volumeFill} - 50.5) < .1`);
  assert.ok(Math.abs(await evaluate(volumeFill) - 50.5) < .1, 'a dragged volume lens follows the pointer, not the 1% steps');
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:volumeDrag.left+volumeDrag.width*.505,y:volumeDrag.y,button:'left',clickCount:1});
  assert.ok(Math.abs(await evaluate('fixtureVolume') - .505) < .01, 'releasing a volume drag sends where it ended at once');
  await until(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-thumb-lift') === '0.000'`);
  await evaluate(`Spicetify.Player.setVolume(.25);volumeChanges.splice(${volumeDrag.changes});document.activeElement.blur();`);
  await until(`document.querySelector('.ll-fullscreen-volume input').value === '0.25'`);
  const seekBox = await evaluate(`document.querySelector('.ll-fullscreen-timeline input').getBoundingClientRect().toJSON()`);
  const seekBefore = await evaluate(`({progress:Spicetify.Player.getProgress(),seeks:fixture.seeks.length})`);
  const seekAt = { x: seekBox.x + seekBox.width * .6, y: seekBox.y + seekBox.height / 2 };
  assert.equal((await thumbState('.ll-fullscreen-timeline')).opacity, 0, 'the seek bar shows no knob at rest');
  await command('Input.dispatchMouseEvent',{type:'mousePressed',...seekAt,button:'left',clickCount:1});
  await until(thumbLifted('.ll-fullscreen-timeline', seekAt.x));
  const seekLens = await thumbState('.ll-fullscreen-timeline');
  assert.ok(seekLens.lift > .95 && seekLens.opacity === 1 && Math.abs(seekLens.x - seekAt.x) < 1,
    `holding the seek bar raises a lens under the pointer: ${JSON.stringify(seekLens)}`);
  assert.ok(Math.abs(parseFloat(await evaluate(`document.querySelector('.ll-fullscreen-timeline input').style.getPropertyValue('--ll-fill')`)) - 60) < .5,
    'the played part ends under the seek lens');
  await writeFile(resolve(out,'seek-lens.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',...seekAt,button:'left',clickCount:1});
  await until(`getComputedStyle(document.querySelector('.ll-fullscreen-timeline .ll-glass-thumb')).opacity === '0'`);
  assert.equal((await thumbState('.ll-fullscreen-timeline')).opacity, 0, 'the seek lens sinks away on release');
  await until(`document.querySelector('.ll-fullscreen-timeline input').style.getPropertyValue('--ll-fill') === ''`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-timeline input').style.getPropertyValue('--ll-fill')`), '',
    'with the lens gone, the played part follows playback again');
  await evaluate(`Spicetify.Player.seek(${seekBefore.progress});fixture.seeks.splice(${seekBefore.seeks});document.activeElement.blur();`);
  const glassLayer = '.ll-fullscreen > canvas:not(.ll-background)';
  await until(`document.querySelector('.ll-fullscreen-exit')?.hasAttribute('data-web-glass') === true`);
  const hasTransportWebGL = await evaluate("!!document.createElement('canvas').getContext('webgl2')");
  if (hasTransportWebGL) {
    await until(`document.querySelector('${glassLayer}')?.style.display === 'block'`);
    assert.equal(await evaluate(`document.querySelectorAll('${glassLayer}').length`), 1, 'fullscreen controls share one WebGL2 glass canvas');
    assert.equal(await evaluate(`document.querySelectorAll('.ll-fullscreen button[data-web-glass]').length`), 1,
      'only visible permanent chips carry data-web-glass at rest');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-fullscreen-exit'), '::after').content`), 'none',
      'web-glass buttons suppress the CSS ::after rim so rims do not double up');
    assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-play').hasAttribute('data-web-glass')`), false,
      'primary transport glyphs stay bare at rest without permanent glass orbs');
    assert.equal(await evaluate(`document.querySelector('.ll-track-like').hasAttribute('data-web-glass')`), false,
      'hidden buttons do not retain stale web-glass attributes');
    // ThumbGlass falls back to LiveGlass on WebGL context loss and lazily resumes WebGL2 on restore.
    await command('Input.dispatchMouseEvent',{type:'mousePressed',x:volumeRest.x,y:volumeRest.y,button:'left',clickCount:1});
    await until(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').dataset.webGlassThumb === 'webgl2' && document.querySelector('.ll-fullscreen-volume .ll-thumb-glass')?.style.display === 'block'`);
    const canLoseThumbContext = await evaluate(`(() => {
      const c = document.querySelector('.ll-fullscreen-volume .ll-thumb-glass');
      const ext = c?.getContext('webgl2')?.getExtension('WEBGL_lose_context');
      if (!ext) return false;
      window.__thumbLoseExt = ext;
      ext.loseContext();
      return true;
    })()`);
    assert.equal(canLoseThumbContext, true, 'volume thumb exposes WEBGL_lose_context in headless Chrome');
    await until(`!document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').hasAttribute('data-web-glass-thumb') && document.querySelector('.ll-fullscreen-volume .ll-thumb-glass').style.display === 'none'`);
    await evaluate(`document.dispatchEvent(new PointerEvent('pointermove', { clientX: ${volumeRest.x}, clientY: ${volumeRest.y} }))`);
    await until(`Number(document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-light')) > .5`);
    assert.ok(await evaluate(`getComputedStyle(document.querySelector('.ll-fullscreen-volume .ll-glass-thumb')).backdropFilter.includes('url(')`),
      'CSS/SVG LiveGlass fallback stays active while thumb WebGL context is lost');
    await evaluate(`window.__thumbLoseExt.restoreContext(); delete window.__thumbLoseExt;`);
    await until(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').dataset.webGlassThumb === 'webgl2' && document.querySelector('.ll-fullscreen-volume .ll-thumb-glass').style.display === 'block' && document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-light') === ''`);
    await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:volumeRest.x,y:volumeRest.y,button:'left',clickCount:1});
    await evaluate(`document.activeElement?.blur(); document.dispatchEvent(new PointerEvent('pointerout', { relatedTarget: null }));`);
    await until(`document.querySelector('.ll-fullscreen-volume .ll-glass-thumb').style.getPropertyValue('--ll-thumb-lift') === '0.000' && !document.querySelector('.ll-volume-active')`);
    // TransportGlass pauses sampling during transient WebGL context loss (no retry/latch on redraws) and recovers on restore (playing and paused).
    try {
      const canLoseTransport = await evaluate(`(() => {
        const c = document.querySelector('${glassLayer}');
        const ext = c?.getContext('webgl2')?.getExtension('WEBGL_lose_context');
        if (!ext) return false;
        window.__transportLoseExt = ext;
        window.__transportCanvas = c;
        window.__origGetContextLoss = HTMLCanvasElement.prototype.getContext;
        window.__transportRetriesDuringLoss = 0;
        HTMLCanvasElement.prototype.getContext = function(type, ...args) {
          if (this === window.__transportCanvas && type === 'webgl2') window.__transportRetriesDuringLoss++;
          return window.__origGetContextLoss.call(this, type, ...args);
        };
        ext.loseContext();
        return true;
      })()`);
      assert.equal(canLoseTransport, true, 'transport glass canvas exposes WEBGL_lose_context in headless Chrome');
      await until(`!document.querySelector('.ll-fullscreen')?.dataset.webglGlass && document.querySelector('${glassLayer}')?.style.display === 'none'`);
      for (let i = 1; i <= 4; i++) {
        await wait(80);
        await evaluate(`fixture.view.background?.onRedraw?.(performance.now() + ${i * 100}, 16)`);
      }
      const duringLoss = await evaluate(`(() => {
        const exit = document.querySelector('.ll-fullscreen-exit');
        const r = exit.getBoundingClientRect();
        document.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
        return {
          retries: window.__transportRetriesDuringLoss,
          active: document.querySelector('.ll-fullscreen')?.dataset.webglGlass ?? null,
          lens: getComputedStyle(exit).backdropFilter,
        };
      })()`);
      await until(`Number(document.querySelector('.ll-fullscreen-exit').style.getPropertyValue('--ll-light')) > .9`);
      assert.ok(duringLoss.retries === 0 && duringLoss.active === null && duringLoss.lens.includes('url('),
        `intervening AMLL redraws during transport context loss perform zero retries and keep CSS/SVG fallback active: ${JSON.stringify(duringLoss)}`);
      await evaluate(`window.__transportLoseExt.restoreContext(); fixture.view.background?.onRedraw?.(performance.now() + 600, 16);`);
      await until(`document.querySelector('.ll-fullscreen')?.dataset.webglGlass === 'true' && document.querySelector('.ll-fullscreen-exit')?.dataset.webGlass === 'webgl2' && document.querySelector('${glassLayer}')?.style.display === 'block'`);
      // Paused recovery: restore while AMLL is paused must recover without unpausing AMLL.
      await evaluate(`fixture.view.background.pause(); window.__transportLoseExt.loseContext();`);
      await until(`!document.querySelector('.ll-fullscreen')?.dataset.webglGlass && document.querySelector('${glassLayer}')?.style.display === 'none'`);
      await evaluate(`window.__transportLoseExt.restoreContext();`);
      await until(`document.querySelector('.ll-fullscreen')?.dataset.webglGlass === 'true' && document.querySelector('.ll-fullscreen-exit')?.dataset.webGlass === 'webgl2' && document.querySelector('${glassLayer}')?.style.display === 'block'`);
      assert.equal(await evaluate(`!!fixture.view.background.paused`), true, 'paused transport context recovery does not unpause AMLL');
      await evaluate(`fixture.view.background.resume();`);
      // Independent AMLL loss tracking + valid-frame verification before recovery.
      await evaluate(`(() => {
        const bg = document.querySelector('.ll-fullscreen > canvas.ll-background');
        bg.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      })()`);
      await until(`!document.querySelector('.ll-fullscreen')?.dataset.webglGlass && document.querySelector('${glassLayer}')?.style.display === 'none'`);
      // Transport loss + restore while AMLL is still lost must remain in fallback until AMLL also recovers.
      await evaluate(`window.__transportLoseExt.loseContext();`);
      await wait(60);
      await evaluate(`window.__transportLoseExt.restoreContext(); fixture.view.background?.onRedraw?.(performance.now() + 900, 16);`);
      await wait(80);
      assert.equal(await evaluate(`document.querySelector('.ll-fullscreen')?.dataset.webglGlass ?? null`), null,
        'transport glass stays suspended while AMLL source context is still lost');
      // Restoring AMLL with a blank/transparent source frame must not declare recovery until a valid frame is drawn.
      await evaluate(`(() => {
        const bg = document.querySelector('.ll-fullscreen > canvas.ll-background');
        window.__origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
        CanvasRenderingContext2D.prototype.getImageData = function(x, y, w, h) {
          return new ImageData(w, h);
        };
        bg.dispatchEvent(new Event('webglcontextrestored'));
        fixture.view.background?.onRedraw?.(performance.now() + 1100, 16);
      })()`);
      await wait(80);
      assert.equal(await evaluate(`document.querySelector('.ll-fullscreen')?.dataset.webglGlass ?? null`), null,
        'AMLL context restore without valid source pixels does not declare transport recovery');
      await evaluate(`(() => {
        CanvasRenderingContext2D.prototype.getImageData = window.__origGetImageData;
        delete window.__origGetImageData;
        fixture.view.background?.onRedraw?.(performance.now() + 1300, 16);
      })()`);
      await until(`document.querySelector('.ll-fullscreen')?.dataset.webglGlass === 'true' && document.querySelector('${glassLayer}')?.style.display === 'block'`);
    } finally {
      await evaluate(`(() => {
        if (window.__origGetContextLoss) {
          HTMLCanvasElement.prototype.getContext = window.__origGetContextLoss;
          delete window.__origGetContextLoss;
        }
        if (window.__origGetImageData) {
          CanvasRenderingContext2D.prototype.getImageData = window.__origGetImageData;
          delete window.__origGetImageData;
        }
        delete window.__transportLoseExt;
        delete window.__transportCanvas;
        delete window.__transportRetriesDuringLoss;
        fixture.view.background?.resume?.();
        document.dispatchEvent(new PointerEvent('pointerout', { relatedTarget: null }));
      })()`);
    }
  }
  // A failed fullscreen WebGL2 init must latch before sampling, keep CSS/SVG fallback active, and retry on fresh mount.
  try {
    await evaluate(`(() => {
      fixture.setLiquidGlassOn(false);
      window.__origGetContext = HTMLCanvasElement.prototype.getContext;
      window.__wgInitAttempts = 0;
      HTMLCanvasElement.prototype.getContext = function(type, ...args) {
        if (type === 'webgl2' && !this.classList.contains('ll-background')) {
          window.__wgInitAttempts++;
          return null;
        }
        return window.__origGetContext.call(this, type, ...args);
      };
      fixture.setLiquidGlassOn(true);
    })()`);
    await until(`window.__wgInitAttempts >= 1`);
    for (let i = 1; i <= 4; i++) {
      await wait(80);
      await evaluate(`fixture.view.background?.onRedraw?.(performance.now() + ${i * 100}, 16)`);
    }
    await wait(80);
    const failedGlass = await evaluate(`(() => {
      const exit = document.querySelector('.ll-fullscreen-exit');
      const r = exit.getBoundingClientRect();
      document.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return {
        attempts: window.__wgInitAttempts,
        active: document.querySelector('.ll-fullscreen')?.dataset.webglGlass ?? null,
        tagged: document.querySelectorAll('.ll-fullscreen [data-web-glass]').length,
        lens: getComputedStyle(exit).backdropFilter,
      };
    })()`);
    await until(`Number(document.querySelector('.ll-fullscreen-exit').style.getPropertyValue('--ll-light')) > .9`);
    assert.ok(failedGlass.attempts === 1 && failedGlass.active === null && failedGlass.tagged === 0 && failedGlass.lens.includes('url('),
      `failed WebGL2 init latches after one attempt and keeps CSS/SVG fallback active: ${JSON.stringify(failedGlass)}`);
  } finally {
    await evaluate(`(() => {
      if (window.__origGetContext) {
        HTMLCanvasElement.prototype.getContext = window.__origGetContext;
        delete window.__origGetContext;
      }
      delete window.__wgInitAttempts;
      document.dispatchEvent(new PointerEvent('pointerout', { relatedTarget: null }));
    })()`);
  }
  await evaluate(`fixture.setLiquidGlassOn(false); fixture.setLiquidGlassOn(true);`);
  if (hasTransportWebGL) {
    await until(`document.querySelector('.ll-fullscreen')?.dataset.webglGlass === 'true' && document.querySelector('.ll-fullscreen-exit')?.dataset.webGlass === 'webgl2' && document.querySelector('${glassLayer}')?.style.display === 'block'`);
  }
  const pressState = `(()=>{const b=document.querySelector('.ll-fullscreen-next'),cs=getComputedStyle(b),s=b.style.scale.split(' ').map(Number),t=b.style.translate.split(' ').map(parseFloat),i=b.querySelector('svg').getBoundingClientRect();return{press:Number(b.style.getPropertyValue('--ll-press')),wgScale:parseFloat(cs.getPropertyValue('--web-glass-scale'))||1,wgX:parseFloat(cs.getPropertyValue('--web-glass-x'))||0,wgY:parseFloat(cs.getPropertyValue('--web-glass-y'))||0,sx:s[0]||1,sy:s[1]??s[0]??1,tx:t[0]||0,ty:t[1]||0,pressing:b.classList.contains('ll-pressing'),lens:cs.backdropFilter,layer:b.hasAttribute('data-web-glass') && document.querySelector('${glassLayer}')?.style.display === 'block',icon:i.width/i.height,iconX:i.x+i.width/2};})()`;
  const pressRest = await evaluate(`(()=>{const b=document.querySelector('.ll-fullscreen-next').getBoundingClientRect(),i=document.querySelector('.ll-fullscreen-next svg').getBoundingClientRect();const e=document.querySelector('.ll-fullscreen-next'),k=parseFloat(getComputedStyle(e).getPropertyValue('--ll-fullscreen-scale'))||1;return{x:b.x+b.width/2,y:b.y+b.height/2,width:b.width,w:e.offsetWidth,h:e.offsetHeight,limit:Math.min(Math.max(e.offsetHeight*.42,8*k),18*k),icon:i.width/i.height,iconX:i.x+i.width/2,calls:transportCalls.length};})()`);
  await command('Input.dispatchMouseEvent',{type:'mousePressed',x:pressRest.x,y:pressRest.y,button:'left',clickCount:1});
  await until(`${pressState}.wgScale > 1.05 || ${pressState}.press > .95`);
  const pressHeld = await evaluate(pressState);
  if (pressHeld.layer) {
    assert.ok(pressHeld.wgScale > 1.05 && !pressHeld.pressing && pressHeld.sx === 1 && pressHeld.tx === 0,
      `web-glass drives transport press without GlassPress fighting the button box: ${JSON.stringify(pressHeld)}`);
  } else {
    assert.ok(pressHeld.pressing && pressHeld.sx > 1.05 && Math.abs((pressHeld.sx - 1) * pressRest.w - (pressHeld.sy - 1) * pressRest.h) < .2 && pressHeld.lens !== 'none',
      `a held button swells by the same amount each way, as glass: ${JSON.stringify(pressHeld)}`);
  }
  await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:pressRest.x+pressRest.width*2,y:pressRest.y,button:'left',buttons:1});
  await wait(400);
  const pressPulled = await evaluate(pressState);
  if (pressPulled.layer) {
    assert.ok(pressPulled.wgX > 2 && Math.abs(pressPulled.wgY) < .5 && pressPulled.iconX - pressRest.iconX > 2,
      `dragging off a held button pulls its web-glass and icon together: ${JSON.stringify(pressPulled)}`);
    assert.ok(pressPulled.wgX < pressRest.limit / 2, `the pull gives like rubber, under half its ${pressRest.limit}px limit`);
  } else {
    assert.ok(pressPulled.tx > 2 && Math.abs(pressPulled.ty) < .5 && pressPulled.sx > pressPulled.sy && pressPulled.lens !== 'none',
      `dragging off a held button pulls its glass along: ${JSON.stringify(pressPulled)}`);
    assert.ok(pressPulled.tx < pressRest.limit / 2, `the pull gives like rubber, under half its ${pressRest.limit}px limit`);
  }
  assert.ok(Math.abs(pressPulled.icon - pressRest.icon) < .02, 'the icon keeps its shape while the glass stretches');
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:pressRest.x+pressRest.width*2,y:pressRest.y,button:'left',clickCount:1});
  await until(`(()=>{const b=document.querySelector('.ll-fullscreen-next'),cs=getComputedStyle(b);return !b.classList.contains('ll-pressing')&&b.style.scale===''&&b.style.translate===''&&cs.getPropertyValue('--web-glass-scale').trim()===''&&cs.getPropertyValue('--web-glass-x').trim()==='';})()`);
  assert.equal(await evaluate('transportCalls.length'), pressRest.calls, 'releasing off the button does not press it');
  await command('Input.dispatchMouseEvent',{type:'mousePressed',x:pressRest.x,y:pressRest.y,button:'left',clickCount:1});
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:pressRest.x,y:pressRest.y,button:'left',clickCount:1});
  assert.deepEqual(await evaluate(`transportCalls.slice(${pressRest.calls})`), ['next'], 'a quick press still clicks the button');
  await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
  await until(`(()=>{const b=document.querySelector('.ll-fullscreen-next'),cs=getComputedStyle(b);return b.style.scale===''&&cs.getPropertyValue('--web-glass-scale').trim()===''&&!b.hasAttribute('data-web-glass');})()`);
  const exitRest = await evaluate(`(()=>{const r=document.querySelector('.ll-fullscreen-exit').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  await command('Input.dispatchMouseEvent',{type:'mousePressed',x:exitRest.x,y:exitRest.y,button:'left',clickCount:1});
  await until(`(()=>{const b=document.querySelector('.ll-fullscreen-exit'),cs=getComputedStyle(b);return (parseFloat(cs.getPropertyValue('--web-glass-scale'))||1) > 1.05 || Number(b.style.getPropertyValue('--ll-press')) > .9;})()`);
  const exitHeld = await evaluate(`(()=>{const b=document.querySelector('.ll-fullscreen-exit'),cs=getComputedStyle(b),r=b.getBoundingClientRect(),s=b.style.scale.split(' ').map(Number);return{y:r.y+r.height/2,sx:s[0]||1,wgScale:parseFloat(cs.getPropertyValue('--web-glass-scale'))||1};})()`);
  assert.ok((exitHeld.wgScale > 1.05 || exitHeld.sx > 1.05) && Math.abs(exitHeld.y - exitRest.y) < 2,
    `pressing the exit button swells it in place without jumping vertically: ${JSON.stringify({ exitRest, exitHeld })}`);
  await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:exitRest.x+80,y:exitRest.y,button:'left',buttons:1});
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:exitRest.x+80,y:exitRest.y,button:'left',clickCount:1});
  await until(`(()=>{const b=document.querySelector('.ll-fullscreen-exit'),cs=getComputedStyle(b);return b.style.scale===''&&cs.getPropertyValue('--web-glass-scale').trim()==='';})()`);
  await evaluate(`transportCalls.splice(${pressRest.calls});document.activeElement.blur();`);
  await evaluate(`document.querySelector('.ll-fullscreen-mute-btn').focus()`);
  await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await until(`document.activeElement === document.querySelector('.ll-fullscreen-volume input') && document.querySelector('.ll-fullscreen-volume input').getBoundingClientRect().height > ${volumeRest.height * 2}`);
  assert.equal(await evaluate(`document.activeElement===document.querySelector('.ll-fullscreen-volume input')`),true,'volume is keyboard reachable');
  assert.ok(await evaluate(`document.querySelector('.ll-fullscreen-volume input').getBoundingClientRect().height`)>volumeRest.height*2,'keyboard focus expands volume');
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.ok(await evaluate(`parseFloat(getComputedStyle(document.querySelector('.ll-fullscreen-volume')).transitionDuration)>0`),'system motion preference preserves volume animation');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-mute-silent')).transitionDuration`),'0.16s','system motion preference preserves mute animation');
  await command('Emulation.setEmulatedMedia',{features:[]});
  await evaluate(`document.activeElement.blur()`);
  await wait(220); await until(`document.querySelector('.ll-fullscreen-timeline').getBoundingClientRect().top >= document.querySelector('.ll-track-cover').getBoundingClientRect().bottom`);
  assert.ok(await evaluate(`document.querySelector('.ll-fullscreen-timeline').getBoundingClientRect().top >= document.querySelector('.ll-track-cover').getBoundingClientRect().bottom`),'playback timeline sits beneath cover');
  await writeFile(resolve(out,'fullscreen-desktop.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await command('Emulation.setDeviceMetricsOverride',{width:2560,height:1440,deviceScaleFactor:1,mobile:false});
  await wait(250); await until(`(()=>{const cover=document.querySelector('.ll-track-cover').getBoundingClientRect().width;return Math.abs(document.querySelector('.ll-fullscreen-play svg').getBoundingClientRect().height/cover-22/320)<.001&&Math.abs(document.querySelector('.ll-fullscreen-exit').getBoundingClientRect().width/cover-28/320)<.001;})()`);
  const controlRatios = await evaluate(`(()=>{const cover=document.querySelector('.ll-track-cover').getBoundingClientRect().width;const play=document.querySelector('.ll-fullscreen-play svg').getBoundingClientRect();const exit=document.querySelector('.ll-fullscreen-exit').getBoundingClientRect();return {cover,playHeight:play.height,exitWidth:exit.width};})()`);
  assert.ok(Math.abs(controlRatios.playHeight/controlRatios.cover-22/320)<.001,'large fullscreen keeps play-to-cover proportion');
  assert.ok(Math.abs(controlRatios.exitWidth/controlRatios.cover-28/320)<.001,'large fullscreen keeps close-to-cover proportion');
  await writeFile(resolve(out,'fullscreen-large.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await command('Emulation.setDeviceMetricsOverride',{width:448,height:900,deviceScaleFactor:1,mobile:false});
  await wait(250); await untilPanelMeasured(); await untilArtwork(true);
  assert.equal(await artworkVisible(),true,'narrow fullscreen keeps cover visible');
  assert.equal(await evaluate(`document.querySelector('.ll-track-cover').getBoundingClientRect().width>0`),true,'narrow fullscreen has real artwork area');
  const narrowStageWidth=await evaluate(`document.querySelector('.ll-lyric-stage').getBoundingClientRect().width`);
  assert.ok(narrowStageWidth>200,`narrow fullscreen reserves readable lyrics: stage ${narrowStageWidth}px`);
  assert.equal(await evaluate(`(()=>{const buttons=[...document.querySelectorAll('.ll-fullscreen-transport button')].filter(b=>!b.hidden).map(b=>b.getBoundingClientRect());return buttons.every((b,i)=>i===0||buttons[i-1].right<=b.left+.5);})()`),true,'narrow transport buttons do not overlap');
  await writeFile(resolve(out,'fullscreen-narrow.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await command('Emulation.setDeviceMetricsOverride',{width:1148,height:964,deviceScaleFactor:1,mobile:false});
  await evaluate(`fixture.view.updateTrack({name:'Missing cover',metadata:{}})`);
  await wait(150); await untilArtwork(true);
  assert.equal(await artworkVisible(),true,'fullscreen retains artwork space when image is unavailable');
  assert.equal(await evaluate("document.querySelectorAll('.ll-fullscreen > canvas:not(.ll-background), .ll-fullscreen [data-web-glass]').length"), 0,
    'missing artwork removes the glass layer and restores native transport styles');
  assert.ok(await evaluate(`document.querySelector('.ll-fullscreen-timeline').getBoundingClientRect().height>0`),'missing artwork does not hide playback');
  // Pointer light reaches only nearby glass; distant surfaces are switched off once, then not rewritten on every move.
  const pointAtExit = dy => `(()=>{const r=document.querySelector('.ll-fullscreen-exit').getBoundingClientRect();document.dispatchEvent(new PointerEvent('pointermove',{clientX:r.left+r.width/2,clientY:r.top+r.height/2+${dy}}));})()`;
  assert.ok(await evaluate(`(()=>{const a=document.querySelector('.ll-fullscreen-exit').getBoundingClientRect(),b=document.querySelector('.ll-fullscreen-play').getBoundingClientRect();return Math.hypot(a.x-b.x,a.y-b.y)>400;})()`),'play button is beyond the pointer light reach of the exit button');
  await evaluate(pointAtExit(0));
  await until(`+document.querySelector('.ll-fullscreen-exit').style.getPropertyValue('--ll-light')>0.9`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-play').style.getPropertyValue('--ll-light')`),'0','glass beyond the pointer light reach is unlit');
  const distantStyle = await evaluate(`document.querySelector('.ll-fullscreen-play').getAttribute('style')`);
  await evaluate(pointAtExit(4));
  await until(`document.querySelector('.ll-fullscreen-exit').style.getPropertyValue('--ll-py')!=='50.0%'`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-play').getAttribute('style')`),distantStyle,'distant glass is left alone while the pointer moves elsewhere');
  await evaluate(`document.dispatchEvent(new PointerEvent('pointerout',{relatedTarget:null}))`);
  await until(`document.querySelector('.ll-fullscreen-exit').style.getPropertyValue('--ll-light')===''`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen-play').style.getPropertyValue('--ll-light')`),'','pointer leaving the window clears the light on every surface');
  await evaluate(`document.querySelector('.ll-fullscreen-timeline input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  assert.equal(await evaluate(`!!document.querySelector('.ll-fullscreen')`),false,'Escape inside the full screen dialog exits it');
  assert.equal(await evaluate(`document.querySelector('.ll-player')===mainPlayerBefore && !!document.querySelector('.main-view-container > #liquid-lyrics-overlay')`),true,'restores original main player');
  assert.equal(await evaluate(`document.querySelectorAll('.ll-fullscreen-controls').length`),0,'controls cleaned up');
  await evaluate(`fixture.view.unmount(); fixture.view.enterFullscreen(); window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));`);
  assert.equal(await evaluate(`document.querySelector('#liquid-lyrics-overlay')===null`),true,'closed-origin fullscreen returns to Spotify');
  assert.equal(await evaluate(`document.getElementById('original').style.display`),'flex','host content restored');
  await evaluate(`fixture.view.mount(); HTMLElement.prototype.requestFullscreen=originalRequestFullscreen;`);
  await command('Runtime.evaluate',{expression:'fixture.view.enterFullscreen()',userGesture:true});
  await wait(400); await until(`document.fullscreenElement===document.querySelector('#liquid-lyrics-overlay')`);
  assert.equal(await evaluate(`document.fullscreenElement===document.querySelector('#liquid-lyrics-overlay')`),true,'real browser fullscreen enters on user activation');
  await evaluate('fixture.openImport()');
  await until(`!!document.querySelector('.ll-lyrics-drop:enabled')`);
  await evaluate(`document.querySelector('.ll-lyrics-paste').focus()`);
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['Fixture'], 'lyrics.txt'));
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', {clipboardData:transfer, bubbles:true}));
  })()`);
  await until(`!!document.fullscreenElement?.querySelector('.ll-import-row')`);
  await evaluate(`document.querySelector('.ll-lyrics-file .ll-settings-close').click()`);
  for (const pick of [false, true]) {
    await evaluate(`fixture.openImport()`);
    await until(`document.querySelector('.ll-lyrics-drop:enabled') !== null`);
    // Intercept only the OS dialog; the app handles the fullscreen transition.
    await evaluate(`(() => {
      document.addEventListener('click', function intercept(event) {
        if (!event.target.matches('.ll-lyrics-picker')) return;
        document.removeEventListener('click', intercept, true);
        event.preventDefault();
      }, true);
      document.querySelector('.ll-lyrics-drop').click();
    })()`);
    await until(`!document.fullscreenElement && document.querySelector('.ll-lyrics-file')?.closest('.ll-settings-backdrop')?.parentElement === document.body`);
    assert.equal(await evaluate(`fixture.view.getIsVisible() && !document.querySelector('.ll-fullscreen') &&
      !!document.querySelector('#liquid-lyrics-overlay .ll-lyrics-picker, body > .ll-lyrics-picker')`),
      true, 'native chooser returns to main lyrics');
    await evaluate(`(() => {
      const input = document.querySelector('.ll-lyrics-picker');
      if (${pick}) {
        const transfer = new DataTransfer();
        transfer.items.add(new File(['Test'], 'fixture.txt'));
        input.files = transfer.files;
      }
      input.dispatchEvent(new Event('${pick ? 'change' : 'cancel'}'));
    })()`);
    await until(`!document.querySelector('.ll-lyrics-picker') && !!document.querySelector('${pick ? '.ll-import-row' : '.ll-lyrics-drop:enabled'}')`);
    await evaluate(`document.querySelector('.ll-lyrics-file .ll-settings-close').click()`);
    assert.equal(await evaluate(`fixture.view.getIsVisible() && !document.fullscreenElement && !!document.querySelector('#liquid-lyrics-overlay')`),
      true, 'closing import leaves main lyrics visible');
    if (!pick) await evaluate('fixture.view.unmount()');
    await command('Runtime.evaluate',{expression:'fixture.view.enterFullscreen()',userGesture:true});
    await until(`!!document.fullscreenElement?.matches('#liquid-lyrics-overlay')`);
  }
  // Full screen draws only the full-screen element, so a sheet outside it would stay hidden.
  const settingsForming = await evaluate(`(()=>{fixture.setLiquidGlassOn(true);const c=document.querySelector('.ll-fullscreen-exit');c.focus();fixture.openSettings();const s=document.querySelector('.ll-settings'),r=s.getBoundingClientRect(),b=c.getBoundingClientRect();return{morphing:s.classList.contains('ll-morphing'),gap:Math.hypot(r.left+r.width/2-b.left-b.width/2,r.top+r.height/2-b.top-b.height/2),offsetTop:s.offsetTop,sheet:[r.left,r.top,r.width,r.height].map(Math.round),control:[b.left,b.top,b.width,b.height].map(Math.round)};})()`);
  assert.ok(settingsForming.morphing && settingsForming.gap < 2, `settings grow out of the control that opened them: ${JSON.stringify(settingsForming)}`);
  const idleAction = `(() => {
    const button = document.querySelector('.ll-settings-action:not(:disabled)');
    const rim = getComputedStyle(button, '::before');
    return [getComputedStyle(button).backdropFilter, rim.backdropFilter, rim.boxShadow];
  })()`;
  const openingRim = await evaluate(idleAction);
  await until(`!document.querySelector('.ll-settings').classList.contains('ll-morphing')`);
  assert.deepEqual(await evaluate(idleAction), openingRim, 'idle button rim stays stable when settings finishes opening');
  assert.deepEqual(openingRim.slice(0, 2), ['none', 'none'], 'idle actions do not refract the changing sheet backdrop');
  const settingsSettled = await evaluate(`(()=>{const s=document.querySelector('.ll-settings'),r=s.getBoundingClientRect();return{offsetTop:s.offsetTop,centerGap:Math.abs(r.top+r.height/2-innerHeight/2),hasSurface:!!document.querySelector('.ll-morph-surface')};})()`);
  assert.ok(settingsSettled.offsetTop === settingsForming.offsetTop && settingsSettled.centerGap < 2 && !settingsSettled.hasSurface,
    `settings stay centered with zero vertical shift after opening: ${JSON.stringify({ settingsForming, settingsSettled })}`);
  assert.equal(await evaluate("document.fullscreenElement.contains(document.querySelector('.ll-settings-backdrop'))"),true,'settings open on top of full screen');
  await evaluate(`document.dispatchEvent(new Event('fullscreenchange'))`);
  assert.ok(await evaluate(`document.activeElement.id === 'll-settings-title' &&
    getComputedStyle(document.querySelector('.ll-settings-close')).outlineStyle === 'none'`),
    'late fullscreenchange preserves settings title focus without adding a ring to Close');
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  assert.ok(await evaluate(`document.activeElement.matches('.ll-settings-close:focus-visible') &&
    getComputedStyle(document.activeElement).outlineStyle === 'solid' &&
    document.activeElement.style.getPropertyValue('--ll-lens').includes('web-glass-lens-') &&
    getComputedStyle(document.activeElement, '::before').backdropFilter.includes('web-glass-lens-')`), 'Tab visibly focuses Close and activates its glass lens');
  await evaluate('document.exitFullscreen()');
  await wait(200); await until(`document.querySelector('.ll-fullscreen')===null && fixture.view.getIsVisible()`);
  assert.equal(await evaluate(`document.querySelector('.ll-fullscreen')===null && fixture.view.getIsVisible()`),true,'browser exit restores main view');
  assert.equal(await evaluate("document.querySelector('.ll-settings-backdrop')?.parentElement===document.body"),true,'open settings move out when full screen ends');
  await evaluate('fixture.closeSettings()');
  const settingsClosing = await evaluate(`(()=>{const b=document.querySelector('.ll-settings-backdrop');return{shown:!!b,closing:b?.classList.contains('ll-settings-closing'),inert:b?.querySelector('.ll-settings').inert};})()`);
  assert.ok(settingsClosing.shown && settingsClosing.closing && settingsClosing.inert, `closed settings shrink away without taking input: ${JSON.stringify(settingsClosing)}`);
  await until(`document.querySelector('.ll-settings-backdrop')===null`);
  assert.equal(await evaluate(`document.querySelector('.ll-settings-backdrop')`), null, 'closed settings are removed once they have shrunk away');
  const liquidGlassSwitch = `[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Liquid Glass').querySelector('.ll-settings-switch')`;
  const debugSwitch = `[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Debug logging').querySelector('.ll-settings-switch')`;
  const sheetGlass = `getComputedStyle(document.querySelector('.ll-settings')).backdropFilter`;
  await evaluate(`fixture.setLiquidGlassOn(false);localStorage.removeItem('liquid-lyrics:liquid-glass');fixture.openSettings()`);
  assert.equal(await evaluate(`document.querySelector('.ll-settings').classList.contains('ll-morphing')`), false, 'with the experiment off, settings open as before');
  assert.equal(await evaluate(`[...document.querySelectorAll('.ll-settings-label')].some(l => l.textContent === 'Glass pop-out menus' || l.textContent === 'Clear glass menus')`), false, 'separate pop-out and clear glass switches are replaced by the single Liquid Glass switch');
  assert.ok(await evaluate(`${liquidGlassSwitch}.getAttribute('aria-checked') === 'false' && ${sheetGlass}.includes('brightness(0.9)') && !document.querySelector('.ll-glass-switch') && !document.querySelector('.ll-glass-segmented')`),
    'Liquid Glass is off by default with classic grey glass and plain controls');
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await evaluate(`${liquidGlassSwitch}.click()`);
  await until(`${sheetGlass}.includes('web-glass-lens-')`);
  const settingsClose = await evaluate(`(() => {
    const r = document.querySelector('.ll-settings-close').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', ...settingsClose });
  await until(`(() => {
    const b = document.querySelector('.ll-settings-close');
    return b.style.getPropertyValue('--ll-lens').includes('web-glass-lens-') &&
      getComputedStyle(b, '::before').backdropFilter.includes('web-glass-lens-') &&
      Number(b.style.getPropertyValue('--ll-light')) > 0;
  })()`);
  const noButtonGlass = `b => ['--ll-lens', '--ll-light', '--ll-light-angle', '--ll-px', '--ll-py']
    .every(name => !b.style.getPropertyValue(name))`;
  assert.ok(await evaluate(`[...document.querySelectorAll('.ll-settings-action')].every(${noButtonGlass})`),
    'hovering Close leaves idle Settings actions without lenses or pointer lighting');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.ll-settings-body')).scrollbarWidth`),
    'thin', 'settings keeps the original scrollbar width');
  assert.ok(await evaluate(`localStorage.getItem('liquid-lyrics:liquid-glass') === 'on' && document.documentElement.classList.contains('ll-liquid-glass') && ${sheetGlass}.includes('brightness(0.38)') && !!document.querySelector('.ll-glass-switch') && !!document.querySelector('.ll-glass-segmented')`),
    'turning Liquid Glass on enables clear glass menus, glass switches, and glass segmented controls live');
  // The switch's knob is the slider's lens: a press lifts it clear in place, and the change carries it across.
  const knobState = `(()=>{const t=${debugSwitch},k=t.querySelector('.ll-glass-thumb'),r=k.getBoundingClientRect(),b=t.getBoundingClientRect();return{lift:Number(k.style.getPropertyValue('--ll-thumb-lift')),knob:Number(k.style.getPropertyValue('--ll-knob')),on:Number(t.style.getPropertyValue('--ll-switch-on')),x:r.left+r.width/2-b.left,lens:getComputedStyle(k).backdropFilter};})()`;
  const knobRest = await evaluate(`(()=>{const t=${debugSwitch};t.scrollIntoView({block:'center'});const b=t.getBoundingClientRect();return{x:b.left+b.width/2,y:b.top+b.height/2,state:${knobState}};})()`);
  assert.ok(knobRest.state.knob > .99 && knobRest.state.lift === 0 && knobRest.state.on === 0 && Math.abs(knobRest.state.x - 12) < 1,
    `an off switch shows a solid knob at its start: ${JSON.stringify(knobRest)}`);
  const { knobHeld, knobCrossing } = await withAnimationClock(async clock => {
    await command('Input.dispatchMouseEvent',{type:'mousePressed',x:knobRest.x,y:knobRest.y,button:'left',clickCount:1});
    const lifted = await clock.stepUntil(`${knobState}.lift > .9`, 50);
    assert.equal(lifted, true, 'a held switch reaches lifted state within 50 stepped frames');
    const held = await evaluate(knobState);
    await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:knobRest.x,y:knobRest.y,button:'left',clickCount:1});
    const crossing = await clock.step(knobState, 22);
    return { knobHeld: held, knobCrossing: crossing };
  });
  assert.ok(knobHeld.knob < .05 && Math.abs(knobHeld.x - 12) < 1 && knobHeld.lens.includes('url('),
    `a held switch lifts its knob into a clear lens where it is: ${JSON.stringify(knobHeld)}`);
  assert.ok(knobCrossing.some(f => f.x > 16 && f.x < 24 && f.lift > .5 && f.on > .1 && f.on < .9),
    `the knob crosses lifted while the on colour fills in: ${JSON.stringify(knobCrossing.slice(0, 8))}`);
  await until(`(s=>s.lift===0&&s.on===1)(${knobState})`);
  const knobOn = await evaluate(knobState);
  assert.ok(knobOn.knob > .99 && Math.abs(knobOn.x - 28) < 1, `and settles as a solid knob at the end: ${JSON.stringify(knobOn)}`);
  await evaluate(`${debugSwitch}.click()`);
  const showButton = `[...document.querySelectorAll('.ll-settings-action')].find(b=>b.textContent==='Show')`;
  const notesForming = await evaluate(`(()=>{const b=${showButton}.getBoundingClientRect();${showButton}.click();{const n=document.querySelector('.ll-update-notice'),r=n.getBoundingClientRect(),inset=/inset\\((\\S+)px (\\S+)px/.exec(n.style.clipPath);return{settings:!!document.querySelector('.ll-settings-backdrop'),morphing:n.classList.contains('ll-morphing'),gap:Math.hypot(r.left+r.width/2-b.left-b.width/2,r.top+r.height/2-b.top-b.height/2),width:inset?r.width-2*parseFloat(inset[2]):r.width,button:b.width};}})()`);
  assert.ok(!notesForming.settings && notesForming.morphing && notesForming.gap < 2 && Math.abs(notesForming.width - notesForming.button) < 2,
    `the update notes grow out of the Show button, and Settings hands over to them: ${JSON.stringify(notesForming)}`);
  await until(`!document.querySelector('.ll-update-notice').classList.contains('ll-morphing')`);
  await evaluate('fixture.closeNotes()');
  await evaluate('fixture.openSettings()');
  await until(`!document.querySelector('.ll-settings').classList.contains('ll-morphing')`);
  await evaluate(`${liquidGlassSwitch}.click()`);
  assert.ok(await evaluate(`!document.querySelector('.ll-settings .ll-glass-press') &&
    [...document.querySelectorAll('.ll-settings-close, .ll-settings-action')].every(${noButtonGlass})`),
    'classic mode releases button lenses, lighting and press behavior');
  assert.ok(await evaluate(`localStorage.getItem('liquid-lyrics:liquid-glass') === 'off' && !document.documentElement.classList.contains('ll-liquid-glass') && ${sheetGlass}.includes('brightness(0.9)') && !document.querySelector('.ll-glass-switch') && !document.querySelector('.ll-glass-segmented')`),
    'turning Liquid Glass off restores classic grey glass and plain controls live');
  await evaluate('fixture.closeSettings()');
  assert.equal(await evaluate(`document.querySelector('.ll-settings-backdrop')`), null, 'with the experiment off, settings close at once');
  // Toggling romanization settings must leave non-romanized songs untouched, while still updating romanized ones.
  await evaluate(`(() => {
    localStorage.removeItem('liquid-lyrics:romanization');
    localStorage.removeItem('liquid-lyrics:auto-romanize');
    localStorage.removeItem('liquid-lyrics:romanization-position');
    localStorage.removeItem('liquid-lyrics:romanization-swap');
    fixture.view.setLyrics(fixture.fixture('word'));
    fixture.setProgress(12500);
  })()`);
  await until("!!document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)')");
  await evaluate(`(() => {
    window.__romanCheckLine = document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)');
    window.__romanCheckGroup = fixture.view.player.currentLyricGroups[0];
    fixture.openSettings();
    const rowSwitch = label => [...document.querySelectorAll('.ll-settings-row')]
      .find(row => row.querySelector('.ll-settings-label')?.textContent === label)
      .querySelector('.ll-settings-switch');
    const positionButton = label => [...document.querySelectorAll('.ll-settings-segmented button')]
      .find(button => button.textContent === label);
    rowSwitch('Show romanization').click();
    window.__romanSavedOff = localStorage.getItem('liquid-lyrics:romanization');
    rowSwitch('Show romanization').click();
    positionButton('Above').click();
    positionButton('Below').click();
    rowSwitch('Romanization as main lyrics').click();
    rowSwitch('Romanization as main lyrics').click();
  })()`);
  assert.equal(await evaluate('window.__romanSavedOff'), 'off', 'romanization setting still saves on non-romanized tracks');
  assert.equal(await evaluate("document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)') === window.__romanCheckLine && fixture.view.player.currentLyricGroups[0] === window.__romanCheckGroup"),
    true, 'toggling romanization on a non-romanized track does not rebuild lyrics');
  await evaluate('fixture.view.setLyrics(fixture.romanizedFixture()); fixture.setProgress(1500)');
  await until("fixture.view.player.currentLyricGroups[0]?.mainLine.getLine().words[0]?.romanWord === 'kimi'");
  await evaluate(`(() => {
    window.__romanizedLineBefore = document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)');
    [...document.querySelectorAll('.ll-settings-segmented button')].find(button => button.textContent === 'Below').click();
  })()`);
  assert.equal(await evaluate("document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)') === window.__romanizedLineBefore"),
    true, 'clicking the active romanization position does not rebuild lyrics');
  await evaluate(`[...document.querySelectorAll('.ll-settings-segmented button')].find(button => button.textContent === 'Above').click()`);
  assert.equal(await evaluate("fixture.view.player.currentLyricGroups[0]?.mainLine.getLine().words[0]?.ruby?.[0]?.word"),
    'kimi', 'changing romanization position rebuilds romanized lyrics');
  // The chosen position is a white pill that slides between the labels as the slider's lens when Liquid Glass is on.
  await evaluate(`fixture.setLiquidGlassOn(true)`);
  // GlassSegmented attaches the face synchronously but draws its first inset on the next frame.
  await until(`document.querySelector('.ll-glass-segmented .ll-segmented-face')?.style.clipPath.startsWith('inset(')`);
  const pillState = `(()=>{const g=document.querySelector('.ll-glass-segmented'),f=g.querySelector('.ll-segmented-face'),l=g.querySelector('.ll-glass-thumb'),m=/inset\\(([-\\d.]+)px ([-\\d.]+)px ([-\\d.]+)px ([-\\d.]+)px/.exec(f.style.clipPath),w=g.offsetWidth,left=+m[4],right=w-+m[2];return{center:(left+right)/2,width:right-left,lift:Number(l.style.getPropertyValue('--ll-thumb-lift')),lens:Number(l.style.opacity),face:Number(f.style.getPropertyValue('--ll-face'))};})()`;
  const cellOf = label => `(b=>({center:b.offsetLeft+b.offsetWidth/2,width:b.offsetWidth}))([...document.querySelectorAll('.ll-settings-segmented button')].find(b=>b.textContent===${JSON.stringify(label)}))`;
  const [above, below] = [await evaluate(cellOf('Above')), await evaluate(cellOf('Below'))];
  // The position just changed to Above, so the pill may still be on its way there.
  const restingAt = cell => `(s=>s.lift===0&&Math.abs(s.center-${cell.center})<.05&&Math.abs(s.width-${cell.width})<.05)(${pillState})`;
  await until(restingAt(above));
  const pillRest = await evaluate(pillState);
  assert.ok(Math.abs(pillRest.center - above.center) < 1 && Math.abs(pillRest.width - above.width) < 1 && pillRest.lens === 0,
    `the pill rests under the chosen position, with no lens: ${JSON.stringify({ pillRest, above })}`);
  const belowPoint = await evaluate(`(()=>{const b=[...document.querySelectorAll('.ll-settings-segmented button')].find(b=>b.textContent==='Below');b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  assert.equal(await evaluate(`document.querySelector('.ll-glass-segmented .ll-segmented-face').textContent`), '',
    'the lens must not carry a second copy of the position labels across the buttons');
  const labelScale = `Number(getComputedStyle(document.querySelector('.ll-glass-segmented button[aria-pressed=true] span')).scale) || 1`;
  const { pillHeld, pillCrossing } = await withAnimationClock(async clock => {
    await command('Input.dispatchMouseEvent',{type:'mousePressed',x:belowPoint.x,y:belowPoint.y,button:'left',clickCount:1});
    const lifted = await clock.stepUntil(`${pillState}.lift > .9`, 50);
    assert.equal(lifted, true, 'a held segmented pill reaches lifted state within 50 stepped frames');
    const held = await evaluate(pillState);
    assert.ok(await evaluate(labelScale) > 1.1, 'the lifted lens magnifies the selected label');
    await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:belowPoint.x,y:belowPoint.y,button:'left',clickCount:1});
    const crossing = await clock.step(pillState, 26);
    return { pillHeld: held, pillCrossing: crossing };
  });
  assert.ok(Math.abs(pillHeld.center - above.center) < 1 && pillHeld.lens === 1 && pillHeld.face < .9,
    `a press lifts the pill into a lens where it is: ${JSON.stringify(pillHeld)}`);
  const between = (x, a, b) => x > Math.min(a, b) + 4 && x < Math.max(a, b) - 4;
  assert.ok(pillCrossing.some(f => between(f.center, above.center, below.center) && f.lift > .5),
    `the pill crosses to the new position still lifted: ${JSON.stringify(pillCrossing.slice(0, 8))}`);
  await until(restingAt(below));
  const pillSettled = await evaluate(pillState);
  assert.equal(await evaluate(labelScale), 1, 'the label returns to normal size when the pill settles');
  assert.ok(Math.abs(pillSettled.center - below.center) < 1 && Math.abs(pillSettled.width - below.width) < 1 && pillSettled.lens === 0 &&
    await evaluate(`[...document.querySelectorAll('.ll-settings-segmented button')].find(b=>b.textContent==='Below').getAttribute('aria-pressed')`) === 'true',
    `and settles under it at its width: ${JSON.stringify({ pillSettled, below })}`);
  await evaluate(`[...document.querySelectorAll('.ll-settings-segmented button')].find(b=>b.textContent==='Above').click()`);
  await until(restingAt(above));
  await evaluate(`fixture.setLiquidGlassOn(false);localStorage.removeItem('liquid-lyrics:liquid-glass')`);
  await evaluate(`[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Show romanization').querySelector('.ll-settings-switch').click()`);
  assert.equal(await evaluate("fixture.view.player.currentLyricGroups[0]?.mainLine.getLine().words[0]?.ruby"),
    undefined, 'turning romanization off removes it from romanized lyrics');
  assert.equal(await evaluate("document.querySelector('.ll-credits')?.textContent.includes('Romanization by Apple Music')"),
    false, 'turning romanization off removes the Apple Music romanization credit');
  await evaluate(`[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Show romanization').querySelector('.ll-settings-switch').click();
    fixture.view.setLyrics({ source: 'lrclib', instrumental: false, romanization: 'liquid-lyrics', lines: [
      { text: '보고 싶다', timing: 'line', startMs: 1000, endMs: 3000, agent: null, roman: 'bogo sipda',
        segments: [{ text: '보고 싶다', startMs: null, endMs: null, role: null }] },
      { text: '너무 보고 싶어', timing: 'line', startMs: 4000, endMs: 6000, agent: null, roman: 'neomu bogo sipeo',
        segments: [{ text: '너무 보고 싶어', startMs: null, endMs: null, role: null }] },
    ] });
    fixture.setProgress(1500);`);
  await until("document.querySelector('[data-amll-role=\"romanization\"]')?.textContent === 'bogo sipda'");
  assert.equal(await evaluate("document.querySelector('.ll-credits')?.textContent.includes('Romanization by Liquid Lyrics')"),
    true, 'Liquid Lyrics romanization shows its own credit line when enabled');
  const readLineRomanPos = () => evaluate(`(() => {
    const line = document.querySelector('.ll-player .FmKaba_lyricLine:has(.FmKaba_lyricMainLine)');
    const main = line.querySelector('.FmKaba_lyricMainLine:not(.FmKaba_lyricMainLineDim)');
    const dim = line.querySelector('.FmKaba_lyricMainLineDim');
    const roman = line.querySelector('[data-amll-role="romanization"]');
    const mainRect = main.getBoundingClientRect();
    const padTop = parseFloat(getComputedStyle(main).paddingTop) || 0;
    const padBottom = parseFloat(getComputedStyle(main).paddingBottom) || 0;
    const romanRect = roman.getBoundingClientRect();
    const dimRect = dim?.getBoundingClientRect();
    return {
      romanTop: romanRect.top,
      romanBottom: romanRect.bottom,
      mainTextTop: mainRect.top + padTop,
      mainTextBottom: mainRect.bottom - padBottom,
      dimDeltaY: dimRect ? Math.abs(dimRect.top - mainRect.top) : 0,
      dimDeltaX: dimRect ? Math.abs(dimRect.left - mainRect.left) : 0,
    };
  })()`);
  const aboveLinePos = await readLineRomanPos();
  assert.ok(aboveLinePos.romanTop < aboveLinePos.mainTextTop && aboveLinePos.romanBottom <= aboveLinePos.mainTextTop + 2,
    `Above mode places line-level romanization above the lyric line: ${JSON.stringify(aboveLinePos)}`);
  assert.ok(aboveLinePos.dimDeltaY <= 1 && aboveLinePos.dimDeltaX <= 1,
    `Above mode keeps the dim copy aligned with the main line: ${JSON.stringify(aboveLinePos)}`);
  await evaluate(`[...document.querySelectorAll('.ll-settings-segmented button')].find(button => button.textContent === 'Below').click()`);
  await until("!document.getElementById('liquid-lyrics-overlay').classList.contains('ll-roman-above') && document.querySelector('.ll-player .FmKaba_lyricLine:has(.FmKaba_lyricMainLine) [data-amll-role=\"romanization\"]')?.textContent === 'bogo sipda'");
  const belowLinePos = await readLineRomanPos();
  assert.ok(belowLinePos.romanTop >= belowLinePos.mainTextBottom - 2,
    `Below mode places line-level romanization below the lyric line: ${JSON.stringify(belowLinePos)}`);
  // Turning off Liquid Lyrics romanizer hides auto-generated romanization while leaving official Apple romanization untouched.
  await evaluate(`[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Liquid Lyrics romanizer').querySelector('.ll-settings-switch').click()`);
  await until("fixture.view.player.currentLyricGroups[0]?.mainLine.getLine().romanLyric === ''");
  assert.equal(await evaluate("document.querySelector('.ll-credits')?.textContent.includes('Romanization by Liquid Lyrics')"),
    false, 'disabling Liquid Lyrics romanizer removes its credit and hides auto romanization');
  await evaluate(`fixture.view.setLyrics(fixture.romanizedFixture()); fixture.setProgress(1500);`);
  await until("fixture.view.player.currentLyricGroups[0]?.mainLine.getLine().words[0]?.romanWord === 'kimi'");
  await evaluate(`(() => {
    window.__appleBeforeAutoToggle = document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)');
    [...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Liquid Lyrics romanizer').querySelector('.ll-settings-switch').click();
  })()`);
  assert.equal(await evaluate("document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)') === window.__appleBeforeAutoToggle && document.querySelector('.ll-credits')?.textContent.includes('Romanization by Apple Music')"),
    true, 'toggling Liquid Lyrics romanizer leaves Apple Music romanization untouched without rebuilding');
  await until("[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Japanese dictionary')?.querySelector('.ll-settings-action')?.textContent === 'Download'");
  assert.equal(await evaluate("![...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Japanese dictionary').hidden"),
    true, 'Japanese dictionary row is visible with Download button when Liquid Lyrics romanizer is on');
  await evaluate(`[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Liquid Lyrics romanizer').querySelector('.ll-settings-switch').click()`);
  assert.equal(await evaluate("[...document.querySelectorAll('.ll-settings-row')].find(row => row.querySelector('.ll-settings-label')?.textContent === 'Japanese dictionary').hidden"),
    true, 'Japanese dictionary row hides when Liquid Lyrics romanizer is off and no dictionary is stored');
  await evaluate(`(() => {
    delete window.__romanCheckLine;
    delete window.__romanCheckGroup;
    delete window.__romanSavedOff;
    delete window.__romanizedLineBefore;
    delete window.__appleBeforeAutoToggle;
    localStorage.removeItem('liquid-lyrics:romanization');
    localStorage.removeItem('liquid-lyrics:auto-romanize');
    localStorage.removeItem('liquid-lyrics:romanization-position');
    localStorage.removeItem('liquid-lyrics:romanization-swap');
    fixture.closeSettings();
  })()`);
  // The app checks below are not about the update notice, which would cover them and take Escape.
  // A seen version above every test build keeps it away until its own checks.
  const seenVersion = "localStorage.getItem('liquid-lyrics:seen-version')";
  await evaluate("localStorage.setItem('liquid-lyrics:seen-version', '99.0.0')");
  for (const mode of ['?modern', '?legacy', '?detached']) {
    await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/app${mode}` });
    await until('!!globalThis.Spicetify?.Player?.data && !!window.appFixture');
    if (mode === '?detached') {
      await wait(150);
      assert.equal(await evaluate("document.querySelectorAll('.ll-toggle').length"), 0, 'fallback starts detached');
      await evaluate('appFixture.mountControls()');
    }
    await until("document.querySelectorAll('.ll-toggle').length === 1 && document.querySelector('.ll-toggle')?.dataset.tooltip === 'Liquid Lyrics'");
    assert.equal(await evaluate("document.querySelectorAll('.ll-toggle').length"), 1, `${mode}: one visible button`);
    assert.equal(await evaluate("document.querySelector('.ll-toggle').getAttribute('aria-pressed')"), 'true', 'initial active state');
    assert.equal(await evaluate("document.querySelector('.ll-toggle').dataset.tooltip"), 'Liquid Lyrics', 'tooltip retained');
    assert.equal(await evaluate("document.querySelector('.ll-toggle').getBoundingClientRect().width"), 32, 'button has visible bounds');
    await evaluate("document.querySelector('.ll-toggle').click()");
    assert.equal(await evaluate('appFixture.history.location.pathname'), '/', 'button closes lyric route');
    await evaluate('appFixture.mountControls()');
    await until("document.querySelectorAll('.ll-toggle').length === 1");
    assert.equal(await evaluate("document.querySelectorAll('.ll-toggle').length"), 1, 'controls replacement restores one button');
    assert.equal(await evaluate("document.querySelector('.ll-toggle').getAttribute('aria-pressed')"), 'false', 'replacement preserves inactive state');
    assert.equal(await evaluate("document.querySelectorAll('[data-testid=control-button-queue]').length"), 1, 'native queue control preserved');
    await evaluate("document.querySelector('.ll-toggle').click()");
    assert.equal(await evaluate('appFixture.history.location.pathname'), '/liquid-lyrics', 'remounted button opens view');
    await evaluate("appFixture.mountControls('alternate')");
    await until("document.querySelectorAll('.ll-toggle').length === 1");
    assert.equal(await evaluate("document.querySelectorAll('.ll-toggle').length"), 1, 'mounts beside miniplayer if lyrics control is absent');
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'l',ctrlKey:true,altKey:true}))");
    assert.equal(await evaluate('appFixture.history.location.pathname'), '/', 'keyboard shortcut still closes view');
  }
  for (const mode of ['', '?fallback=1', '?topbar=1']) {
    await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/app${mode}` });
    await until('window.appFixture?.registerCalls() > 0 && appFixture.registrations.length > 0');
    assert.equal(await evaluate('appFixture.registerCalls()'), 1, 'button registered once');
    assert.equal(await evaluate("appFixture.registrations[0].element.getAttribute('aria-pressed')"), String(!mode.includes('fallback')), 'initial route state');
    if (!mode.includes('fallback')) await evaluate('appFixture.registrations[0].element.click()');
    await evaluate('appFixture.registrations[0].element.click()');
    await wait(100); await until("document.querySelectorAll('#liquid-lyrics-overlay').length === 1");
    assert.equal(await evaluate("document.querySelectorAll('#liquid-lyrics-overlay').length"), 1, 'button opens one view');
    assert.equal(await evaluate("appFixture.registrations[0].element.getAttribute('aria-pressed')"), 'true', 'button active');
    const icon = await evaluate("appFixture.registrations[0].element.querySelector('svg').getBoundingClientRect().toJSON()");
    assert.equal(icon.width, 24); assert.equal(icon.height, 24);
    if (mode === '') {
      const shot = await command('Page.captureScreenshot', { format: 'png' });
      await writeFile(resolve(out, 'icon.png'), Buffer.from(shot.data, 'base64'));
    }
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
    assert.equal(await evaluate("appFixture.registrations[0].element.getAttribute('aria-pressed')"), 'false', 'Escape updates button');
    assert.equal(await evaluate("document.querySelector('#original').style.display"), 'flex', 'host restored');
  }
  await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/app?credits` });
  await until('window.appFixture?.registerCalls() > 0');
  const firstId = '1'.repeat(22), secondId = '2'.repeat(22), thirdId = '3'.repeat(22);
  await evaluate(`appFixture.changeTrack('${firstId}')`);
  await until(`appFixture.creditRequests.has('spotify:track:${firstId}')`);
  assert.equal(await evaluate(`document.querySelector('.ll-credits-source')?.textContent`), 'Provided by LRCLIB');
  await evaluate(`appFixture.changeTrack('${secondId}')`);
  await until(`appFixture.creditRequests.has('spotify:track:${secondId}')`);
  await evaluate(`appFixture.finishCredits('${firstId}', 'Stale Writer')`);
  await wait(50);
  assert.equal(await evaluate(`!!document.querySelector('.ll-credits-writers')`), false, 'stale track writers ignored');
  await until(`!!document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)')`);
  await evaluate(`document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)').dataset.creditFixture = 'current'`);
  await evaluate(`appFixture.finishCredits('${secondId}', 'Current Writer')`);
  await until(`document.querySelector('.ll-credits-writers')?.textContent === 'Current Writer'`);
  assert.equal(await evaluate(`document.querySelector('.ll-credits-source')?.textContent`), 'Provided by LRCLIB');
  assert.equal(await evaluate(`document.querySelector('.FmKaba_lyricLine:has(.FmKaba_lyricMainLine)').dataset.creditFixture`),
    'current', 'late credits do not recreate lyric lines');
  await evaluate(`appFixture.changeTrack('${thirdId}', 'With writers')`);
  await until(`document.querySelector('.ll-credits-writers')?.textContent === 'Provider Writer'`);
  assert.equal(await evaluate(`appFixture.creditRequests.size`), 2, 'existing writer metadata skips native requests');
  await command('Emulation.setDeviceMetricsOverride', { width: 1600, height: 964, deviceScaleFactor: 1, mobile: false });
  const linkedId = '4'.repeat(22), artistId = '5'.repeat(22), secondArtistId = '6'.repeat(22), albumId = '7'.repeat(22);
  await evaluate(`(() => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 10;
    appFixture.changeTrack('${linkedId}', 'With writers', {metadata:{image_url:canvas.toDataURL()},
      album:{name:'Album fixture',uri:'spotify:album:${albumId}'},
      artists:[{name:'First artist',uri:'spotify:artist:${artistId}'},{name:'Second artist',uri:'spotify:artist:${secondArtistId}'}]});
  })()`);
  await until(`document.querySelector('.ll-track-panel')?.hidden === false`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-artist').textContent`), 'First artist, Second artist — Album fixture');
  assert.equal(await evaluate(`document.querySelector('.ll-track-album').textContent`), 'Album fixture');
  assert.equal(await evaluate(`document.querySelector('.ll-track-panel [title]')`), null, 'metadata does not repeat in native tooltips');
  await evaluate(`document.querySelector('.ll-track-title a').click()`);
  assert.equal(await evaluate('appFixture.history.location.pathname'), `/track/${linkedId}`, 'title navigates to the track');
  assert.equal(await evaluate(`!!document.querySelector('#liquid-lyrics-overlay')`), false, 'navigation unmounts the lyric overlay');
  assert.equal(await evaluate(`document.querySelector('#original').style.display`), 'flex', 'track navigation restores the host');
  for (const [index, artist] of [artistId, secondArtistId].entries()) {
    await evaluate(`appFixture.history.push('/liquid-lyrics')`);
    await until(`document.querySelector('.ll-track-panel')?.hidden === false`);
    await evaluate(`document.querySelectorAll('.ll-track-artist a')[${index}].focus()`);
    await command('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await command('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    assert.equal(await evaluate('appFixture.history.location.pathname'), `/artist/${artist}`, 'Enter opens the individual artist profile');
    assert.equal(await evaluate(`!!document.querySelector('#liquid-lyrics-overlay')`), false, 'artist navigation unmounts the lyric overlay');
  }
  await evaluate(`appFixture.history.push('/liquid-lyrics')`);
  await until(`document.querySelector('.ll-track-panel')?.hidden === false`);
  await evaluate(`document.querySelector('.ll-track-album a').click()`);
  assert.equal(await evaluate('appFixture.history.location.pathname'), `/album/${albumId}`, 'album navigates to its page');
  assert.equal(await evaluate(`!!document.querySelector('#liquid-lyrics-overlay')`), false, 'album navigation unmounts the lyric overlay');
  await evaluate(`appFixture.history.push('/liquid-lyrics'); appFixture.changeTrack('${'8'.repeat(22)}','With writers',
    {metadata:{album_title:'Metadata album',album_uri:'spotify:album:${albumId}'}})`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-album a').getAttribute('href')`), `https://open.spotify.com/album/${albumId}`, 'metadata album fallback links correctly');
  await evaluate(`appFixture.changeTrack('${'9'.repeat(22)}','With writers',{album:{name:'Unlinked album',uri:'javascript:alert(1)'}})`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-album').textContent`), 'Unlinked album');
  assert.equal(await evaluate(`document.querySelector('.ll-track-album a')`), null, 'invalid album URI stays plain text');
  await evaluate(`appFixture.changeTrack('${'a'.repeat(22)}','With writers')`);
  assert.equal(await evaluate(`document.querySelector('.ll-track-album').hidden`), true, 'missing album clears and hides stale metadata');
  await writeFile(resolve(out, 'report.json'), JSON.stringify({ reports, errors }, null, 2));
  await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/app?modern` });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await evaluate(`window.stockClicks=0; HTMLElement.prototype.requestFullscreen=()=>Promise.reject(new Error('Fixture fallback'));
    const button=document.createElement('button');button.dataset.testid='fullscreen-mode-button';button.innerHTML='<svg><path/></svg>';
    button.addEventListener('click',()=>stockClicks++);document.querySelector('.updated-controls').append(button);
    button.querySelector('path').dispatchEvent(new MouseEvent('click',{bubbles:true}));`);
  await wait(200); await until(`document.querySelectorAll('.ll-fullscreen').length === 1`);
  assert.equal(await evaluate('stockClicks'),0,'stock fullscreen intercepted before Spotify');
  assert.equal(await evaluate(`document.querySelectorAll('.ll-fullscreen').length`),1,'stock fullscreen opens Liquid');
  await evaluate(`document.querySelector('.ll-fullscreen-exit').click(); document.querySelector('[data-testid="fullscreen-mode-button"]').remove();
    const replacementButton=document.createElement('button');replacementButton.dataset.testid='fullscreen-mode-button';document.querySelector('.updated-controls').append(replacementButton);replacementButton.click();`);
  assert.equal(await evaluate(`document.querySelectorAll('.ll-fullscreen-controls').length`),1,'replacement button works without duplicate controls');
  await evaluate(`appFixture.history.push('/')`);
  assert.equal(await evaluate(`document.querySelector('#liquid-lyrics-overlay')===null`),true,'route change cleans fullscreen');
  // Each release up to 1.4.0 was installed under its own path, in localStorage (older Marketplace) or
  // IndexedDB (newer Marketplace). Those paths now hold the loader, so one install is enough.
  const appUrl = `http://127.0.0.1:${server.address().port}/app?modern`;
  const installKey = version => `marketplace:installed:abirwalker/liquid-lyrics/Extension/Build/v${version}/liquid-lyrics.js`;
  const loaderInstall = 'marketplace:installed:abirwalker/liquid-lyrics/Extension/Build/loader.js';
  // A path without a version is not an old release, so it is never removed.
  const unknownInstall = 'marketplace:installed:abirwalker/liquid-lyrics/Extension/liquid-lyrics.js';
  const otherInstall = 'marketplace:installed:someone/other/other.js';
  let installs = [installKey('0.9.0'), installKey('1.10.0'), installKey('1.9.0'), loaderInstall, unknownInstall, otherInstall];
  const record = key => key === loaderInstall ? JSON.stringify({ manifest: { version: '0.1.0' } }) : '{}';
  const seedInstalls = () => evaluate(`(async () => {
    const keys = ${JSON.stringify(installs)};
    localStorage.removeItem('liquid-lyrics:clean-version');
    for (const key of Object.keys(localStorage)) if (key.startsWith('marketplace:')) localStorage.removeItem(key);
    localStorage.removeItem('liquid-lyrics:clean-version');
    localStorage.setItem('marketplace:installed-extensions', JSON.stringify(keys));
    const records = ${JSON.stringify(Object.fromEntries(installs.map(key => [key, record(key)])))};
    for (const key of keys) localStorage.setItem(key, records[key]);
    const opening = indexedDB.open('spicetify-marketplace', 20);
    opening.onupgradeneeded = () => opening.result.createObjectStore('settings', { keyPath: 'key' });
    const db = await new Promise(resolve => { opening.onsuccess = () => resolve(opening.result); });
    const writing = db.transaction('settings', 'readwrite');
    writing.objectStore('settings').clear();
    writing.objectStore('settings').put({ key: 'marketplace:installed-extensions', value: JSON.stringify(keys) });
    for (const key of keys) writing.objectStore('settings').put({ key, value: records[key] });
    await new Promise(resolve => { writing.oncomplete = resolve; });
    db.close();
  })()`);
  const readInstalls = `(async () => {
    const opening = indexedDB.open('spicetify-marketplace');
    const db = await new Promise(resolve => { opening.onsuccess = () => resolve(opening.result); });
    const reading = db.transaction('settings').objectStore('settings').getAll();
    const records = await new Promise(resolve => { reading.onsuccess = () => resolve(reading.result); });
    db.close();
    return JSON.stringify({
      localList: JSON.parse(localStorage.getItem('marketplace:installed-extensions')),
      localRecords: Object.keys(localStorage).filter(key => key.startsWith('marketplace:installed:')).sort(),
      dbList: JSON.parse(records.find(record => record.key === 'marketplace:installed-extensions').value),
      dbRecords: records.map(record => record.key).filter(key => key !== 'marketplace:installed-extensions').sort(),
    });
  })()`;
  const cleanVersion = "localStorage.getItem('liquid-lyrics:clean-version')";
  const expectInstalls = (kept, message) => evaluate(readInstalls).then(state => assert.deepEqual(JSON.parse(state),
    { localList: kept, localRecords: [...kept].sort(), dbList: kept, dbRecords: [...kept].sort() }, message));
  await seedInstalls();
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await until(`(${readInstalls}).then(state => !state.includes('v1.9.0'))`);
  await expectInstalls([loaderInstall, unknownInstall, otherInstall],
    'with the loader installed, every release path is removed; other paths and extensions stay');
  assert.equal(await evaluate(cleanVersion), null, 'a check that removed something runs again next start');
  await command('Page.navigate', { url: appUrl });
  await until(`${cleanVersion} === '1.0.0'`);
  assert.equal(await evaluate(cleanVersion), '1.0.0', 'a check that finds nothing is remembered');
  installs = installs.filter(key => key !== loaderInstall);
  await seedInstalls();
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await until(`(${readInstalls}).then(state => !state.includes('v1.9.0'))`);
  await expectInstalls([installKey('1.10.0'), unknownInstall, otherInstall],
    'without the loader install, the newest release path stays, compared by version rather than text');
  installs = [installKey('1.3.0')];
  await seedInstalls();
  await command('Page.navigate', { url: appUrl });
  await until(`${cleanVersion} === '1.0.0'`);
  await expectInstalls([installKey('1.3.0')], 'an only install is never removed, even from an older release path');

  // The update notice shows after an update: from an older seen version, or from 1.4.0 and older, which
  // stored none but left the copy check's key. It stays unseen until closed or its countdown ends.
  const notice = '.ll-update-backdrop';
  const startApp = async setup => {
    await evaluate(setup);
    await command('Page.navigate', { url: appUrl });
    await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  };
  await startApp("localStorage.setItem('liquid-lyrics:seen-version', '0.9.0')");
  await until(`!!document.querySelector('${notice}')`);
  assert.deepEqual(JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.ll-update-notice h2, .ll-update-notice-version, .ll-update-notice li')].map(node => node.textContent))`)),
    ['Liquid Lyrics updated', 'Version 1.0.0', ...UPDATE_CHANGES], 'update notice names the version and this release\'s changes');
  assert.equal(await evaluate(seenVersion), '0.9.0', 'an update stays unseen while its notice is open');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.ll-update-ring')).animationName"), 'll-update-countdown', 'close button counts down');
  await evaluate("document.querySelector('.ll-update-done').click()");
  assert.equal(await evaluate(`document.querySelector('${notice}')`), null, 'Close removes the update notice');
  assert.equal(await evaluate(seenVersion), '1.0.0', 'closing marks the update seen');
  await startApp('');
  await wait(300);
  assert.equal(await evaluate(`document.querySelector('${notice}')`), null, 'a seen update does not show again');
  await startApp("localStorage.removeItem('liquid-lyrics:seen-version'); localStorage.setItem('liquid-lyrics:clean-version', '1.0.0')");
  await until(`!!document.querySelector('${notice}')`);
  assert.equal(await evaluate(seenVersion), null, 'an update from a release that stored no version shows the notice');
  await startApp('');
  await until(`!!document.querySelector('${notice}')`, 40);
  assert.equal(await evaluate(`!!document.querySelector('${notice}')`), true, 'a notice left open when Spotify closed shows again next start');
  await evaluate("document.head.append(Object.assign(document.createElement('style'), { textContent: '.ll-update-ring { animation-duration: 150ms !important; }' }))");
  await until(`!document.querySelector('${notice}')`);
  assert.equal(await evaluate(seenVersion), '1.0.0', 'the countdown closes the notice and marks it seen');
  await evaluate("localStorage.setItem('liquid-lyrics:seen-version', '99.0.0')");

  // Marketplace treats each release path as a separate install, so several copies can boot in one page.
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  const addStyle = version => evaluate(`document.head.append(Object.assign(document.createElement('style'), { id: 'll-test-${version}' }))`);
  const loadCopy = (version, path = `/copy-${version}.js`) => evaluate(`new Promise((resolve, reject) =>
    document.body.append(Object.assign(document.createElement('script'), { src: '${path}', onload: resolve, onerror: reject })))`);
  const running = () => evaluate("[document.querySelectorAll('.ll-toggle').length, window.LiquidLyrics?.version].join()");
  const hasStyle = version => evaluate(`!!document.getElementById('ll-test-${version}')`);
  await addStyle('1.0.0');
  await until("document.querySelectorAll('#liquid-lyrics-overlay').length === 1");
  await loadCopy('0.0.1');
  assert.equal(await running(), '1,1.0.0', 'older copy does not start beside a newer one');
  assert.equal(await hasStyle('0.0.1'), false, 'older copy removes its own styles');
  assert.equal(await hasStyle('1.0.0'), true, 'running copy keeps its styles');
  await loadCopy('9.9.9');
  assert.equal(await running(), '1,9.9.9', 'newer copy replaces the running one');
  assert.equal(await hasStyle('1.0.0'), false, 'replaced copy takes its styles with it');
  await until("document.querySelectorAll('#liquid-lyrics-overlay').length === 1");
  assert.equal(await evaluate("document.querySelectorAll('#liquid-lyrics-overlay').length"), 1, 'one lyrics view after takeover');
  assert.equal(await evaluate('appFixture.playerListenerCount()'), 1, 'replaced copy stops listening to the player');
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, altKey: true }))");
  assert.equal(await evaluate("document.querySelector('.ll-toggle').getAttribute('aria-pressed')"), 'false', 'shortcut toggles one copy');
  assert.equal(await evaluate("document.querySelector('#liquid-lyrics-overlay')"), null, 'shortcut closes the only view');
  // The same build from Marketplace replaces a file copy; both use one style element. *.localhost resolves
  // to this machine, and a githubusercontent host marks a Marketplace copy.
  await loadCopy('9.9.9', `http://githubusercontent.localhost:${server.address().port}/copy-9.9.9.js`);
  assert.equal(await evaluate("globalThis[Symbol.for('liquid-lyrics.instance')]?.origin"), 'marketplace', 'Marketplace copy replaces the same build');
  assert.equal(await running(), '1,9.9.9', 'one copy runs after a same-build takeover');
  assert.equal(await hasStyle('9.9.9'), true, 'same-build takeover keeps the shared styles');
  assert.equal(await evaluate('appFixture.playerListenerCount()'), 1, 'same-build takeover leaves one player listener');
  // A copy installed from a renamed file is still recognised, and the user gets the command to remove it.
  await loadCopy('0.0.1', '/extensions/lyricsapp.js');
  assert.equal(await running(), '1,9.9.9', 'file-installed older copy does not start');
  await until('appFixture.modals.length > 0', 100, 100);
  assert.ok((await evaluate('appFixture.modals.join()')).includes('spicetify config extensions lyricsapp.js-'),
    'renamed file copy gets its remove command');
  assert.equal(await evaluate('appFixture.modals.length'), 1, 'remove command shown once');

  // A second download is saved as "liquid-lyrics (1).js"; as the only file copy it must not report itself.
  await evaluate("localStorage.removeItem('liquid-lyrics:clean-version')");
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await addStyle('1.0.0');
  await loadCopy('9.9.9', '/extensions/liquid-lyrics%20(1).js');
  assert.equal(await evaluate("globalThis[Symbol.for('liquid-lyrics.instance')]?.source?.endsWith('/extensions/liquid-lyrics%20(1).js')"), true,
    'copy finds its own file when the name has brackets');
  await until(`${cleanVersion} === '9.9.9'`, 100, 100);
  assert.equal(await evaluate('appFixture.modals.length'), 0, 'a single file copy is not reported as installed twice');
  await loadCopy('0.0.1', '/extensions/LyricsApp.JS');
  await until('appFixture.modals.length > 0', 100, 100);
  assert.ok((await evaluate('appFixture.modals.join()')).includes('spicetify config extensions LyricsApp.JS-'),
    'file copy with an uppercase extension is found');
  // Published v1.3.3 leaks its versioned stylesheet after losing claimInstance; the running copy
  // removes stale versioned styles without touching incoming newer or dev builds' styles.
  await evaluate(`document.head.append(
    Object.assign(document.createElement('style'), { id: 'liquid-lyrics-styles-1.3.3' }),
    Object.assign(document.createElement('style'), { id: 'liquid-lyrics-styles-10.0.0' }),
    Object.assign(document.createElement('style'), { id: 'liquid-lyrics-styles-9.9.9-dev' }),
  )`);
  await until("!document.getElementById('liquid-lyrics-styles-1.3.3')");
  assert.equal(await evaluate("!!document.getElementById('liquid-lyrics-styles-1.3.3')"), false,
    'running copy removes leaked older versioned stylesheet');
  assert.equal(await evaluate("!!document.getElementById('liquid-lyrics-styles-10.0.0')"), true,
    'running copy preserves an incoming newer versioned stylesheet');
  assert.equal(await evaluate("!!document.getElementById('liquid-lyrics-styles-9.9.9-dev')"), true,
    'running copy preserves an incoming dev stylesheet');
  await evaluate("document.getElementById('liquid-lyrics-styles-10.0.0')?.remove(); document.getElementById('liquid-lyrics-styles-9.9.9-dev')?.remove();");

  // Someone with two release paths installed runs two loaders, which add the release once. It comes
  // from jsDelivr, so it counts as the Marketplace copy.
  const cdn = `http://jsdelivr.localhost:${server.address().port}/gh`;
  const release = 'script[data-liquid-lyrics-bundle]';
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  for (const path of ['v1.3.0', 'v1.4.0']) {
    await loadCopy('loader', `${cdn}/abirwalker/liquid-lyrics@master/Extension/Build/${path}/liquid-lyrics.js?time=1`);
  }
  await until("globalThis[Symbol.for('liquid-lyrics.instance')]?.version === '9.9.9'");
  assert.equal(await evaluate(`document.querySelectorAll('${release}').length`), 1, 'two loaders add the release once');
  assert.equal(await evaluate(`document.querySelector('${release}').src`), `${cdn}/abirwalker/liquid-lyrics@v9.9.9/Extension/Build/liquid-lyrics.js`,
    'loader fetches the tagged release named by the manifest, from its own domain');
  assert.equal(await evaluate("globalThis[Symbol.for('liquid-lyrics.instance')]?.origin"), 'marketplace', 'release from the loader counts as the Marketplace copy');
  assert.equal(await running(), '1,9.9.9', 'release from the loader replaces the running copy');
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await loadCopy('loader', `${cdn}/untagged/liquid-lyrics@master/Extension/Build/loader.js`);
  await until("globalThis[Symbol.for('liquid-lyrics.instance')]?.version === '9.9.9'");
  assert.equal(await evaluate(`document.querySelectorAll('${release}').length`), 1, 'a missing tag leaves one release script');
  assert.ok((await evaluate(`document.querySelector('${release}').src`)).startsWith(`${cdn}/untagged/liquid-lyrics@master/Extension/Build/liquid-lyrics.js?d=`),
    'a release whose tag is not pushed yet loads from the branch, once a day');
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await evaluate('window.loaderNotices = []; Spicetify.showNotification = (...notice) => loaderNotices.push(notice)');
  await loadCopy('loader', `${cdn}/offline/liquid-lyrics@master/Extension/Build/loader.js`);
  await until('loaderNotices.length > 0');
  assert.deepEqual(JSON.parse(await evaluate('JSON.stringify(loaderNotices)')),
    [['Liquid Lyrics could not load. Check your connection, then restart Spotify.', true]], 'loader reports a release that cannot be fetched');

  // v1.3.2 and older cannot be stopped; their style element is the sign one has loaded. They are
  // watched for even after a clean check, since one can be installed later.
  await evaluate("localStorage.setItem('liquid-lyrics:clean-version', '1.0.0')");
  await command('Page.navigate', { url: appUrl });
  await until("document.querySelectorAll('.ll-toggle').length === 1 && !!globalThis.Spicetify?.Player?.data");
  await addStyle('1.0.0');
  await evaluate("document.head.append(Object.assign(document.createElement('style'), { id: 'liquid-lyrics-styles' }))");
  await until("document.querySelectorAll('.ll-toggle').length === 0 && appFixture.modals.length > 0");
  assert.equal(await evaluate("document.querySelector('#liquid-lyrics-overlay')"), null, 'copy steps aside for an older unguarded copy');
  assert.ok((await evaluate('appFixture.modals[0]')).includes('Older Liquid Lyrics still running'), 'user is told about the old copy');
  assert.equal(await hasStyle('1.0.0'), false, 'stepped-aside copy removes its styles');
  assert.equal(await evaluate("Symbol.for('liquid-lyrics.instance') in globalThis"), false, 'stepped-aside copy leaves the registry');
  assert.equal(await evaluate('typeof window.LiquidLyrics?.cleanUp'), 'function', 'manual clean-up stays available');
  await loadCopy('9.9.9');
  assert.equal(await evaluate("document.querySelectorAll('.ll-toggle').length"), 0, 'no copy starts while an unguarded one runs');
  assert.equal(await hasStyle('9.9.9'), false, 'copy that steps aside on load leaves no styles behind');
  assert.equal(await evaluate('appFixture.playerListenerCount()'), 0, 'no player listeners left behind');
  assert.equal(errors.length, 0, 'no runtime exceptions');
  for (const report of reports) {
    assert.ok(report.player.left >= report.host.left && report.player.right <= report.host.right, 'player inside host');
    for (const line of report.lines) {
      assert.ok(line.textLeft >= report.player.left - 1 && line.textRight <= report.player.right + 1,
        `${report.width}px ${report.timing}: text clipped: ${line.text}`);
    }
  }
  if (failedChecks.length) throw new Error(failedSummary());
  console.log('Browser checks passed: main renderer/app regressions, full-screen entry/exit and restoration, stock button remount, playback/seek/volume, narrow cover and missing-artwork controls.');
} catch (error) {
  if (!failedChecks.length || error.message === failedSummary()) throw error;
  throw new Error(`${error.message}\n${failedSummary()}`, { cause: error });
} finally {
  await send('Browser.close').catch(() => {});
  socket.close();
  await stopChrome(chrome);
  server.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
