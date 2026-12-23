import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const { buildResumeRequest, validateResumeScanOptions } = await import('../dist/resume/configuration/resumeScanRequest.js');
const { initializeScanState } = await import('../dist/resume/configuration/savedScanConfiguration.js');
const { default: constants, ScannerTypes } = await import('../dist/constants/constants.js');
const { getStoragePath } = await import('../dist/utils.js');

const startArgs = {
  scanner: ScannerTypes.WEBSITE,
  url: 'https://example.com',
  'checkpoint-dir': './checkpoints/scan-001',
};

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-scan-state-'));
  const previousExportDirectory = constants.exportDirectory;
  constants.exportDirectory = undefined;
  t.mock.method(process, 'cwd', () => directory);
  t.after(() => { constants.exportDirectory = previousExportDirectory; });
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const request = buildResumeRequest(startArgs, directory);
  const answers = {
    scanner: ScannerTypes.WEBSITE,
    url: startArgs.url,
    maxpages: undefined,
    strategy: 'same-domain',
    additional: 'none',
    ruleset: ['disable-oobee'],
    specifiedMaxConcurrency: 1,
    header: 'X-Test fixture',
    nameEmail: 'GovTech Accessibility:accessibility@tech.gov.sg',
    clonedBrowserDataDir: '/old/profile',
    playwrightDeviceDetailsObject: { viewport: { width: 800, height: 600 } },
    finalUrl: 'https://stale.example.com',
  };
  const data = {
    type: ScannerTypes.WEBSITE,
    entryUrl: 'https://example.com/',
    randomToken: 'initial-run-001',
    browser: 'chromium',
    deviceChosen: 'Desktop',
    maxRequestsPerCrawl: 100,
  };
  return { directory, request, answers, data };
}

test('ordinary scan arguments do not opt into checkpoint setup', () => {
  assert.equal(buildResumeRequest({ scanner: ScannerTypes.WEBSITE, url: startArgs.url }), undefined);
});

test('local website starts work without a preview flag and retain default limits', () => {
  const request = buildResumeRequest(startArgs, os.tmpdir());
  assert.equal(request.mode, 'start');
  assert.equal(request.scan.maxPages, 100);
  assert.equal(request.scan.checkpointEveryOutcomes, 20);
  assert.equal(request.checkpoint.directory, path.resolve(os.tmpdir(), startArgs['checkpoint-dir']));
});

test('resume accepts a report folder or its checkpoint child with or without repeated scan inputs', async t => {
  const { directory } = await fixture(t);
  const reportDirectory = path.join(directory, 'results', 'original-run');
  const checkpointDirectory = path.join(reportDirectory, 'checkpoints');
  await fs.mkdir(checkpointDirectory, { recursive: true });
  await fs.writeFile(path.join(checkpointDirectory, 'latest.json'), '{}');
  for (const scanner of [ScannerTypes.WEBSITE, ScannerTypes.SITEMAP, ScannerTypes.INTELLIGENT, ScannerTypes.LOCALFILE]) {
    const source = scanner === ScannerTypes.LOCALFILE ? './sitemap.xml' : 'https://example.com';
    for (const url of [undefined, source]) {
      for (const input of [reportDirectory, `${reportDirectory}${path.sep}`, path.relative(directory, reportDirectory), checkpointDirectory]) {
        const request = buildResumeRequest({ ...startArgs, scanner, url, 'checkpoint-dir': input }, directory);
        assert.equal(request.mode, 'resume');
        assert.equal(request.checkpoint.directory, checkpointDirectory);
      }
    }
  }
});

test('a direct checkpoint pointer takes precedence over a nested checkpoint pointer', async t => {
  const { directory } = await fixture(t);
  await fs.mkdir(path.join(directory, 'checkpoints'));
  await fs.writeFile(path.join(directory, 'latest.json'), '{invalid direct pointer');
  await fs.writeFile(path.join(directory, 'checkpoints', 'latest.json'), '{}');
  const request = buildResumeRequest({ ...startArgs, 'checkpoint-dir': directory });
  assert.equal(request.mode, 'resume');
  assert.equal(request.checkpoint.directory, directory);
});

