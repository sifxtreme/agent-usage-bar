import * as fs from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_SCHEMA, snapshotPath } from './constants.js';
import { clampPercent } from './format.js';

/**
 * @typedef {Object} Snapshot
 * @property {number} schema
 * @property {number} updatedAt              epoch ms this file was written
 * @property {number | null} fiveHour        used %, 0-100
 * @property {number | null} sevenDay        used %, 0-100
 * @property {number | null} fiveHourResetAt epoch ms
 * @property {number | null} sevenDayResetAt epoch ms
 */

/**
 * Validate a value parsed off disk into a Snapshot, or null if malformed.
 * Guards against a truncated/corrupt file being trusted as real data.
 * @param {unknown} raw
 * @returns {Snapshot | null}
 */
export function validateSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const o = /** @type {Record<string, unknown>} */ (raw);
  if (o.schema !== SNAPSHOT_SCHEMA) return null;
  if (typeof o.updatedAt !== 'number' || !Number.isFinite(o.updatedAt)) return null;

  const five = clampPercent(o.fiveHour);
  const seven = clampPercent(o.sevenDay);
  // A snapshot with neither percentage is not useful data.
  if (five === null && seven === null) return null;

  const num = (/** @type {unknown} */ v) =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  return {
    schema: SNAPSHOT_SCHEMA,
    updatedAt: o.updatedAt,
    fiveHour: five,
    sevenDay: seven,
    fiveHourResetAt: num(o.fiveHourResetAt),
    sevenDayResetAt: num(o.sevenDayResetAt),
  };
}

/**
 * Read and validate the snapshot. Returns null if missing or malformed.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Snapshot | null}
 */
export function readSnapshot(env = process.env) {
  try {
    const raw = fs.readFileSync(snapshotPath(env), 'utf8');
    return validateSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Merge one window (5 h or 7 d) of a new payload into the previous snapshot.
 * Used % only rises inside one window. Long-lived sessions keep sending the % they saw at their last API
 * reply (2026-12-09: sessions froze at 20, 31, 32, 36 and 69 for hours while the real figure was 87, and each
 * one overwrote usage.json when it rendered). A LOWER % with the same or an older reset time is stale: keep
 * the previous value. A newer reset time is a new window: accept it.
 * @param {number | null | undefined} prevPct
 * @param {number | null | undefined} prevReset
 * @param {number | null} pct
 * @param {number | null} reset
 * @returns {{ pct: number | null, resetAt: number | null }}
 */
export function mergeWindow(prevPct, prevReset, pct, reset) {
  const stale =
    pct !== null &&
    typeof prevPct === 'number' &&
    pct < prevPct &&
    (reset === null || typeof prevReset !== 'number' || reset <= prevReset);
  if (stale) return { pct: prevPct ?? null, resetAt: prevReset ?? null };
  return { pct: pct ?? prevPct ?? null, resetAt: reset ?? prevReset ?? null };
}

/**
 * Atomically write the snapshot (temp file + rename) with 0600 perms.
 *
 * Hardening: individual null fields fall back to the previous snapshot so we
 * never overwrite good data with a gap (a window may momentarily report null).
 * Callers must not pass a usage object where both percentages are null.
 *
 * @param {import('./parse.js').Usage} usage
 * @param {{ now?: number, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {Snapshot} the snapshot that was written
 */
export function writeSnapshot(usage, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const prev = readSnapshot(env);

  const five = mergeWindow(prev?.fiveHour, prev?.fiveHourResetAt, usage.fiveHour, usage.fiveHourResetAt);
  const seven = mergeWindow(prev?.sevenDay, prev?.sevenDayResetAt, usage.sevenDay, usage.sevenDayResetAt);

  /** @type {Snapshot} */
  const next = {
    schema: SNAPSHOT_SCHEMA,
    updatedAt: now,
    fiveHour: five.pct,
    sevenDay: seven.pct,
    fiveHourResetAt: five.resetAt,
    sevenDayResetAt: seven.resetAt,
  };

  const target = snapshotPath(env);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Unique-ish temp name without Date.now collisions across rapid renders.
  const tmp = path.join(dir, `.usage.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, target); // atomic within the same filesystem
  return next;
}

/**
 * Append one line to history.jsonl (next to the snapshot) when the usage changed since the last snapshot.
 * Asif 2026-11-16: "we want to track this as best as we can ... to understand where usage goes ... so we can
 * optimize later". The hourly copy in Cortana could only place a change within an hour; this records the
 * moment of every step, with the raw used_percentage (unrounded) and the session whose render saw it.
 * @param {Snapshot | null} prev  the snapshot before this render
 * @param {{ fiveHour: number|null, sevenDay: number|null, fiveHourResetAt: number|null, sevenDayResetAt: number|null }} usage
 * @param {{ now: number, env?: NodeJS.ProcessEnv, raw?: { five?: unknown, seven?: unknown }, sessionId?: unknown }} opts
 * @returns {boolean} true when a line was written
 */
export function appendHistoryIfChanged(prev, usage, opts) {
  // Compare with the last LOGGED line, not the snapshot: the snapshot keeps an old fiveHour when the payload
  // omits it, which made every render look like a change.
  const file = path.join(path.dirname(snapshotPath(opts.env)), 'history.jsonl');
  const last = lastLine(file);
  const changed =
    !last ||
    last.sevenDay !== usage.sevenDay ||
    last.fiveHour !== usage.fiveHour ||
    last.sevenDayResetAt !== usage.sevenDayResetAt;
  void prev;
  if (!changed) return false;
  const line = JSON.stringify({
    ts: opts.now,
    sevenDay: usage.sevenDay,
    fiveHour: usage.fiveHour,
    rawSeven: opts.raw?.seven ?? null,
    rawFive: opts.raw?.five ?? null,
    sevenDayResetAt: usage.sevenDayResetAt,
    fiveHourResetAt: usage.fiveHourResetAt,
    sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : null,
  });
  fs.appendFileSync(file, line + '\n', { mode: 0o600 });
  return true;
}

/** The last JSON line of a file (reads only its tail), or null. */
function lastLine(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4096);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').trim().split('\n');
      return JSON.parse(lines[lines.length - 1]);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
