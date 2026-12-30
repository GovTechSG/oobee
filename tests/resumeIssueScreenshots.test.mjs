import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  issueScreenshot,
  issueScreenshotPath,
  writeIssueScreenshot,
} from './fixtures/issueScreenshot.mjs';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { CheckpointScanPageProgressTracker } = await import('../dist/resume/checkpointScanPageProgressTracker.js');
const { ScanDiscoveryQueue } = await import('../dist/resume/pageDiscovery/scanDiscoveryQueue.js');
const { ScanCheckpointCoordinator } = await import('../dist/resume/scanCheckpointCoordinator.js');
const { loadLocalCheckpoint, restoreLocalCheckpoint } =
  await import('../dist/resume/restoreLocalCheckpoint.js');
const { takeScreenshotForHTMLElements } =
  await import('../dist/screenshotFunc/htmlScreenshotFunc.js');

const pageFindings = (url, screenshotPath = issueScreenshotPath) => ({
  pageTitle: url,
  mustFix: { rules: { 'image-alt': { items: [{ html: '<img>', screenshotPath }] } } },
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-issue-screenshots-'));
  const directory = path.join(root, 'scan');
  const temporary = path.join(directory, 'temporary-scan-state');
  const source = path.join(root, 'original-attempt');
  const progress = await CheckpointScanPageProgressTracker.open('screenshots', temporary, directory);
  const discovery = await ScanDiscoveryQueue.open('screenshots', temporary, 'crawlDomain');
  const configuration = {
    schemaVersion: 1,
    scanId: 'screenshots',
    createdAt: new Date().toISOString(),
    oobeeVersion: 'test',
    entryUrl: 'https://example.com/page-1',
    initialRunToken: 'initial',
    reportDirectory: path.join(directory, 'reports', 'initial'),
    pageCaptureOptions: { saveDom: false, savePageScreenshot: false, saveComputedStyles: false },
    checkpoint: { kind: 'local', directory },
    checkpointEveryOutcomes: 20,
    scanOptions: {
      scanner: 'Website',
      maxpages: 2,
      fileTypes: 'html-only',
      additional: 'screenshots',
    },
  };
  const coordinator = new ScanCheckpointCoordinator(configuration, progress, discovery);
  const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
  t.after(async () => {
    progress.close();
    await discovery.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    root,
    directory,
    temporary,
    source,
    progress,
    discovery,
    configuration,
    coordinator,
    pool,
  };
}

test('capture awaits image writes and identical images are available in separate attempt folders', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-capture-images-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const locator = {
    async scrollIntoViewIfNeeded() {},
    async isVisible() {
      return true;
    },
    async screenshot() {
      return issueScreenshot;
    },
  };
  const page = {
    locator() {
      return {
        async all() {
          return [locator];
        },
      };
    },
  };
  const capture = async directory => {
    const result = await takeScreenshotForHTMLElements(
      [{ id: 'image-alt', nodes: [{ target: ['img'] }] }],
      page,
      directory,
    );
    assert.equal(result[0].nodes[0].screenshotPath, issueScreenshotPath);
    assert.deepEqual(await fs.readFile(path.join(directory, issueScreenshotPath)), issueScreenshot);
  };
  await capture(path.join(root, 'attempt-1'));
  await capture(path.join(root, 'attempt-2'));
  await Promise.all([capture(path.join(root, 'attempt-3')), capture(path.join(root, 'attempt-3'))]);
});

test('published images survive loss of the original attempt and repeated checkpoint restores', async t => {
  const state = await fixture(t);
  const { source, progress, discovery, coordinator, pool, directory, temporary } = state;
  const url = state.configuration.entryUrl;
  await writeIssueScreenshot(source);
  await discovery.queue.addRequest({ url });
  progress.beginAttempt(url);
  await coordinator.initialize();
  const saved = await progress.saveFindings(url, url, 200, pageFindings(url), source);
  assert.equal(progress.getPage(url).status, 'in_progress');
  assert.deepEqual(await fs.readFile(path.join(progress.sharedAssetsDirectory, issueScreenshotPath)), issueScreenshot);
  progress.markScanned(saved);
  const request = await discovery.queue.fetchNextRequest();
  discovery.setPageLinkDiscoveryCompleted(request, true);
  await discovery.queue.markRequestHandled(request);
  // An image referenced only by unaccepted findings must not enter the checkpoint.
  const orphan = await writeIssueScreenshot(
    source,
    Buffer.concat([issueScreenshot, Buffer.from('orphan')]),
  );
  await fs.writeFile(path.join(temporary, 'unreferenced.jpeg'), issueScreenshot);
  await progress.saveFindings(
    'https://example.com/orphan',
    url,
    200,
    pageFindings(url, orphan),
    source,
  );
  coordinator.recordOutcome(pool, () => true);
  await coordinator.finish(pool);
  progress.close();
  await discovery.close();
  await fs.rm(source, { recursive: true });
  await fs.rm(temporary, { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    const checkpoint = await loadLocalCheckpoint(directory);
    assert.deepEqual(checkpoint.issueScreenshotPaths, [issueScreenshotPath]);
    assert.equal(checkpoint.checkpointMetadata.findingsCount, 1);
    assert.deepEqual(
      checkpoint.referencedAssetFiles.filter(file => file.startsWith('elemScreenshots/')),
      [issueScreenshotPath],
    );
    assert.equal(
      await fs
        .stat(path.join(checkpoint.checkpointSnapshotDirectory, 'unreferenced.jpeg'))
        .catch(() => null),
      null,
    );
    assert.equal(
      await fs.stat(path.join(checkpoint.checkpointSnapshotDirectory, orphan)).catch(() => null),
      null,
    );
    await restoreLocalCheckpoint(checkpoint);
    assert.deepEqual(await fs.readFile(path.join(progress.sharedAssetsDirectory, issueScreenshotPath)), issueScreenshot);
    const restored = await CheckpointScanPageProgressTracker.open('screenshots', temporary, directory);
    assert.equal(
      (await restored.readFindings(restored.getPage(url))).mustFix.rules['image-alt'].items[0]
        .screenshotPath,
      issueScreenshotPath,
    );
    restored.close();
    await fs.rm(temporary, { recursive: true });
  }
});

test('missing, unsafe or corrupt source images fail only their page', async t => {
  for (const [kind, screenshotPath] of [
    ['missing', issueScreenshotPath],
    ['unsafe', '../outside.jpeg'],
    ['corrupt', issueScreenshotPath],
  ]) {
    await t.test(kind, async t => {
      const { progress, source, temporary } = await fixture(t);
      const url = 'https://example.com/page-1';
      progress.beginAttempt(url);
      if (kind === 'corrupt') {
        await writeIssueScreenshot(source);
        await fs.writeFile(path.join(source, screenshotPath), 'corrupt source image');
      }
      await assert.rejects(
        progress.saveFindings(url, url, 200, pageFindings(url, screenshotPath), source),
        /ENOENT|Invalid saved issue screenshot reference|Invalid saved checkpoint asset content/,
      );
      assert.equal(progress.getPage(url).status, 'failed');
      assert.equal(progress.getPage(url).findings_file, null);
      assert.equal(progress.failure, undefined);
      assert.deepEqual(await fs.readdir(path.join(progress.sharedAssetsDirectory, 'findings')), []);
      const nextUrl = 'https://example.com/page-2';
      progress.markScanned(await progress.saveFindings(nextUrl, nextUrl, 200, { pageTitle: 'Next page' }));
      assert.equal(progress.getPage(nextUrl).status, 'scanned');
    });
  }
});

test('corruption in an existing shared checkpoint image remains fatal', async t => {
  const { progress, source, directory } = await fixture(t);
  await writeIssueScreenshot(source);
  await writeIssueScreenshot(directory);
  await fs.writeFile(path.join(directory, issueScreenshotPath), 'corrupt shared image');
  const url = 'https://example.com/page-1';
  progress.beginAttempt(url);

  await assert.rejects(progress.saveFindings(url, url, 200, pageFindings(url), source),
    /Invalid saved checkpoint asset content/);
  const fatalError = progress.failure;
  assert.ok(fatalError instanceof Error);
  assert.equal(progress.getPage(url).status, 'in_progress');
  assert.equal(progress.getPage(url).findings_file, null);
  assert.throws(() => progress.discover('https://example.com/page-2'), error => error === fatalError);
  await assert.rejects(progress.saveSnapshot(path.join(directory, 'unsafe.sqlite')), error => error === fatalError);
});

test('missing or corrupted checkpoint images fail validation before replacing temporary state', async t => {
  const { source, progress, coordinator, directory, temporary } = await fixture(t);
  await writeIssueScreenshot(source);
  const url = 'https://example.com/page-1';
  progress.markScanned(await progress.saveFindings(url, url, 200, pageFindings(url), source));
  await coordinator.initialize();
  const checkpoint = await loadLocalCheckpoint(directory);
  const file = path.join(checkpoint.sharedAssetsDirectory, issueScreenshotPath);
  const marker = path.join(temporary, 'keep-current-attempt.txt');
  await fs.writeFile(marker, 'retained');
  await fs.writeFile(file, 'corrupted image');
  await assert.rejects(loadLocalCheckpoint(directory), /Invalid saved checkpoint asset content/);
  await fs.unlink(file);
  await assert.rejects(loadLocalCheckpoint(directory), /ENOENT/);
  assert.equal(await fs.readFile(marker, 'utf8'), 'retained');
});

test('an incomplete image checkpoint leaves the last published snapshot usable', async t => {
  const { source, progress, coordinator, directory, temporary } = await fixture(t);
  await writeIssueScreenshot(source);
  const url = 'https://example.com/page-1';
  progress.markScanned(await progress.saveFindings(url, url, 200, pageFindings(url), source));
  await coordinator.initialize();
  const pointer = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const secondUrl = 'https://example.com/page-2';
  const secondImage = await writeIssueScreenshot(source, Buffer.concat([issueScreenshot, Buffer.from('second')]));
  progress.markScanned(await progress.saveFindings(secondUrl, secondUrl, 200, pageFindings(secondUrl, secondImage), source));
  await fs.unlink(path.join(progress.sharedAssetsDirectory, secondImage));
  await assert.rejects(coordinator.finish(), /ENOENT/);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointer);
  assert.deepEqual((await loadLocalCheckpoint(directory)).issueScreenshotPaths, [
    issueScreenshotPath,
  ]);
});
