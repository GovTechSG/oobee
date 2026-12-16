import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const { buildResumeRequest, validateResumeScanOptions } = await import('../dist/resume/request.js');
const { initializeScanState } = await import('../dist/resume/scanState.js');
const { default: constants, ScannerTypes } = await import('../dist/constants/constants.js');
const { getStoragePath } = await import('../dist/utils.js');

const startArgs = {
  scanner: ScannerTypes.WEBSITE,
  url: 'https://example.com',
  'scan-id': 'scan-001',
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
    assert.equal(state.configurationPath, path.join(checkpointDirectory, 'scan-config.json'));
    assert.equal(state.workingDirectory, path.join(checkpointDirectory, 'working'));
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
  assert.equal(state.workingDirectory, path.join(reportDirectory, 'checkpoints', 'working'));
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
  assert.equal(state.workingDirectory, path.join(request.checkpoint.directory, 'working'));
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

  const saved = JSON.parse(await fs.readFile(state.configurationPath, 'utf8'));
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
  const saved = JSON.parse(await fs.readFile(state.configurationPath, 'utf8'));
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
  for (const args of [startArgs, { scanner: ScannerTypes.WEBSITE, 'scan-id': 'scan-001' }]) {
    assert.throws(() => buildResumeRequest({ ...args, 'checkpoint-dir': undefined }), /Provide --checkpoint-dir/);
    for (const directory of ['', '   ']) {
      assert.throws(() => buildResumeRequest({ ...args, 'checkpoint-dir': directory }), /must not be empty/);
    }
  }
});

test('S3 URIs cannot be used as local checkpoint directories', () => {
  for (const args of [startArgs, { scanner: ScannerTypes.WEBSITE, 'scan-id': 'scan-001' }]) {
    for (const uri of ['s3://bucket/scan-001', 'S3://bucket/scan-001']) {
      assert.throws(
        () => buildResumeRequest({ ...args, 'checkpoint-dir': uri }),
        /local directory.*Download S3 checkpoints through your wrapper/,
      );
    }
  }
});

test('omitted scan IDs are generated once per new request and persisted', async t => {
  const { answers, data, directory } = await fixture(t);
  const args = { ...startArgs, 'scan-id': undefined };
  const request = buildResumeRequest(args, directory);
  const another = buildResumeRequest(args, directory);

  assert.match(request.scanId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(request.scanId, another.scanId);

  const state = await initializeScanState(request, answers, data, 'test');
  const saved = JSON.parse(await fs.readFile(state.configurationPath, 'utf8'));

  assert.equal(saved.scanId, request.scanId);
});

test('resume requests can omit the scan ID without reading checkpoints', () => {
  const request = buildResumeRequest({
    ...startArgs, scanner: ScannerTypes.WEBSITE, url: undefined, 'scan-id': undefined,
  });
  assert.equal(request.mode, 'resume');
  assert.equal(request.scanId, undefined);
  assert.equal(request.checkpoint.kind, 'local');
});

test('explicit scan IDs retain their validation and are never silently replaced', () => {
  for (const scanId of ['', 'invalid/id', 'contains spaces', 'a'.repeat(65)]) {
    assert.throws(
      () => buildResumeRequest({
        ...startArgs,
        'scan-id': scanId
      }),
      /scan-id/
    );
    assert.throws(
      () => buildResumeRequest({
        ...startArgs,
        scanner: ScannerTypes.WEBSITE,
        url: undefined,
        'scan-id': scanId
      }),
      /scan-id/
    );
  }
  assert.equal(buildResumeRequest(startArgs).scanId, 'scan-001');
});

test('saved configuration survives reopening and uses effective scan settings', async t => {
  const { request, answers, data, directory } = await fixture(t);
  const originalAnswers = structuredClone(answers);
  const state = await initializeScanState(request, answers, data, 'test-version');
  const saved = JSON.parse(await fs.readFile(state.configurationPath, 'utf8'));
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.scanId, 'scan-001');
  assert.equal(saved.oobeeVersion, 'test-version');
  assert.ok(Number.isFinite(Date.parse(saved.createdAt)));
  assert.equal(saved.scanOptions.scanner, ScannerTypes.WEBSITE);
  assert.equal(saved.scanOptions.maxpages, 100);
  assert.equal(saved.scanOptions.browserToRun, 'chromium');
  assert.equal(saved.scanOptions.deviceChosen, 'Desktop');
  assert.equal(saved.scanOptions.header, answers.header);
  assert.deepEqual(saved.scanOptions.ruleset, answers.ruleset);
  assert.equal(saved.checkpointEveryOutcomes, 20);
  assert.equal(saved.entryUrl, data.entryUrl);
  assert.equal(saved.initialRunToken, data.randomToken);
  assert.equal(saved.reportDirectory, request.checkpoint.directory);
  assert.deepEqual(saved.checkpoint, { kind: 'local', directory: path.join(request.checkpoint.directory, 'checkpoints') });
  for (const key of ['nameEmail', 'clonedBrowserDataDir', 'playwrightDeviceDetailsObject', 'finalUrl']) {
    assert.equal(key in saved.scanOptions, false);
  }
  assert.deepEqual(answers, originalAnswers);
  assert.deepEqual((await fs.readdir(request.checkpoint.directory)).sort(), ['checkpoints']);
  assert.deepEqual((await fs.readdir(state.configuration.checkpoint.directory)).sort(), ['scan-config.json', 'working']);
  assert.deepEqual(await fs.readdir(state.workingDirectory), []);
});

test('another start cannot overwrite existing configuration or working files', async t => {
  const { request, answers, data } = await fixture(t);
  const first = await initializeScanState(request, answers, data, 'test-version');
  const before = await fs.readFile(first.configurationPath, 'utf8');
  const findingsPath = path.join(first.workingDirectory, 'retained.json');
  await fs.writeFile(findingsPath, 'retained findings');
  await assert.rejects(
    initializeScanState({ ...request, scanId: 'different-scan' }, answers, data, 'test-version'),
    /Scan directory already exists/,
  );
  assert.equal(await fs.readFile(first.configurationPath, 'utf8'), before);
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
  const saved = JSON.parse(await fs.readFile(path.join(request.checkpoint.directory, 'checkpoints', 'scan-config.json'), 'utf8'));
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
