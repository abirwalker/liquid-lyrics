const SVG_NS = 'http://www.w3.org/2000/svg';
// Beyond this distance the pointer no longer brightens a surface's rim.
const LIGHT_REACH_PX = 260;

/** How a surface bends its backdrop, in CSS px: rust-glass's refraction, depth, outer_refraction and outer_depth. */
interface Bevel {
  refraction: number;
  depth: number;
  outerRefraction: number;
  outerDepth: number;
}

// rust-glass's Material::REGULAR, for surfaces that set no --ll-bevel.
const REGULAR_BEVEL: Bevel = { refraction: 17, depth: 13, outerRefraction: 3, outerDepth: 4 };

function readBevel(style: CSSStyleDeclaration): Bevel {
  const values = style.getPropertyValue('--ll-bevel').trim().split(/\s+/).map(Number);
  if (values.length !== 4 || values.some(value => !Number.isFinite(value))) return REGULAR_BEVEL;
  const [refraction, depth, outerRefraction, outerDepth] = values as [number, number, number, number];
  return { refraction, depth, outerRefraction, outerDepth };
}

// From rust-glass's glass.wgsl: a quarter circle bevel, 1 at the rim and falling steeply to 0 where
// the curved part ends. The steep start is what squeezes and mirrors the backdrop right at the edge.
function bevelProfile(t: number): number {
  const u = 1 - Math.min(Math.max(t, 0), 1);
  return 1 - Math.sqrt(Math.max(1 - u * u, 0));
}

/**
 * Makes the full-screen glass react to what's around it: each surface bends its backdrop at the
 * edge through an SVG lens sized to it, and its rim lights up on the side facing the pointer.
 * CSS reads `--ll-lens`, `--ll-light-angle`, `--ll-light`, `--ll-px` and `--ll-py`.
 */
export class LiveGlass {
  private readonly svg = document.createElementNS(SVG_NS, 'svg');
  private readonly lenses = new Map<string, string>();
  private readonly suspended = new Set<HTMLElement>();
  private readonly resize = new ResizeObserver(entries => {
    for (const entry of entries) {
      const { target } = entry;
      if (!(target instanceof HTMLElement)) continue;
      this.measureSurface(target, entry.borderBoxSize?.[0]);
    }
  });
  private frame = 0;
  private pointerX = 0;
  private pointerY = 0;
  private pointerInside = false;
  private readonly surfaces: HTMLElement[];

  constructor(surfaces: HTMLElement[]) {
    this.surfaces = surfaces;
    this.svg.setAttribute('aria-hidden', 'true');
    this.svg.setAttribute('width', '0');
    this.svg.setAttribute('height', '0');
    this.svg.style.position = 'absolute';
    document.body.append(this.svg);
    for (const surface of surfaces) this.resize.observe(surface);
    document.addEventListener('pointermove', this.onPointerMove, { passive: true });
    document.addEventListener('pointerout', this.onPointerOut, { passive: true });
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

  private measureSurface(target: HTMLElement, box?: ResizeObserverSize) {
    // borderBoxSize ignores hover/press transforms and preserves fractional pixels so ceil never clips an edge.
    const w = Math.ceil(box?.inlineSize || target.offsetWidth);
    const h = Math.ceil(box?.blockSize || target.offsetHeight);
    if (!w || !h) return;
    const style = getComputedStyle(target);
    const radius = Math.min(parseFloat(style.borderTopLeftRadius) || 0, w / 2, h / 2);
    const scale = parseFloat(style.getPropertyValue('--ll-glass-scale')) || 1;
    target.style.setProperty('--ll-lens', this.lens(w, h, radius, readBevel(style), scale));
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    document.removeEventListener('pointermove', this.onPointerMove);
    document.removeEventListener('pointerout', this.onPointerOut);
    this.svg.remove();
    this.suspended.clear();
    for (const surface of this.surfaces) {
      for (const name of ['--ll-lens', '--ll-light-angle', '--ll-light', '--ll-px', '--ll-py']) surface.style.removeProperty(name);
    }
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
    if (!this.frame) this.frame = requestAnimationFrame(this.paint);
  }

  private paint = () => {
    this.frame = 0;
    if (!this.pointerInside) {
      for (const surface of this.surfaces) {
        if (this.suspended.has(surface)) continue;
        surface.style.removeProperty('--ll-light-angle');
        surface.style.removeProperty('--ll-light');
      }
      return;
    }
    const active = this.surfaces.filter(
      surface => !this.suspended.has(surface) && surface.dataset.webGlassThumb !== 'webgl2',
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

  // Displacement map for a rounded rectangle, after rust-glass's lens(): flat in the middle, and
  // near the outline each pixel shows the backdrop from further inside, with a thin opposite ring
  // right at the edge that pulls in light from outside. The curved part never gets wider than the
  // shape, and the bend shrinks with it (paint.rs), so small controls keep the same look.
  private lens(w: number, h: number, radius: number, bevel: Bevel, scale: number) {
    const key = `${w}x${h}r${Math.round(radius)}b${bevel.refraction}-${bevel.depth}-${bevel.outerRefraction}-${bevel.outerDepth}s${scale}`;
    const cached = this.lenses.get(key);
    if (cached) return cached;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    if (!context) return '';
    const fit = Math.min((Math.min(w, h) / 2) * 0.98 / Math.max(bevel.depth * scale, 0.1), 1);
    const depth = Math.max(bevel.depth * scale * fit, 0.5);
    const inner = bevel.refraction * scale * Math.max(fit, 0.35);
    const outer = bevel.outerRefraction * scale * fit;
    const outerDepth = Math.max(bevel.outerDepth * scale * fit, 0.5);
    // feDisplacementMap moves by scale * (channel - 0.5), so the largest shift must fit in half the scale.
    const range = 2 * Math.max(inner, outer, 0.5) * 1.02;
    const image = context.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = x + 0.5 - w / 2;
        const dy = y + 0.5 - h / 2;
        const ax = Math.abs(dx) - (w / 2 - radius);
        const ay = Math.abs(dy) - (h / 2 - radius);
        const cx = Math.max(ax, 0);
        const cy = Math.max(ay, 0);
        const corner = Math.hypot(cx, cy);
        const inside = Math.max(-(corner + Math.min(Math.max(ax, ay), 0) - radius), 0);
        // Outward normal of the outline: radial in the corners, straight along the sides.
        let nx = 0;
        let ny = 0;
        if (corner > 0) {
          nx = (cx / corner) * Math.sign(dx);
          ny = (cy / corner) * Math.sign(dy);
        } else if (ax > ay) nx = Math.sign(dx);
        else ny = Math.sign(dy);
        const shift = outer * bevelProfile(inside / outerDepth) - inner * bevelProfile(inside / depth);
        const i = (y * w + x) * 4;
        image.data[i] = Math.round(255 * (0.5 + (nx * shift) / range));
        image.data[i + 1] = Math.round(255 * (0.5 + (ny * shift) / range));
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
    setAttributes(shift, { in: 'SourceGraphic', in2: 'map', scale: range.toFixed(2), xChannelSelector: 'R', yChannelSelector: 'G' });
    filter.append(map, shift);
    this.svg.append(filter);

    const value = `url(#${id})`;
    this.lenses.set(key, value);
    return value;
  }
}

function setAttributes(element: Element, attributes: Record<string, string | number>) {
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
}
