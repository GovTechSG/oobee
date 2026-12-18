import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ScanCheckpointCoordinator } from '../dist/resume/scanCheckpointCoordinator.js';
import { ScanDiscoveryQueue } from '../dist/resume/pageDiscovery/scanDiscoveryQueue.js';
import { CheckpointScanPageProgressTracker } from '../dist/resume/checkpointScanPageProgressTracker.js';
import { loadLocalCheckpoint, restoreLocalCheckpoint } from '../dist/resume/restoreLocalCheckpoint.js';

test('eligible failures recover on the third resume while exclusions and successful findings survive further resumes', async t => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-retry-state-'));
  const directory = path.join(fixtureRoot, 'checkpoints');
  await fs.mkdir(directory);
  const working = path.join(directory, 'temporary-scan-state');
  const scanId = 'retry-state';
  let progress = await CheckpointScanPageProgressTracker.open(scanId, working, directory);
  let discovery = await ScanDiscoveryQueue.open(scanId, working, 'crawlDomain');
  t.after(async () => {
    await discovery.close();
    progress.close();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });
  const configuration = {
    schemaVersion: 1,
    scanId,
    createdAt: new Date().toISOString(),
    oobeeVersion: 'test',
    checkpoint: { kind: 'local', directory },
    checkpointEveryOutcomes: 100,
    entryUrl: 'https://example.com/success',
    initialRunToken: 'first-run',
    reportDirectory: path.join(directory, 'reports', 'first-run'),
    pageCaptureOptions: { saveDom: false, savePageScreenshot: false, saveComputedStyles: false },
    scanOptions: { scanner: 'Website', maxpages: 20, fileTypes: 'html-only' },
  };
  const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
  const eligible = new Set();
  const exclusions = new Set();
  const records = [
    ['success', 200],
    ['403', 403],
    ['404', 404],
    ['429', 429],
    ['500', 500],
    ['529', 529],
    ['gone', 410],
    ['policy-excluded', 0],
    ['unknown-response', 0],
    ['interrupted', null],
    ['pending', undefined],
  ];
  const coordinator = new ScanCheckpointCoordinator(configuration, progress, discovery);
  for (const [label, status] of records) {
    const url = `https://example.com/${label}`;
    const added = await discovery.queue.addRequest({
      url,
      label: url,
      retryCount: 2,
      noRetry: true,
      userData: { rateLimitRetried: true, serverErrorRetried: true },
    });
    progress.discover(url);
    const request = await discovery.queue.getRequest(added.requestId);
    if (status === undefined) {
      eligible.add(url);
      continue;
    }
    progress.beginAttempt(url);
    if (status === null) {
      eligible.add(url);
      continue;
    }
    if (status === 200) {
      progress.markScanned(
        await progress.saveFindings(url, url, status, { url, pageTitle: label, passed: {} }),
      );
    } else if (label === 'policy-excluded') {
      progress.recordExclusion(url, status, 'Policy exclusion');
      exclusions.add(url);
    } else {
      progress.recordFailure(url, status, `HTTP ${status}`);
      if (status === 410) exclusions.add(url);
      else eligible.add(url);
    }
    discovery.setPageLinkDiscoveryCompleted(request, status === 200);
    await discovery.queue.markRequestHandled(request);
    coordinator.recordOutcome(pool, () => true);
  }
  await coordinator.finish();
  for (let resume = 1; resume <= 4; resume++) {
    const loaded = await loadLocalCheckpoint(directory);
    const retained = loaded.pageProgressRecords.filter(page => page.status === 'scanned');
    const originals = new Map(
      await Promise.all(
        retained.map(async page => [
          page.url,
          await fs.readFile(path.join(loaded.sharedAssetsDirectory, page.findings_file)),
        ]),
      ),
    );
    await discovery.close();
    progress.close();
    await restoreLocalCheckpoint(loaded);
    progress = await CheckpointScanPageProgressTracker.open(scanId, working, directory);
    discovery = await ScanDiscoveryQueue.open(scanId, working, 'crawlDomain');
    const restored = await discovery.saveState();
    const pending = restored.queues[0].requests.filter(item => item.state === 'pending');
    assert.deepEqual(
      new Set(pending.map(item => item.request.url)),
      resume <= 3 ? eligible : new Set(),
    );
    for (const item of pending) {
      assert.equal(item.request.retryCount, 0);
      assert.equal(item.request.noRetry, false);
      assert.equal(item.request.userData.rateLimitRetried, undefined);
      assert.equal(item.request.userData.serverErrorRetried, undefined);
    }
    const nextCoordinator = new ScanCheckpointCoordinator(
      loaded.configuration,
      progress,
      discovery,
      loaded.checkpointMetadata.outcomeCount,
      loaded.referencedAssetFiles,
      loaded.checkpointMetadata.checkpointId,
    );
    await nextCoordinator.initialize();
    for (
      let request = await discovery.queue.fetchNextRequest();
      request;
      request = await discovery.queue.fetchNextRequest()
    ) {
      assert.ok(!exclusions.has(request.url));
      assert.ok(!originals.has(request.url));
      const previousAttempts = progress.getPage(request.url).attempts;
      progress.beginAttempt(request.url);
      if (resume < 3) {
        progress.recordFailure(request.url, resume === 1 ? 500 : 529, 'Still unavailable');
      } else {
        progress.markScanned(
          await progress.saveFindings(request.url, request.url, 200, {
            url: request.url,
            pageTitle: 'Recovered',
            passed: {},
          }),
        );
      }
      assert.equal(progress.getPage(request.url).attempts, previousAttempts + 1);
      discovery.setPageLinkDiscoveryCompleted(request, resume >= 3);
      await discovery.queue.markRequestHandled(request);
      nextCoordinator.recordOutcome(pool, () => true);
    }
    await nextCoordinator.finish();
    const saved = await loadLocalCheckpoint(directory);
    assert.equal(saved.checkpointMetadata.pages.scanned, resume < 3 ? 1 : eligible.size + 1);
    assert.equal(saved.checkpointMetadata.pages.excluded, exclusions.size);
    assert.equal(saved.checkpointMetadata.outcomeCount, loaded.checkpointMetadata.outcomeCount + pending.length);
    for (const page of retained) {
      const current = progress.getPage(page.url);
      assert.deepEqual(current, page);
      assert.deepEqual(
        await fs.readFile(path.join(saved.sharedAssetsDirectory, current.findings_file)),
        originals.get(page.url),
      );
    }
  }
});
