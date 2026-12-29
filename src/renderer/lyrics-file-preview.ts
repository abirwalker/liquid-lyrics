import { MAX_LYRICS_FILE_BYTES } from '../lyrics/file-formats';
import { matchLyricsFile, type ImportTarget } from '../lyrics/import-targets';
import { lyricsFiles, type LyricsFileStore } from '../storage/lyrics-files';
import { importLyricsFile } from './lyrics-file';

function songLabel(track: ImportTarget) {
  const seconds = Math.round((track.durationMs ?? 0) / 1000);
  const duration = seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '';
  return [track.song, track.artist, track.album, duration].filter(Boolean).join(' · ');
}

export async function previewFiles(files: File[], choices: ImportTarget[], submit: HTMLButtonElement,
  store: LyricsFileStore = lyricsFiles) {
  const list = document.createElement('div');
  list.className = 'll-import-list';
  const multiple = files.length > 1;
  const hint = document.createElement('p');
  hint.textContent = multiple ? 'Check each song against your queue and recent tracks. Skip files you don’t want to save.'
    : 'Check the file before saving it to this song.';
  list.append(hint);
  const labels = choices.map(songLabel);
  const options = labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label)
    ? label : `${label} · ${choices[i].spotifyId}`);
  const rows: {
    file: File; select: HTMLSelectElement; target(): ImportTarget | undefined;
    note: HTMLElement; error: string; saved: boolean;
  }[] = [];
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'll-import-row';
    const name = document.createElement('strong');
    name.textContent = file.name;
    const select = document.createElement('select');
    select.setAttribute('aria-label', `Song for ${file.name}`);
    select.add(new Option('Choose a song', ''));
    select.add(new Option('Skip this file', 'skip'));
    for (const [i, track] of choices.entries()) {
      select.add(new Option(options[i], track.spotifyId));
    }
    const note = document.createElement('span');
    note.setAttribute('role', 'status');
    const target = () => choices.find(track => track.spotifyId === select.value);
    let error = '';
    if (file.size > MAX_LYRICS_FILE_BYTES) error = 'Over 2 MB. Choose a smaller file.';
    else if (!file.size) error = 'This file is empty.';
    else if (multiple) {
      try {
        const header = await file.slice(0, 8192).text();
        select.value = matchLyricsFile(file.name, header, choices)?.spotifyId ?? '';
      } catch {
        error = 'Couldn’t read this file.';
      }
    } else select.value = choices[0].spotifyId;
    if (error) {
      select.value = 'skip';
      select.disabled = true;
    }
    row.append(name);
    if (multiple && !error) row.append(select);
    row.append(note);
    list.append(row);
    rows.push({ file, select, target, note, error, saved: false });
  }

  const warning = document.createElement('label');
  const consent = document.createElement('input');
  consent.type = 'checkbox';
  warning.append(consent, multiple ? ' Replace saved lyrics for the marked songs' : ' Replace the saved lyrics for this song');
  list.append(warning);

  function validate() {
    const ids = rows.map(row => row.target()?.spotifyId);
    let count = 0;
    let blocked = false;
    let replaces = false;
    for (const row of rows) {
      const id = row.target()?.spotifyId;
      let label = '';
      if (row.saved) label = 'Saved';
      else if (row.error) {
        label = row.error;
        if (id) blocked = true;
      } else if (row.select.value === 'skip') label = 'Skipped';
      else if (!id) {
        label = 'No unique match. Choose a song or skip.';
        blocked = true;
      } else if (ids.indexOf(id) !== ids.lastIndexOf(id)) {
        label = 'Another file uses this song.';
        blocked = true;
      } else {
        count++;
        if (store.has(id)) {
          label = 'Replaces saved lyrics';
          replaces = true;
        }
      }
      row.note.textContent = label;
      row.note.hidden = !label;
    }
    warning.hidden = !replaces;
    submit.textContent = count ? `Import ${count} ${count === 1 ? 'file' : 'files'}` : 'Import';
    submit.disabled = blocked || !count || (replaces && !consent.checked);
  }
  for (const row of rows) row.select.addEventListener('change', () => {
    consent.checked = false;
    row.error = '';
    validate();
  });
  consent.addEventListener('change', validate);
  validate();

  async function save() {
    validate();
    const ids: string[] = [];
    if (submit.disabled) return { ids, failed: true };
    let failed = false;
    list.inert = true;
    submit.disabled = true;
    try {
      for (const row of rows) {
        const track = row.target();
        if (!track || row.saved) continue;
        try {
          const result = await importLyricsFile(row.file, track.spotifyId, track.durationMs, store);
          if (result.ok) {
            ids.push(track.spotifyId);
            row.saved = true;
            row.select.disabled = true;
          } else row.error = result.message;
        } catch {
          row.error = 'Couldn’t save this file. Check your storage.';
        }
        if (!row.saved) failed = true;
      }
    } finally {
      list.inert = false;
      consent.checked = false;
      validate();
    }
    return { ids, failed };
  }
  return { list, save };
}
