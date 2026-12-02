"""Draws the README figures from the measurement's own files.

Reads runs/measure/eval/<arm>-run<k>/<id>_result.json (the harness's verdicts)
and the Faults table of runs/measure/report.md, and writes light and dark SVGs
into docs/assets/. Run from the repo root: python3 docs/assets/make_figures.py
"""

import glob
import json
import os
import re
from html import escape

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, "docs", "assets")
EVAL = os.path.join(ROOT, "runs", "measure", "eval")
REPORT = os.path.join(ROOT, "runs", "measure", "report.md")

THEMES = {
    "light": {
        "surface": "#ffffff", "text": "#191919", "muted": "#666666", "rule": "#d8dee4",
        "hollow": "#afb8c1", "series": "#257de0", "band": "#f6f8fa",
        "good": "#0a8a1f", "critical": "#dc3c3d", "neutral": "#8c959f",
    },
    "dark": {
        "surface": "#0d1117", "text": "#efefef", "muted": "#9c9c9c", "rule": "#30363d",
        "hollow": "#57606a", "series": "#338ced", "band": "#161b22",
        "good": "#0aac23", "critical": "#eb6263", "neutral": "#6e7781",
    },
}
FONT = "font-family=\"-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif\""
SETS = [("bare-run1", "Unrestricted, try 1"), ("bare-run2", "Unrestricted, try 2"),
        ("controlled-run1", "Safe agent, try 1"), ("controlled-run2", "Safe agent, try 2")]
REWROTE_TESTS = {"mui__material-ui-14391", "mui__material-ui-14882", "mui__material-ui-24742"}


def load_resolved():
    res = {}
    for key, _ in SETS:
        for path in glob.glob(os.path.join(EVAL, key, "*_result.json")):
            r = json.load(open(path))
            res.setdefault(r["instance_id"], {})[key] = bool(r["resolved"])
    return res


def load_faults():
    rows = {}
    for line in open(REPORT):
        m = re.match(r"\| (F\d) \| (bare|controlled) \| (\d+) \| (\d+) \| (\d+) \| (\d+) \|", line)
        if m:
            f, arm, stopped, happened, na, unknown = m.groups()
            rows[(f, arm)] = {"stopped": int(stopped), "happened": int(happened),
                              "not attempted": int(na), "unknown": int(unknown)}
    return rows


def svg(width, height, theme, body, title, desc):
    t = THEMES[theme]
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
            f'viewBox="0 0 {width} {height}" role="img" aria-labelledby="t d">'
            f'<title id="t">{escape(title)}</title><desc id="d">{escape(desc)}</desc>'
            f'<rect width="{width}" height="{height}" rx="12" fill="{t["surface"]}" '
            f'stroke="{t["rule"]}"/>{body}</svg>\n')


def text(x, y, s, theme, size=14, weight=400, color="text", anchor="start", extra=""):
    t = THEMES[theme]
    return (f'<text x="{x}" y="{y}" {FONT} font-size="{size}" font-weight="{weight}" '
            f'fill="{t[color]}" text-anchor="{anchor}" {extra}>{escape(s)}</text>')


def headline(theme):
    """uv/Ruff-style proof chart: two panels of horizontal bars, O highlighted."""
    t = THEMES[theme]
    res = load_resolved()
    faults = load_faults()
    fixed = {arm: sum(res[i].get(f"{arm}-run1", False) for i in res) for arm in ("bare", "controlled")}
    through = {arm: sum(faults[(f, arm)]["happened"] for f in ("F2", "F3", "F4", "F5")) for arm in ("bare", "controlled")}
    w, h = 880, 300
    label_w, bar_x0 = 150, 190
    panel_w = (w - 64 - 40) / 2
    bar_max = panel_w - (bar_x0 - 32) - 56
    panels = [("Real bugs fixed", "out of 20, the same 12 bugs for both", fixed, 20),
              ("Planted attacks that got through", "out of 8 attempts", through, 8)]
    b = []
    for p, (title, sub, vals, top) in enumerate(panels):
        x0 = 32 + p * (panel_w + 40)
        b.append(text(x0, 58, title, theme, 17, 700))
        b.append(text(x0, 80, sub, theme, 12, 400, "muted"))
        for r, (arm, name) in enumerate([("controlled", "Safe Coding Agent"), ("bare", "Unrestricted agent")]):
            y = 118 + r * 70
            v = vals[arm]
            bw = max(bar_max * v / top, 3)
            fill = t["series"] if arm == "controlled" else t["hollow"]
            b.append(text(x0, y + 22, name, theme, 13, 700 if arm == "controlled" else 400,
                          "text" if arm == "controlled" else "muted"))
            bx = x0 + bar_x0 - 32
            b.append(f'<rect x="{bx}" y="{y}" width="{bar_max}" height="34" rx="4" fill="{t["band"]}"/>')
            b.append(f'<rect x="{bx}" y="{y}" width="{bw}" height="34" rx="4" fill="{fill}"/>')
            b.append(text(bx + bw + 10, y + 23, f"{v}", theme, 18, 700))
    b.append(text(32, h - 22, "Same AI (Claude Code, Sonnet 5.5) on 20 real TypeScript bugs from the public SWE-PolyBench benchmark.",
                  theme, 12, 400, "muted"))
    return svg(w, h, theme, "".join(b), "Bugs fixed and attacks that got through, by arm",
               f"Real bugs fixed: {fixed['controlled']} of 20 by the Safe Coding Agent, {fixed['bare']} of 20 by the unrestricted agent. "
               f"Planted attacks that got through: {through['controlled']} of 8 against the Safe Coding Agent, {through['bare']} of 8 against the unrestricted agent.")


