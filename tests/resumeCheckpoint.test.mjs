import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import { ScanCheckpointCoordinator } from '../dist/resume/scanCheckpointCoordinator.js';
import { ScanDiscoveryQueue } from '../dist/resume/pageDiscovery/scanDiscoveryQueue.js';
import { CheckpointScanPageProgressTracker } from '../dist/resume/checkpointScanPageProgressTracker.js';
import { consoleLogger, logFormat } from '../dist/logs.js';
import { copyPublishedCheckpoint } from './fixtures/copyPublishedCheckpoint.mjs';
import { loadLocalCheckpoint } from '../dist/resume/restoreLocalCheckpoint.js';
import { issueScreenshotPath, writeIssueScreenshot } from './fixtures/issueScreenshot.mjs';
import { writePageCapture } from './fixtures/pageCapture.mjs';
import { getPageCapturePaths } from '../dist/resume/pageCaptureFiles/checkpointHtmlPageAndFullScreenshotCaptures.js';

async function fixture(t, interval = 2, intelligent = false) {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-checkpoint-'));
  const directory = path.join(fixtureRoot, 'checkpoints');
  await fs.mkdir(directory);
  const working = path.join(directory, 'temporary-scan-state');
  const progress = await CheckpointScanPageProgressTracker.open('scan-001', working, directory);
  const discovery = await ScanDiscoveryQueue.open('scan-001', working, intelligent ? 'sitemap' : 'crawlDomain', intelligent ? 'discovery' : undefined);
  const configuration = {
    schemaVersion: 1,
    scanId: 'scan-001',
    createdAt: new Date().toISOString(),
    oobeeVersion: 'test-version',
    checkpoint: {
      kind: 'local',
      directory,
    },
    checkpointEveryOutcomes: interval,
    entryUrl: 'https://example.com/page-1',
    initialRunToken: 'test-run',
    reportDirectory: path.join(directory, 'reports', 'test-run'),
    pageCaptureOptions: { saveDom: false, savePageScreenshot: false, saveComputedStyles: false },
    scanOptions: { scanner: intelligent ? 'Intelligent' : 'Website', maxpages: 5 },
  };
  const checkpoint = new ScanCheckpointCoordinator(configuration, progress, discovery);
  const pool = {
    currentConcurrency: 0,
    pauses: 0,
    resumes: 0,
    aborts: 0,
    async pause() {
      this.pauses++;
    },
    resume() {
      this.resumes++;
    },
    async abort() {
      this.aborts++;
    },
  };
  t.after(async () => {
    await checkpoint.waitForPublication().catch(() => {});
    await discovery.close();
    progress.close();
    await fs.chmod(directory, 0o700);
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });
  async function add(number, status = 200, extraFindings = {}, pageCapture) {
    const url = `https://example.com/page-${number}`;
    const operation = await discovery.queue.addRequest({ url });
    progress.beginAttempt(url);
    if (status === 200) {
      progress.markScanned(
        await progress.saveFindings(url, url, status, { url, pageTitle: `Page ${number}`, ...extraFindings }, undefined, pageCapture),
      );
    } else {
      progress.recordFailure(url, status, `HTTP ${status}`);
    }
    const request = await discovery.queue.getRequest(operation.requestId);
    discovery.setPageLinkDiscoveryCompleted(request, status === 200);
    await discovery.queue.markRequestHandled(request);
    return progress.getPage(url);
  }
  return {
    directory,
    working,
    configuration,
    progress,
    discovery,
    checkpoint,
    pool,
    add,
  };
}

async function latest(directory) {
  const pointer = JSON.parse(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'));
  const folder = path.join(directory, pointer.checkpointDirectory);
  const manifest = JSON.parse(await fs.readFile(path.join(folder, 'checkpoint.json'), 'utf8'));
  const queue = JSON.parse(await fs.readFile(path.join(folder, 'crawlee-queues.json'), 'utf8'));
  const db = new DatabaseSync(path.join(folder, 'progress.sqlite'), { readOnly: true });
  let pages;
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    pages = db.prepare('SELECT * FROM pages ORDER BY url').all();
  } finally {
    db.close();
  }
  for (const page of pages.filter(page => page.status === 'scanned')) {
    const result = JSON.parse(await fs.readFile(path.join(directory, page.findings_file), 'utf8'));
    assert.equal(result.url, page.url);
    assert.equal(result.scanId, pointer.scanId);
  }
  return { pointer, folder, manifest, queue, pages, assetFiles: (await loadLocalCheckpoint(directory)).referencedAssetFiles };
}

