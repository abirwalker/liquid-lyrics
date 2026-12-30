import { Color, Context, Corner, Glass, lerp, Material, Rect, vec2, WebGLRenderer } from '@abirwalker/web-glass';
import type { GlassThumb, ThumbRenderState } from './glass-thumb';
import { logger } from '../utils/logger';

export interface ThumbBackdrop {
  canvas: HTMLCanvasElement;
  host: HTMLElement;
}

export interface ThumbGlassOptions {
  host: HTMLElement;
  track: HTMLInputElement;
  thumb: GlassThumb;
  getBackdrop: () => ThumbBackdrop | null;
  fillAlpha: number;
  /** Draws a frosted capsule backing behind the slider bar (used by the top-right volume pill). */
  capsule?: boolean;
  /** Called if WebGL2 fails or loses context so CSS/SVG LiveGlass can resume for this thumb. */
  onFallback?: () => void;
  /** Called after WebGL2 context restoration so CSS/SVG LiveGlass can suspend again. */
  onRestore?: () => void;
}

const RUST_LIFTED_HEIGHT = 34.6;
const MIN_PAD = 64;

/**
 * Renders a slider thumb droplet with @abirwalker/web-glass WebGL2 Material.LENS over a 1:1
 * cropped composite of AMLL's blurred gradient and the live slider track bar.
 * Lazily allocates its WebGL2 context on first lift so idle sliders use zero GPU contexts.
 */
export class ThumbGlass {
  private readonly host: HTMLElement;
  private readonly track: HTMLInputElement;
  private readonly thumb: GlassThumb;
  private readonly getBackdrop: () => ThumbBackdrop | null;
  private readonly fillAlpha: number;
  private readonly capsule: boolean;
  private readonly onFallback?: () => void;
  private readonly onRestore?: () => void;
  private readonly canvas = document.createElement('canvas');
  private readonly backdrop = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly ui = new Context();
  private readonly reducedTransparency = matchMedia('(prefers-reduced-transparency: reduce)');
  private readonly trackResize = new ResizeObserver(() => this.refresh());
  private renderer: WebGLRenderer | undefined;
  private pad = 0;
  private unavailable = false;
  private contextLost = false;
  private disposed = false;

  constructor(options: ThumbGlassOptions) {
    this.host = options.host;
    this.track = options.track;
    this.thumb = options.thumb;
    this.getBackdrop = options.getBackdrop;
    this.fillAlpha = options.fillAlpha;
    this.capsule = !!options.capsule;
    this.onFallback = options.onFallback;
    this.onRestore = options.onRestore;
    this.ctx = this.backdrop.getContext('2d');
    this.canvas.className = 'll-thumb-glass';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.applyPad(MIN_PAD);

    if (!this.ctx) {
      this.unavailable = true;
      this.onFallback?.();
      return;
    }
    this.thumb.onRender = state => this.draw(state);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    this.track.addEventListener('transitionend', this.onTrackTransition);
    this.reducedTransparency.addEventListener('change', this.onTransparencyChange);
    this.trackResize.observe(this.track);
  }

  get isAvailable(): boolean {
    return !this.unavailable && !this.contextLost && !this.disposed;
  }

  /** Repaints when the AMLL backdrop or track bar geometry updates while the thumb is lifted. */
  refresh() {
    if (this.disposed || this.unavailable || this.contextLost || this.reducedTransparency.matches) return;
    const state = this.thumb.currentState();
    if (state && this.shouldRender(state)) this.draw(state);
  }

  /** Releases WebGL2 resources when the AMLL background becomes unavailable (can resume lazily). */
  hide() {
    this.clearVisible();
    this.renderer?.destroy();
    this.renderer = undefined;
    this.canvas.remove();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.thumb.onRender = undefined;
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.track.removeEventListener('transitionend', this.onTrackTransition);
    this.reducedTransparency.removeEventListener('change', this.onTransparencyChange);
    this.trackResize.disconnect();
    this.hide();
  }

  private shouldRender(state: ThumbRenderState): boolean {
    if (state.opacity <= 0.001) return false;
    // At rest (lift === 0), let the native crisp CSS white pill stay visible with zero WebGL work.
    if (state.knob && state.lift <= 0.001) return false;
    return true;
  }

  private applyPad(next: number) {
    if (this.pad === next) return;
    this.pad = next;
    const display = this.canvas.style.display === 'block' ? 'block' : 'none';
    this.canvas.style.cssText =
      `position:absolute;inset:-${next}px;width:calc(100% + ${next * 2}px);height:calc(100% + ${next * 2}px);pointer-events:none;z-index:2;display:${display}`;
  }

