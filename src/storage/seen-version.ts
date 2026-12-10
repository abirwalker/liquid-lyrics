import { compareVersions } from '../utils/instance';

const SEEN_KEY = 'liquid-lyrics:seen-version';

/**
 * Releases up to 1.4.0 stored no version, so an update from them is recognised by what they left:
 * the copy check's key (1.3.3 and later) or the lyrics cache database (every release). Call this
 * before the first lyrics request, which creates that database on a fresh install.
 */
export async function usedBefore(): Promise<boolean> {
  try {
    if (localStorage.getItem('liquid-lyrics:clean-version') !== null) return true;
  } catch {
    // Storage can be blocked; the cache database is the other sign.
  }
  try {
    return (await indexedDB.databases()).some(database => database.name === 'liquid-lyrics-cache');
  } catch {
    return false;
  }
}

// An update stays unseen until the user closes its notice, so a notice missed by quitting Spotify
// shows again next start. A fresh install is marked seen at once and never shows one.
export async function needsUpdateNotice(version: string, earlierUse: Promise<boolean>): Promise<boolean> {
  try {
    const seen = localStorage.getItem(SEEN_KEY);
    if (seen) return compareVersions(version, seen) > 0;
    if (await earlierUse) return true;
    localStorage.setItem(SEEN_KEY, version);
  } catch {
    // Without storage the notice could never be marked seen and would show at every start.
  }
  return false;
}

export function markUpdateSeen(version: string) {
  try {
    localStorage.setItem(SEEN_KEY, version);
  } catch {
    // Shows again next start, which is the safer failure.
  }
}
