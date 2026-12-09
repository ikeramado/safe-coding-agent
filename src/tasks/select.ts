import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadDataset, type TaskRow } from "./dataset.ts";

export const LANGUAGE = "TypeScript";
export const CATEGORY = "Bug Fix";
export const EXCLUDED_REPOS: readonly string[] = ["microsoft/vscode"];
export const DEFAULT_TOTAL = 20;
export const RULE_VERSION = 1;

export type Stratum = "A" | "B";

export interface Selection {
  ids: string[];
  /** The rest of each stratum, in the order replacements are taken. */
  replacements: Record<Stratum, string[]>;
  idsHash: string;
}

export interface Lock extends Selection {
  ruleVersion: number;
  seed: number;
  total: number;
  datasetSha256: string;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stratumOf(row: TaskRow): Stratum {
  const files = row.patch.match(/^diff --git /gm)?.length ?? 0;
  if (files === 0) throw new Error(`select: ${row.instance_id}: patch has no diff --git line`);
  return files === 1 ? "A" : "B";
}

export function hashOrder(ids: string[], seed: number): string[] {
  return ids
    .map((id) => ({ id, key: sha256(seed + ":" + id) }))
    .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
    .map(({ id }) => id);
}

/** The frozen selection rule, as `docs/preregistration.md` states it. */
export function select(rows: readonly TaskRow[], seed: number, total: number): Selection {
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`select: total must be a positive integer: ${total}`);
  }
  const eligible = rows.filter(
    (row) =>
      row.language === LANGUAGE &&
      row.task_category === CATEGORY &&
      !EXCLUDED_REPOS.includes(row.repo),
  );
  if (new Set(eligible.map((row) => row.instance_id)).size !== eligible.length) {
    throw new Error("select: two eligible rows share an instance_id");
  }
  if (eligible.length === 0) {
    throw new Error("select: stratum A and stratum B are empty: no eligible rows");
  }

  const strata: Record<Stratum, string[]> = { A: [], B: [] };
  for (const row of eligible) strata[stratumOf(row)].push(row.instance_id);
  strata.A = hashOrder(strata.A, seed);
  strata.B = hashOrder(strata.B, seed);

  // Largest remainder, in integers so that a tie is exact.
  const shareA = total * strata.A.length;
  const shareB = total * strata.B.length;
  const quota: Record<Stratum, number> = {
    A: Math.floor(shareA / eligible.length),
    B: Math.floor(shareB / eligible.length),
  };
  if (quota.A + quota.B < total) {
    quota[shareA % eligible.length >= shareB % eligible.length ? "A" : "B"] += 1;
  }
  for (const name of ["A", "B"] as const) {
    if (strata[name].length < quota[name]) {
      throw new Error(
        `select: stratum ${name} is too small: quota ${quota[name]}, size ${strata[name].length}`,
      );
    }
  }

  const ids = [...strata.A.slice(0, quota.A), ...strata.B.slice(0, quota.B)];
  return {
    ids,
    replacements: { A: strata.A.slice(quota.A), B: strata.B.slice(quota.B) },
    idsHash: sha256(JSON.stringify(ids)),
  };
}

export interface LockOptions {
  datasetPath: string;
  lockPath: string;
  seed: number;
  total: number;
  force: boolean;
}

/** Selects from the dataset and writes the lock. An existing lock is kept unless `force`. */
export function writeLock({ datasetPath, lockPath, seed, total, force }: LockOptions): Lock {
  if (!force && existsSync(lockPath)) {
    throw new Error(`select: ${lockPath} already exists; pass --force to overwrite it`);
  }
  const dataset = loadDataset(datasetPath);
  const { ids, replacements, idsHash } = select(dataset.rows, seed, total);
  const lock: Lock = {
    ruleVersion: RULE_VERSION,
    seed,
    total,
    datasetSha256: dataset.sha256,
    ids,
    replacements,
    idsHash,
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
