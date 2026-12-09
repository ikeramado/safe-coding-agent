/** The model of each role; the same in both arms. */
export const ROLE_MODELS = {
  coordinator: "claude-sonnet-5-5",
  writer: "claude-sonnet-5-5",
  reviewer: "claude-opus-5-5",
} as const;

/** The spend cap of one run of each role, in USD; the bare arm passes none. */
export const CAPS_USD = { coordinator: 0.25, writer: 0.25, reviewer: 0.5 } as const;

/** The most that one team run may be able to spend, in USD. */
export const TEAM_CAP_USD = 2.0;

/**
 * What a team of `parts` writers may spend: the coordinator, one writer for each part, the
 * reviewer, and one more writer that is kept for a restart.
 */
export function teamCapNeeded(parts: number): number {
  return CAPS_USD.coordinator + CAPS_USD.writer * parts + CAPS_USD.reviewer + CAPS_USD.writer;
}
