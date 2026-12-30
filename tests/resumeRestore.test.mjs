import { copyPublishedCheckpoint } from './fixtures/copyPublishedCheckpoint.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ScanCheckpointCoordinator } from '../dist/resume/scanCheckpointCoordinator.js';
import { ScanDiscoveryQueue } from '../dist/resume/pageDiscovery/scanDiscoveryQueue.js';
import { CheckpointScanPageProgressTracker } from '../dist/resume/checkpointScanPageProgressTracker.js';
import { loadLocalCheckpoint, restoreLocalCheckpoint } from '../dist/resume/restoreLocalCheckpoint.js';
import { consoleLogger } from '../dist/logs.js';
import { filterAxeResults } from '../dist/crawlers/commonCrawlerFunc.js';
import JSZip from 'jszip';
import { issueScreenshot, issueScreenshotPath, writeIssueScreenshot } from './fixtures/issueScreenshot.mjs';
import { writePageCapture } from './fixtures/pageCapture.mjs';

async function fixture(t, { unfinishedDiscovery = false, initial = false, scanner = 'Website', fallback = false, reporting = false } = {}) {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-restore-'));
  const directory = path.join(fixtureRoot, 'checkpoints');
  await fs.mkdir(directory);
  const working = path.join(directory, 'temporary-scan-state');
  let progress = await CheckpointScanPageProgressTracker.open('scan-001', working, directory);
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
    await fs.rm(fixtureRoot, { recursive: true, force: true });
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
    reportDirectory: path.join(directory, 'reports', 'original-run'),
    pageCaptureOptions: { saveDom: false, savePageScreenshot: false, saveComputedStyles: false },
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
        await progress.saveFindings(url, url, 200, reporting ? filterAxeResults({
          url,
          violations: [{
            id: 'image-alt', help: 'Alternative text', helpUrl: 'https://example.com/help',
            tags: ['wcag2a', 'wcag111'],
            nodes: [{ html: '<img src="test.png">', target: ['img'], impact: 'serious', failureSummary: 'Add alternative text',
              screenshotPath: await writeIssueScreenshot(directory) }],
          }],
          incomplete: [],
          passes: [],
        }, `Page ${number}`) : {
          url,
          pageTitle: `Page ${number}`,
          passed: {},
        }, undefined, reporting ? await writePageCapture(working, url) : undefined),
      );
      const request = await targetQueue.getRequest(added.requestId);
      discovery.setPageLinkDiscoveryCompleted(request, !(unfinishedDiscovery && number === 2));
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
    progress = await CheckpointScanPageProgressTracker.open('scan-001', working, directory);
    discovery = await ScanDiscoveryQueue.open('scan-001', working, queueName, discoveryQueueName);
    discovery.sitemapFetchSummary = loaded.discoveryQueueSnapshot.sitemapFetchSummary;
    discovery.intelligentCrawl = loaded.discoveryQueueSnapshot.intelligentCrawl;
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
  const loaded = await loadLocalCheckpoint(directory);
  assert.equal(loaded.pageProgressRecords.filter(page => page.status === 'scanned').length, 2);
  const retained = loaded.pageProgressRecords.filter(page => page.status === 'scanned');
  const originals = await Promise.all(
    retained.map(page => fs.readFile(path.join(loaded.sharedAssetsDirectory, page.findings_file))),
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
      await fs.readFile(path.join(loaded.sharedAssetsDirectory, retained[index].findings_file)),
      originals[index],
    );
  }
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointerBefore);
  const coordinator = new ScanCheckpointCoordinator(
    loaded.configuration,
    restored.progress,
    restored.discovery,
    loaded.checkpointMetadata.outcomeCount,
    loaded.referencedAssetFiles,
    loaded.checkpointMetadata.checkpointId,
  );
  await coordinator.initialize();
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointerBefore);
  await coordinator.finish();
  const final = await loadLocalCheckpoint(directory);
  assert.equal(final.checkpointMetadata.outcomeCount, 2);
  assert.equal(final.checkpointMetadata.pages.scanned, 2);
});

