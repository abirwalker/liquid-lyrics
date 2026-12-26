import type { ImportTarget } from '../lyrics/import-targets';
import { lyricsFiles } from '../storage/lyrics-files';
import { importPastedLyrics, pickLyricsFiles } from './lyrics-file';
import { previewFiles } from './lyrics-file-preview';
import { LiveGlass } from './live-glass';
import { mountSheet } from './sheet-host';

export interface LyricsFileSheetOptions {
  target: ImportTarget;
  choices: ImportTarget[];
  files: File[];
  saved(ids: string[]): void;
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
  const { target } = options;
  title.textContent = 'Add lyrics';
  const song = document.createElement('div');
  song.className = 'll-lyrics-file-song';
  const artwork = target.imageUri?.replace(/^spotify:image:/, 'https://i.scdn.co/image/');
  if (artwork && /^https:\/\/i\.scdn\.co\/image\/[\da-z]+$/i.test(artwork)) {
    const cover = document.createElement('img');
    cover.alt = '';
    cover.onerror = () => cover.remove();
    cover.src = artwork;
    song.append(cover);
  }
  const details = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = target.song;
  const artist = document.createElement('span');
  artist.textContent = [target.artist, target.album].filter(Boolean).join(' · ');
  details.append(name, artist);
  song.append(details);
  song.id = 'll-import-target';
  card.setAttribute('aria-describedby', song.id);

  const currentRow = document.createElement('div');
  currentRow.className = 'll-lyrics-file-current';
  const currentName = document.createElement('span');
  const remove = textButton('Remove');
  currentRow.append(currentName, remove);
  const showCurrent = (name: string | null) => {
    currentRow.hidden = !name;
    currentName.textContent = name ? `Using ${name}` : '';
  };
  showCurrent(null);

  const drop = document.createElement('button');
  drop.type = 'button';
  drop.className = 'll-lyrics-drop';
  const dropTitle = document.createElement('strong');
  dropTitle.textContent = 'Drop lyrics files here';
  const dropHint = document.createElement('span');
  const browse = textButton('Browse files (leaves fullscreen)');
  browse.classList.add('ll-import-browse');
  const formats = document.createElement('span');
  formats.className = 'll-lyrics-drop-formats';
  formats.textContent = 'TTML, LRC, SRT, WebVTT, YRC, QRC, LYS or text';
  drop.append(dropTitle, dropHint, formats);
  drop.setAttribute('aria-describedby', song.id);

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
  const restore = textButton('Return to fullscreen');
  restore.hidden = true;
  const fullscreen = document.fullscreenElement;
  const updateRestore = () => {
    restore.hidden = !fullscreen?.matches('#liquid-lyrics-overlay.ll-fullscreen') || !!document.fullscreenElement;
    const inFullscreen = !!document.fullscreenElement;
    browse.hidden = !inFullscreen || drop.hidden;
    dropHint.textContent = inFullscreen ? 'or click to focus the paste area' : 'or click to choose one or more files';
  };
  restore.addEventListener('click', () => {
    if (fullscreen?.isConnected && fullscreen.classList.contains('ll-fullscreen')) {
      void fullscreen.requestFullscreen().catch(() => showError('Spotify couldn’t restore fullscreen. Your lyrics are still open.'));
    }
  });
  const cancel = textButton('Cancel');
  const submit = textButton('Use pasted lyrics', true);
  submit.disabled = true;
  actions.append(restore, cancel, submit);

  card.append(closeButton(), title, song, currentRow, drop, browse, paste, status, actions);
  updateRestore();
  backdrop.append(card);
  const glass = new LiveGlass([card]);

  let busy = false;
  let preview: Awaited<ReturnType<typeof previewFiles>> | undefined;
  let closed = false;
  const setBusy = (value: boolean) => {
    busy = value;
    for (const button of [drop, browse, remove, cancel]) button.disabled = value;
    if (!preview) submit.disabled = value || !paste.value.trim();
    paste.disabled = value;
  };
  const showError = (message: string | null) => {
    status.hidden = !message;
    status.textContent = message ?? '';
  };

