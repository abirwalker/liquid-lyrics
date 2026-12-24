/*!
 * The springs, thumb and rubber band below are ported from rust-glass
 * (https://github.com/MasterKPG/rust-glass), used under the MIT License:
 *
 * Copyright (c) 2026 Mohammad Amara
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// A slider thumb after rust-glass (widgets/thumb.rs, widgets/slider.rs, animation.rs): a knob that
// lifts into a clear lens while held, follows the pointer on a spring and changes shape with
// acceleration, stretching as it speeds up and squeezing as it slows down.

/** A spring in the SwiftUI convention: `response` is the undamped period in seconds, `damping` the damping ratio. */
export interface Tuning {
  response: number;
  damping: number;
}

export interface Size {
  width: number;
  height: number;
}

const tuning = (response: number, damping: number): Tuning => ({ response, damping });

// Under three hundredths of a pixel: below this a position or size change is invisible.
export const POINTS = 0.01;
const PRECISION = 0.002;

/** Follows its target like a damped spring, using the exact solution so any frame rate gives the same motion. */
export class Spring {
  value = 0;
  velocity = 0;
  // The first step of a new spring jumps to its target, so nothing animates in from zero by accident.
  private started = false;

  set(value: number) {
    this.value = value;
    this.velocity = 0;
    this.started = true;
  }

  /** Moves towards `target` by `dt` seconds and returns true while still moving. */
  step(target: number, t: Tuning, dt: number, precision = PRECISION): boolean {
    if (!this.started) {
      this.set(target);
      return false;
    }
    const w = (2 * Math.PI) / Math.max(t.response, 0.01);
    const z = Math.min(Math.max(t.damping, 0.05), 1);
    const x0 = this.value - target;
    const v0 = this.velocity;
    let x: number;
    let v: number;
    let reach: number;
    if (z > 0.999) {
      const c = v0 + w * x0;
      const e = Math.exp(-w * dt);
      x = (x0 + c * dt) * e;
      v = (v0 - w * c * dt) * e;
      // From here x(t) = (x + c t) e^(-w t), and t e^(-w t) peaks at 1 / (e w).
      reach = Math.abs(x) + Math.abs(v + w * x) / (Math.E * w);
    } else {
      const wd = w * Math.sqrt(1 - z * z);
      const e = Math.exp(-z * w * dt);
      const s = Math.sin(wd * dt);
      const c = Math.cos(wd * dt);
      const b = (v0 + z * w * x0) / wd;
      x = e * (x0 * c + b * s);
      v = e * (v0 * c - (z * w * b + wd * x0) * s);
      // The envelope of the oscillation from here on.
      reach = Math.hypot(x, (v + z * w * x) / wd);
    }
    this.value = target + x;
    this.velocity = v;
    if (reach < precision) {
      this.set(target);
      return false;
    }
    return true;
  }
}

/** How far an elastic edge gives when pulled by `distance`: it approaches `limit` but never reaches it. */
export function rubberBand(distance: number, limit: number): number {
  const a = Math.abs(distance) * 0.55;
  return Math.sign(distance) * (1 - 1 / (a / limit + 1)) * limit;
}

export function smoothstep(edge0: number, edge1: number, x: number) {
  const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
  return t * t * (3 - 2 * t);
}

// rust-glass's ThumbFlex::THUMB, fitted to reference footage of the system thumbs.
const CHASE = tuning(0.628, 0.5);
const STRETCH = 0.159;
// Acceleration, in 1000 px/s², that reaches three quarters of the stretch.
const STRETCH_AT = 2.4;
const SETTLE = tuning(0.36, 0.76);
const LIFT = tuning(0.27, 0.72);

export interface ThumbFrame extends Size {
  /** 0 at rest, 1 lifted; overshoots a little on the way up. */
  lift: number;
  moving: boolean;
}

/** Position, lift and shape of a thumb. Positions are px along the track. */
export class Thumb {
  readonly pos = new Spring();
  readonly lift = new Spring();
  // Follows the velocity; its own rate of change is the smoothed acceleration that shapes the drop.
  private readonly chase = new Spring();

