import { isLiquidGlassOn } from '../storage/experiments';
import { GlassMorph, originOf, type Origin } from './glass-morph';
import { GlassPress } from './glass-press';
import { bindGlassControls } from './glass-controls';
import { SETTINGS_ICON } from './settings-panel';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HEART_OUTLINE = '<path d="M13.764 2.727a4.057 4.057 0 00-5.488-.253.558.558 0 01-.31.112.531.531 0 01-.311-.112 4.054 4.054 0 00-5.487.253A4.05 4.05 0 00.974 5.61c0 1.089.424 2.113 1.168 2.855l4.462 5.223a1.791 1.791 0 002.726 0l4.435-5.195A4.052 4.052 0 0014.96 5.61a4.057 4.057 0 00-1.196-2.883zm-.722 5.098L8.58 13.048c-.307.36-.921.36-1.228 0L2.864 7.797a3.072 3.072 0 01-.905-2.187c0-.826.321-1.603.905-2.187a3.091 3.091 0 012.191-.913 3.05 3.05 0 011.957.709c.041.036.408.351.954.351.531 0 .906-.31.94-.34a3.075 3.075 0 014.161.192 3.1 3.1 0 01-.025 4.403z"/>';
const HEART_FILLED = '<path d="M13.797 2.727a4.057 4.057 0 00-5.488-.253.558.558 0 01-.31.112.531.531 0 01-.311-.112 4.054 4.054 0 00-5.487.253c-.77.77-1.194 1.794-1.194 2.883s.424 2.113 1.168 2.855l4.462 5.223a1.791 1.791 0 002.726 0l4.435-5.195a4.052 4.052 0 001.195-2.883 4.057 4.057 0 00-1.196-2.883z"/>';
const ICON_OPEN_TRACK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M15 7V1H9v1h4.29L7.11 8.18l.71.71L14 2.71V7h1zM1 15h12V9h-1v5H2V4h5V3H1v12z" clip-rule="evenodd"/></svg>';
const ICON_ARTIST = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.692 9.133a.202.202 0 01-.1-.143.202.202 0 01.046-.169l.925-1.084a4.035 4.035 0 00.967-2.619v-.353a4.044 4.044 0 00-1.274-2.94A4.011 4.011 0 007.233.744C5.124.881 3.472 2.7 3.472 4.886v.232c0 .96.343 1.89.966 2.618l.925 1.085a.203.203 0 01.047.169.202.202 0 01-.1.143l-2.268 1.304a4.04 4.04 0 00-2.041 3.505V15h1v-1.058c0-1.088.588-2.098 1.537-2.637L5.808 10a1.205 1.205 0 00.316-1.828l-.926-1.085a3.028 3.028 0 01-.726-1.969v-.232c0-1.66 1.241-3.041 2.826-3.144a2.987 2.987 0 012.274.812c.618.579.958 1.364.958 2.21v.354c0 .722-.258 1.421-.728 1.969l-.925 1.085A1.205 1.205 0 009.194 10l.341.196c.284-.248.6-.459.954-.605l-.797-.458zM13 6.334v4.665a2.156 2.156 0 00-1.176-.351c-1.2 0-2.176.976-2.176 2.176S10.625 15 11.824 15 14 14.024 14 12.824V8.065l1.076.622.5-.866L13 6.334zM11.824 14a1.177 1.177 0 01-1.176-1.176A1.177 1.177 0 1111.824 14z"/></svg>';
const ICON_ALBUM = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.5 0a7.5 7.5 0 100 15 7.5 7.5 0 000-15zm0 14.012C3.909 14.012.988 11.091.988 7.5S3.909.988 7.5.988s6.512 2.921 6.512 6.512-2.921 6.512-6.512 6.512zM7.5 5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zm0 4.012c-.834 0-1.512-.678-1.512-1.512S6.666 5.988 7.5 5.988s1.512.679 1.512 1.512S8.334 9.012 7.5 9.012z"/></svg>';
const ICON_LINK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8.492 6.619a.522.522 0 00.058.737c.45.385.723.921.77 1.511.046.59-.14 1.163-.524 1.613l-2.372 2.777c-.385.45-.921.724-1.512.77a2.21 2.21 0 01-1.613-.524 2.22 2.22 0 01-.246-3.125l1.482-1.735a.522.522 0 10-.795-.679L2.259 9.7a3.266 3.266 0 00.362 4.599 3.237 3.237 0 002.374.771 3.234 3.234 0 002.224-1.134l2.372-2.777c.566-.663.84-1.505.771-2.375A3.238 3.238 0 009.228 6.56a.523.523 0 00-.736.059zm4.887-4.918A3.233 3.233 0 0011.004.93 3.234 3.234 0 008.78 2.064L6.409 4.84a3.241 3.241 0 00-.772 2.374 3.238 3.238 0 001.134 2.224.519.519 0 00.738-.058.522.522 0 00-.058-.737 2.198 2.198 0 01-.771-1.511 2.208 2.208 0 01.524-1.613l2.372-2.777c.385-.45.921-.724 1.512-.77a2.206 2.206 0 011.613.524 2.22 2.22 0 01.246 3.125l-1.482 1.735a.522.522 0 10.795.679L13.741 6.3a3.266 3.266 0 00-.362-4.599z"/></svg>';
const ICON_NOTE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 1H6v9.05A2.5 2.5 0 107 12V4h5v5.05A2.5 2.5 0 1013 11V1z"/></svg>';
const ICON_FILE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1h6.5L13 4.5V15H3V1zm1.5 1.5v11h7V5.5H8.5v-3h-4zm3 4h1v2.5H11v1H8.5V12.5h-1V10H5V9h2.5V6.5z"/></svg>';
const ICON_FILE_REMOVE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1h6.5L13 4.5V15H3V1zm1.5 1.5v11h7V5.5H8.5v-3h-4zM5 9h6v1H5V9z"/></svg>';
const ICON_CHECK_CIRCLE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 15A7 7 0 108 1a7 7 0 000 14zm3.78-8.72a.75.75 0 00-1.06-1.06L6.75 9.19 5.28 7.72a.75.75 0 00-1.06 1.06l2 2a.75.75 0 001.06 0l4.5-4.5z"/></svg>';
const ICON_ERROR_CIRCLE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 15A7 7 0 108 1a7 7 0 000 14zM8 4a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 018 4zm0 7.75a.875.875 0 100-1.75.875.875 0 000 1.75z"/></svg>';