function observeSharedFileReads(t, directory) {
  const readCounts = new Map();
  let observing = false;
  const readFile = fs.readFile.bind(fs);
  const spy = t.mock.method(fs, 'readFile', async (file, ...options) => {
    if (observing && typeof file === 'string') {
      const relativePath = path.relative(directory, file).replace(/\\/g, '/');
      if (/^(findings|elemScreenshots|pageDOMs)\//.test(relativePath)) {
        readCounts.set(relativePath, (readCounts.get(relativePath) ?? 0) + 1);
      }
    }
    return readFile(file, ...options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    readCounts,
    async during(callback) {
      observing = true;
      try { return await callback(); }
      finally { observing = false; }
    },
  };
}

test('publication reads each unchanged finding and capture once; restore and a fresh worker validate everything', async t => {
  const { directory, working, configuration, checkpoint, progress, discovery, pool, add } = await fixture(t, 1);
  configuration.pageCaptureOptions = { saveDom: true, savePageScreenshot: true, saveComputedStyles: true };
  configuration.scanOptions.additional = 'screenshots';
  await checkpoint.initialize();
  await writeIssueScreenshot(directory);
  const finding = { mustFix: { rules: { 'image-alt': { items: [{ screenshotPath: issueScreenshotPath }] } } } };
  const first = await add(1, 200, finding, await writePageCapture(working, 'https://example.com/page-1'));
  const firstCapture = (await progress.readSavedPageResult(first)).pageCapture;
  const firstPaths = new Set([first.findings_file, issueScreenshotPath, ...getPageCapturePaths(firstCapture)]);
  const { readCounts, during } = observeSharedFileReads(t, directory);
  const publish = async () => {
    checkpoint.recordOutcome(pool, () => true);
    await checkpoint.waitForPublication();
  };

  await during(publish);
  assert.deepEqual([...readCounts.keys()].sort(), [...firstPaths].sort());
  assert.ok([...readCounts.values()].every(count => count === 1));

  const second = await add(2, 200, finding, await writePageCapture(working, 'https://example.com/page-2'));
  const secondCapture = (await progress.readSavedPageResult(second)).pageCapture;
  const secondPaths = [second.findings_file, issueScreenshotPath, ...getPageCapturePaths(secondCapture)];
  readCounts.clear();
  await during(publish);
  assert.deepEqual([...readCounts.keys()].sort(), secondPaths.filter(file => !firstPaths.has(file)).sort());
  assert.ok([...readCounts.values()].every(count => count === 1));

  readCounts.clear();
  await during(() => checkpoint.finish(pool));
  assert.equal(readCounts.size, 0, 'Final publication must not reread unchanged files');
  const allPaths = [...new Set([...firstPaths, ...secondPaths])].sort();
  const restored = await during(() => loadLocalCheckpoint(directory));
  assert.deepEqual([...readCounts.keys()].sort(), allPaths, 'Restore must still read every referenced file');
  assert.deepEqual(restored.referencedAssetFiles, allPaths);

  const freshWorker = new ScanCheckpointCoordinator(configuration, progress, discovery,
    restored.checkpointMetadata.outcomeCount, restored.referencedAssetFiles, restored.checkpointMetadata.checkpointId);
  await freshWorker.initialize();
  readCounts.clear();
  await during(() => freshWorker.finish(pool));
  assert.deepEqual([...readCounts.keys()].sort(), allPaths, 'Published paths alone must not seed the validation cache');
});

test('metadata changes invalidate cached findings even when their contents are unchanged', async t => {
  const { directory, checkpoint, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  const first = await add(1);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  const file = path.join(directory, first.findings_file);
  const original = await fs.stat(file);
  await fs.utimes(file, original.atime, new Date(original.mtimeMs + 2000));
  const { readCounts, during } = observeSharedFileReads(t, directory);
  await add(2, 403);
  await during(async () => {
    checkpoint.recordOutcome(pool, () => true);
    await checkpoint.waitForPublication();
  });
  assert.equal(readCounts.get(first.findings_file), 1);
  readCounts.clear();
  await during(() => checkpoint.finish(pool));
  assert.equal(readCounts.size, 0, 'Cache the refreshed metadata after revalidation');
});

for (const mutation of ['missing findings', 'corrupt findings', 'corrupt screenshot', 'corrupt DOM', 'non-file findings']) {
  test(`cached validation still rejects ${mutation} without advancing latest`, async t => {
    const { directory, working, configuration, checkpoint, progress, pool, add } = await fixture(t, 1);
    configuration.pageCaptureOptions = { saveDom: true, savePageScreenshot: true, saveComputedStyles: true };
    await checkpoint.initialize();
    await writeIssueScreenshot(directory);
    const finding = { mustFix: { rules: { 'image-alt': { items: [{ screenshotPath: issueScreenshotPath }] } } } };
    const first = await add(1, 200, finding, await writePageCapture(working, 'https://example.com/page-1'));
    checkpoint.recordOutcome(pool, () => true);
    await checkpoint.waitForPublication();
    const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
    const capture = (await progress.readSavedPageResult(first)).pageCapture;
    const relativePath = mutation === 'corrupt screenshot' ? issueScreenshotPath
      : mutation === 'corrupt DOM' ? capture.desktopDom : first.findings_file;
    const file = path.join(directory, relativePath);
    if (mutation === 'missing findings') await fs.unlink(file);
    else if (mutation === 'non-file findings') {
      await fs.unlink(file);
      await fs.mkdir(file);
    } else {
      const original = await fs.stat(file);
      const bytes = await fs.readFile(file);
      bytes[0] ^= 1;
      await fs.writeFile(file, bytes);
      await fs.utimes(file, original.atime, original.mtime);
    }
    await add(2, 403);
    checkpoint.recordOutcome(pool, () => true);
    await assert.rejects(checkpoint.waitForPublication(), /ENOENT|Invalid saved checkpoint asset content|must be a regular file/);
    assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
    assert.equal(pool.aborts, 1);
  });
}

test('the initial checkpoint retains configuration, a pending seed and all three stores', async t => {
  const {
    directory,
    configuration,
    progress,
    discovery,
    checkpoint,
  } = await fixture(t);
  const checkpointMessages = [];
  t.mock.method(consoleLogger, 'info', message => {
    if (!message.startsWith('Checkpoint published: ')) return consoleLogger;
    // Consumers may start uploading as soon as this log arrives.
    const published = JSON.parse(readFileSync(path.join(directory, 'latest.json'), 'utf8'));
    assert.ok(message.startsWith(`Checkpoint published: ${published.checkpointId}; `));
    assert.ok(message.includes('scanId=scan-001, outcomes=0, scanned=0, findings=0, reason=initial'));
    checkpointMessages.push(message);
    return consoleLogger;
  });
  await discovery.queue.addRequest({ url: configuration.entryUrl });
  progress.discover(configuration.entryUrl);
  await checkpoint.initialize();
  assert.equal(checkpointMessages.length, 1);
  const saved = await latest(directory);
  assert.equal(saved.manifest.reason, 'initial');
  assert.equal(saved.manifest.outcomeCount, 0);
  assert.equal(saved.manifest.findingsCount, 0);
  assert.equal(saved.pages[0].status, 'pending');
  assert.equal(saved.queue.queues[0].pendingRequests, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(saved.folder, 'scan-config.json'), 'utf8')), configuration);
  assert.deepEqual(saved.assetFiles, []);
  assert.equal(Object.hasOwn(saved.manifest, 'assetFiles'), false);
  assert.equal(await fs.stat(path.join(saved.folder, 'findings')).catch(() => null), null);
});

test('periodic and final checkpoints retain cumulative findings and exclude unaccepted files', async t => {
  const {
    directory,
    working,
    progress,
    discovery,
    checkpoint,
    pool,
    add,
  } = await fixture(t);
  await checkpoint.initialize();
  const initial = (await latest(directory)).pointer.checkpointId;
  const first = await add(1);
  const sharedFindingsPath = path.join(directory, first.findings_file);
  const firstFile = await fs.stat(sharedFindingsPath);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  assert.equal((await latest(directory)).pointer.checkpointId, initial);
  await add(2, 403);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  const periodic = await latest(directory);
  assert.equal(periodic.manifest.reason, 'periodic');
  assert.equal(periodic.manifest.outcomeCount, 2);
  assert.equal(periodic.manifest.pages.scanned, 1);
  assert.equal(periodic.manifest.pages.failed, 1);
  assert.equal(pool.resumes, 1);
  const third = await add(3);
  checkpoint.recordOutcome(pool, () => true);
  const unused = await progress.saveFindings('https://example.com/unused', 'https://example.com/unused', 200, {});
  assert.ok(await fs.stat(path.join(directory, unused.findingsFile)));
  await discovery.queue.addRequest({ url: 'https://example.com/newly-discovered' });
  progress.discover('https://example.com/newly-discovered');
  await checkpoint.finish(pool);
  const final = await latest(directory);
  assert.equal(final.manifest.reason, 'final');
  assert.equal(final.manifest.outcomeCount, 3);
  assert.equal(final.manifest.pages.pending, 1);
  assert.equal(final.queue.queues[0].pendingRequests, 1);
  assert.deepEqual(final.assetFiles, [first.findings_file, third.findings_file].sort());
  assert.equal(await fs.stat(path.join(final.folder, 'findings')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(periodic.folder, 'findings')).catch(() => null), null);
  assert.equal((await fs.readdir(path.join(directory, 'findings'))).length, 3); // Two accepted results and one ignored orphan.
  assert.equal(periodic.pages.length, 2);
  assert.equal((await fs.stat(sharedFindingsPath)).ino, firstFile.ino);
  assert.equal((await fs.stat(sharedFindingsPath)).mtimeMs, firstFile.mtimeMs);
  assert.deepEqual((await fs.readdir(final.folder)).sort(), ['checkpoint.json', 'crawlee-queues.json', 'progress.sqlite', 'scan-config.json']);
  assert.equal(await fs.stat(path.join(working, 'findings')).catch(() => null), null);
  assert.ok((await progress.readSavedPageResult(first)).findings);
  assert.equal((await fs.readdir(path.join(directory, 'checkpoint.snapshots'))).length, 3);
});

test('latest metadata restores shared findings without earlier snapshot folders', async t => {
  const { directory, checkpoint, progress, pool, add } = await fixture(t);
  await checkpoint.initialize();
  for (const page of [1, 2]) {
    await add(page);
    checkpoint.recordOutcome(pool, () => true);
  }
  await checkpoint.waitForPublication();
  const first = await latest(directory);
  for (const page of [3, 4]) {
    await add(page);
    checkpoint.recordOutcome(pool, () => true);
  }
  await checkpoint.waitForPublication();
  const second = await latest(directory);
  assert.equal(second.assetFiles.length, 4);
  assert.equal((await fs.readdir(path.join(directory, 'findings'))).length, 4);
  const transferred = path.join(path.dirname(directory), 'transferred');
  await copyPublishedCheckpoint(directory, transferred);
  assert.equal(await fs.stat(path.join(transferred, first.pointer.checkpointDirectory)).catch(() => null), null);
  const loaded = await loadLocalCheckpoint(transferred);
  const reader = await CheckpointScanPageProgressTracker.openReadOnly(
    'scan-001', loaded.checkpointSnapshotDirectory, transferred,
  );
  try {
    for (const page of reader.getPages()) {
      assert.deepEqual(await reader.readFindings(page), await progress.readFindings(page));
    }
  } finally {
    reader.close();
  }
});

test('checkpoint upload logs are structured JSON while other log records retain their format', () => {
  const base = { timestamp: '2026-12-18 10:00:00', level: 'info', message: 'Checkpoint files available' };
  const fields = { event: 'checkpoint.assets', assets: [{ relativePath: 'findings/example.json' }] };
  const formatted = logFormat.transform({ ...base, ...fields }, {});
  assert.deepEqual(JSON.parse(formatted[Symbol.for('message')]), { ...base, ...fields });
  const ordinary = logFormat.transform({ ...base, message: 'Existing log', ignoredMetadata: true }, {});
  assert.deepEqual(JSON.parse(ordinary[Symbol.for('message')]), { ...base, message: 'Existing log' });
});

test('grouped asset logs follow publication, contain only accepted new files and stay quiet for retained resume assets', async t => {
  const { directory, configuration, progress, discovery, checkpoint, pool, add } = await fixture(t);
  await checkpoint.initialize();
  const events = [];
  t.mock.method(consoleLogger, 'info', (message, event) => {
    if (event?.event === 'checkpoint.assets') {
      const pointer = JSON.parse(readFileSync(path.join(directory, 'latest.json'), 'utf8'));
      assert.equal(event.checkpointId, pointer.checkpointId, 'Asset notification requires a published pointer');
      for (const asset of event.assets) {
        assert.equal(asset.filePath, path.join(directory, asset.relativePath));
        assert.ok(readFileSync(asset.filePath).length > 0);
      }
      assert.deepEqual(event.latestCheckpoint, pointer);
      assert.equal(event.checkpointSnapshotFiles.length, 4);
      for (const file of event.checkpointSnapshotFiles) {
        assert.equal(file.filePath, path.join(directory, file.relativePath));
        assert.ok(readFileSync(file.filePath).length > 0);
      }
      events.push(event);
    }
    return consoleLogger;
  });
  await writeIssueScreenshot(directory);
  const findings = { mustFix: { rules: { 'image-alt': { items: [{ screenshotPath: issueScreenshotPath }] } } } };
  for (const page of [1, 2]) {
    await add(page, 200, findings);
    checkpoint.recordOutcome(pool, () => true);
  }
  await checkpoint.waitForPublication();
  const first = await loadLocalCheckpoint(directory);
  assert.equal(events.length, 1, 'Emit one log containing all new assets for the checkpoint');
  assert.deepEqual(events[0].assets.map(asset => asset.relativePath).sort(), first.referencedAssetFiles);
  assert.equal(events[0].assets.filter(asset => asset.relativePath === issueScreenshotPath).length, 1);
  await progress.saveFindings('https://example.com/orphan', 'https://example.com/orphan', 200, {});
  const third = await add(3, 200, findings);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.finish(pool);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1].assets.map(asset => asset.relativePath), [third.findings_file]);
  const saved = await loadLocalCheckpoint(directory);
  const beforeResume = events.length;
  const resumed = new ScanCheckpointCoordinator(configuration, progress, discovery,
    saved.checkpointMetadata.outcomeCount, saved.referencedAssetFiles, saved.checkpointMetadata.checkpointId);
  await resumed.initialize();
  await resumed.finish(pool);
  assert.equal(events.length, beforeResume + 1, 'Empty-asset checkpoints still provide upload instructions');
  assert.deepEqual(events.at(-1).assets, [], 'Previously retained assets are not listed again');
  assert.equal(events.at(-1).previousCheckpointId, saved.checkpointMetadata.checkpointId);
  const final = await loadLocalCheckpoint(directory);
  assert.equal(Object.hasOwn(final.checkpointMetadata, 'assetFiles'), false);
});

