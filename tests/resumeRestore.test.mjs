import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ScanCheckpointCoordinator } from '../dist/resume/checkpoint.js';
import { ScanDiscoveryQueue } from '../dist/resume/discovery.js';
import { ScanProgressTracker } from '../dist/resume/progress.js';
import { loadLocalCheckpoint, restoreLocalCheckpoint } from '../dist/resume/restore.js';
import { consoleLogger } from '../dist/logs.js';

async function fixture(t, { unfinishedDiscovery = false, initial = false, scanner = 'Website', fallback = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-restore-'));
  const working = path.join(directory, 'working');
  let progress = await ScanProgressTracker.open('scan-001', working);
  const queueName = scanner === 'Intelligent' ? 'crawlIntelligent-sitemap' : scanner === 'LocalFile' ? 'crawlLocalFile' : scanner === 'Sitemap' ? 'crawlSitemap' : 'crawlDomain';
  const discoveryQueueName = scanner === 'Intelligent' ? 'crawlIntelligent-discovery' : undefined;
  let discovery = await ScanDiscoveryQueue.open('scan-001', working, queueName, discoveryQueueName);

  if (!fallback && (scanner === 'Sitemap' || scanner === 'LocalFile' || scanner === 'Intelligent')) {
    discovery.sitemapFetchSummary = {
      totalLinksFetchedFromSitemaps: initial ? 1 : 4,
      fetchedSitemaps: [
        {
          url: 'https://example.com/sitemap.xml',
          fetchedLinks: initial ? 1 : 4
        }
      ],
    };
  }

  if (scanner === 'Intelligent') {
    discovery.intelligentCrawl = fallback ? { phase: 'domain', sitemapUrls: [] }
      : { phase: 'sitemap', sitemapUrls: ['https://example.com/sitemap.xml'] };
  }

  t.after(async () => {
    await discovery.close();
    progress.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const configuration = {
    schemaVersion: 1,
    scanId: 'scan-001',
    createdAt: new Date().toISOString(),
    oobeeVersion: 'test',
    checkpoint: { kind: 'local', directory },
    checkpointEveryOutcomes: 2,
    entryUrl: scanner === 'LocalFile' ? 'file:///unavailable/original-sitemap.xml' : scanner === 'Sitemap' ? 'https://example.com/sitemap.xml' : 'https://example.com/page-1',
    initialRunToken: 'original-run',
    scanOptions: {
      scanner,
      maxpages: 5,
      browserToRun: 'chrome',
      fileTypes: 'html-only',
    },
  };
  for (let number = 1; number <= (initial ? 1 : 4); number++) {
    const url = `https://example.com/page-${number}`;
    const targetQueue = fallback ? discovery.discoveryQueue : discovery.queue;
    const added = await targetQueue.addRequest({
      url,
      label: url,
      retryCount: number === 3 ? 2 : 0,
      noRetry: number === 3,
      userData: number === 3 ? { rateLimitRetried: true } : {},
    });
    progress.discover(url);
    if (!initial && number <= 2) {
      progress.beginAttempt(url);
      progress.markScanned(
        await progress.saveFindings(url, url, 200, {
          url,
          pageTitle: `Page ${number}`,
          passed: {},
        }),
      );
      const request = await targetQueue.getRequest(added.requestId);
      discovery.setDiscoveryComplete(request, !(unfinishedDiscovery && number === 2));
      await targetQueue.markRequestHandled(request);
    }
  }
  const checkpoint = new ScanCheckpointCoordinator(configuration, progress, discovery);
  if (initial) await checkpoint.initialize();
  else {
    const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
    checkpoint.recordOutcome(pool, () => true);
    checkpoint.recordOutcome(pool, () => true);
    await checkpoint.waitForPublication();
  }
  async function restore(loaded) {
    await discovery.close();
    progress.close();
    await restoreLocalCheckpoint(loaded);
    progress = await ScanProgressTracker.open('scan-001', working);
    discovery = await ScanDiscoveryQueue.open('scan-001', working, queueName, discoveryQueueName);
    discovery.sitemapFetchSummary = loaded.discovery.sitemapFetchSummary;
    discovery.intelligentCrawl = loaded.discovery.intelligentCrawl;
    return { progress, discovery };
  }
  return { directory, working, progress, discovery, restore, checkpoint };
}

test('restore uses the published state, retains findings and recovers pending native requests', async t => {
  const fixtureState = await fixture(t);
  const { directory, progress, restore, working } = fixtureState;
  const page3 = 'https://example.com/page-3';
  progress.beginAttempt(page3);
  progress.markScanned(
    await progress.saveFindings(page3, page3, 200, { pageTitle: 'newer working result' }),
  );
  const pointerBefore = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const loaded = await loadLocalCheckpoint('scan-001', directory);
  assert.equal(loaded.pages.filter(page => page.status === 'scanned').length, 2);
  const retained = loaded.pages.filter(page => page.status === 'scanned');
  const originals = await Promise.all(
    retained.map(page => fs.readFile(path.join(loaded.directory, page.findings_file))),
  );
  const restored = await restore(loaded);
  assert.equal(restored.progress.getPage(page3).status, 'pending');
  assert.equal((await restored.discovery.queue.getInfo()).handledRequestCount, 2);
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 2);
  const resumedPage3 = (await restored.discovery.saveState()).queues[0].requests.find(
    item => item.request.url === page3,
  ).request;
  assert.equal(resumedPage3.retryCount, 0);
  assert.equal(resumedPage3.noRetry, false);
  assert.equal(resumedPage3.userData.rateLimitRetried, undefined);
  const next = await restored.discovery.queue.fetchNextRequest();
  assert.ok(['https://example.com/page-3', 'https://example.com/page-4'].includes(next.url));
  assert.equal(next.retryCount, 0);
  assert.equal(next.noRetry, false);
  assert.equal(next.label, next.url);
  for (let index = 0; index < retained.length; index++) {
    assert.deepEqual(
      await fs.readFile(path.join(working, retained[index].findings_file)),
      originals[index],
    );
  }
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointerBefore);
  const coordinator = new ScanCheckpointCoordinator(
    loaded.configuration,
    restored.progress,
    restored.discovery,
    loaded.manifest.outcomeCount,
  );
  await coordinator.initialize();
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointerBefore);
  await coordinator.finish();
  const final = await loadLocalCheckpoint('scan-001', directory);
  assert.equal(final.manifest.outcomeCount, 2);
  assert.equal(final.manifest.pages.scanned, 2);
});

