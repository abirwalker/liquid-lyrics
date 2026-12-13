import { formatMegabytes, LINDERA_WASM_BYTES, linderaStore, type JapaneseDictState } from '../lyrics/lindera-store';
import { setJapaneseDictPromptDeclined } from '../storage/romanization-setting';
import { LiveGlass } from './live-glass';
import { mountSheet } from './sheet-host';

export interface JapaneseDictPromptActions {
  /** Called once the dictionary finishes downloading so the current song romanizes immediately. */
  onReady(): void;
}

let current: { close: (decline: boolean) => void } | null = null;

export function isJapaneseDictPromptOpen(): boolean {
  return current !== null;
}

export function closeJapaneseDictPrompt(): void {
  current?.close(false);
}

function closeButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'll-settings-close';
  button.setAttribute('aria-label', 'Close');
  button.innerHTML = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M12 12l8 8M20 12l-8 8"/></svg>';
  return button;
}

export function showJapaneseDictPrompt(actions: JapaneseDictPromptActions): () => void {
  if (current) return () => closeJapaneseDictPrompt();

  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const backdrop = document.createElement('div');
  backdrop.className = 'll-settings-backdrop ll-jp-prompt-backdrop';
  const card = document.createElement('section');
  card.className = 'll-update-notice ll-jp-prompt';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'll-jp-prompt-title');

  const title = document.createElement('h2');
  title.id = 'll-jp-prompt-title';
  title.textContent = 'Download Japanese dictionary?';

  const close = closeButton();

  const detail = document.createElement('p');
  detail.className = 'll-jp-prompt-detail';
  detail.setAttribute('aria-live', 'polite');

  const progressWrap = document.createElement('div');
  progressWrap.className = 'll-progress';
  progressWrap.setAttribute('role', 'progressbar');
  progressWrap.setAttribute('aria-valuemin', '0');
  progressWrap.setAttribute('aria-valuemax', '100');
  progressWrap.hidden = true;
  const progressFill = document.createElement('div');
  progressFill.className = 'll-progress-fill';
  progressWrap.append(progressFill);

  const buttons = document.createElement('div');
  buttons.className = 'll-jp-prompt-actions';

  const secondary = document.createElement('button');
  secondary.type = 'button';
  secondary.className = 'll-settings-action';

  const primary = document.createElement('button');
  primary.type = 'button';
  primary.className = 'll-settings-action ll-settings-action-primary';

  buttons.append(secondary, primary);
  card.append(close, title, detail, progressWrap, buttons);
  backdrop.append(card);

  const glass = new LiveGlass([card]);
  const approxMb = formatMegabytes(LINDERA_WASM_BYTES);
  let lastState: JapaneseDictState = linderaStore.getState();

  function render(state: JapaneseDictState) {
    lastState = state;
    if (state.status === 'ready') {
      actions.onReady();
      dismiss(false);
      return;
    }
    if (state.status === 'downloading') {
      const pct = Math.round((state.progress ?? 0) * 100);
      title.textContent = 'Downloading Japanese dictionary';
      detail.textContent = `${pct}% (${formatMegabytes(state.loadedBytes)} / ${formatMegabytes(state.totalBytes)})`;
      progressWrap.hidden = false;
      progressWrap.setAttribute('aria-valuenow', String(pct));
      progressFill.style.width = `${pct}%`;
      secondary.textContent = 'Cancel';
      primary.textContent = 'Hide';
      return;
    }
    progressWrap.hidden = true;
    progressFill.style.width = '0%';
    if (state.status === 'failed') {
      title.textContent = 'Download failed';
      detail.textContent = 'Could not download the Japanese dictionary. Check your connection and try again, or download it later in Settings.';
      secondary.textContent = 'Not now';
      primary.textContent = 'Retry';
      return;
    }
    title.textContent = 'Download Japanese dictionary?';
    detail.textContent = `Japanese songs without official romanization need an offline dictionary (${approxMb}, saved locally). You can also download or remove it anytime in Settings.`;
    secondary.textContent = 'Not now';
    primary.textContent = `Download (${approxMb})`;
  }

  secondary.addEventListener('click', () => {
    if (lastState.status === 'downloading') {
      linderaStore.cancelDownload();
      return;
    }
    dismiss(true);
  });

  primary.addEventListener('click', () => {
    if (lastState.status === 'downloading') {
      // Keep downloading in the background when the user hides the sheet.
      dismiss(false);
      return;
    }
    setJapaneseDictPromptDeclined(false);
    void linderaStore.download();
  });

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      dismiss(lastState.status !== 'downloading');
      return;
    }
    if (event.key !== 'Tab') return;
    event.stopPropagation();
    const focusable = [...card.querySelectorAll<HTMLElement>('button:not(:disabled)')];
    const index = focusable.indexOf(document.activeElement as HTMLElement);
    if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === focusable.length - 1)) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
    }
  };

  let pressedBackdrop = false;
  backdrop.addEventListener('pointerdown', event => { pressedBackdrop = event.target === backdrop; });
  backdrop.addEventListener('click', event => {
    if (pressedBackdrop && event.target === backdrop) dismiss(lastState.status !== 'downloading');
  });
  close.addEventListener('click', () => dismiss(lastState.status !== 'downloading'));

  let closed = false;
  let unsubscribe = () => {};
  function dismiss(decline: boolean) {
    if (closed) return;
    closed = true;
    if (decline) setJapaneseDictPromptDeclined(true);
    if (current?.close === dismiss) current = null;
    unsubscribe();
    glass.dispose();
    document.removeEventListener('keydown', onKey, true);
    unmount();
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', onKey, true);
  current = { close: dismiss };
  const unmount = mountSheet(backdrop);
  unsubscribe = linderaStore.subscribe(render);
  primary.focus({ preventScroll: true });

  return () => dismiss(false);
}