export type InstrumentalToggle = { marked: boolean; toggle: () => void };
export type LyricsFileMenu = { hasFile: boolean; add: () => void; remove: () => void };

export interface TrackActionsOptions {
  /** Off in the main view, where Spotify's player bar already has the heart. */
  like?: boolean;
}

export class TrackActions {
  readonly element = document.createElement('div');
  private like = document.createElement('button');
  private more = document.createElement('button');
  // Mounted by the caller outside .ll-track-actions: inside that absolutely positioned box the
  // menu's backdrop-filter could not see the artwork behind it, so text sat on unblurred art.
  readonly menu = document.createElement('div');
  readonly feedback = document.createElement('div');
  private feedbackTimer: ReturnType<typeof setTimeout> | undefined;
  private feedbackExit?: Animation;
  private releaseFeedbackGlass?: () => void;
  private fxTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingHeart: { uri: string | undefined; liked: boolean; until: number } | undefined;
  private copyRequest = 0;
  private events = new AbortController();
  private readonly press: GlassPress;
  private readonly morph = new GlassMorph(this.menu);
  // The menu stays shown while it shrinks back into its button, so `hidden` lags behind this.
  private menuOpen = false;
  private uri: string | undefined;
  instrumentalToggle: InstrumentalToggle | null = null;
  lyricsFile: LyricsFileMenu | null = null;
  openSettings: ((from?: Origin) => void) | null = null;
  /** Centered above the button by default; 'below-end' for a button in the view's top-right corner. */
  menuPlacement: 'above' | 'below-end' = 'above';

