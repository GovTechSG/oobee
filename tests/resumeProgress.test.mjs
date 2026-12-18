import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { CheckpointScanPageProgressTracker } from '../dist/resume/checkpointScanPageProgressTracker.js';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-progress-'));
  const tracker = await CheckpointScanPageProgressTracker.open('scan-001', directory, directory);
  t.after(async () => {
    tracker.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, tracker };
}

const url = 'https://example.com/page-1';
const findings = {
  url,
  pageTitle: 'Page 1',
  mustFix: { totalItems: 1, rules: { 'image-alt': { items: [{ html: '<img>' }] } } },
  passed: { totalItems: 2, rules: { 'document-title': { items: [{ html: '<title>Page 1</title>' }] } } },
};

test('active scan duration survives checkpoints and excludes time between attempts', async t => {
  const { directory, tracker } = await fixture(t);
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  tracker.startScanTimer();
  const firstStart = tracker.getScanStartedAt().toISOString();
  clock = 20 * 60_000;
  const snapshot = path.join(directory, 'snapshot.sqlite');
  await tracker.saveSnapshot(snapshot);
  const saved = new DatabaseSync(snapshot, { readOnly: true });
  assert.equal(saved.prepare('SELECT active_duration_ms FROM scan_metadata').get().active_duration_ms, 20 * 60_000);
  saved.close();
  tracker.close();

  clock = 30 * 60_000;
  const restored = path.join(directory, 'restored');
  await fs.mkdir(restored);
  await fs.copyFile(snapshot, path.join(restored, 'progress.sqlite'));
  const resumed = await CheckpointScanPageProgressTracker.open('scan-001', restored, restored);
  try {
    assert.equal(resumed.getActiveScanDurationMs(), 20 * 60_000);
    assert.equal(resumed.getScanStartedAt().toISOString(), firstStart);
    resumed.startScanTimer();
    resumed.startScanTimer();
    clock = 35 * 60_000;
    resumed.stopScanTimer();
    assert.equal(resumed.getActiveScanDurationMs(), 25 * 60_000);
    clock += 10 * 60_000;
    resumed.stopScanTimer();
    assert.equal(resumed.getActiveScanDurationMs(), 25 * 60_000);
    await resumed.saveSnapshot(path.join(restored, 'final.sqlite'));
    const final = new DatabaseSync(path.join(restored, 'final.sqlite'), { readOnly: true });
    assert.equal(final.prepare('SELECT active_duration_ms FROM scan_metadata').get().active_duration_ms, 25 * 60_000);
    final.close();
  } finally {
    resumed.close();
  }
});

test('older development databases are rejected without adding missing timing columns', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-untimed-progress-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const database = new DatabaseSync(path.join(directory, 'progress.sqlite'));
  database.exec("CREATE TABLE scan_metadata (scan_id TEXT PRIMARY KEY); INSERT INTO scan_metadata VALUES ('scan-001'); PRAGMA user_version = 1;");
  database.close();
  await assert.rejects(CheckpointScanPageProgressTracker.open('scan-001', directory, directory), /no such column/);
  const saved = new DatabaseSync(path.join(directory, 'progress.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(saved.prepare('PRAGMA table_info(scan_metadata)').all().map(column => column.name), ['scan_id']);
  } finally {
    saved.close();
  }
});

test('existing unversioned databases are rejected rather than upgraded', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-unversioned-progress-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const database = new DatabaseSync(path.join(directory, 'progress.sqlite'));
  database.close();
  await assert.rejects(CheckpointScanPageProgressTracker.open('scan-001', directory, directory), /Unsupported progress database schema: 0/);
});

test('report readers retain saved timing and findings while refusing database writes', async t => {
  const { directory, tracker } = await fixture(t);
  tracker.markScanned(await tracker.saveFindings(url, url, 200, findings));
  tracker.startScanTimer();
  tracker.stopScanTimer();
  const expectedDuration = tracker.getActiveScanDurationMs();
  const before = await fs.readFile(path.join(directory, 'progress.sqlite'));
  const reader = CheckpointScanPageProgressTracker.openReadOnly('scan-001', directory, directory);
  try {
    assert.equal(reader.getActiveScanDurationMs(), expectedDuration);
    assert.deepEqual(await reader.readFindings(reader.getPages()[0]), findings);
    assert.throws(() => reader.beginAttempt(url), /readonly|read.only/i);
  } finally {
    reader.close();
  }
  assert.deepEqual(await fs.readFile(path.join(directory, 'progress.sqlite')), before);
  assert.throws(() => CheckpointScanPageProgressTracker.openReadOnly('wrong-scan', directory, directory), /different scan ID/);
});

