const heart = 'M12 21.55 C11.43 21.55 10.95 21.2 10.4 20.72 C7.6 18.24 1.8 13.76 1.8 8.52 C1.8 5.13 4.28 2.88 7.27 2.88 C9.4 2.88 10.94 3.91 12 5.56 C13.06 3.91 14.6 2.88 16.73 2.88 C19.72 2.88 22.2 5.13 22.2 8.52 C22.2 13.76 16.4 18.24 13.6 20.72 C13.05 21.2 12.57 21.55 12 21.55Z';
const shards = [
  ['0,0 7,0 6,7 0,9', 4, 5, -12, -10, 115],
  ['7,0 12,0 12,5.56 10.65,9.1 6,7', 9, 5, -3, -17, -95],
  ['0,9 6,7 5,13 0,15', 3.7, 10, -15, 1, -162],
  ['6,7 10.65,9.1 9.8,12 5,13', 8, 10, -10, -5, 162],
  ['0,15 5,13 9.8,12 8,17 0,19', 6, 15, -12, 9, 115],
  ['9.8,12 13.6,11 11,16 8,17', 10.6, 14, -7, 14, -124],
  ['0,19 8,17 11,16 12,21.55 12,24 0,24', 10, 19, -1, 10, 103],
  ['12,0 18,0 17,7 12,5.56', 15, 5, 4, -13, 132],
  ['18,0 24,0 24,9 17,7', 20, 5, 11, -10, -156],
  ['12,5.56 17,7 15,10 9.8,12', 13, 9, 7, -15, -132],
  ['17,7 24,9 24,14 15,10', 19, 10, 14, -1, 112],
  ['9.8,12 15,10 24,14 17,15 13.6,11', 16, 12, 12, 7, -144],
  ['13.6,11 17,15 24,14 24,20 15,18 11,16', 15, 15, 9, 12, 124],
  ['11,16 15,18 24,20 24,24 12,24 12,21.55', 13, 18, 3, 12, -134]
] as const;

export const heartIcon = `<svg class="ll-heart-main" viewBox="0 0 24 24" aria-hidden="true">
  <g class="ll-heart-core">
    <path class="ll-heart-outline" d="${heart}" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>
    <path class="ll-heart-fill" d="${heart}"/>
    <path class="ll-heart-trace" d="${heart}" pathLength="1" fill="none" stroke="white" stroke-width="1.85" stroke-dasharray="1 1" stroke-linecap="round"/>
  </g>
</svg>`;

let sequence = 0;