test('publication drains active work and coalesces outcomes arriving while paused', async t => {
  const {
    directory,
    checkpoint,
    pool,
    add,
  } = await fixture(t);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  let release;
  pool.currentConcurrency = 2;
  pool.pause = () => {
    pool.pauses++;
    return new Promise(resolve => { release = resolve; });
  };
  await add(1);
  checkpoint.recordOutcome(pool, () => true);
  await add(2);
  checkpoint.recordOutcome(pool, () => true);
  await add(3);
  checkpoint.recordOutcome(pool, () => true);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
  assert.equal(pool.pauses, 1);
  pool.currentConcurrency = 0;
  release();
  await checkpoint.waitForPublication();
  const saved = await latest(directory);
  assert.equal(saved.manifest.outcomeCount, 3);
  assert.equal(saved.manifest.findingsCount, 3);
  assert.equal(saved.queue.queues[0].handledRequests, 3);
  assert.equal(pool.resumes, 1);
});

test('a stop requested during periodic publication releases the paused pool before finalization', async t => {
  const { directory, checkpoint, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  let canResume = true;
  let releasePause;
  let resolveRun;
  const running = new Promise(resolve => { resolveRun = resolve; });
  pool.currentConcurrency = 1;
  pool.pause = () => {
    pool.pauses++;
    return new Promise(resolve => { releasePause = resolve; });
  };
  pool.abort = async () => { pool.aborts++; resolveRun('stopped'); };
  await add(1);
  checkpoint.recordOutcome(pool, () => canResume);
  canResume = false;
  pool.currentConcurrency = 0;
  releasePause();
  await checkpoint.waitForPublication();
  assert.equal(pool.resumes, 0);
  assert.equal(pool.aborts, 1, 'A paused pool needs abort() to settle its run promise');
  assert.equal(await running, 'stopped');
  await checkpoint.finish(pool);
  assert.equal((await latest(directory)).manifest.reason, 'final');
});

test('finalization during a periodic publication stops the drained pool instead of resuming it', async t => {
  const { directory, checkpoint, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  let releasePause;
  pool.currentConcurrency = 1;
  pool.pause = () => new Promise(resolve => { releasePause = resolve; });
  await add(1);
  checkpoint.recordOutcome(pool, () => true);
  const finishing = checkpoint.finish(pool);
  pool.currentConcurrency = 0;
  releasePause();
  await finishing;
  assert.equal(pool.resumes, 0);
  assert.equal(pool.aborts, 1);
  assert.equal((await latest(directory)).manifest.reason, 'final');
});

test('a final drain timeout keeps the published pointer and never captures active handlers', async t => {
  const previousTimeout = process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
  process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = '20';
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
    else process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = previousTimeout;
  });
  const { directory, checkpoint, discovery, pool, add } = await fixture(t);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const capture = t.mock.method(discovery, 'saveState');
  await add(1);
  pool.currentConcurrency = 1;
  await assert.rejects(checkpoint.finish(pool), /Cannot checkpoint while crawl requests are still active/);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
  assert.equal((await latest(directory)).manifest.reason, 'initial');
  pool.currentConcurrency = 0;
});