test('CLI resumes selected by directory stop before browser setup when the saved limit is reached', async t => {
  const { directory, working } = await fixture(t);
  const pointerBefore = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const pointer = JSON.parse(pointerBefore);
  const configFile = path.join(directory, pointer.checkpointDirectory, 'scan-config.json');
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  config.scanOptions.maxpages = 2;
  config.scanOptions.browserToRun = 'missing-browser';
  await fs.writeFile(configFile, JSON.stringify(config));
  const databaseBefore = await fs.readFile(path.join(working, 'progress.sqlite'));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  for (const scannerArgs of [['-c', '2'], ['-c', 'website'], ['-c', '2', '-u', config.entryUrl, '-p', '2', '--checkpoint-every-outcomes', '2']]) {
    const result = spawnSync(process.execPath, ['--use-system-ca', cli,
      ...scannerArgs, '--checkpoint-dir', directory], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: process.env.HOME,
        OOBEE_DISABLE_TELEMETRY: '1', OOBEE_VERBOSE: 'false', OOBEE_LOGS_PATH: path.join(directory, 'logs') },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /already reached its successful-page limit.*\(2\/2\)/);
    assert.doesNotMatch(result.stdout + result.stderr, /Starting scan|Preferred browser|Resume queue rebuilt/);
    assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointerBefore);
    assert.deepEqual(await fs.readFile(path.join(working, 'progress.sqlite')), databaseBefore);
    assert.equal(await fs.stat(path.join(directory, 'results')).catch(() => null), null);
  }
});

