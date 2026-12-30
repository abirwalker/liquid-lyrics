import {
  Color,
  Context,
  Corner,
  Glass,
  Material,
  Rect,
  rect,
  Spring,
  Spring2d,
  tuning,
  Vec2,
  vec2,
  WebGLRenderer,
} from '@abirwalker/web-glass';
import type { MeshGradientRenderer } from '@applemusic-like-lyrics/core';
import { logger } from '../utils/logger';
import { rubberBand } from './glass-thumb';

// Clean, understated Apple Music Liquid Glass for track/transport circular chips.
const CHIP_MATERIAL: Material = {
  ...Material.CLEAR,
  refraction: 19,
  depth: 14,
  outerRefraction: 3.5,
  outerDepth: 3.5,
  dispersion: 0.2,
  blur: 1.5,
  lightRange: [0.06, 0.86],
  saturation: 1.08,
  rim: 0.56,
  rimWidth: 0.9,
  rimBase: 0.24,
  darkEdge: 0.16,
  lightSpill: 0.1,
  innerGlow: 0.06,
  innerShadow: 0.05,
  shadow: 0.16,
  shadowRadius: 14,
  shadowY: 5,
  tint: Color.white(0.04),
  tintFollow: 0.25,
};

// Active Shuffle / Repeat state rendered natively inside WebGL2 so it deforms with press.
const ACTIVE_CHIP_MATERIAL: Material = {
  ...CHIP_MATERIAL,
  rim: 0.78,
  rimWidth: 1.0,
  rimBase: 0.34,
  innerGlow: 0.18,
  innerShadow: 0.04,
  tint: Color.white(0.14),
  tintFollow: 0.3,
};

// Richer 3D convex glass for the corner Exit button so it stands out cleanly on its own.
const EXIT_MATERIAL: Material = {
  ...CHIP_MATERIAL,
  refraction: 24,
  depth: 16,
  outerRefraction: 5,
  outerDepth: 4,
  dispersion: 0.26,
  blur: 1.2,
  rim: 0.82,
  rimWidth: 1.1,
  rimBase: 0.18,
  darkEdge: 0.28,
  lightSpill: 0.16,
  innerGlow: 0.18,
  innerShadow: 0.12,
  shadow: 0.24,
  shadowRadius: 16,
  shadowY: 6,
  tint: Color.white(0.03),
};

const PRESS_HOLD = tuning(0.24, 0.78);
const PRESS_RELEASE = tuning(0.4, 0.8);
const PULL_HOLD = tuning(0.16, 0.62);
const PULL_RELEASE = tuning(0.42, 0.62);
const GLOW_HOLD = tuning(0.16, 1);
const GLOW_RELEASE = tuning(0.55, 1);
const PRESENCE_IN = tuning(0.18, 1);
const PRESENCE_OUT = tuning(0.26, 1);
const HOVER_SCALE = tuning(0.32, 0.82);
const ACTIVE_TINT = tuning(0.22, 1);
const EXIT_HOVER_SCALE = 1.16;
const PRESENCE_EPS = 0.004;

export interface FullscreenGlassButton {
  element: HTMLElement;
  /** 'exit': corner close with hover scale; 'chip': always visible glass; 'bloom': bare glyph at rest. */
  kind: 'exit' | 'chip' | 'bloom';
  /** Mirrors aria-pressed="true" into a brighter active glass material inside WebGL2. */
  toggle?: boolean;
}

export interface FullscreenGlassOptions {
  buttons: FullscreenGlassButton[];
  /** Fired whenever the WebGL2 layer turns on or off so CSS/SVG fallbacks can suspend cleanly. */
  onActiveChange?: (active: boolean) => void;
  /** Fired whenever AMLL redraws its background into the persistent 2D backdrop canvas. */
  onSample?: (backdrop: HTMLCanvasElement, host: HTMLElement) => void;
  /** Fired whenever AMLL's background or WebGL2 context becomes unavailable. */
  onHide?: () => void;
}