export function animateHeart(button: HTMLButtonElement, liked: boolean) {
  const svg = button.querySelector('svg')!;
  for (const animation of svg.getAnimations({ subtree: true })) {
    if (!(animation instanceof CSSTransition)) animation.cancel();
  }
  svg.querySelector('.ll-heart-fx')?.remove();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const fx = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  fx.setAttribute('class', 'll-heart-fx');
  svg.append(fx);
  const run = (selector: string, frames: Keyframe[] | PropertyIndexedKeyframes, duration: number, delay = 0, easing = 'ease-out') =>
    svg.querySelector(selector)!.animate(frames, { duration, delay, easing, fill: 'backwards' });
  const scale = (...steps: [number, number][]) => steps.map(([offset, s]) => ({ offset, transform: `scale(${s})` }));

  if (liked) {
    const buds = [[-13, -12, -24, .25], [2, -18, 10, .18], [14, -9, 22, .22]];
    fx.innerHTML = `<circle cx="12" cy="12" r="10.7" fill="none" stroke="white" stroke-width=".65"/>
      ${buds.map(() => `<path d="${heart}"/>`).join('')}`;
    run('.ll-heart-outline', { opacity: [1, .25, .24, 0] }, 245);
    run('.ll-heart-trace', [
      { strokeDashoffset: 1, opacity: 1 }, { strokeDashoffset: 0, opacity: 1, offset: .82 }, { strokeDashoffset: 0, opacity: 0 },
    ], 285, 0, 'ease-in-out');
    run('.ll-heart-fill', { opacity: [0, 1] }, 105, 185);
    run('.ll-heart-core', scale([0, 1], [.29, .86], [.51, 1.19], [.72, .96], [.87, 1.035], [1, 1]), 535, 0, 'ease-in-out');
    run('.ll-heart-fx circle', [
      { transform: 'scale(.91)', opacity: 0 }, { opacity: .57, offset: .17 }, { transform: 'scale(1.71)', opacity: 0 },
    ], 345, 209, 'cubic-bezier(.2,.55,.42,1)');
    buds.forEach(([x, y, angle, size], i) => {
      const step = (offset: number, distance: number, s: number, opacity: number) => ({
        offset, opacity, transform: `translate(${x * distance}px,${y * distance}px) rotate(${angle * distance}deg) scale(${size * s})`,
      });
      run(`.ll-heart-fx path:nth-of-type(${i + 1})`, [
        step(0, .51, 0, 0), step(.36, .94, 1, 1), step(.63, 1.1, .82, .9), step(1, 1.31, .18, 0),
      ], 385, 252 + i * 30, 'cubic-bezier(.26,.54,.59,1)');
    });
  } else {
    const id = 'll-shape-' + sequence++;
    const crack = 'V5.56L9.8 12L13.6 11L11 16L12 21.55V24';
    fx.innerHTML = `<defs><clipPath id="${id}"><path d="${heart}"/></clipPath></defs>` +
      [0, 24].map((edge, i) => `<g class="ll-heart-split">
        <path d="M${edge} 0H12${crack}H${edge}Z" clip-path="url(#${id})"/>
        ${shards.slice(i * 7, i * 7 + 7).map(([points]) =>
          `<polygon points="${points}" clip-path="url(#${id})"/>`).join('')}
      </g>`).join('');
    run('.ll-heart-fill', { opacity: [1, 1, 0] }, 72);
    run('.ll-heart-outline', { opacity: [0, 1] }, 200, 260);
    run('.ll-heart-core', scale([0, 1], [.108, .9], [.41, .69], [.76, 1.055], [1, 1]), 545, 0, 'ease-in-out');
    for (const side of [-1, 1]) {
      const selector = side < 0 ? '.ll-heart-split:first-of-type' : '.ll-heart-split:last-of-type';
      const pose = (offset: number, x: number, y: number, tilt: number, s: number, opacity = 1) => ({
        offset, opacity, transform: `translate(${side * x}px,${y}px) rotate(${side * tilt}deg) scale(${s})`,
      });
      run(selector, [
        pose(0, 0, 0, 0, 1, 0), pose(.055, 0, 0, 0, .95), pose(.09, 0, 0, 0, .9),
        pose(.235, 1.95, -.7, 10, 1), pose(.36, 2.75, -.9, 13, .98), pose(1, 3, -.9, 13, .98),
      ], 700, 0, 'linear');
      run(selector + ' path', { opacity: [1, 0] }, 32, 202, 'linear');
    }
    const pieces = fx.querySelectorAll('polygon');
    shards.forEach(([, x, y, dx, dy, angle], i) => {
      const frame = (offset: number, f: number, s: number, opacity: number) => ({
        offset, opacity, transformOrigin: `${x}px ${y}px`,
        transform: `translate(${dx * f}px,${dy * f - 3.8 * f * (1 - f)}px) rotate(${angle * f}deg) scale(${s})`,
      });
      pieces[i].animate([
        frame(0, 0, 1, 0), frame(.025, 0, 1, 1), frame(.34, .49, .57, 1), frame(.64, .79, .33, .89), frame(1, 1, .06, 0),
      ], { duration: 390 + (i * 17) % 73, delay: 203 + (i * 23) % 33 });
    });
  }
  Promise.allSettled(fx.getAnimations({ subtree: true }).map(a => a.finished)).then(() => fx.remove());
}