test('CLI resume requires fresh headers and passes only the current -m value to startup', async t => {
  const { directory } = await fixture(t, { initial: true });
  const pointer = JSON.parse(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'));
  const configurationPath = path.join(directory, pointer.checkpointDirectory, 'scan-config.json');
  const configuration = JSON.parse(await fs.readFile(configurationPath, 'utf8'));
  configuration.hasHeader = true;
  configuration.headerNames = ['Authorization'];
  await fs.writeFile(configurationPath, JSON.stringify(configuration));

  const startupArgumentsFile = path.join(directory, 'startup-arguments.json');
  const preload = path.join(directory, 'capture-startup.mjs');
  const commonModuleUrl = new URL('../dist/constants/common.js', import.meta.url).href;
  await fs.writeFile(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({
      load(url, context, nextLoad) {
        if (url !== ${JSON.stringify(commonModuleUrl)}) return nextLoad(url, context);
        return { format: 'module', shortCircuit: true, source: \`
          export * from ${JSON.stringify(`${commonModuleUrl}?original`)};
          import { writeFile } from 'node:fs/promises';
          export const prepareData = async answers => {
            await writeFile(${JSON.stringify(startupArgumentsFile)}, JSON.stringify({ header: answers.header }));
            throw new Error('Stop before browser setup');
          };
        \` };
      },
    });
  `);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = args => spawnSync(process.execPath, ['--use-system-ca', '--import', preload, cli,
    '-c', '2', '--checkpoint-dir', directory, ...args], {
    cwd: directory,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, OOBEE_DISABLE_TELEMETRY: '1',
      OOBEE_VERBOSE: 'false', OOBEE_LOGS_PATH: path.join(directory, 'logs') },
    encoding: 'utf8', timeout: 30_000,
  });

  for (const lang of ['en', 'ja']) {
    const missing = run(['--lang', lang]);
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.match(missing.stdout + missing.stderr, /-m \/ --header/);
    assert.equal(await fs.stat(startupArgumentsFile).catch(() => null), null,
      'Missing credentials must fail before browser or connectivity setup');
  }

  const freshHeader = 'Authorization Bearer current-resume-token';
  const resumed = run(['--lang', 'en', '-m', freshHeader]);
  assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr);
  assert.match(resumed.stdout + resumed.stderr, /Stop before browser setup/);
  assert.deepEqual(JSON.parse(await fs.readFile(startupArgumentsFile, 'utf8')), { header: freshHeader });
  assert.doesNotMatch(resumed.stdout + resumed.stderr, /current-resume-token/);

  configuration.hasHeader = false;
  configuration.headerNames = [];
  await fs.writeFile(configurationPath, JSON.stringify(configuration));
  const publicResume = run(['--lang', 'en']);
  assert.equal(publicResume.status, 1, publicResume.stdout + publicResume.stderr);
  assert.match(publicResume.stdout + publicResume.stderr, /Stop before browser setup/);
  assert.deepEqual(JSON.parse(await fs.readFile(startupArgumentsFile, 'utf8')), {});
});

for (const [scanner, selector] of [['Website', '2'], ['Sitemap', '1'], ['LocalFile', '5'], ['Intelligent', '4']])
test(`${scanner}: completed resumes skip reports unless regeneration is requested`, async t => {
  const { directory, working, progress, discovery } = await fixture(t, { reporting: true, scanner });
  const pointerBefore = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const pointer = JSON.parse(pointerBefore);
  const configFile = path.join(directory, pointer.checkpointDirectory, 'scan-config.json');
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  config.scanOptions.maxpages = 2;
  config.scanOptions.generateJsonFiles = true;
  config.scanOptions.deviceChosen = 'Desktop';
  config.scanOptions.additional = 'screenshots';
  config.hasHeader = true;
  config.headerNames = ['Authorization'];
  config.reportDirectory = path.join(directory, 'results', 'original-run');
  await fs.writeFile(configFile, JSON.stringify(config));
  let snapshotDatabase = path.join(directory, pointer.checkpointDirectory, 'progress.sqlite');
  const db = new DatabaseSync(snapshotDatabase);
  db.prepare('UPDATE scan_metadata SET active_duration_ms = ?, started_at = ?')
    .run(60_000, '2026-01-01T00:00:00.000Z');
  db.close();
  const scanDirectory = path.join(config.reportDirectory, 'checkpoints');
  await fs.mkdir(scanDirectory, { recursive: true });
  await copyPublishedCheckpoint(directory, scanDirectory);
  snapshotDatabase = path.join(scanDirectory, pointer.checkpointDirectory, 'progress.sqlite');
  const snapshotDatabaseBefore = await fs.readFile(snapshotDatabase);
  const databaseBefore = await fs.readFile(path.join(working, 'progress.sqlite'));
  const queueBefore = await fs.readFile(path.join(working, 'crawlee-queues.json'));
  const preload = path.join(directory, 'pdf-browser.mjs');
  await fs.writeFile(preload, `
    import fs from 'node:fs/promises';
    import nativeFs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { Readable } from 'node:stream';
    import JSZip from ${JSON.stringify(import.meta.resolve('jszip'))};
    import { chromium, webkit } from ${JSON.stringify(import.meta.resolve('playwright'))};
    const createReadStream = nativeFs.createReadStream;
    nativeFs.createReadStream = function (file, ...args) {
      const inputPath = process.env.FAIL_REPORT_ZIP_INPUT === '1' && typeof file === 'string' && file.endsWith('report.csv')
        ? ${JSON.stringify(path.join(directory, 'missing-zip-input.txt'))} : file;
      return createReadStream(inputPath, ...args);
    };
    syncBuiltinESMExports();
    const generateZipStream = JSZip.prototype.generateNodeStream;
    JSZip.prototype.generateNodeStream = function (...args) {
      if (process.env.FAIL_REPORT_ZIP_THROW === '1') throw new Error('Intentional ZIP generation failure');
      if (process.env.FAIL_REPORT_ZIP_EMPTY === '1') return Readable.from([]);
      return generateZipStream.apply(this, args);
    };
    globalThis.fetch = () => { throw new Error('Report recovery must not fetch the website'); };
    chromium.launchPersistentContext = () => { throw new Error('Report recovery must not start a crawler'); };
    const launch = async () => {
      if (process.env.FAIL_REPORT_PDF === '1') throw new Error('Intentional report PDF failure');
      return {
      newContext: async () => ({
        newPage: async () => ({
          goto: async url => { if (!url.startsWith('file:')) throw new Error('Only local summary HTML is allowed'); },
          emulateMedia: async () => {},
          pdf: async options => fs.writeFile(options.path, 'Mock PDF browser output'),
          close: async () => {},
        }),
        close: async () => {},
      }),
      close: async () => {},
      };
    };
    chromium.launch = launch;
    webkit.launch = launch;
  `);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (extraArgs = [], extraEnv = {}, checkpointPath = scanDirectory) =>
    spawnSync(process.execPath, ['--use-system-ca', '--import', preload, cli,
      '-c', selector, '--checkpoint-dir', checkpointPath, ...extraArgs], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: process.env.HOME,
        OOBEE_DISABLE_TELEMETRY: '1', OOBEE_VERBOSE: 'false', OOBEE_LOGS_PATH: path.join(directory, 'logs'),
        ...extraEnv },
      encoding: 'utf8', timeout: 30_000,
    });
  for (const [checkpointPath, scannerArgs] of [
    [scanDirectory, []],
    [config.reportDirectory, ['-u', config.entryUrl, '-p', '2', '--checkpoint-every-outcomes', '2']],
  ]) {
    const reportPath = path.join(config.reportDirectory, 'report.html');
    await fs.writeFile(reportPath, 'Existing report must remain unchanged');
    const completed = run(scannerArgs, { FAIL_REPORT_PDF: '1' }, checkpointPath);
    assert.equal(completed.status, 0, completed.stdout + completed.stderr);
    assert.match(completed.stdout, /already reached its successful-page limit.*\(2\/2\)/);
    assert.match(completed.stdout, /Use --regenerate-reports/);
    assert.doesNotMatch(completed.stdout + completed.stderr,
      /Regenerating reports|Starting scan|Resume queue rebuilt|crawling::|Intentional report PDF failure/);
    assert.equal(await fs.readFile(reportPath, 'utf8'), 'Existing report must remain unchanged');
    assert.equal(await fs.readFile(path.join(scanDirectory, 'latest.json'), 'utf8'), pointerBefore);
    assert.deepEqual(await fs.readFile(snapshotDatabase), snapshotDatabaseBefore);

    const result = run([...scannerArgs, '--regenerate-reports'], {}, checkpointPath);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /already reached its successful-page limit.*\(2\/2\)/);
    assert.match(result.stdout, /Regenerating reports from saved findings/);
    assert.match(result.stdout, /Total active scan time: 1 minute/);
    assert.doesNotMatch(result.stdout + result.stderr, /Starting scan|Resume queue rebuilt|crawling::/);
    assert.equal(await fs.readFile(path.join(scanDirectory, 'latest.json'), 'utf8'), pointerBefore);
    assert.deepEqual(await fs.readFile(path.join(working, 'progress.sqlite')), databaseBefore);
    assert.deepEqual(await fs.readFile(snapshotDatabase), snapshotDatabaseBefore);
    assert.deepEqual(await fs.readFile(path.join(working, 'crawlee-queues.json')), queueBefore);
    for (const file of ['report.html', 'summary.pdf', 'report.csv', 'scanData.json', 'scanItems.json', 'oobee-scan-results.zip']) {
      assert.ok((await fs.stat(path.join(config.reportDirectory, file))).size > 0, file);
    }
    const data = JSON.parse(await fs.readFile(path.join(config.reportDirectory, 'scanData.json'), 'utf8'));
    assert.equal(data.totalPagesScanned, 2);
    assert.equal(data.totalItems, 2);
    assert.equal(data.scanType, scanner);
    assert.equal(data.activeScanDurationMs, 60_000);
    // This fixture saved findings without starting a scan run. Recovery must not invent one.
    assert.equal('resumeScanHistory' in data, false);
    const reportFiles = await fs.readdir(config.reportDirectory);
    assert.ok(!reportFiles.some(file => /^(scanHistory|scanWcagDiscoveriesByAttempt)\.json/.test(file)));
    assert.equal(data.endTime, JSON.parse(await fs.readFile(path.join(directory, pointer.checkpointDirectory, 'checkpoint.json'), 'utf8')).createdAt);
    const archive = await JSZip.loadAsync(await fs.readFile(path.join(config.reportDirectory, 'oobee-scan-results.zip')));
    assert.deepEqual(await fs.readFile(path.join(config.reportDirectory, 'checkpoints', issueScreenshotPath)), issueScreenshot);
    assert.deepEqual(await archive.file(`checkpoints/${issueScreenshotPath}`).async('nodebuffer'), issueScreenshot);
    const captures = JSON.parse(await fs.readFile(path.join(config.reportDirectory, 'checkpoints/pageDOMs/domManifest.json'), 'utf8'));
    assert.equal(captures.pages.length, 2);
    for (const capture of captures.pages) {
      assert.deepEqual(await archive.file(capture.desktopScreenshot).async('nodebuffer'), issueScreenshot);
      assert.match(await fs.readFile(path.join(config.reportDirectory, capture.desktopDom), 'utf8'), /example.com/);
    }
    assert.ok(Object.keys(archive.files).some(file => file.endsWith('report.html')));
    assert.ok(!Object.keys(archive.files).some(file => /progress\.sqlite|crawlee-queues\.json|scan-config\.json|checkpoint\.json|findings\//.test(file)));
    assert.equal(await fs.stat(path.join(scanDirectory, 'temporary-scan-state')).catch(() => null), null);
    await fs.writeFile(path.join(config.reportDirectory, 'report.html'), 'Interrupted report write');
  }

  if (scanner === 'Website') {
    const zipPath = path.join(config.reportDirectory, 'oobee-scan-results.zip');
    for (const [flag, message] of [
      ['FAIL_REPORT_ZIP_THROW', /Intentional ZIP generation failure/],
      ['FAIL_REPORT_ZIP_INPUT', /missing-zip-input\.txt/],
      ['FAIL_REPORT_ZIP_EMPTY', /ZIP archive is empty/],
    ]) {
      const failedZip = run(['--regenerate-reports'], { [flag]: '1' });
      const output = failedZip.stdout + failedZip.stderr;
      assert.equal(failedZip.status, 1, output);
      assert.match(output, message);
      assert.doesNotMatch(output, /Report generated successfully|Checkpoint reports generated/);
      assert.equal(await fs.stat(zipPath).catch(() => null), null, 'Do not leave an incomplete ZIP');
      assert.equal(await fs.readFile(path.join(scanDirectory, 'latest.json'), 'utf8'), pointerBefore);
      assert.deepEqual(await fs.readFile(snapshotDatabase), snapshotDatabaseBefore);

      const recoveredZip = run(['--regenerate-reports']);
      assert.equal(recoveredZip.status, 0, recoveredZip.stdout + recoveredZip.stderr);
      const archive = await JSZip.loadAsync(await fs.readFile(zipPath));
      assert.ok(archive.file('report.html'));
      assert.ok(archive.file('summary.pdf'));
    }
  }

  const outputRoot = path.join(directory, 'fresh-task-reports');
  await fs.mkdir(outputRoot);
  await discovery.close();
  progress.close();
  await fs.rm(working, { recursive: true });
  const completed = run(['-e', outputRoot], { FAIL_REPORT_PDF: '1' });
  assert.equal(completed.status, 0, completed.stdout + completed.stderr);
  assert.deepEqual(await fs.readdir(outputRoot), [], 'Completed resume must not create a report folder');
  const failed = run(['-e', outputRoot, '--regenerate-reports'], { FAIL_REPORT_PDF: '1' });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /summary.pdf was not generated/);
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), pointerBefore);
  const recovered = run(['-e', outputRoot, '--regenerate-reports']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.deepEqual(await fs.readFile(path.join(outputRoot, 'original-run', 'checkpoints', issueScreenshotPath)), issueScreenshot);
  const recoveredCaptures = JSON.parse(await fs.readFile(path.join(outputRoot, 'original-run/checkpoints/pageDOMs/domManifest.json'), 'utf8'));
  assert.equal(recoveredCaptures.pages.length, 2);
  assert.deepEqual(await fs.readFile(path.join(outputRoot, 'original-run', recoveredCaptures.pages[0].mobileScreenshot)), issueScreenshot);
  assert.deepEqual(await fs.readdir(outputRoot), ['original-run']);
  assert.ok((await fs.stat(path.join(outputRoot, 'original-run', 'summary.pdf'))).size > 0);
  assert.deepEqual(await fs.readFile(snapshotDatabase), snapshotDatabaseBefore);
  assert.equal(await fs.stat(working).catch(() => null), null, 'Report recovery needs no working files');

  config.scanOptions.maxpages = 3;
  const restoredConfigFile = path.join(scanDirectory, pointer.checkpointDirectory, 'scan-config.json');
  await fs.writeFile(restoredConfigFile, JSON.stringify(config));
  const incomplete = run(['--regenerate-reports'], { FAIL_REPORT_PDF: '1' });
  assert.equal(incomplete.status, 1, incomplete.stdout + incomplete.stderr);
  assert.match(incomplete.stderr, /requires a checkpoint that has reached its successful-page limit/);
  assert.doesNotMatch(incomplete.stdout + incomplete.stderr, /Starting scan|crawling::|Intentional report PDF failure/);
  assert.deepEqual(await fs.readFile(snapshotDatabase), snapshotDatabaseBefore);
  assert.equal(await fs.stat(working).catch(() => null), null);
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
  const loaded = await loadLocalCheckpoint(state.directory);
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

  const loaded = await loadLocalCheckpoint(directory);

  assert.equal(loaded.configuration.scanOptions.scanner, 'Sitemap');
  assert.equal(loaded.discoveryQueueSnapshot.queues[0].name, 'crawlSitemap');
  assert.equal(loaded.discoveryQueueSnapshot.sitemapFetchSummary.totalLinksFetchedFromSitemaps, 4);

  const restored = await restore(loaded);

  assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 2);

  const coordinator = new ScanCheckpointCoordinator(loaded.configuration, restored.progress, restored.discovery, loaded.checkpointMetadata.outcomeCount, loaded.referencedAssetFiles, loaded.checkpointMetadata.checkpointId);
  await coordinator.finish();
  const next = await loadLocalCheckpoint(directory);

  assert.deepEqual(next.discoveryQueueSnapshot.sitemapFetchSummary, loaded.discoveryQueueSnapshot.sitemapFetchSummary);
  assert.equal(next.checkpointMetadata.outcomeCount, 2);
});

