import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CheckpointScanPageProgressTracker } from '../dist/resume/checkpointScanPageProgressTracker.js';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-resume-history-'));
  const trackers = [];
  let phase = 0;
  async function open(snapshot) {
    const working = path.join(directory, `attempt-${++phase}`);
    await fs.mkdir(working);
    if (snapshot) await fs.copyFile(snapshot, path.join(working, 'progress.sqlite'));
    const tracker = await CheckpointScanPageProgressTracker.open(
      'history-scan',
      working,
      directory,
    );
    trackers.push(tracker);
    return tracker;
  }
  t.after(async () => {
    trackers.forEach(tracker => tracker.close());
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, open };
}

async function scan(tracker, url) {
  tracker.beginAttempt(url);
  tracker.markScanned(await tracker.saveFindings(url, url, 200, { pageTitle: url }));
}

test('50 to 25 to zero unscanned URLs retain their outcomes and recovery attempt after fresh-worker restores', async t => {
  const { directory, open } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-23T01:00:00Z') });
  const urls = Array.from({ length: 50 }, (_, index) => `https://example.test/page-${index + 1}`);
  let tracker = await open();
  assert.equal(tracker.getScanAttemptHistory(), undefined);
  tracker.startScanTimer();
  tracker.startScanTimer();
  urls.forEach(url => {
    tracker.beginAttempt(url);
    tracker.recordFailure(url, 403, 'Forbidden');
  });
  t.mock.timers.tick(60_000);
  tracker.stopScanTimer();
  const firstSnapshot = path.join(directory, 'first.sqlite');
  await tracker.saveSnapshot(firstSnapshot);
  const first = tracker.getScanAttemptHistory();
  assert.equal(first.attempts.length, 1);
  assert.equal(first.attempts[0].pages.failed, 50);
  assert.equal(first.attempts[0].state, 'finished');
  assert.equal(first.attempts[0].finishedAt, '2026-12-23T01:01:00.000Z');
  tracker.close();

  t.mock.timers.tick(60 * 60_000);
  tracker = await open(firstSnapshot);
  tracker.startScanTimer();
  for (const url of urls.slice(0, 25)) await scan(tracker, url);
  t.mock.timers.tick(60_000);
  tracker.stopScanTimer();
  const secondSnapshot = path.join(directory, 'second.sqlite');
  await tracker.saveSnapshot(secondSnapshot);
  const second = tracker.getScanAttemptHistory();
  assert.deepEqual(second.attempts[0], first.attempts[0]);
  assert.deepEqual(second.attempts[1].pages, {
    pending: 0,
    in_progress: 0,
    scanned: 25,
    failed: 25,
    excluded: 0,
  });
  assert.equal(second.attempts[1].kind, 'resume');
  assert.equal(
    second.attempts[1].pageOutcomes.filter(
      page => page.previousStatus === 'failed' && page.status === 'scanned',
    ).length,
    25,
  );
  assert.equal(second.attempts[1].pageOutcomes.filter(page => page.status === 'failed').length, 25);
  tracker.close();

  t.mock.timers.tick(60 * 60_000);
  tracker = await open(secondSnapshot);
  tracker.startScanTimer();
  for (const url of urls.slice(25)) await scan(tracker, url);
  // Retained successes cannot become failures or new history outcomes during discovery-only revisits.
  tracker.beginAttempt(urls[0]);
  tracker.recordFailure(urls[0], 500, 'Later discovery failure');
  t.mock.timers.tick(60_000);
  tracker.stopScanTimer();
  const history = tracker.getScanAttemptHistory();
  assert.deepEqual(
    JSON.parse(JSON.stringify(history)),
    history,
    'History exports as plain JSON metadata',
  );
  assert.equal(history.attempts.length, 3);
  assert.deepEqual(history.attempts.slice(0, 2), second.attempts);
  assert.deepEqual(history.attempts[2].pages, {
    pending: 0,
    in_progress: 0,
    scanned: 50,
    failed: 0,
    excluded: 0,
  });
  assert.equal(history.attempts[2].retainedSuccessfulPages, 25);
  assert.equal(history.attempts[2].pageOutcomes.length, 25);
  assert.ok(
    history.attempts[2].pageOutcomes.every(
      page =>
        page.previousStatus === 'failed' && page.status === 'scanned' && page.httpStatus === 200,
    ),
  );
  const before = await fs.readFile(
    path.join(tracker.temporaryScanStateDirectory, 'progress.sqlite'),
  );
  const reader = CheckpointScanPageProgressTracker.openReadOnly(
    'history-scan',
    tracker.temporaryScanStateDirectory,
    directory,
  );
  try {
    assert.deepEqual(reader.getScanAttemptHistory(), history);
  } finally {
    reader.close();
  }
  assert.deepEqual(
    await fs.readFile(path.join(tracker.temporaryScanStateDirectory, 'progress.sqlite')),
    before,
  );
});

