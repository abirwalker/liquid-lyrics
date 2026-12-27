const GLASS_POPUPS_KEY = 'liquid-lyrics:glass-popups';

// Off unless turned on under Settings, Experimental: the pop-out still needs refining.
export function isGlassPopupsOn(): boolean {
  return localStorage.getItem(GLASS_POPUPS_KEY) === 'on';
}

export function setGlassPopupsOn(on: boolean): void {
  localStorage.setItem(GLASS_POPUPS_KEY, on ? 'on' : 'off');
}

const CLEAR_GLASS_KEY = 'liquid-lyrics:clear-glass';
const CLEAR_GLASS_CLASS = 'll-clear-glass';

// Off unless turned on under Settings, Experimental: menus keep their grey glass by default.
export function isClearGlassOn(): boolean {
  return localStorage.getItem(CLEAR_GLASS_KEY) === 'on';
}

export function setClearGlassOn(on: boolean): void {
  localStorage.setItem(CLEAR_GLASS_KEY, on ? 'on' : 'off');
  applyClearGlass();
}

/** Shows the menus, Settings and the update card in clear glass while the experiment is on. Returns the undo. */
export function applyClearGlass(): () => void {
  document.documentElement.classList.toggle(CLEAR_GLASS_CLASS, isClearGlassOn());
  return () => document.documentElement.classList.remove(CLEAR_GLASS_CLASS);
}