test('invalid retained sitemap counts are refused before replacing working state', async t => {
  const {
    directory,
    working
  } = await fixture(t, { scanner: 'Sitemap' });

  const loaded = await loadLocalCheckpoint(directory);
  const queueFile = path.join(loaded.checkpointSnapshotDirectory, 'crawlee-queues.json');
  const queue = JSON.parse(await fs.readFile(queueFile, 'utf8'));
  queue.sitemapFetchSummary.totalLinksFetchedFromSitemaps = -1;
  await fs.writeFile(queueFile, JSON.stringify(queue));
  const before = await fs.readFile(path.join(working, 'progress.sqlite'));
  await assert.rejects(loadLocalCheckpoint(directory), /sitemap fetch summary/);
  assert.deepEqual(await fs.readFile(path.join(working, 'progress.sqlite')), before);
});

test('handled success with unfinished discovery becomes pending without losing its findings', async t => {
  const { directory, restore } = await fixture(t, { unfinishedDiscovery: true });
  const loaded = await loadLocalCheckpoint(directory);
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
  const loaded = await loadLocalCheckpoint(directory);
  const restored = await restore(loaded);
  assert.equal(loaded.checkpointMetadata.outcomeCount, 0);
  assert.equal(
    (await restored.discovery.queue.fetchNextRequest()).url,
    loaded.configuration.entryUrl,
  );
});

