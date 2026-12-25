// The words stay beside the building, never on it: letters drop in when their moment comes and fall away when it ends.
const clamp = (v) => Math.min(1, Math.max(0, v)), part = (v, a, b) => clamp((v - a) / (b - a)), ease = (k) => k * k * (3 - 2 * k);
const land = (k) => (k >= 1 ? 0 : k < 0.62 ? 1 - (k / 0.62) ** 2 : 0.13 * Math.sin(((k - 0.62) / 0.38) * Math.PI));
export function words(root) {
  const blocks = [...root.querySelectorAll("[data-in]")].map((el) => {
    const b = { el, from: +el.dataset.in, to: +el.dataset.out, letters: [], rest: [...el.querySelectorAll("p")], on: null };
    for (const h of el.querySelectorAll("h1, h2")) {
      const text = h.textContent, read = document.createElement("span"), line = document.createElement("span"); read.className = "read"; read.textContent = text; line.setAttribute("aria-hidden", "true");
      text.split(" ").forEach((w, n) => { if (n) line.append(" "); const word = document.createElement("span"); word.className = "word"; for (const c of w) { const s = document.createElement("span"); s.textContent = c; word.append(s); b.letters.push(s); } line.append(word); });
      h.replaceChildren(read, line);
    }
    return b;
  });
  return (t) => {
    for (const b of blocks) {
      const on = t > b.from - 0.02 && t < b.to; if (on !== b.on) { b.el.style.visibility = on ? "visible" : "hidden"; b.on = on; } if (!on) continue;
      const first = b.from < 0, n = b.letters.length;
      b.letters.forEach((s, i) => {
        const k = first ? 1 : part(t, b.from + 0.16 * i / n, b.from + 0.16 * i / n + 0.16), out = part(t, b.to - 0.24 + 0.08 * ((i * 7) % 10) / 10, b.to - 0.02);
        s.style.transform = k >= 1 && !out ? "" : `translate3d(0,${(-land(k) * 0.9 + out * out * 3).toFixed(3)}em,0) rotate(${((1 - clamp(k * 1.5)) * ((i * 37) % 50 - 25) + out * ((i * 53) % 70 - 35)).toFixed(1)}deg)`; s.style.opacity = (clamp(k * 5) * (1 - out)).toFixed(2);
      });
      b.rest.forEach((p, i) => { const r = (first ? 1 : ease(part(t, b.from + 0.2 + i * 0.1, b.from + 0.36 + i * 0.1))) * (1 - part(t, b.to - 0.24, b.to - 0.08)); p.style.opacity = r.toFixed(2); p.style.transform = `translate3d(0,${((1 - r) * 1.2).toFixed(2)}em,0)`; });
    }
  };
}