test('fresh paths and empty checkpoint children retain the explicit new-scan destination', async t => {
  const { directory } = await fixture(t);
  await fs.mkdir(path.join(directory, 'checkpoints'));
  for (const input of [directory, path.join(directory, 'fresh-scan')]) {
    const request = buildResumeRequest({ ...startArgs, 'checkpoint-dir': input });
    assert.equal(request.mode, 'start');
    assert.equal(request.checkpoint.directory, input);
  }
});

for (const customOutput of [false, true]) {
  test(`auto checkpoints are grouped inside the generated report folder; custom output=${customOutput}`, async t => {
    const { directory, answers, data } = await fixture(t);
    const previousExportDirectory = constants.exportDirectory;
    t.after(() => {
      constants.exportDirectory = previousExportDirectory;
    });
    t.mock.method(process, 'cwd', () => directory);
    const reportDirectory = customOutput
      ? path.join(directory, 'custom-output', '20261211_165351_mom.gov.sg_289')
      : path.join(directory, 'results', data.randomToken);
    constants.exportDirectory = customOutput ? reportDirectory : undefined;
    await fs.mkdir(reportDirectory, { recursive: true });
    await fs.writeFile(path.join(reportDirectory, 'existing-report.txt'), 'keep');
    const args = { ...startArgs, 'checkpoint-dir': 'auto' };
    const request = buildResumeRequest(args, directory);
    assert.deepEqual(request.checkpoint, { kind: 'scan-results' });
    const state = await initializeScanState(request, answers, data, 'test');
    const checkpointDirectory = path.join(reportDirectory, 'checkpoints');
    assert.deepEqual(state.configuration.checkpoint, { kind: 'local', directory: checkpointDirectory });
    assert.equal(await fs.stat(path.join(checkpointDirectory, 'scan-config.json')).catch(() => null), null);
    assert.equal(state.temporaryScanStateDirectory, path.join(checkpointDirectory, 'temporary-scan-state'));
    assert.equal(state.configuration.reportDirectory, reportDirectory);
    assert.equal(await fs.readFile(path.join(reportDirectory, 'existing-report.txt'), 'utf8'), 'keep');
    await assert.rejects(initializeScanState(request, answers, data, 'test'), /already exists/);
    assert.equal(buildResumeRequest({ scanner: ScannerTypes.WEBSITE, 'checkpoint-dir': checkpointDirectory }).checkpoint.directory, checkpointDirectory);
  });
}

test('an explicit new-scan directory groups reports and checkpoints without a generated sibling', async t => {
  const { request, answers, data, directory } = await fixture(t);
  const reportDirectory = request.checkpoint.directory;
  const state = await initializeScanState(request, answers, data, 'test');
  assert.equal(state.configuration.reportDirectory, reportDirectory);
  assert.equal(getStoragePath(data.randomToken), reportDirectory);
  assert.equal(state.configuration.checkpoint.directory, path.join(reportDirectory, 'checkpoints'));
  assert.equal(state.temporaryScanStateDirectory, path.join(reportDirectory, 'checkpoints', 'temporary-scan-state'));
  assert.equal(await fs.stat(path.join(directory, 'results', data.randomToken)).catch(() => null), null);
  await fs.writeFile(path.join(state.configuration.checkpoint.directory, 'latest.json'), '{}');
  for (const input of [reportDirectory, state.configuration.checkpoint.directory]) {
    const resume = buildResumeRequest({ ...startArgs, 'checkpoint-dir': input });
    assert.equal(resume.mode, 'resume');
    assert.equal(resume.checkpoint.directory, state.configuration.checkpoint.directory);
  }
  await assert.rejects(initializeScanState(request, answers, data, 'test'), /already exists/);
});