test('missing or invalid pending order is rejected before working state changes', async t => {
  const state = await fixture(t, { scanner: 'Sitemap' });
  const loaded = await loadLocalCheckpoint(state.directory);
  const file = path.join(loaded.checkpointSnapshotDirectory, 'crawlee-queues.json');
  const original = await fs.readFile(file, 'utf8');
  const snapshot = JSON.parse(original);
  const pending = snapshot.queues[0].pendingRequestIds;
  const handledId = snapshot.queues[0].requests.find(item => item.state === 'handled').request.id;
  const databaseBefore = await fs.readFile(path.join(state.working, 'progress.sqlite'));

  for (const invalid of [pending.slice(1), [pending[0], pending[0]], ['unknown', pending[1]],
    [handledId, pending[1]], 'not-an-array', null, undefined]) {
    snapshot.queues[0].pendingRequestIds = invalid;
    await fs.writeFile(file, JSON.stringify(snapshot));
    await assert.rejects(loadLocalCheckpoint(state.directory), /pending discovery request order/);
    assert.deepEqual(await fs.readFile(path.join(state.working, 'progress.sqlite')), databaseBefore);
  }

  await fs.writeFile(file, original);
  const restored = await state.restore(await loadLocalCheckpoint(state.directory));
  assert.equal((await restored.discovery.queue.getInfo()).pendingRequestCount, 2);
  assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
});