  private clearVisible() {
    delete this.thumb.element.dataset.webGlassThumb;
    if (this.canvas.style.display !== 'none') this.canvas.style.display = 'none';
  }

  private ensureRenderer(): WebGLRenderer | undefined {
    if (this.renderer) return this.renderer;
    if (this.unavailable || this.contextLost || this.reducedTransparency.matches) return undefined;
    try {
      this.renderer = new WebGLRenderer(this.canvas, true);
      if (!this.canvas.isConnected) this.host.append(this.canvas);
      return this.renderer;
    } catch (error) {
      if (this.canvas.getContext('webgl2')?.isContextLost()) {
        this.markContextLost();
        return undefined;
      }
      this.unavailable = true;
      this.hide();
      this.onFallback?.();
      logger.warn('[Liquid Lyrics] Slider thumb WebGL2 glass unavailable:', error);
      return undefined;
    }
  }

  private markContextLost() {
    if (this.contextLost) return;
    this.contextLost = true;
    this.clearVisible();
    this.renderer?.destroy();
    this.renderer = undefined;
    this.onFallback?.();
  }

  private onContextLost = (event: Event) => {
    event.preventDefault();
    this.markContextLost();
  };

  private onContextRestored = () => {
    if (this.disposed) return;
    this.contextLost = false;
    this.renderer?.destroy();
    this.renderer = undefined;
    this.onRestore?.();
    this.refresh();
  };

  private onTrackTransition = (event: TransitionEvent) => {
    if (event.propertyName === 'height') this.refresh();
  };

  private onTransparencyChange = () => {
    if (this.reducedTransparency.matches) this.hide();
    else this.refresh();
  };

