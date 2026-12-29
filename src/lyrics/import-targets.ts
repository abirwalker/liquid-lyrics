import { extractQuery } from '../player/listener';
import { isRecord, type LyricsQuery } from '../types/types';

export type ImportTarget = LyricsQuery & { spotifyId: string };

export function importTarget(item: unknown): ImportTarget | null {
  const query = extractQuery(item);
  if (!query?.spotifyId) return null;
  const meta = isRecord(item) && isRecord(item.metadata) ? item.metadata : {};
  const image = meta.image_large_url ?? meta.image_url ?? meta.image_xlarge_url;
  return { ...query, spotifyId: query.spotifyId, imageUri: typeof image === 'string' ? image : undefined };
}

export function importChoices(target: ImportTarget, queue: unknown, recent: ImportTarget[]): ImportTarget[] {
  const choices = new Map([[target.spotifyId, target]]);
  const add = (track: ImportTarget | null) => {
    if (track && !choices.has(track.spotifyId)) choices.set(track.spotifyId, track);
  };
  if (isRecord(queue)) {
    for (const list of [queue.nextTracks, queue.prevTracks]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) add(importTarget(isRecord(entry) ? entry.contextTrack ?? entry : entry));
    }
  }
  recent.forEach(add);
  return [...choices.values()];
}

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function matchLyricsFile(name: string, header: string, choices: ImportTarget[]): ImportTarget | undefined {
  const title = normalize(/^\s*\[ti:([^\]\r\n]+)\]/im.exec(header)?.[1] ?? '');
  const artist = normalize(/^\s*\[ar:([^\]\r\n]+)\]/im.exec(header)?.[1] ?? '');
  const length = /^\s*\[length:\s*(\d+):(\d{1,2}(?:\.\d+)?)\s*\]/im.exec(header);
  const duration = length ? (+length[1] * 60 + +length[2]) * 1000 : undefined;
  const stem = name.replace(/\.[^./\\]+$/, '');
  // A leading number can be part of the artist's name unless a separator marks a track number.
  const filename = normalize(title ? stem.replace(/^\s*\d{1,3}\s*[-_.]\s*/, '') : stem);
  const filenameArtist = title && filename.endsWith(` ${title}`) ? filename.slice(0, -title.length - 1)
    : title && filename.startsWith(`${title} `) ? filename.slice(title.length + 1) : '';
  const matches = choices.filter(track => {
    const song = normalize(track.song);
    const by = normalize(track.artist);
    if (!song || (artist && artist !== by)) return false;
    if (filenameArtist && filenameArtist !== by) return false;
    if (duration && track.durationMs && Math.abs(track.durationMs - duration) > 3000) return false;
    return title ? title === song : filename === song || filename === `${by} ${song}` || filename === `${song} ${by}`;
  });
  // Different releases may share a title and artist. Leave ambiguous rows for the user.
  return matches.length === 1 ? matches[0] : undefined;
}
