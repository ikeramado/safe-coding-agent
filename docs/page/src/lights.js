// Which windows are lit at each moment t of the story. Each window is one of the 40 real changes in data.js.
import { JOBS } from "./data.js";
const clamp = (v) => Math.min(1, Math.max(0, v)), ease = (k) => k * k * (3 - 2 * k), mix = (a, b, k) => a + (b - a) * k;
export const part = (v, a, b) => clamp((v - a) / (b - a));
export const END = 17, PRESS = 12.9, ASKED = 4, LOCKED = 19; // ASKED: the window of the change shown in Slack; LOCKED: the one that shows the password
const COLS = 8, ROWS = 5, PX = 1.45, PY = 1.5, LOBBY = 2.4, WIDE = COLS * PX + 0.6, HIGH = LOBBY + ROWS * PY + 0.4;
export const spot = (i) => [((i % COLS) - (COLS - 1) / 2) * PX, LOBBY + (ROWS - 1 - Math.floor(i / COLS) + 0.5) * PY];

const HELD = JOBS.flatMap(([, held], i) => (held ? [i] : []));
/** The state of each window at t: how lit, how calm (safe, nobody needed), whether the red light passes, and whether it shows the password. */
export function windowAt(i, t) {
  const held = HELD.indexOf(i), n = (i * 17) % 40; // they go off in no order, as people leave
  const off = ease(part(t, 0.8 + n * 0.014, 0.95 + n * 0.014)), back = ease(part(t, 9.4 + n * 0.004, 9.54 + n * 0.004));
  let lit = Math.max(1 - off, back), calm = 0;
  if (held < 0) { calm = ease(part(t, 9.8 + n * 0.014, 10 + n * 0.014)); lit *= 1 - calm; }
  else { const at = i === ASKED ? 13.6 : 14.7 + held * 0.13, done = ease(part(t, at, at + 0.2)); lit *= 1 - done; calm = done; } // each one goes off when somebody decides
  const row = Math.floor(i / COLS), red = i % COLS === 4 && t < 2.7 ? Math.max(0, 1 - Math.abs(t - (1.75 + row * 0.15)) / 0.13) : 0;
  return { lit, calm, red, vault: i === LOCKED ? ease(part(t, 6.1, 6.4)) * (1 - ease(part(t, 7.95, 8.15))) : 0 };
}
export { clamp, ease, mix, COLS, ROWS, PX, PY, LOBBY, WIDE, HIGH };
