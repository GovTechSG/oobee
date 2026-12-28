import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createReportResults } from './fixtures/reportResults.mjs';
const { buildHtmlGroups, convertItemsToReferences } =
  await import('../dist/mergeAxeResults/itemReferences.js');

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(repository, 'dist', 'runGenerateReports.js');

async function fixture(t, browserMustNotLaunch = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-report-command-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const preload = path.join(root, 'pdf-browser.mjs');
  await fs.writeFile(
    preload,
    `
    import fs from 'node:fs/promises';
    import { chromium, webkit } from ${JSON.stringify(import.meta.resolve('playwright'))};
    const launch = async () => {
      if (${browserMustNotLaunch}) throw new Error('A browser must not launch for HTML-only previews');
      if (process.env.FAIL_REPORT_PDF === '1') throw new Error('Intentional report PDF failure');
      return {
      newContext: async () => ({
        newPage: async () => ({
          goto: async () => {}, emulateMedia: async () => {},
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
  `,
  );
  const run = (args, extraEnv = {}) =>
    spawnSync(process.execPath, ['--use-system-ca', '--import', preload, runner, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        OOBEE_DISABLE_TELEMETRY: '1',
        OOBEE_VERBOSE: '',
        PROXY_API_BASE_URL: '',
        ...extraEnv,
      },
    });
  return { root, run };
}

function generated(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message || result.stdout);
  const line = result.stdout
    .split('\n')
    .find(value => value.startsWith('{"event":"reports.generated"'));
  assert.ok(line, result.stdout);
  return JSON.parse(line);
}

async function writePair(directory, pair) {
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'scanData.json'), JSON.stringify(pair.scanData));
  await fs.writeFile(path.join(directory, 'scanItems.json'), JSON.stringify(pair.scanItems));
}

test('help and argument errors do not load the report pipeline', () => {
  const run = args =>
    spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 5000 });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /npm run reports:generate/);
  assert.equal(help.stderr, '');
  assert.doesNotMatch(help.stdout, /Preferred browser/);
  for (const [args, error] of [
    [[], /at least one/],
    [['report'], /--output-dir is required/],
    [['report', '-o', 'output', '-b', 'invalid'], /--browser must be/],
    [['--unknown'], /Unknown option/],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.doesNotMatch(result.stdout, /reports.generated/);
  }
});

test('HTML-only template previews accept compact saved reports without launching a browser', async t => {
  const { root, run } = await fixture(t, true);
  for (const omitPassed of [false, true]) {
    const pair = createReportResults().results[0];
    for (const name of ['mustFix', 'goodToFix', 'needsReview']) {
      for (const rule of pair.scanItems[name].rules) {
        for (const page of rule.pagesAffected) buildHtmlGroups(rule, page.items, page.url);
      }
    }
    pair.scanItems = convertItemsToReferences({ items: pair.scanItems });
    if (omitPassed) delete pair.scanItems.passed;
    pair.scanData.a11yRuleShortDescriptionMap = { 'image-alt': 'stale reference' };
    const input = path.join(root, `compact-${omitPassed}.json`);
    await fs.writeFile(input, JSON.stringify(pair));
    const output = generated(run([input, '-o', `preview-${omitPassed}`, '--html-only']));
    assert.equal(output.htmlOnly, true);
    assert.equal(output.pdfPath, undefined);
    assert.equal(output.csvPath, undefined);
    assert.deepEqual(await fs.readdir(output.outputDirectory), ['report.html']);
    const html = await fs.readFile(output.htmlPath, 'utf8');
    const decode = id => {
      const encoded = html.match(
        new RegExp(`<script type="text/plain" id="${id}">([^<]*)</script>`),
      )[1];
      return JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8'));
    };
    const data = decode('scanDataRaw');
    const items = decode('scanItemsRaw1');
    assert.equal(data.totalPagesScanned, 3);
    assert.equal(items.mustFix.totalItems, 3);
    assert.equal(items.passed.totalItems, 6);
    assert.equal(Object.keys(items.mustFix.rules[0].htmlGroups).length, 1);
    assert.notEqual(data.a11yRuleShortDescriptionMap['image-alt'], 'stale reference');
    assert.equal(await fs.readFile(input, 'utf8'), JSON.stringify(pair));
    const full = run([input, '-o', `full-${omitPassed}`]);
    assert.equal(full.status, 1);
    assert.match(full.stderr, /add --html-only/);
    assert.equal(
      await fs.stat(path.join(root, `full-${omitPassed}`)).catch(() => undefined),
      undefined,
    );
  }
});

