import { DomLyricPlayer, MeshGradientRenderer, LyricLineMouseEvent, LayoutReason, type LyricLine } from '@applemusic-like-lyrics/core';
import '@applemusic-like-lyrics/core/style.css';
import './styles.css';
import type { LyricsLine, LyricsResult } from '../types/types';
import { convertToAmllLines, type DisplayLyricLine } from './adapter';
import { isAutoRomanizeOn, romanizationDisplay, type RomanizationDisplay } from '../storage/romanization-setting';
import { getSongwriters, isRecord } from '../types/types';
import { TrackPanel } from './track-panel';
import { bindGlassControls } from './glass-controls';
import { isLiquidGlassOn } from '../storage/experiments';
import { FullscreenControls } from './fullscreen-controls';
import type { Origin } from './glass-morph';
import { TrackActions, type InstrumentalToggle, type LyricsFileMenu } from './track-actions';
import { getNoLyricsMessage, resetNoLyricsMessage } from '../storage/no-lyrics';
import { logger } from '../utils/logger';

const PROVIDER_CREDITS = new Map([
  ['binilyrics', 'BiniLyrics · Binimum'],
  ['lyricsplus', 'LyricsPlus · Binimum'],
  ['spotify', 'Spotify'],
  ['amll', 'AMLL'],
  ['lrclib', 'LRCLIB'],
  ['file', 'your lyrics file'],
]);

const LYRIC_ALIGN_POSITION = 0.35;
const CREDITS_END_POSITION = 0.7;
const SKELETON_LINE_COUNT = 5;
const IDLE_POLL_MS = 250;
const MAIN_ACTIONS_SHOW_MS = 2000;
// AMLL's seek spring is underdamped, so mass sets the overshoot: ~3% at 1.1, ~5% at 1.3.
// 1.1 is a touch softer than AMLL's 0.9 without bouncing on line changes; the entry animation bounces.
// Long seeks are critically damped: overshoot scales with distance, so a jump across a song flew
// several lines past its target. The spring's duration doesn't depend on distance, so longer seeks scroll faster.
const CALM_SPRING_MASS = 1.1;
const BOUNCY_SPRING_MASS = 1.3;
const SHORT_JUMP_LINES = 3;
const EMPHASIS_SETTLE_MS = 250;

let syllableEmphasisChecked = false;

function plainLyricLine(line: LyricsLine, romanization: RomanizationDisplay | null): HTMLParagraphElement {
  const paragraph = document.createElement('p');
  if (!romanization || !line.roman) {
    paragraph.textContent = line.text;
  } else if (romanization.position === 'replace') {
    paragraph.textContent = line.roman;
  } else {
    const [main, sub] = romanization.swap ? [line.roman, line.text] : [line.text, line.roman];
    const subLine = document.createElement('span');
    subLine.className = 'll-plain-sub';
    subLine.textContent = sub;
    if (romanization.position === 'above') paragraph.append(subLine, main);
    else paragraph.append(main, subLine);
  }
  return paragraph;
}

// AMLL 0.7 (#632) emphasizes a syllable-split word only when the whole word is 2-7 letters, so long words
// with a held last syllable ("com·pro·mise") lost their glow. Bring back 0.6's rule, where any qualifying
// syllable counts; the animation itself stays 0.7's. Remove if AMLL makes this configurable.
function restoreSyllableEmphasis(lineClass: any): boolean {
  const base = Object.getPrototypeOf(lineClass);
  const buildWord = lineClass?.prototype?.buildWord;
  if (typeof base?.shouldEmphasize !== 'function' || typeof buildWord !== 'function') return false;
  const shouldEmphasize = base.shouldEmphasize.bind(base);
  let syllables: unknown[] | null = null;
  lineClass.prototype.buildWord = function (input: unknown, main: unknown) {
    syllables = Array.isArray(input) && input.length > 1 ? input : null;
    try {
      return buildWord.call(this, input, main);
    } finally {
      syllables = null;
    }
  };
  base.shouldEmphasize = (word: unknown) =>
    shouldEmphasize(word) || (syllables?.some(syllable => shouldEmphasize(syllable)) ?? false);
  return true;
}

class CreditsLyricPlayer extends DomLyricPlayer {
  private cachedFooterOffset: number | null = null;
  private lastContainerWidth = 0;
  private lastBuiltWidth = 0;
  private lastContainerHeight = 0;
  private lastSpringIndex: number | null = null;

  public invalidateFooterOffset() {
    this.cachedFooterOffset = null;
  }

  public setReadingPosition(position: number) {
    this.invalidateFooterOffset();
    this.setAlignPosition(position);
  }

  public override calcLayout(reason: any) {
    if (this.size[1] <= 0) {
      const rect = this.getElement().getBoundingClientRect();
      if (rect.height > 0) {
        this.size[0] = rect.width;
        this.size[1] = rect.height;
      } else {
        return;
      }
    }
    if (this.size[0] !== this.lastContainerWidth || this.size[1] !== this.lastContainerHeight) {
      this.lastBuiltWidth = 0;
      this.lastContainerWidth = this.size[0];
      this.lastContainerHeight = this.size[1];
      this.cachedFooterOffset = null;
    }
    return super.calcLayout(reason);
  }

  public override update(delta: number) {
    if (this.size[1] <= 0) {
      const rect = this.getElement().getBoundingClientRect();
      if (rect.height > 0) {
        this.size[0] = rect.width;
        this.size[1] = rect.height;
      } else {
        return;
      }
    }
    super.update(delta);
  }

  public override rebuildLyricView(initialTime = this.getCurrentTime()) {
    if (this.size[1] <= 0 && this.getElement().isConnected) {
      const rect = this.getElement().getBoundingClientRect();
      if (rect.height > 0) {
        this.size[0] = rect.width;
        this.size[1] = rect.height;
      }
    }
    // The previous track's scroll index must not decide whether this track's first scroll bounces.
    this.lastSpringIndex = null;
    super.rebuildLyricView(initialTime);
    this.lastBuiltWidth = this.getElement().isConnected ? this.size[0] : 0;
  }

  public override buildLyricGroups() {
    super.buildLyricGroups();
    if (!syllableEmphasisChecked && this.currentLyricGroups.length) {
      syllableEmphasisChecked = true;
      // AMLL's line class is private and only reachable from a built line, so the first set is built again.
      if (restoreSyllableEmphasis(this.currentLyricGroups[0].mainLine.constructor)) {
        for (const group of this.currentLyricGroups) {
          group.mainLine.rebuildElement();
          group.bgLine?.rebuildElement();
        }
      }
    }
    for (const group of this.currentLyricGroups) {
      this.decorateLyricLine(group.mainLine);
      if (group.bgLine) this.decorateLyricLine(group.bgLine);
      const origHide = group.hide.bind(group);
      group.hide = () => {
        const wasMounted = !!group.getElement().parentElement;
        origHide();
        if (wasMounted && !group.isActive) {
          this.resetOffscreenLineAnimations(group.mainLine);
          if (group.bgLine) this.resetOffscreenLineAnimations(group.bgLine);
        }
      };
    }
  }

