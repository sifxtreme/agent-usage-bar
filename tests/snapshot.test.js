import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeSnapshot, readSnapshot, validateSnapshot } from '../src/snapshot.js';
import { SNAPSHOT_SCHEMA } from '../src/constants.js';

/**
 * Fresh isolated env pointing the snapshot at a unique temp file.
 * @param {string} label
 */
function tmpEnv(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cub-${label}-`));
  return { AGENT_USAGE_BAR_SNAPSHOT: path.join(dir, 'usage.json') };
}

test('write then read round-trips', () => {
  const env = tmpEnv('rt');
  writeSnapshot(
    { fiveHour: 9, sevenDay: 22, fiveHourResetAt: 111, sevenDayResetAt: 222 },
    { now: 100, env }, // before the reset times: an expired window is dropped
  );
  const snap = readSnapshot(env);
  assert.equal(snap?.schema, SNAPSHOT_SCHEMA);
  assert.equal(snap?.updatedAt, 100);
  assert.equal(snap?.fiveHour, 9);
  assert.equal(snap?.sevenDay, 22);
  assert.equal(snap?.fiveHourResetAt, 111);
});

test('the snapshot file is written 0600', () => {
  const env = tmpEnv('perm');
  writeSnapshot({ fiveHour: 1, sevenDay: 2, fiveHourResetAt: null, sevenDayResetAt: null }, { env });
  const mode = fs.statSync(env.AGENT_USAGE_BAR_SNAPSHOT).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('null fields fall back to previous snapshot (never overwrite good data)', () => {
  const env = tmpEnv('merge');
  writeSnapshot({ fiveHour: 9, sevenDay: 22, fiveHourResetAt: 111, sevenDayResetAt: 222 }, { now: 1, env });
  // Next render only carries a fresh 5h value; weekly should be preserved.
  writeSnapshot({ fiveHour: 12, sevenDay: null, fiveHourResetAt: 333, sevenDayResetAt: null }, { now: 2, env });
  const snap = readSnapshot(env);
  assert.equal(snap?.fiveHour, 12);
  assert.equal(snap?.sevenDay, 22); // preserved
  assert.equal(snap?.sevenDayResetAt, 222); // preserved
  assert.equal(snap?.updatedAt, 2);
});

test('readSnapshot returns null for a missing file', () => {
  assert.equal(readSnapshot(tmpEnv('missing')), null);
});

test('validateSnapshot rejects malformed / wrong-schema / empty', () => {
  assert.equal(validateSnapshot(null), null);
  assert.equal(validateSnapshot({ schema: 999, updatedAt: 1, fiveHour: 5 }), null);
  assert.equal(validateSnapshot({ schema: SNAPSHOT_SCHEMA, fiveHour: 5 }), null); // no updatedAt
  assert.equal(
    validateSnapshot({ schema: SNAPSHOT_SCHEMA, updatedAt: 1, fiveHour: null, sevenDay: null }),
    null,
  );
});

test('a corrupt snapshot file reads back as null, not a throw', () => {
  const env = tmpEnv('corrupt');
  fs.mkdirSync(path.dirname(env.AGENT_USAGE_BAR_SNAPSHOT), { recursive: true });
  fs.writeFileSync(env.AGENT_USAGE_BAR_SNAPSHOT, '{ this is not json');
  assert.equal(readSnapshot(env), null);
});

test('a stale session with a lower weekly % cannot lower the snapshot (two writers)', () => {
  const env = tmpEnv('stale');
  const reset = 1796832000000;
  writeSnapshot({ fiveHour: 4, sevenDay: 87, fiveHourResetAt: 1, sevenDayResetAt: reset }, { now: 1, env });
  // Frozen session: same window, lower figure.
  writeSnapshot({ fiveHour: 4, sevenDay: 32, fiveHourResetAt: 1, sevenDayResetAt: reset }, { now: 2, env });
  assert.equal(readSnapshot(env)?.sevenDay, 87);
  writeSnapshot({ fiveHour: 4, sevenDay: 88, fiveHourResetAt: 1, sevenDayResetAt: reset }, { now: 3, env });
  writeSnapshot({ fiveHour: 4, sevenDay: 31, fiveHourResetAt: 1, sevenDayResetAt: reset }, { now: 4, env });
  assert.equal(readSnapshot(env)?.sevenDay, 88);
});

test('a lower % with a newer reset time is a new window and is accepted', () => {
  const env = tmpEnv('newwin');
  writeSnapshot({ fiveHour: 4, sevenDay: 87, fiveHourResetAt: 1, sevenDayResetAt: 100 }, { now: 1, env });
  writeSnapshot({ fiveHour: 1, sevenDay: 2, fiveHourResetAt: 1, sevenDayResetAt: 200 }, { now: 2, env });
  assert.equal(readSnapshot(env)?.sevenDay, 2);
});

// 2026-12-14: the weekly window reset early. Same resets_at, lower %, and the bar stayed at 98 while the meter read 3.
test('early reset: a lower % is accepted once the session that sends it has a changed figure', () => {
  const env = tmpEnv('early');
  const reset = 1796832000000;
  const send = (/** @type {string} */ sessionId, /** @type {number} */ sevenDay, /** @type {number} */ now) =>
    writeSnapshot({ fiveHour: null, sevenDay, fiveHourResetAt: null, sevenDayResetAt: reset }, { now, env, sessionId });
  send('busy', 98, 1);
  send('frozen', 31, 2);
  send('frozen', 31, 3);
  assert.equal(readSnapshot(env)?.sevenDay, 98);
  send('busy', 3, 4);
  assert.equal(readSnapshot(env)?.sevenDay, 3);
  send('frozen', 31, 5);
  assert.equal(readSnapshot(env)?.sevenDay, 3); // a repeat never moves it, up or down
  send('busy', 4, 6);
  assert.equal(readSnapshot(env)?.sevenDay, 4);
  const log = fs.readFileSync(path.join(path.dirname(env.AGENT_USAGE_BAR_SNAPSHOT), 'rejected.jsonl'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1); // the frozen 31, logged once, not per render
});

test('a window whose reset time has passed is dropped, not kept forever', () => {
  const env = tmpEnv('expired');
  writeSnapshot({ fiveHour: 4, sevenDay: 10, fiveHourResetAt: 500, sevenDayResetAt: 9000 }, { now: 1, env });
  writeSnapshot({ fiveHour: null, sevenDay: 11, fiveHourResetAt: null, sevenDayResetAt: 9000 }, { now: 1000, env });
  assert.equal(readSnapshot(env)?.fiveHour, null);
  assert.equal(readSnapshot(env)?.fiveHourResetAt, null);
});

test('early reset: an API reply makes a session believed even when its figure did not change', () => {
  const env = tmpEnv('apims');
  const reset = 1796832000000;
  const send = (/** @type {string} */ sessionId, /** @type {number} */ sevenDay, /** @type {number} */ apiMs) =>
    writeSnapshot({ fiveHour: null, sevenDay, fiveHourResetAt: null, sevenDayResetAt: reset }, { now: apiMs, env, sessionId, apiMs });
  send('old', 98, 1);
  send('new', 3, 2); // first sight: never moves the window
  assert.equal(readSnapshot(env)?.sevenDay, 98);
  send('new', 3, 3); // it replied since, still 3
  assert.equal(readSnapshot(env)?.sevenDay, 3);
  send('old', 98, 1); // idle: same API time, a repeat
  assert.equal(readSnapshot(env)?.sevenDay, 3);
});

// Review of a88a492: an idle pre-reset session not yet in sessions.json put the bar back to 98 on its first render.
test('a session seen for the first time cannot raise the window, but its next reply can', () => {
  const env = tmpEnv('unseen');
  const reset = 1796832000000;
  const send = (/** @type {string} */ sessionId, /** @type {number} */ sevenDay, /** @type {number} */ apiMs) =>
    writeSnapshot({ fiveHour: null, sevenDay, fiveHourResetAt: null, sevenDayResetAt: reset }, { now: apiMs, env, sessionId, apiMs });
  send('live', 3, 1);
  send('idle', 98, 2);
  send('idle', 98, 2);
  assert.equal(readSnapshot(env)?.sevenDay, 3);
  send('fresh', 5, 3);
  assert.equal(readSnapshot(env)?.sevenDay, 3);
  send('fresh', 5, 4); // it replied since
  assert.equal(readSnapshot(env)?.sevenDay, 5);
});
