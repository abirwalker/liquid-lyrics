// rust-glass's segmented control (widgets/segmented.rs, under the MIT notice in glass-thumb.ts): the
// selection is the slider's thumb. A white pill sits under the chosen label; a press lifts it into
// a lens where it is, and a change carries it to the new label still lifted, its width easing to
// the new label's. The chosen label is drawn inside the pill, under the lens, so it bends with it.
// Unlike rust-glass's, it cannot be dragged.
import { Spring, type Tuning } from '@abirwalker/web-glass';
import { Thumb, type Size } from './glass-thumb';

const TRAVEL: Tuning = { response: 0.36, damping: 0.8 };
const WIDTH: Tuning = { response: 0.38, damping: 0.86 };
// How much of the white pill stays under the lifted lens (segmented.rs's `clear`).
const CLEAR = 0.8;

export class GlassSegmented {
  // The white pill and the chosen label inside it, clipped to the thumb.
  private readonly face = document.createElement('div');
  readonly lens = document.createElement('div');
  private readonly group: HTMLElement;
  private readonly buttons: HTMLElement[];
  private readonly labels: HTMLElement[];
  private readonly thumb = new Thumb();
  private readonly width = new Spring();
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)');
  // The largest lifted size, which the lens keeps so its lens map is made once; smaller is a scale.
  private largest: Size = { width: 0, height: 0 };
  private selected = 0;
  private held = false;
  private started = false;
  private enabled = false;
  private frame = 0;
  private last = 0;

  constructor(group: HTMLElement, buttons: HTMLElement[], enabled = true) {
    this.group = group;
    this.buttons = buttons;
    this.face.className = 'll-segmented-face';
    this.face.setAttribute('aria-hidden', 'true');
    this.labels = buttons.map(button => {
      const label = document.createElement('span');
      label.textContent = button.textContent;
      return label;
    });
    this.face.append(...this.labels);
    this.lens.className = 'll-glass-thumb';
    this.lens.setAttribute('aria-hidden', 'true');
    if (enabled) this.setEnabled(true);
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.group.classList.add('ll-glass-segmented');
      this.group.append(this.face, this.lens);
      this.group.addEventListener('pointerdown', this.down);
      this.started = false;
      this.schedule();
    } else {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.last = 0;
      this.held = false;
      this.started = false;
      this.group.removeEventListener('pointerdown', this.down);
      window.removeEventListener('pointerup', this.up);
      window.removeEventListener('pointercancel', this.up);
      this.group.classList.remove('ll-glass-segmented');
      this.face.remove();
      this.lens.remove();
    }
  }

  dispose() {
    this.setEnabled(false);
  }

  /** Shows `index` as chosen. The first call once laid out places the pill without moving it. */
  select(index: number) {
    const changed = this.started && index !== this.selected;
    this.selected = index;
    if (!this.enabled) return;
    // Lifted enough to stay up on the way across, as rust-glass does for a tap or a key.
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

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    this.frame = 0;
    const button = this.buttons[this.selected];
    // Not laid out yet, as while the sheet is being built or the row is hidden.
    if (!button?.offsetWidth) return;
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60;
    this.last = now;
    const center = button.offsetLeft + button.offsetWidth / 2;
    if (!this.started || this.motion.matches) {
      this.started = true;
      this.thumb.pos.set(center);
      this.thumb.lift.set(0);
      this.width.set(button.offsetWidth);
      this.placeLabels();
      const widest = Math.max(...this.buttons.map(b => b.offsetWidth));
      this.largest = { width: widest * 1.07 + 4, height: this.group.offsetHeight * 1.34 };
      this.lens.style.width = `${this.largest.width.toFixed(2)}px`;
      this.lens.style.height = `${this.largest.height.toFixed(2)}px`;
    }
    const height = this.group.offsetHeight;
    let moving = this.width.step(button.offsetWidth, WIDTH, dt);
    const cell = this.width.value;
    const rest: Size = { width: cell, height: button.offsetHeight };
    const lifted: Size = { width: cell * 1.07 + 4, height: height * 1.34 };
    const frame = this.thumb.step(center, TRAVEL, this.held, rest, lifted, dt, this.motion.matches);
    moving = frame.moving || moving;
    this.render(frame, height);
    if (moving || this.held) {
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.last = 0;
    }
  };

  // The labels inside the pill sit exactly over the real ones.
  private placeLabels() {
    this.buttons.forEach((button, i) => {
      const style = this.labels[i]!.style;
      style.left = `${button.offsetLeft}px`;
      style.top = `${button.offsetTop}px`;
      style.width = `${button.offsetWidth}px`;
      style.height = `${button.offsetHeight}px`;
    });
  }

  private render(frame: { width: number; height: number; lift: number }, height: number) {
    const lift = Math.min(Math.max(frame.lift, 0), 1);
    const x = this.thumb.pos.value;
    const left = x - frame.width / 2;
    const top = (height - frame.height) / 2;
    const radius = Math.min(frame.width, frame.height) / 2;
    const face = this.face.style;
    face.clipPath = `inset(${top.toFixed(2)}px ${(this.group.offsetWidth - left - frame.width).toFixed(2)}px ${top.toFixed(2)}px ${left.toFixed(2)}px round ${radius.toFixed(2)}px)`;
    face.setProperty('--ll-face', (1 + (CLEAR - 1) * lift).toFixed(3));
    // The chosen label grows a little in the lens, as segmented.rs's does.
    face.setProperty('--ll-face-grow', (1 + 0.15 * lift).toFixed(3));
    const { largest } = this;
    const lens = this.lens.style;
    lens.transform = `translate(${(x - largest.width / 2).toFixed(2)}px, -50%) scale(${(frame.width / largest.width).toFixed(4)}, ${(frame.height / largest.height).toFixed(4)})`;
    lens.setProperty('--ll-thumb-lift', lift.toFixed(3));
    lens.opacity = Math.min(lift * 3, 1).toFixed(3);
  }
}
