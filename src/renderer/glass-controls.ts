import { isLiquidGlassOn, onLiquidGlassChange } from '../storage/experiments';
import { GlassPress } from './glass-press';
import { LiveGlass } from './live-glass';

// Keep the classic controls free of extra filters and pointer listeners.
export function bindGlassControls(surfaces: HTMLElement[], buttons: HTMLButtonElement[] = []) {
  let glass: LiveGlass | undefined;
  let press: GlassPress | undefined;
  function sync(enabled: boolean) {
    if (enabled) {
      glass ??= new LiveGlass(surfaces);
      if (buttons.length) press ??= new GlassPress(buttons);
    } else {
      glass?.dispose();
      press?.dispose();
      glass = undefined;
      press = undefined;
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
  const glass = new LiveGlass([sheet, ...thumbs]);
  const buttons = [...sheet.querySelectorAll<HTMLButtonElement>(
    '.ll-settings-close, .ll-update-close, .ll-settings-action, .ll-update-done',
  )];
  const unbind = bindGlassControls(buttons, buttons);
  return {
    dispose() {
      unbind();
      glass.dispose();
    },
  };
}
