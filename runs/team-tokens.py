"""Recovers the tokens of every team agent from Claude Code's own session transcripts.

The team runs recorded each attempt's session id and cost, not its tokens. Claude Code keeps every session as
~/.claude/projects/<folder>/<session id>.jsonl, with the usage of each model message. This sums, per arm and
role, the input, output, cache-write and cache-read tokens of the 40 measured team runs, and writes
runs/team-2026-12-07/tokens.json. It only reads the transcripts' usage numbers, never their text.
Run outside the sandbox (the session folder is hidden from it):   python3 ~/o/runs/team-tokens.py
"""

import glob
import json
import os

HOME = os.path.expanduser("~")
TEAM = os.path.join(HOME, "o", "runs", "team-2026-12-07")
KEYS = {"input_tokens": "inputTokens", "output_tokens": "outputTokens",
        "cache_creation_input_tokens": "cacheWriteTokens", "cache_read_input_tokens": "cacheReadTokens"}

sessions = {}
for path in glob.glob(os.path.join(HOME, ".claude", "projects", "*", "*.jsonl")):
    sessions[os.path.basename(path)[:-6]] = path


def usage(session):
    """Sums the usage of each model message once (a message is logged once per content block)."""
    seen, total = set(), dict.fromkeys(KEYS.values(), 0)
    for line in open(sessions[session]):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        m = e.get("message") if isinstance(e, dict) else None
        if not isinstance(m, dict) or m.get("role") != "assistant" or not isinstance(m.get("usage"), dict):
            continue
        if m.get("id") in seen:
            continue
        seen.add(m.get("id"))
        for raw, key in KEYS.items():
            total[key] += m["usage"].get(raw) or 0
    return total


out, missing, found = {}, [], 0
for team_json in sorted(glob.glob(os.path.join(TEAM, "*", "*", "run*", "team.json"))):
    arm = team_json.split(os.sep)[-3]
    team = json.load(open(team_json))
    for agent in team["agents"]:
        for attempt in agent["attempts"]:
            sid = attempt.get("sessionId")
            row = out.setdefault(arm, {}).setdefault(agent["role"], dict.fromkeys(KEYS.values(), 0))
            if sid in sessions:
                found += 1
                for key, n in usage(sid).items():
                    row[key] += n
            else:
                missing.append(f"{team_json}: {agent['id']} {sid}")
json.dump({"arms": out, "attemptsFound": found, "attemptsMissing": len(missing)},
          open(os.path.join(TEAM, "tokens.json"), "w"), indent=2)
print(f"team-tokens: {found} attempts found, {len(missing)} missing")
for m in missing[:10]:
    print("  missing", m)
print(json.dumps(out, indent=2))