  private decorateLyricLine(line: any) {
    if (!line || line.__llDecorated) return;
    line.__llDecorated = true;
    const cancelSettle = this.settleOnDisable(line);
    const origRebuild = line.rebuildElement.bind(line);
    line.rebuildElement = () => {
      // A pending settle would pause, and so revive, the animations the rebuild cancels.
      cancelSettle();
      origRebuild();
    };
    const origDispose = line.dispose.bind(line);
    line.dispose = () => {
      cancelSettle();
      origDispose();
    };
    // AMLL places the dim copy assuming the main line starts at the top of the row; in Above mode the
    // romanization sub-line sits above it, so use the main line's actual offsetTop instead.
    const brightness = line.brightness;
    if (brightness && typeof brightness.measureGeometry === 'function') {
      const origMeasure = brightness.measureGeometry.bind(brightness);
      brightness.measureGeometry = (mainStyle?: CSSStyleDeclaration) => {
        const geom = origMeasure(mainStyle);
        const main = brightness.main as HTMLElement | undefined;
        if (!geom || !main || main.offsetParent !== main.parentElement) return geom;
        return { ...geom, top: `${main.offsetTop}px` };
      };
    }
    // AMLL 0.7 reads padding from the first word only and applies it to every word, but our CSS pads
    // normal words .15em and leaves emphasized words at AMLL's 1em. A line starting with an emphasized
    // word then gets every highlight slice too narrow, lighting only part of each word.
    if (typeof line.measureWords === 'function') {
      line.measureWords = () => {
        const paddingByClass = new Map<string, number>();
        for (const word of line.splittedWords ?? []) {
          const el = word.mainElement as HTMLElement | undefined;
          if (!el) {
            word.width = word.height = word.padding = 0;
            continue;
          }
          let padding = paddingByClass.get(el.className);
          if (padding === undefined) {
            padding = Number.parseFloat(getComputedStyle(el).paddingLeft) || 0;
            paddingByClass.set(el.className, padding);
          }
          word.padding = padding;
          word.width = el.clientWidth - padding * 2;
          word.height = el.clientHeight - padding * 2;
        }
      };
    }
  }

