import { defaultCache } from '../storage/cache';
import { clearMarkedInstrumental, countMarkedInstrumental, isMarkedInstrumental } from '../storage/instrumental-marks';
import { lyricsFiles } from '../storage/lyrics-files';
import { enableLLDebug, isDebugLogging } from '../utils/logger';
import { formatMegabytes, LINDERA_WASM_BYTES, linderaStore, type JapaneseDictState } from '../lyrics/lindera-store';
import {
  isAutoRomanizeOn, isRomanizationOn, isRomanizationSwapped, romanizationPosition,
  setAutoRomanizeOn, setJapaneseDictPromptDeclined, setRomanizationOn, setRomanizationPosition, setRomanizationSwapped,
} from '../storage/romanization-setting';
import { isLiquidGlassOn, onLiquidGlassChange, setLiquidGlassOn } from '../storage/experiments';
import { GlassMorph, originOf, type Origin } from './glass-morph';
import { GlassSegmented } from './glass-segmented';
import { GlassSwitch } from './glass-switch';
import { LiveGlass } from './live-glass';
import { mountSheet } from './sheet-host';

const CHANGELOG_URL = 'https://github.com/abirwalker/liquid-lyrics/blob/master/Extension/CHANGELOG.md';
const ISSUES_URL = 'https://github.com/abirwalker/liquid-lyrics/issues';
// Long enough to read "Click again", short enough that a stray later click can't confirm.
const CONFIRM_MS = 4000;

// Shared by the profile menu and the full-screen track menu; xmlns lets the profile menu parse it as XML.
export const SETTINGS_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M1.5 4.5h6.2M12.3 4.5h2.2M1.5 11.5h2.2M8.3 11.5h6.2"/><circle cx="10" cy="4.5" r="2"/><circle cx="6" cy="11.5" r="2"/></g></svg>';

export interface SettingsActions {
  version: string;
  /** Fetches the playing song's lyrics again, once its saved copy or mark is gone. */
  reloadLyrics(): void;
  /** Shows the update notes, growing out of `from` when given. */
  showWhatsNew(from?: Origin): void;
  /** Shows the current lyrics again with the new romanization setting. */
  applyRomanization(): void;
  /** Clears in-memory auto-romanization when the local Japanese dictionary is removed. */
  onJapaneseDictRemoved?(): void;
  /** Asks for a lyrics file for the playing song; resolves to what happened, or null if none was picked. */
  addLyricsFile(): Promise<{ ok: boolean; message: string } | null>;
}

let current: { sheet: HTMLElement; close: () => void } | null = null;
// A sheet still shrinking away after it closed. Opening another ends it at once, so only one is on screen.
let closing: GlassMorph | null = null;

function playingSpotifyId(): string | undefined {
  const uri = globalThis.Spicetify?.Player.data?.item?.uri;
  return uri?.startsWith('spotify:track:') ? uri.split(':')[2] : undefined;
}

function actionButton(text: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'll-settings-action';
  button.textContent = text;
  return button;
}

let rowCount = 0;
function settingRow(label: string, detail: string, control: HTMLElement) {
  const id = `ll-settings-row-${++rowCount}`;
  const row = document.createElement('div');
  row.className = 'll-settings-row';
  const text = document.createElement('div');
  text.className = 'll-settings-text';
  const name = document.createElement('span');
  name.className = 'll-settings-label';
  name.id = `${id}-label`;
  name.textContent = label;
  const note = document.createElement('span');
  note.className = 'll-settings-detail';
  note.id = `${id}-detail`;
  note.textContent = detail;
  // Results such as "Cleared" are written here, so screen readers hear them.
  note.setAttribute('aria-live', 'polite');
  text.append(name, note);
  // A button names itself and its row ("Clear, Saved lyrics"), and follows its text as it changes.
  control.id = `${id}-control`;
  // A switch or a button group is named by its row alone; a button also by its own text.
  control.setAttribute('aria-labelledby', ['switch', 'group'].includes(control.getAttribute('role') ?? '')
    ? name.id : `${control.id} ${name.id}`);
  control.setAttribute('aria-describedby', note.id);
  row.append(text, control);
  return { row, note };
}

function group(title: string, ...rows: HTMLElement[]): HTMLElement {
  const section = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = title;
  section.append(heading, ...rows);
  return section;
}