test('an explicit report override preserves the separate checkpoint directory used by wrappers', async t => {
  const { request, answers, data, directory } = await fixture(t);
  const outputRoot = path.join(directory, 'wrapper-reports');
  const reportDirectory = path.join(outputRoot, data.randomToken);
  constants.exportDirectory = reportDirectory;
  const state = await initializeScanState(request, { ...answers, exportDirectory: outputRoot }, data, 'test');
  assert.equal(state.configuration.checkpoint.directory, request.checkpoint.directory);
  assert.equal(state.temporaryScanStateDirectory, path.join(request.checkpoint.directory, 'temporary-scan-state'));
  assert.equal(state.configuration.reportDirectory, reportDirectory);
  assert.equal(getStoragePath(data.randomToken), reportDirectory);
});

test('unsupported file types remain blocked', () => {
  assert.throws(() => buildResumeRequest({ ...startArgs, fileTypes: 'all' }), /html-only/);
});

test('local sitemap scans opt into the same checkpoint flow and retain their scanner', async t => {
  const {
    answers,
    data,
    directory
  } = await fixture(t);

  const args = {
    ...startArgs,
    scanner: ScannerTypes.SITEMAP,
    url: 'https://example.com/sitemap.xml'
  };

  const request = buildResumeRequest(args, directory);
  assert.equal(request.scan.scanner, ScannerTypes.SITEMAP);

  const state = await initializeScanState(
    request,
    {
      ...answers,
      scanner: ScannerTypes.SITEMAP,
      url: args.url
    },
    {
      ...data,
      type: ScannerTypes.SITEMAP,
      entryUrl: args.url
    },
    'test'
  );

  const saved = state.configuration;
  assert.equal(saved.scanOptions.scanner, ScannerTypes.SITEMAP);
  assert.equal(saved.entryUrl, args.url);
  assert.throws(
    () => buildResumeRequest({ ...args, fileTypes: 'all' }),
    /html-only/
  );
  for (const url of ['./sitemap.xml', 'file:///tmp/sitemap.xml']) {
    assert.throws(
      () => buildResumeRequest({ ...args, url }),
      /HTTP\(S\) sitemap URL/
    );
  }
});

test('local XML and TXT sitemap starts retain their source and LocalFile scanner', async t => {
  const { answers, data, directory } = await fixture(t);
  for (const url of ['./source.xml', '/tmp/source.txt', 'file:///tmp/source.xml']) {
    const request = buildResumeRequest({ ...startArgs, scanner: ScannerTypes.LOCALFILE, url }, directory);
    assert.equal(request.scan.scanner, ScannerTypes.LOCALFILE);
    assert.equal(request.scan.entryUrl, url);
  }
  for (const url of ['https://example.com/sitemap.xml', './page.html', './document.pdf']) {
    assert.throws(() => buildResumeRequest({ ...startArgs, scanner: ScannerTypes.LOCALFILE, url }), /local XML or TXT sitemap/);
  }
  const url = 'file:///tmp/source.xml';
  const request = buildResumeRequest({ ...startArgs, scanner: ScannerTypes.LOCALFILE, url }, directory);
  const state = await initializeScanState(request, { ...answers, scanner: ScannerTypes.LOCALFILE, url },
    { ...data, type: ScannerTypes.LOCALFILE, isLocalFileScan: true, entryUrl: url, url }, 'test');
  const saved = state.configuration;
  assert.equal(saved.scanOptions.scanner, ScannerTypes.LOCALFILE);
  assert.equal(saved.scanOptions.url, url);
  assert.equal(saved.entryUrl, url);
});

test('an existing checkpoint resumes the original scanner and accepts matching repeated options', async t => {
  const { request, answers, data, directory } = await fixture(t);
  const state = await initializeScanState(request, answers, data, 'test');
  const args = { ...startArgs, maxpages: 100, 'checkpoint-every-outcomes': 20 };
  await fs.writeFile(path.join(state.configuration.checkpoint.directory, 'latest.json'), '{}');
  assert.equal(buildResumeRequest(args, directory).mode, 'resume');
  assert.doesNotThrow(() => validateResumeScanOptions(args, state.configuration));
  assert.doesNotThrow(() => validateResumeScanOptions({ ...args, url: state.configuration.entryUrl }, state.configuration));
  assert.doesNotThrow(() => validateResumeScanOptions({ scanner: ScannerTypes.WEBSITE }, state.configuration));
  for (const [overrides, message] of [
    [{ scanner: ScannerTypes.SITEMAP }, /scanner does not match/],
    [{ url: 'https://other.example' }, /URL does not match/],
    [{ maxpages: 10 }, /page limit does not match/],
    [{ 'checkpoint-every-outcomes': 3 }, /checkpoint interval does not match/],
  ]) {
    assert.throws(() => validateResumeScanOptions({ ...args, ...overrides }, state.configuration), message);
  }
});