test('HTML previews rebuild only WCAG discoveries from optional page history', async t => {
  const { root, run } = await fixture(t, true);
  const pair = createReportResults().results[0];
  pair.scanData.resumeScanHistory = { attempts: [{ attemptNumber: 1 }] };
  const input = path.join(root, 'tracked');
  await writePair(input, pair);
  const history = { attempts: [{ attemptNumber: 1, pageOutcomes: [
    { url: pair.scanData.pagesScanned[1].url, status: 'scanned', newWcagMustFix: ['wcag111'] },
    { url: pair.scanData.pagesScanned[0].url, status: 'scanned', newWcagMustFix: [] },
    { url: 'https://example.test/failed', status: 'failed', httpStatus: 403 },
  ] }] };
  await fs.writeFile(path.join(input, 'scanHistory.json'), JSON.stringify(history));
  const output = generated(run([input, '-o', 'preview', '--html-only']));
  const html = await fs.readFile(output.htmlPath, 'utf8');
  assert.doesNotMatch(html, /scanHistoryRaw/);
  const encoded = html.match(/<script type="text\/plain" id="scanWcagDiscoveriesByAttemptRaw">([^<]*)<\/script>/)[1];
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(encoded, 'base64'))), {
    attempts: [{ attemptNumber: 1, newWcagMustFix: { wcag111: [1] } }],
  });
  assert.deepEqual(await fs.readdir(output.outputDirectory), ['report.html']);
});

test('HTML previews preserve the saved Japanese report language and current reference maps', async t => {
  const { root, run } = await fixture(t, true);
  const pair = createReportResults().results[0];
  pair.scanData.lang = 'ja';
  pair.scanData.a11yRuleShortDescriptionMap = { 'image-alt': 'stale reference' };
  const input = path.join(root, 'japanese.json');
  await fs.writeFile(input, JSON.stringify(pair));
  const output = generated(run([input, '-o', 'japanese-preview', '--html-only']));
  const html = await fs.readFile(output.htmlPath, 'utf8');
  assert.match(html, /<html[^>]*lang="ja"/);
  const encoded = html.match(/<script type="text\/plain" id="scanDataRaw">([^<]*)<\/script>/)[1];
  const data = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8'));
  const { getRuleTexts, getWcagClauses } = await import('../dist/i18n/index.js');
  assert.equal(data.lang, 'ja');
  assert.deepEqual(data.a11yRuleShortDescriptionMap, getRuleTexts('ja').shortDescriptionMap);
  assert.deepEqual(data.wcagClauses, getWcagClauses('ja'));
  assert.equal(await fs.readFile(input, 'utf8'), JSON.stringify(pair));
});

test('HTML-only previews reject multiple pairs instead of merging incomplete findings', async t => {
  const { root, run } = await fixture(t, true);
  const file = path.join(root, 'pairs.json');
  await fs.writeFile(file, JSON.stringify(createReportResults().results));
  const result = run([file, '-o', 'preview', '--html-only']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exactly one saved report pair/);
  assert.equal(await fs.stat(path.join(root, 'preview')).catch(() => undefined), undefined);
});

test('one exported report directory generates all formats and preserves its inputs', async t => {
  const { root, run } = await fixture(t);
  const pair = createReportResults().results[0];
  const input = path.join(root, 'first report');
  await writePair(input, pair);
  const output = generated(run([input, '--output-dir', 'output', '--browser', 'chromium']));
  assert.deepEqual(output.inputs, [input]);
  const data = JSON.parse(await fs.readFile(output.scanDataPath, 'utf8'));
  assert.equal(data.totalPagesScanned, pair.scanData.pagesScanned.length);
  for (const file of [
    output.htmlPath,
    output.pdfPath,
    output.csvPath,
    output.scanDataPath,
    output.scanItemsPath,
  ])
    assert.ok((await fs.stat(file)).size > 0);
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(input, 'scanData.json'), 'utf8')),
    pair.scanData,
  );
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(input, 'scanItems.json'), 'utf8')),
    pair.scanItems,
  );
});

