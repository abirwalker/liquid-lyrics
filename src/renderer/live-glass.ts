import { Corner, Material } from '@abirwalker/web-glass';
import { Lenses } from '@abirwalker/web-glass/dom';
import { isLiquidGlassOn, onLiquidGlassChange } from '../storage/experiments';

const SVG_NS = 'http://www.w3.org/2000/svg';
// Beyond this distance the pointer no longer brightens a surface's rim.
const LIGHT_REACH_PX = 260;
// Match the sheet button ::before rules in fullscreen.css. Idle rims are entirely CSS.
const ACTIVE_BUTTON = ':not(.ll-settings-action-primary, [data-confirm], :disabled):is(:hover, :focus-visible, .ll-pressing)';
// Classic v1.5.0 SVG lens safety limits matching @abirwalker/web-glass's Lenses.
const MAX_LENS_AREA = 1_048_576;
const MAX_LENS_SIDE = 4096;

// Keep the rim shallow so narrow strokes stay legible as the lens crosses a letter.
const SEGMENTED_LENS: Material = {
  ...Material.LENS,
  refraction: 3.2,
  depth: 5.2,
  outerRefraction: 1.5,
};

const MATERIALS: Record<string, Material> = {
  regular: Material.REGULAR,
  clear: Material.CLEAR,
  thick: Material.THICK,
  lens: Material.LENS,
  segmented: SEGMENTED_LENS,
};

function readMaterial(style: CSSStyleDeclaration, scale: number): Material {
  const token = style.getPropertyValue('--ll-glass-material').trim();
  if (token) {
    const [name, factorRaw] = token.split(/\s+/);
    const preset = MATERIALS[name.toLowerCase()];
    if (preset) {
      const factor = factorRaw !== undefined ? Number(factorRaw) : 1;
      const k = (Number.isFinite(factor) && factor > 0 ? factor : 1) * scale;
      return k === 1 ? preset : Material.scaled(preset, k);
    }
  }
  const values = style.getPropertyValue('--ll-bevel').trim().split(/\s+/).map(Number);
  if (values.length === 4 && values.every(Number.isFinite)) {
    const [refraction, depth, outerRefraction, outerDepth] = values as [number, number, number, number];
    const custom: Material = { ...Material.REGULAR, refraction, depth, outerRefraction, outerDepth };
    return scale === 1 ? custom : Material.scaled(custom, scale);
  }
  return scale === 1 ? Material.REGULAR : Material.scaled(Material.REGULAR, scale);
}

/**
 * Makes CSS-backed glass surfaces react to what's around them: each surface bends its backdrop
 * at the edge through @abirwalker/web-glass/dom Lenses (or v1.5.0's classic bevel when Liquid
 * Glass is off), and lights its rim on the side facing the pointer.
 * CSS reads `--ll-lens`, `--ll-light-angle`, `--ll-light`, `--ll-px` and `--ll-py`.
 */
export class LiveGlass {
  private readonly webLenses = new Lenses();
  private readonly classicSvg = document.createElementNS(SVG_NS, 'svg');
  private readonly classicLenses = new Map<string, { url: string; filter: SVGFilterElement }>();
  private readonly boxes = new WeakMap<HTMLElement, ResizeObserverSize>();
  private readonly visible: HTMLElement[] = [];
  private readonly suspended = new Set<HTMLElement>();
  private readonly resize = new ResizeObserver(entries => {
    for (const entry of entries) {
      const { target } = entry;
      if (!(target instanceof HTMLElement)) continue;
      const box = entry.borderBoxSize?.[0];
      if (box && box.inlineSize > 0 && box.blockSize > 0) this.boxes.set(target, box);
      else this.boxes.delete(target);
    }
    this.scheduleSync();
  });
  private syncQueued = false;
  private disposed = false;
  private frame = 0;
  private pointerX = 0;
  private pointerY = 0;
  private pointerInside = false;
  private readonly surfaces: HTMLElement[];
  private readonly stopExperiment: () => void;

  private readonly buttons: Set<HTMLElement>;
  private readonly buttonChanges?: MutationObserver;

  constructor(surfaces: HTMLElement[], buttons: HTMLButtonElement[] = []) {
    this.surfaces = [...surfaces, ...buttons];
    this.buttons = new Set<HTMLElement>(buttons);
    if (buttons.length) {
      // A held press can leave the button, and confirmation/disabled state can
      // change under a stationary pointer without a resize or a new pointerenter.
      this.buttonChanges = new MutationObserver(records => {
        for (const record of records) this.activateButton(record.target as HTMLElement);
      });
      for (const button of buttons) {
        this.buttonChanges.observe(button, { attributeFilter: ['class', 'disabled', 'data-confirm'] });
        button.addEventListener('pointerenter', this.onButtonInteraction);
        button.addEventListener('focus', this.onButtonInteraction);
        button.addEventListener('keydown', this.onButtonInteraction);
      }
    }
    this.classicSvg.setAttribute('aria-hidden', 'true');
    this.classicSvg.setAttribute('width', '0');
    this.classicSvg.setAttribute('height', '0');
    this.classicSvg.style.cssText = 'position:absolute;pointer-events:none';
    for (const surface of this.surfaces) this.resize.observe(surface);
    document.addEventListener('pointermove', this.onPointerMove, { passive: true });
    document.addEventListener('pointerout', this.onPointerOut, { passive: true });
    this.stopExperiment = onLiquidGlassChange(() => this.refresh());
  }