test('checkpoint selection keeps the scanner required and distinguishes a fresh start from resume', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-resume-selection-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.throws(() => buildResumeRequest({ 'checkpoint-dir': directory }), /Provide --scanner/);
  const args = { scanner: ScannerTypes.WEBSITE, 'checkpoint-dir': directory };
  assert.equal(buildResumeRequest(args).mode, 'resume');
  assert.equal(buildResumeRequest({ ...startArgs, 'checkpoint-dir': path.join(directory, 'fresh') }).mode, 'start');
  assert.equal(buildResumeRequest({ ...startArgs, 'checkpoint-dir': 'auto' }).mode, 'start');
  await fs.writeFile(path.join(directory, 'latest.json'), '{"invalid":"still validate on load"}');
  assert.equal(buildResumeRequest({ ...startArgs, 'checkpoint-dir': directory }).mode, 'resume');
});

test('checkpointed starts and resume require a non-empty local checkpoint directory', () => {
  for (const args of [startArgs, { scanner: ScannerTypes.WEBSITE, 'checkpoint-every-outcomes': 2 }]) {
    assert.throws(() => buildResumeRequest({ ...args, 'checkpoint-dir': undefined, 'checkpoint-every-outcomes': 2 }), /Provide --checkpoint-dir/);
    for (const directory of ['', '   ']) {
      assert.throws(() => buildResumeRequest({ ...args, 'checkpoint-dir': directory }), /must not be empty/);
    }
  }
});

test('S3 URIs cannot be used as local checkpoint directories', () => {
  for (const args of [startArgs, { scanner: ScannerTypes.WEBSITE, 'checkpoint-every-outcomes': 2 }]) {
    for (const uri of ['s3://bucket/scan-001', 'S3://bucket/scan-001']) {
      assert.throws(
        () => buildResumeRequest({ ...args, 'checkpoint-dir': uri }),
        /local directory.*Download S3 checkpoints through your wrapper/,
      );
    }
  }
});

test('new scans generate distinct internal IDs and include them in configuration', async t => {
  const { answers, data, directory } = await fixture(t);
  const args = { ...startArgs };
  const request = buildResumeRequest(args, directory);
  const another = buildResumeRequest(args, directory);

  assert.match(request.scanId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(request.scanId, another.scanId);

  const state = await initializeScanState(request, answers, data, 'test');
  const saved = state.configuration;

  assert.equal(saved.scanId, request.scanId);
});

test('resume requests use only the directory without reading checkpoints', () => {
  const request = buildResumeRequest({
    ...startArgs, scanner: ScannerTypes.WEBSITE, url: undefined,
  });
  assert.equal(request.mode, 'resume');
  assert.equal('scanId' in request, false);
  assert.equal(request.checkpoint.kind, 'local');
});

test('configuration retains effective scan settings without a parent configuration file', async t => {
  const { request, answers, data, directory } = await fixture(t);
  const originalAnswers = structuredClone(answers);
  const state = await initializeScanState(request, answers, data, 'test-version');
  const saved = state.configuration;
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.scanId, request.scanId);
  assert.equal(saved.oobeeVersion, 'test-version');
  assert.ok(Number.isFinite(Date.parse(saved.createdAt)));
  assert.equal(saved.scanOptions.scanner, ScannerTypes.WEBSITE);
  assert.equal(saved.scanOptions.maxpages, 100);
  assert.equal(saved.scanOptions.browserToRun, 'chromium');
  assert.equal(saved.scanOptions.deviceChosen, 'Desktop');
  assert.equal(saved.hasHeader, true);
  assert.deepEqual(saved.headerNames, ['X-Test']);
  assert.deepEqual(saved.scanOptions.ruleset, answers.ruleset);
  assert.equal(saved.checkpointEveryOutcomes, 20);
  assert.equal(saved.entryUrl, data.entryUrl);
  assert.equal(saved.initialRunToken, data.randomToken);
  assert.equal(saved.reportDirectory, request.checkpoint.directory);
  assert.deepEqual(saved.checkpoint, { kind: 'local', directory: path.join(request.checkpoint.directory, 'checkpoints') });
  for (const key of ['nameEmail', 'header', 'clonedBrowserDataDir', 'playwrightDeviceDetailsObject', 'finalUrl']) {
    assert.equal(key in saved.scanOptions, false);
  }
  assert.deepEqual(answers, originalAnswers);
  assert.deepEqual((await fs.readdir(request.checkpoint.directory)).sort(), ['checkpoints']);
  assert.deepEqual((await fs.readdir(state.configuration.checkpoint.directory)).sort(), ['temporary-scan-state']);
  assert.deepEqual(await fs.readdir(state.temporaryScanStateDirectory), []);
});

