import { LYRICS_FILE_EXTENSIONS, LYRICS_FILE_FORMAT_NAMES, MAX_LYRICS_FILE_BYTES, parseLyricsFile } from '../lyrics/file-formats';
import { setMarkedInstrumental } from '../storage/instrumental-marks';
import { lyricsFiles, type LyricsFileStore } from '../storage/lyrics-files';
import type { LyricsResult } from '../types/types';

export interface LyricsFileOutcome {
  ok: boolean;
  message: string;
}

const READABLE = 'Liquid Lyrics reads TTML, LRC, SRT, WebVTT, YRC, QRC, LYS and plain text files.';

function timingName(result: LyricsResult): string {
  if (result.lines.some(line => line.timing === 'word')) return 'word by word';
  if (result.lines.some(line => line.timing === 'line')) return 'line by line';
  return 'without timing';
}

export function pickLyricsFiles(): Promise<File[]> {
  return new Promise(resolve => {
    const fullscreen = document.fullscreenElement;
    const host = fullscreen instanceof HTMLElement && fullscreen.matches('#liquid-lyrics-overlay.ll-fullscreen')
      ? fullscreen : null;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = LYRICS_FILE_EXTENSIONS.join(',');
    input.hidden = true;
    input.className = 'll-lyrics-picker';
    let sawExit = false;
    const recordExit = () => { sawExit = !document.fullscreenElement; };
    if (host) document.addEventListener('fullscreenchange', recordExit);
    const done = () => {
      const files = Array.from(input.files ?? []);
      document.removeEventListener('fullscreenchange', recordExit);
      // The change/cancel event can arrive before the queued fullscreenchange.
      if (host && !document.fullscreenElement && !sawExit) {
        document.addEventListener('fullscreenchange', () => input.remove(), { once: true });
      } else input.remove();
      // Some Chromium hosts leave element fullscreen for an OS file dialog.
      // Keep the full-window player if the host requires another user gesture.
      if (host?.isConnected && host.classList.contains('ll-fullscreen') && !document.fullscreenElement &&
          navigator.userActivation.isActive) {
        void host.requestFullscreen().catch(() => {});
      }
      resolve(files);
    };
    input.addEventListener('change', done, { once: true });
    input.addEventListener('cancel', done, { once: true });
    (host ?? document.body).append(input);
    input.click();
  });
}

/** Reads a lyrics file and saves it for one song, replacing any file that song had. */
export async function importLyricsFile(
  file: File,
  spotifyId: string,
  durationMs?: number,
  store: LyricsFileStore = lyricsFiles,
): Promise<LyricsFileOutcome> {
  if (file.size > MAX_LYRICS_FILE_BYTES) {
    return { ok: false, message: `${file.name} is too big for a lyrics file. ${READABLE}` };
  }
  let text: string;
  try {
    text = await file.text();
  } catch {
    return { ok: false, message: `Couldn't open ${file.name}. Try saving it again.` };
  }
  return saveLyrics(file.name, file.name, text, spotifyId, durationMs, store);
}

/** Saves lyrics pasted as text for one song, the same way as a file. */
export async function importPastedLyrics(
  text: string,
  spotifyId: string,
  durationMs?: number,
  store: LyricsFileStore = lyricsFiles,
): Promise<LyricsFileOutcome> {
  if (new Blob([text]).size > MAX_LYRICS_FILE_BYTES) {
    return { ok: false, message: `The pasted text is too long for lyrics. ${READABLE}` };
  }
  return saveLyrics('Pasted lyrics', 'the pasted text', text, spotifyId, durationMs, store);
}

async function saveLyrics(
  name: string,
  label: string,
  text: string,
  spotifyId: string,
  durationMs: number | undefined,
  store: LyricsFileStore,
): Promise<LyricsFileOutcome> {
  let parsed;
  try {
    parsed = parseLyricsFile(name, text, durationMs);
  } catch {
    return { ok: false, message: `Couldn't parse ${label}. Check the file format.` };
  }
  if (!parsed) return { ok: false, message: `Couldn't find lyrics in ${label}. ${READABLE}` };
  const saved = await store.set({ spotifyId, name, format: parsed.format, result: parsed.result, savedAt: Date.now() });
  if (!saved) return { ok: false, message: "Couldn't save the lyrics. Spotify may be out of storage space." };
  // A file means the song has lyrics after all, so a mark would only hide it later.
  setMarkedInstrumental(spotifyId, false);
  return { ok: true, message: `Using ${label} for this song (${LYRICS_FILE_FORMAT_NAMES[parsed.format]}, ${timingName(parsed.result)}).` };
}
