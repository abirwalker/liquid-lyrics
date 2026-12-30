import { Spring } from '@abirwalker/web-glass';
import { rubberBand, Thumb } from '../src/renderer/glass-thumb';

// Ported from rust-glass's own tests (widgets/thumb.rs, animation.rs), so the TypeScript port is held
// to the same numbers.
export function runGlassThumbChecks() {
  let checks = 0;
  function check(ok: unknown, message: string) {
    if (!ok) throw new Error(message);
    checks++;
  }
  const dt = 1 / 60;
  const run = (path: (t: number) => number, frames: number) => {
    const thumb = new Thumb();
    return Array.from({ length: frames }, (_, i) =>
      thumb.step(path(i * dt), { response: 0.085, damping: 0.95 }, true, { width: 37, height: 24 }, { width: 50, height: 34 }, dt));
  };
  const sweep = (t: number) => 200 + 120 * Math.sin(t * 6);

  const lifted = run(sweep, 120).slice(60);
  check(lifted.every(size => Math.abs(size.width * size.height / (50 * 34) - 1) < 0.02),
    'A lifted thumb keeps its area while it stretches');

  const widths = run(sweep, 240).slice(120).map(size => size.width);
  const widest = Math.max(...widths);
  const narrowest = Math.min(...widths);
  check(widest > 52 && narrowest < 48, `Turning around stretches and squeezes the thumb (${narrowest.toFixed(1)} to ${widest.toFixed(1)})`);
  check(widest < 50 * 1.17 && narrowest > 50 * 0.83, 'The stretch stays within its limit');

  check([-1e4, -10, 0, 3, 1e5].every(distance => Math.abs(rubberBand(distance, 12)) <= 12),
    'Rubber never gives more than its limit');

  const settling = new Spring();
  settling.set(100);
  let frames = 0;
  while (settling.step(240, { response: 0.38, damping: 0.86 }, dt) && frames < 600) frames++;
  check(settling.value === 240 && settling.velocity === 0 && frames < 120,
    'A spring settles exactly on its target and stops');
  const fresh = new Spring();
  check(!fresh.step(50, { response: 0.38, damping: 0.86 }, dt) && fresh.value === 50,
    'A new spring starts at its first target instead of animating in from zero');

  const still = new Thumb();
  const rest = { width: 14, height: 8 };
  const up = { width: 30, height: 20 };
  for (let i = 0; i < 60; i++) still.step(80 + i * 4, { response: 0.085, damping: 0.92 }, true, rest, up, dt, true);
  const rigid = still.step(320, { response: 0.085, damping: 0.92 }, true, rest, up, dt, true);
  check(Math.abs(rigid.width / rigid.height - (rest.width + (up.width - rest.width) * rigid.lift) / (rest.height + (up.height - rest.height) * rigid.lift)) < 1e-9,
    'With reduced motion the thumb lifts without stretching');
  return { checks };
}