test('resume diagnostics describe retained results, retries and discovery without logging credentials', async t => {
  const state = await fixture(t, { unfinishedDiscovery: true });
  const failedUrl = 'https://example.com/page-3';
  state.progress.beginAttempt(failedUrl);
  state.progress.recordFailure(failedUrl, 403, 'Forbidden');
  state.progress.beginAttempt('https://example.com/page-4');
  const snapshot = await state.discovery.saveState();
  const failedRequest = snapshot.queues[0].requests.find(item => item.request.url === failedUrl);
  await state.discovery.queue.markRequestHandled(await state.discovery.queue.getRequest(failedRequest.request.id));
  state.checkpoint.recordOutcome({ currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} }, () => true);
  await state.checkpoint.finish();

  const pointer = JSON.parse(await fs.readFile(path.join(state.directory, 'latest.json'), 'utf8'));
  const folder = path.join(state.directory, pointer.checkpointDirectory);
  const configFile = path.join(folder, 'scan-config.json');
  const configuration = JSON.parse(await fs.readFile(configFile, 'utf8'));
  configuration.scanOptions.header = JSON.stringify({ Authorization: 'Bearer private-header-value' });
  await fs.writeFile(configFile, JSON.stringify(configuration));
  const queueFile = path.join(folder, 'crawlee-queues.json');
  const discovery = JSON.parse(await fs.readFile(queueFile, 'utf8'));
  discovery.queues[0].requests[0].request.headers = { Cookie: 'session=private-cookie-value' };
  await fs.writeFile(queueFile, JSON.stringify(discovery));

  const messages = [];
  t.mock.method(consoleLogger, 'info', message => { messages.push(message); return consoleLogger; });
  const loaded = await loadLocalCheckpoint(undefined, state.directory);
  const restored = await state.restore(loaded);
  assert.ok(messages.some(message => message.startsWith('Resume checkpoint validated: scanId=scan-001,') &&
    message.includes('scanned=2, failed=1, pending=0, interrupted=1, excluded=0, findings=2')));
  assert.ok(messages.some(message => message.startsWith('Resume queue rebuilt: scanId=scan-001, queue=crawlDomain,') &&
    message.includes('requeuedRequests=3, retryRequests=1, discoveryOnlyRequests=1, handledRequests=1')));
  assert.ok(messages.some(message => message.startsWith('Resume working state restored: scanId=scan-001,')));
  assert.doesNotMatch(messages.join('\n'), /private-header-value|private-cookie-value|Authorization|Cookie|\[resume-poc\]/);
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 3);
  assert.equal(restored.progress.getPage(failedUrl).status, 'failed');
});

test('sitemap checkpoints restore all pending seeds, saved successes and original fetch counts', async t => {
  const {
    directory,
    restore
  } = await fixture(t, { scanner: 'Sitemap' });

  const loaded = await loadLocalCheckpoint('scan-001', directory);

  assert.equal(loaded.configuration.scanOptions.scanner, 'Sitemap');
  assert.equal(loaded.discovery.queues[0].name, 'crawlSitemap');
  assert.equal(loaded.discovery.sitemapFetchSummary.totalLinksFetchedFromSitemaps, 4);

  const restored = await restore(loaded);

  assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 2);

  const coordinator = new ScanCheckpointCoordinator(loaded.configuration, restored.progress, restored.discovery, loaded.manifest.outcomeCount);
  await coordinator.finish();
  const next = await loadLocalCheckpoint('scan-001', directory);

  assert.deepEqual(next.discovery.sitemapFetchSummary, loaded.discovery.sitemapFetchSummary);
  assert.equal(next.manifest.outcomeCount, 2);
});

test('invalid retained sitemap counts are refused before replacing working state', async t => {
  const {
    directory,
    working
  } = await fixture(t, { scanner: 'Sitemap' });

  const loaded = await loadLocalCheckpoint('scan-001', directory);
  const queueFile = path.join(loaded.directory, 'crawlee-queues.json');
  const queue = JSON.parse(await fs.readFile(queueFile, 'utf8'));
  queue.sitemapFetchSummary.totalLinksFetchedFromSitemaps = -1;
  await fs.writeFile(queueFile, JSON.stringify(queue));
  const before = await fs.readFile(path.join(working, 'progress.sqlite'));
  await assert.rejects(loadLocalCheckpoint('scan-001', directory), /sitemap fetch summary/);
  assert.deepEqual(await fs.readFile(path.join(working, 'progress.sqlite')), before);
});

test('handled success with unfinished discovery becomes pending without losing its findings', async t => {
  const { directory, restore } = await fixture(t, { unfinishedDiscovery: true });
  const loaded = await loadLocalCheckpoint('scan-001', directory);
  const { progress, discovery } = await restore(loaded);
  const saved = progress.getPage('https://example.com/page-2');
  assert.equal(saved.status, 'scanned');
  assert.equal((await progress.readFindings(saved)).pageTitle, 'Page 2');
  const queue = (await discovery.saveState()).queues[0];
  assert.equal(queue.pendingRequests, 3);
  assert.equal(queue.requests.find(item => item.request.url === saved.url).state, 'pending');
});