function savedLyricsRow(actions: SettingsActions): HTMLElement {
  const clear = actionButton('Clear');
  const { row, note } = settingRow('Saved lyrics',
    'Lyrics are kept for 30 days so songs open instantly. Clear them if a song shows old or wrong lyrics.', clear);
  clear.addEventListener('click', async () => {
    clear.disabled = true;
    await defaultCache.clear();
    actions.reloadLyrics();
    clear.textContent = 'Cleared';
    note.textContent = 'Saved lyrics cleared. The playing song is loading fresh lyrics.';
  });
  return row;
}

function instrumentalRow(actions: SettingsActions): HTMLElement {
  const describe = (count: number) => count === 0
    ? 'No songs marked. Songs with no lyrics can be marked from the full-screen "…" menu.'
    : `${count} ${count === 1 ? 'song is' : 'songs are'} marked, so their lyrics aren't searched for.`;
  const count = countMarkedInstrumental();
  const unmark = actionButton('Unmark all');
  unmark.disabled = count === 0;
  const { row, note } = settingRow('Instrumental songs', describe(count), unmark);
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    clearTimeout(confirmTimer);
    delete unmark.dataset.confirm;
    unmark.textContent = 'Unmark all';
  };
  // Marks are the user's own work and can't be restored, so clearing them takes a second click.
  unmark.addEventListener('click', () => {
    if (unmark.dataset.confirm === undefined) {
      unmark.dataset.confirm = '';
      unmark.textContent = 'Click again';
      confirmTimer = setTimeout(reset, CONFIRM_MS);
      return;
    }
    reset();
    const playingWasMarked = isMarkedInstrumental(playingSpotifyId());
    clearMarkedInstrumental();
    if (playingWasMarked) actions.reloadLyrics();
    unmark.disabled = true;
    note.textContent = describe(0);
  });
  unmark.addEventListener('blur', reset);
  return row;
}

// One row for the playing song's file and one for all of them; each refreshes the other.
function lyricsFileRows(actions: SettingsActions): HTMLElement[] {
  const add = actionButton('Add file');
  const song = settingRow('Lyrics file for this song', '', add);
  const remove = actionButton('Remove all');
  const all = settingRow('Your lyrics files', '', remove);
  const intro = 'Use your own TTML, LRC, SRT, WebVTT, YRC, QRC, LYS or text file for the playing song. ' +
    'You can also drop a file on the lyrics.';
  const describe = (count: number) => count === 0
    ? 'No songs use a lyrics file of yours.'
    : `${count} ${count === 1 ? 'song uses' : 'songs use'} a lyrics file of yours instead of searching.`;
  let spotifyId = playingSpotifyId();
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  const initialCount = lyricsFiles.count();
  const initialHasFile = lyricsFiles.has(spotifyId);
  add.textContent = initialHasFile ? 'Remove' : 'Add file';
  add.disabled = !spotifyId;
  song.note.textContent = !spotifyId ? 'Play a song to add a lyrics file for it.'
    : initialHasFile ? 'Using your lyrics file. Remove it to go back to the lyrics Liquid Lyrics finds.' : intro;
  remove.disabled = initialCount === 0;
  all.note.textContent = describe(initialCount);

  async function show(message?: string) {
    spotifyId = playingSpotifyId();
    const entry = await lyricsFiles.get(spotifyId);
    add.textContent = entry ? 'Remove' : 'Add file';
    add.disabled = !spotifyId;
    song.note.textContent = message ?? (!spotifyId ? 'Play a song to add a lyrics file for it.'
      : entry ? `Using ${entry.name}. Remove it to go back to the lyrics Liquid Lyrics finds.` : intro);
    const count = lyricsFiles.count();
    remove.disabled = count === 0;
    all.note.textContent = describe(count);
  }
  add.addEventListener('click', async () => {
    add.disabled = true;
    if (spotifyId && lyricsFiles.has(spotifyId)) {
      await lyricsFiles.remove(spotifyId);
      actions.reloadLyrics();
      await show('Removed. The playing song is loading its lyrics again.');
      return;
    }
    const outcome = await actions.addLyricsFile();
    await show(outcome?.message);
  });

  const reset = () => {
    clearTimeout(confirmTimer);
    delete remove.dataset.confirm;
    remove.textContent = 'Remove all';
  };
  // Like instrumental marks, the files are the user's own and can't be restored, so this takes a second click.
  remove.addEventListener('click', async () => {
    if (remove.dataset.confirm === undefined) {
      remove.dataset.confirm = '';
      remove.textContent = 'Click again';
      confirmTimer = setTimeout(reset, CONFIRM_MS);
      return;
    }
    reset();
    const playingHadFile = lyricsFiles.has(playingSpotifyId());
    remove.disabled = true;
    await lyricsFiles.clear();
    if (playingHadFile) actions.reloadLyrics();
    await show();
  });
  remove.addEventListener('blur', reset);
  void show();
  return [song.row, all.row];
}