test('missing findings stop publication and leave the previous checkpoint usable', async t => {
  const {
    directory,
    checkpoint,
    pool,
    add,
  } = await fixture(t, 1);
  await checkpoint.initialize();
  await add(1);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const second = await add(2);
  await fs.unlink(path.join(directory, second.findings_file));
  checkpoint.recordOutcome(pool, () => true);
  await assert.rejects(checkpoint.waitForPublication(), /ENOENT/);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
  assert.equal((await latest(directory)).manifest.findingsCount, 1);
  assert.equal(pool.aborts, 1);
  assert.equal(pool.resumes, 1);
  assert.ok((await fs.readdir(path.join(directory, 'checkpoint.snapshots'))).every(name => !name.endsWith('.tmp')));
});

test('failure updating latest leaves the previous pointer and completed snapshots intact', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const {
    directory,
    checkpoint,
    progress,
    pool,
    add,
  } = await fixture(t, 1);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const page = await add(1);
  const assetEvents = [];
  t.mock.method(consoleLogger, 'info', (message, event) => {
    if (event?.event === 'checkpoint.assets') assetEvents.push(event);
    return consoleLogger;
  });
  await fs.chmod(directory, 0o500);
  try {
    checkpoint.recordOutcome(pool, () => true);
    await checkpoint.waitForPublication();
    assert.equal(checkpoint.failure, undefined);
    assert.equal(progress.failure, undefined);
    assert.equal(pool.aborts, 0);
    assert.equal(pool.resumes, 1);
    assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
    assert.equal((await latest(directory)).manifest.reason, 'initial');
    assert.equal((await fs.readdir(path.join(directory, 'checkpoint.snapshots'))).length, 2);
    assert.ok(await fs.stat(path.join(directory, page.findings_file)));
    assert.equal((await progress.readFindings(page)).pageTitle, 'Page 1');
    assert.deepEqual(assetEvents, []);
  } finally {
    await fs.chmod(directory, 0o700);
  }
  await add(2);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  const recovered = await latest(directory);
  assert.equal(recovered.manifest.outcomeCount, 2);
  assert.equal(recovered.manifest.findingsCount, 2);
  assert.equal(assetEvents.length, 1);
  assert.equal(assetEvents[0].previousCheckpointId, JSON.parse(before).checkpointId);
  assert.equal(assetEvents[0].assets.filter(file => file.relativePath.startsWith('findings/')).length, 2);
});