  async function run(step: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    showError(null);
    try {
      await step();
    } catch {
      showError('Couldn’t finish the import. Check your files and storage, then try again.');
    } finally {
      if (!closed) {
        setBusy(false);
        if (!card.contains(document.activeElement)) {
          const first = preview?.list.querySelector<HTMLElement>('select:enabled, label:not([hidden]) input');
          (preview ? first ?? (submit.disabled ? cancel : submit) : drop).focus({ preventScroll: true });
        }
      }
    }
  }

  function edit() {
    preview?.list.remove();
    preview = undefined;
    song.hidden = drop.hidden = paste.hidden = false;
    updateRestore();
    currentRow.hidden = !currentName.textContent;
    title.textContent = currentRow.hidden ? 'Add lyrics' : 'Replace lyrics';
    submit.textContent = currentRow.hidden ? 'Use pasted lyrics' : 'Replace with pasted lyrics';
    submit.disabled = !paste.value.trim();
    cancel.textContent = 'Cancel';
    showError(null);
    drop.focus({ preventScroll: true });
  }
  async function review(files: File[]) {
    if (!files.length) return;
    if (files.length > 50) {
      showError('Choose up to 50 files at a time.');
      return;
    }
    const next = await previewFiles(files, options.choices, submit);
    if (closed) return;
    preview?.list.remove();
    preview = next;
    title.textContent = files.length > 1 ? 'Match lyrics to songs' : 'Review lyrics file';
    song.hidden = files.length > 1;
    drop.hidden = browse.hidden = paste.hidden = currentRow.hidden = true;
    cancel.textContent = 'Back';
    status.before(next.list);
  }
  const chooseFiles = () => void run(async () => review(await pickLyricsFiles()));
  browse.addEventListener('click', chooseFiles);
  drop.addEventListener('click', () => {
    if (document.fullscreenElement) paste.focus();
    else chooseFiles();
  });
  card.addEventListener('paste', event => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (preview) return showError('Go back to choose different files.');
    void run(() => review(files));
  });
  paste.addEventListener('input', () => {
    submit.disabled = busy || !paste.value.trim();
  });
  submit.addEventListener('click', () => void run(async () => {
    if (preview) {
      const { ids, failed } = await preview.save();
      if (ids.length) options.saved(ids);
      if (!failed) dismiss();
      else {
        if (ids.includes(target.spotifyId)) showCurrent((await lyricsFiles.get(target.spotifyId))?.name ?? null);
        currentRow.hidden = true;
        showError('Check the marked files. Saved files won’t be imported again.');
      }
      return;
    }
    const result = await importPastedLyrics(paste.value, target.spotifyId, target.durationMs);
    if (!result.ok) return showError(result.message);
    options.saved([target.spotifyId]);
    dismiss();
  }));
  remove.addEventListener('click', () => void run(async () => {
    await options.remove();
    showCurrent(null);
    edit();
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
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (preview) return showError('Go back to choose different files.');
    if (files.length) void run(() => review(files));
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
    const focusable = [...card.querySelectorAll<HTMLElement>(':is(button, textarea, select, input):not(:disabled)')]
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
  cancel.addEventListener('click', () => preview ? edit() : dismiss());

  function dismiss() {
    if (closed) return;
    closed = true;
    if (current === dismiss) current = null;
    glass.dispose();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('fullscreenchange', updateRestore);
    unmount();
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', onKey, true);
  document.addEventListener('fullscreenchange', updateRestore);
  current = dismiss;
  const unmount = mountSheet(backdrop);
  void run(async () => {
    const entry = await lyricsFiles.get(target.spotifyId);
    if (closed) return;
    showCurrent(entry?.name ?? null);
    edit();
    if (options.files.length) await review(options.files);
  });
  return dismiss;
}