  step(target: number, follow: Tuning, raised: boolean, rest: Size, lifted: Size, dt: number, rigid = false): ThumbFrame {
    // Larger controls travel further for the same feel.
    const at = STRETCH_AT * Math.min(Math.max(rest.height / 24, 1), 3);
    // Each step runs before the OR, so a spring that settles first does not stop the others.
    let moving = this.pos.step(target, follow, dt, POINTS);
    // Stay up until nearly home.
    const far = Math.abs(this.pos.value - target) > rest.width * 0.18;
    const up = raised || (far && this.lift.value > 0.3);
    moving = this.lift.step(up ? 1 : 0, up ? LIFT : SETTLE, dt) || moving;
    const lift = Math.max(this.lift.value, 0);
    const width = rest.width + (lifted.width - rest.width) * lift;
    const height = rest.height + (lifted.height - rest.height) * lift;
    const shown = 0.2 + 0.8 * Math.min(lift, 1);
    // The chase only shows through its rate of change, as a stretch, so it stops once what is left
    // of it changes the size by less than POINTS.
    const stretch = (Math.max(width, height) * STRETCH) / (STRETCH_AT * 1000) * shown;
    const rate = (2 * Math.PI) / CHASE.response;
    moving = this.chase.step(this.pos.velocity, CHASE, dt, POINTS / Math.max(stretch * rate, 1e-6)) || moving;
    const s = rigid ? 0 : STRETCH * Math.tanh(this.chase.velocity / 1000 / at);
    const w = 1 + s * shown;
    return { width: width * w, height: height / w, lift, moving };
  }
}

/** Tight under the pointer, looser while catching up after a press away from the thumb (slider.rs). */
export function followTuning(held: boolean, gap: number): Tuning {
  return held ? tuning(0.085 + 0.16 * smoothstep(0.4, 1.6, gap), 0.92) : tuning(0.3, 0.82);
}

export interface GlassThumbOptions {
  /** CSS px at full-screen scale 1. */
  rest: Size;
  lifted: Size;
  /** A solid knob at rest. Without one the thumb only shows while lifted. */
  knob: boolean;
  /** Minimum unscaled px clearance to keep between the resting knob and sibling icons at 0% / 100%. */
  clearance?: number;
}

// rust-glass's lifted slider thumb is 34.6px tall; the rubber band and lens scale with ours.
const RUST_LIFTED_HEIGHT = 34.6;

/**
 * Draws a thumb over a range input. The element keeps the lifted size so its lens map is made once;
 * smaller sizes are a scale transform. Its offset parent must also be the track's.
 */
export class GlassThumb {
  readonly element = document.createElement('div');
  private readonly track: HTMLElement;
  private readonly options: GlassThumbOptions;
  private readonly thumb = new Thumb();
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly resize = new ResizeObserver(() => this.measure());
  private left = 0;
  private width = 0;
  private inset = 0;
  private scale = 1;
  private fraction = 0;
  private overflow = 0;
  private held = false;
  // Measured once per press: the track does not move along its axis during a drag.
  private box: DOMRect | null = null;
  private frame = 0;
  private last = 0;

  constructor(track: HTMLElement, options: GlassThumbOptions) {
    this.track = track;
    this.options = options;
    this.element.className = 'll-glass-thumb';
    this.element.setAttribute('aria-hidden', 'true');
    this.resize.observe(track);
  }

  /** Where the value sits along the track, from 0 to 1. */
  setValue(fraction: number) {
    const value = Math.min(Math.max(fraction, 0), 1);
    if (value === this.fraction) return;
    this.fraction = value;
    if (this.hiddenAtRest()) {
      this.thumb.pos.set(this.target());
      return;
    }
    this.schedule();
  }

  // A thumb without a knob jumps along with playback while it is down instead of chasing it: the
  // value moves every frame, so a chasing spring would never settle and would draw every frame.
  private hiddenAtRest() {
    return !this.options.knob && !this.held && this.thumb.lift.value === 0;
  }

  hold(held: boolean) {
    if (held === this.held) return;
    this.held = held;
    if (!held) {
      this.overflow = 0;
      this.box = null;
    }
    this.schedule();
  }