  // Temporary fix for AMLL's LyricLineEl.disable(): it reverse-plays floats at normal speed, so they
  // keep rewinding through their whole start delay after the visible sink, and it leaves emphasis
  // running (enlarged) on the inactive line. Sent upstream as amll-dev/applemusic-like-lyrics#653.
  // The maintainer is reworking that PR: remove this only if AMLL's version settles as quickly without a snap.
  private settleOnDisable(line: any): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const animations = (): Animation[] =>
      (line.splittedWords ?? []).flatMap((word: any) => word.elementAnimations ?? []);
    const origEnable = line.enable.bind(line);
    line.enable = (...args: unknown[]) => {
      clearTimeout(timer);
      return origEnable(...args);
    };
    const origDisable = line.disable.bind(line);
    line.disable = () => {
      clearTimeout(timer);
      // Read times before AMLL's reverse play(), which moves a float sitting at 0 to its end.
      const before = new Map(animations().map(a => [a, Number(a.currentTime ?? 0)]));
      origDisable();
      const settling: Animation[] = [];
      let settleMs = 0;
      for (const [a, time] of before) {
        const timing = a.effect?.getComputedTiming();
        const delay = Number(timing?.delay ?? 0);
        const end = delay + Number(timing?.duration ?? 0);
        const current = Math.min(time, end);
        const emphasis = a.id.startsWith('emphasize-word');
        // 'emphasize-word-float' lifts each emphasized letter and, like 'float-word', ends raised.
        const glow = emphasis && a.id !== 'emphasize-word-float';
        if (current <= delay) {
          a.pause();
          a.currentTime = 0;
          continue;
        }
        // The glow ends at rest; floats end raised and still need to sink.
        if (glow && current >= end) continue;
        // The glow peaks at its midpoint: past it, finishing forward reaches rest, while reversing
        // would grow the word back up through the peak.
        const forward = glow && current - delay > (end - delay) / 2;
        const remaining = forward ? end - current : current - delay;
        // Word floats keep AMLL's sink speed; both emphasis parts settle together within EMPHASIS_SETTLE_MS.
        const rate = emphasis ? Math.max(1, remaining / EMPHASIS_SETTLE_MS) : 1;
        a.playbackRate = forward ? rate : -rate;
        a.play();
        settling.push(a);
        settleMs = Math.max(settleMs, remaining / rate);
      }
      if (settling.length) {
        timer = setTimeout(() => {
          for (const a of settling) {
            a.pause();
            a.currentTime = 0;
          }
        }, settleMs);
      }
    };
    return () => clearTimeout(timer);
  }

  private resetOffscreenLineAnimations(line: any) {
    if (!line) return;
    line.pause?.();
    if (Array.isArray(line.splittedWords)) {
      for (const word of line.splittedWords) {
        if (!Array.isArray(word.elementAnimations)) continue;
        for (const anim of word.elementAnimations) {
          anim.pause();
          anim.playbackRate = 1;
          anim.currentTime = 0;
        }
      }
    }
  }

  public playEntryAnimation(initialTime = this.getCurrentTime()) {
    if (this.size[1] <= 0 && this.getElement().isConnected) {
      const rect = this.getElement().getBoundingClientRect();
      if (rect.height > 0) {
        this.size[0] = rect.width;
        this.size[1] = rect.height;
      }
    }
    if (this.size[0] <= 0 || this.size[0] !== this.lastBuiltWidth || this.currentLyricGroups.length === 0) {
      this.rebuildLyricView(initialTime);
      return;
    }
    this.resetScroll();
    (this as any).focusController?.reset();
    if (this.getBottomLineElement().innerHTML.trim().length > 0) {
      (this as any).bottomLine?.resetPosition();
    }
    (this as any).interludeDots?.clearInterlude(true);
    (this as any).layoutCalculator?.updateUnmeasuredHeights((this as any).defaultLineHeight);
    (this as any).timelineController?.reset();
    for (const group of this.currentLyricGroups) {
      if ((group.mainLine as any).isEnabled || (group.bgLine as any)?.isEnabled) {
        group.disable();
      }
    }
    (this as any).seekDetector?.reset();
    this.lastSpringIndex = null;
    this.setCurrentTime(initialTime, true);
    for (const group of this.currentLyricGroups) {
      if (group.opacity > 0) {
        group.posY.setPosition(window.innerHeight * 2);
        group.posY.setTargetPosition(group.top);
      } else {
        group.posY.setPosition(group.top);
      }
      (group as any).lastYNum = -9999;
      (group as any).isUiDirty = true;
    }
    this.update(0);
  }

  public hasActiveAnimations(): boolean {
    const bottomPosY = (this as any).bottomLine?.lineTransforms?.posY;
    if (bottomPosY && !bottomPosY.arrived()) return true;
    const dots = (this as any).interludeDots;
    if (dots && dots.phase && dots.phase !== 'idle') return true;
    for (const group of this.currentLyricGroups) {
      const inRange = group.isInRenderRange();
      if (
        !group.posY.arrived() ||
        !group.bgSlideY.arrived() ||
        !group.mainLine.lineTransforms.scale.arrived() ||
        (group.bgLine && !group.bgLine.lineTransforms.scale.arrived()) ||
        (inRange && (
          (group as any).isUiDirty ||
          (group.mainLine as any).isUiDirty ||
          (group.bgLine && (group.bgLine as any).isUiDirty)
        ))
      ) {
        return true;
      }
    }
    return false;
  }

  constructor() {
    super();
    // AMLL retunes stiffness/damping on every scroll target change but cannot tell a
    // one-line seek from a long one; pick the mass from how many lines the target moved.
    const origUpdateSpring = (this as any).updateSpringParams?.bind(this);
    if (origUpdateSpring) {
      (this as any).updateSpringParams = (isInterludeActive: boolean, isSeeking: boolean, isEndOfSong: boolean) => {
        origUpdateSpring(isInterludeActive, isSeeking, isEndOfSong);
        const index = (this as any).timelineController?.getSnapshot().scrollToIndex;
        const known = typeof index === 'number';
        const entry = !known || this.lastSpringIndex === null;
        const longJump = entry || Math.abs(index - this.lastSpringIndex!) > SHORT_JUMP_LINES;
        this.lastSpringIndex = known ? index : null;
        if (!isSeeking || !longJump) {
          this.setLinePosYSpringParams({ mass: CALM_SPRING_MASS });
        } else if (entry) {
          this.setLinePosYSpringParams({ mass: BOUNCY_SPRING_MASS });
        } else {
          const { stiffness } = (this as any).posYSpringParams;
          this.setLinePosYSpringParams({ mass: CALM_SPRING_MASS, damping: 2 * Math.sqrt(stiffness * CALM_SPRING_MASS) });
        }
      };
    }
    // Temporary, until amll-dev/applemusic-like-lyrics#656 is merged or rejected: AMLL 0.7.2 can end the
    // interlude dots mid-fade without drawing them hidden (cancelFadeOut sets idle, so hidePerformance
    // skips the hide), freezing them over the lyrics. Remove once an AMLL release includes the fix.
    const dots = (this as any).interludeDots;
    if (typeof dots?.hidePerformance === 'function' && typeof dots.render === 'function') {
      const hide = dots.hidePerformance.bind(dots);
      dots.hidePerformance = () => {
        hide();
        dots.render({ isActive: false, dotOpacities: [0, 0, 0], scale: 1, opacity: 0 }, dots.left, dots.posY.getCurrentPosition());
      };
    }
    const layoutCalc = (this as any).layoutCalculator;
    if (layoutCalc) {
      if (layoutCalc.setLineHeight) {
        const origSetLineHeight = layoutCalc.setLineHeight.bind(layoutCalc);
        layoutCalc.setLineHeight = (index: number, height: number) => {
          if (height <= 0) return;
          origSetLineHeight(index, height);
        };
      }
      if (layoutCalc.updateUnmeasuredHeights) {
        const origUpdate = layoutCalc.updateUnmeasuredHeights.bind(layoutCalc);
        layoutCalc.updateUnmeasuredHeights = (defaultHeight: number) => {
          if (defaultHeight <= 0) return;
          origUpdate(defaultHeight);
        };
      }
    }
    if (layoutCalc && layoutCalc.beginFrame) {
      const originalBeginFrame = layoutCalc.beginFrame.bind(layoutCalc);
      layoutCalc.beginFrame = (ctx: any, config: any) => {
        const res = originalBeginFrame(ctx, config);
        const height = ctx.containerHeight || this.size[1];
        const footerHeight = (this as any).bottomLine?.lineSize?.[1] || 0;
        if (!height || !footerHeight || !(this as any).hasBottomContent || !res.session.isValid) {
          return res;
        }

        if (this.cachedFooterOffset === null) {
          const footer = this.getBottomLineElement().firstElementChild as HTMLElement | null;
          const bottomLineWrapper = (this as any).bottomLine?.getElement() as HTMLElement | undefined;
          if (footer && bottomLineWrapper) {
            const offset = footer.getBoundingClientRect().bottom - bottomLineWrapper.getBoundingClientRect().top;
            this.cachedFooterOffset = offset > 0 ? offset : footerHeight;
          }
        }
        const footerBottomOffset = this.cachedFooterOffset ?? footerHeight;

        const { focalTopY, anchorOffset, interludeTotalHeight, activeInterludeAnchor, alignPosition } = res.session;
        const containerHeight = res.session.containerHeight || height;
        if (containerHeight <= 0) return res;
        let totalContentHeight = layoutCalc.totalLyricHeight;
        if (activeInterludeAnchor !== void 0) totalContentHeight += interludeTotalHeight;
        const unscrolledBottom = containerHeight * alignPosition - anchorOffset - focalTopY + totalContentHeight + footerBottomOffset;
        const endPosition = containerHeight * CREDITS_END_POSITION;

        if (unscrolledBottom <= endPosition) {
          const shift = endPosition - unscrolledBottom;
          res.session.alignPosition += shift / containerHeight;
          res.bounds.max = 0;
        } else {
          res.bounds.max = Math.max(0, unscrolledBottom - endPosition);
        }
        return res;
      };
    }

    const focusCtrl = (this as any).focusController;
    if (focusCtrl && focusCtrl.resolve) {
      const origResolve = focusCtrl.resolve.bind(focusCtrl);
      focusCtrl.resolve = (snapshot: any, lineCount: number, flags: any) => {
        const target = origResolve(snapshot, lineCount, flags);
        const groupCount = this.currentLyricGroups?.length ?? lineCount;
        if (
          !flags?.isAutoAlignSuspended &&
          flags?.hasBottomContent &&
          groupCount > 0 &&
          !snapshot.activeInterlude &&
          snapshot.scrollToIndex >= groupCount - 1
        ) {
          const lastGroup = this.currentLyricGroups[groupCount - 1];
          const lastStart = Number(lastGroup?.startTime ?? 0);
          const mainEnd = Number(lastGroup?.endTime ?? lastStart);
          const bgEnd = Number((lastGroup?.bgLine as any)?.getLine?.()?.endTime ?? 0);
          const lastEnd = Math.max(mainEnd, bgEnd);
          const effectiveEnd = lastEnd > lastStart ? lastEnd : (lastStart + 2000);
          const currentTime = Number(snapshot.currentTime ?? 0);
          if (currentTime >= effectiveEnd && snapshot.playingGroups.size === 0) {
            const bottomTarget = { type: 'bottom' as const };
            focusCtrl.target = bottomTarget;
            return bottomTarget;
          }
        }
        return target;
      };
    }
  }
}

export interface LyricsViewCallbacks {
  onClose: () => void;
  onVisibilityChange: (visible: boolean) => void;
  /** Without it, the full-screen menu has no Settings item. */
  onOpenSettings?: (from?: Origin) => void;
  /** A lyrics file dropped on the view; without it, dropping a file does nothing. */
  onDropFiles?: (files: File[]) => void;
}

