import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parsePythonStringList } from "./dataset.ts";

export const ROWS_URL =
  "https://datasets-server.huggingface.co/rows?dataset=AmazonScience%2FSWE-PolyBench_Verified&config=default&split=test";
export const PAGE_LENGTH = 100;
/** The fetch fails if the dataset is not complete after this many pages. */
export const MAX_PAGES = 50;
/** Limit for one page request, body included. */
export const PAGE_TIMEOUT_MS = 60_000;

/** The part of `fetch` this module uses. */
export type FetchFn = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface FetchResult {
  rows: number;
  /** SHA-256, in hex, of the bytes written. */
  sha256: string;
}

interface Page {
  rows: { row: Record<string, unknown>; truncated_cells?: unknown[] }[];
  num_rows_total: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPage(body: unknown, offset: number): Page {
  if (
    !isObject(body) ||
    !Array.isArray(body.rows) ||
    !Number.isInteger(body.num_rows_total) ||
    !body.rows.every((entry) => isObject(entry) && isObject(entry.row))
  ) {
    throw new Error(`fetch: unexpected response shape at offset ${offset}`);
  }
  return body as unknown as Page;
}

function toLine(entry: Page["rows"][number]): string {
  const row = { ...entry.row };
  const id = String(row.instance_id);
  // A truncated cell would silently change the snapshot.
  if (entry.truncated_cells !== undefined && entry.truncated_cells.length > 0) {
    throw new Error(`fetch: ${id}: truncated cells: ${entry.truncated_cells.join(", ")}`);
  }
  for (const field of ["F2P", "P2P"]) {
    const value = row[field];
    if (typeof value !== "string") throw new Error(`fetch: ${id}: ${field} is not a string`);
    try {
      row[field] = parsePythonStringList(value);
    } catch (error) {
      throw new Error(`fetch: ${id}: ${field}: ${(error as Error).message}`);
    }
  }
  return `${JSON.stringify(row)}\n`;
}

/**
 * Pages through the rows API and writes one JSON row per line to `outPath`.
 * `outPath` is only touched by the final rename, so a failure leaves it as it was.
 */
export async function fetchDataset(fetchFn: FetchFn, outPath: string): Promise<FetchResult> {
  const lines: string[] = [];
  let offset = 0;
  let total = Number.POSITIVE_INFINITY;
  for (let pages = 0; offset < total; pages++) {
    if (pages === MAX_PAGES) throw new Error(`fetch: not complete after ${MAX_PAGES} pages`);
    const response = await fetchFn(`${ROWS_URL}&offset=${offset}&length=${PAGE_LENGTH}`, {
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`fetch: HTTP ${response.status} at offset ${offset}`);
    const page = asPage(await response.json(), offset);
    total = page.num_rows_total;
    if (page.rows.length === 0 && offset < total) {
      throw new Error(`fetch: empty page at offset ${offset} of ${total}`);
    }
    for (const entry of page.rows) lines.push(toLine(entry));
    offset += page.rows.length;
  }

  const content = lines.join("");
  mkdirSync(dirname(outPath), { recursive: true });
  const tempPath = `${outPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, content);
    renameSync(tempPath, outPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return { rows: lines.length, sha256: createHash("sha256").update(content, "utf8").digest("hex") };
}