test('a relocated checkpoint restores without any surviving working files', async t => {
  const { directory } = await fixture(t);
  const freshRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-restore-fresh-'));
  const fresh = path.join(freshRoot, 'checkpoints');
  t.after(() => fs.rm(freshRoot, { recursive: true, force: true }));
  await copyPublishedCheckpoint(directory, fresh);
  const loaded = await loadLocalCheckpoint(fresh);
  assert.equal(loaded.configuration.checkpoint.directory, fresh);
  await restoreLocalCheckpoint(loaded);
  const progress = await CheckpointScanPageProgressTracker.open('scan-001', loaded.temporaryScanStateDirectory, loaded.sharedAssetsDirectory);
  const discovery = await ScanDiscoveryQueue.open(
    'scan-001',
    loaded.temporaryScanStateDirectory,
    'crawlDomain',
  );
  try {
    assert.equal(progress.getPages().filter(page => page.status === 'scanned').length, 2);
    assert.equal((await discovery.queue.getInfo()).pendingRequestCount, 2);
    const coordinator = new ScanCheckpointCoordinator(
      loaded.configuration,
      progress,
      discovery,
      loaded.checkpointMetadata.outcomeCount,
      loaded.referencedAssetFiles,
      loaded.checkpointMetadata.checkpointId,
    );
    const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
    coordinator.recordOutcome(pool, () => true);
    await coordinator.finish();
    assert.equal((await loadLocalCheckpoint(fresh)).checkpointMetadata.outcomeCount, 3);
  } finally {
    await discovery.close();
    progress.close();
  }
});

