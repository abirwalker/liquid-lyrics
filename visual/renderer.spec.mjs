import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { basename } from 'node:path';

let files;
test.beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ['tests/renderer-browser.ts'], bundle: true, write: false, outfile: 'fixture.js',
    define: {
      'process.env.NODE_ENV': '"production"',
      __LIQUID_LYRICS_VERSION__: '"1.0.0"',
      __LIQUID_LYRICS_CSS_ID__: '"ll-test"',
      __LIQUID_LYRICS_CHANGES__: '[]',
    },
  });
  files = new Map(outputFiles.map(file => ['/' + basename(file.path), file.text]));
});

async function setup(scene) {
  const f = window.fixture;
  f.resize(innerHeight - 64);
  f.setProgress(scene === 'backing' ? 159200 : 9500);
  // Plain lyrics keep the controls screenshot independent of AMLL's fullscreen reflow.
  const timing = scene === 'fullscreen' ? 'none' : scene === 'line' ? 'line' : 'word';
  const data = scene === 'backing' ? f.pausedBackingFixture() : f.fixture(timing);
  // Avoid platform-specific CJK fallback fonts in the pixel comparison.
  data.lines = data.lines.slice(0, 5);
  if (scene === 'backing') {
    // Keep the lead below AMLL's sustained-word emphasis threshold.
    data.lines[0].startMs = data.lines[0].segments[0].startMs = 158000;
  }
  if (scene === 'fullscreen') {
    Object.assign(Spicetify.Player, {
      getVolume: () => 0.5, setVolume() {}, togglePlay() {}, back() {}, next() {},
    });
    f.view.updateTrack({ name: 'Morning light', artists: [{ name: 'Fixture Artist' }], metadata: {} });
    f.view.enterFullscreen();
  }
  // Measure the final column width before AMLL wraps the words.
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  f.view.setLyrics(data);
  if (scene === 'settings') f.openSettings();
}

for (const scene of ['line', 'word', 'backing', 'fullscreen', 'settings']) {
  test(scene, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (scene === 'line') await page.setViewportSize({ width: 480, height: 720 });
    if (scene === 'settings') await page.setViewportSize({ width: 720, height: 1320 });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><link rel="stylesheet" href="/fixture.css"><body><script src="/fixture.js"></script></body>',
      });
      const body = files.get(url.pathname);
      return body ? route.fulfill({ body, contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' }) : route.abort();
    });
    await page.goto('http://localhost/');
    await page.evaluate(() => window.fixture.setPlaying(false));
    await page.waitForFunction(() => window.fixture.view.lastPlaying === false);
    await page.evaluate(setup, scene);
    await page.evaluate(async () => {
      await document.fonts.ready;
      const player = window.fixture.view.player;
      if (player.getElement().hidden) return;
      // Wait for ResizeObserver and AMLL's spring layout to agree on the final positions.
      let last = '';
      let stable = 0;
      while (stable < 24) {
        await new Promise(requestAnimationFrame);
        const positions = player.currentLyricGroups.map(group => Math.round(group.element.getBoundingClientRect().top * 10)).join();
        stable = positions.length && positions === last ? stable + 1 : 0;
        last = positions;
      }
    });
    await expect(page.locator(scene === 'fullscreen' ? '.ll-plain-lyrics' : '.ll-player')).toBeVisible();
    if (scene === 'settings') await expect(page.getByRole('dialog')).toBeInViewport({ ratio: 0.99 });
    if (scene === 'fullscreen') await expect(page.locator('.ll-fullscreen-play')).toBeVisible();
    if (scene === 'word') await page.evaluate(() => {
      // Playwright finishes even paused animations unless their playback rate is zero.
      for (const animation of document.getAnimations()) {
        if (animation.id.startsWith('fade-word-')) animation.playbackRate = 0;
      }
    });
    // Allow subpixel drift on the lead and credits as the backing row expands.
    const options = scene === 'backing' ? { maxDiffPixels: 200 } : {};
    await expect(page).toHaveScreenshot(scene + '.png', options);
    expect(errors).toEqual([]);
  });
}
