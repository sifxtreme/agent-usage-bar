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
 * Merge one window (5 h or 7 d) of a new reading into the previous snapshot.
 * Long-lived sessions keep sending the % they saw at their last API reply (2026-12-09: sessions froze at 20, 31,
 * 32, 36 and 69 while the real figure was 87). `fresh` says whether the session had an API reply since its last
 * render (its API time or its figure changed): true = believe it, up or down (an early reset keeps resets_at and
 * lowers the %, 2026-12-14: the bar sat at 98 while the meter read 3); false = a repeat, or the first sight of a session, which may be
 * holding a pre-reset figure (never moves the snapshot); undefined = a payload with no session id (may only raise). A reading from an older window is always stale. A window whose reset time has passed is dropped.
 * @param {number | null | undefined} prevPct
 * @param {number | null | undefined} prevReset
 * @param {number | null} pct
 * @param {number | null} reset
 * @param {{ now?: number, fresh?: boolean }} [opts]
 * @returns {{ pct: number | null, resetAt: number | null, rejected: boolean }}
 */
export function mergeWindow(prevPct, prevReset, pct, reset, opts = {}) {
  const { now = 0, fresh } = opts;
  if (typeof prevReset === 'number' && prevReset <= now) [prevPct, prevReset] = [null, null];
  if (reset !== null && reset <= now) [pct, reset] = [null, null];
  const older = reset !== null && typeof prevReset === 'number' && reset < prevReset;
  const newer = reset !== null && (typeof prevReset !== 'number' || reset > prevReset);
  const lower = pct !== null && typeof prevPct === 'number' && pct < prevPct;
  if (!newer && typeof prevPct === 'number' && pct !== prevPct && pct !== null && (older || fresh === false || (lower && !fresh))) {
    return { pct: prevPct ?? null, resetAt: prevReset ?? null, rejected: true };
  }
  return { pct: pct ?? prevPct ?? null, resetAt: reset ?? prevReset ?? null, rejected: false };
}

/**
 * What each session sent last (sessions.json next to the snapshot), entries older than 8 days dropped.
 * @param {string} file
 * @param {number} now
 * @returns {Record<string, { fiveHour: number|null, sevenDay: number|null, apiMs?: number|null, at: number }>}
 */
function readSeen(file, now) {
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.fromEntries(Object.entries(all).filter(([, v]) => now - v?.at < 8 * 86_400_000));
  } catch {
    return {};
  }
}

/**
 * Atomically write the snapshot (temp file + rename) with 0600 perms.
 *
 * Hardening: individual null fields fall back to the previous snapshot so we
 * never overwrite good data with a gap (a window may momentarily report null).
 * Callers must not pass a usage object where both percentages are null.
 *
 * @param {import('./parse.js').Usage} usage
 * @param {{ now?: number, env?: NodeJS.ProcessEnv, sessionId?: unknown, apiMs?: unknown }} [opts]
 * @returns {Snapshot} the snapshot that was written
 */
export function writeSnapshot(usage, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const prev = readSnapshot(env);

  const target = snapshotPath(env);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const id = typeof opts.sessionId === 'string' ? opts.sessionId : null;
  const seenFile = path.join(dir, 'sessions.json');
  const seen = readSeen(seenFile, now);
  const last = id ? seen[id] : undefined;
  const apiMs = typeof opts.apiMs === 'number' ? opts.apiMs : null;
  const replied = !!last && apiMs !== null && typeof last.apiMs === 'number' && apiMs !== last.apiMs;
  const merged = /** @type {Record<'fiveHour' | 'sevenDay', ReturnType<typeof mergeWindow>>} */ ({});
  for (const [key, resetKey] of /** @type {const} */ ([['fiveHour', 'fiveHourResetAt'], ['sevenDay', 'sevenDayResetAt']])) {
    const pct = usage[key];
    const changed = !last || replied || last[key] !== pct;
    const m = mergeWindow(prev?.[key], prev?.[resetKey], pct, usage[resetKey], {
      now,
      fresh: replied || (typeof last?.[key] === 'number' && changed) ? true : id ? false : undefined,
    });
    merged[key] = m;
    // Once per new value, not on every render.
    if (m.rejected && changed) {
      const line = { ts: now, window: key, sessionId: id, pct, resetAt: usage[resetKey], kept: m.pct, keptResetAt: m.resetAt };
      fs.appendFileSync(path.join(dir, 'rejected.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 });
    }
  }
  const five = merged.fiveHour;
  const seven = merged.sevenDay;

  /** @type {Snapshot} */
  const next = {
    schema: SNAPSHOT_SCHEMA,
    updatedAt: now,
    fiveHour: five.pct,
    sevenDay: seven.pct,
    fiveHourResetAt: five.resetAt,
    sevenDayResetAt: seven.resetAt,
  };

  if (id) {
    seen[id] = { fiveHour: usage.fiveHour, sevenDay: usage.sevenDay, apiMs, at: now };
    const seenTmp = path.join(dir, `.sessions.${process.pid}.tmp`);
    fs.writeFileSync(seenTmp, JSON.stringify(seen), { mode: 0o600 });
    fs.renameSync(seenTmp, seenFile);
  }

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

/** The last JSON line of a file (reads only its tail), or null. @param {string} file */
function lastLine(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4096);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').trim().split('\n');
      return JSON.parse(lines[lines.length - 1] ?? "");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
