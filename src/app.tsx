import { isDev, logger } from './utils/logger';
import { claimInstance, legacyCopyLoaded, originOf, ownSource, releaseInstance, watchForLegacyCopy, type Instance } from './utils/instance';
import { checkCopies, findManualCopies, isMarkedClean, showManualCopies, showNotice, type CopyReport } from './utils/duplicates';
import { fetchLyrics } from './lyrics/chain';
import { linderaStore } from './lyrics/lindera-store';
import { detectRomanizeLanguages, needsJapaneseDictionary, needsRomanization, romanizeLyrics } from './lyrics/romanize';
import { createLyricsController, initPlayerListener } from './player/listener';
import { fetchSpotifySongwriters } from './player/credits';
import { LyricsView } from './renderer/lyrics-view';
import { importLyricsFile, importPastedLyrics, pickLyricsFile, type LyricsFileOutcome } from './renderer/lyrics-file';
import { showLyricsFileSheet } from './renderer/lyrics-file-sheet';
import { MARKED_INSTRUMENTAL_SOURCE, setMarkedInstrumental } from './storage/instrumental-marks';
import { lyricsFiles } from './storage/lyrics-files';
import { isAutoRomanizeOn, isJapaneseDictPromptDeclined, isRomanizationOn } from './storage/romanization-setting';
import { needsUpdateNotice, usedBefore } from './storage/seen-version';
import { defaultCache } from './storage/cache';
import { applyLiquidGlass } from './storage/experiments';
import type { Origin } from './renderer/glass-morph';
import { showUpdateNotice } from './renderer/update-notice';
import { closeJapaneseDictPrompt, showJapaneseDictPrompt } from './renderer/japanese-dict-prompt';
import { SETTINGS_ICON, closeSettings, isSettingsOpen, openSettings } from './renderer/settings-panel';
import { addProfileMenuItem } from './renderer/profile-menu';
import type { LyricsQuery, LyricsResult } from './types/types';

declare global {
  interface Window {
    refetchLyrics?: () => Promise<LyricsResult | null>;
    LiquidLyrics?: { version: string; cleanUp(): Promise<CopyReport>; whatsNew(): () => void };
  }
}

const LIQUID_ICON = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 5 23 15" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <g transform="translate(6.5 11) rotate(36)">
    <path d="M -2.25 0 A 3.2 3.2 0 1 1 2.25 0" />
    <path d="M -2.25 0 L -1.75 7.5 A 1.75 1.75 0 0 0 1.75 7.5 L 2.25 0 Z" />
  </g>
  <path d="M 14 7 H 21" />
  <path d="M 14 12 H 18" />
  <path d="M 14 17 H 21" />