test('a crash retains only published history and marks the earlier invocation interrupted without inventing a finish time', async t => {
  const { directory, open } = await fixture(t);
  let tracker = await open();
  tracker.startScanTimer();
  tracker.discover('https://example.test/pending');
  tracker.beginAttempt('https://example.test/interrupted');
  tracker.recordExclusion('https://example.test/gone', 410, 'Gone');
  const snapshot = path.join(directory, 'checkpoint.sqlite');
  await tracker.saveSnapshot(snapshot);
  const first = tracker.getScanAttemptHistory().attempts[0];
  await scan(tracker, 'https://example.test/unpublished');
  tracker.close();

  tracker = await open(snapshot);
  tracker.startScanTimer();
  await scan(tracker, 'https://example.test/pending');
  await scan(tracker, 'https://example.test/interrupted');
  await scan(tracker, 'https://example.test/new');
  // Automatic retries inside this invocation do not become a separate resume.
  tracker.beginAttempt('https://example.test/retry');
  tracker.recordFailure('https://example.test/retry', 503, 'Temporary failure');
  await scan(tracker, 'https://example.test/retry');
  tracker.stopScanTimer();
  const { attempts } = tracker.getScanAttemptHistory();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], { ...first, state: 'interrupted' });
  assert.equal(attempts[0].finishedAt, null);
  assert.ok(
    attempts.every(attempt =>
      attempt.pageOutcomes.every(page => page.url !== 'https://example.test/unpublished'),
    ),
  );
  const outcomes = new Map(
    attempts[1].pageOutcomes.map(page => [new URL(page.url).pathname, page]),
  );
  assert.equal(outcomes.get('/pending').previousStatus, 'pending');
  assert.equal(outcomes.get('/interrupted').previousStatus, 'in_progress');
  assert.equal(outcomes.get('/new').previousStatus, null);
  assert.equal(outcomes.get('/gone').status, 'excluded');
  assert.equal(outcomes.get('/gone').httpStatus, 410);
  assert.equal(outcomes.get('/retry').previousStatus, null);
});

test('page updates roll back if their history cannot be written', async t => {
  const { open } = await fixture(t);
  const tracker = await open();
  tracker.startScanTimer();
  const url = 'https://example.test/page';
  tracker.discover(url);
  const database = new DatabaseSync(
    path.join(tracker.temporaryScanStateDirectory, 'progress.sqlite'),
  );
  database.exec(`CREATE TRIGGER reject_history_update BEFORE UPDATE ON checkpoint_page_outcome_history
    BEGIN SELECT RAISE(ABORT, 'History storage failed'); END;`);
  database.close();
  assert.throws(() => tracker.recordFailure(url, 503, 'Unavailable'), /History storage failed/);
  assert.equal(tracker.getPage(url).status, 'pending');
  assert.equal(tracker.getScanAttemptHistory().attempts[0].pageOutcomes[0].status, 'pending');
  assert.match(tracker.failure.message, /History storage failed/);
});

test('checkpoints without the development history schema require a fresh scan', async t => {
  const { directory, open } = await fixture(t);
  const tracker = await open();
  const working = tracker.temporaryScanStateDirectory;
  tracker.close();
  const database = new DatabaseSync(path.join(working, 'progress.sqlite'));
  database.exec('DROP TABLE checkpoint_page_outcome_history; DROP TABLE checkpoint_scan_runs;');
  database.close();
  await assert.rejects(
    CheckpointScanPageProgressTracker.open('history-scan', working, directory),
    /Start a fresh checkpoint-enabled scan/,
  );
  assert.throws(
    () => CheckpointScanPageProgressTracker.openReadOnly('history-scan', working, directory),
    /Start a fresh checkpoint-enabled scan/,
  );
});
