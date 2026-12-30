const LIQUID_GLASS_KEY = 'liquid-lyrics:liquid-glass';
const LIQUID_GLASS_CLASS = 'll-liquid-glass';
// Opt-in for now; flip to true in a future build to make the new Liquid Glass the default.
const DEFAULT_LIQUID_GLASS = false;

const listeners = new Set<(on: boolean) => void>();

export function isLiquidGlassOn(): boolean {
  const stored = localStorage.getItem(LIQUID_GLASS_KEY);
  if (stored === 'on') return true;
  if (stored === 'off') return false;
  return DEFAULT_LIQUID_GLASS;
}

export function setLiquidGlassOn(on: boolean): void {
  localStorage.setItem(LIQUID_GLASS_KEY, on ? 'on' : 'off');
  applyLiquidGlass();
  for (const listener of [...listeners]) listener(on);
}

/** Applies the Liquid Glass root class and returns an undo function. */
export function applyLiquidGlass(): () => void {
  document.documentElement.classList.toggle(LIQUID_GLASS_CLASS, isLiquidGlassOn());
  return () => document.documentElement.classList.remove(LIQUID_GLASS_CLASS);
}

export function onLiquidGlassChange(listener: (on: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
