import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writePageCapture } from './fixtures/pageCapture.mjs';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { CheckpointScanPageProgressTracker } = await import('../dist/resume/checkpointScanPageProgressTracker.js');
const { ScanDiscoveryQueue } = await import('../dist/resume/pageDiscovery/scanDiscoveryQueue.js');
const { ScanCheckpointCoordinator } = await import('../dist/resume/scanCheckpointCoordinator.js');
const { loadLocalCheckpoint, restoreLocalCheckpoint } =
  await import('../dist/resume/restoreLocalCheckpoint.js');
const { getPageCapturePaths, validatePageCaptureEntry } =
  await import('../dist/resume/pageCaptureFiles/checkpointHtmlPageAndFullScreenshotCaptures.js');

async function fixture(t) {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-resume-captures-'));
  const root = path.join(fixtureRoot, 'checkpoints');
  await fs.mkdir(root);
  const working = path.join(root, 'temporary-scan-state');
  const progress = await CheckpointScanPageProgressTracker.open('captures', working, root);
  const discovery = await ScanDiscoveryQueue.open('captures', working, 'crawlDomain');
  const url = 'https://example.com/page-1';
  const configuration = {
    schemaVersion: 1,
    scanId: 'captures',
    createdAt: new Date().toISOString(),
    oobeeVersion: 'test',
    entryUrl: url,
    initialRunToken: 'initial',
    reportDirectory: path.join(root, 'reports', 'initial'),
    checkpoint: { kind: 'local', directory: root },
    checkpointEveryOutcomes: 2,
    pageCaptureOptions: { saveDom: true, savePageScreenshot: true, saveComputedStyles: true },
    scanOptions: { scanner: 'Website', maxpages: 2, fileTypes: 'html-only' },
  };
  const coordinator = new ScanCheckpointCoordinator(configuration, progress, discovery);
  t.after(async () => {
    progress.close();
    await discovery.close();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });
  const add = async (pageUrl = url) => {
    const capture = await writePageCapture(working, pageUrl);
    const saved = await progress.saveFindings(
      pageUrl,
      pageUrl,
      200,
      { pageTitle: pageUrl },
      undefined,
      capture,
    );
    return { saved, capture };
  };
  return { root, working, progress, discovery, coordinator, url, add };
}