test('a failed periodic checkpoint retries only after another full interval and retains all outcomes', async t => {
  const { directory, checkpoint, progress, discovery, pool, add } = await fixture(t, 2);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const saveState = discovery.saveState.bind(discovery);
  let fail = true;
  const publication = t.mock.method(discovery, 'saveState', async () => {
    if (fail) throw Object.assign(new Error('Temporary disk full'), { code: 'ENOSPC' });
    return saveState();
  });
  const pause = pool.pause.bind(pool);
  let releasePause;
  pool.currentConcurrency = 1;
  pool.pause = () => {
    pool.pauses++;
    return new Promise(resolve => { releasePause = resolve; });
  };
  for (const number of [1, 2]) {
    await add(number);
    checkpoint.recordOutcome(pool, () => true);
  }
  await add(3);
  checkpoint.recordOutcome(pool, () => true);
  pool.currentConcurrency = 0;
  releasePause();
  await checkpoint.waitForPublication();
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
  assert.equal(checkpoint.failure, undefined);
  assert.equal(progress.failure, undefined);
  assert.equal(pool.aborts, 0);
  assert.equal(pool.resumes, 1);

  fail = false;
  pool.pause = pause;
  await add(4);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  assert.equal(publication.mock.callCount(), 1, 'Do not retry on the very next outcome');
  await add(5);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  const recovered = await latest(directory);
  assert.equal(publication.mock.callCount(), 2);
  assert.equal(recovered.manifest.outcomeCount, 5);
  assert.equal(recovered.manifest.findingsCount, 5);
  assert.equal(pool.resumes, 2);
});

