// Report regression coverage without a browser installation. The EJS, CSV,
// JSON, compression and ZIP writers are real; only PDF browser calls are mocked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Script } from 'node:vm';
import { chromium, webkit } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-report-artifacts-'));
process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR = path.join(root, 'crawlee');
after(() => fs.rm(root, { recursive: true, force: true }));

const { default: generateArtifacts } = await import('../dist/mergeAxeResults.js');
const { default: constants, ScannerTypes } = await import('../dist/constants/constants.js');
const { filterAxeResults } = await import('../dist/crawlers/commonCrawlerFunc.js');
const { mergeScanResults } = await import('../dist/mergeAxeResults/mergeScanResults.js');
const { generateReports } = await import('../dist/mergeAxeResults/generateReports.js');

function decodePayload(html, id) {
  const match = html.match(new RegExp(`<script type="text/plain" id="${id}">([^<]*)</script>`));
  assert.ok(match, `Missing embedded ${id}`);
  return JSON.parse(gunzipSync(Buffer.from(match[1], 'base64')).toString('utf8'));
}

for (const [scanType, generateJsonFiles] of [
  [ScannerTypes.WEBSITE, true],
  [ScannerTypes.CUSTOM, true],
  [ScannerTypes.WEBSITE, false],
]) {
  test(`${scanType} reports preserve findings; retain JSON=${generateJsonFiles}`, async t => {
    const directory = await fs.mkdtemp(path.join(root, 'report-'));
    const previous = {
      exportDirectory: constants.exportDirectory,
      cliZipFileName: constants.cliZipFileName,
    };
    constants.exportDirectory = directory;
    constants.cliZipFileName = 'results.zip';
    t.after(() => Object.assign(constants, previous));

    let pdfCalls = 0;
    let browserCloses = 0;
    const launch = async () => ({
      newContext: async () => ({
        newPage: async () => ({
          goto: async url => {
            assert.match(await fs.readFile(fileURLToPath(url), 'utf8'), /<html/i);
          },
          emulateMedia: async options => assert.equal(options.media, 'print'),
          pdf: async options => {
            pdfCalls++;
            assert.equal(options.format, 'A4');
            await fs.writeFile(options.path, 'PDF browser placeholder');
          },
          close: async () => {},
        }),
        close: async () => {},
      }),
      close: async () => {
        browserCloses++;
      },
    });
    t.mock.method(chromium, 'launch', launch);
    t.mock.method(webkit, 'launch', launch);

    const isCustom = scanType === ScannerTypes.CUSTOM;
    const pages = [1, 2].map(number => ({
      url: `https://example.test/page-${isCustom ? 1 : number}`,
      actualUrl: `https://example.test/page-${isCustom ? 1 : number}`,
      pageTitle: `Report page ${number}`,
      ...(isCustom && { pageIndex: number }),
    }));
    const notScanned = [
      {
        url: 'https://example.test/blocked',
        actualUrl: 'https://example.test/blocked',
        pageTitle: 'Blocked',
        httpStatusCode: 403,
      },
    ];
    const dataset = path.join(directory, 'datasets', 'crawlee');
    await fs.mkdir(dataset, { recursive: true });
    for (const [index, page] of pages.entries()) {
      const node = {
        html: '<img src="test.png">',
        target: ['img'],
        impact: 'serious',
        failureSummary: 'Add alternative text',
      };
      const result = filterAxeResults(
        {
          url: page.url,
          violations: [
            {
              id: 'image-alt',
              help: 'Alternative text',
              helpUrl: 'https://example.test/help',
              tags: ['wcag2a', 'wcag111'],
              nodes: [node],
            },
          ],
          incomplete: [],
          passes: [
            {
              id: 'html-has-lang',
              help: 'Language',
              helpUrl: 'https://example.test/lang',
              tags: ['wcag2a', 'wcag311'],
              nodes: [{ html: '<html lang="en">', target: ['html'] }],
            },
          ],
        },
        page.pageTitle,
      );
      await fs.writeFile(
        path.join(dataset, `${index + 1}.json`),
        JSON.stringify({ ...result, ...page }),
      );
    }

    const ruleIds = await generateArtifacts(
      'report-fixture',
      pages[0].url,
      scanType,
      'Desktop',
      pages,
      notScanned,
      'Report fixture',
      { viewport: { width: 1280, height: 720 } },
      {
        startTime: new Date('2026-01-01T00:00:00Z'),
        endTime: new Date('2026-01-01T00:01:00Z'),
        deviceChosen: 'Desktop',
        isIncludeScreenshots: false,
        isAllowSubdomains: 'same-domain',
        isEnableCustomChecks: ['default'],
        isEnableWcagAaa: [],
        isSlowScanMode: 0,
        isAdhereRobots: false,
      },
      undefined,
      generateJsonFiles,
      'chromium',
    );

    assert.equal(ruleIds.mustFix['image-alt'].occurrences, 2);
    assert.equal(pdfCalls, 1);
    assert.equal(browserCloses, 1);
    const html = await fs.readFile(path.join(directory, 'report.html'), 'utf8');
    const embeddedData = decodePayload(html, 'scanDataRaw');
    const embeddedItems = decodePayload(html, 'scanItemsRaw1');
    assert.equal(embeddedData.totalPagesScanned, 2);
    assert.equal(embeddedData.totalPagesNotScanned, 1);
    assert.equal(embeddedData.totalItems, 4);
    assert.equal(embeddedItems.mustFix.totalItems, 2);
    assert.equal(embeddedItems.passed.totalItems, 2);
    assert.equal(
      embeddedItems.mustFix.rules[0].htmlGroups['<img src="test.png">\u0000img'].pageUrls.length,
      isCustom ? 1 : 2,
    );

    // All inline scripts share one scope in the browser.
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
      .filter(([, attributes]) => !/type=["']text\/plain["']/i.test(attributes))
      .map(([, , source]) => source);
    assert.doesNotThrow(() => new Script(scripts.join('\n;\n')));
    const csv = await fs.readFile(path.join(directory, 'report.csv'), 'utf8');
    assert.match(csv, /^"customFlowLabel","deviceChosen"/);
    assert.equal([...csv.matchAll(/"<img src=""test.png"">"/g)].length, 2);
    assert.equal(
      await fs.readFile(path.join(directory, 'sitemap.txt'), 'utf8'),
      pages.map(page => page.url).join('\n'),
    );
    assert.ok((await fs.stat(path.join(directory, 'scanDetails.csv'))).size > 0);
    assert.ok((await fs.stat(path.join(directory, 'results.zip'))).size > 0);
    const files = await fs.readdir(directory);
    assert.ok(!files.includes('tmp-items'));
    assert.ok(!files.includes('summary.html'));
    assert.ok(!files.some(file => /partial|scanItems-light/.test(file)));

    if (generateJsonFiles) {
      const items = JSON.parse(await fs.readFile(path.join(directory, 'scanItems.json'), 'utf8'));
      assert.equal(items.mustFix.rules[0].pagesAffected.length, 2);
      assert.ok(items.mustFix.rules[0].pagesAffected.every(page => page.items.length === 1));
      assert.equal(items.passed, undefined, 'Keep the existing omission of passed item details');
      if (!isCustom) {
        const scanData = JSON.parse(
          await fs.readFile(path.join(directory, 'scanData.json'), 'utf8'),
        );
        const merged = await mergeScanResults([{ scanData, scanItems: items }]);
        assert.equal(merged.scanData.totalItems, 4);
        assert.equal(merged.scanItems.passed.totalItems, 2);
        assert.equal(merged.scanData.mergeMetadata.passedCountsComplete, true);
        assert.equal(merged.scanData.mergeMetadata.passedDetailsComplete, false);
        const regenerated = await generateReports({
          results: [{ scanData, scanItems: items }],
          outputDirectory: path.join(directory, 'regenerated'),
          preferredBrowser: 'chromium',
        });
        const regeneratedData = JSON.parse(await fs.readFile(regenerated.scanDataPath, 'utf8'));
        assert.equal(regeneratedData.totalPagesScanned, scanData.totalPagesScanned);
        assert.equal(regeneratedData.totalItems, scanData.totalItems);
      }
      if (isCustom)
        assert.deepEqual(
          items.mustFix.rules[0].pagesAffected.map(page => page.pageIndex),
          ['1', '2'],
        );
    } else {
      assert.ok(!files.some(file => /\.json(?:\.gz\.b64)?$/.test(file)));
    }
  });
}
