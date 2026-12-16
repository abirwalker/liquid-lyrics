import type { LyricsFileOutcome } from './lyrics-file';
import { pickLyricsFile } from './lyrics-file';
import { LiveGlass } from './live-glass';
import { mountSheet } from './sheet-host';

export interface LyricsFileSheetOptions {
  /** The playing song, e.g. "Wake Me Up by Avicii". */
  songLabel: string;
  /** Name of the file this song already uses, if any. */
  currentFile: string | null;
  importFile(file: File): Promise<LyricsFileOutcome | null>;
  importText(text: string): Promise<LyricsFileOutcome | null>;
  remove(): Promise<void>;
}

let current: (() => void) | null = null;

function closeButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'll-settings-close';
  button.setAttribute('aria-label', 'Close');
  button.innerHTML = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M12 12l8 8M20 12l-8 8"/></svg>';
  return button;
}

function textButton(label: string, primary = false): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = primary ? 'll-settings-action ll-settings-action-primary' : 'll-settings-action';
  button.textContent = label;
  return button;
}

export function showLyricsFileSheet(options: LyricsFileSheetOptions): () => void {
  if (current) return current;

  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const backdrop = document.createElement('div');
  backdrop.className = 'll-settings-backdrop ll-jp-prompt-backdrop';
  const card = document.createElement('section');
  card.className = 'll-update-notice ll-lyrics-file';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'll-lyrics-file-title');

  const title = document.createElement('h2');
  title.id = 'll-lyrics-file-title';
  title.textContent = options.currentFile ? 'Replace lyrics' : 'Add lyrics';
  const song = document.createElement('p');
  song.className = 'll-lyrics-file-song';
  song.textContent = `For ${options.songLabel}`;

  const currentRow = document.createElement('div');
  currentRow.className = 'll-lyrics-file-current';
  const currentName = document.createElement('span');
  const remove = textButton('Remove');
  currentRow.append(currentName, remove);
  const showCurrent = (name: string | null) => {
    currentRow.hidden = !name;
    currentName.textContent = name ? `Using ${name}` : '';
  };
  showCurrent(options.currentFile);

  // A button, so the drop area is also the keyboard way in to the file picker.
  const drop = document.createElement('button');
  drop.type = 'button';
  drop.className = 'll-lyrics-drop';
  const dropTitle = document.createElement('strong');
  dropTitle.textContent = 'Drop a lyrics file here';
  const dropHint = document.createElement('span');
  dropHint.textContent = 'or click to choose one';
  const formats = document.createElement('span');
  formats.className = 'll-lyrics-drop-formats';
  formats.textContent = 'TTML, LRC, SRT, WebVTT, YRC, QRC, LYS or text';
  drop.append(dropTitle, dropHint, formats);

  const paste = document.createElement('textarea');
  paste.className = 'll-lyrics-paste';
  paste.placeholder = 'Or paste lyrics here: LRC, TTML or plain text';
  paste.setAttribute('aria-label', 'Paste lyrics');
  paste.spellcheck = false;

  const status = document.createElement('p');
  status.className = 'll-lyrics-file-status';
  status.setAttribute('role', 'status');
  status.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'll-jp-prompt-actions';
  const cancel = textButton('Cancel');
  const usePasted = textButton('Use pasted lyrics', true);
  usePasted.disabled = true;
  actions.append(cancel, usePasted);

  card.append(closeButton(), title, song, currentRow, drop, paste, status, actions);
  backdrop.append(card);
  const glass = new LiveGlass([card]);

  let busy = false;
  const setBusy = (value: boolean) => {
    busy = value;
    for (const button of [drop, remove, cancel]) button.disabled = value;
    usePasted.disabled = value || !paste.value.trim();
    paste.disabled = value;
  };
  const showError = (message: string | null) => {
    status.hidden = !message;
    status.textContent = message ?? '';
  };

  async function run(step: () => Promise<LyricsFileOutcome | null>) {
    if (busy) return;
    setBusy(true);
    showError(null);
    try {
      const outcome = await step();
      if (outcome?.ok) {
        dismiss();
        return;
      }
      if (outcome) showError(outcome.message);
    } finally {
      if (!closed) setBusy(false);
    }
  }

  drop.addEventListener('click', () => void run(async () => {
    const file = await pickLyricsFile();
    return file ? options.importFile(file) : null;
  }));
  paste.addEventListener('input', () => {
    usePasted.disabled = busy || !paste.value.trim();
  });
  usePasted.addEventListener('click', () => void run(() => options.importText(paste.value)));
  remove.addEventListener('click', () => void run(async () => {
    await options.remove();
    showCurrent(null);
    title.textContent = 'Add lyrics';
    drop.focus({ preventScroll: true });
    return null;
  }));

  // The whole sheet takes the drop, so a file let go a little outside the dashed area still counts.
  let dragDepth = 0;
  const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
  backdrop.addEventListener('dragenter', event => {
    if (!hasFiles(event)) return;
    dragDepth++;
    drop.classList.add('ll-lyrics-drop-active');
  });
  backdrop.addEventListener('dragleave', event => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) drop.classList.remove('ll-lyrics-drop-active');
  });
  backdrop.addEventListener('dragover', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  backdrop.addEventListener('drop', event => {
    // In full screen the sheet sits inside the lyrics overlay, whose own drop handler would import it twice.
    event.stopPropagation();
    event.preventDefault();
    dragDepth = 0;
    drop.classList.remove('ll-lyrics-drop-active');
    const file = event.dataTransfer?.files[0];
    if (file) void run(() => options.importFile(file));
  });

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      if (!busy) dismiss();
      return;
    }
    if (event.key !== 'Tab') return;
    event.stopPropagation();
    const focusable = [...card.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled)')]
      .filter(element => element.getClientRects().length);
    const index = focusable.indexOf(document.activeElement as HTMLElement);
    if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === focusable.length - 1)) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
    }
  };

  let pressedBackdrop = false;
  backdrop.addEventListener('pointerdown', event => { pressedBackdrop = event.target === backdrop; });
  backdrop.addEventListener('click', event => {
    if (pressedBackdrop && event.target === backdrop && !busy) dismiss();
  });
  card.querySelector('.ll-settings-close')!.addEventListener('click', () => { if (!busy) dismiss(); });
  cancel.addEventListener('click', () => dismiss());

  let closed = false;
  function dismiss() {
    if (closed) return;
    closed = true;
    if (current === dismiss) current = null;
    glass.dispose();
    document.removeEventListener('keydown', onKey, true);
    unmount();
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', onKey, true);
  current = dismiss;
  const unmount = mountSheet(backdrop);
  drop.focus({ preventScroll: true });
  return dismiss;
}