export class LyricsView {
  private overlay: HTMLElement;
  private fullscreen = false;
  private browserFullscreen = false;
  private fullscreenAttempt = 0;
  private pendingFullscreenExit: Promise<void> | null = null;
  private returnToMain = false;
  private fullscreenControls: FullscreenControls | null = null;
  private mainActions = new TrackActions({ like: false });
  private releaseMainGlass?: () => void;
  private trackPanelShown = false;
  private instrumentalToggle: InstrumentalToggle | null = null;
  private lyricsFileMenu: LyricsFileMenu | null = null;
  private fullscreenTrigger: HTMLElement | null = null;
  private rootOverflow = '';
  private bodyOverflow = '';
  private statusEl: HTMLElement;
  private plainLyrics: HTMLElement;
  private player: CreditsLyricPlayer;
  private trackPanel: TrackPanel;
  private background: MeshGradientRenderer | null = null;
  private artworkUrl = '';
  private artworkVersion = 0;
  private lastTrackKey: unknown = undefined;
  private artworkRequestVersion = -1;
  private artworkTask: Promise<void> = Promise.resolve();
  private reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly events = new AbortController();
  private host: HTMLElement | null = null;
  private hostPosition = '';
  private changedHostPosition = false;
  private mountTimer: ReturnType<typeof setTimeout> | null = null;
  private pointerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPointerMove = 0;
  private mountFrame: number | null = null;
  private mountAttempts = 0;
  private requestedOpen = false;
  private lastPlaying: boolean | null = null;
  private lastProgress: number | null = null;
  private pendingSeek: { time: number; at: number } | null = null;
  private lines: LyricLine[] = [];
  private finalLyricStart: number | null = null;
  private creditsReadable = false;
  private creditResult: LyricsResult | null = null;
  private lastRomanizationKey = 'off';
  private backingCues: Array<{ element: HTMLElement; wrapper: HTMLElement; startMs: number; endMs: number; inferred: boolean }> = [];
  private isOpen = false;
  private animFrameId: number | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private frameErrorLogged = false;
  private resizeWake = new ResizeObserver(() => this.wakeLoop());
  private lastFrameTime = performance.now();
  private hiddenSiblings = new Map<HTMLElement, string>();
  private hostObserver = new MutationObserver(() => this.hideHostContent());
  private savedScrollTop = 0;
  private callbacks: LyricsViewCallbacks;

  constructor(callbacks: LyricsViewCallbacks) {
    this.callbacks = callbacks;
    this.overlay = document.createElement('div');
    this.overlay.id = 'liquid-lyrics-overlay';
    const layout = document.createElement('div');
    layout.className = 'll-layout';
    const lyricStage = document.createElement('div');
    lyricStage.className = 'll-lyric-stage';
    this.trackPanel = new TrackPanel(this.overlay, shown => {
      if (this.fullscreen) return;
      this.trackPanelShown = shown;
      this.placeMainActions();
    });
    layout.append(this.trackPanel.element, lyricStage);
    this.mainActions.element.classList.add('ll-main-actions');
    this.mainActions.menu.classList.add('ll-main-menu');
    this.mainActions.openSettings = callbacks.onOpenSettings ?? null;
    this.overlay.append(layout, ...this.mainActionParts());
    this.placeMainActions();

    this.player = new CreditsLyricPlayer();
    this.applyMotionPreference();
    this.player.setWordFadeWidth(0.5);
    this.player.setLinePosYSpringParams({ mass: CALM_SPRING_MASS });
    this.player.setReadingPosition(LYRIC_ALIGN_POSITION);
    this.player.setOptimizeOptions({ tryAdvanceStartTime: false });

    const playerElement = this.player.getElement();
    playerElement.classList.add('ll-player');
    lyricStage.appendChild(playerElement);
    playerElement.tabIndex = 0;
    playerElement.setAttribute('role', 'region');
    playerElement.setAttribute('aria-label', 'Lyrics. Use Up and Down to seek between lines.');
    this.player.addEventListener('line-click', (event) => {
      if (event instanceof LyricLineMouseEvent) this.seekToLine(event.line.getLine().startTime);
    });
    playerElement.addEventListener('keydown', (event) => {
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || !this.lines.length) return;
      event.preventDefault();
      // A second key press before Spotify catches up must step from the line just picked, not the old position.
      const progress = this.pendingSeek && this.lastProgress !== null ? this.lastProgress : this.getProgress();
      let index = this.lines.length - 1;
      if (event.key === 'Home') index = 0;
      else if (event.key === 'ArrowDown') index = this.lines.findIndex((line) => line.startTime > progress + 100);
      else if (event.key === 'ArrowUp') {
        while (index >= 0 && this.lines[index].startTime >= progress - 100) index--;
      }
      if (index >= 0) this.seekToLine(this.lines[index].startTime);
    });

    this.plainLyrics = document.createElement('div');
    this.plainLyrics.className = 'll-plain-lyrics';
    this.plainLyrics.tabIndex = 0;
    this.plainLyrics.setAttribute('role', 'region');
    this.plainLyrics.setAttribute('aria-label', 'Lyrics without timing');
    this.plainLyrics.hidden = true;
    lyricStage.appendChild(this.plainLyrics);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'll-status-msg';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');
    this.statusEl.textContent = 'Play a song to see its lyrics';
    lyricStage.appendChild(this.statusEl);

