import type { ImportTarget } from '../lyrics/import-targets';

const searchText = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export function songArtwork(uri?: string) {
  const url = uri?.replace(/^spotify:image:/, 'https://i.scdn.co/image/');
  if (!url || !/^https:\/\/i\.scdn\.co\/image\/[\da-z]+$/i.test(url)) return null;
  const image = document.createElement('img');
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.onerror = () => image.remove();
  image.src = url;
  return image;
}

function thumbnail(uri?: string, observer?: IntersectionObserver) {
  const cover = document.createElement('div');
  cover.className = 'll-song-cover';
  cover.setAttribute('aria-hidden', 'true');
  if (uri && observer) {
    cover.dataset.artwork = uri;
    observer.observe(cover);
  } else {
    const image = songArtwork(uri);
    if (image) cover.append(image);
  }
  return cover;
}

export function songOptions(choices: ImportTarget[]) {
  const songs = choices.map(track => {
    const seconds = Math.round((track.durationMs ?? 0) / 1000);
    const duration = seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '';
    const detail = [track.artist, track.album, duration].filter(Boolean).join(' · ');
    return { id: track.spotifyId, title: track.song, image: track.imageUri, detail,
      label: [track.song, detail].filter(Boolean).join(' · ') };
  });
  const labels = songs.map(song => song.label);
  for (const song of songs) {
    if (labels.indexOf(song.label) !== labels.lastIndexOf(song.label)) {
      song.detail += ' · ' + song.id;
      song.label += ' · ' + song.id;
    }
  }
  songs.unshift({ id: 'skip', title: 'Skip this file', image: undefined, detail: '', label: 'Skip this file' });
  return songs.map(song => ({ ...song, search: searchText(song.label) }));
}

export function songPicker(options: ReturnType<typeof songOptions>, file: string, index: number,
  initial: string, onChange: (id: string) => void) {
  const element = document.createElement('div');
  element.className = 'll-song-picker';
  const input = document.createElement('input');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-label', `Song for ${file}`);
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.autocomplete = 'off';
  input.spellcheck = false;
  const menu = document.createElement('div');
  menu.className = 'll-song-options';
  menu.id = `ll-song-options-${index}`;
  menu.popover = 'manual';
  menu.tabIndex = -1;
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Songs');
  input.setAttribute('aria-controls', menu.id);
  element.append(input, menu);
  const empty = document.createElement('div');
  empty.setAttribute('role', 'status');
  empty.textContent = 'No matching songs';

  let selected = options.find(option => option.id === initial);
  let matches: HTMLElement[] = [];
  let active = -1;
  let events: AbortController | undefined;
  let covers: IntersectionObserver | undefined;

  function updateCover() {
    element.querySelector(':scope > .ll-song-cover')?.remove();
    if (selected && selected.id !== 'skip') element.prepend(thumbnail(selected.image));
  }

  function close() {
    events?.abort();
    events = undefined;
    covers?.disconnect();
    covers = undefined;
    matches = [];
    if (menu.matches(':popover-open')) menu.hidePopover();
    menu.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    input.placeholder = 'Choose a song';
    input.value = selected?.label ?? '';
    input.setSelectionRange(0, 0);
  }

  function choose(option: typeof options[number]) {
    selected = option;
    updateCover();
    close();
    onChange(option.id);
  }

  function highlight(i: number) {
    matches[active]?.classList.remove('ll-active');
    active = i;
    const item = matches[i];
    if (!item) return input.removeAttribute('aria-activedescendant');
    item.classList.add('ll-active');
    input.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function buildMenu() {
    // Browser lazy loading alone fetches dozens of offscreen covers in a scrolling popover.
    covers = new IntersectionObserver((entries, observer) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue;
        observer.unobserve(target);
        const image = songArtwork(target.getAttribute('data-artwork') ?? undefined);
        if (image) target.append(image);
      }
    }, { root: menu, rootMargin: '60px 0px' });
    for (const [i, option] of options.entries()) {
      const item = document.createElement('div');
      item.id = `${menu.id}-${i}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option === selected));
      if (option.id !== 'skip') item.append(thumbnail(option.image, covers));
      const text = document.createElement('div');
      text.textContent = option.title;
      if (option.detail) {
        const detail = document.createElement('small');
        detail.textContent = option.detail;
        text.append(detail);
      }
      item.append(text);
      item.addEventListener('click', () => choose(option));
      menu.append(item);
    }
    menu.append(empty);
  }

  function filter() {
    const query = searchText(input.value).trim();
    const terms = query.split(/\s+/);
    matches[active]?.classList.remove('ll-active');
    matches = [];
    for (const [i, option] of options.entries()) {
      const item = menu.children[i] as HTMLElement;
      item.hidden = !!query && (option.id === 'skip' || !terms.every(term => option.search.includes(term)));
      if (!item.hidden) matches.push(item);
    }
    empty.hidden = matches.length > 0;
    highlight(query && matches.length ? 0 : matches.findIndex(item => item.ariaSelected === 'true'));
  }

  function open(query = '') {
    input.value = query;
    input.placeholder = 'Search by song, artist or album';
    input.setAttribute('aria-expanded', 'true');
    const rect = input.getBoundingClientRect();
    const above = rect.top > innerHeight - rect.bottom;
    menu.style.left = rect.left + 'px';
    menu.style.width = rect.width + 'px';
    menu.style.top = above ? 'auto' : rect.bottom + 6 + 'px';
    menu.style.bottom = above ? innerHeight - rect.top + 6 + 'px' : 'auto';
    menu.style.maxHeight = Math.min(312, (above ? rect.top : innerHeight - rect.bottom) - 16) + 'px';
    buildMenu();
    menu.showPopover();
    events = new AbortController();
    const { signal } = events;
    window.addEventListener('resize', close, { signal });
    document.addEventListener('scroll', event => {
      if (event.target instanceof Element && event.target.contains(input) && event.target !== input) close();
    }, { capture: true, signal });
    filter();
  }

  menu.addEventListener('mousedown', event => event.preventDefault());
  input.addEventListener('click', event => {
    if (!events) open();
    else if (event.offsetX >= input.clientWidth - 34) close();
  });
  input.addEventListener('beforeinput', () => { if (!events) input.value = ''; });
  input.addEventListener('blur', close);
  input.addEventListener('input', () => events ? filter() : open(input.value));
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.key === 'Tab') return;
    event.stopPropagation();
    if (event.key === 'Escape' && events) {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (events) matches[active]?.click();
      else open();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!events) open();
      else if (matches.length) {
        const next = active + (event.key === 'ArrowDown' ? 1 : -1);
        highlight(Math.max(0, Math.min(matches.length - 1, next)));
      }
    }
  });
  updateCover();
  close();
  return { element, input };
}