test('initial checkpoint restores just the pending seed before any periodic publication', async t => {
  const { directory, restore } = await fixture(t, { initial: true });
  const loaded = await loadLocalCheckpoint('scan-001', directory);
  const restored = await restore(loaded);
  assert.equal(loaded.manifest.outcomeCount, 0);
  assert.equal(
    (await restored.discovery.queue.fetchNextRequest()).url,
    loaded.configuration.entryUrl,
  );
});

test('missing or invalid pending order is rejected before working state changes', async t => {
  const state = await fixture(t, { scanner: 'Sitemap' });
  const loaded = await loadLocalCheckpoint('scan-001', state.directory);
  const file = path.join(loaded.directory, 'crawlee-queues.json');
  const original = await fs.readFile(file, 'utf8');
  const snapshot = JSON.parse(original);
  const pending = snapshot.queues[0].pendingRequestIds;
  const handledId = snapshot.queues[0].requests.find(item => item.state === 'handled').request.id;
  const databaseBefore = await fs.readFile(path.join(state.working, 'progress.sqlite'));

  for (const invalid of [pending.slice(1), [pending[0], pending[0]], ['unknown', pending[1]],
    [handledId, pending[1]], 'not-an-array', null, undefined]) {
    snapshot.queues[0].pendingRequestIds = invalid;
    await fs.writeFile(file, JSON.stringify(snapshot));
    await assert.rejects(loadLocalCheckpoint('scan-001', state.directory), /pending discovery request order/);
    assert.deepEqual(await fs.readFile(path.join(state.working, 'progress.sqlite')), databaseBefore);
  }

  await fs.writeFile(file, original);
  const restored = await state.restore(await loadLocalCheckpoint('scan-001', state.directory));
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 2);
  assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
});

test('a relocated checkpoint restores without any surviving working files', async t => {
  const { directory } = await fixture(t);
  const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-restore-fresh-'));
  t.after(() => fs.rm(fresh, { recursive: true, force: true }));
  await fs.copyFile(path.join(directory, 'latest.json'), path.join(fresh, 'latest.json'));
  await fs.cp(
    path.join(directory, 'checkpoint.snapshots'),
    path.join(fresh, 'checkpoint.snapshots'),
    { recursive: true },
  );
  const loaded = await loadLocalCheckpoint('scan-001', fresh);
  assert.equal(loaded.configuration.checkpoint.directory, fresh);
  await restoreLocalCheckpoint(loaded);
  const progress = await ScanProgressTracker.open('scan-001', loaded.workingDirectory);
  const discovery = await ScanDiscoveryQueue.open(
    'scan-001',
    loaded.workingDirectory,
    'crawlDomain',
  );
  try {
    assert.equal(progress.getPages().filter(page => page.status === 'scanned').length, 2);
    assert.equal((await discovery.queue.getInfo()).pendingRequestCount, 2);
    const coordinator = new ScanCheckpointCoordinator(
      loaded.configuration,
      progress,
      discovery,
      loaded.manifest.outcomeCount,
    );
    const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
    coordinator.recordOutcome(pool, () => true);
    await coordinator.finish();
    assert.equal((await loadLocalCheckpoint('scan-001', fresh)).manifest.outcomeCount, 3);
  } finally {
    await discovery.close();
    progress.close();
  }
});

test('missing or corrupted findings are refused before working files or latest pointer change', async t => {
  const { directory, working } = await fixture(t);
  const loaded = await loadLocalCheckpoint('scan-001', directory);
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const marker = path.join(working, 'keep-me.txt');
  await fs.writeFile(marker, 'newer working files');
  const file = path.join(loaded.directory, loaded.pages[0].findings_file);
  const original = await fs.readFile(file);
  await fs.writeFile(file, '{}');
  await assert.rejects(loadLocalCheckpoint('scan-001', directory), /Invalid saved findings/);
  await fs.unlink(file);
  await assert.rejects(loadLocalCheckpoint('scan-001', directory), /ENOENT/);
  await fs.writeFile(file, original);
  assert.equal(await fs.readFile(marker, 'utf8'), 'newer working files');
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
});