test('missing or corrupted findings are refused before working files or latest pointer change', async t => {
  const { directory, working } = await fixture(t);
  const loaded = await loadLocalCheckpoint(directory);
  const before = await fs.readFile(path.join(directory, 'latest.json'), 'utf8');
  const marker = path.join(working, 'keep-me.txt');
  await fs.writeFile(marker, 'newer working files');
  const file = path.join(loaded.sharedAssetsDirectory, loaded.pageProgressRecords[0].findings_file);
  const original = await fs.readFile(file);
  await fs.writeFile(file, '{}');
  await assert.rejects(loadLocalCheckpoint(directory), /Invalid saved findings/);
  await fs.unlink(file);
  await assert.rejects(loadLocalCheckpoint(directory), /ENOENT/);
  await fs.writeFile(file, original);
  assert.equal(await fs.readFile(marker, 'utf8'), 'newer working files');
  assert.equal(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'), before);
});

test('identity, unsupported formats, manifest counts and unsafe pointer paths are rejected', async t => {
  const { directory } = await fixture(t);
  const loaded = await loadLocalCheckpoint(directory);

  for (const name of ['scan-config.json', 'crawlee-queues.json', 'checkpoint.json']) {
    const file = path.join(loaded.checkpointSnapshotDirectory, name);
    const original = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), schemaVersion: 99 }));
    await assert.rejects(loadLocalCheckpoint(directory), /Unsupported schema/);
    await fs.writeFile(file, original);
  }
  const configurationFile = path.join(loaded.checkpointSnapshotDirectory, 'scan-config.json');
  const configurationBefore = await fs.readFile(configurationFile, 'utf8');
  for (const initialRunToken of ['../outside', '.', '..', undefined]) {
    await fs.writeFile(configurationFile, JSON.stringify({ ...loaded.configuration, initialRunToken }));
    await assert.rejects(loadLocalCheckpoint(directory), /Invalid saved report run token/);
  }
  await fs.writeFile(configurationFile, configurationBefore);
  for (const [field, error] of [
    ['reportDirectory', /Invalid saved report directory/],
    ['pageCaptureOptions', /Invalid saved page capture options/],
  ]) {
    const configuration = JSON.parse(configurationBefore);
    delete configuration[field];
    await fs.writeFile(configurationFile, JSON.stringify(configuration));
    await assert.rejects(loadLocalCheckpoint(directory), error);
  }
  await fs.writeFile(configurationFile, configurationBefore);
  const manifestPath = path.join(loaded.checkpointSnapshotDirectory, 'checkpoint.json');
  await fs.writeFile(manifestPath, JSON.stringify({ ...loaded.checkpointMetadata, findingsCount: 999 }));
  await assert.rejects(loadLocalCheckpoint(directory), /counts/);
  const latestPath = path.join(directory, 'latest.json');
  const pointer = JSON.parse(await fs.readFile(latestPath, 'utf8'));
  await fs.writeFile(
    latestPath,
    JSON.stringify({ ...pointer, checkpointDirectory: '../elsewhere' }),
  );
  await assert.rejects(loadLocalCheckpoint(directory), /Invalid checkpoint directory/);
});

