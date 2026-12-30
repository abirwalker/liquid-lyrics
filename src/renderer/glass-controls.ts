import { isLiquidGlassOn, onLiquidGlassChange } from '../storage/experiments';
import { GlassPress } from './glass-press';
import { LiveGlass } from './live-glass';

// Keep the classic controls free of extra filters and pointer listeners.
export function bindGlassControls(surfaces: HTMLElement[]) {
  let glass: LiveGlass | undefined;
  function sync(enabled: boolean) {
    if (enabled) {
      glass ??= new LiveGlass(surfaces);
    } else {
      glass?.dispose();
      glass = undefined;
    }
  }
  sync(isLiquidGlassOn());
  const unsubscribe = onLiquidGlassChange(sync);
  return () => {
    unsubscribe();
    sync(false);
  };
}

export function sheetGlass(sheet: HTMLElement, thumbs: HTMLElement[] = []) {
  const buttons = [...sheet.querySelectorAll<HTMLButtonElement>(
    '.ll-settings-close, .ll-update-close, .ll-settings-action, .ll-update-done',
  )];
  // Share one read/write pass so button measurements don't flush the sheet's lighting changes.
  let glass: LiveGlass;
  let press: GlassPress | undefined;
  function sync(enabled: boolean) {
    glass?.dispose();
    press?.dispose();
    press = enabled ? new GlassPress(buttons) : undefined;
    glass = new LiveGlass([sheet, ...thumbs], enabled ? buttons : []);
  }
  const unsubscribe = onLiquidGlassChange(sync);
  sync(isLiquidGlassOn());
  return {
    dispose() {
      unsubscribe();
      press?.dispose();
      glass.dispose();
    },
  };
}
