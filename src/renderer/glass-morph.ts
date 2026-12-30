// A glass panel that grows out of the control that opened it and shrinks back into it, after
// rust-glass's popups (widgets/popup.rs, under the MIT notice in glass-thumb.ts). The panel keeps
// its full-size layout throughout and a clip shows the growing shape, so neither its layout nor its
// lens map is rebuilt every frame. The content fades in from a blur as the bubble forms.
import { smoothstep, Spring, type Tuning } from '@abirwalker/web-glass';
import { POINTS } from './glass-thumb';

// rust-glass opens a popup over its control, so the bubble always touches it. Ours open beside
// their control, so the position and size share one spring: every edge then travels in step from
// the control's edge to the panel's, and the bubble stays on the control until near the end.
// A fifth quicker than rust-glass, whose move (0.36, 0.80) and size (0.40, 0.72) springs meet here.
const OPEN_SHAPE: Tuning = { response: 0.3, damping: 0.76 };
const CLOSE_SHAPE: Tuning = { response: 0.24, damping: 0.95 };
const OPEN_FORM: Tuning = { response: 0.24, damping: 1 };
const CLOSE_FORM: Tuning = { response: 0.19, damping: 1 };
const FORMING_BLUR = 10;
// Sub-pixel differences in the shape are invisible, so it settles at a tenth of a pixel.
const PIXELS = 0.1;

interface Shape { x: number; y: number; width: number; height: number; radius: number }

/** Where a panel grows from or shrinks into: a box on screen and its corner radius. */
export interface Origin { rect: DOMRect; radius: number }

function shapeOf(rect: DOMRect, radius: number): Shape {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height, radius };
}

/** The box and corners of an element as drawn, so a panel can grow out of it. */
export function originOf(element: HTMLElement): Origin {
  const rect = element.getBoundingClientRect();
  const corner = getComputedStyle(element).borderTopLeftRadius;
  const half = Math.min(rect.width, rect.height) / 2;
  const radius = corner.endsWith('%')
    ? half * 2 * parseFloat(corner) / 100
    : (parseFloat(corner) || 0) * (rect.width / element.offsetWidth || 1);
  return { rect, radius: Math.min(radius, half) };
}

