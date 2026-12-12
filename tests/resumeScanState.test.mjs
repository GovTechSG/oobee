import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const { buildResumeRequest } = await import('../dist/resume/request.js');
const { initializeScanState } = await import('../dist/resume/scanState.js');
const { default: constants, ScannerTypes } = await import('../dist/constants/constants.js');

const startArgs = {
  scanner: ScannerTypes.WEBSITE,
  url: 'https://example.com',
  'scan-id': 'scan-001',
  'checkpoint-dir': './checkpoints/scan-001',
};

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-scan-state-'));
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
    assert.equal(await fs.readFile(path.join(reportDirectory, 'existing-report.txt'), 'utf8'), 'keep');
    await assert.rejects(initializeScanState(request, answers, data, 'test'), /already exists/);
    assert.deepEqual(buildResumeRequest({ ...args, 'resume-preview': true }, directory).checkpoint, { kind: 'scan-results' });
    assert.throws(() => buildResumeRequest({ ...args, scanner: 'resume', url: undefined }), /auto is only available for new scans/);
    assert.equal(buildResumeRequest({ scanner: 'resume', 'checkpoint-dir': checkpointDirectory }).checkpoint.directory, checkpointDirectory);
  });
}

test('unsupported execution remains blocked while previews are accepted', () => {
  for (const args of [
    { ...startArgs, 'checkpoint-dir': undefined, 'checkpoint-s3': 's3://bucket/scan-001' },
  ]) {
    assert.throws(() => buildResumeRequest(args), /not implemented|website, sitemap and local sitemap scans only/);
    assert.ok(buildResumeRequest({ ...args, 'resume-preview': true }));
  }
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

test('local resume executes without a preview and still forbids scan configuration overrides', () => {
  const args = {
    ...startArgs,
    scanner: 'resume',
    url: undefined
  };
  assert.equal(buildResumeRequest(args).mode, 'resume');
  assert.throws(
    () => buildResumeRequest({ ...args, url: 'https://other.example' }),
    /saved configuration/,
  );
  assert.throws(
    () => buildResumeRequest({ ...args, maxpages: 10 }),
    /saved configuration/,
  );
  assert.throws(
    () => buildResumeRequest({ ...args, 'checkpoint-every-outcomes': 3 }),
    /saved configuration/,
  );
  assert.throws(
    () => buildResumeRequest({
      ...args,
      'checkpoint-dir': undefined,
      'checkpoint-s3': 's3://bucket/run',
    }),
    /S3/,
  );
});

test('exactly one checkpoint location remains required', () => {
  assert.throws(() => buildResumeRequest({ ...startArgs, 'checkpoint-dir': undefined }), /exactly one/);
  assert.throws(() => buildResumeRequest({ ...startArgs, 'checkpoint-s3': 's3://bucket/scan-001' }), /exactly one/);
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

test('resume and read-only previews can omit the scan ID without reading checkpoints', () => {
  for (const preview of [false, true]) {
    const request = buildResumeRequest({ ...startArgs, scanner: 'resume', url: undefined,
      'scan-id': undefined, 'resume-preview': preview });
    assert.equal(request.mode, 'resume');
    assert.equal(request.scanId, undefined);
  }

  const remote = buildResumeRequest(
    {
      scanner: 'resume',
      'resume-preview': true,
      'checkpoint-s3': 's3://bucket/retained-scan'
    }
  );

  assert.equal(remote.scanId, undefined);
  assert.equal(remote.checkpoint.kind, 's3');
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
        scanner: 'resume',
        url: undefined,
        'scan-id': scanId
      }),
      /scan-id/
    );
  }
  assert.equal(buildResumeRequest(startArgs).scanId, 'scan-001');
});

test('saved configuration survives reopening and uses effective scan settings', async t => {
  const { request, answers, data } = await fixture(t);
  const originalAnswers = structuredClone(answers);
  const state = await initializeScanState(request, answers, data, 'poc-test');
  const saved = JSON.parse(await fs.readFile(state.configurationPath, 'utf8'));
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.scanId, 'scan-001');
  assert.equal(saved.oobeeVersion, 'poc-test');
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
  assert.deepEqual(saved.checkpoint, request.checkpoint);
  for (const key of ['nameEmail', 'clonedBrowserDataDir', 'playwrightDeviceDetailsObject', 'finalUrl']) {
    assert.equal(key in saved.scanOptions, false);
  }
  assert.deepEqual(answers, originalAnswers);
  assert.deepEqual((await fs.readdir(request.checkpoint.directory)).sort(), ['scan-config.json', 'working']);
  assert.deepEqual(await fs.readdir(state.workingDirectory), []);
});

test('another start cannot overwrite existing configuration or working files', async t => {
  const { request, answers, data } = await fixture(t);
  const first = await initializeScanState(request, answers, data, 'poc-test');
  const before = await fs.readFile(first.configurationPath, 'utf8');
  const findingsPath = path.join(first.workingDirectory, 'retained.json');
  await fs.writeFile(findingsPath, 'retained findings');
  await assert.rejects(
    initializeScanState({ ...request, scanId: 'different-scan' }, answers, data, 'poc-test'),
    /Scan directory already exists/,
  );
  assert.equal(await fs.readFile(first.configurationPath, 'utf8'), before);
  assert.equal(await fs.readFile(findingsPath, 'utf8'), 'retained findings');
});

test('concurrent starts reserve the directory for exactly one caller', async t => {
  const { request, answers, data } = await fixture(t);
  const results = await Promise.allSettled([
    initializeScanState(request, answers, data, 'poc-test'),
    initializeScanState(request, answers, data, 'poc-test'),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /already exists/);
  const saved = JSON.parse(await fs.readFile(path.join(request.checkpoint.directory, 'scan-config.json'), 'utf8'));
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