test('local sitemap checkpoints restore without the original source file', async t => {
  const state = await fixture(t, { scanner: 'LocalFile' });
  const loaded = await loadLocalCheckpoint(state.directory);
  assert.equal(loaded.configuration.scanOptions.scanner, 'LocalFile');
  assert.equal(loaded.discoveryQueueSnapshot.queues[0].name, 'crawlLocalFile');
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
  await assert.rejects(loadLocalCheckpoint(state.directory), /retained URL list/);
});

test('resume infers the saved identity and restores every supported scanner', async t => {
  for (const scanner of ['Website', 'Sitemap', 'LocalFile', 'Intelligent']) {
    const state = await fixture(t, { scanner });
    const before = await fs.readFile(
      path.join(state.directory, 'latest.json'),
      'utf8'
    );
    const loaded = await loadLocalCheckpoint(state.directory);

    assert.equal(loaded.configuration.scanId, 'scan-001');
    assert.equal(loaded.configuration.scanOptions.scanner, scanner);

    const restored = await state.restore(loaded);

    assert.equal(restored.progress.getPages().filter(page => page.status === 'scanned').length, 2);
    assert.equal(await fs.readFile(path.join(state.directory, 'latest.json'), 'utf8'), before);

  }
});

test('inferred identity is still checked against every retained metadata store', async t => {
  const state = await fixture(t);
  const loaded = await loadLocalCheckpoint(state.directory);

  for (const name of ['checkpoint.json', 'scan-config.json', 'crawlee-queues.json']) {
    const file = path.join(loaded.checkpointSnapshotDirectory, name);
    const original = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), scanId: 'different-scan' }));
    await assert.rejects(loadLocalCheckpoint(state.directory), /Scan ID mismatch/);
    await fs.writeFile(file, original);
  }

  const database = new DatabaseSync(path.join(loaded.checkpointSnapshotDirectory, 'progress.sqlite'));

  try {
    database.prepare('UPDATE scan_metadata SET scan_id = ?').run('different-scan');
  } finally {
    database.close();
  }

  await assert.rejects(loadLocalCheckpoint(state.directory), /Invalid progress database/);
});

test('inferred identity refuses malformed or absent IDs in the published pointer', async t => {
  const state = await fixture(t);
  const file = path.join(state.directory, 'latest.json');
  const original = await fs.readFile(file, 'utf8');

  for (const scanId of [undefined, null, 123, '', '../other', 'a'.repeat(65)]) {
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), scanId }));
    await assert.rejects(loadLocalCheckpoint(state.directory), /Invalid scan ID/);
  }

  await fs.writeFile(file, original);
});

test('intelligent restore preserves the phase and sitemap plan, including domain-only fallback', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const loaded = await loadLocalCheckpoint(state.directory);
  assert.equal(loaded.discoveryQueueSnapshot.intelligentCrawl.phase, 'sitemap');
  assert.deepEqual(loaded.discoveryQueueSnapshot.intelligentCrawl.sitemapUrls, ['https://example.com/sitemap.xml']);
  const restored = await state.restore(loaded);
  assert.deepEqual((await restored.discovery.saveState()).intelligentCrawl, loaded.discoveryQueueSnapshot.intelligentCrawl);
  assert.deepEqual(loaded.discoveryQueueSnapshot.queues.map(queue => queue.role), ['sitemap', 'discovery']);
  const fallbackState = await fixture(t, { scanner: 'Intelligent', fallback: true });
  const fallback = await loadLocalCheckpoint(fallbackState.directory);
  assert.equal(fallback.discoveryQueueSnapshot.intelligentCrawl.phase, 'domain');
  assert.equal(fallback.discoveryQueueSnapshot.queues[0].totalRequests, 0);
  assert.equal(fallback.discoveryQueueSnapshot.sitemapFetchSummary, undefined);
  const file = path.join(fallback.checkpointSnapshotDirectory, 'crawlee-queues.json');
  const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
  snapshot.intelligentCrawl.sitemapUrls = ['https://example.com/sitemap.xml'];
  await fs.writeFile(file, JSON.stringify(snapshot));
  await assert.rejects(loadLocalCheckpoint(fallbackState.directory), /Invalid retained intelligent/);
});

