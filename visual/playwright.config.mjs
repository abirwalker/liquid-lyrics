import { defineConfig } from '@playwright/test';

export default defineConfig({
  workers: 1,
  updateSnapshots: 'none',
  snapshotPathTemplate: '{testDir}/baselines/{arg}{ext}',
  outputDir: '../logs/visual-tests',
  expect: { timeout: 15000, toHaveScreenshot: { threshold: 0.08, maxDiffPixels: 24, animations: 'disabled' } },
  use: {
    viewport: { width: 1100, height: 720 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    locale: 'en-US',
    launchOptions: { args: ['--force-color-profile=srgb', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
});
