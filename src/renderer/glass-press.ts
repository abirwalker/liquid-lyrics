// The press response of rust-glass's controls (widgets/press.rs, under the MIT notice in
// glass-thumb.ts): while held, a button's glass swells by a fixed amount and stretches towards the
// pointer like rubber, a light rises where it was pressed, and on release it settles with one soft
// give rather than a wobble, so icons that grow with the glass do not shake on the way down.
import { Spring, type Tuning } from '@abirwalker/web-glass';
import { isLiquidGlassOn, onLiquidGlassChange } from '../storage/experiments';
import { rubberBand } from './glass-thumb';

const PRESS_HOLD: Tuning = { response: 0.24, damping: 0.78 };
const PRESS_RELEASE: Tuning = { response: 0.4, damping: 0.8 };
const PULL_HOLD: Tuning = { response: 0.16, damping: 0.62 };
const PULL_RELEASE: Tuning = { response: 0.42, damping: 0.62 };
const GLOW_HOLD: Tuning = { response: 0.16, damping: 1 };
const GLOW_RELEASE: Tuning = { response: 0.55, damping: 1 };

interface Press {
  readonly button: HTMLElement;
  readonly press: Spring;
  readonly pullX: Spring;
  readonly pullY: Spring;
  readonly glow: Spring;
  held: boolean;
  dx: number;
  dy: number;
  inside: boolean;
  // Measured at the press, without transforms, so the hover zoom does not change the feel.
  width: number;
  height: number;
  scale: number;
  originX: number;
  originY: number;
  box: DOMRect | null;
  drawn: boolean;
}

export class GlassPress {
  private readonly presses = new Map<HTMLElement, Press>();
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly stopExperiment: () => void;
  private held: Press | null = null;
  private frame = 0;
  private last = 0;

  constructor(buttons: Iterable<HTMLElement>) {
    for (const button of buttons) {
      button.classList.add('ll-glass-press');
      button.addEventListener('pointerdown', this.down);
      this.presses.set(button, {
        button, press: new Spring(0), pullX: new Spring(0), pullY: new Spring(0), glow: new Spring(0),
        held: false, dx: 0, dy: 0, inside: false, width: 0, height: 0, scale: 1, originX: 0, originY: 0, box: null, drawn: false,
      });
    }
    this.stopExperiment = onLiquidGlassChange(on => {
      if (!on) this.reset();
    });
  }

  private reset() {
    this.listen(false);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.last = 0;
    this.held = null;
    for (const press of this.presses.values()) {
      press.held = false;
      press.drawn = false;
      press.press.set(0);
      press.pullX.set(0);
      press.pullY.set(0);
      press.glow.set(0);
      press.button.classList.remove('ll-pressing');
      clear(press.button);
    }
  }

  dispose() {
    this.stopExperiment();
    this.reset();
    for (const press of this.presses.values()) {
      press.button.removeEventListener('pointerdown', this.down);
      press.button.classList.remove('ll-glass-press', 'll-pressing');
    }
    this.presses.clear();
  }

  private down = (event: PointerEvent) => {
    if (!isLiquidGlassOn()) return;
    if (!event.isPrimary || event.button !== 0) return;
    const press = this.presses.get(event.currentTarget as HTMLElement);
    if (!press || press.button.matches(':disabled')) return;
    // WebGL2 fullscreen glass drives press motion directly when active; skip CSS press to avoid double deformation.
    if (press.button.hasAttribute('data-web-glass') || press.button.closest('[data-webgl-glass]')) return;
    this.release();
    const button = press.button;
    press.held = true;
    press.inside = true;
    press.dx = 0;
    press.dy = 0;
    press.originX = event.clientX;
    press.originY = event.clientY;
    press.box = button.getBoundingClientRect();
    press.width = button.offsetWidth;
    press.height = button.offsetHeight;
    press.scale = parseFloat(getComputedStyle(button).getPropertyValue('--ll-fullscreen-scale')) || 1;
    // Hands the press over from the CSS :active scale, which still answers the keyboard.
    button.classList.add('ll-pressing');
    this.held = press;
    this.listen(true);
    this.schedule();
  };