test('discovered and interrupted pages persist when the database is reopened', async t => {
  const { directory, tracker } = await fixture(t);
  tracker.discover(url);
  tracker.discover(url);
  tracker.beginAttempt('https://example.com/page-2');
  tracker.close();
  const reopened = await CheckpointScanPageProgressTracker.open('scan-001', directory, directory);
  try {
    const pages = reopened.getPages();
    assert.equal(pages.length, 2);
    assert.equal(pages[0].status, 'pending');
    assert.equal(pages[0].attempts, 0);
    assert.equal(pages[1].status, 'in_progress');
    assert.equal(pages[1].attempts, 1);
  } finally {
    reopened.close();
  }
});

test('findings are readable on disk before a page can be marked scanned', async t => {
  const { directory, tracker } = await fixture(t);
  tracker.beginAttempt(url);
  tracker.recordFailure(url, 403, 'Forbidden');
  tracker.beginAttempt(url);
  const saved = await tracker.saveFindings(url, url, 200, findings);
  assert.equal(tracker.getPages()[0].status, 'in_progress');
  const retained = JSON.parse(await fs.readFile(path.join(directory, saved.findingsFile), 'utf8'));
  assert.deepEqual(retained.findings, findings);
  assert.equal(retained.scanId, 'scan-001');
  tracker.markScanned(saved);
  tracker.close();
  const reopened = await CheckpointScanPageProgressTracker.open('scan-001', directory, directory);
  try {
    const [page] = reopened.getPages();
    assert.equal(page.status, 'scanned');
    assert.equal(page.attempts, 2);
    assert.equal(page.http_status, 200);
    assert.equal(page.findings_file, saved.findingsFile);
    assert.equal(page.scanned_at, retained.scannedAt);
    assert.equal(page.reason, null);
  } finally {
    reopened.close();
  }
});

test('a failed findings write leaves the page unscanned', async t => {
  const { directory, tracker } = await fixture(t);
  tracker.beginAttempt(url);
  const findingsDirectory = path.join(directory, 'findings');
  await fs.rm(findingsDirectory, { recursive: true });
  await fs.writeFile(findingsDirectory, 'file blocking the findings directory');
  await assert.rejects(tracker.saveFindings(url, url, 200, findings));
  const [page] = tracker.getPages();
  assert.equal(page.status, 'in_progress');
  assert.equal(page.findings_file, null);
  assert.ok(tracker.failure instanceof Error);
});

test('later failures and rediscovery preserve a successful evaluation', async t => {
  const { tracker } = await fixture(t);
  tracker.beginAttempt(url);
  const saved = await tracker.saveFindings(url, url, 200, findings);
  tracker.markScanned(saved);
  const before = tracker.getPages()[0];
  tracker.recordFailure(url, 500, 'Later failure');
  tracker.recordExclusion(url, 0, 'Duplicate discovery');
  tracker.beginAttempt(url);
  assert.deepEqual(tracker.getPages()[0], before);
});

test('HTTP failures retain their codes; 410 is excluded', async t => {
  const { tracker } = await fixture(t);
  for (const status of [403, 404, 429, 500, 529, 410]) {
    const pageUrl = `https://example.com/status-${status}`;
    tracker.beginAttempt(pageUrl);
    tracker.recordFailure(pageUrl, status, `HTTP ${status}`);
  }
  for (const page of tracker.getPages()) {
    assert.equal(page.status, page.http_status === 410 ? 'excluded' : 'failed');
    assert.equal(page.attempts, 1);
    assert.equal(page.findings_file, null);
  }
});

test('a progress database refuses another scan ID without replacing existing rows', async t => {
  const { directory, tracker } = await fixture(t);
  tracker.beginAttempt(url);
  await assert.rejects(CheckpointScanPageProgressTracker.open('other-scan', directory, directory), /different scan ID/);
  assert.equal(tracker.getPages()[0].attempts, 1);
});

test('an unsupported schema is refused', async t => {
  const { directory, tracker } = await fixture(t);
  tracker.close();
  const database = new DatabaseSync(path.join(directory, 'progress.sqlite'));
  database.exec('PRAGMA user_version = 999');
  database.close();
  await assert.rejects(CheckpointScanPageProgressTracker.open('scan-001', directory, directory), /Unsupported progress database schema/);
});

test('parallel page handlers retain separate findings and references', async t => {
  const { directory, tracker } = await fixture(t);
  await Promise.all(Array.from({ length: 5 }, async (_, index) => {
    const pageUrl = `https://example.com/page-${index}`;
    tracker.beginAttempt(pageUrl);
    const saved = await tracker.saveFindings(pageUrl, pageUrl, 200, { ...findings, url: pageUrl });
    tracker.markScanned(saved);
  }));
  const pages = tracker.getPages();
  assert.equal(pages.length, 5);
  assert.equal(new Set(pages.map(page => page.findings_file)).size, 5);
  for (const page of pages) {
    assert.equal(page.status, 'scanned');
    const retained = JSON.parse(await fs.readFile(path.join(directory, page.findings_file), 'utf8'));
    assert.equal(retained.url, page.url);
    assert.equal(retained.findings.url, page.url);
  }
  assert.equal((await fs.readdir(path.join(directory, 'findings'))).some(file => file.endsWith('.tmp')), false);
});
