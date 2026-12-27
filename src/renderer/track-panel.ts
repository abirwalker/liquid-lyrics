import { isRecord } from '../types/types';

function trackLink(name: string, uri: unknown, type: 'track' | 'artist' | 'album'): Node {
  const match = typeof uri === 'string' ? /^spotify:(track|artist|album):([A-Za-z0-9]{22})$/.exec(uri) : null;
  if (!match || match[1] !== type || !name) return document.createTextNode(name);
  const path = `/${type}/${match[2]}`;
  const link = document.createElement('a');
  link.href = `https://open.spotify.com${path}`;
  link.textContent = name;
  link.addEventListener('click', event => {
    const history = globalThis.Spicetify?.Platform?.History;
    if (!history || event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    history.push(path);
  });
  return link;
}

function getWindowZoom(): number {
  if (innerWidth <= 0 || innerHeight <= 0 || outerWidth <= 0 || outerHeight <= 0) return 1;
  // Outer window dimensions stay in OS units during page zoom. The smaller ratio
  // avoids treating a docked DevTools pane on one axis as additional zoom.
  const zoom = Math.min(outerWidth / innerWidth, outerHeight / innerHeight);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

export function getNowPlayingState(previous: 'visible' | 'hidden' | 'unknown' = 'unknown'): 'visible' | 'hidden' | 'unknown' {
  // Queue replaces the sidebar without exposing whether NPV was open underneath.
  if (document.querySelector('[data-testid="control-button-queue"]')?.getAttribute('aria-pressed') === 'true') return previous;
  const panel = document.getElementById('Desktop_PanelContainer_Id');
  if (!panel || panel.closest('[aria-hidden="true"], [hidden]')) return 'hidden';
  const panelLabel = panel.getAttribute('aria-label')?.trim();
  const triggerLabel = document.querySelector('[data-testid="cover-art-button"]')?.getAttribute('aria-label')?.trim();
  if (!panelLabel || !triggerLabel) return 'unknown';
  if (panelLabel !== triggerLabel) return previous;
  for (let element: HTMLElement | null = panel; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' ||
        style.visibility === 'collapse' || Number(style.opacity) === 0) return 'hidden';
  }
  const rect = panel.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
    rect.left < innerWidth && rect.top < innerHeight ? 'visible' : 'hidden';
}

export class TrackPanel {
  readonly element = document.createElement('section');
  private cover = document.createElement('div');
  private title = document.createElement('p');
  private artist = document.createElement('p');
  private album = document.createElement('span');
  private mounted = false;
  private fullscreen = false;
  private nowPlayingState: 'visible' | 'hidden' | 'unknown' = 'unknown';
  private collapsedSidebarWidth: number | null = null;
  private frame: number | null = null;
  private hasArtwork = false;
  private artworkLoading = false;
  private hasTitle = false;
  private overlay: HTMLElement;
  private onLayout: (visible: boolean) => void;
  private resizeObserver = new ResizeObserver(() => this.schedule());
  private observer = new MutationObserver(records => {
    const panel = document.getElementById('Desktop_PanelContainer_Id');
    const trigger = document.querySelector('[data-testid="cover-art-button"]');
    const queue = document.querySelector('[data-testid="control-button-queue"]');
    const selector = '#Desktop_PanelContainer_Id, [data-testid="cover-art-button"], [data-testid="control-button-queue"]';
    if (records.some(record => {
      if (this.overlay.contains(record.target)) return false;
      if (record.type === 'attributes') {
        if (!(record.target instanceof Element)) return false;
        if (record.target === panel || record.target === trigger || record.target === queue) return true;
        if (panel !== null && record.target.contains(panel) &&
            (record.attributeName === 'hidden' || record.attributeName === 'aria-hidden' ||
             !record.target.contains(this.overlay))) return true;
        return false;
      }
      return [...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches(selector) || node.querySelector(selector)));
    })) this.schedule();
  });

  /** onLayout hears whether the panel shows, after each layout pass. */
  constructor(overlay: HTMLElement, onLayout: (visible: boolean) => void) {
    this.overlay = overlay;
    this.onLayout = onLayout;
    this.element.className = 'll-track-panel';
    this.element.setAttribute('aria-label', 'Current track');
    this.element.hidden = true;
    this.cover.className = 'll-track-cover';
    this.title.className = 'll-track-title';
    this.artist.className = 'll-track-artist';
    this.album.className = 'll-track-album';
    this.album.hidden = true;
    this.element.append(this.cover, this.title, this.artist);
  }

  updateTrack(track: unknown) {
    const item = isRecord(track) ? track : {};
    const metadata = isRecord(item.metadata) ? item.metadata : {};
    const title = typeof item.name === 'string' ? item.name : metadata.title;
    this.title.replaceChildren(trackLink(typeof title === 'string' ? title.trim() : '', item.uri, 'track'));
    const artists = Array.isArray(item.artists) ? item.artists.flatMap(artist =>
      isRecord(artist) && typeof artist.name === 'string' && artist.name.trim() ?
        [{ name: artist.name.trim(), uri: artist.uri }] : []) : [];
    this.artist.replaceChildren();
    if (artists.length) artists.forEach((artist, index) => {
      if (index) this.artist.append(', ');
      this.artist.append(trackLink(artist.name, artist.uri, 'artist'));
    });
    else this.artist.textContent = typeof metadata.artist_name === 'string' ? metadata.artist_name.trim() : '';
    const album = isRecord(item.album) ? item.album : {};
    const albumName = typeof album.name === 'string' ? album.name.trim() : '';
    const metadataAlbum = typeof metadata.album_title === 'string' ? metadata.album_title.trim() : '';
    this.album.replaceChildren(trackLink(albumName || metadataAlbum, album.uri ?? metadata.album_uri, 'album'));
    this.album.hidden = !this.album.textContent;
    if (this.artist.textContent && this.album.textContent) this.artist.append(' — ');
    this.artist.append(this.album);
    this.artist.hidden = !this.artist.textContent;
    this.hasTitle = !!this.title.textContent;
    this.schedule();
  }

  setArtwork(image: HTMLImageElement | null, loading = false) {
    this.hasArtwork = !!image;
    this.artworkLoading = loading;
    if (image) {
      image.alt = '';
      this.cover.replaceChildren(image);
    } else {
      this.cover.replaceChildren();
    }
    this.schedule();
  }

  setFullscreen(fullscreen: boolean) {
    this.fullscreen = fullscreen;
    this.schedule();
  }

  mount() {
    if (this.mounted) return;
    this.mounted = true;
    this.nowPlayingState = 'unknown';
    this.resizeObserver.observe(this.overlay);
    this.observer.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['aria-label', 'aria-hidden', 'aria-pressed', 'hidden', 'class', 'style'] });
    this.schedule();
  }

  unmount() {
    this.mounted = false;
    this.resizeObserver.disconnect();
    this.observer.disconnect();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.lastAppliedProps.clear();
  }

  private lastAppliedProps = new Map<string, string>();

  private setOverlayProperty(name: string, value: string) {
    if (this.lastAppliedProps.get(name) !== value) {
      this.lastAppliedProps.set(name, value);
      this.overlay.style.setProperty(name, value);
    }
  }

  private schedule() {
    if (!this.mounted) return;
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (!this.mounted) return;
      this.nowPlayingState = getNowPlayingState(this.nowPlayingState);
      const { width, height } = this.overlay.getBoundingClientRect();
      const measuredZoom = getWindowZoom();
      const zoom = this.fullscreen && (measuredZoom < 0.25 || measuredZoom > 5) ? 1 : measuredZoom;
      const artworkColumn = this.fullscreen && width < 680 ? Math.min(120, Math.max(90, width * 0.2)) : width * 0.28 * zoom;
      const lyricWidth = width * 0.75 - artworkColumn;
      // Reserve a readable lyric column and room below the square cover for metadata.
      const visible = this.fullscreen || (this.hasArtwork || this.artworkLoading) && this.hasTitle &&
        width >= 1120 && height >= 480 && lyricWidth >= 480 && this.nowPlayingState === 'hidden';
      this.setOverlayProperty('--ll-window-zoom', `${zoom}`);
      this.setOverlayProperty('--ll-artwork-column-width', `${artworkColumn}px`);
      this.setOverlayProperty('--ll-view-height', `${height}px`);
      const coverSize = Math.min(artworkColumn, height * 0.45 * zoom);
      this.setOverlayProperty('--ll-fullscreen-scale', `${this.fullscreen && width >= 680 ? Math.max(1, coverSize / 320) : 1}`);
      const referenceWidth = this.getNoCoverReferenceWidth(width);
      const referenceCoverSize = Math.min(referenceWidth * 0.28, height * 0.45) * zoom;
      this.setOverlayProperty('--ll-view-width', `${width}px`);
      this.setOverlayProperty('--ll-cover-size', `${Math.max(0, coverSize)}px`);
      this.setOverlayProperty('--ll-artwork-lyric-size', `${Math.max(28, coverSize * 0.115)}px`);
      this.setOverlayProperty('--ll-lyric-size', `${Math.max(28, referenceCoverSize * 0.115)}px`);
      this.overlay.classList.toggle('ll-with-track', visible);
      this.element.hidden = !visible;
      this.cover.classList.toggle('ll-cover-loading', this.artworkLoading && !this.hasArtwork && visible);
      if (this.fullscreen && !this.hasArtwork && !this.artworkLoading) {
        this.cover.setAttribute('role', 'img');
        this.cover.setAttribute('aria-label', 'Album artwork unavailable');
      } else {
        this.cover.removeAttribute('role');
        this.cover.removeAttribute('aria-label');
      }
      this.onLayout(visible);
    });
  }

  private getNoCoverReferenceWidth(width: number): number {
    if (this.fullscreen) return width;
    const panel = document.getElementById('Desktop_PanelContainer_Id');
    if (!panel) return width;
    for (let sidebar: HTMLElement | null = panel; sidebar; sidebar = sidebar.parentElement) {
      if (getComputedStyle(sidebar).gridArea.split('/')[0].trim() !== 'right-sidebar' ||
          !sidebar.parentElement?.contains(this.overlay)) continue;
      const sidebarWidth = sidebar.getBoundingClientRect().width;
      if (panel.closest('[aria-hidden="true"], [hidden]')) {
        this.collapsedSidebarWidth = sidebarWidth;
        return width;
      }
      // Recover the main-view width before the shared NPV/Queue sidebar expanded.
      return width + Math.max(0, sidebarWidth - (this.collapsedSidebarWidth ?? 0));
    }
    return width;
  }
}
