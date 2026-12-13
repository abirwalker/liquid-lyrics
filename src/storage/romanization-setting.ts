export type RomanizationPosition = 'below' | 'above' | 'replace';

/** How romanization is shown: where it goes, and whether it swaps sizes with the original lyrics. */
export interface RomanizationDisplay {
  position: RomanizationPosition;
  swap: boolean;
}

const ENABLED_KEY = 'liquid-lyrics:romanization';
const AUTO_KEY = 'liquid-lyrics:auto-romanize';
const POSITION_KEY = 'liquid-lyrics:romanization-position';
const SWAP_KEY = 'liquid-lyrics:romanization-swap';
const JP_PROMPT_KEY = 'liquid-lyrics:jp-dict-prompt';
const POSITIONS: readonly string[] = ['below', 'above', 'replace'];

// Stored apart so turning romanization off and on again keeps the other choices.
export function isRomanizationOn(): boolean {
  return localStorage.getItem(ENABLED_KEY) !== 'off';
}

export function setRomanizationOn(on: boolean): void {
  localStorage.setItem(ENABLED_KEY, on ? 'on' : 'off');
}

export function isAutoRomanizeOn(): boolean {
  return localStorage.getItem(AUTO_KEY) !== 'off';
}

export function setAutoRomanizeOn(on: boolean): void {
  localStorage.setItem(AUTO_KEY, on ? 'on' : 'off');
}

export function romanizationPosition(): RomanizationPosition {
  const stored = localStorage.getItem(POSITION_KEY) ?? '';
  return POSITIONS.includes(stored) ? stored as RomanizationPosition : 'below';
}

export function setRomanizationPosition(position: RomanizationPosition): void {
  localStorage.setItem(POSITION_KEY, position);
}

export function isRomanizationSwapped(): boolean {
  return localStorage.getItem(SWAP_KEY) === 'on';
}

export function setRomanizationSwapped(on: boolean): void {
  localStorage.setItem(SWAP_KEY, on ? 'on' : 'off');
}

export function isJapaneseDictPromptDeclined(): boolean {
  return localStorage.getItem(JP_PROMPT_KEY) === 'declined';
}

export function setJapaneseDictPromptDeclined(declined: boolean): void {
  if (declined) localStorage.setItem(JP_PROMPT_KEY, 'declined');
  else localStorage.removeItem(JP_PROMPT_KEY);
}

export function romanizationDisplay(): RomanizationDisplay | null {
  if (!isRomanizationOn()) return null;
  const position = romanizationPosition();
  // Replace leaves no original lyrics to swap with.
  return { position, swap: position !== 'replace' && isRomanizationSwapped() };
}