  private draw(state: ThumbRenderState) {
    if (this.disposed || this.unavailable || this.contextLost || this.reducedTransparency.matches || !this.ctx) {
      this.clearVisible();
      return;
    }
    const source = this.getBackdrop();
    if (!this.shouldRender(state) || !source || !source.canvas.width || !source.canvas.height) {
      this.clearVisible();
      return;
    }

    const hostBox = this.host.getBoundingClientRect();
    const trackBox = this.track.getBoundingClientRect();
    const bgBox = source.host.getBoundingClientRect();
    if (!hostBox.width || !hostBox.height || !trackBox.width || !trackBox.height || !bgBox.width || !bgBox.height) {
      this.clearVisible();
      return;
    }

    const gl = this.ensureRenderer();
    if (!gl) {
      this.clearVisible();
      return;
    }

    // Scale headroom with fullscreen scale so 4K lifted droplets + rubber-band pull never clip.
    this.applyPad(Math.max(MIN_PAD, Math.ceil(48 * state.scale)));
    this.thumb.element.dataset.webGlassThumb = 'webgl2';
    if (this.canvas.style.display !== 'block') this.canvas.style.display = 'block';

    const ppp = window.devicePixelRatio || 1;
    const cssW = hostBox.width + this.pad * 2;
    const cssH = hostBox.height + this.pad * 2;
    const width = Math.max(1, Math.round(cssW * ppp));
    const height = Math.max(1, Math.round(cssH * ppp));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    if (this.backdrop.width !== width) this.backdrop.width = width;
    if (this.backdrop.height !== height) this.backdrop.height = height;

    const originX = hostBox.left - this.pad;
    const originY = hostBox.top - this.pad;
    const ctx = this.ctx;

    // 1. Crop the local slice of the persistent AMLL backdrop, clamping edges when pad extends past the viewport.
    const srcW = source.canvas.width;
    const srcH = source.canvas.height;
    const srcScaleX = srcW / bgBox.width;
    const srcScaleY = srcH / bgBox.height;
    const sx = (originX - bgBox.left) * srcScaleX;
    const sy = (originY - bgBox.top) * srcScaleY;
    const sw = cssW * srcScaleX;
    const sh = cssH * srcScaleY;
    const sx0 = Math.max(0, Math.min(srcW, sx));
    const sy0 = Math.max(0, Math.min(srcH, sy));
    const sx1 = Math.max(0, Math.min(srcW, sx + sw));
    const sy1 = Math.max(0, Math.min(srcH, sy + sh));
    const cwSrc = sx1 - sx0;
    const chSrc = sy1 - sy0;
    if (cwSrc > 0 && chSrc > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'copy';
      if (sx < 0 || sy < 0 || sx + sw > srcW || sy + sh > srcH) {
        // Fill out-of-bounds headroom with the nearest visible edge colors before painting the 1:1 aligned slice.
        ctx.drawImage(source.canvas, sx0, sy0, cwSrc, chSrc, 0, 0, width, height);
        ctx.globalCompositeOperation = 'source-over';
      }
      const dx0 = ((sx0 - sx) / sw) * width;
      const dy0 = ((sy0 - sy) / sh) * height;
      const dw = (cwSrc / sw) * width;
      const dh = (chSrc / sh) * height;
      ctx.drawImage(source.canvas, sx0, sy0, cwSrc, chSrc, dx0, dy0, dw, dh);
      ctx.restore();
    }

    // 2. Composite the volume capsule's frosted backing behind the bar when applicable.
    if (this.capsule) {
      const cx = (hostBox.left - originX) * ppp;
      const cy = (hostBox.top - originY) * ppp;
      const cw = hostBox.width * ppp;
      const ch = hostBox.height * ppp;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(cx, cy, cw, ch, ch / 2);
      const grad = ctx.createLinearGradient(0, cy, 0, cy + ch);
      grad.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
      grad.addColorStop(1, 'rgba(255, 255, 255, 0.07)');
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    }

    // 3. Composite the live slider track bar so Material.LENS refracts the fill boundary cleanly.
    const tx = (trackBox.left - originX) * ppp;
    const ty = (trackBox.top - originY) * ppp;
    const tw = trackBox.width * ppp;
    const th = trackBox.height * ppp;
    const fillRatio = state.fill;

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(tx, ty, tw, th, th / 2);
    ctx.clip();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.fillRect(tx, ty, tw, th);
    if (fillRatio > 0) {
      ctx.fillStyle = `rgba(255, 255, 255, ${this.fillAlpha})`;
      ctx.fillRect(tx, ty, tw * fillRatio, th);
    }
    ctx.restore();

    // 4. Build the Material.LENS droplet (solid white knob at rest -> crystal-clear lens while held).
    const k = Math.max(0.45, state.height / RUST_LIFTED_HEIGHT);
    const scaledLens = Material.scaled(Material.LENS, k);
    const lens: Material = {
      ...scaledLens,
      refraction: scaledLens.refraction * 1.15,
      dispersion: 0.24,
      blur: 0,
      lightRange: [0.08, 1],
      darkRange: [0.05, 1],
      saturation: 1.12,
      rim: 0.68,
      rimWidth: scaledLens.rimWidth * 1.05,
      rimBase: 0.12,
      darkEdge: 0.32,
      innerGlow: 0.12,
      innerShadow: 0.08,
      shadow: 0.18,
    };

    const lift = Math.min(Math.max(state.lift, 0), 1);
    let material: Material = lens;
    if (state.knob && lift < 0.999) {
      const rest: Material = {
        ...lens,
        refraction: 0,
        outerRefraction: 0,
        dispersion: 0,
        blur: 0,
        innerGlow: 0,
        innerShadow: 0,
        darkEdge: 0,
        rim: 0.9,
        rimBase: 0.28,
        rimWidth: 0.6 * Math.sqrt(Math.max(k, 1)),
        lightSpill: 0,
        shadow: 0.15,
        shadowRadius: 8 * k,
        shadowY: 2 * k,
        shadowTint: 0,
        tint: Color.WHITE,
        tintFollow: 0,
      };
      material = {
        ...Material.lerp(rest, lens, lift),
        tint: Color.WHITE.fade(Math.max(1 - lift * 1.35, 0) ** 1.2),
        tintFollow: 0,
        blur: lerp(0, lens.blur, Math.min(lift * 1.1, 1)),
      };
    }

    const centerX = trackBox.left - originX + state.pos;
    const centerY = trackBox.top - originY + trackBox.height / 2;
    const rect = Rect.fromCenterSize(vec2(centerX, centerY), vec2(state.width, state.height));
    const glass = Glass.of(rect, Corner.circular(Math.min(state.width, state.height) / 2), material);
    glass.lightBend = Math.min(Math.max(state.velocity / 1800, -0.35), 0.35);

    try {
      this.ui.paint.begin({ ppp, glassTint: 0, reduceTransparency: false, increaseContrast: false });
      this.ui.paint.opacity = state.opacity;
      this.ui.paint.addGlass(glass);
      gl.render(this.backdrop, this.ui.paint, { ppp });
    } catch (error) {
      if (this.canvas.getContext('webgl2')?.isContextLost()) {
        this.markContextLost();
        return;
      }
      this.unavailable = true;
      this.hide();
      this.onFallback?.();
      logger.warn('[Liquid Lyrics] Slider thumb WebGL2 render failed:', error);
    }
  }
}
