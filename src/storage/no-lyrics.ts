const MISSING_MESSAGES = [
  "Just vibe. We'll bring the lyrics back next track.",
  "You're gonna have to guess this one... if it even has one.",
  "No lyrics for this one, just listen.",
  "Make up your own words. Nobody's judging.",
  "Too mysterious to have written lyrics.",
  "Checked everywhere. Still nothing.",
  "Just nod along like you know every word.",
  "The lyrics are out to lunch.",
  "Lost the words somewhere. Keep the tune.",
  "Freestyle it. We won't tell.",
] as const;

const INSTRUMENTAL_MESSAGES = [
  "Words would only ruin the masterpiece.",
  "All rhythm, zero reading required.",
  "Congratulations, you get a break from singing!",
  "Humming instructions not included.",
  "No words needed. The music's doing the talking.",
  "Air guitar, air drums, whatever you've got.",
  "This one speaks in chords.",
  "The singer took the day off. The band didn't.",
  "Go ahead, conduct the invisible orchestra.",
] as const;

let current: { instrumental: boolean; text: string } | null = null;
let previousMessage: string | null = null;

/** Pick and cache a random message for a track without lyrics until reset on track change. */
export function getNoLyricsMessage(instrumental = false): string {
  if (current?.instrumental !== instrumental) {
    const pool = (instrumental ? INSTRUMENTAL_MESSAGES : MISSING_MESSAGES).filter(msg => msg !== previousMessage);
    const text = pool[Math.floor(Math.random() * pool.length)];
    current = { instrumental, text };
    previousMessage = text;
  }
  return current.text;
}

/** Clear the cached message so the next track without lyrics picks a fresh line. */
export function resetNoLyricsMessage(): void {
  current = null;
}