test('published checkpoints never contain supplied auth header values', async t => {
  const { request, answers, data } = await fixture(t);
  const { default: yargs } = await import('yargs/yargs');
  const { cliOptions } = await import('../dist/constants/cliFunctions.js');
  const { parseHeaders } = await import('../dist/constants/common.js');
  const secrets = ['private-bearer-value', 'private-session-value', 'private-api-key'];
  const header = `Authorization Bearer ${secrets[0]}, Cookie session=${secrets[1]}, X-Api-Key ${secrets[2]}`;
  const parsed = yargs(['-m', header]).options({ m: cliOptions.m }).parse();
  answers.header = parsed.header;
  const state = await initializeScanState(request, answers, data, 'test-version');
  const { CheckpointScanPageProgressTracker } = await import('../dist/resume/checkpointScanPageProgressTracker.js');
  const { ScanDiscoveryQueue } = await import('../dist/resume/pageDiscovery/scanDiscoveryQueue.js');
  const { ScanCheckpointCoordinator } = await import('../dist/resume/scanCheckpointCoordinator.js');
  const checkpointDirectory = state.configuration.checkpoint.directory;
  const progress = await CheckpointScanPageProgressTracker.open(
    state.configuration.scanId, state.temporaryScanStateDirectory, checkpointDirectory,
  );
  const discovery = await ScanDiscoveryQueue.open(
    state.configuration.scanId, state.temporaryScanStateDirectory, 'crawlDomain',
  );

  try {
    const url = state.configuration.entryUrl;
    const added = await discovery.queue.addRequest({ url });
    progress.discover(url);
    const coordinator = new ScanCheckpointCoordinator(state.configuration, progress, discovery);
    await coordinator.initialize();

    // Match Crawlee's pre-navigation header mutation followed by queue persistence.
    const activeRequest = await discovery.queue.getRequest(added.requestId);
    activeRequest.headers = parseHeaders(parsed.header);
    activeRequest.userData.authorization = `Bearer ${secrets[0]}`;
    activeRequest.userData.nested = { headers: { Cookie: `session=${secrets[1]}` }, apiKey: secrets[2] };
    await discovery.queue.markRequestHandled(activeRequest);
    progress.beginAttempt(url);
    progress.markScanned(await progress.saveFindings(url, url, 200, { pageTitle: 'Authenticated page' }));
    const pool = { currentConcurrency: 0, async pause() {}, resume() {}, async abort() {} };
    for (let i = 0; i < state.configuration.checkpointEveryOutcomes; i++) {
      coordinator.recordOutcome(pool, () => true);
    }
    await coordinator.waitForPublication();
    await coordinator.finish(pool);

    assert.equal((await discovery.queue.getRequest(added.requestId)).headers.Authorization,
      `Bearer ${secrets[0]}`, 'Export must not change live request headers');
    assert.equal((await fs.readdir(path.join(checkpointDirectory, 'checkpoint.snapshots'))).length, 3);
    for (const relativePath of await fs.readdir(checkpointDirectory, { recursive: true })) {
      if (relativePath.startsWith('temporary-scan-state')) continue;
      const fullPath = path.join(checkpointDirectory, relativePath);
      if (!(await fs.stat(fullPath)).isFile()) continue;
      const content = await fs.readFile(fullPath);
      for (const secret of secrets) {
        assert.equal(content.includes(Buffer.from(secret)), false,
          `${relativePath} must not contain a request header value`);
      }
    }
  } finally {
    await discovery.close();
    progress.close();
  }
});