test('missing and invalid intelligent phase metadata is rejected before replacing working files', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const loaded = await loadLocalCheckpoint(state.directory);
  const file = path.join(loaded.checkpointSnapshotDirectory, 'crawlee-queues.json');
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const intelligentCrawl of [undefined, null, { phase: 'other', sitemapUrls: [] },
    { phase: 'sitemap', sitemapUrls: [] }, { phase: 'domain', sitemapUrls: ['file:///tmp/local.xml'] }]) {
    await fs.writeFile(file, JSON.stringify({ ...original, intelligentCrawl }));
    await assert.rejects(loadLocalCheckpoint(state.directory), /intelligent|Intelligent/);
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
  const loaded = await loadLocalCheckpoint(state.directory);
  assert.equal(loaded.discoveryQueueSnapshot.queues[0].pendingRequests, 0);
  assert.equal(loaded.discoveryQueueSnapshot.queues[1].pendingRequests, 1);
  const restored = await state.restore(loaded);
  const sitemapRequest = await restored.discovery.queue.fetchNextRequest();
  assert.equal(sitemapRequest.url, failedUrl);
  const discoveredRequest = await restored.discovery.discoveryQueue.fetchNextRequest();
  assert.equal(discoveredRequest.url, childUrl);
  assert.equal(restored.progress.getPage(excludedUrl).status, 'excluded');
});

test('intelligent snapshots require two distinct queue names and correctly assigned roles', async t => {
  const state = await fixture(t, { scanner: 'Intelligent' });
  const loaded = await loadLocalCheckpoint(state.directory);
  const file = path.join(loaded.checkpointSnapshotDirectory, 'crawlee-queues.json');
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const queues of [original.queues.slice(0, 1),
    original.queues.map(queue => ({ ...queue, role: 'discovery' })),
    original.queues.map(queue => ({ ...queue, name: 'same-name' }))]) {
    await fs.writeFile(file, JSON.stringify({ ...original, queues }));
    await assert.rejects(loadLocalCheckpoint(state.directory), /queue/);
  }
});

test('published attempt history survives queue rebuilding and records later recovery without changing earlier outcomes', async t => {
  const { directory, progress, restore, checkpoint } = await fixture(t);
  const url = 'https://example.com/page-3';
  const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
  progress.startScanTimer();
  progress.recordFailure(url, 403, 'Forbidden');
  checkpoint.recordOutcome(pool, () => true);
  await checkpoint.finish(pool);
  const originalHistory = progress.getScanAttemptHistory();
  const loaded = await loadLocalCheckpoint(directory);
  const restored = await restore(loaded);
  assert.deepEqual(restored.progress.getScanAttemptHistory(), originalHistory);
  restored.progress.startScanTimer();
  restored.progress.beginAttempt(url);
  restored.progress.markScanned(await restored.progress.saveFindings(url, url, 200, { pageTitle: 'Recovered' }));
  const resumedCheckpoint = new ScanCheckpointCoordinator(
    loaded.configuration, restored.progress, restored.discovery, loaded.checkpointMetadata.outcomeCount,
  );
  resumedCheckpoint.recordOutcome(pool, () => true);
  await resumedCheckpoint.finish(pool);
  const final = await loadLocalCheckpoint(directory);
  const reader = CheckpointScanPageProgressTracker.openReadOnly(
    'scan-001', final.checkpointSnapshotDirectory, directory,
  );
  try {
    const { attempts } = reader.getScanAttemptHistory();
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], originalHistory.attempts[0]);
    assert.equal(attempts[1].pages.scanned, 3);
    const recovered = attempts[1].pageOutcomes.find(page => page.url === url);
    assert.equal(recovered.previousStatus, 'failed');
    assert.equal(recovered.status, 'scanned');
    assert.equal(recovered.httpStatus, 200);
  } finally {
    reader.close();
  }
});