  /** Re-measures every active surface and sweeps unused SVG lens filters. */
  refresh() {
    if (this.disposed) return;
    this.syncQueued = false;
    this.syncLenses();
  }

  private scheduleSync() {
    if (this.disposed || this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      if (this.disposed || !this.syncQueued) return;
      this.syncQueued = false;
      this.syncLenses();
    });
  }

  private syncLenses() {
    const on = isLiquidGlassOn();
    const usedClassic = new Set<string>();
    this.visible.length = 0;
    for (const surface of this.surfaces) {
      if (!surface.isConnected) {
        this.boxes.delete(surface);
        continue;
      }
      if (this.buttons.has(surface) && !surface.matches(ACTIVE_BUTTON)) {
        if (surface.style.getPropertyValue('--ll-lens')) surface.style.removeProperty('--ll-lens');
        continue;
      }
      this.measureSurface(surface, on, usedClassic);
    }
    if (on) {
      this.webLenses.sweep();
      this.clearClassic();
    } else {
      this.webLenses.dispose();
      this.sweepClassic(usedClassic);
    }
  }

  private onButtonInteraction = (event: Event) => {
    this.activateButton(event.currentTarget as HTMLElement);
  };

  private activateButton(button: HTMLElement) {
    // Reuse the lens until the next resize sweep. First interaction measures
    // only this button, without revisiting the sheet or any slider thumbs.
    if (this.disposed || !button.isConnected || this.visible.includes(button) || !button.matches(ACTIVE_BUTTON)) return;
    this.measureSurface(button, true, new Set());
  }

  /** Suspends per-frame pointer highlight writes for surfaces handled by WebGL2, keeping cached --ll-lens ready for fallback. */
  setSuspended(elements: Iterable<HTMLElement>, suspended: boolean) {
    for (const surface of elements) {
      if (suspended) {
        if (!this.suspended.has(surface)) {
          this.suspended.add(surface);
          for (const name of ['--ll-light-angle', '--ll-light', '--ll-px', '--ll-py']) {
            surface.style.removeProperty(name);
          }
        }
      } else {
        this.suspended.delete(surface);
      }
    }
  }

  private measureSurface(target: HTMLElement, liquidGlass: boolean, usedClassic: Set<string>) {
    const offsetW = target.offsetWidth;
    const offsetH = target.offsetHeight;
    if (!offsetW || !offsetH) {
      this.boxes.delete(target);
      target.style.removeProperty('--ll-lens');
      return;
    }
    this.visible.push(target);
    // Prefer borderBoxSize when fresh to preserve fractional CSS pixels without reading transforms.
    const box = this.boxes.get(target);
    const freshBox = box && Math.abs(box.inlineSize - offsetW) <= 1 && Math.abs(box.blockSize - offsetH) <= 1 ? box : undefined;
    const w = Math.ceil(freshBox?.inlineSize || offsetW);
    const h = Math.ceil(freshBox?.blockSize || offsetH);
    const style = getComputedStyle(target);
    const radius = Math.min(parseFloat(style.borderTopLeftRadius) || 0, w / 2, h / 2);
    let url: string;
    if (liquidGlass) {
      const minHalf = Math.min(w, h) / 2;
      const corner = radius >= minHalf * 0.98 ? Corner.CAPSULE : Corner.radius(Math.round(radius));
      const scale = parseFloat(style.getPropertyValue('--ll-glass-scale')) || 1;
      url = this.webLenses.lens(w, h, corner, readMaterial(style, scale));
    } else {
      url = this.classicLens(w, h, radius, usedClassic);
    }
    if (url) {
      if (target.style.getPropertyValue('--ll-lens') !== url) target.style.setProperty('--ll-lens', url);
    } else {
      target.style.removeProperty('--ll-lens');
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.syncQueued = false;
    this.stopExperiment();
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.buttonChanges?.disconnect();
    for (const button of this.buttons) {
      button.removeEventListener('pointerenter', this.onButtonInteraction);
      button.removeEventListener('focus', this.onButtonInteraction);
      button.removeEventListener('keydown', this.onButtonInteraction);
    }
    document.removeEventListener('pointermove', this.onPointerMove);
    document.removeEventListener('pointerout', this.onPointerOut);
    this.webLenses.dispose();
    this.clearClassic();
    this.suspended.clear();
    for (const surface of this.surfaces) {
      for (const name of ['--ll-lens', '--ll-light-angle', '--ll-light', '--ll-px', '--ll-py']) surface.style.removeProperty(name);
    }
  }

  private sweepClassic(used: Set<string>) {
    for (const [key, entry] of this.classicLenses) {
      if (used.has(key)) continue;
      entry.filter.remove();
      this.classicLenses.delete(key);
    }
    if (!this.classicLenses.size) this.classicSvg.remove();
  }

  private clearClassic() {
    this.classicLenses.clear();
    this.classicSvg.replaceChildren();
    this.classicSvg.remove();
  }

  private onPointerMove = (event: PointerEvent) => {
    this.pointerX = event.clientX;
    this.pointerY = event.clientY;
    this.pointerInside = true;
    this.schedule();
  };

  private onPointerOut = (event: PointerEvent) => {
    // A null relatedTarget means the pointer left the window, not just moved between elements.
    if (event.relatedTarget) return;
    this.pointerInside = false;
    this.schedule();
  };

  private schedule() {
    if (!this.frame && (!this.pointerInside || this.visible.length)) this.frame = requestAnimationFrame(this.paint);
  }

  private paint = () => {
    this.frame = 0;
    if (!this.pointerInside) {
      for (const surface of this.surfaces) {
        if (this.suspended.has(surface) || this.buttons.has(surface)) continue;
        surface.style.removeProperty('--ll-light-angle');
        surface.style.removeProperty('--ll-light');
      }
      return;
    }
    const active = this.visible.filter(
      surface => !this.suspended.has(surface) && surface.dataset.webGlassThumb !== 'webgl2' &&
        (!this.buttons.has(surface) || surface.matches(ACTIVE_BUTTON)),
    );
    if (!active.length) return;
    // All reads before any write: interleaving them forces a style and layout pass per surface.
    const boxes = active.map(surface => surface.getBoundingClientRect());
    active.forEach((surface, i) => {
      const box = boxes[i];
      if (!box.width || !box.height) return;
      const dx = this.pointerX - (box.left + box.width / 2);
      const dy = this.pointerY - (box.top + box.height / 2);
      const light = Math.max(0, 1 - Math.hypot(dx, dy) / LIGHT_REACH_PX);
      // Out of reach the highlight is off, so switch it off once and leave the surface alone. Rewriting
      // its variables on every move restarts its shadow transition and repaints it, which made slow
      // CPUs drop frames. Its shadow keeps the last direction it had.
      if (!light) {
        if (surface.style.getPropertyValue('--ll-light') !== '0') surface.style.setProperty('--ll-light', '0');
        return;
      }
      // CSS angles start at the top; atan2's start at the right.
      surface.style.setProperty('--ll-light-angle', `${(Math.atan2(dy, dx) * 180 / Math.PI + 90).toFixed(1)}deg`);
      surface.style.setProperty('--ll-light', light.toFixed(3));
      surface.style.setProperty('--ll-px', `${(((this.pointerX - box.left) / box.width) * 100).toFixed(1)}%`);
      surface.style.setProperty('--ll-py', `${(((this.pointerY - box.top) / box.height) * 100).toFixed(1)}%`);
    });
  };

  // Classic v1.5.0 rounded-rectangle bevel lens used when Liquid Glass is off.
  private classicLens(w: number, h: number, radius: number, used: Set<string>) {
    if (w * h > MAX_LENS_AREA || Math.max(w, h) > MAX_LENS_SIDE) return '';
    const rRounded = Math.round(radius);
    const key = `c${w}x${h}r${rRounded}`;
    used.add(key);
    const cached = this.classicLenses.get(key);
    if (cached) return cached.url;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    if (!context) return '';

    const image = context.createImageData(w, h);
    const rim = Math.max(3, radius * 0.35);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = x + 0.5 - w / 2;
        const dy = y + 0.5 - h / 2;
        const qx = Math.max(Math.abs(dx) - (w / 2 - radius), 0) * Math.sign(dx);
        const qy = Math.max(Math.abs(dy) - (h / 2 - radius), 0) * Math.sign(dy);
        const length = Math.hypot(qx, qy) || 1;
        const strength = Math.min(Math.max(1 - (radius - length) / rim, 0), 1) ** 2;
        const i = (y * w + x) * 4;
        image.data[i] = 128 - (qx / length) * strength * 127;
        image.data[i + 1] = 128 - (qy / length) * strength * 127;
        image.data[i + 2] = 128;
        image.data[i + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);

    const id = `ll-lens-${key}`;
    const filter = document.createElementNS(SVG_NS, 'filter');
    const map = document.createElementNS(SVG_NS, 'feImage');
    const shift = document.createElementNS(SVG_NS, 'feDisplacementMap');
    setAttributes(filter, { id, x: 0, y: 0, width: w, height: h, filterUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' });
    setAttributes(map, { href: canvas.toDataURL(), x: 0, y: 0, width: w, height: h, result: 'map', preserveAspectRatio: 'none' });
    setAttributes(shift, { in: 'SourceGraphic', in2: 'map', scale: Math.round(radius * 0.45), xChannelSelector: 'R', yChannelSelector: 'G' });
    filter.append(map, shift);
    if (!this.classicSvg.isConnected) document.body.append(this.classicSvg);
    this.classicSvg.append(filter);

    const url = `url(#${id})`;
    this.classicLenses.set(key, { url, filter });
    return url;
  }
}

function setAttributes(element: Element, attributes: Record<string, string | number>) {
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
}
