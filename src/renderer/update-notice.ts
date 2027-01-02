import { isLiquidGlassOn } from '../storage/experiments';
import { markUpdateSeen } from '../storage/seen-version';
import { formatBuildLabel } from '../utils/logger';
import { GlassMorph, type Origin } from './glass-morph';
import { sheetGlass } from './glass-controls';
import { mountSheet } from './sheet-host';

const CHANGELOG_URL = 'https://github.com/abirwalker/liquid-lyrics/blob/master/Extension/CHANGELOG.md';
const SVG_NS = 'http://www.w3.org/2000/svg';

// The ring around the close button empties over the countdown; its animation ending closes the sheet,
// so pausing it in CSS (pointer over the sheet, Spotify hidden) pauses the countdown too.
function closeButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'll-update-close';
  button.setAttribute('aria-label', 'Close');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('aria-hidden', 'true');
  const circle = (className: string) => {
    const ring = document.createElementNS(SVG_NS, 'circle');
    ring.setAttribute('class', className);
    ring.setAttribute('cx', '16');
    ring.setAttribute('cy', '16');
    ring.setAttribute('r', '13');
    // Measured as 100 whatever the radius, so the countdown keyframes are plain numbers Chrome can tween.
    ring.setAttribute('pathLength', '100');
    return ring;
  };
  const progress = circle('ll-update-ring');
  const cross = document.createElementNS(SVG_NS, 'path');
  cross.setAttribute('class', 'll-update-cross');
  cross.setAttribute('d', 'M12 12l8 8M20 12l-8 8');
  svg.append(circle('ll-update-ring-track'), progress, cross);
  button.append(svg);
  return { button, progress };
}

// The returned function removes the sheet without marking it seen, for when this copy shuts down.
// refreshLyrics adds a block offering to fetch saved lyrics again, and stops the sheet closing by itself.
// With the glass pop-out on, the sheet grows out of `from`, the control that asked for it.
export function showUpdateNotice(version: string, changes: readonly string[],
  refreshLyrics?: () => Promise<void>, from?: Origin): () => void {
  document.querySelector('.ll-update-backdrop')?.dispatchEvent(new Event('ll-remove'));
  const backdrop = document.createElement('div');
  backdrop.className = 'll-update-backdrop';
  const card = document.createElement('section');
  card.className = 'll-update-notice';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'll-update-notice-title');

  const title = document.createElement('h2');
  title.id = 'll-update-notice-title';
  title.textContent = 'Liquid Lyrics updated';
  const subtitle = document.createElement('p');
  subtitle.className = 'll-update-notice-version';
  subtitle.textContent = formatBuildLabel(version).updateSubtitle;
  const { button: close, progress } = closeButton();
  card.append(close, title, subtitle);

  if (refreshLyrics) {
    backdrop.classList.add('ll-update-hold');
    const block = document.createElement('div');
    block.className = 'll-update-refresh';
    const heading = document.createElement('h3');
    heading.textContent = "Refresh songs you've played before";
    const detail = document.createElement('p');
    detail.setAttribute('aria-live', 'polite');
    detail.textContent = "Lyrics saved before this update don't have romanization. Refresh them to load them again with it.";
    const refresh = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Refresh saved lyrics' });
    refresh.className = 'll-settings-action';
    refresh.addEventListener('click', async () => {
      refresh.disabled = true;
      await refreshLyrics();
      refresh.textContent = 'Refreshed';
      detail.textContent = 'Done. Each song loads fresh lyrics the next time it plays.';
    });
    block.append(heading, detail, refresh);
    card.append(block);
  }

  if (changes.length) {
    const list = document.createElement('ul');
    list.append(...changes.map(change => Object.assign(document.createElement('li'), { textContent: change })));
    card.append(list);
  }
  const actions = document.createElement('div');
  actions.className = 'll-update-notice-actions';
  const link = Object.assign(document.createElement('a'), {
    href: CHANGELOG_URL, target: '_blank', rel: 'noopener noreferrer', textContent: 'Full changelog',
  });
  const done = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Close' });
  done.className = 'll-update-done';
  actions.append(link, done);
  card.append(actions);
  backdrop.append(card);

  const glass = sheetGlass(card);
  const morph = new GlassMorph(card);
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    // Spotify would otherwise act on the same Escape, such as leaving a page.
    event.stopPropagation();
    dismiss();
  };
  const onVisibility = () => backdrop.classList.toggle('ll-update-paused', document.hidden);
  const remove = () => {
    morph.dispose();
    glass.dispose();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('visibilitychange', onVisibility);
    unmount();
  };
  // Closing it, or letting it run out, both count as seen; otherwise it would return at every start.
  const dismiss = () => {
    markUpdateSeen(version);
    remove();
  };
  close.addEventListener('click', dismiss);
  done.addEventListener('click', dismiss);
  progress.addEventListener('animationend', dismiss);
  backdrop.addEventListener('click', event => {
    if (event.target === backdrop) dismiss();
  });
  backdrop.addEventListener('ll-remove', remove);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  const grows = !!from && isLiquidGlassOn();
  backdrop.classList.toggle('ll-grows', grows);
  card.classList.toggle('ll-grows', grows);
  const unmount = mountSheet(backdrop);
  if (grows) morph.open(from);
  done.focus({ preventScroll: true });
  return remove;
}
