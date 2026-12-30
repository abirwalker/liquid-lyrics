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
import { smoothstep, Spring, tuning, type Tuning } from '@abirwalker/web-glass';

export interface Size {
  width: number;
  height: number;
}

// Under three hundredths of a pixel: below this a position or size change is invisible.
export const POINTS = 0.01;

/** How far an elastic edge gives when pulled by `distance`: it approaches `limit` but never reaches it. */
export function rubberBand(distance: number, limit: number): number {
  const a = Math.abs(distance) * 0.55;
  return Math.sign(distance) * (1 - 1 / (a / limit + 1)) * limit;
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
    let moving = this.pos.stepWithin(target, follow, dt, POINTS);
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
    moving = this.chase.stepWithin(this.pos.velocity, CHASE, dt, POINTS / Math.max(stretch * rate, 1e-6)) || moving;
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
}

// rust-glass's lifted slider thumb is 34.6px tall; the rubber band and lens scale with ours.
const RUST_LIFTED_HEIGHT = 34.6;

export interface ThumbRenderState {
  pos: number;
  fill: number;
  width: number;
  height: number;
  lift: number;
  velocity: number;
  scale: number;
  opacity: number;
  knob: boolean;
}

/**
 * Draws a thumb over a range input. The element keeps the lifted size so its lens map is made once;
 * smaller sizes are a scale transform. Its offset parent must also be the track's.
 */
export class GlassThumb {
  readonly element = document.createElement('div');
  onRender?: (state: ThumbRenderState) => void;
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
  private lastState: ThumbRenderState | null = null;
  private enabled = false;
  private frame = 0;
  private last = 0;

  constructor(track: HTMLElement, options: GlassThumbOptions, enabled = true) {
    this.track = track;
    this.options = options;
    this.element.className = 'll-glass-thumb';
    this.element.setAttribute('aria-hidden', 'true');
    this.element.hidden = true;
    if (enabled) this.setEnabled(true);
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.element.hidden = false;
      this.resize.observe(this.track);
      if (this.track.isConnected && this.track.offsetWidth > 0) this.measure();
    } else {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.last = 0;
      this.resize.disconnect();
      this.held = false;
      this.overflow = 0;
      this.box = null;
      this.lastState = null;
      this.inset = 0;
      this.thumb.lift.set(0);
      this.track.style.removeProperty('--ll-thumb-inset');
      this.track.style.removeProperty('--ll-fill');
      this.element.hidden = true;
      this.element.style.removeProperty('transform');
      this.element.style.removeProperty('opacity');
      this.element.style.removeProperty('--ll-thumb-lift');
      this.element.style.removeProperty('--ll-knob');
    }
  }

  /** Where the value sits along the track, from 0 to 1. */
  setValue(fraction: number) {
    const value = Math.min(Math.max(fraction, 0), 1);
    if (value === this.fraction) return;
    this.fraction = value;
    if (!this.enabled) return;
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
    if (!this.enabled) return;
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
    if (!this.enabled || !this.held) return;
    const box = this.box ??= this.track.getBoundingClientRect();
    const inset = this.travelInset();
    const left = box.left + inset;
    const right = box.right - inset;
    const limit = 10 * (this.options.lifted.height / RUST_LIFTED_HEIGHT) * this.scale;
    this.overflow = rubberBand(clientX - Math.min(Math.max(clientX, left), right), limit);
    this.schedule();
  }

  dispose() {
    this.setEnabled(false);
  }

  private measure() {
    this.left = this.track.offsetLeft;
    this.width = this.track.offsetWidth;
    this.scale = parseFloat(getComputedStyle(this.track).getPropertyValue('--ll-fullscreen-scale')) || 1;
    // Match native <input type="range"> travel so a resting knob sits flush with both ends of the track.
    this.inset = this.options.knob ? Math.min((this.options.rest.width * this.scale) / 2, this.width / 2) : 0;
    if (this.inset > 0) this.track.style.setProperty('--ll-thumb-inset', `${this.inset.toFixed(2)}px`);
    else this.track.style.removeProperty('--ll-thumb-inset');
    this.element.style.width = `${this.options.lifted.width * this.scale}px`;
    this.element.style.height = `${this.options.lifted.height * this.scale}px`;
    if (!this.frame) this.thumb.pos.set(this.target());
    this.schedule();
  }

  /** Scaled px inset at each end of the track for 0..1 travel (rest.width / 2 for knobbed sliders). */
  travelInset() {
    return this.enabled ? this.inset : 0;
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

  /** Latest rendered thumb geometry and motion state. */
  currentState(): ThumbRenderState | null {
    return this.lastState;
  }

  private render(frame: ThumbFrame) {
    const lifted = this.size('lifted');
    const x = this.left + this.thumb.pos.value - lifted.width / 2;
    const lift = Math.min(frame.lift, 1);
    const opacity = this.options.knob ? 1 : Math.min(lift * 3, 1);
    const style = this.element.style;
    style.transform = `translate(${x.toFixed(2)}px, -50%) scale(${(frame.width / lifted.width).toFixed(4)}, ${(frame.height / lifted.height).toFixed(4)})`;
    style.setProperty('--ll-thumb-lift', lift.toFixed(3));
    // The knob turns clear early in the lift, and the lens keeps growing after.
    style.setProperty('--ll-knob', this.options.knob ? (Math.max(1 - lift * 1.35, 0) ** 1.2).toFixed(3) : '0');
    style.opacity = this.options.knob ? '' : opacity.toFixed(3);
    // Map travel [inset .. width - inset] across 0..100% so inset thumbs reach 0% empty and 100% full
    // without leaving an unfilled stub at max or a filled stub at min.
    const inset = this.travelInset();
    const span = this.width - inset * 2;
    const fill = span > 0
      ? Math.min(Math.max((this.thumb.pos.value - inset) / span, 0), 1)
      : (this.width > 0 ? Math.min(Math.max(this.thumb.pos.value / this.width, 0), 1) : 0);
    // The filled part ends at the thumb, so the two move as one piece (slider.rs draws the fill to
    // the thumb). A hidden thumb at rest hands the fill back to the track's own value.
    if (this.width > 0 && (this.options.knob || this.held || frame.moving || frame.lift > 0)) {
      this.track.style.setProperty('--ll-fill', `${(fill * 100).toFixed(3)}%`);
    } else {
      this.track.style.removeProperty('--ll-fill');
    }
    this.lastState = {
      pos: this.thumb.pos.value,
      fill,
      width: frame.width,
      height: frame.height,
      lift,
      velocity: this.thumb.pos.velocity,
      scale: this.scale,
      opacity,
      knob: this.options.knob,
    };
    this.onRender?.(this.lastState);
  }
}