interface GlassControl {
  setEnabled(on: boolean): void;
  dispose(): void;
}

type RegisterGlass = (control: GlassControl, thumb: HTMLElement) => void;

function switchControl(isOn: () => boolean, setOn: (on: boolean) => void, registerGlass: RegisterGlass): HTMLButtonElement {
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'll-settings-switch';
  toggle.setAttribute('role', 'switch');
  const knob = new GlassSwitch(toggle, isLiquidGlassOn());
  registerGlass(knob, knob.element);
  const show = () => {
    toggle.setAttribute('aria-checked', String(isOn()));
    knob.set(isOn());
  };
  show();
  toggle.addEventListener('click', () => {
    setOn(!isOn());
    show();
  });
  return toggle;
}

function romanizationRows(actions: SettingsActions, onCleanup: (fn: () => void) => void, registerGlass: RegisterGlass): HTMLElement[] {
  const positions = document.createElement('div');
  positions.className = 'll-settings-segmented';
  positions.setAttribute('role', 'group');
  const options = ([['below', 'Below'], ['above', 'Above'], ['replace', 'Replace']] as const).map(([position, text]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', () => {
      if (position === romanizationPosition()) return;
      setRomanizationPosition(position);
      sync();
      actions.applyRomanization();
    });
    return { position, button };
  });
  positions.append(...options.map(option => option.button));
  const pill = new GlassSegmented(positions, options.map(option => option.button), isLiquidGlassOn());
  registerGlass(pill, pill.lens);
  const swap = switchControl(isRomanizationSwapped, on => {
    setRomanizationSwapped(on);
    actions.applyRomanization();
  }, registerGlass);
  const auto = switchControl(isAutoRomanizeOn, on => {
    setAutoRomanizeOn(on);
    sync();
    actions.applyRomanization();
  }, registerGlass);
  const toggle = switchControl(isRomanizationOn, on => {
    setRomanizationOn(on);
    sync();
    actions.applyRomanization();
  }, registerGlass);
  const show = settingRow('Show romanization',
    'Show non-Latin lyrics in English letters so you can sing along.', toggle);
  const autoRow = settingRow('Liquid Lyrics romanizer',
    'Generates romanization for songs without an official one. May be less accurate than official sources, especially for harder languages like Japanese. Better than nothing, right? ;]', auto);
  autoRow.row.classList.add('ll-settings-subrow');

  const jpAction = actionButton('Download');
  const jpRow = settingRow('Japanese dictionary', '', jpAction);
  jpRow.row.classList.add('ll-settings-subrow');
  const jpProgress = document.createElement('div');
  jpProgress.className = 'll-progress ll-settings-progress';
  jpProgress.setAttribute('role', 'progressbar');
  jpProgress.setAttribute('aria-valuemin', '0');
  jpProgress.setAttribute('aria-valuemax', '100');
  jpProgress.hidden = true;
  const jpProgressFill = document.createElement('div');
  jpProgressFill.className = 'll-progress-fill';
  jpProgress.append(jpProgressFill);
  jpRow.row.querySelector('.ll-settings-text')?.append(jpProgress);

  const approxMb = formatMegabytes(LINDERA_WASM_BYTES);
  let jpState: JapaneseDictState = linderaStore.getState();
  let justRemoved = false;

  jpAction.addEventListener('click', async () => {
    if (jpState.status === 'downloading') {
      linderaStore.cancelDownload();
      return;
    }
    if (jpState.status === 'ready') {
      jpAction.disabled = true;
      justRemoved = true;
      await linderaStore.remove();
      actions.onJapaneseDictRemoved?.();
      return;
    }
    justRemoved = false;
    setJapaneseDictPromptDeclined(false);
    const ok = await linderaStore.download();
    if (ok) actions.applyRomanization();
  });

  function renderJpDict(state: JapaneseDictState) {
    jpState = state;
    if (state.status === 'unknown') {
      jpAction.textContent = 'Checking…';
      jpAction.disabled = true;
      jpProgress.hidden = true;
      jpRow.note.textContent = `Checking local Japanese dictionary (${approxMb})…`;
    } else if (state.status === 'downloading') {
      const pct = Math.round((state.progress ?? 0) * 100);
      jpAction.textContent = 'Cancel';
      jpAction.disabled = false;
      jpProgress.hidden = false;
      jpProgress.setAttribute('aria-valuenow', String(pct));
      jpProgressFill.style.width = `${pct}%`;
      jpRow.note.textContent = `Downloading… ${pct}% (${formatMegabytes(state.loadedBytes)} / ${formatMegabytes(state.totalBytes)})`;
    } else if (state.status === 'ready') {
      justRemoved = false;
      jpAction.textContent = 'Remove';
      jpAction.disabled = false;
      jpProgress.hidden = true;
      jpProgressFill.style.width = '100%';
      jpRow.note.textContent = `Downloaded (${formatMegabytes(state.sizeBytes ?? LINDERA_WASM_BYTES)}). Saved locally for Japanese lyrics.`;
    } else if (state.status === 'failed') {
      jpAction.textContent = 'Retry';
      jpAction.disabled = false;
      jpProgress.hidden = true;
      jpProgressFill.style.width = '0%';
      jpRow.note.textContent = 'Download failed. Check your connection and try again.';
    } else {
      jpAction.textContent = 'Download';
      jpAction.disabled = false;
      jpProgress.hidden = true;
      jpProgressFill.style.width = '0%';
      jpRow.note.textContent = justRemoved
        ? `Removed. You can download it again anytime (${approxMb}).`
        : `Offline dictionary for Japanese songs without official romanization (${approxMb}, saved locally).`;
    }
    sync();
  }

  const place = settingRow('Position', 'Where the romanization goes: under or over each word, or in place of the original lyrics.', positions);
  const main = settingRow('Romanization as main lyrics', '', swap);
  main.row.classList.add('ll-settings-subrow');
  // Only the choices that apply are shown: Position needs romanization on, and swapping needs original lyrics.
  function sync() {
    const position = romanizationPosition();
    for (const option of options) option.button.setAttribute('aria-pressed', String(position === option.position));
    pill.select(options.findIndex(option => option.position === position));
    const romOn = isRomanizationOn();
    autoRow.row.hidden = !romOn;
    // Keep the Japanese dictionary row visible if already downloaded or downloading so it can always be removed/cancelled.
    const hasLocalDict = jpState.status === 'ready' || jpState.status === 'downloading';
    jpRow.row.hidden = !(romOn && isAutoRomanizeOn()) && !hasLocalDict;
    place.row.hidden = !romOn;
    main.row.hidden = place.row.hidden || position === 'replace';
    main.note.textContent = `The romanization shows full size, with the original lyrics small ${position === 'above' ? 'over' : 'under'} each word.`;
  }
  onCleanup(linderaStore.subscribe(renderJpDict));
  void linderaStore.refreshStatus();
  sync();
  return [show.row, autoRow.row, jpRow.row, place.row, main.row];
}