test('identity, unsupported formats, manifest counts and unsafe pointer paths are rejected', async t => {
  const { directory } = await fixture(t);
  const loaded = await loadLocalCheckpoint('scan-001', directory);
  await assert.rejects(loadLocalCheckpoint('wrong-scan', directory), /Scan ID mismatch/);
  for (const name of ['scan-config.json', 'crawlee-queues.json', 'checkpoint.json']) {
    const file = path.join(loaded.directory, name);
    const original = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), schemaVersion: 99 }));
    await assert.rejects(loadLocalCheckpoint('scan-001', directory), /Unsupported schema/);
    await fs.writeFile(file, original);
  }
  const manifestPath = path.join(loaded.directory, 'checkpoint.json');
  await fs.writeFile(manifestPath, JSON.stringify({ ...loaded.manifest, findingsCount: 999 }));
  await assert.rejects(loadLocalCheckpoint('scan-001', directory), /counts/);
  const latestPath = path.join(directory, 'latest.json');
  const pointer = JSON.parse(await fs.readFile(latestPath, 'utf8'));
  await fs.writeFile(
    latestPath,
    JSON.stringify({ ...pointer, checkpointDirectory: '../elsewhere' }),
  );
  await assert.rejects(loadLocalCheckpoint('scan-001', directory), /Invalid checkpoint directory/);
});

test('local sitemap checkpoints restore without the original source file', async t => {
  const state = await fixture(t, { scanner: 'LocalFile' });
  const loaded = await loadLocalCheckpoint('scan-001', state.directory);
  assert.equal(loaded.configuration.scanOptions.scanner, 'LocalFile');
  assert.equal(loaded.discovery.queues[0].name, 'crawlLocalFile');
  const restored = await state.restore(loaded);
  assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 2);
});

test('local sitemap restore rejects a missing retained work-list summary', async t => {
  const state = await fixture(t, { scanner: 'LocalFile' });
  const pointer = JSON.parse(await fs.readFile(path.join(state.directory, 'latest.json'), 'utf8'));
  const file = path.join(state.directory, pointer.checkpointDirectory, 'crawlee-queues.json');
  const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
  delete snapshot.sitemapFetchSummary;
  await fs.writeFile(file, JSON.stringify(snapshot));
  await assert.rejects(loadLocalCheckpoint('scan-001', state.directory), /retained URL list/);
});

test('resume infers the saved identity and restores every supported scanner', async t => {
  for (const scanner of ['Website', 'Sitemap', 'LocalFile', 'Intelligent']) {
    const state = await fixture(t, { scanner });
    const before = await fs.readFile(
      path.join(state.directory, 'latest.json'),
      'utf8'
    );
    const loaded = await loadLocalCheckpoint(undefined, state.directory);

    assert.equal(loaded.configuration.scanId, 'scan-001');
    assert.equal(loaded.configuration.scanOptions.scanner, scanner);

    const restored = await state.restore(loaded);

    assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
    assert.equal(await fs.readFile(path.join(state.directory, 'latest.json'), 'utf8'), before);

    await assert.rejects(loadLocalCheckpoint('different-scan', state.directory), /Scan ID mismatch/);
  }
});

test('inferred identity is still checked against every retained metadata store', async t => {
  const state = await fixture(t);
  const loaded = await loadLocalCheckpoint(undefined, state.directory);

  for (const name of ['checkpoint.json', 'scan-config.json', 'crawlee-queues.json']) {
    const file = path.join(loaded.directory, name);
    const original = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), scanId: 'different-scan' }));
    await assert.rejects(loadLocalCheckpoint(undefined, state.directory), /Scan ID mismatch/);
    await fs.writeFile(file, original);
  }

  const database = new DatabaseSync(path.join(loaded.directory, 'progress.sqlite'));

  try {
    database.prepare('UPDATE scan_metadata SET scan_id = ?').run('different-scan');
  } finally {
    database.close();
  }

  await assert.rejects(loadLocalCheckpoint(undefined, state.directory), /Invalid progress database/);
});

test('inferred identity refuses malformed or absent IDs in the published pointer', async t => {
  const state = await fixture(t);
  const file = path.join(state.directory, 'latest.json');
  const original = await fs.readFile(file, 'utf8');

  for (const scanId of [undefined, null, 123, '', '../other', 'a'.repeat(65)]) {
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), scanId }));
    await assert.rejects(loadLocalCheckpoint(undefined, state.directory), /Invalid scan ID/);
  }

  await fs.writeFile(file, original);
});

