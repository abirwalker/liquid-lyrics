const SVG_NS = 'http://www.w3.org/2000/svg';
// Beyond this distance the pointer no longer brightens a surface's rim.
const LIGHT_REACH_PX = 260;

/**
 * Makes the full-screen glass react to what's around it: each surface bends its backdrop at the
 * edge through an SVG lens sized to it, and its rim lights up on the side facing the pointer.
 * CSS reads `--ll-lens`, `--ll-light-angle`, `--ll-light`, `--ll-px` and `--ll-py`.
 */
export class LiveGlass {
  private readonly svg = document.createElementNS(SVG_NS, 'svg');
  private readonly lenses = new Map<string, string>();
  private readonly resize = new ResizeObserver(entries => {
    for (const entry of entries) {
      const { target } = entry;
      if (!(target instanceof HTMLElement)) continue;
      // borderBoxSize ignores hover/press transforms and preserves fractional pixels so ceil never clips an edge.
      const box = entry.borderBoxSize?.[0];
      const w = Math.ceil(box?.inlineSize || target.offsetWidth);
      const h = Math.ceil(box?.blockSize || target.offsetHeight);
      if (!w || !h) continue;
      const radius = Math.min(parseFloat(getComputedStyle(target).borderTopLeftRadius) || 0, w / 2, h / 2);
      target.style.setProperty('--ll-lens', this.lens(w, h, radius));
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

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    document.removeEventListener('pointermove', this.onPointerMove);
    document.removeEventListener('pointerout', this.onPointerOut);
    this.svg.remove();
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
        surface.style.removeProperty('--ll-light-angle');
        surface.style.removeProperty('--ll-light');
      }
      return;
    }
    // All reads before any write: interleaving them forces a style and layout pass per surface.
    const boxes = this.surfaces.map(surface => surface.getBoundingClientRect());
    this.surfaces.forEach((surface, i) => {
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

  // Displacement map for a rounded rectangle: neutral in the middle, pulling samples inward near
  // the rim so the backdrop bends like a convex edge. The squared falloff keeps the centre
  // undistorted, which is what reads as glass rather than a warped picture.
  private lens(w: number, h: number, radius: number) {
    const key = `${w}x${h}r${Math.round(radius)}`;
    const cached = this.lenses.get(key);
    if (cached) return cached;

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
    this.svg.append(filter);

    const value = `url(#${id})`;
    this.lenses.set(key, value);
    return value;
  }
}

function setAttributes(element: Element, attributes: Record<string, string | number>) {
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
}