test('accepted desktop/mobile captures survive source loss and repeated checkpoint restore', async t => {
  const { root, working, progress, discovery, coordinator, url, add } = await fixture(t);
  const { saved, capture } = await add();
  const original = await Promise.all(
    getPageCaptureSourcePaths(capture).map(file => fs.readFile(path.join(working, file))),
  );
  progress.markScanned(saved);
  await add('https://example.com/unaccepted');
  await coordinator.initialize();
  assert.equal(await fs.stat(path.join(working, 'pageDOMs')).catch(() => null), null,
    'Published captures must not leave another full copy in temporary state');
  progress.close();
  await discovery.close();
  await fs.rm(working, { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    const checkpoint = await loadLocalCheckpoint(root);
    assert.equal(checkpoint.pageCaptures.length, 1);
    assert.equal(checkpoint.pageCaptures[0].url, url);
    assert.equal(checkpoint.configuration.pageCaptureOptions.saveDom, true);
    const files = getPageCapturePaths(checkpoint.pageCaptures[0]);
    assert.equal(files.length, 6);
    const published = checkpoint.referencedAssetFiles.filter(file => file.startsWith('pageDOMs/'));
    assert.equal(published.length, 6, 'Unaccepted captures must not enter the checkpoint');
    assert.equal(await fs.stat(path.join(checkpoint.checkpointSnapshotDirectory, 'pageDOMs')).catch(() => null), null);
    await restoreLocalCheckpoint(checkpoint);
    for (const [index, file] of files.entries()) {
      assert.deepEqual(await fs.readFile(path.join(checkpoint.sharedAssetsDirectory, file)), original[index]);
    }
    await fs.rm(working, { recursive: true });
  }
});

test('missing and corrupted capture files preserve live state and the last complete checkpoint', async t => {
  const { root, working, progress, coordinator, add } = await fixture(t);
  const { saved } = await add();
  progress.markScanned(saved);
  await coordinator.initialize();
  const before = await fs.readFile(path.join(root, 'latest.json'), 'utf8');
  const checkpoint = await loadLocalCheckpoint(root);
  const file = getPageCapturePaths(checkpoint.pageCaptures[0])[0];
  const second = await add('https://example.com/page-2');
  progress.markScanned(second.saved);
  const secondCapture = (await progress.readSavedPageResult(progress.getPage('https://example.com/page-2'))).pageCapture;
  await fs.unlink(path.join(progress.sharedAssetsDirectory, secondCapture.desktopDom));
  await assert.rejects(coordinator.finish(), /ENOENT/);
  assert.equal(await fs.readFile(path.join(root, 'latest.json'), 'utf8'), before);
  await fs.writeFile(path.join(working, 'keep.txt'), 'current state');
  const publishedFile = path.join(checkpoint.sharedAssetsDirectory, file);
  await fs.writeFile(publishedFile, 'corrupt');
  await assert.rejects(loadLocalCheckpoint(root), /Invalid saved checkpoint asset content/);
  await fs.unlink(publishedFile);
  await assert.rejects(loadLocalCheckpoint(root), /ENOENT/);
  assert.equal(await fs.readFile(path.join(working, 'keep.txt'), 'utf8'), 'current state');
});

test('capture errors remain recorded without requiring a file that was never captured', async t => {
  const { root, working, progress, coordinator, url } = await fixture(t);
  const capture = await writePageCapture(working, url);
  await fs.unlink(path.join(working, capture.mobileScreenshot));
  delete capture.mobileScreenshot;
  capture.errors.push('Mobile screenshot failed: page closed');
  progress.markScanned(
    await progress.saveFindings(url, url, 200, { pageTitle: url }, undefined, capture),
  );
  await coordinator.initialize();
  const checkpoint = await loadLocalCheckpoint(root);
  assert.equal(getPageCapturePaths(checkpoint.pageCaptures[0]).length, 5);
  assert.deepEqual(checkpoint.pageCaptures[0].errors, capture.errors);
});

test('unsafe paths, wrong page identities and missing source files are rejected', async t => {
  const { working, progress, url } = await fixture(t);
  const capture = await writePageCapture(working, url);
  assert.throws(
    () => validatePageCaptureEntry(capture, 'https://other.example'),
    /Invalid saved page capture/,
  );
  assert.throws(
    () => validatePageCaptureEntry({ ...capture, desktopDom: '../outside.html' }, url),
    /Invalid saved page capture reference/,
  );
  await fs.unlink(path.join(working, capture.desktopDom));
  await assert.rejects(progress.saveFindings(url, url, 200, {}, undefined, capture), /ENOENT/);
  assert.equal(progress.getPage(url)?.status, 'failed');
  assert.equal(progress.getPage(url)?.findings_file, null);
  assert.equal(progress.failure, undefined);
  assert.deepEqual(await fs.readdir(path.join(progress.sharedAssetsDirectory, 'findings')), []);
  const nextUrl = 'https://example.com/next';
  progress.markScanned(await progress.saveFindings(nextUrl, nextUrl, 200, { pageTitle: 'Next page' }));
  assert.equal(progress.getPage(nextUrl).status, 'scanned');
});

test('restore rejects invalid saved capture settings', async t => {
  const { root, coordinator } = await fixture(t);
  await coordinator.initialize();
  const checkpoint = await loadLocalCheckpoint(root);
  const file = path.join(checkpoint.checkpointSnapshotDirectory, 'scan-config.json');
  const configuration = JSON.parse(await fs.readFile(file, 'utf8'));
  configuration.pageCaptureOptions.saveDom = 'yes';
  await fs.writeFile(file, JSON.stringify(configuration));
  await assert.rejects(loadLocalCheckpoint(root), /Invalid saved page capture options/);
});

function getPageCaptureSourcePaths(entry) {
  return [
    'desktopDom',
    'mobileDom',
    'desktopScreenshot',
    'mobileScreenshot',
    'desktopComputedStyles',
    'mobileComputedStyles',
  ].map(field => entry[field]);
}
