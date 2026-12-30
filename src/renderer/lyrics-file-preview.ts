import { MAX_LYRICS_FILE_BYTES } from '../lyrics/file-formats';
import { matchLyricsFile, type ImportTarget } from '../lyrics/import-targets';
import { lyricsFiles, type LyricsFileStore } from '../storage/lyrics-files';
import { songOptions, songPicker } from './import-song-picker';
import { importLyricsFile } from './lyrics-file';

export async function previewFiles(files: File[], choices: ImportTarget[], submit: HTMLButtonElement,
  store: LyricsFileStore = lyricsFiles) {
  const list = document.createElement('div');
  list.className = 'll-import-list';
  const multiple = files.length > 1;
  const hint = document.createElement('p');
  hint.textContent = multiple ? 'Check each song against your queue and recent tracks. Skip files you don’t want to save.'
    : 'Check the file before saving it to this song.';
  list.append(hint);
  const options = multiple ? songOptions(choices) : [];
  const rows: {
    file: File; id: string; input?: HTMLInputElement;
    note: HTMLElement; error: string; saved: boolean;
  }[] = [];
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'll-import-row';
    const name = document.createElement('strong');
    name.textContent = file.name;
    let id = '';
    const note = document.createElement('span');
    note.setAttribute('role', 'status');
    let error = '';
    if (file.size > MAX_LYRICS_FILE_BYTES) error = 'Over 2 MB. Choose a smaller file.';
    else if (!file.size) error = 'This file is empty.';
    else if (multiple) {
      try {
        const header = await file.slice(0, 8192).text();
        id = matchLyricsFile(file.name, header, choices)?.spotifyId ?? '';
      } catch {
        error = 'Couldn’t read this file.';
      }
    } else id = choices[0].spotifyId;
    const entry: typeof rows[number] = { file, id: error ? 'skip' : id, note, error, saved: false };
    row.append(name);
    if (multiple && !error) {
      const picker = songPicker(options, file.name, rows.length, id, value => {
        entry.id = value;
        entry.error = '';
        consent.checked = false;
        validate();
      });
      entry.input = picker.input;
      row.append(picker.element);
    }
    row.append(note);
    list.append(row);
    rows.push(entry);
  }

  const warning = document.createElement('label');
  const consent = document.createElement('input');
  consent.type = 'checkbox';
  warning.append(consent, multiple ? ' Replace saved lyrics for the marked songs' : ' Replace the saved lyrics for this song');
  list.append(warning);

  function validate() {
    const ids = rows.map(row => row.id);
    let count = 0;
    let blocked = false;
    let replaces = false;
    for (const row of rows) {
      const { id } = row;
      let label = '';
      if (row.saved) label = 'Saved';
      else if (row.error) {
        label = row.error;
        if (id !== 'skip') blocked = true;
      } else if (id === 'skip') label = 'Skipped';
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
        const track = choices.find(choice => choice.spotifyId === row.id);
        if (!track || row.saved) continue;
        try {
          const result = await importLyricsFile(row.file, track.spotifyId, track.durationMs, store);
          if (result.ok) {
            ids.push(track.spotifyId);
            row.saved = true;
            if (row.input) row.input.disabled = true;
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