interface ButtonState {
  readonly element: HTMLElement;
  readonly kind: 'exit' | 'chip' | 'bloom';
  readonly toggle: boolean;
  readonly press: Spring;
  readonly pull: Spring2d;
  readonly glow: Spring;
  readonly presence: Spring;
  readonly hoverScale: Spring;
  readonly active: Spring;
  glowAt: Vec2;
  hovered: boolean;
  held: boolean;
  inside: boolean;
  pressedNow: boolean;
  pointerId: number | null;
  origin: Vec2;
  pointer: Vec2 | null;
  styled: boolean;
}

function clearButtonStyle(button: ButtonState) {
  button.element.removeAttribute('data-web-glass');
  if (!button.styled) return;
  button.styled = false;
  const style = button.element.style;
  style.removeProperty('--web-glass-scale');
  style.removeProperty('--web-glass-x');
  style.removeProperty('--web-glass-y');
}

function isPressed(element: HTMLElement): boolean {
  return element.getAttribute('aria-pressed') === 'true';
}

/**
 * Renders all fullscreen circular buttons on a single @abirwalker/web-glass WebGL2 canvas
 * without observing AMLL's lyric DOM subtree or rewriting stylesheets on every frame.
 */
export function fullscreenGlass(
  container: HTMLElement,
  background: MeshGradientRenderer,
  options: FullscreenGlassOptions,
) {
  const amllCanvas = background.getElement();
  // AMLL 0.7.2 discards its WebGL buffer after compositing. Sample immediately after its draw.
  const mesh = background as unknown as {
    onRedraw(time: number, delta: number): boolean;
    paused?: boolean;
    frameTime?: number;
    requestTick?: () => void;
  };
  const redraw = mesh.onRedraw;
  if (!(amllCanvas instanceof HTMLCanvasElement) || typeof redraw !== 'function') return;

  const backdrop = document.createElement('canvas');
  const ctx = backdrop.getContext('2d');
  if (!ctx) return;

  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1;display:none';

  const ui = new Context();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const reducedTransparency = matchMedia('(prefers-reduced-transparency: reduce)');
  const events = new AbortController();
  const { signal } = events;

  const buttons: ButtonState[] = options.buttons.map(spec => ({
    element: spec.element,
    kind: spec.kind,
    toggle: !!spec.toggle,
    press: new Spring(0),
    pull: new Spring2d(Vec2.ZERO),
    glow: new Spring(0),
    presence: new Spring(spec.kind === 'bloom' ? (spec.toggle && isPressed(spec.element) ? 1 : 0) : 1),
    hoverScale: new Spring(1),
    active: new Spring(spec.toggle && isPressed(spec.element) ? 1 : 0),
    glowAt: Vec2.ZERO,
    hovered: false,
    held: false,
    inside: false,
    pressedNow: false,
    pointerId: null,
    origin: Vec2.ZERO,
    pointer: null,
    styled: false,
  }));

  let renderer: WebGLRenderer | undefined;
  let transportGl: WebGL2RenderingContext | null = null;
  let amllGl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  let failed = false;
  let transportLost = false;
  let amllLost = false;
  let amllNeedsFrame = false;
  let captured = false;
  let active = false;
  let raf = 0;
  let lastFrame = 0;
  let initialFrame = 0;
  let lastSampleAt = -Infinity;
  let layoutDirty = true;
  let hostBox: DOMRect | null = null;
  let sourceBox: DOMRect | null = null;

  const toContainerPoint = (event: PointerEvent): Vec2 => {
    const box = container.getBoundingClientRect();
    return vec2(event.clientX - box.left - container.clientLeft, event.clientY - box.top - container.clientTop);
  };

  const scheduleDraw = () => {
    if (renderer && captured && !raf) raf = requestAnimationFrame(draw);
  };

  for (const b of buttons) {
    b.element.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'mouse') return;
      b.hovered = true;
      scheduleDraw();
    }, { signal });
    b.element.addEventListener('pointerleave', () => {
      b.hovered = false;
      scheduleDraw();
    }, { signal });
    b.element.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || b.element.matches(':disabled')) return;
      const point = toContainerPoint(event);
      b.held = true;
      if (event.pointerType === 'mouse') b.hovered = true;
      b.inside = true;
      b.pressedNow = true;
      b.pointerId = event.pointerId;
      b.origin = point;
      b.pointer = point;
      scheduleDraw();
    }, { capture: true, signal });
  }

  window.addEventListener('pointermove', event => {
    let changed = false;
    for (const b of buttons) {
      if (!b.held || b.pointerId !== event.pointerId) continue;
      b.pointer = toContainerPoint(event);
      b.inside = event.composedPath().includes(b.element);
      changed = true;
    }
    if (changed) scheduleDraw();
  }, { passive: true, signal });

  const releasePointer = (event?: PointerEvent) => {
    let changed = false;
    for (const b of buttons) {
      if (!b.held) continue;
      if (event && b.pointerId !== event.pointerId) continue;
      b.held = false;
      b.pointerId = null;
      if (!event || event.pointerType !== 'mouse') b.hovered = false;
      changed = true;
    }
    if (changed) scheduleDraw();
  };

  window.addEventListener('pointerup', releasePointer, { signal });
  window.addEventListener('pointercancel', releasePointer, { signal });
  window.addEventListener('blur', () => releasePointer(), { signal });
  document.addEventListener('pointerout', event => {
    if (event.relatedTarget) return;
    let changed = false;
    for (const b of buttons) {
      if (!b.hovered) continue;
      b.hovered = false;
      changed = true;
    }
    if (changed) scheduleDraw();
  }, { passive: true, signal });

  // Watch ONLY the registered buttons' own aria-pressed / hidden state, never the lyric tree.
  const buttonObserver = new MutationObserver(() => scheduleDraw());
  for (const b of buttons) {
    buttonObserver.observe(b.element, { attributes: true, attributeFilter: ['aria-pressed', 'hidden'] });
  }

  function setActive(next: boolean) {
    if (active === next) return;
    active = next;
    if (next) container.dataset.webglGlass = 'true';
    else delete container.dataset.webglGlass;
    options.onActiveChange?.(next);
  }

  const getAmllGl = () => {
    if (amllGl) return amllGl;
    if (amllCanvas.dataset.ready !== 'true') return null;
    amllGl = amllCanvas.getContext('webgl2') ?? amllCanvas.getContext('webgl');
    return amllGl;
  };

  const isAmllContextLost = () => amllLost || !!getAmllGl()?.isContextLost();

  function activate() {
    setActive(true);
    for (const b of buttons) {
      if (b.kind !== 'bloom' && container.contains(b.element) && !b.element.hidden) {
        b.element.dataset.webGlass = 'webgl2';
      }
    }
  }

  function suspend(removeCanvas = false) {
    cancelAnimationFrame(raf);
    raf = 0;
    lastFrame = 0;
    captured = false;
    lastSampleAt = -Infinity;
    for (const b of buttons) {
      b.held = false;
      b.pointerId = null;
      b.press.set(0);
      b.pull.set(Vec2.ZERO);
      b.glow.set(0);
      b.hoverScale.set(1);
      b.presence.set(b.kind === 'bloom' ? (b.toggle && isPressed(b.element) ? 1 : 0) : 1);
      clearButtonStyle(b);
    }
    renderer?.destroy();
    renderer = undefined;
    canvas.style.display = 'none';
    if (removeCanvas) canvas.remove();
    setActive(false);
    options.onHide?.();
  }

  function hide() {
    suspend(true);
  }

  function ensureRenderer(): WebGLRenderer | undefined {
    if (renderer || failed || transportLost || amllLost || reducedTransparency.matches) return renderer;
    const gl = transportGl ?? canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
    });
    if (!gl) {
      failed = true;
      hide();
      logger.warn('[Liquid Lyrics] Fullscreen WebGL2 glass unavailable.');
      return undefined;
    }
    transportGl = gl;
    if (gl.isContextLost()) {
      transportLost = true;
      suspend();
      return undefined;
    }
    try {
      renderer = new WebGLRenderer(canvas, true);
      if (!canvas.isConnected) {
        if (amllCanvas.parentElement === container) amllCanvas.after(canvas);
        else container.prepend(canvas);
      }
      return renderer;
    } catch (error) {
      if (transportLost || gl.isContextLost()) {
        transportLost = true;
        suspend();
      } else {
        failed = true;
        hide();
        logger.warn('[Liquid Lyrics] Fullscreen WebGL2 glass unavailable:', error);
      }
      return undefined;
    }
  }

  function draw(now: number) {
    raf = 0;
    if (!renderer || !captured || reducedTransparency.matches) return;
    const dt = lastFrame ? Math.min(0.05, (now - lastFrame) / 1000) : 1 / 60;
    lastFrame = now;

    const origin = container.getBoundingClientRect();
    const ox = origin.left + container.clientLeft;
    const oy = origin.top + container.clientTop;
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    if (!cw || !ch) {
      lastFrame = 0;
      return;
    }

    // Read all button rectangles in one pass before writing any inline style properties.
    const boxes = buttons.map(b => (b.element.isConnected && !b.element.hidden ? b.element.getBoundingClientRect() : null));

    const ppp = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(cw * ppp));
    const height = Math.max(1, Math.round(ch * ppp));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    const motion = reducedMotion.matches ? 0 : 1;
    ui.paint.begin({ ppp, glassTint: 0, reduceTransparency: false, increaseContrast: false });

    let anyVisible = false;
    let anyMoving = false;

    for (let i = 0; i < buttons.length; i++) {
      const b = buttons[i];
      const box = boxes[i];
      if (!box || box.width <= 0 || box.height <= 0) {
        b.held = false;
        b.hovered = false;
        b.pointerId = null;
        clearButtonStyle(b);
        continue;
      }

      const bounds = rect(box.left - ox, box.top - oy, box.width, box.height);
      const hoverTarget = b.kind === 'exit' && b.hovered && motion ? EXIT_HOVER_SCALE : 1;
      const hoverMoving = b.hoverScale.step(hoverTarget, HOVER_SCALE, dt);
      const scale = motion ? b.hoverScale.value : 1;
      const base = scale === 1 ? bounds : Rect.fromCenterSize(bounds.center(), bounds.size().mul(scale));

      let pullTarget = Vec2.ZERO;
      if (b.held && b.pointer) {
        const d = b.pointer.sub(b.origin);
        const limit = Math.min(Math.max(base.height() * 0.42, 8), 18);
        pullTarget = vec2(rubberBand(d.x, limit), rubberBand(d.y, limit));
      }

      const inside = b.held && b.inside;
      let shaped = b.press.step(b.held ? (inside ? 1 : 0.55) : 0, b.held ? PRESS_HOLD : PRESS_RELEASE, dt);
      shaped = b.pull.step(pullTarget, b.held ? PULL_HOLD : PULL_RELEASE, dt) || shaped;

      if (b.held && b.pointer) {
        const from = b.pointer.sub(base.center());
        if (b.pressedNow || b.glow.value < 0.05) {
          b.glowAt = from;
        } else {
          const half = base.size().mul(0.5);
          b.glowAt = b.glowAt.lerp(from.max(half.mul(-1)).min(half), 0.25);
        }
      }
      b.pressedNow = false;

      const glowing = b.glow.step(b.held ? 1 : 0, b.held ? GLOW_HOLD : GLOW_RELEASE, dt);
      const activeMoving = b.toggle ? b.active.step(isPressed(b.element) ? 1 : 0, ACTIVE_TINT, dt) : false;

      let presenceMoving = false;
      const pressed = b.toggle && isPressed(b.element);
      if (b.kind === 'bloom') {
        const wantPresence = pressed || b.hovered || b.held || b.press.value > 0.08 ? 1 : 0;
        if (!motion) {
          b.presence.set(wantPresence);
        } else {
          presenceMoving = b.presence.step(wantPresence, wantPresence ? PRESENCE_IN : PRESENCE_OUT, dt);
        }
      } else {
        b.presence.set(1);
      }

      const moving = hoverMoving || shaped || glowing || activeMoving || presenceMoving;
      if (moving) anyMoving = true;

      const presence = Math.min(Math.max(b.presence.value, 0), 1);
      if (b.kind === 'bloom') {
        if (pressed || b.hovered || b.held || presence > PRESENCE_EPS) b.element.dataset.webGlass = 'webgl2';
        else clearButtonStyle(b);
      } else if (!b.element.hasAttribute('data-web-glass')) {
        b.element.dataset.webGlass = 'webgl2';
      }

      const size = base.size();
      const grow = Math.min(size.y * 0.16, 7) * b.press.value * motion;
      const p = b.pull.value().mul(motion);
      const stretch = vec2(Math.abs(p.x) * 0.55 - Math.abs(p.y) * 0.22, Math.abs(p.y) * 0.55 - Math.abs(p.x) * 0.22);
      const drawn = shaped || b.held
        ? Rect.fromCenterSize(base.center().add(p.mul(0.5)), size.add(vec2(grow, grow)).add(stretch).max(vec2(4, 4)))
        : base;

      const contentScale = scale * (1 + (Math.max(grow, 0) / Math.max(size.y, 1)) * 0.45);
      const delta = drawn.center().sub(bounds.center());
      const hasMotion = motion > 0 && (
        Math.abs(contentScale - 1) > 0.0005 || Math.abs(delta.x) > 0.05 || Math.abs(delta.y) > 0.05
      );
      if (hasMotion && (b.kind !== 'bloom' || presence > PRESENCE_EPS)) {
        b.styled = true;
        b.element.style.setProperty('--web-glass-scale', contentScale.toFixed(4));
        b.element.style.setProperty('--web-glass-x', `${delta.x.toFixed(2)}px`);
        b.element.style.setProperty('--web-glass-y', `${delta.y.toFixed(2)}px`);
      } else if (b.styled) {
        b.styled = false;
        b.element.style.removeProperty('--web-glass-scale');
        b.element.style.removeProperty('--web-glass-x');
        b.element.style.removeProperty('--web-glass-y');
      }

      if (presence <= PRESENCE_EPS) continue;

      const baseMat = b.kind === 'exit'
        ? EXIT_MATERIAL
        : b.toggle && b.active.value > 0.002
          ? Material.lerp(CHIP_MATERIAL, ACTIVE_CHIP_MATERIAL, Math.min(Math.max(b.active.value, 0), 1))
          : CHIP_MATERIAL;

      const amount = Math.max(b.press.value, 0);
      const hoverBoost = b.kind === 'exit' ? Math.max(0, (scale - 1) / (EXIT_HOVER_SCALE - 1)) * 0.05 : 0;
      const material: Material = amount > 0.001
        ? {
          ...baseMat,
          refraction: baseMat.refraction * (1 + 0.25 * amount),
          shadow: baseMat.shadow * (1 + 0.35 * amount),
        }
        : baseMat;

      const glass = Glass.of(drawn, Corner.CAPSULE, material).withPresence(presence);
      glass.brightness = 0.02 * amount + hoverBoost;
      glass.lightBend = p.x * 0.018;
      if (b.glow.value > 0.003) {
        const k = drawn.width() / Math.max(size.x, 1);
        glass.glow(drawn.center().add(b.glowAt.mul(k)), Math.min(b.glow.value, 1));
      }

      ui.paint.opacity = 1;
      ui.paint.addGlass(glass);
      anyVisible = true;
    }

    if (anyVisible) {
      try {
        renderer.render(null, ui.paint, { ppp });
        if (canvas.style.display !== 'block') canvas.style.display = 'block';
      } catch (error) {
        if (transportLost || transportGl?.isContextLost()) {
          transportLost = true;
          suspend();
        } else {
          failed = true;
          hide();
          logger.warn('[Liquid Lyrics] Fullscreen WebGL2 render failed:', error);
        }
        return;
      }
    } else if (canvas.style.display !== 'none') {
      canvas.style.display = 'none';
    }

    if (anyMoving) raf = requestAnimationFrame(draw);
    else lastFrame = 0;
  }

  const hasSourcePixels = (width: number, height: number): boolean => {
    const data = ctx.getImageData(0, 0, width, height).data;
    const stride = Math.max(4, Math.floor(data.length / 256) * 4);
    for (let i = 3; i < data.length; i += stride) {
      if (data[i] > 0) return true;
    }
    return false;
  };

  const sample = (force = false) => {
    if (
      failed
      || transportLost
      || amllLost
      || reducedTransparency.matches
      || amllCanvas.dataset.ready !== 'true'
      || !amllCanvas.width
      || !amllCanvas.height
    ) {
      return;
    }
    if (isAmllContextLost()) {
      amllLost = true;
      amllNeedsFrame = true;
      suspend();
      return;
    }
    const now = performance.now();
    // AMLL's blurred mesh drifts slowly; 15fps sampling keeps backdrops smooth without 60fps stalls.
    if (!force && renderer && now - lastSampleAt < 66) return;
    if (layoutDirty || !hostBox || !sourceBox) {
      hostBox = container.getBoundingClientRect();
      sourceBox = amllCanvas.getBoundingClientRect();
    }
    if (!hostBox.width || !hostBox.height || !sourceBox.width || !sourceBox.height) return;
    // Quarter-res backdrop uploads ~250KB and scales via GPU blitFramebuffer inside WebGLRenderer.
    const width = Math.max(1, Math.round(hostBox.width * 0.25));
    const height = Math.max(1, Math.round(hostBox.height * 0.25));
    const sx = width / hostBox.width;
    const sy = height / hostBox.height;
    if (backdrop.width !== width) backdrop.width = width;
    if (backdrop.height !== height) backdrop.height = height;
    const dx = (sourceBox.left - hostBox.left) * sx;
    const dy = (sourceBox.top - hostBox.top) * sy;
    const dw = sourceBox.width * sx;
    const dh = sourceBox.height * sy;
    if (amllNeedsFrame) {
      // After AMLL loses its own WebGL context, verify it actually drew a frame before declaring recovery.
      ctx.globalCompositeOperation = 'copy';
      ctx.globalAlpha = 1;
      ctx.filter = 'none';
      ctx.drawImage(amllCanvas, dx, dy, dw, dh);
      if (!hasSourcePixels(width, height)) return;
      amllNeedsFrame = false;
    }
    // Initialize WebGL2 before blurring/capturing so a failed init latches without per-redraw work.
    const gl = ensureRenderer();
    if (!gl) return;
    layoutDirty = false;
    lastSampleAt = now;
    const bgOpacity = Number.parseFloat(getComputedStyle(amllCanvas).opacity);
    const alpha = Number.isFinite(bgOpacity) ? Math.min(Math.max(bgOpacity, 0), 1) : 1;
    if (alpha < 0.995) {
      // Match .ll-background's 0.6s fade-in over #202024 + 16% overlay dimmer so buttons never flash brighter early.
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.filter = 'none';
      ctx.fillStyle = '#202024';
      ctx.fillRect(0, 0, width, height);
      ctx.globalAlpha = alpha;
      ctx.filter = `blur(${(24 * sx).toFixed(2)}px)`;
      ctx.drawImage(amllCanvas, dx, dy, dw, dh);
      ctx.globalAlpha = 1;
      ctx.filter = 'none';
      ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
      ctx.fillRect(0, 0, width, height);
    } else {
      ctx.globalCompositeOperation = 'copy';
      ctx.globalAlpha = 1;
      ctx.filter = `blur(${(24 * sx).toFixed(2)}px) brightness(84%)`;
      ctx.drawImage(amllCanvas, dx, dy, dw, dh);
    }

    try {
      gl.capture(backdrop);
      captured = true;
      activate();
    } catch (error) {
      if (transportLost || transportGl?.isContextLost()) {
        transportLost = true;
        suspend();
      } else if (isAmllContextLost()) {
        amllLost = true;
        amllNeedsFrame = true;
        suspend();
      } else {
        failed = true;
        hide();
        logger.warn('[Liquid Lyrics] Fullscreen backdrop capture failed:', error);
      }
      return;
    }
    scheduleDraw();
    options.onSample?.(backdrop, container);
  };

  // Refresh the backdrop without unpausing AMLL when playback is paused.
  const refresh = () => {
    if (failed || transportLost || amllLost) return;
    layoutDirty = true;
    if (reducedTransparency.matches) {
      hide();
      return;
    }
    if (amllCanvas.dataset.ready !== 'true' || isAmllContextLost()) return;
    if (mesh.paused) {
      try {
        redraw.call(background, mesh.frameTime ?? 0, 0);
        sample(true);
      } catch (error) {
        if (transportLost || transportGl?.isContextLost()) {
          transportLost = true;
          suspend();
        } else if (isAmllContextLost()) {
          amllLost = true;
          amllNeedsFrame = true;
          suspend();
        } else {
          failed = true;
          hide();
          logger.warn('[Liquid Lyrics] Fullscreen glass unavailable:', error);
        }
      }
      return;
    }
    lastSampleAt = -Infinity;
    if (typeof mesh.requestTick === 'function') mesh.requestTick();
    else background.resume();
  };

  const ready = new MutationObserver(() => {
    if (amllCanvas.dataset.ready !== 'true') {
      amllGl = null;
      if (transportLost) suspend();
      else hide();
    } else {
      refresh();
    }
  });
  const resize = new ResizeObserver(refresh);
  const layoutResize = new ResizeObserver(() => scheduleDraw());

  const onTransportContextLost = (event: Event) => {
    event.preventDefault();
    transportLost = true;
    suspend();
  };

  const onTransportContextRestored = () => {
    transportLost = false;
    if (!amllLost) refresh();
  };

  const onAmllContextLost = (event: Event) => {
    event.preventDefault();
    amllLost = true;
    amllNeedsFrame = true;
    suspend();
  };

  const onAmllContextRestored = () => {
    amllLost = false;
    if (!transportLost) refresh();
  };

  function dispose() {
    cancelAnimationFrame(initialFrame);
    initialFrame = 0;
    events.abort();
    buttonObserver.disconnect();
    ready.disconnect();
    resize.disconnect();
    layoutResize.disconnect();
    mesh.onRedraw = redraw;
    hide();
  }

  mesh.onRedraw = (time, delta) => {
    const settled = redraw.call(background, time, delta);
    try {
      sample();
    } catch (error) {
      if (transportLost || transportGl?.isContextLost()) {
        transportLost = true;
        suspend();
      } else if (isAmllContextLost()) {
        amllLost = true;
        amllNeedsFrame = true;
        suspend();
      } else {
        failed = true;
        hide();
        logger.warn('[Liquid Lyrics] Fullscreen glass unavailable:', error);
      }
    }
    return settled;
  };

  amllCanvas.addEventListener('webglcontextlost', onAmllContextLost, { signal });
  amllCanvas.addEventListener('webglcontextrestored', onAmllContextRestored, { signal });
  amllCanvas.addEventListener('transitionend', event => {
    if (event.propertyName === 'opacity') refresh();
  }, { signal });
  canvas.addEventListener('webglcontextlost', onTransportContextLost, { signal });
  canvas.addEventListener('webglcontextrestored', onTransportContextRestored, { signal });
  reducedMotion.addEventListener('change', () => scheduleDraw(), { signal });
  reducedTransparency.addEventListener('change', refresh, { signal });
  ready.observe(amllCanvas, { attributes: true, attributeFilter: ['data-ready'] });
  resize.observe(container);
  for (const parent of new Set(buttons.map(b => b.element.parentElement))) {
    if (parent && parent !== container) layoutResize.observe(parent);
  }
  if (amllCanvas.dataset.ready === 'true') initialFrame = requestAnimationFrame(refresh);
  return dispose;
}