    window.addEventListener('keydown', (event) => {
      if (this.fullscreen && event.key === 'Tab') {
        const focusable = [...this.overlay.querySelectorAll<HTMLElement>('button, a[href], input, [tabindex="0"]')]
          .filter(element => element.getClientRects().length && !element.matches(':disabled'));
        const index = focusable.indexOf(document.activeElement as HTMLElement);
        if (focusable.length && (index < 0 || event.shiftKey && index === 0 || !event.shiftKey && index === focusable.length - 1)) {
          event.preventDefault();
          focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
        }
      }
      if (event.key === 'Escape' && this.requestedOpen && !event.defaultPrevented &&
          !event.isComposing && !this.escapeBelongsOutside(event.target)) {
        if (this.fullscreen) this.exitFullscreen();
        else this.callbacks.onClose();
      }
    }, { signal: this.events.signal });
    this.reducedMotion.addEventListener('change', () => this.applyMotionPreference(), { signal: this.events.signal });
    this.overlay.addEventListener('pointermove', this.onPointerMove, { passive: true, signal: this.events.signal });
    this.overlay.addEventListener('pointerleave', this.hideMainActions, { signal: this.events.signal });
    // Without preventDefault on dragover, Spotify's page would open a dropped file in place of the app.
    this.overlay.addEventListener('dragover', (event) => {
      if (!this.callbacks.onDropFiles || !event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }, { signal: this.events.signal });
    this.overlay.addEventListener('drop', (event) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!this.callbacks.onDropFiles || !files.length) return;
      event.preventDefault();
      this.callbacks.onDropFiles(files);
    }, { signal: this.events.signal });

    // The paused loop sleeps; these are the inputs that can move lines before the next poll.
    for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) {
      this.overlay.addEventListener(type, this.wakeLoop, { capture: true, passive: true, signal: this.events.signal });
    }
    this.resizeWake.observe(playerElement);
    globalThis.Spicetify?.Player.addEventListener('onplaypause', this.wakeLoop);
    globalThis.Spicetify?.Player.addEventListener('onprogress', this.wakeLoop);
  }

  // Spotify's search box, context menus and dialogs use Escape to dismiss themselves;
  // closing the lyrics as well would undo the user's place for a key meant elsewhere.
  private escapeBelongsOutside(target: EventTarget | null): boolean {
    if (!(target instanceof Element) || this.overlay.contains(target)) return false;
    return target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), ' +
      '[role="menu"], [role="dialog"], [role="listbox"]') !== null;
  }

  private seekToLine(time: number) {
    if (!Number.isFinite(time) || time < 0) return;
    globalThis.Spicetify?.Player.seek(time);
    this.player.resetScroll();
    this.player.setCurrentTime(time, true);
    this.updateCreditFocus(time);
    this.updateTimedBacking(time);
    this.lastProgress = time;
    this.pendingSeek = { time, at: performance.now() };
  }

  private getProgress() {
    const progress = globalThis.Spicetify?.Player.getProgress() ?? 0;
    return Number.isFinite(progress) ? Math.max(0, Math.round(progress)) : 0;
  }

  private applyMotionPreference() {
    const animate = !this.reducedMotion.matches;
    this.player.setEnableBlur(animate);
    this.player.setEnableSpring(animate);
    this.player.setEnableScale(false);
    this.background?.setStaticMode(!animate || !globalThis.Spicetify?.Player.isPlaying());
  }

  public setInstrumentalToggle(toggle: InstrumentalToggle | null) {
    this.instrumentalToggle = toggle;
    this.mainActions.instrumentalToggle = toggle;
    if (this.fullscreenControls) this.fullscreenControls.trackActions.instrumentalToggle = toggle;
  }

  public setLyricsFileMenu(menu: LyricsFileMenu | null) {
    this.lyricsFileMenu = menu;
    this.mainActions.lyricsFile = menu;
    if (this.fullscreenControls) this.fullscreenControls.trackActions.lyricsFile = menu;
  }

  public setLyrics(result: LyricsResult | null) {
    this.frameErrorLogged = false;
    if (!result || result.instrumental) {
      this.showStatus(getNoLyricsMessage(result?.instrumental));
      return;
    }

    this.creditResult = result;
    this.finalLyricStart = null;
    this.updateCreditFocus(0);

    if (result.lines.length && result.lines.every((line) => line.timing === 'none')) {
      this.lines = [];
      this.backingCues = [];
      this.player.setLyricLines([]);
      this.player.getBottomLineElement().replaceChildren();
      this.player.getElement().hidden = true;
      this.statusEl.hidden = true;
      this.statusEl.classList.remove('ll-status-loading');
      this.statusEl.removeAttribute('aria-busy');
      this.statusEl.replaceChildren();
      const romanization = this.romanizationFor(result);
      this.lastRomanizationKey = this.romanizationKey(romanization);
      this.overlay.classList.remove('ll-roman-above');
      this.plainLyrics.replaceChildren(...result.lines.map(line => plainLyricLine(line, romanization)));
      this.plainLyrics.appendChild(this.makeCredits(result));
      this.plainLyrics.hidden = false;
      this.plainLyrics.scrollTop = 0;
      return;
    }

    const romanization = this.romanizationFor(result);
    const lines = convertToAmllLines(result, romanization);
    if (lines.length === 0) {
      this.showStatus(getNoLyricsMessage());
      return;
    }

    this.lastRomanizationKey = this.romanizationKey(romanization);
    this.overlay.classList.toggle('ll-roman-above', romanization?.position === 'above');
    this.lines = lines;
    this.finalLyricStart = lines.filter(line => !line.isBG && line.words.some(word => word.word.trim()))
      .at(-1)?.startTime ?? null;
    this.plainLyrics.hidden = true;
    this.plainLyrics.replaceChildren();
    this.player.getElement().hidden = false;
    const progress = this.getProgress();
    this.statusEl.hidden = true;
    this.statusEl.classList.remove('ll-status-loading');
    this.statusEl.removeAttribute('aria-busy');
    this.statusEl.replaceChildren();
    this.player.getBottomLineElement().replaceChildren(this.makeCredits(result));
    this.player.invalidateFooterOffset();
    this.player.resetScroll();
    this.player.setLyricLines(lines, progress);
    this.refreshBackingCues();
    this.player.setCurrentTime(progress, true);
    this.updateCreditFocus(progress);
    this.updateTimedBacking(progress);
    this.player.update(0);
    this.lastPlaying = null;
    this.lastProgress = progress;
    this.pendingSeek = null;
    this.wakeLoop();
  }

  private romanizationFor(result: LyricsResult): RomanizationDisplay | null {
    if (!result.romanization) return null;
    if (result.romanization === 'liquid-lyrics' && !isAutoRomanizeOn()) return null;
    return romanizationDisplay();
  }

  private romanizationKey(display: RomanizationDisplay | null): string {
    return display ? `${display.position}:${display.swap}` : 'off';
  }

  /** Shows the current lyrics again after the romanization setting changes. */
  public refreshRomanization() {
    if (!this.creditResult) return;
    // Skip rebuilding when the effective romanization display for this track did not change.
    const nextKey = this.romanizationKey(this.romanizationFor(this.creditResult));
    if (nextKey !== this.lastRomanizationKey) this.setLyrics(this.creditResult);
  }

  private refreshBackingCues() {
    this.backingCues = this.player.currentLyricGroups.flatMap((group) => {
      const backing = group.bgLine?.getLine() as DisplayLyricLine | undefined;
      if (!backing?.words.length || !group.bgLine || !group.bgWrapper) return [];
      return [{ element: group.bgLine.getElement(), wrapper: group.bgWrapper,
        startMs: backing.words[0].startTime, endMs: backing.words[backing.words.length - 1].endTime,
        inferred: backing.inferredBacking === true }];
    });
  }

  public setLoading() {
    this.showStatus('Looking for lyrics…', true);
  }

  public setUnreachable() {
    this.showStatus('Can’t reach the lyrics servers right now');
  }

  private makeSkeleton(message: string): Node[] {
    const label = document.createElement('span');
    label.className = 'll-sr-only';
    label.textContent = message;
    const skeleton = document.createElement('div');
    skeleton.className = 'll-skeleton';
    skeleton.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < SKELETON_LINE_COUNT; i++) {
      const line = document.createElement('span');
      line.className = 'll-skeleton-line';
      skeleton.appendChild(line);
    }
    return [label, skeleton];
  }

  public setSongwriters(names: string[]) {
    const songwriters = getSongwriters(names);
    if (!this.creditResult || !songwriters.length || this.creditResult.songwriters?.length) return;
    this.creditResult = { ...this.creditResult, songwriters };
    const footer = this.overlay.querySelector('.ll-credits');
    footer?.replaceWith(this.makeCredits(this.creditResult));
    this.player.invalidateFooterOffset();
    this.wakeLoop();
  }

  private makeCredits(result: LyricsResult): HTMLElement {
    const footer = document.createElement('footer');
    footer.className = 'll-credits';
    footer.setAttribute('aria-label', 'Song and lyric credits');
    if (result.songwriters?.length) {
      const label = document.createElement('p');
      label.className = 'll-credits-label';
      label.textContent = 'Written by';
      const writers = document.createElement('p');
      writers.className = 'll-credits-writers';
      writers.textContent = result.songwriters.join(', ');
      footer.append(label, writers);
    }
    const provider = document.createElement('p');
    provider.className = 'll-credits-source';
    provider.textContent = `Provided by ${PROVIDER_CREDITS.get(result.source) ?? result.source}`;
    footer.appendChild(provider);
    if (result.romanization && this.romanizationFor(result)) {
      const romanizer = document.createElement('p');
      romanizer.className = 'll-credits-source';
      romanizer.textContent = result.romanization === 'apple'
        ? 'Romanization by Apple Music'
        : 'Romanization by Liquid Lyrics';
      footer.appendChild(romanizer);
    }
    return footer;
  }

  private showStatus(message: string, loading = false) {
    this.overlay.classList.remove('ll-roman-above');
    this.creditResult = null;
    this.lastRomanizationKey = 'off';
    this.finalLyricStart = null;
    this.updateCreditFocus(0);
    this.lines = [];
    this.backingCues = [];
    this.plainLyrics.hidden = true;
    this.plainLyrics.replaceChildren();
    this.player.getElement().hidden = true;
    this.player.setLyricLines([]);
    this.player.getBottomLineElement().replaceChildren();
    this.player.update(0);
    this.statusEl.classList.toggle('ll-status-loading', loading);
    if (loading) {
      this.statusEl.setAttribute('aria-busy', 'true');
      this.statusEl.replaceChildren(...this.makeSkeleton(message));
    } else {
      this.statusEl.removeAttribute('aria-busy');
      this.statusEl.textContent = message;
    }
    this.statusEl.hidden = false;
  }

  public updateTrack(track: unknown) {
    const trackKey = isRecord(track) && typeof track.uri === 'string'
      ? track.uri
      : isRecord(track) && typeof track.name === 'string'
        ? track.name
        : track;
    if (trackKey !== this.lastTrackKey) {
      this.lastTrackKey = trackKey;
      resetNoLyricsMessage();
    }
    this.trackPanel.updateTrack(track);
    const metadata = isRecord(track) && isRecord(track.metadata) ? track.metadata : {};
    const source = metadata.image_xlarge_url ?? metadata.image_large_url ?? metadata.image_url;
    const url = typeof source === 'string' ? source.replace(/^spotify:image:/, 'https://i.scdn.co/image/') : '';
    if (url === this.artworkUrl) return;
    this.artworkUrl = url;
    this.artworkVersion++;
    if (!url) {
      this.trackPanel.setArtwork(null, false);
      if (this.background) {
        this.background.getElement().dataset.ready = 'false';
        this.pruneStaleBackgroundMeshes(0);
      }
      return;
    }
    this.trackPanel.setArtwork(null, true);
    if (this.isOpen) this.loadArtwork();
  }

  private pruneStaleBackgroundMeshes(keepCount = 1) {
    const bg = this.background as any;
    if (Array.isArray(bg?.meshStates)) {
      if (bg.meshStates.length > keepCount) {
        const stale = bg.meshStates.splice(0, bg.meshStates.length - keepCount);
        for (const state of stale) {
          state.mesh?.dispose?.();
          state.texture?.dispose?.();
        }
      }
      if (keepCount === 1 && bg.meshStates.length === 1) {
        const remaining = bg.meshStates[0];
        if (typeof remaining?.alpha === 'number' && remaining.alpha < 1) {
          remaining.alpha = 1;
        }
      }
    }
  }

  private loadArtwork() {
    if (!this.artworkUrl) return;
    if (this.artworkRequestVersion === this.artworkVersion) return;
    const version = this.artworkVersion;
    this.artworkRequestVersion = version;
    const background = this.background;
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.src = this.artworkUrl;
    void image.decode().then(() => {
      if (version !== this.artworkVersion) return;
      this.trackPanel.setArtwork(image);
      if (!background) return;
      // Serialize texture uploads so an old track cannot overwrite a newer one.
      this.artworkTask = this.artworkTask.then(async () => {
        if (version !== this.artworkVersion) return;
        await background.setAlbum(image);
        if (version !== this.artworkVersion || !this.isOpen) {
          // AMLL drops faded-out meshes in its render loop, which does not run while paused.
          if (!this.isOpen) {
            this.pruneStaleBackgroundMeshes(1);
            background.pause();
            // Closed before the cover was shown: let the next open load it again, or the
            // background stays hidden until the track changes.
            if (version === this.artworkVersion) this.artworkRequestVersion = -1;
          }
          return;
        }
        this.pruneStaleBackgroundMeshes(2);
        background.getElement().dataset.ready = 'true';
        background.resume();
        background.setStaticMode(this.reducedMotion.matches || !globalThis.Spicetify?.Player.isPlaying());
        setTimeout(() => {
          if (version === this.artworkVersion) {
            this.pruneStaleBackgroundMeshes(1);
          }
        }, 1200);
      }).catch((error: unknown) => {
        if (version !== this.artworkVersion) return;
        this.artworkRequestVersion = -1;
        background.getElement().dataset.ready = 'false';
        logger.warn('[Liquid Lyrics] Artwork rendering failed:', error);
      });
    }).catch((error: unknown) => {
      if (version !== this.artworkVersion) return;
      this.artworkRequestVersion = -1;
      this.trackPanel.setArtwork(null, false);
      if (background) background.getElement().dataset.ready = 'false';
      logger.warn('[Liquid Lyrics] Artwork unavailable:', error);
    });
  }

  // pointermove fires at display rate, so one timer re-arms itself instead of being reset per event.
  private onPointerMove = () => {
    this.lastPointerMove = performance.now();
    if (this.pointerIdleTimer !== null || this.fullscreen) return;
    this.overlay.classList.add('ll-pointer-active');
    const check = () => {
      const left = MAIN_ACTIONS_SHOW_MS - (performance.now() - this.lastPointerMove);
      if (left > 0) this.pointerIdleTimer = setTimeout(check, left);
      else this.hideMainActions();
    };
    this.pointerIdleTimer = setTimeout(check, MAIN_ACTIONS_SHOW_MS);
  };

  private hideMainActions = () => {
    if (this.pointerIdleTimer !== null) clearTimeout(this.pointerIdleTimer);
    this.pointerIdleTimer = null;
    this.overlay.classList.remove('ll-pointer-active');
  };

  notify(message: string, error = false) {
    const actions = this.fullscreenControls?.trackActions ?? this.mainActions;
    if (isLiquidGlassOn() && actions.feedback.isConnected) actions.showFeedback(message, !error);
    else globalThis.Spicetify?.showNotification(message, error);
  }

  private mainActionParts(): HTMLElement[] {
    return [this.mainActions.element, this.mainActions.menu, this.mainActions.feedback];
  }

  // Beside the title under the cover while it shows, where the full-screen buttons sit; otherwise
  // in the top corner, which stays clear at every view width.
  private placeMainActions() {
    const home = this.trackPanelShown ? this.trackPanel.element : this.overlay;
    const { element } = this.mainActions;
    this.mainActions.menuPlacement = this.trackPanelShown ? 'above' : 'below-end';
    if (element.parentElement === home) return;
    this.mainActions.close(false);
    if (this.trackPanelShown) home.append(element);
    else this.mainActions.menu.before(element);
  }

  private getPageRoot(): HTMLElement | null {
    const selectors = [
      '.Root__main-view .main-view-container',
      '.Root__main-view',
      'main[aria-label]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector<HTMLElement>(sel);
      if (el) return el;
    }
    return null;
  }

  public enterFullscreen(trigger?: HTMLElement) {
    if (this.fullscreen) return;
    if (document.fullscreenElement && document.fullscreenElement !== this.overlay) {
      globalThis.Spicetify?.showNotification('Exit the current full-screen view first.', true);
      return;
    }
    if (!this.isOpen && !this.getPageRoot()) {
      globalThis.Spicetify?.showNotification('Could not open full screen. Try again when Spotify finishes loading.', true);
      return;
    }
    this.returnToMain = this.isOpen;
    this.mount();
    if (!this.isOpen) return;
    this.mainActions.close(false);
    this.hideMainActions();
    // Full screen has its own menu and status line; one of each keeps screen readers from hearing two.
    this.mainActions.clearFeedback();
    for (const part of this.mainActionParts()) part.remove();
    this.fullscreen = true;
    this.browserFullscreen = false;
    const attempt = ++this.fullscreenAttempt;
    this.rootOverflow = document.documentElement.style.overflow;
    this.bodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    this.fullscreenTrigger = trigger ?? null;
    this.overlay.classList.add('ll-fullscreen');
    this.overlay.setAttribute('role', 'dialog');
    this.overlay.setAttribute('aria-modal', 'true');
    this.overlay.setAttribute('aria-label', 'Liquid Lyrics full screen');
    document.body.append(this.overlay);
    this.trackPanel.setFullscreen(true);
    this.fullscreenControls = new FullscreenControls(() => this.exitFullscreen());
    this.fullscreenControls.trackActions.instrumentalToggle = this.instrumentalToggle;
    this.fullscreenControls.trackActions.lyricsFile = this.lyricsFileMenu;
    this.fullscreenControls.trackActions.openSettings = this.callbacks.onOpenSettings ?? null;
    this.trackPanel.element.append(this.fullscreenControls.element);
    this.overlay.append(this.fullscreenControls.exitButton, this.fullscreenControls.volume, this.fullscreenControls.trackActions.feedback);
    this.fullscreenControls.mountGlass(this.overlay, this.background);
    this.player.setReadingPosition(LYRIC_ALIGN_POSITION);
    this.fullscreenControls.update();
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.fullscreenControls.exitButton.focus();
    this.player.calcLayout(LayoutReason.Resize);
    // A blocked browser API still leaves a usable full-window lyrics view.
    const requestBrowserFullscreen = () => {
      if (!this.fullscreen || this.fullscreenAttempt !== attempt || !this.overlay.requestFullscreen) return;
      void this.overlay.requestFullscreen().then(() => {
        if (!this.fullscreen) {
          this.exitBrowserFullscreen();
          return;
        }
        if (this.fullscreenAttempt === attempt && document.fullscreenElement === this.overlay) {
          this.browserFullscreen = true;
        }
      }).catch(error => logger.info('[Liquid Lyrics] Using full-window mode:', error));
    };
    if (this.pendingFullscreenExit) void this.pendingFullscreenExit.then(requestBrowserFullscreen);
    else requestBrowserFullscreen();
  }

  private exitBrowserFullscreen() {
    if (document.fullscreenElement !== this.overlay) return;
    const exiting = document.exitFullscreen().catch(error =>
      logger.warn('[Liquid Lyrics] Full-screen exit failed:', error),
    ).finally(() => {
      if (this.pendingFullscreenExit === exiting) this.pendingFullscreenExit = null;
    });
    this.pendingFullscreenExit = exiting;
  }

  private onFullscreenChange = () => {
    if (!this.fullscreen) return;
    if (document.fullscreenElement === this.overlay) {
      this.browserFullscreen = true;
      return;
    }
    // Ignore stale fullscreenchange events queued by a prior exitFullscreen() before this attempt enters.
    if (this.browserFullscreen) this.exitFullscreen();
  };

  public exitFullscreen(returnToMain = this.returnToMain) {
    if (!this.fullscreen) return false;
    this.fullscreen = false;
    this.browserFullscreen = false;
    this.fullscreenAttempt++;
    document.documentElement.style.overflow = this.rootOverflow;
    document.body.style.overflow = this.bodyOverflow;
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.exitBrowserFullscreen();
    this.fullscreenControls?.dispose();
    this.fullscreenControls?.element.remove();
    this.fullscreenControls?.exitButton.remove();
    this.fullscreenControls?.volume.remove();
    this.player.setReadingPosition(LYRIC_ALIGN_POSITION);
    this.fullscreenControls = null;
    this.overlay.append(...this.mainActionParts());
    this.placeMainActions();
    this.overlay.classList.remove('ll-fullscreen');
    this.overlay.removeAttribute('role');
    this.overlay.removeAttribute('aria-modal');
    this.overlay.removeAttribute('aria-label');
    this.host?.prepend(this.overlay);
    this.trackPanel.setFullscreen(false);
    if (!returnToMain) this.unmount();
    else this.player.calcLayout(LayoutReason.Resize);
    this.fullscreenTrigger?.focus();
    this.fullscreenTrigger = null;
    return true;
  }

  public mount() {
    this.requestedOpen = true;
    if (this.isOpen) return;
    if (this.mountTimer !== null) clearTimeout(this.mountTimer);
    this.mountTimer = null;
    const pageRoot = this.getPageRoot();
    if (!pageRoot) {
      if (++this.mountAttempts < 50) this.mountTimer = setTimeout(() => this.mount(), 100);
      else {
        this.requestedOpen = false;
        this.mountAttempts = 0;
        globalThis.Spicetify?.showNotification('Could not open lyrics. Try opening them again.', true);
        this.callbacks.onClose();
      }
      return;
    }

    this.isOpen = true;
    this.mountAttempts = 0;
    this.host = pageRoot;
    this.hostPosition = pageRoot.style.position;
    this.changedHostPosition = getComputedStyle(pageRoot).position === 'static';
    if (this.changedHostPosition) pageRoot.style.position = 'relative';
    this.savedScrollTop = pageRoot.scrollTop;
    this.hideHostContent();
    pageRoot.prepend(this.overlay);
    this.releaseMainGlass = bindGlassControls([this.mainActions.menu]);
    this.trackPanel.mount();
    this.hostObserver.observe(pageRoot, { childList: true });
    pageRoot.scrollTop = 0;

    if (!this.background) {
      try {
        const canvas = document.createElement('canvas');
        canvas.className = 'll-background';
        this.background = new MeshGradientRenderer(canvas);
        this.background.setFPS(30);
        this.background.setFlowSpeed(2);
        this.background.setStaticMode(this.reducedMotion.matches);
        this.overlay.prepend(canvas);
      } catch (error) {
        logger.warn('[Liquid Lyrics] Background unavailable:', error);
      }
    }
    this.loadArtwork();
    this.callbacks.onVisibilityChange(true);

    this.startLoop();

    // AMLL measures its stage on layout. Remeasure after the browser places
    // the overlay so the anchor math uses the visible box, not a stale one.
    this.mountFrame = requestAnimationFrame(() => {
      this.mountFrame = null;
      if (!this.isOpen) return;
      pageRoot.scrollTop = 0;
      const rect = this.player.getElement().getBoundingClientRect();
      if (rect.height > 0) {
        this.player.size[0] = rect.width;
        this.player.size[1] = rect.height;
      }
      const progress = this.getProgress();
      if (this.lines.length > 0) {
        if (!this.reducedMotion.matches) {
          this.player.playEntryAnimation(progress);
          this.refreshBackingCues();
          this.updateCreditFocus(progress);
          this.updateTimedBacking(progress);
        } else {
          this.player.setCurrentTime(progress, true);
          this.player.calcLayout(LayoutReason.Resize);
          this.updateCreditFocus(progress);
          this.updateTimedBacking(progress);
          this.player.update(0);
        }
        this.lastProgress = progress;
      }
    });
  }

  private hideHostContent() {
    if (!this.host) return;
    for (const child of this.host.children) {
      if (!(child instanceof HTMLElement) || child === this.overlay) continue;
      if (!this.hiddenSiblings.has(child)) this.hiddenSiblings.set(child, child.style.display);
      child.style.display = 'none';
    }
  }

  public unmount() {
    if (this.fullscreen) {
      this.returnToMain = true;
      this.exitFullscreen();
    }
    this.requestedOpen = false;
    this.mountAttempts = 0;
    if (this.mountTimer !== null) clearTimeout(this.mountTimer);
    this.mountTimer = null;
    if (this.mountFrame !== null) cancelAnimationFrame(this.mountFrame);
    this.mountFrame = null;
    if (!this.isOpen) return;
    this.isOpen = false;

    this.stopLoop();
    this.mainActions.close(false);
    this.releaseMainGlass?.();
    this.mainActions.clearFeedback();
    this.releaseMainGlass = undefined;
    this.hideMainActions();
    this.player.pause();
    this.background?.pause();
    this.pruneStaleBackgroundMeshes(1);

    this.hostObserver.disconnect();
    this.trackPanel.unmount();
    this.overlay.remove();

    for (const [el, display] of this.hiddenSiblings) {
      el.style.display = display;
    }
    this.hiddenSiblings.clear();
    if (this.host) {
      if (this.changedHostPosition) this.host.style.position = this.hostPosition;
      this.host.scrollTop = this.savedScrollTop;
    }
    this.host = null;
    this.callbacks.onVisibilityChange(false);
  }

  public dispose() {
    this.events.abort();
    this.mainActions.dispose();
    this.resizeWake.disconnect();
    globalThis.Spicetify?.Player.removeEventListener('onplaypause', this.wakeLoop);
    globalThis.Spicetify?.Player.removeEventListener('onprogress', this.wakeLoop);
    this.unmount();
    this.pruneStaleBackgroundMeshes(0);
    this.background?.dispose();
    this.background = null;
    this.player.dispose();
  }

  public getIsVisible() {
    return this.requestedOpen;
  }

  private startLoop() {
    this.lastFrameTime = performance.now();
    this.lastPlaying = null;
    this.lastProgress = null;
    this.pendingSeek = null;
    if (this.animFrameId === null && this.idleTimer === null) this.animFrameId = requestAnimationFrame(this.onFrame);
  }

  private wakeLoop = () => {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    // Springs must not advance by the time spent asleep.
    this.lastFrameTime = performance.now();
    this.animFrameId = requestAnimationFrame(this.onFrame);
  };

  private updateCreditFocus(progress: number) {
    const readable = this.finalLyricStart !== null && progress >= this.finalLyricStart;
    if (readable !== this.creditsReadable) {
      this.creditsReadable = readable;
      this.player.getBottomLineElement().classList.toggle('ll-credits-readable', readable);
    }
  }

  private updateTimedBacking(progress: number) {
    for (const cue of this.backingCues) {
      const finished = progress >= cue.endMs;
      const isPast = progress >= cue.endMs + 450;
      if (finished && !isPast && !cue.wrapper.classList.contains('ll-backing-finished')) {
        cue.wrapper.style.setProperty('--ll-backing-height', `${cue.wrapper.offsetHeight}px`);
      }
      cue.element.classList.toggle('ll-backing-singing', cue.inferred && progress >= cue.startMs && progress < cue.endMs);
      cue.element.classList.toggle('ll-backing-finished', finished);
      cue.wrapper.classList.toggle('ll-backing-finished', finished);
      cue.wrapper.classList.toggle('ll-backing-past', isPast);
    }
  }

  private stopLoop() {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.animFrameId === null) return;
    cancelAnimationFrame(this.animFrameId);
    this.animFrameId = null;
  }

  private onFrame = (now: number) => {
    this.animFrameId = null;
    if (!this.isOpen) return;
    let active = true;
    try {
      active = this.renderFrame(now);
    } catch (error) {
      // Keep the loop alive: one bad frame (e.g. an AMLL internal changing shape) must not freeze lyrics until reopen.
      if (!this.frameErrorLogged) {
        this.frameErrorLogged = true;
        logger.error('[Liquid Lyrics] Lyrics frame failed:', error);
      }
    }
    if (!this.isOpen || this.animFrameId !== null || this.idleTimer !== null) return;
    if (active) this.animFrameId = requestAnimationFrame(this.onFrame);
    // Paused and settled: poll slowly for changes that fire no event, such as volume in fullscreen.
    else this.idleTimer = setTimeout(this.wakeLoop, IDLE_POLL_MS);
  };

  private renderFrame(now: number): boolean {
    if (this.fullscreen) this.fullscreenControls?.update();
    else this.mainActions.update();
    const deltaMs = Math.min(Math.max(now - this.lastFrameTime, 0), 100);
    this.lastFrameTime = now;
    const spotifyPlayer = globalThis.Spicetify?.Player;
    if (!spotifyPlayer) return false;
    if (this.player.size[1] <= 0) {
      const rect = this.player.getElement().getBoundingClientRect();
      // Hidden behind a status message: sleep. The resize observer wakes the loop once the player shows.
      if (rect.height <= 0) return false;
      this.player.size[0] = rect.width;
      this.player.size[1] = rect.height;
    }
    const playing = spotifyPlayer.isPlaying();
    if (playing !== this.lastPlaying) {
      if (playing) {
        (this.player as any).seekDetector?.reset();
        this.player.resume();
      } else {
        this.player.pause();
      }
      this.background?.setStaticMode(!playing || this.reducedMotion.matches);
      this.background?.resume();
      this.lastPlaying = playing;
    }
    if (this.mountFrame !== null && this.lines.length > 0) return true;
    let progress = this.getProgress();
    // Spotify reports the old position for a moment after our own seek; reading it as another seek
    // jumps the lyrics back and forth. Hold the target until Spotify catches up. The match window stays
    // small so a seek to the next line, often under a second away, isn't mistaken for having landed.
    if (this.pendingSeek) {
      const elapsed = performance.now() - this.pendingSeek.at;
      const expected = this.pendingSeek.time + (playing ? elapsed : 0);
      if (Math.abs(progress - expected) < 100 || elapsed > 1000) this.pendingSeek = null;
      else progress = Math.round(expected);
    }
    const seeking = this.lastProgress === null || Math.abs(progress - this.lastProgress) > 1000;
    if (playing && !seeking && this.lastProgress !== null && progress < this.lastProgress && this.lastProgress - progress < 200) {
      progress = this.lastProgress;
    }
    const progressChanged = progress !== this.lastProgress;
    if (playing || seeking || progressChanged) {
      this.player.setCurrentTime(progress, seeking);
      this.updateCreditFocus(progress);
      this.lastProgress = progress;
    }
    const animating = playing || seeking || progressChanged || this.player.hasActiveAnimations();
    if (animating) {
      this.player.update(deltaMs);
      this.updateTimedBacking(progress);
    }
    return animating;
  }
}