  constructor({ like = true }: TrackActionsOptions = {}) {
    this.element.className = 'll-track-actions';
    this.like.type = this.more.type = 'button';
    this.like.className = 'll-track-like';
    const icons = globalThis.Spicetify?.SVGIcons;
    // Use our matched outline/filled heart pair instead of Spicetify.SVGIcons, whose heart and
    // heart-active paths have different bounds/offsets in viewBox="0 0 16 16" and jump on click.
    const heartFilled = HEART_FILLED;
    const spawnParticles = (layer: HTMLElement, count: number, spreadMin: number, spreadMax: number, dropPx: number) => {
      for (let i = 0; i < count; i++) {
        const dot = document.createElement('span');
        dot.className = 'll-heart-particle';
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.35;
        const dist = spreadMin + Math.random() * (spreadMax - spreadMin);
        dot.style.setProperty('--tx', `${(Math.cos(angle) * dist).toFixed(1)}px`);
        dot.style.setProperty('--ty', `${(Math.sin(angle) * dist).toFixed(1)}px`);
        dot.style.setProperty('--drop', `${dropPx}px`);
        dot.style.setProperty('--p-size', `${(2 + Math.random() * 1.1).toFixed(1)}px`);
        dot.style.setProperty('--p-dur', `${340 + Math.round(Math.random() * 90)}ms`);
        layer.append(dot);
      }
    };
    const playHeartFx = (isLiking: boolean) => {
      clearTimeout(this.fxTimer);
      this.like.querySelectorAll('.ll-heart-fx').forEach(node => node.remove());
      this.like.classList.remove('ll-heart-popping', 'll-heart-breaking');
      if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const fx = document.createElement('span');
      fx.className = 'll-heart-fx';
      fx.setAttribute('aria-hidden', 'true');
      if (isLiking) {
        spawnParticles(fx, 7, 13, 18, 0);
      } else {
        for (const side of ['left', 'right'] as const) {
          const half = document.createElementNS(SVG_NS, 'svg');
          half.setAttribute('viewBox', '0 0 16 16');
          half.setAttribute('aria-hidden', 'true');
          half.setAttribute('class', `ll-heart-split ll-heart-split-${side}`);
          half.innerHTML = heartFilled;
          fx.append(half);
        }
        spawnParticles(fx, 6, 11, 16, 4);
      }
      this.like.append(fx);
      requestAnimationFrame(() => {
        if (!this.events.signal.aborted && this.like.isConnected) {
          this.like.classList.add(isLiking ? 'll-heart-popping' : 'll-heart-breaking');
        }
      });
      this.fxTimer = setTimeout(() => {
        fx.remove();
        this.like.classList.remove('ll-heart-popping', 'll-heart-breaking');
      }, 460);
    };
    this.like.innerHTML = `<svg class="ll-heart-main" viewBox="0 0 16 16" aria-hidden="true"><g class="ll-heart-outline">${HEART_OUTLINE}</g><g class="ll-heart-fill">${heartFilled}</g></svg>`;
    this.like.addEventListener('animationend', event => {
      if (event.animationName === 'll-heart-pop') this.like.classList.remove('ll-heart-popping');
      if (event.animationName === 'll-heart-unheart-settle') this.like.classList.remove('ll-heart-breaking');
    });
    this.like.addEventListener('click', () => {
      playHeartFx(this.toggleHeart());
    });
    this.more.setAttribute('aria-label', 'More track actions');
    this.more.setAttribute('aria-haspopup', 'menu');
    this.more.setAttribute('aria-expanded', 'false');
    this.more.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${icons?.more ?? '<path d="M2 6.5a1.5 1.5 0 10-.001 2.999A1.5 1.5 0 002 6.5zm6 0a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm6 0a1.5 1.5 0 10-.001 2.999A1.5 1.5 0 0014 6.5z"/>'}</svg>`;
    this.more.addEventListener('click', () => this.menuOpen ? this.close() : this.open());
    this.menu.className = 'll-track-menu';
    this.menu.setAttribute('role', 'menu');
    this.menu.setAttribute('aria-label', 'Track actions');
    this.menu.hidden = true;
    this.feedback.className = 'll-track-feedback';
    this.feedback.setAttribute('role', 'status');
    this.feedback.setAttribute('aria-live', 'polite');
    this.feedback.setAttribute('aria-atomic', 'true');
    this.feedback.hidden = true;
    if (like) this.element.append(this.like);
    this.element.append(this.more);
    this.press = new GlassPress(like ? [this.like, this.more] : [this.more]);
    const onKeyDown = (event: KeyboardEvent) => {
      if (!this.menuOpen) return;
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
        }
        this.close();
        return;
      }
      const items = [...this.menu.querySelectorAll<HTMLButtonElement>('button')];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      let next = index;
      if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
      else if (event.key === 'ArrowUp') next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      else return;
      event.preventDefault();
      items[next]?.focus();
    };
    this.element.addEventListener('keydown', onKeyDown);
    this.menu.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', event => {
      if (this.menuOpen && event.target instanceof Node && !this.element.contains(event.target) && !this.menu.contains(event.target)) this.close(false);
    }, { signal: this.events.signal });
    // The menu is placed from the button's position when it opens, so a layout change would strand it.
    addEventListener('resize', () => this.close(false), { signal: this.events.signal });
    this.update();
  }

  private resolveLiked(uri: string | undefined, actualLiked: boolean) {
    if (this.pendingHeart) {
      if (this.pendingHeart.uri !== uri || Date.now() >= this.pendingHeart.until || actualLiked === this.pendingHeart.liked) {
        this.pendingHeart = undefined;
      } else {
        return this.pendingHeart.liked;
      }
    }
    return actualLiked;
  }

  private toggleHeart() {
    const player = globalThis.Spicetify?.Player;
    const uri = player?.data?.item?.uri;
    const wasLiked = this.resolveLiked(uri, player?.getHeart?.() ?? (this.like.getAttribute('aria-pressed') === 'true'));
    const nextLiked = !wasLiked;
    this.pendingHeart = { uri, liked: nextLiked, until: Date.now() + 1500 };
    player?.toggleHeart?.();
    this.update();
    return nextLiked;
  }

  update() {
    const player = globalThis.Spicetify?.Player;
    const uri = player?.data?.item?.uri;
    if (uri !== this.uri) {
      this.close(false);
      this.pendingHeart = undefined;
      this.uri = uri;
    }
    const track = typeof uri === 'string' && /^spotify:track:[A-Za-z0-9]{22}$/.test(uri);
    const hideLike = !track || !player?.getHeart || !player.toggleHeart;
    if (this.like.hidden !== hideLike) this.like.hidden = hideLike;
    if (this.more.hidden !== !track) this.more.hidden = !track;
    const liked = this.resolveLiked(uri, player?.getHeart?.() ?? false);
    if (this.like.getAttribute('aria-pressed') !== String(liked)) {
      this.like.setAttribute('aria-pressed', String(liked));
      this.like.setAttribute('aria-label', liked ? 'Remove from Liked Songs' : 'Save to Liked Songs');
    }
  }

  dispose() {
    this.events.abort();
    this.press.dispose();
    this.morph.dispose();
    this.clearFeedback();
    clearTimeout(this.fxTimer);
    this.pendingHeart = undefined;
    this.feedback.remove();
    this.menu.remove();
    this.element.remove();
  }

  clearFeedback() {
    ++this.copyRequest;
    this.hideFeedback();
  }

  private hideFeedback() {
    this.feedbackExit?.cancel();
    clearTimeout(this.feedbackTimer);
    this.feedback.hidden = true;
    this.releaseFeedbackGlass?.();
    this.releaseFeedbackGlass = undefined;
  }

  showFeedback(message: string, ok = true, request = ++this.copyRequest) {
    if (this.events.signal.aborted || request !== this.copyRequest) return;
    clearTimeout(this.feedbackTimer);
    this.feedback.dataset.state = ok ? 'success' : 'error';
    const icon = document.createElement('span');
    icon.className = 'll-feedback-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = ok ? ICON_CHECK_CIRCLE : ICON_ERROR_CIRCLE;
    const label = document.createElement('span');
    label.className = 'll-feedback-label';
    label.textContent = message;
    this.feedback.replaceChildren(icon, label);
    this.feedback.hidden = false;
    this.releaseFeedbackGlass ??= bindGlassControls([this.feedback]);
    this.feedbackExit?.cancel();
    if (isLiquidGlassOn() && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.feedbackExit = this.feedback.animate([{ opacity: 1 }, { opacity: 0 }],
        { delay: 2320, duration: 180, easing: 'ease-in', fill: 'forwards' });
    }
    this.feedbackTimer = setTimeout(() => this.hideFeedback(), 2500);
  }

  // `shrink` is false when the menu hands over to a panel that grows out of it, so it vanishes in place.
  close(restoreFocus = true, shrink = true) {
    const wasOpen = this.menuOpen;
    this.menuOpen = false;
    this.more.setAttribute('aria-expanded', 'false');
    if (!wasOpen) return;
    if (isLiquidGlassOn() && shrink) {
      this.menu.inert = true;
      this.morph.close(originOf(this.more), () => {
        this.menu.hidden = true;
        this.menu.inert = false;
      });
    } else {
      this.morph.finish();
      this.menu.hidden = true;
    }
    if (restoreFocus) this.more.focus();
  }

  private open() {
    const api = globalThis.Spicetify;
    const item = api?.Player.data?.item;
    const uri = item?.uri;
    if (!uri || !/^spotify:track:[A-Za-z0-9]{22}$/.test(uri)) return;
    this.menu.replaceChildren();
    const action = (label: string, iconSvg: string, run: (from: Origin) => void, isDividerBefore = false, isLiked = false, handsOver = false) => {
      if (isDividerBefore) {
        const divider = document.createElement('div');
        divider.className = 'll-track-menu-divider';
        divider.setAttribute('role', 'separator');
        divider.setAttribute('aria-hidden', 'true');
        this.menu.append(divider);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      if (isLiked) button.classList.add('ll-menu-liked');

      const labelSpan = document.createElement('span');
      labelSpan.className = 'll-menu-label';
      labelSpan.textContent = label;

      const iconSpan = document.createElement('span');
      iconSpan.className = 'll-menu-icon';
      iconSpan.innerHTML = iconSvg;

      button.append(labelSpan, iconSpan);
      button.addEventListener('click', () => {
        const from = originOf(this.menu);
        this.close(true, !handsOver);
        run(from);
      });
      this.menu.append(button);
    };
    const liked = this.resolveLiked(uri, api?.Player.getHeart?.() ?? false);
    //green heart hehe
    if (api?.Player.getHeart && api.Player.toggleHeart) {
      const heartIcon = liked
        ? `<svg viewBox="0 0 16 16" aria-hidden="true">${HEART_FILLED}</svg>`
        : `<svg viewBox="0 0 16 16" aria-hidden="true">${HEART_OUTLINE}</svg>`;
      action(liked ? 'Remove from Liked Songs' : 'Save to Liked Songs', heartIcon, () => {
        this.toggleHeart();
      }, false, liked);
    }
    const navigate = (label: string, iconSvg: string, target: string | undefined) => {
      const match = target && /^spotify:(track|artist|album):([A-Za-z0-9]{22})$/.exec(target);
      if (match && api?.Platform?.History) action(label, iconSvg, () => api.Platform?.History?.push(`/${match[1]}/${match[2]}`));
    };
    const spotifyIcon = (name: string, fallback: string) => {
      const glyph = api?.SVGIcons?.[name];
      return glyph ? `<svg viewBox="0 0 16 16" aria-hidden="true">${glyph}</svg>` : fallback;
    };
    navigate('Go to song', spotifyIcon('external-link', ICON_OPEN_TRACK), uri);
    navigate('Go to artist', spotifyIcon('artist', ICON_ARTIST), item?.artists?.[0]?.uri ?? item?.metadata?.artist_uri);
    navigate('Go to album', spotifyIcon('album', ICON_ALBUM), item?.album?.uri ?? item?.metadata?.album_uri);
    if (navigator.clipboard?.writeText) action('Copy Song Link', spotifyIcon('copy', ICON_LINK), () => {
      const request = ++this.copyRequest;
      void navigator.clipboard.writeText(`https://open.spotify.com/track/${uri.split(':')[2]}`)
        .then(() => this.showFeedback('Song link copied', true, request))
        .catch(() => this.showFeedback('Could not copy song link', false, request));
    }, true);
    const instrumental = this.instrumentalToggle;
    if (instrumental) action(instrumental.marked ? 'Unmark instrumental' : 'Mark as instrumental',
      spotifyIcon('lyrics', ICON_NOTE), instrumental.toggle);
    const file = this.lyricsFile;
    if (file) action(file.hasFile ? 'Replace lyrics file' : 'Add lyrics file', ICON_FILE, file.add);
    if (file?.hasFile) action('Remove lyrics file', ICON_FILE_REMOVE, file.remove);
    const openSettings = this.openSettings;
    // Settings grows out of the menu it replaces rather than the menu shrinking back into its button.
    if (openSettings) action('Settings', SETTINGS_ICON, from => openSettings(from), true, false, true);
    const grows = isLiquidGlassOn();
    this.menu.classList.toggle('ll-grows', grows);
    this.menu.dataset.placement = this.menuPlacement;
    this.menu.hidden = false;
    this.menu.inert = false;
    this.menuOpen = true;
    this.morph.unstyle();
    const anchor = this.more.getBoundingClientRect();
    const host = this.menu.offsetParent?.getBoundingClientRect() ?? new DOMRect(0, 0, innerWidth, innerHeight);
    if (this.menuPlacement === 'below-end') {
      // Right-aligned to the button, so a corner button keeps the menu inside the view.
      this.menu.style.setProperty('--ll-menu-y', `${anchor.bottom - host.top}px`);
      this.menu.style.setProperty('--ll-menu-right', `${host.right - anchor.right}px`);
      this.more.setAttribute('aria-expanded', 'true');
      if (grows) this.morph.open(originOf(this.more));
      this.menu.querySelector('button')?.focus();
      return;
    }
    this.menu.style.setProperty('--ll-menu-x', `${anchor.left + anchor.width / 2 - host.left}px`);
    this.menu.style.setProperty('--ll-menu-y', `${host.bottom - anchor.top}px`);
    this.menu.style.setProperty('--ll-menu-shift', '0px');
    const bounds = this.menu.getBoundingClientRect();
    // The lyrics view clips the menu at its own edges, which are the window's only in full screen.
    const clip = this.menu.closest('#liquid-lyrics-overlay')?.getBoundingClientRect() ?? new DOMRect(0, 0, innerWidth, innerHeight);
    const shift = Math.max(clip.left + 8 - bounds.left, Math.min(0, clip.right - 8 - bounds.right));
    this.menu.style.setProperty('--ll-menu-shift', `${shift}px`);
    this.more.setAttribute('aria-expanded', 'true');
    if (grows) this.morph.open(originOf(this.more));
    this.menu.querySelector('button')?.focus();
  }
}
