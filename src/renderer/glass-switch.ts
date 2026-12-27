// rust-glass's switch (widgets/toggle.rs, under the MIT notice in glass-thumb.ts): the knob is the
// slider's thumb. A press lifts it into a clear lens where it is, and a change carries it across
// still lifted while the on colour fills in behind. Unlike rust-glass's, it cannot be dragged.
import { Spring, type Tuning } from '@abirwalker/web-glass';
import { Thumb, type Size } from './glass-thumb';

// rust-glass's 36 by 23 knob, lifting to 52 by 35, fitted to our round 18px knob.
const REST: Size = { width: 18, height: 18 };
const LIFTED: Size = { width: 30, height: 26 };
const PAD = 3;
const TRAVEL: Tuning = { response: 0.32, damping: 0.8 };

export class GlassSwitch {
  readonly element = document.createElement('div');
  private readonly toggle: HTMLElement;
  private readonly thumb = new Thumb();
  // How far the on colour has filled in, following the knob.
  private readonly fill = new Spring();
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)');
  private on = false;
  private held = false;
  private started = false;
  private enabled = false;
  private frame = 0;
  private last = 0;

  constructor(toggle: HTMLElement, enabled = true) {
    this.toggle = toggle;
    this.element.className = 'll-glass-thumb';
    this.element.setAttribute('aria-hidden', 'true');
    this.element.style.width = `${LIFTED.width}px`;
    this.element.style.height = `${LIFTED.height}px`;
    if (enabled) this.setEnabled(true);
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.toggle.classList.add('ll-glass-switch');
      this.toggle.append(this.element);
      this.toggle.addEventListener('pointerdown', this.down);
      this.started = false;
      this.set(this.on);
    } else {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.last = 0;
      this.held = false;
      this.started = false;
      this.toggle.removeEventListener('pointerdown', this.down);
      window.removeEventListener('pointerup', this.up);
      window.removeEventListener('pointercancel', this.up);
      this.toggle.classList.remove('ll-glass-switch');
      this.toggle.style.removeProperty('--ll-switch-on');
      this.element.remove();
    }
  }

  dispose() {
    this.setEnabled(false);
  }

  /** Shows the switch on or off. The first call places the knob without moving it. */
  set(on: boolean) {
    const changed = this.started && on !== this.on;
    this.on = on;
    if (!this.enabled) return;
    if (!this.started) {
      this.started = true;
      this.thumb.pos.set(this.home());
      this.thumb.lift.set(0);
      this.fill.set(on ? 1 : 0);
      this.render({ width: REST.width, height: REST.height, lift: 0 });
      return;
    }
    // Lifted enough to stay up on the way across, as rust-glass does for a click or a key.
    if (changed && this.thumb.lift.value < 0.3) this.thumb.lift.value = 0.31;
    this.schedule();
  }

  private down = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    this.held = true;
    window.addEventListener('pointerup', this.up);
    window.addEventListener('pointercancel', this.up);
    this.schedule();
  };

  private up = () => {
    this.held = false;
    window.removeEventListener('pointerup', this.up);
    window.removeEventListener('pointercancel', this.up);
    this.schedule();
  };

  private home() {
    const width = this.toggle.clientWidth || 40;
    return this.on ? width - PAD - REST.width / 2 : PAD + REST.width / 2;
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60;
    this.last = now;
    const reduced = this.motion.matches;
    if (reduced) this.thumb.pos.set(this.home());
    const frame = this.thumb.step(this.home(), TRAVEL, this.held, REST, LIFTED, dt, reduced);
    const fill = this.fill.step(this.on ? 1 : 0, TRAVEL, dt);
    this.render(frame);
    if (frame.moving || fill || this.held) {
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.frame = 0;
      this.last = 0;
    }
  };

  private render(frame: { width: number; height: number; lift: number }) {
    const lift = Math.min(Math.max(frame.lift, 0), 1);
    const x = this.thumb.pos.value - LIFTED.width / 2;
    const style = this.element.style;
    style.transform = `translate(${x.toFixed(2)}px, -50%) scale(${(frame.width / LIFTED.width).toFixed(4)}, ${(frame.height / LIFTED.height).toFixed(4)})`;
    style.setProperty('--ll-thumb-lift', lift.toFixed(3));
    // The knob turns clear early in the lift, as the slider's does.
    style.setProperty('--ll-knob', (Math.max(1 - lift * 1.35, 0) ** 1.2).toFixed(3));
    this.toggle.style.setProperty('--ll-switch-on', Math.min(Math.max(this.fill.value, 0), 1).toFixed(3));
  }
}
