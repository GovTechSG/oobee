import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Script } from 'node:vm';
import { chromium, webkit } from 'playwright';
import ejs from 'ejs';
import { createReportResults } from './fixtures/reportResults.mjs';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { generateReports, generateHtmlPreview } = await import('../dist/mergeAxeResults/generateReports.js');
const { ItemsStore } = await import('../dist/mergeAxeResults/itemsStore.js');
const { default: constants } = await import('../dist/constants/constants.js');

async function fixture(t, pdfFailure = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-generate-reports-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const launch = async () => ({
    newContext: async () => ({
      newPage: async () => ({
        goto: async url =>
          assert.match(await fs.readFile(fileURLToPath(url), 'utf8'), /Oobee Scan Summary/),
        emulateMedia: async () => {},
        pdf: async options => {
          if (pdfFailure) throw new Error('Intentional PDF failure');
          await fs.writeFile(options.path, '%PDF-1.7\nMock PDF browser output');
        },
        close: async () => {},
      }),
      close: async () => {},
    }),
    close: async () => {},
  });
  t.mock.method(chromium, 'launch', launch);
  t.mock.method(webkit, 'launch', launch);
  return { root, outputDirectory: path.join(root, 'report') };
}

function decode(html, id) {
  const expression =
    id === 'scanItemsRaw'
      ? /<script type="text\/plain" id="scanItemsRaw\d+">([^<]*)<\/script>/g
      : /<script type="text\/plain" id="scanDataRaw">([^<]*)<\/script>/g;
  const chunks = [...html.matchAll(expression)].map(match => match[1]);
  assert.ok(chunks.length);
  return JSON.parse(gunzipSync(Buffer.from(chunks.join(''), 'base64')).toString('utf8'));
}