test('intelligent restore preserves the phase and sitemap plan, including domain-only fallback', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const loaded = await loadLocalCheckpoint(undefined, state.directory);
  assert.equal(loaded.discovery.intelligentCrawl.phase, 'sitemap');
  assert.deepEqual(loaded.discovery.intelligentCrawl.sitemapUrls, ['https://example.com/sitemap.xml']);
  const restored = await state.restore(loaded);
  assert.deepEqual((await restored.discovery.saveState()).intelligentCrawl, loaded.discovery.intelligentCrawl);
  assert.deepEqual(loaded.discovery.queues.map(queue => queue.role), ['sitemap', 'discovery']);
  const fallbackState = await fixture(t, { scanner: 'Intelligent', fallback: true });
  const fallback = await loadLocalCheckpoint(undefined, fallbackState.directory);
  assert.equal(fallback.discovery.intelligentCrawl.phase, 'domain');
  assert.equal(fallback.discovery.queues[0].totalRequests, 0);
  assert.equal(fallback.discovery.sitemapFetchSummary, undefined);
  const file = path.join(fallback.directory, 'crawlee-queues.json');
  const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
  snapshot.intelligentCrawl.sitemapUrls = ['https://example.com/sitemap.xml'];
  await fs.writeFile(file, JSON.stringify(snapshot));
  await assert.rejects(loadLocalCheckpoint(undefined, fallbackState.directory), /Invalid retained intelligent/);
});

test('missing and invalid intelligent phase metadata is rejected before replacing working files', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const loaded = await loadLocalCheckpoint(undefined, state.directory);
  const file = path.join(loaded.directory, 'crawlee-queues.json');
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const intelligentCrawl of [undefined, null, { phase: 'other', sitemapUrls: [] },
    { phase: 'sitemap', sitemapUrls: [] }, { phase: 'domain', sitemapUrls: ['file:///tmp/local.xml'] }]) {
    await fs.writeFile(file, JSON.stringify({ ...original, intelligentCrawl }));
    await assert.rejects(loadLocalCheckpoint(undefined, state.directory), /intelligent|Intelligent/);
  }
});

test('intelligent restore reopens sitemap failures in their own queue before discovered work', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const { progress, discovery, checkpoint } = state;
  const failedUrl = 'https://example.com/page-3';
  const excludedUrl = 'https://example.com/page-4';
  const childUrl = 'https://example.com/discovered';
  progress.recordFailure(failedUrl, 403, 'Forbidden');
  progress.recordExclusion(excludedUrl, 410, 'Gone');
  const snapshot = await discovery.saveState();
  for (const item of snapshot.queues[0].requests.filter(item => item.state === 'pending')) {
    const request = await discovery.queue.getRequest(item.request.id);
    await discovery.queue.markRequestHandled(request);
  }
  await discovery.discoveryQueue.addRequest({ url: childUrl });
  progress.discover(childUrl);
  discovery.intelligentCrawl.phase = 'domain';
  await checkpoint.finish();
  const loaded = await loadLocalCheckpoint(undefined, state.directory);
  assert.equal(loaded.discovery.queues[0].pendingRequests, 0);
  assert.equal(loaded.discovery.queues[1].pendingRequests, 1);
  const restored = await state.restore(loaded);
  const sitemapRequest = await restored.discovery.queue.fetchNextRequest();
  assert.equal(sitemapRequest.url, failedUrl);
  const discoveredRequest = await restored.discovery.discoveryQueue.fetchNextRequest();
  assert.equal(discoveredRequest.url, childUrl);
  assert.equal(restored.progress.getPage(excludedUrl).status, 'excluded');
});

test('intelligent snapshots require two distinct queue names and correctly assigned roles', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const loaded = await loadLocalCheckpoint(undefined, state.directory);
  const file = path.join(loaded.directory, 'crawlee-queues.json');
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const queues of [original.queues.slice(0, 1),
    original.queues.map(queue => ({ ...queue, role: 'discovery' })),
    original.queues.map(queue => ({ ...queue, name: 'same-name' }))]) {
    await fs.writeFile(file, JSON.stringify({ ...original, queues }));
    await assert.rejects(loadLocalCheckpoint(undefined, state.directory), /queue/);
  }
});