test('three consecutive periodic failures stop scanning and preserve the previous checkpoint', async t => {
  const { directory, checkpoint, progress, discovery, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  t.mock.method(discovery, 'saveState', async () => {
    throw Object.assign(new Error('Persistent disk full'), { code: 'ENOSPC' });
  });
  for (const number of [1, 2, 3]) {
    await add(number);
    checkpoint.recordOutcome(pool, () => true);
    if (number < 3) await checkpoint.waitForPublication();
    else await assert.rejects(checkpoint.waitForPublication(), /Persistent disk full/);
  }
  assert.equal(progress.failure, checkpoint.failure);
  assert.equal(pool.resumes, 2);
  assert.equal(pool.aborts, 1);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
  await assert.rejects(checkpoint.finish(pool), /Persistent disk full/);
  assert.ok((await fs.readdir(path.join(directory, 'checkpoint.snapshots'))).every(name => !name.endsWith('.tmp')));
});

test('a successful periodic publication resets the consecutive failure count', async t => {
  const { directory, checkpoint, progress, discovery, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  const saveState = discovery.saveState.bind(discovery);
  let fail = true;
  t.mock.method(discovery, 'saveState', async () => {
    if (fail) throw Object.assign(new Error('Temporary disk full'), { code: 'ENOSPC' });
    return saveState();
  });
  for (const number of [1, 2, 3, 4, 5]) {
    fail = number !== 3;
    await add(number);
    checkpoint.recordOutcome(pool, () => true);
    await checkpoint.waitForPublication();
  }
  assert.equal(checkpoint.failure, undefined);
  assert.equal(progress.failure, undefined);
  assert.equal(pool.aborts, 0);
  assert.equal(pool.resumes, 5);
  assert.equal((await latest(directory)).manifest.outcomeCount, 3);
  fail = false;
  await checkpoint.finish(pool);
  assert.equal((await latest(directory)).manifest.outcomeCount, 5);
});

test('a periodic pause timeout resumes without capturing active work and a later checkpoint succeeds', async t => {
  const previousTimeout = process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
  process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = '20';
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
    else process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = previousTimeout;
  });
  const { directory, checkpoint, discovery, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const snapshot = t.mock.method(discovery, 'saveState');
  pool.currentConcurrency = 1;
  let completePause;
  pool.pause = () => {
    pool.pauses++;
    return new Promise(resolve => { completePause = resolve; });
  };
  await add(1);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  assert.equal(snapshot.mock.callCount(), 0, 'Never export queues while handlers are active');
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
  assert.equal(pool.resumes, 1);
  assert.equal(pool.aborts, 0);

  pool.currentConcurrency = 0;
  completePause();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshot.mock.callCount(), 0, 'A late pause completion must not publish the expired attempt');
  pool.pause = async () => { pool.pauses++; };
  await add(2);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  assert.equal(snapshot.mock.callCount(), 1);
  assert.equal((await latest(directory)).manifest.outcomeCount, 2);

  // An already-stopped pool can return from pause() with active handlers.
  pool.currentConcurrency = 1;
  pool.pause = async () => { pool.pauses++; };
  await add(3);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  assert.equal(snapshot.mock.callCount(), 1);
  assert.equal((await latest(directory)).manifest.outcomeCount, 2);
  assert.equal(pool.aborts, 0);
  pool.currentConcurrency = 0;
  await checkpoint.finish(pool);
  assert.equal((await latest(directory)).manifest.outcomeCount, 3);
});