  /** The pointer's x while held; past the ends of the track the thumb gives like rubber. */
  pointer(clientX: number) {
    if (!this.held) return;
    const box = this.box ??= this.track.getBoundingClientRect();
    const inset = this.travelInset();
    const left = box.left + inset;
    const right = box.right - inset;
    const limit = 10 * (this.options.lifted.height / RUST_LIFTED_HEIGHT) * this.scale;
    this.overflow = rubberBand(clientX - Math.min(Math.max(clientX, left), right), limit);
    this.schedule();
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.resize.disconnect();
  }

  private measure() {
    this.left = this.track.offsetLeft;
    this.width = this.track.offsetWidth;
    this.scale = parseFloat(getComputedStyle(this.track).getPropertyValue('--ll-fullscreen-scale')) || 1;
    this.inset = this.computeInset();
    if (this.inset > 0) this.track.style.setProperty('--ll-thumb-inset', `${this.inset.toFixed(2)}px`);
    else this.track.style.removeProperty('--ll-thumb-inset');
    this.element.style.width = `${this.options.lifted.width * this.scale}px`;
    this.element.style.height = `${this.options.lifted.height * this.scale}px`;
    if (!this.frame) this.thumb.pos.set(this.target());
    this.schedule();
  }

  private computeInset() {
    if (this.options.clearance === undefined || this.width <= 0) return 0;
    const parent = this.track.parentElement;
    if (!parent) return 0;
    const trackRight = this.left + this.width;
    let gap = Infinity;
    for (const child of parent.children) {
      if (!(child instanceof HTMLElement) || child === this.track || child === this.element || child.hidden) continue;
      const left = child.offsetLeft;
      const right = left + child.offsetWidth;
      if (right <= this.left) gap = Math.min(gap, this.left - right);
      else if (left >= trackRight) gap = Math.min(gap, left - trackRight);
    }
    if (!Number.isFinite(gap)) return 0;
    const restHalf = (this.options.rest.width * this.scale) / 2;
    const needed = restHalf + this.options.clearance * this.scale - gap;
    return Math.min(Math.max(0, needed), this.width / 2);
  }

  /** Scaled px inset at each end of the track for 0..1 travel, derived from sibling icon spacing. */
  travelInset() {
    return this.inset;
  }

  private target() {
    const inset = this.travelInset();
    return inset + this.fraction * Math.max(0, this.width - inset * 2) + this.overflow;
  }

  private size(kind: 'rest' | 'lifted'): Size {
    const size = this.options[kind];
    return { width: size.width * this.scale, height: size.height * this.scale };
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    // A long gap (a hidden tab) is one step: the exact spring solution stays stable at any dt.
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60;
    this.last = now;
    if (this.hiddenAtRest()) this.thumb.pos.set(this.target());
    const lifted = this.size('lifted');
    const gap = Math.abs(this.thumb.pos.value - this.target()) / lifted.width;
    const frame = this.thumb.step(this.target(), followTuning(this.held, gap), this.held, this.size('rest'), lifted, dt, this.motion.matches);
    this.render(frame);
    if (frame.moving) {
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.frame = 0;
      this.last = 0;
    }
  };

  private render(frame: ThumbFrame) {
    const lifted = this.size('lifted');
    const x = this.left + this.thumb.pos.value - lifted.width / 2;
    const lift = Math.min(frame.lift, 1);
    const style = this.element.style;
    style.transform = `translate(${x.toFixed(2)}px, -50%) scale(${(frame.width / lifted.width).toFixed(4)}, ${(frame.height / lifted.height).toFixed(4)})`;
    style.setProperty('--ll-thumb-lift', lift.toFixed(3));
    // The knob turns clear early in the lift, and the lens keeps growing after.
    style.setProperty('--ll-knob', this.options.knob ? (Math.max(1 - lift * 1.35, 0) ** 1.2).toFixed(3) : '0');
    style.opacity = this.options.knob ? '' : Math.min(lift * 3, 1).toFixed(3);
    // The filled part ends at the thumb, so the two move as one piece (slider.rs draws the fill to
    // the thumb). A hidden thumb at rest hands the fill back to the track's own value.
    if (this.width > 0 && (this.options.knob || this.held || frame.moving || frame.lift > 0)) {
      const fill = Math.min(Math.max(this.thumb.pos.value / this.width, 0), 1) * 100;
      this.track.style.setProperty('--ll-fill', `${fill.toFixed(3)}%`);
    } else {
      this.track.style.removeProperty('--ll-fill');
    }
  }
}