</svg>
`;

async function main() {
  // The release build injects its CSS after the call that starts this function. Yielding once lets
  // that run first, so a copy that stops below can still remove its own styles.
  await Promise.resolve();
  // Checked before anything requests lyrics, which creates the cache database on a fresh install.
  const earlierUse = usedBefore();
  while (!globalThis.Spicetify?.showNotification || !globalThis.Spicetify?.Player?.data ||
    (!globalThis.Spicetify.Playbar?.Button && !globalThis.Spicetify.Topbar?.Button)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const spicetify = globalThis.Spicetify;
  const teardown: Array<() => void> = [];
  const source = ownSource();
  const version = __LIQUID_LYRICS_VERSION__;
  const instance: Instance = {
    version, origin: originOf(source, isDev), source, cssId: __LIQUID_LYRICS_CSS_ID__, dispose, noticeCopy,
  };
  function dispose() {
    // Newest first, so the player listener stops before the view it feeds is disposed.
    for (const stop of teardown.splice(0).reverse()) stop();
    releaseInstance(instance);
  }

  // A dev build skips the automatic check: its version is the release still being built, which would
  // remove the Marketplace install the developer is comparing against.
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let forceCheck = false;
  teardown.push(() => clearTimeout(checkTimer));
  function scheduleCheck(force: boolean) {
    if (isDev) return;
    forceCheck ||= force;
    clearTimeout(checkTimer);
    // Copies finish loading at different times; one check after they settle sees all of them.
    checkTimer = setTimeout(() => {
      if (!forceCheck && isMarkedClean(version)) return;
      forceCheck = false;
      void checkCopies(version, source).then(report => {
        if (report.manualFiles.length) showManualCopies(report.manualFiles);
      });
    }, 2000);
  }
  function noticeCopy(copy: Parameters<Instance['noticeCopy']>[0]) {
    logger.info('[Liquid Lyrics] Another copy loaded:', copy);
    scheduleCheck(true);
  }
  const cleanUp = async () => {
    const report = await checkCopies(version, source);
    if (report.manualFiles.length) showManualCopies(report.manualFiles);
    else if (report.removed) showNotice('Liquid Lyrics cleaned up', 'Older installs were removed. Restart Spotify to finish.');
    else showNotice('Liquid Lyrics', 'No other copies found.');
    return report;
  };
  // Available in every build, so a copy the automatic check missed can be removed from DevTools.
  const refreshSavedLyrics = async () => {
    await defaultCache.clear();
    void controller.refetch(controller.getState().item ?? spicetify.Player.data?.item, false);
  };
  const whatsNew = (offerRefresh = false, from?: Origin) =>
    showUpdateNotice(version, __LIQUID_LYRICS_CHANGES__, offerRefresh ? refreshSavedLyrics : undefined, from);
  const whatsNewWithRefresh = async (from?: Origin) => whatsNew(await defaultCache.hasLyricsWithoutRomanization(), from);
  const exposeCleanUp = () => { window.LiquidLyrics = { version, cleanUp, whatsNew }; };

  const yieldToLegacyCopy = () => {
    dispose();
    exposeCleanUp();
    // A dev build only looks for file copies; the Marketplace install is the one it is compared against.
    const checking = isDev
      ? findManualCopies(source).then(manualFiles => ({ removed: 0, manualFiles }))
      : checkCopies(version, source);
    void checking.then(report => {
      if (report.manualFiles.length) showManualCopies(report.manualFiles);
      else if (isDev) showNotice('Dev build stopped', 'An older Liquid Lyrics is also running.');
      else if (report.removed) showNotice('Liquid Lyrics updated', 'The older version was removed. Restart Spotify to finish.');
      else showNotice('Older Liquid Lyrics still running', 'Remove the older copy, then restart Spotify.');
    });
  };
  if (legacyCopyLoaded()) return yieldToLegacyCopy();
  if (!claimInstance(instance)) return;
  // Watched even when marked clean: an old copy can be installed after the check, and watching the
  // head's direct children costs almost nothing.
  teardown.push(watchForLegacyCopy(yieldToLegacyCopy, instance));
  exposeCleanUp();
  teardown.push(() => { if (window.LiquidLyrics?.cleanUp === cleanUp) delete window.LiquidLyrics; });
  teardown.push(applyLiquidGlass());
  scheduleCheck(false);
  const events = new AbortController();
  teardown.push(() => events.abort());
  // A dev build carries the version still being built, which would mark it seen before release.
  if (!isDev) {
    void needsUpdateNotice(version, earlierUse).then(async updated => {
      if (!updated) return;
      const offerRefresh = await defaultCache.hasLyricsWithoutRomanization();
      if (!events.signal.aborted) teardown.push(whatsNew(offerRefresh));
    });
  }

  const BASE_ROUTE = '/liquid-lyrics';
  let playbarBtn: Spicetify.Button | null = null;
  let toggleElement: HTMLButtonElement | null = null;
  let previousPath = '/';
  let openedFromButton = false;
  const history = spicetify.Platform?.History;
  const isLyricsRoute = () => history?.location.pathname === BASE_ROUTE;
  const closeLyrics = () => {
    lyricsView.unmount();
    if (isLyricsRoute()) {
      if (openedFromButton) history?.goBack();
      else history?.push(previousPath);
    }
    toggleElement?.focus();
  };
  const lyricsView = new LyricsView({ onClose: closeLyrics, onVisibilityChange: updateButtonState, onOpenSettings: openSettingsPanel,
    onDropFile: file => void addLyricsFile(file) });
  teardown.push(() => lyricsView.dispose());

  let onLyricsViewShown: (() => void) | null = null;
  function updateButtonState(isActive: boolean) {
    if (playbarBtn) {
      playbarBtn.active = isActive;
    }
    if (toggleElement) {
      toggleElement.classList.toggle('active', isActive);
      toggleElement.setAttribute('aria-pressed', String(isActive));
    }
    if (isActive) onLyricsViewShown?.();
  }

  const openLyrics = () => {
    if (lyricsView.getIsVisible() || isLyricsRoute()) return;
    if (history) {
      previousPath = history.location.pathname;
      openedFromButton = true;
      history.push(BASE_ROUTE);
    } else {
      lyricsView.mount();
    }
  };

  const toggleLyrics = () => {
    if (lyricsView.getIsVisible() || isLyricsRoute()) closeLyrics();
    else openLyrics();
  };

  const EXTRA_CONTROLS_SEL = '.main-nowPlayingBar-extraControls';

  function findPlaybarControls(): HTMLElement | null {
    const playbar = document.querySelector('[data-testid="now-playing-bar"], .Root__now-playing-bar');
    const nativeControl = playbar?.querySelector<HTMLElement>(
      'button[data-testid="lyrics-button"], button[data-testid="pip-toggle-button"], button[data-testid="fullscreen-mode-button"]',
    );
    return nativeControl?.parentElement ?? document.querySelector<HTMLElement>(EXTRA_CONTROLS_SEL);
  }

  function makeBtn(icon: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = 'VL-PlaybarBtn ll-toggle';
    btn.setAttribute('aria-label', title);
    btn.innerHTML = icon;
    btn.addEventListener('click', onClick);

    const attachTooltip = () => {
      const sp = (globalThis as any).Spicetify;
      if (sp?.Tippy) {
        sp.Tippy(btn, {
          ...(sp.TippyProps?.default ?? sp.TippyProps),
          content: title,
        });
        return true;
      }
      return false;
    };

    if (!attachTooltip()) {
      const timer = setInterval(() => {
        if (attachTooltip()) clearInterval(timer);
      }, 200);
      setTimeout(() => clearInterval(timer), 5000);
    }

    return btn;
  }

  function injectButtons(): void {
    const container = findPlaybarControls();
    if (!container) return;
    if (toggleElement && container.contains(toggleElement)) return;

    if (playbarBtn) {
      playbarBtn.deregister();
      playbarBtn = null;
      toggleElement = null;
    }

    if (!toggleElement) {
      toggleElement = makeBtn(LIQUID_ICON, 'Liquid Lyrics', () => toggleLyrics());
    }
    container.prepend(toggleElement);
    updateButtonState(lyricsView.getIsVisible() || isLyricsRoute());
  }

  function observePlaybar(): void {
    const observer = new MutationObserver(() => {
      const container = findPlaybarControls();
      if (container && (!toggleElement || !container.contains(toggleElement))) {
        injectButtons();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    teardown.push(() => observer.disconnect());
  }

  injectButtons();
  observePlaybar();
  const replaceFullscreen = (event: MouseEvent) => {
    const button = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>('button[data-testid="fullscreen-mode-button"]') : null;
    if (!button || button.disabled || !button.closest('[data-testid="now-playing-bar"], .Root__now-playing-bar')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    lyricsView.enterFullscreen(button);
  };
  window.addEventListener('click', replaceFullscreen, { capture: true, signal: events.signal });
  window.addEventListener('pagehide', () => {
    window.removeEventListener('click', replaceFullscreen, true);
    lyricsView.unmount();
  }, { once: true, signal: events.signal });

  if (!toggleElement && spicetify.Playbar?.Button) {
    try {
      playbarBtn = new spicetify.Playbar.Button(
        'Liquid Lyrics',
        LIQUID_ICON,
        () => toggleLyrics(),
        false,
        false,
      );
      toggleElement = playbarBtn.element;
    } catch (err) {
      playbarBtn = null;
      logger.warn('[Liquid Lyrics] Playbar button registration failed, trying Topbar:', err);
    }
  }

  if (!toggleElement && spicetify.Topbar?.Button) {
    try {
      const topbarBtn = new spicetify.Topbar.Button('Liquid Lyrics', LIQUID_ICON, () => toggleLyrics());
      toggleElement = topbarBtn.button;
      teardown.push(() => topbarBtn.element.remove());
    } catch (err) {
      logger.warn('[Liquid Lyrics] Topbar button registration failed:', err);
    }
  }

  if (toggleElement && !toggleElement.classList.contains('ll-toggle')) {
    toggleElement.classList.add('VL-PlaybarBtn', 'll-toggle');
    toggleElement.setAttribute('aria-label', 'Liquid Lyrics');
    toggleElement.removeAttribute('title');
  }
  teardown.push(() => {
    playbarBtn?.deregister();
    toggleElement?.remove();
  });
  updateButtonState(false);
  if (history) {
    const syncRoute = () => {
      if (isLyricsRoute()) lyricsView.mount();
      else {
        openedFromButton = false;
        previousPath = history.location.pathname;
        lyricsView.unmount();
      }
    };
    const unlisten = history.listen(syncRoute);
    teardown.push(() => unlisten?.());
    syncRoute();
  }

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      toggleLyrics();
    }
  }, { signal: events.signal });

  let romanizingQuery: LyricsQuery | null = null;
  function maybeRomanize(result: LyricsResult | null, query: LyricsQuery | null) {
    if (!result || !query || result.instrumental || result.romanization ||
        !isRomanizationOn() || !isAutoRomanizeOn()) return;
    if (romanizingQuery === query || !needsRomanization(result)) return;

    const run = async () => {
      if (needsJapaneseDictionary(result)) {
        if (linderaStore.getState().status === 'unknown') {
          await linderaStore.refreshStatus();
          if (controller.getState().query !== query) return;
        }
        const jpStatus = linderaStore.getState().status;
        if (jpStatus === 'not-downloaded') {
          // Ask before downloading the ~45 MB Japanese dictionary, only while the lyrics view is open. Settings
          // has its own download button, and both dialogs would close on one Escape and record a decline.
          if (!isJapaneseDictPromptDeclined() && lyricsView.getIsVisible() && !isSettingsOpen()) {
            showJapaneseDictPrompt({
              onReady: () => {
                const current = controller.getState();
                maybeRomanize(current.result, current.query);
              },
            });
          }
          // Skip calling romanizeLyrics if Japanese is the only language needed.
          if (detectRomanizeLanguages(result).every(lang => lang === 'ja')) return;
        } else if (jpStatus !== 'ready' && detectRomanizeLanguages(result).every(lang => lang === 'ja')) {
          return;
        }
      }

      if (romanizingQuery === query) return;
      romanizingQuery = query;
      try {
        const romanized = await romanizeLyrics(result);
        if (romanized && isRomanizationOn() && isAutoRomanizeOn()) controller.setRomanization(query, romanized);
      } finally {
        if (romanizingQuery === query) romanizingQuery = null;
      }
    };

    void run();
  }

  // If a Japanese dictionary download finishes in the background (e.g. started from Settings or hidden prompt),
  // immediately romanize the currently playing Japanese song.
  let prevDictStatus = linderaStore.getState().status;
  teardown.push(linderaStore.subscribe(next => {
    const becameReady = next.status === 'ready' && prevDictStatus !== 'ready';
    prevDictStatus = next.status;
    if (becameReady) {
      const current = controller.getState();
      maybeRomanize(current.result, current.query);
    }
  }));

  const controller = createLyricsController(fetchLyrics, {
    onLyricsLoaded: (result, query) => {
      maybeRomanize(result, query);
      if (!result || result.instrumental || result.songwriters?.length || !query.spotifyId) return;
      void fetchSpotifySongwriters(query.spotifyId).then(songwriters => controller.setSongwriters(query, songwriters));
    },
  });
  onLyricsViewShown = () => {
    const current = controller.getState();
    maybeRomanize(current.result, current.query);
  };

  let displayedItem: unknown = null;
  let displayedResult: LyricsResult | null = null;
  controller.subscribe(state => {
    const trackChanged = state.item !== displayedItem;
    if (trackChanged) {
      lyricsView.updateTrack(state.item);
      displayedItem = state.item;
      displayedResult = null;
    }
    if (state.status === 'loading') {
      lyricsView.setLoading();
      displayedResult = null;
    } else if (state.status === 'ready' && state.result) {
      if (displayedResult && displayedResult.lines === state.result.lines) {
        if (state.result.songwriters) lyricsView.setSongwriters(state.result.songwriters);
      } else lyricsView.setLyrics(state.result);
      displayedResult = state.result;
    } else if (state.status === 'unreachable') {
      lyricsView.setUnreachable();
      displayedResult = null;
    } else if (state.status !== 'idle' || state.item !== null || trackChanged) {
      lyricsView.setLyrics(null);
      displayedResult = null;
    }
    const spotifyId = state.query?.spotifyId;
    const marked = state.result?.source === MARKED_INSTRUMENTAL_SOURCE;
    // Offered only when no provider found lyrics, so a mark can't hide lyrics that were showing.
    lyricsView.setInstrumentalToggle(spotifyId && (state.status === 'unavailable' || marked) ? {
      marked,
      toggle: () => {
        setMarkedInstrumental(spotifyId, !marked);
        void controller.refetch(state.item, false);
      },
    } : null);
    lyricsView.setLyricsFileMenu(spotifyId ? {
      hasFile: lyricsFiles.has(spotifyId),
      add: () => openLyricsFileSheet(),
      remove: () => void removeLyricsFile(spotifyId),
    } : null);
  });

  // Errors stay on the sheet so the user can try another file; only success reaches a notification.
  function openLyricsFileSheet() {
    const { item, query } = controller.getState();
    const spotifyId = query?.spotifyId;
    if (!spotifyId) {
      spicetify.showNotification('Play a song first, then add a lyrics file for it.', true);
      return;
    }
    const finish = (outcome: LyricsFileOutcome) => {
      if (outcome.ok) {
        spicetify.showNotification(outcome.message);
        if (controller.getState().query?.spotifyId === spotifyId) void controller.refetch(item, false);
      }
      return outcome;
    };
    void lyricsFiles.get(spotifyId).then(entry => showLyricsFileSheet({
      songLabel: `${query.song} by ${query.artist}`,
      currentFile: entry?.name ?? null,
      importFile: async file => finish(await importLyricsFile(file, spotifyId, query.durationMs)),
      importText: async text => finish(await importPastedLyrics(text, spotifyId, query.durationMs)),
      remove: () => removeLyricsFile(spotifyId),
    }));
  }

  // The file belongs to the song that was playing when the user chose it, even if the song changes while it reads.
  async function addLyricsFile(file?: File | null): Promise<LyricsFileOutcome | null> {
    const { item, query } = controller.getState();
    const spotifyId = query?.spotifyId;
    if (!spotifyId) {
      spicetify.showNotification('Play a song first, then add a lyrics file for it.', true);
      return null;
    }
    file ??= await pickLyricsFile();
    if (!file) return null;
    const outcome = await importLyricsFile(file, spotifyId, query.durationMs);
    spicetify.showNotification(outcome.message, !outcome.ok);
    if (outcome.ok && controller.getState().query?.spotifyId === spotifyId) void controller.refetch(item, false);
    return outcome;
  }

  async function removeLyricsFile(spotifyId: string) {
    await lyricsFiles.remove(spotifyId);
    if (controller.getState().query?.spotifyId === spotifyId) void controller.refetch(controller.getState().item, false);
  }

  if (isDev && typeof window !== 'undefined') {
    window.refetchLyrics = () =>
      controller.refetch(controller.getState().item ?? spicetify.Player.data?.item, true);
    teardown.push(() => delete window.refetchLyrics);
  }

  function openSettingsPanel(from?: Origin) {
    openSettings({
      version,
      reloadLyrics: () => void controller.refetch(controller.getState().item ?? spicetify.Player.data?.item, false),
      showWhatsNew: from => void whatsNewWithRefresh(from).then(remove => teardown.push(remove)),
      addLyricsFile: () => addLyricsFile(),
      applyRomanization: () => {
        lyricsView.refreshRomanization();
        const { result, query } = controller.getState();
        maybeRomanize(result, query);
      },
      onJapaneseDictRemoved: () => {
        const { result } = controller.getState();
        if (result?.romanization === 'liquid-lyrics' &&
            (result.lang?.toLowerCase().startsWith('ja') ||
             result.lines.some(line => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(line.text)))) {
          controller.clearRomanization();
        }
      },
    }, from);
  }
  teardown.push(closeSettings);
  teardown.push(closeJapaneseDictPrompt);
  teardown.push(addProfileMenuItem('Liquid Lyrics settings', SETTINGS_ICON, () => openSettingsPanel()));

  teardown.push(initPlayerListener(controller, spicetify));
}

void main().catch((error: unknown) => logger.error('[Liquid Lyrics] Initialization failed:', error));