  private move = (event: PointerEvent) => {
    const press = this.held;
    if (!press || !event.isPrimary) return;
    press.dx = event.clientX - press.originX;
    press.dy = event.clientY - press.originY;
    const box = press.box;
    press.inside = !!box && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    this.schedule();
  };

  private up = (event: PointerEvent) => {
    if (event.isPrimary) this.release();
  };

  private release() {
    const press = this.held;
    if (!press) return;
    press.held = false;
    press.button.classList.remove('ll-pressing');
    this.held = null;
    this.listen(false);
    this.schedule();
  }

  // On the window, since a press keeps its shape when the pointer slides off the button.
  private listen(on: boolean) {
    if (on) {
      window.addEventListener('pointermove', this.move);
      window.addEventListener('pointerup', this.up);
      window.addEventListener('pointercancel', this.up);
    } else {
      window.removeEventListener('pointermove', this.move);
      window.removeEventListener('pointerup', this.up);
      window.removeEventListener('pointercancel', this.up);
    }
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60;
    this.last = now;
    let moving = false;
    for (const press of this.presses.values()) {
      if (this.step(press, dt)) moving = true;
    }
    if (moving) {
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.frame = 0;
      this.last = 0;
    }
  };

  private step(press: Press, dt: number): boolean {
    const { held, height } = press;
    const limit = Math.min(Math.max(height * 0.42, 8 * press.scale), 18 * press.scale);
    // Each step runs before the OR, so a spring that settles first does not stop the others.
    let moving = press.press.step(held ? (press.inside ? 1 : 0.55) : 0, held ? PRESS_HOLD : PRESS_RELEASE, dt);
    const pull = held ? PULL_HOLD : PULL_RELEASE;
    moving = press.pullX.step(held ? rubberBand(press.dx, limit) : 0, pull, dt) || moving;
    moving = press.pullY.step(held ? rubberBand(press.dy, limit) : 0, pull, dt) || moving;
    moving = press.glow.step(held ? 1 : 0, held ? GLOW_HOLD : GLOW_RELEASE, dt) || moving;
    if (!moving && !held) {
      // Exact at rest, so edges stay on whole pixels.
      if (press.drawn) clear(press.button);
      press.drawn = false;
      return false;
    }
    press.drawn = true;
    const motion = this.motion.matches ? 0 : 1;
    const width = press.width || 1;
    // Grows by a fixed amount rather than a factor, so wide controls do not balloon.
    const grow = Math.min(height * 0.16, 7 * press.scale) * press.press.value * motion;
    const px = press.pullX.value * motion;
    const py = press.pullY.value * motion;
    const sx = Math.max(width + grow + Math.abs(px) * 0.55 - Math.abs(py) * 0.22, 4) / width;
    const sy = Math.max(height + grow + Math.abs(py) * 0.55 - Math.abs(px) * 0.22, 4) / (height || 1);
    // The icon grows with the glass but keeps its shape, and never shrinks below its size at rest.
    const content = 1 + (Math.max(grow, 0) / (height || 1)) * 0.45;
    const style = press.button.style;
    style.translate = `${(px * 0.5).toFixed(2)}px ${(py * 0.5).toFixed(2)}px`;
    style.scale = `${sx.toFixed(4)} ${sy.toFixed(4)}`;
    style.setProperty('--ll-press-content', `${(content / sx).toFixed(4)} ${(content / sy).toFixed(4)}`);
    style.setProperty('--ll-press', Math.max(press.press.value, 0).toFixed(3));
    style.setProperty('--ll-press-glow', Math.max(press.glow.value, 0).toFixed(3));
    return true;
  }
}

function clear(button: HTMLElement) {
  const style = button.style;
  style.removeProperty('translate');
  style.removeProperty('scale');
  style.removeProperty('--ll-press-content');
  style.removeProperty('--ll-press');
  style.removeProperty('--ll-press-glow');
}