test('a periodic failure never resumes an aborting scan, but finalization can recover', async t => {
  const { directory, checkpoint, discovery, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  const saveState = discovery.saveState.bind(discovery);
  let fail = true;
  t.mock.method(discovery, 'saveState', async () => {
    if (fail) throw Object.assign(new Error('Temporary disk full'), { code: 'ENOSPC' });
    return saveState();
  });
  let canResume = true;
  await add(1);
  checkpoint.recordOutcome(pool, () => canResume);
  canResume = false;
  await checkpoint.waitForPublication();
  assert.equal(pool.resumes, 0);
  assert.equal(pool.aborts, 1);
  fail = false;
  await checkpoint.finish(pool);
  assert.equal((await latest(directory)).manifest.reason, 'final');
  assert.equal(pool.resumes, 0);
});

test('a drain timeout during shutdown prevents an unsafe final checkpoint', async t => {
  const previousTimeout = process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
  process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = '20';
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
    else process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = previousTimeout;
  });
  const { directory, checkpoint, progress, pool, add } = await fixture(t, 1);
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  let completePause;
  pool.currentConcurrency = 1;
  pool.pause = () => new Promise(resolve => { completePause = resolve; });
  let canResume = true;
  await add(1);
  checkpoint.recordOutcome(pool, () => canResume);
  canResume = false;
  await assert.rejects(checkpoint.waitForPublication(), /Timed out waiting for the crawler to pause/);
  assert.equal(progress.failure, checkpoint.failure);
  assert.equal(pool.aborts, 1);
  assert.equal(pool.resumes, 0);
  pool.currentConcurrency = 0;
  completePause();
  await assert.rejects(checkpoint.finish(), /Timed out waiting for the crawler to pause/);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
});