test('merged reports retain findings and counts without changing active Crawlee storage or inputs', async t => {
  const { root, outputDirectory } = await fixture(t);
  const { results, expected } = createReportResults();
  const original = JSON.stringify(results);
  const previous = constants.exportDirectory;
  const active = path.join(root, 'active-scan');
  await fs.mkdir(active);
  await fs.writeFile(path.join(active, 'keep.json'), 'active scan state');
  constants.exportDirectory = active;
  t.after(() => {
    constants.exportDirectory = previous;
  });
  const generated = await generateReports({
    results,
    outputDirectory,
    preferredBrowser: 'chromium',
  });
  assert.equal(constants.exportDirectory, active);
  assert.equal(await fs.readFile(path.join(active, 'keep.json'), 'utf8'), 'active scan state');
  assert.equal(JSON.stringify(results), original);
  assert.equal(generated.outputDirectory, outputDirectory);
  for (const file of [
    generated.htmlPath,
    generated.pdfPath,
    generated.csvPath,
    generated.scanDataPath,
    generated.scanItemsPath,
  ])
    assert.ok((await fs.stat(file)).size > 0);
  const data = JSON.parse(await fs.readFile(generated.scanDataPath, 'utf8'));
  const items = JSON.parse(await fs.readFile(generated.scanItemsPath, 'utf8'));
  assert.equal(data.totalPagesScanned, expected.scanned);
  assert.equal(data.totalPagesNotScanned, expected.unscanned);
  assert.equal(items.mustFix.totalItems, expected.issues);
  assert.equal(items.mustFix.rules[0].pagesAffected.length, expected.issues);
  assert.ok(items.mustFix.rules[0].pagesAffected.every(saved => saved.items.length === 1));
  assert.ok(
    items.mustFix.rules[0].pagesAffected.every(
      saved => saved.url !== expected.cleanUrl && saved.url !== expected.failedUrl,
    ),
  );
  assert.equal(items.passed, undefined);
  const html = await fs.readFile(generated.htmlPath, 'utf8');
  assert.equal(decode(html, 'scanItemsRaw').passed.totalItems, expected.passed);
  assert.equal(decode(html, 'scanDataRaw').storagePath, outputDirectory);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter(([, attributes]) => !/type=["']text\/plain["']/i.test(attributes))
    .map(([, , source]) => source);
  assert.doesNotThrow(() => new Script(scripts.join('\n;\n')));
  const csv = await fs.readFile(generated.csvPath, 'utf8');
  assert.equal(csv.trim().split('\n').length, 1 + expected.issues + expected.unscanned);
  const files = await fs.readdir(outputDirectory);
  assert.ok(!files.includes('tmp-items'));
  assert.ok(!files.includes('summary.html'));
  assert.ok(!files.includes('datasets'));
});

test(
  '1,005-page input produces cumulative JSON/CSV and multiple embedded HTML chunks',
  { timeout: 60_000 },
  async t => {
    const { outputDirectory } = await fixture(t);
    const { results, expected } = createReportResults({
      pageCount: 1005,
      largeHtml: true,
      omitPassed: true,
    });
    const generated = await generateReports({
      results,
      outputDirectory,
      preferredBrowser: 'chromium',
    });
    const html = await fs.readFile(generated.htmlPath, 'utf8');
    assert.match(html, /id="scanItemsRaw2"/);
    const data = decode(html, 'scanDataRaw');
    const embeddedItems = decode(html, 'scanItemsRaw');
    assert.equal(data.totalPagesScanned, 1004);
    assert.equal(data.totalPagesNotScanned, 2);
    assert.equal(data.totalItems, expected.issues + expected.passed);
    assert.equal(embeddedItems.mustFix.totalItems, expected.issues);
    assert.equal(embeddedItems.passed.totalItems, expected.passed);
    assert.equal(generated.mergeMetadata.passedCountsComplete, true);
    assert.equal(generated.mergeMetadata.passedDetailsComplete, false);
    const items = JSON.parse(await fs.readFile(generated.scanItemsPath, 'utf8'));
    assert.equal(items.mustFix.rules[0].pagesAffected.length, expected.issues);
    const csv = await fs.readFile(generated.csvPath, 'utf8');
    assert.equal(csv.trim().split('\n').length, 1 + expected.issues + expected.unscanned);
    assert.equal((await fs.readdir(outputDirectory)).includes('tmp-items'), false);
  },
);

test('JSON retention can be disabled after embedded report data is written', async t => {
  const { outputDirectory } = await fixture(t);
  const generated = await generateReports({
    results: createReportResults().results,
    outputDirectory,
    preferredBrowser: 'chromium',
    generateJsonFiles: false,
  });
  assert.equal(generated.scanDataPath, undefined);
  assert.equal(generated.scanItemsPath, undefined);
  assert.ok(!(await fs.readdir(outputDirectory)).some(file => /\.json(?:\.gz\.b64)?$/.test(file)));
  assert.equal(
    decode(await fs.readFile(generated.htmlPath, 'utf8'), 'scanDataRaw').totalPagesScanned,
    4,
  );
});

test('an existing output folder and unavailable passed counts are rejected before writing', async t => {
  const { root, outputDirectory } = await fixture(t);
  await fs.mkdir(outputDirectory);
  await fs.writeFile(path.join(outputDirectory, 'keep.txt'), 'unchanged');
  await assert.rejects(
    generateReports({ results: createReportResults().results, outputDirectory }),
    { code: 'EEXIST' },
  );
  await assert.rejects(
    generateHtmlPreview({ result: createReportResults().results[0], outputDirectory }),
    { code: 'EEXIST' },
  );
  assert.equal(await fs.readFile(path.join(outputDirectory, 'keep.txt'), 'utf8'), 'unchanged');
  const { results } = createReportResults({ omitPassed: true });
  for (const pair of results) delete pair.scanData.scanPagesDetail;
  const unavailable = path.join(root, 'unavailable');
  await assert.rejects(
    generateReports({ results, outputDirectory: unavailable }),
    /passed counts are unavailable/,
  );
  assert.equal(await fs.stat(unavailable).catch(() => undefined), undefined);
});

test('PDF failures remove the fresh report directory', async t => {
  const { outputDirectory } = await fixture(t, true);
  await assert.rejects(
    generateReports({
      results: createReportResults().results,
      outputDirectory,
      preferredBrowser: 'chromium',
    }),
    /non-empty summary.pdf/,
  );
  assert.equal(await fs.stat(outputDirectory).catch(() => null), null);
});

test('a report cleanup failure removes partial output and allows the same output path on retry', async t => {
  const { root, outputDirectory } = await fixture(t);
  const input = createReportResults().results;
  const originalInput = JSON.stringify(input);
  const sourceFile = path.join(root, 'source.json');
  await fs.writeFile(sourceFile, originalInput);
  const cleanup = t.mock.method(ItemsStore.prototype, 'cleanup', async () => {
    throw new Error('Intentional items cleanup failure');
  });

  await assert.rejects(generateReports({ results: input, outputDirectory }), /Intentional items cleanup failure/);
  assert.equal(await fs.stat(outputDirectory).catch(() => null), null);
  assert.equal(await fs.readFile(sourceFile, 'utf8'), originalInput);
  assert.equal(JSON.stringify(input), originalInput);

  cleanup.mock.restore();
  const generated = await generateReports({ results: input, outputDirectory });
  assert.ok((await fs.stat(generated.htmlPath)).size > 0);
  assert.ok((await fs.stat(generated.pdfPath)).size > 0);
});

test('HTML preview setup failures remove the fresh output directory', async t => {
  const { outputDirectory } = await fixture(t);
  const mkdtemp = t.mock.method(fs, 'mkdtemp', async () => {
    throw new Error('Intentional preview setup failure');
  });
  const result = createReportResults().results[0];
  await assert.rejects(generateHtmlPreview({ result, outputDirectory }), /Intentional preview setup failure/);
  assert.equal(await fs.stat(outputDirectory).catch(() => null), null);

  mkdtemp.mock.restore();
  await generateHtmlPreview({ result, outputDirectory });
  assert.deepEqual(await fs.readdir(outputDirectory), ['report.html']);
});

test('HTML preview render failures remove partial output and allow retry', async t => {
  const { root, outputDirectory } = await fixture(t);
  const result = createReportResults().results[0];
  const originalInput = JSON.stringify(result);
  const sourceFile = path.join(root, 'source.json');
  await fs.writeFile(sourceFile, originalInput);
  const compile = t.mock.method(ejs, 'compile', () => {
    throw new Error('Intentional preview render failure');
  });

  await assert.rejects(generateHtmlPreview({ result, outputDirectory }), /Intentional preview render failure/);
  assert.equal(await fs.stat(outputDirectory).catch(() => null), null);
  assert.equal(await fs.readFile(sourceFile, 'utf8'), originalInput);
  assert.equal(JSON.stringify(result), originalInput);

  compile.mock.restore();
  await generateHtmlPreview({ result, outputDirectory });
  assert.deepEqual(await fs.readdir(outputDirectory), ['report.html']);
});