test('the first checkpoint saves restorable configuration without a parent copy', async t => {
  const { request, answers, data } = await fixture(t);
  const state = await initializeScanState(request, answers, data, 'test-version');
  const { CheckpointScanPageProgressTracker } = await import('../dist/resume/checkpointScanPageProgressTracker.js');
  const { ScanDiscoveryQueue } = await import('../dist/resume/pageDiscovery/scanDiscoveryQueue.js');
  const { ScanCheckpointCoordinator } = await import('../dist/resume/scanCheckpointCoordinator.js');
  const { loadLocalCheckpoint } = await import('../dist/resume/restoreLocalCheckpoint.js');
  const checkpointDirectory = state.configuration.checkpoint.directory;
  const progress = await CheckpointScanPageProgressTracker.open(
    state.configuration.scanId, state.temporaryScanStateDirectory, checkpointDirectory,
  );
  const discovery = await ScanDiscoveryQueue.open(
    state.configuration.scanId, state.temporaryScanStateDirectory, 'crawlDomain',
  );

  try {
    await discovery.queue.addRequest({ url: state.configuration.entryUrl });
    progress.discover(state.configuration.entryUrl);
    const coordinator = new ScanCheckpointCoordinator(state.configuration, progress, discovery);
    await coordinator.initialize();

    const restored = await loadLocalCheckpoint(checkpointDirectory);
    assert.deepEqual(restored.configuration, state.configuration);
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(restored.checkpointSnapshotDirectory, 'scan-config.json'), 'utf8')),
      JSON.parse(JSON.stringify(state.configuration)),
    );
    assert.equal(await fs.stat(path.join(checkpointDirectory, 'scan-config.json')).catch(() => null), null);
  } finally {
    await discovery.close();
    progress.close();
  }
});

test('another start cannot overwrite the existing scan directory or working files', async t => {
  const { request, answers, data } = await fixture(t);
  const first = await initializeScanState(request, answers, data, 'test-version');
  const findingsPath = path.join(first.temporaryScanStateDirectory, 'retained.json');
  await fs.writeFile(findingsPath, 'retained findings');
  await assert.rejects(
    initializeScanState({ ...request, scanId: 'different-scan' }, answers, data, 'test-version'),
    /Scan directory already exists/,
  );
  assert.deepEqual(await fs.readdir(first.configuration.checkpoint.directory), ['temporary-scan-state']);
  assert.equal(await fs.readFile(findingsPath, 'utf8'), 'retained findings');
});

test('concurrent starts reserve the directory for exactly one caller', async t => {
  const { request, answers, data } = await fixture(t);
  const results = await Promise.allSettled([
    initializeScanState(request, answers, data, 'test-version'),
    initializeScanState(request, answers, data, 'test-version'),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /already exists/);
  const saved = results.find(result => result.status === 'fulfilled').value.configuration;
  assert.equal(saved.scanId, request.scanId);
});

test('intelligent scans opt into checkpoints with an HTTP(S) entry and HTML-only findings', () => {
  const request = buildResumeRequest({ ...startArgs, scanner: ScannerTypes.INTELLIGENT });
  assert.equal(request.scan.scanner, ScannerTypes.INTELLIGENT);
  for (const url of ['./local.xml', 'file:///tmp/local.xml']) {
    assert.throws(() => buildResumeRequest({ ...startArgs, scanner: ScannerTypes.INTELLIGENT, url }), /HTTP\(S\) entry URL/);
  }
  assert.throws(() => buildResumeRequest({ ...startArgs, scanner: ScannerTypes.INTELLIGENT, fileTypes: 'all' }), /html-only/);
});