export class GlassMorph {
  private readonly x = new Spring();
  private readonly y = new Spring();
  private readonly width = new Spring();
  private readonly height = new Spring();
  // How far the panel has formed, 0 to 1.
  private readonly form = new Spring();
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)');
  private full: Shape | null = null;
  private anchor: Shape | null = null;
  // Grows out of a control on screen, rather than forming in place.
  private grows = false;
  // Screen pixels per CSS pixel of the panel, where a zoomed page or full-screen view scales it.
  private zoom = 1;
  private originX = 0;
  private originY = 0;
  private layoutX = 0;
  private layoutY = 0;
  private layoutW = 0;
  private layoutH = 0;
  // Draws the panel's glass and rim with real border-radius during morphs: Chromium clips
  // backdrop-filter saturate()/brightness() to an unrounded rect under clip-path: inset(... round ...).
  private surface: HTMLDivElement | null = null;
  private opening = false;
  private live = false;
  private done: (() => void) | null = null;
  private frame = 0;
  private last = 0;

  private readonly element: HTMLElement;

  constructor(element: HTMLElement) {
    this.element = element;
  }

  /** Clears the morph's styles so the panel can be measured in its own place. The next open() picks up from where the shape was. */
  unstyle() {
    this.surface?.remove();
    this.surface = null;
    const style = this.element.style;
    style.removeProperty('clip-path');
    style.removeProperty('translate');
    style.removeProperty('scale');
    style.removeProperty('opacity');
    style.removeProperty('--ll-morph-x');
    style.removeProperty('--ll-morph-y');
    style.removeProperty('--ll-morph-show');
    style.removeProperty('--ll-morph-blur');
    this.element.classList.remove('ll-morphing');
  }

  /** Grows the panel out of `from`. Call it once the panel is shown and laid out in its place. */
  open(from: Origin | null) {
    this.done = null;
    this.unstyle();
    const full = this.measure();
    this.anchor = this.anchorShape(from, full);
    if (!this.live) {
      this.place(this.motion.matches ? full : this.anchor);
      this.form.set(0);
    }
    this.opening = true;
    this.start();
  }

  /** Shrinks the panel back into `into`, then calls `done`, where the caller hides or removes it. */
  close(into: Origin | null, done: () => void) {
    if (!this.live) {
      this.unstyle();
      const full = this.measure();
      this.place(full);
      this.form.set(1);
    }
    this.anchor = this.anchorShape(into, this.full!);
    this.opening = false;
    this.done = done;
    this.start();
  }

  /** Jumps to the end, as if the animation had finished. */
  finish() {
    if (this.live) this.settle();
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.done = null;
    this.live = false;
    this.unstyle();
  }

  private measure(): Shape {
    const rect = this.element.getBoundingClientRect();
    const cs = getComputedStyle(this.element);
    const cssWidth = cs.boxSizing === 'border-box' ? parseFloat(cs.width) : this.element.offsetWidth;
    this.zoom = cssWidth > 0 ? rect.width / cssWidth : (rect.width / this.element.offsetWidth || 1);
    const parent = this.element.offsetParent as HTMLElement | null;
    if (parent) {
      const parentBox = parent.getBoundingClientRect();
      this.originX = parentBox.left + parent.clientLeft * this.zoom;
      this.originY = parentBox.top + parent.clientTop * this.zoom;
    } else {
      this.originX = 0;
      this.originY = 0;
    }
    this.layoutX = this.element.offsetLeft;
    this.layoutY = this.element.offsetTop;
    this.layoutW = this.element.offsetWidth;
    this.layoutH = this.element.offsetHeight;
    const radius = (parseFloat(cs.borderTopLeftRadius) || 0) * this.zoom;
    this.full = shapeOf(rect, radius);
    return this.full;
  }

  private syncLayout() {
    if (
      this.element.offsetLeft === this.layoutX
      && this.element.offsetTop === this.layoutY
      && this.element.offsetWidth === this.layoutW
      && this.element.offsetHeight === this.layoutH
    ) return;
    const style = this.element.style;
    const translate = style.translate;
    const scale = style.scale;
    style.removeProperty('translate');
    style.removeProperty('scale');
    this.measure();
    style.translate = translate;
    style.scale = scale;
  }

  private prepareSurface() {
    if (this.surface?.isConnected) return;
    const cs = getComputedStyle(this.element);
    const surface = this.surface ?? document.createElement('div');
    surface.className = 'll-morph-surface';
    surface.setAttribute('aria-hidden', 'true');
    const filter = cs.backdropFilter.replace(/url\([^)]*\)/g, '').trim();
    surface.style.position = this.element.offsetParent ? 'absolute' : 'fixed';
    surface.style.zIndex = cs.zIndex;
    surface.style.backgroundColor = cs.backgroundColor;
    surface.style.backgroundImage = cs.backgroundImage;
    surface.style.boxShadow = cs.boxShadow;
    surface.style.backdropFilter = filter || 'none';
    surface.style.setProperty('-webkit-backdrop-filter', filter || 'none');
    this.element.before(surface);
    this.surface = surface;
  }

  // Without a visible control to grow from, the panel forms in place from slightly smaller.
  private anchorShape(origin: Origin | null, full: Shape): Shape {
    this.grows = !!origin && origin.rect.width > 0 && origin.rect.height > 0 && !this.motion.matches;
    if (origin && this.grows) return shapeOf(origin.rect, origin.radius);
    return { ...full, width: full.width * 0.92, height: full.height * 0.92 };
  }

  private place(shape: Shape) {
    this.x.set(shape.x);
    this.y.set(shape.y);
    this.width.set(shape.width);
    this.height.set(shape.height);
  }

  private start() {
    this.prepareSurface();
    this.live = true;
    this.element.classList.add('ll-morphing');
    this.render();
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60;
    this.last = now;
    this.syncLayout();
    if (this.step(dt)) {
      this.render();
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.settle();
    }
  };

  private step(dt: number): boolean {
    const full = this.full!;
    // Reduced motion keeps the panel in place; it only fades and comes into focus.
    const target = this.opening || this.motion.matches ? full : this.anchor!;
    if (this.motion.matches) this.place(full);
    const shape = this.opening ? OPEN_SHAPE : CLOSE_SHAPE;
    let moving = this.x.stepWithin(target.x, shape, dt, PIXELS);
    moving = this.y.stepWithin(target.y, shape, dt, PIXELS) || moving;
    moving = this.width.stepWithin(target.width, shape, dt, PIXELS) || moving;
    moving = this.height.stepWithin(target.height, shape, dt, PIXELS) || moving;
    moving = this.form.stepWithin(this.opening ? 1 : 0, this.opening ? OPEN_FORM : CLOSE_FORM, dt, POINTS) || moving;
    // A closing panel is gone once it has faded out, even if its shape is still a fraction from the control.
    return moving && (this.opening || (this.grows ? this.shrunk() > 0.01 : this.form.value >= 0.01));
  }

  // How much of the way from the control to the full panel the shape still is, 1 at full size.
  private shrunk(): number {
    const span = this.full!.width - this.anchor!.width;
    return span > 1 ? Math.min(Math.max((this.width.value - this.anchor!.width) / span, 0), 1) : this.form.value;
  }

  private settle() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.last = 0;
    this.live = false;
    this.unstyle();
    const done = this.done;
    this.done = null;
    done?.();
  }

  private render() {
    const full = this.full!;
    const anchor = this.anchor!;
    const t = Math.min(Math.max(this.form.value, 0), 1);
    const width = Math.max(this.width.value, 1);
    const height = Math.max(this.height.value, 1);
    // The panel is drawn at its full size, so a shape that overshoots it stretches the panel slightly.
    const sx = Math.max(width / full.width, 1);
    const sy = Math.max(height / full.height, 1);
    // The shape is worked out in screen pixels and written in the panel's own CSS pixels.
    const z = this.zoom;
    const dx = (this.x.value - full.x) / z;
    const dy = (this.y.value - full.y) / z;
    const insetX = Math.max((full.width - width / sx) / 2, 0) / z;
    const insetY = Math.max((full.height - height / sy) / 2, 0) / z;
    const radius = Math.min(anchor.radius + (full.radius - anchor.radius) * t, height / sy / 2, width / sx / 2) / z;
    // Grown from a control, the bubble is solid glass on it from the first frame and only fades
    // once it has shrunk back into it, so it never appears or vanishes away from the control.
    const presence = !this.grows ? smoothstep(0, 0.4, t) : this.opening ? 1 : smoothstep(0, 0.2, this.shrunk());
    const style = this.element.style;
    style.clipPath = `inset(${insetY.toFixed(2)}px ${insetX.toFixed(2)}px round ${radius.toFixed(2)}px)`;
    style.translate = `${dx.toFixed(2)}px ${dy.toFixed(2)}px`;
    style.scale = sx > 1 || sy > 1 ? `${sx.toFixed(4)} ${sy.toFixed(4)}` : '';
    style.opacity = presence.toFixed(3);
    if (this.surface) {
      const surfaceStyle = this.surface.style;
      const surfaceRadius = Math.min(anchor.radius + (full.radius - anchor.radius) * t, height / 2, width / 2) / z;
      surfaceStyle.left = `${((this.x.value - width / 2 - this.originX) / z).toFixed(2)}px`;
      surfaceStyle.top = `${((this.y.value - height / 2 - this.originY) / z).toFixed(2)}px`;
      surfaceStyle.width = `${(width / z).toFixed(2)}px`;
      surfaceStyle.height = `${(height / z).toFixed(2)}px`;
      surfaceStyle.borderRadius = `${surfaceRadius.toFixed(2)}px`;
      surfaceStyle.opacity = presence.toFixed(3);
    }
    // The content is laid out at full size and trails the shape a little as it travels.
    style.setProperty('--ll-morph-x', `${(-0.4 * dx / sx).toFixed(2)}px`);
    style.setProperty('--ll-morph-y', `${(-0.4 * dy / sy).toFixed(2)}px`);
    style.setProperty('--ll-morph-show', smoothstep(0.3, 0.85, t).toFixed(3));
    style.setProperty('--ll-morph-blur', `${(FORMING_BLUR * (1 - smoothstep(0.3, 0.95, t))).toFixed(2)}px`);
  }
}
