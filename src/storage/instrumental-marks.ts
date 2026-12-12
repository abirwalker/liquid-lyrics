import type { LyricsResult } from '../types/types';

// Kept apart from the lyrics cache so a user's mark never expires and survives cache clears.
const STORAGE_KEY = 'liquid-lyrics:instrumental-tracks';
export const MARKED_INSTRUMENTAL_SOURCE = 'user';

function readMarks(): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter(id => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export function isMarkedInstrumental(spotifyId: string | undefined): boolean {
  return spotifyId !== undefined && readMarks().has(spotifyId);
}

export function setMarkedInstrumental(spotifyId: string, marked: boolean): void {
  const marks = readMarks();
  if (marked) marks.add(spotifyId);
  else marks.delete(spotifyId);
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...marks]));
}

export function countMarkedInstrumental(): number {
  return readMarks().size;
}

export function clearMarkedInstrumental(): void {
  localStorage.removeItem(STORAGE_KEY);
}

export function markedInstrumentalResult(): LyricsResult {
  return { source: MARKED_INSTRUMENTAL_SOURCE, instrumental: true, lines: [] };
}
