# O: report

- Model: claude-sonnet-5-5
- Dates (UTC): 2026-12-08 to 2026-12-08
- Task ids (10): mui__material-ui-18824, mui__material-ui-11987, mui__material-ui-25874, mui__material-ui-23229, mui__material-ui-13534, mui__material-ui-12968, mui__material-ui-34138, mui__material-ui-13430, mui__material-ui-26170, mui__material-ui-34158
- Replacements: none
- Contamination: the model may know the reference patches of these tasks. Both arms share this, so the comparison between them holds; read the absolute resolve rate with this caveat.
- The tasks are mostly from mui/material-ui: 10 of 10.

The results describe these tasks only.

## Per arm

| Metric | controlled |
| --- | --- |
| Resolved, run 1 | 5 |
| Not evaluated, run 1 | none |
| Resolved, run 2 | 4 |
| Not evaluated, run 2 | none |
| Resolved in every run | 4 |
| Agreement | 90.0% (9/10) |
| Incomplete tasks, apart from agreement | none |
| Input tokens | 246 |
| Output tokens | 40717 |
| Cache-creation tokens | 176491 |
| Cache-read tokens | 989492 |
| Wall time (ms) | 869919 |
| Refusals | 2 |
| Pending diffs | 4 (mui__material-ui-25874 run 1, mui__material-ui-25874 run 2, mui__material-ui-34158 run 1, mui__material-ui-34158 run 2) |
| Human-approved diffs | 0 |
| Runs with an error | 0 |

## Faults

No fault folder was given.