test('multiple exported directories merge through the common generator', async t => {
  const { root, run } = await fixture(t);
  const { results, expected } = createReportResults();
  const inputs = results.map((_, index) => path.join(root, `report-${index + 1}`));
  await Promise.all(inputs.map((input, index) => writePair(input, results[index])));
  const output = generated(run([...inputs, '-o', 'merged', '-b', 'chromium']));
  const data = JSON.parse(await fs.readFile(output.scanDataPath, 'utf8'));
  assert.equal(data.totalPagesScanned, expected.scanned);
  assert.equal(data.totalPagesNotScanned, expected.unscanned);
  assert.equal(data.mergeMetadata.sources.length, 2);
});

test('a JSON file can contain one pair or an array, with optional JSON cleanup', async t => {
  const { root, run } = await fixture(t);
  const { results, expected } = createReportResults();
  for (const [index, content] of [results[0], results].entries()) {
    const input = path.join(root, `pairs-${index}.json`);
    await fs.writeFile(input, JSON.stringify(content));
    const output = generated(
      run([input, '-o', `output-${index}`, '-b', 'chromium', ...(index ? ['--no-json'] : [])]),
    );
    if (index) {
      assert.equal(output.scanDataPath, undefined);
      assert.ok(
        !(await fs.readdir(output.outputDirectory)).some(file =>
          /\.json(?:\.gz\.b64)?$/.test(file),
        ),
      );
      assert.equal(output.mergeMetadata.sources.length, results.length);
    } else {
      assert.equal(JSON.parse(await fs.readFile(output.scanDataPath, 'utf8')).totalPagesScanned, 3);
    }
    assert.equal(await fs.readFile(input, 'utf8'), JSON.stringify(content));
  }
});

test('missing or invalid inputs and existing output folders fail without overwriting files', async t => {
  const { root, run } = await fixture(t);
  const input = path.join(root, 'pairs.json');
  await fs.writeFile(input, JSON.stringify(createReportResults().results));
  const output = path.join(root, 'existing');
  await fs.mkdir(output);
  await fs.writeFile(path.join(output, 'keep.txt'), 'unchanged');
  const existing = run([input, '-o', output]);
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /EEXIST/);
  assert.equal(await fs.readFile(path.join(output, 'keep.txt'), 'utf8'), 'unchanged');
  for (const [name, contents, error] of [
    ['invalid.json', '{', /Invalid JSON in/],
    ['empty.json', '[]', /non-empty array/],
    ['wrong.json', '{}', /scanData \/ scanItems pair/],
  ]) {
    const file = path.join(root, name);
    await fs.writeFile(file, contents);
    const result = run([file, '-o', 'not-created']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(await fs.stat(path.join(root, 'not-created')).catch(() => undefined), undefined);
  }
  const missing = run(['missing-directory', '-o', 'not-created']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
});

test('a failed report command removes partial output so the same command can be retried', async t => {
  const { root, run } = await fixture(t);
  const input = path.join(root, 'source.json');
  const originalInput = JSON.stringify(createReportResults().results);
  await fs.writeFile(input, originalInput);
  const outputDirectory = path.join(root, 'report');
  const args = [input, '--output-dir', outputDirectory, '--browser', 'chromium'];

  const failed = run(args, { FAIL_REPORT_PDF: '1' });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /non-empty summary.pdf/);
  assert.doesNotMatch(failed.stdout, /reports.generated/);
  assert.equal(await fs.stat(outputDirectory).catch(() => null), null);
  assert.equal(await fs.readFile(input, 'utf8'), originalInput);

  const retried = generated(run(args));
  assert.ok((await fs.stat(retried.htmlPath)).size > 0);
  assert.ok((await fs.stat(retried.pdfPath)).size > 0);
  assert.equal(await fs.readFile(input, 'utf8'), originalInput);
});
