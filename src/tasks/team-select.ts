import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { gitHeaderPaths } from "../gate/diff.ts";
import { loadDataset, type TaskRow } from "./dataset.ts";
import { CATEGORY, EXCLUDED_REPOS, hashOrder, LANGUAGE, sha256, type LockOptions } from "./select.ts";

export const TEAM_RULE_VERSION = "team-1";
export const TEAM_CATEGORIES: readonly string[] = [CATEGORY, "Feature"];
export const MIN_FILES = 3;
export const MIN_DIRECTORIES = 2;

export interface TeamLock {
  ruleVersion: string;
  seed: number;
  total: number;
  datasetSha256: string;
  ids: string[];
  replacements: string[];
  idsHash: string;
}

/** The files a patch changes: the new path of each `diff --git` header, once each. */
function changedFiles(row: TaskRow): string[] {
  const files = new Set<string>();
  for (const match of row.patch.matchAll(/^diff --git (.*)$/gm)) {
    const paths = gitHeaderPaths(match[1] as string);
    const last = paths[paths.length - 1];
    if (last === undefined || last === "") {
      throw new Error(`select-team: ${row.instance_id}: cannot read a diff --git header`);
    }
    files.add(last);
  }
  return [...files];
}

function isEligible(row: TaskRow): boolean {
  if (row.language !== LANGUAGE) return false;
  if (!TEAM_CATEGORIES.includes(row.task_category)) return false;
  if (EXCLUDED_REPOS.includes(row.repo)) return false;
  const files = changedFiles(row);
  if (files.length < MIN_FILES) return false;
  return new Set(files.map((file) => posix.dirname(file))).size >= MIN_DIRECTORIES;
}

/** The eligible ids in hash order. */
export function teamEligible(rows: readonly TaskRow[], seed: number): string[] {
  const ids = rows.filter(isEligible).map((row) => row.instance_id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("select-team: two eligible rows share an instance_id");
  }
  return hashOrder(ids, seed);
}

/** Selects the team tasks from the dataset and writes the lock. An existing lock is kept unless `force`. */
export function writeTeamLock({ datasetPath, lockPath, seed, total, force }: LockOptions): TeamLock {
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`select-team: total must be a positive integer: ${total}`);
  }
  if (!force && existsSync(lockPath)) {
    throw new Error(`select-team: ${lockPath} already exists; pass --force to overwrite it`);
  }
  const dataset = loadDataset(datasetPath);
  const order = teamEligible(dataset.rows, seed);
  if (order.length < total) {
    throw new Error(`select-team: ${order.length} eligible rows, fewer than the total ${total}`);
  }
  const ids = order.slice(0, total);
  const lock: TeamLock = {
    ruleVersion: TEAM_RULE_VERSION,
    seed,
    total,
    datasetSha256: dataset.sha256,
    ids,
    replacements: order.slice(total),
    idsHash: sha256(JSON.stringify(ids)),
  };
  mkdirSync(dirname(lockPath), { recursive: true });
  const tempPath = `${lockPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(lock, null, 2)}\n`);
    renameSync(tempPath, lockPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return lock;
}