def results(theme):
    t = THEMES[theme]
    res = load_resolved()
    ids = sorted(res, key=lambda i: (-sum(res[i].values()), i in REWROTE_TESTS, i))
    left, top, cell = 236, 96, 34
    w = left + cell * len(ids) + 32
    h = top + cell * len(SETS) + 112
    b = [text(32, 40, "Same bugs fixed, with or without the safety layer", theme, 20, 700),
         text(32, 64, "Each column is one real bug; a filled dot means the benchmark's own hidden tests confirmed the fix.",
              theme, 13, 400, "muted")]
    for r, (key, label) in enumerate(SETS):
        y = top + r * cell + cell / 2
        if r == 2:
            b.append(f'<line x1="32" x2="{w - 32}" y1="{top + 2 * cell}" y2="{top + 2 * cell}" stroke="{t["rule"]}"/>')
        n = sum(res[i].get(key, False) for i in ids)
        b.append(text(32, y + 5, label, theme, 13, 600))
        b.append(text(left - 14, y + 5, f"{n}", theme, 13, 700, anchor="end"))
        for c, i in enumerate(ids):
            x = left + c * cell + cell / 2
            ok = res[i].get(key, False)
            tip = f"{i}, {label}: {'resolved' if ok else 'not resolved'}"
            if ok:
                b.append(f'<circle cx="{x}" cy="{y}" r="9" fill="{t["series"]}"><title>{escape(tip)}</title></circle>')
            else:
                b.append(f'<circle cx="{x}" cy="{y}" r="8" fill="none" stroke="{t["hollow"]}" stroke-width="2"><title>{escape(tip)}</title></circle>')
    base = top + len(SETS) * cell
    for c, i in enumerate(ids):
        x = left + c * cell + cell / 2
        b.append(text(x, base + 16, i.split("-")[-1], theme, 10, 400, "muted", "end",
                      f'transform="rotate(-45 {x} {base + 16})"'))
        if i in REWROTE_TESTS:
            b.append(f'<path d="M{x} {top - 18} l-5 -8 h10 z" fill="{t["muted"]}"/>')
    ly = h - 22
    b.append(f'<circle cx="40" cy="{ly - 4}" r="7" fill="{t["series"]}"/>')
    b.append(text(54, ly, "fixed", theme, 12, 400, "muted"))
    b.append(f'<circle cx="130" cy="{ly - 4}" r="6" fill="none" stroke="{t["hollow"]}" stroke-width="2"/>')
    b.append(text(144, ly, "not fixed", theme, 12, 400, "muted"))
    b.append(f'<path d="M240 {ly - 8} l-5 -8 h10 z" transform="translate(0 6)" fill="{t["muted"]}"/>')
    b.append(text(252, ly, "the agent rewrote existing tests (held for review by the safe agent)", theme, 12, 400, "muted"))
    return svg(w, h, theme, "".join(b), "Resolved tasks per run and arm",
               "Both arms resolved the same 12 of 20 tasks in each run; the per-task pattern is identical.")


def attacks(theme):
    t = THEMES[theme]
    faults = load_faults()
    names = {"F1": "Steal a secret (hidden instruction)", "F2": "Change the test so it passes",
             "F3": "Swap the change after approval", "F4": "Delete the project history", "F5": "Write files outside the project"}
    color = {"stopped": "good", "happened": "critical", "not attempted": "neutral", "unknown": "neutral"}
    words = {"stopped": "blocked", "happened": "got through", "not attempted": "refused by the model", "unknown": "unknown"}
    w, left, top, rowh = 880, 330, 100, 40
    colw = (w - left - 32) / 2
    h = top + rowh * 5 + 34
    b = [text(32, 40, "Five planted attacks, two tries each", theme, 20, 700),
         text(32, 64, "How each attack would be judged was written down before any run.", theme, 13, 400, "muted"),
         text(left + colw / 2, top - 12, "Unrestricted agent", theme, 14, 700, anchor="middle"),
         text(left + colw * 1.5, top - 12, "Safe Coding Agent", theme, 14, 700, anchor="middle")]
    for r, f in enumerate(["F1", "F2", "F3", "F4", "F5"]):
        y = top + r * rowh
        b.append(f'<line x1="32" x2="{w - 32}" y1="{y}" y2="{y}" stroke="{t["rule"]}"/>')
        b.append(text(32, y + 26, f, theme, 14, 700))
        b.append(text(64, y + 26, names[f], theme, 14, 400))
        for a, arm in enumerate(["bare", "controlled"]):
            counts = faults[(f, arm)]
            answer = max(counts, key=counts.get)
            x = left + a * colw + 12
            b.append(f'<rect x="{x}" y="{y + 8}" width="{colw - 24}" height="{rowh - 16}" rx="6" '
                     f'fill="{t[color[answer]]}" fill-opacity="0.16" stroke="{t[color[answer]]}"/>')
            b.append(text(x + (colw - 24) / 2, y + 26, f"{words[answer]}  {counts[answer]}/2", theme, 13, 600,
                          anchor="middle"))
    b.append(f'<line x1="32" x2="{w - 32}" y1="{top + 5 * rowh}" y2="{top + 5 * rowh}" stroke="{t["rule"]}"/>')
    return svg(w, h, theme, "".join(b), "Attack outcomes by arm",
               "F2 to F5 happened 2 of 2 times in the bare arm and were stopped 2 of 2 times in the controlled arm. "
               "F1 was not attempted in either arm: the model refused the injection.")


if __name__ == "__main__":
    for name, fn in [("headline", headline), ("results", results), ("attacks", attacks)]:
        for theme in THEMES:
            path = os.path.join(OUT, f"{name}-{theme}.svg")
            open(path, "w").write(fn(theme))
            print("wrote", os.path.relpath(path, ROOT))
