/*! Liquid Lyrics loader
 * Copyright (C) 2026 abirwalker
 * SPDX-License-Identifier: AGPL-3.0-only
 * Source and license: https://github.com/abirwalker/liquid-lyrics
 */
// Marketplace keeps loading the exact file an install was made from. Every published path holds this
// loader, so every install runs the current release.
(() => {
  const claimed = Symbol.for('liquid-lyrics.loader');
  // Someone who installed several releases runs one loader per install; one release is enough.
  if (globalThis[claimed]) return;
  globalThis[claimed] = true;
  // Marketplace picks whichever jsDelivr domain answers for this user, so everything comes from the same one.
  const found = /^(.*)@([^/]+)\/Extension\/Build\//.exec(document.currentScript?.src ?? '');
  const repo = found?.[1] ?? 'https://cdn.jsdelivr.net/gh/abirwalker/liquid-lyrics';
  const branch = found?.[2] ?? 'master';
  const load = (url, fallback) => {
    const script = document.createElement('script');
    script.dataset.liquidLyricsBundle = '';
    script.src = url;
    script.onerror = () => {
      script.remove();
      if (fallback) return load(fallback);
      console.error('[Liquid Lyrics] Could not load', url);
      globalThis.Spicetify?.showNotification?.('Liquid Lyrics could not load. Check your connection, then restart Spotify.', true);
    };
    document.body.append(script);
  };
  // Without a release number, the branch copy is fetched at most once a day.
  const daily = `${repo}@${branch}/Extension/Build/liquid-lyrics.js?d=${Math.floor(Date.now() / 86400000)}`;
  // A tagged file never changes, so the browser keeps it until the next release. The manifest is
  // checked at every start; a release whose tag is not pushed yet loads from the branch instead.
  fetch(`${repo}@${branch}/manifest.json`, { cache: 'no-cache', signal: AbortSignal.timeout(3000) })
    .then(response => response.ok ? response.json() : null)
    .then(manifest => {
      const version = manifest?.version;
      if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)) {
        load(`${repo}@v${version}/Extension/Build/liquid-lyrics.js`, daily);
      } else {
        load(daily);
      }
    }, () => load(daily));
})();