function liquidGlassRow(registerGlass: RegisterGlass): HTMLElement {
  return settingRow('Liquid Glass',
    'WebGL2 glass buttons, lifting slider lenses, clear glass menus, and pop-out sheets. Turn off for the classic look.',
    switchControl(isLiquidGlassOn, setLiquidGlassOn, registerGlass)).row;
}

function debugRow(registerGlass: RegisterGlass): HTMLElement {
  const toggle = switchControl(isDebugLogging, enableLLDebug, registerGlass);
  return settingRow('Debug logging',
    "Writes details to Spotify's DevTools console. Turn it on when reporting a problem.", toggle).row;
}

function closeButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'll-settings-close';
  button.setAttribute('aria-label', 'Close settings');
  button.innerHTML = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M12 12l8 8M20 12l-8 8"/></svg>';
  return button;
}

function link(text: string, href: string): HTMLAnchorElement {
  return Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener noreferrer', textContent: text });
}

export function closeSettings(): void {
  current?.close();
}

export function isSettingsOpen(): boolean {
  return current !== null;
}

/**
 * Opens the settings sheet, or focuses it when it is already open. It grows out of `from` when given (the
 * track menu it replaces), otherwise out of the focused control.
 */
export function openSettings(actions: SettingsActions, from?: Origin): void {
  if (current) {
    current.sheet.querySelector<HTMLElement>('.ll-settings-close')?.focus({ preventScroll: true });
    return;
  }
  closing?.finish();
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const backdrop = document.createElement('div');
  backdrop.className = 'll-settings-backdrop';
  const sheet = document.createElement('section');
  sheet.className = 'll-settings';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-labelledby', 'll-settings-title');

  const title = document.createElement('h2');
  title.id = 'll-settings-title';
  title.textContent = 'Settings';
  const close = closeButton();

  const whatsNew = actionButton('Show');
  // The notes grow out of the Show button, so Settings leaves without shrinking into its own control.
  whatsNew.addEventListener('click', () => {
    const from = originOf(whatsNew);
    dismiss(false);
    actions.showWhatsNew(from);
  });
  const cleanups: Array<() => void> = [];
  const glassControls: GlassControl[] = [];
  const glassThumbs: HTMLElement[] = [];
  const registerGlass: RegisterGlass = (control, thumb) => {
    glassControls.push(control);
    glassThumbs.push(thumb);
  };
  const body = document.createElement('div');
  body.className = 'll-settings-body';
  body.append(
    group('Lyrics', savedLyricsRow(actions), instrumentalRow(actions), ...lyricsFileRows(actions)),
    group('Romanization', ...romanizationRows(actions, fn => cleanups.push(fn), registerGlass)),
    group('Experimental', liquidGlassRow(registerGlass)),
    group('About',
      settingRow("What's new", `Changes in version ${actions.version}`, whatsNew).row,
      debugRow(registerGlass)),
  );

  const footer = document.createElement('div');
  footer.className = 'll-settings-footer';
  const version = document.createElement('span');
  version.textContent = `Liquid Lyrics ${actions.version}`;
  const links = document.createElement('div');
  links.append(link('Changelog', CHANGELOG_URL), link('Report a problem', ISSUES_URL));
  footer.append(version, links);

  sheet.append(title, close, body, footer);
  backdrop.append(sheet);
  // Subscribe before LiveGlass so newly enabled switch/segmented thumbs attach before LiveGlass refreshes.
  cleanups.push(onLiquidGlassChange(on => {
    for (const control of glassControls) control.setEnabled(on);
  }));
  cleanups.push(() => {
    for (const control of glassControls) control.dispose();
  });
  const glass = new LiveGlass([sheet, ...glassThumbs]);
  const morph = new GlassMorph(sheet);

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      // Spotify, or the full-screen view underneath, would otherwise act on the same Escape.
      event.stopPropagation();
      event.preventDefault();
      dismiss();
      return;
    }
    if (event.key !== 'Tab') return;
    // Keeps focus in the sheet; also stops the full-screen view's own Tab loop pulling it back there.
    event.stopPropagation();
    const focusable = [...sheet.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]')];
    const index = focusable.indexOf(document.activeElement as HTMLElement);
    if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === focusable.length - 1)) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
    }
  };
  // Only a press that also started on the backdrop closes it, so a text selection dragged out doesn't.
  let pressedBackdrop = false;
  backdrop.addEventListener('pointerdown', event => { pressedBackdrop = event.target === backdrop; });
  backdrop.addEventListener('click', event => {
    if (pressedBackdrop && event.target === backdrop) dismiss();
  });
  close.addEventListener('click', () => dismiss());

  // `shrink` is false when the sheet hands over to a panel that grows out of it.
  function dismiss(shrink = true) {
    if (current?.sheet !== sheet) return;
    current = null;
    for (const stop of cleanups.splice(0)) stop();
    document.removeEventListener('keydown', onKey, true);
    if (isLiquidGlassOn() && shrink) {
      sheet.inert = true;
      backdrop.classList.add('ll-settings-closing');
      closing = morph;
      morph.close(controlOrigin(returnFocus), () => {
        if (closing === morph) closing = null;
        glass.dispose();
        unmount();
      });
    } else {
      morph.dispose();
      glass.dispose();
      unmount();
    }
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', onKey, true);
  current = { sheet, close: dismiss };
  const unmount = mountSheet(backdrop);
  // Grows out of what opened it: the track menu passes itself, and other controls have focus.
  if (isLiquidGlassOn()) {
    sheet.classList.add('ll-grows');
    morph.open(from ?? controlOrigin(returnFocus));
  }
  close.focus({ preventScroll: true });
}

function controlOrigin(control: HTMLElement | null): Origin | null {
  return control?.isConnected && control !== document.body ? originOf(control) : null;
}