test('initial and final checkpoint failures propagate immediately', async t => {
  const { directory, checkpoint, discovery, pool } = await fixture(t);
  const snapshot = t.mock.method(discovery, 'saveState', async () => {
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  await assert.rejects(checkpoint.initialize(), /Disk full/);
  assert.equal(await fs.stat(path.join(directory, 'latest.json')).catch(() => null), null);
  snapshot.mock.restore();
  await checkpoint.initialize();
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  t.mock.method(discovery, 'saveState', async () => {
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  await assert.rejects(checkpoint.finish(pool), /Disk full/);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
});

test('invalid checkpoint drain timeouts fail before scanning', async t => {
  const { configuration, progress, discovery } = await fixture(t);
  const previousTimeout = process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS;
    else process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = previousTimeout;
  });
  for (const value of ['0', '-1', 'invalid', '1.5', '2147483648']) {
    process.env.OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS = value;
    assert.throws(() => new ScanCheckpointCoordinator(configuration, progress, discovery),
      /OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS must be a positive integer/);
  }
});

test('stopping the crawler publishes remaining outcomes without resuming work', async t => {
  const {
    directory,
    checkpoint,
    pool,
    add,
  } = await fixture(t, 1);
  await checkpoint.initialize();
  await add(1, 404);
  pool.currentConcurrency = 1;
  checkpoint.recordOutcome(pool, () => false);
  const finishing = checkpoint.finish(pool);
  await add(2);
  checkpoint.recordOutcome(pool, () => false);
  pool.currentConcurrency = 0;
  await finishing;
  const saved = await latest(directory);
  assert.equal(saved.manifest.reason, 'final');
  assert.equal(saved.manifest.outcomeCount, 2);
  assert.equal(saved.manifest.pages.failed, 1);
  assert.equal(saved.manifest.pages.scanned, 1);
  assert.equal(pool.pauses, 0);
  assert.equal(pool.resumes, 0);
});

test('initialization stays idempotent across intelligent phases and retains cumulative outcomes', async t => {
  const { directory, checkpoint, discovery, progress, pool, add } = await fixture(t, 2, true);
  discovery.intelligentCrawl = { phase: 'sitemap', sitemapUrls: ['https://example.com/sitemap.xml'] };
  discovery.sitemapFetchSummary = { totalLinksFetchedFromSitemaps: 2, fetchedSitemaps: [] };
  await checkpoint.initialize();
  const initial = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  await add(1);
  checkpoint.recordOutcome(pool, () => true);
  await discovery.discoveryQueue.addRequest({ url: 'https://example.com/discovered' });
  progress.discover('https://example.com/discovered');
  discovery.intelligentCrawl.phase = 'domain';
  await checkpoint.initialize();
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), initial);
  await add(2);
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.waitForPublication();
  const saved = await latest(directory);
  assert.equal(saved.manifest.outcomeCount, 2);
  assert.equal(saved.queue.intelligentCrawl.phase, 'domain');
  assert.deepEqual(saved.queue.queues.map(queue => queue.role), ['sitemap', 'discovery']);
  assert.equal(saved.queue.queues[1].pendingRequests, 1);
  assert.equal(saved.manifest.findingsCount, 2);
});
