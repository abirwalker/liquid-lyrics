import type { LyricsQuery } from '../../types/types';

const VERSION_MARKER = /\b(remix|stripped|acoustic|live|instrumental|karaoke|sped[ -]?up|slowed|rework|vip|demo|radio[ -]?edit)\b/gi;
export const MAX_DURATION_DIFF_MS = 10000;

export interface MatchCandidate {
  titles: string[];
  artists: string[];
  albums?: string[];
  durationMs?: number;
  spotifyIds?: string[];
}

export function normalizeMatchText(value: string | undefined): string {
  return (value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase().replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function artistNames(value: string): string[] {
  return value.split(/\s*(?:,|;|&|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/gi)
    .map(part => normalizeMatchText(part)).filter(Boolean);
}

export function titleArtistCredits(title: string): string[] {
  return [...title.matchAll(/(?:[([]\s*(?:feat|ft|with)\.?|\b(?:feat|ft)\.?)\s+([^()[\]]+)/gi)]
    .flatMap(match => match[1].split(/\s*(?:,|;|&|\b(?:feat|ft|with)\.?)\s*/gi))
    .map(name => name.trim()).filter(Boolean);
}

export function stripArtistCredit(song: string, artist: string): string {
  const credit = /\s+(?:\(([^()]+)\)|\[([^\[\]]+)\])$/.exec(song);
  if (!credit || credit.index === 0) return song;
  const artists = artistNames(artist);
  const credited = artistNames(credit[1] ?? credit[2]);
  return credited.length > 0 && credited.every(name => artists.includes(name))
    ? song.slice(0, credit.index).trim() : song;
}

// Strip bracketed credits only for title text checks; artist and version checks still inspect raw titles.
export function stripTitleCredits(title: string, artist = ''): string {
  const withoutTrailing = artist ? stripArtistCredit(title, artist) : title;
  return withoutTrailing
    .replace(/[(\[]\s*(?:feat\.?|ft\.?|with)\s+[^()[\]]+[)\]]/gi, '')
    .replace(/\s+/g, ' ')
    .trim() || title;
}

function containsArtist(title: string, artist: string): boolean {
  return ` ${normalizeMatchText(title)} `.includes(` ${artist} `);
}

function textMatches(left: string, right: string): boolean {
  const a = normalizeMatchText(left);
  const b = normalizeMatchText(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return Math.min([...a].length, [...b].length) >= 4 && (a.includes(b) || b.includes(a));
}

function versions(value: string): Set<string> {
  return new Set([...value.matchAll(VERSION_MARKER)].map(match => normalizeMatchText(match[0])));
}

export function hasUnexpectedVersion(requestedTitle: string, candidateTitles: string[]): boolean {
  const requestedVersions = versions(requestedTitle);
  return candidateTitles.some(title => [...versions(title)].some(version => !requestedVersions.has(version)));
}

export function titlesMatch(
  requestedSong: string,
  requestedArtist: string,
  candidateTitles: string[],
  candidateArtists: string[],
): boolean {
  const queryTitle = stripTitleCredits(requestedSong, requestedArtist);
  const candidateArtist = candidateArtists.join(', ');
  return candidateTitles.some(title => textMatches(stripTitleCredits(title, candidateArtist), queryTitle));
}

export function anyArtistMatches(
  requestedSong: string,
  requestedArtist: string,
  candidateTitles: string[],
  candidateArtists: string[],
): boolean {
  const wantedArtists = [...artistNames(requestedArtist), ...titleArtistCredits(requestedSong).flatMap(artistNames)];
  const returnedArtists = [...candidateArtists.flatMap(artistNames),
    ...candidateTitles.flatMap(titleArtistCredits).flatMap(artistNames)];
  return wantedArtists.some(wanted =>
    returnedArtists.includes(wanted) || candidateTitles.some(title => containsArtist(title, wanted)));
}

export function scoreCandidate(query: LyricsQuery, candidate: MatchCandidate): number | null {
  if (query.spotifyId && candidate.spotifyIds?.includes(query.spotifyId)) return 950;
  if (hasUnexpectedVersion(query.song, candidate.titles)) return null;

  const queryTitle = stripTitleCredits(query.song, query.artist);
  const candidateArtist = candidate.artists.join(', ');
  const candidateTitles = candidate.titles.map(title => stripTitleCredits(title, candidateArtist));
  const exactTitle = candidateTitles.some(title => normalizeMatchText(title) === normalizeMatchText(queryTitle));
  if (!candidateTitles.some(title => textMatches(title, queryTitle))) return null;
  const wantedArtists = [...artistNames(query.artist), ...titleArtistCredits(query.song).flatMap(artistNames)];
  const returnedArtists = [...candidate.artists.flatMap(artistNames),
    ...candidate.titles.flatMap(titleArtistCredits).flatMap(artistNames)];
  const artistMatch = wantedArtists.length > 0 && wantedArtists.every(wanted =>
    returnedArtists.includes(wanted) || candidate.titles.some(title => containsArtist(title, wanted))) &&
    returnedArtists.every(artist => wantedArtists.includes(artist) || containsArtist(query.song, artist));
  if (!artistMatch) return null;

  let score = (exactTitle ? 120 : 55) + 80;
  if (query.album && candidate.albums?.some(album => textMatches(album, query.album!))) score += 20;
  if (query.durationMs && candidate.durationMs) {
    const difference = Math.abs(query.durationMs - candidate.durationMs);
    if (difference <= 2000) score += 80;
    else if (difference <= 4000) score += 35;
    else if (difference > MAX_DURATION_DIFF_MS) return null;
  }
  return score;
}
