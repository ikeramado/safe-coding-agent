import { WebGLRenderer } from "three";
import { start } from "./night.js";
import { part, END, PRESS } from "./lights.js";
import { words } from "./words.js";
const root = document.documentElement, ease = (k) => k * k * (3 - 2 * k);
(async () => {
  if (!root.classList.contains("live")) return;
  try {
    await Promise.all(["500 40px Sofia", "800 40px Sofia"].map((f) => document.fonts.load(f)));
    const view = document.getElementById("view"), road = document.getElementById("road"), slack = document.getElementById("slack"), no = document.getElementById("no"), phone = innerWidth < innerHeight;
    const renderer = new WebGLRenderer({ canvas: view, antialias: true }); renderer.setPixelRatio(Math.min(devicePixelRatio, phone ? 2 : 1.75));
    const world = start(renderer), text = words(document);
    let unit = 1, at = 0, asked = false, before = 0, fixed = null;
    // the message opens out of its window, and goes back into it once decided
    const message = (t, c) => {
      const k = ease(part(t, 11.1, 11.45)) * (1 - ease(part(t, 13.4, 13.65))); slack.style.visibility = k > 0 ? "visible" : "hidden"; if (!k) return;
      const x = view.offsetLeft + c.at[0] - slack.offsetLeft - slack.offsetWidth / 2, y = view.offsetTop + c.at[1] - slack.offsetTop - slack.offsetHeight / 2;
      slack.style.transform = `translate3d(${(x * (1 - k)).toFixed(1)}px,${(y * (1 - k)).toFixed(1)}px,0) scale(${(0.1 + 0.9 * k).toFixed(3)})`; slack.style.opacity = Math.min(1, k * 3).toFixed(2);
      no.classList.toggle("down", t > PRESS - 0.12 && t < PRESS); slack.classList.toggle("done", t >= PRESS);
    };
    const tick = (now) => {
      asked = false; const goal = fixed ?? Math.min(scrollY / unit, END), dt = Math.min(50, now - before); before = now;
      at += (goal - at) * (1 - Math.exp(-dt / 70)); if (fixed !== null || Math.abs(goal - at) < 1e-4) at = goal;
      message(at, world.frame(at)); if (phone) view.style.opacity = (1 - part(at, 15.95, 16.15)).toFixed(2); text(at); if (at !== goal) wake();
    };
    const wake = () => { if (!asked) { asked = true; requestAnimationFrame(tick); } };
    const fit = () => { unit = (road.offsetHeight - innerHeight) / END; world.resize(view.clientWidth, view.clientHeight); wake(); };
    window.showMoment = (t) => { fixed = t; wake(); };
    addEventListener("scroll", wake, { passive: true }); addEventListener("resize", fit);
    view.addEventListener("webglcontextlost", () => root.classList.remove("live")); fit(); root.dataset.ready = "1";
  } catch (e) { console.error(e); root.classList.remove("live"); }
})();
