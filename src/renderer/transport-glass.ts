import { Color, Material } from '@abirwalker/web-glass';
import { createGlassLayer } from '@abirwalker/web-glass/dom';
import type { MeshGradientRenderer } from '@applemusic-like-lyrics/core';
import { logger } from '../utils/logger';

// Subtle crystalline dark-backdrop Liquid Glass matching Apple Music's circular utility chips
// without oversaturating colorful AMLL gradients into bright orbs.
const TRANSPORT_MATERIAL: Material = {
  ...Material.CLEAR,
  refraction: 18,
  depth: 14,
  outerRefraction: 3,
  outerDepth: 3.5,
  dispersion: 0.14,
  blur: 3,
  lightRange: [0.05, 0.7],
  saturation: 0.96,
  rim: 0.48,
  rimWidth: 0.85,
  rimBase: 0.22,
  darkEdge: 0.18,
  lightSpill: 0.08,
  innerGlow: 0.04,
  innerShadow: 0.06,
  shadow: 0.16,
  shadowRadius: 14,
  shadowY: 5,
  tint: Color.white(0.1),
  tintFollow: 0.35,
};

export function transportGlass(container: HTMLElement, background: MeshGradientRenderer) {
  const canvas = background.getElement();
  // AMLL 0.7.2 discards its WebGL buffer after compositing. Sample only this renderer,
  // immediately after its draw, without preserving full-size frames during normal playback.
  const mesh = background as unknown as {
    onRedraw(time: number, delta: number): boolean;
    paused?: boolean;
    frameTime?: number;
    requestTick?: () => void;
  };
  const redraw = mesh.onRedraw;
  if (!(canvas instanceof HTMLCanvasElement) || typeof redraw !== 'function') return;

  const backdrop = document.createElement('canvas');
  const ctx = backdrop.getContext('2d');
  if (!ctx) return;
  // Primary prev/play/next stay bare white glyphs at rest (blooming on hover/press like Apple Music);
  // utility shuffle/repeat chips wear permanent circular WebGL2 Liquid Glass shells.
  const buttons = container.querySelectorAll<HTMLButtonElement>('.ll-fullscreen-secondary');
  let layer: ReturnType<typeof createGlassLayer> | undefined;
  let initialFrame = 0;

  function hide() {
    layer?.destroy();
    layer = undefined;
  }

  const sample = () => {
    if (canvas.dataset.ready !== 'true' || !canvas.width || !canvas.height) return;
    const box = container.getBoundingClientRect();
    const source = canvas.getBoundingClientRect();
    if (!box.width || !box.height || !source.width || !source.height) return;
    // Match the oversized, blurred mesh and the overlay's 16% dimmer using exact axis scales
    // so fractional dimensions never drift between the refracted slice and the live background.
    const width = Math.max(1, Math.round(box.width * 0.5));
    const height = Math.max(1, Math.round(box.height * 0.5));
    const sx = width / box.width;
    const sy = height / box.height;
    if (backdrop.width !== width) backdrop.width = width;
    if (backdrop.height !== height) backdrop.height = height;
    ctx.globalCompositeOperation = 'copy';
    ctx.filter = `blur(${(24 * sx).toFixed(2)}px) brightness(84%)`;
    ctx.drawImage(canvas, (source.left - box.left) * sx, (source.top - box.top) * sy, source.width * sx, source.height * sy);
    if (layer) {
      layer.invalidate();
      return;
    }
    // Spotify exposes WebGPU even on installations where the device cannot start.
    layer = createGlassLayer({ container, backdrop, backend: 'webgl2' });
    for (const button of buttons) layer.attach(button, { material: TRANSPORT_MATERIAL, interactive: true });
  };

  // Refresh the backdrop slice without unpausing AMLL when playback is paused.
  const refresh = () => {
    if (canvas.dataset.ready !== 'true') return;
    if (mesh.paused) {
      try {
        redraw.call(background, mesh.frameTime ?? 0, 0);
        sample();
      } catch (error) {
        dispose();
        logger.warn('[Liquid Lyrics] Transport glass unavailable:', error);
      }
      return;
    }
    if (typeof mesh.requestTick === 'function') mesh.requestTick();
    else background.resume();
  };

  const ready = new MutationObserver(() => {
    if (canvas.dataset.ready !== 'true') hide();
    else refresh();
  });
  const resize = new ResizeObserver(refresh);
  function dispose() {
    cancelAnimationFrame(initialFrame);
    initialFrame = 0;
    ready.disconnect();
    resize.disconnect();
    canvas.removeEventListener('webglcontextlost', hide);
    mesh.onRedraw = redraw;
    hide();
  }
  mesh.onRedraw = (time, delta) => {
    const settled = redraw.call(background, time, delta);
    try {
      sample();
    } catch (error) {
      dispose();
      logger.warn('[Liquid Lyrics] Transport glass unavailable:', error);
    }
    return settled;
  };
  canvas.addEventListener('webglcontextlost', hide);
  ready.observe(canvas, { attributes: true, attributeFilter: ['data-ready'] });
  resize.observe(container);
  if (canvas.dataset.ready === 'true') initialFrame = requestAnimationFrame(refresh);
  return dispose;
}
