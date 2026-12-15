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

/** Opens the system file picker; resolves to null when the user closes it without a file. */
export function pickLyricsFile(): Promise<File | null> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = LYRICS_FILE_EXTENSIONS.join(',');
    input.hidden = true;
    const done = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener('change', () => done(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => done(null), { once: true });
    document.body.append(input);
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
  const parsed = parseLyricsFile(file.name, text, durationMs);
  if (!parsed) return { ok: false, message: `Couldn't find lyrics in ${file.name}. ${READABLE}` };
  const saved = await store.set({ spotifyId, name: file.name, format: parsed.format, result: parsed.result, savedAt: Date.now() });
  if (!saved) return { ok: false, message: "Couldn't save the lyrics file. Spotify may be out of storage space." };
  // A file means the song has lyrics after all, so a mark would only hide it later.
  setMarkedInstrumental(spotifyId, false);
  return { ok: true, message: `Using ${file.name} for this song (${LYRICS_FILE_FORMAT_NAMES[parsed.format]}, ${timingName(parsed.result)}).` };
}
