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
import { performance } from 'node:perf_hooks';
import { chromium, webkit } from 'playwright';
import JSZip from 'jszip';
import { issueScreenshot, issueScreenshotPath, writeIssueScreenshot } from './fixtures/issueScreenshot.mjs';
import { writePageCapture } from './fixtures/pageCapture.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-report-artifacts-'));
process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR = path.join(root, 'crawlee');
after(() => fs.rm(root, { recursive: true, force: true }));

const { default: generateArtifacts } = await import('../dist/mergeAxeResults.js');
const { default: constants, ScannerTypes } = await import('../dist/constants/constants.js');
const { filterAxeResults } = await import('../dist/crawlers/commonCrawlerFunc.js');
const { mergeScanResults } = await import('../dist/mergeAxeResults/mergeScanResults.js');
const { generateReports } = await import('../dist/mergeAxeResults/generateReports.js');
const { CheckpointScanPageProgressTracker } = await import('../dist/resume/checkpointScanPageProgressTracker.js');
const { consoleLogger } = await import('../dist/logs.js');
const { formatScanDuration } = await import('../dist/utils.js');

test('scan durations use readable units and round across minute and hour boundaries', () => {
  for (const [milliseconds, expected] of [
    [0, '0 seconds'],
    [100, '0.1 seconds'],
    [1000, '1 second'],
    [59500, '59.5 seconds'],
    [59950, '1 minute'],
    [60000, '1 minute'],
    [61000, '1 minute 1 second'],
    [1500000, '25 minutes'],
    [3599950, '1 hour'],
    [3661000, '1 hour 1 minute 1 second'],
    [11789500, '3 hours 16 minutes 29.5 seconds'],
    [90000000, '25 hours'],
  ]) {
    assert.equal(formatScanDuration(milliseconds), expected);
  }
});

function decodePayload(html, id) {
  const match = html.match(new RegExp(`<script type="text/plain" id="${id}">([^<]*)</script>`));
  assert.ok(match, `Missing embedded ${id}`);
  return JSON.parse(gunzipSync(Buffer.from(match[1], 'base64')).toString('utf8'));
}

for (const [scanType, generateJsonFiles, trackProgress = false] of [
  [ScannerTypes.WEBSITE, true],
  [ScannerTypes.CUSTOM, true],
  [ScannerTypes.WEBSITE, false],
  [ScannerTypes.WEBSITE, true, true],
  [ScannerTypes.WEBSITE, false, true],
]) {
  test(`${scanType} reports preserve findings; retain JSON=${generateJsonFiles}; tracked=${trackProgress}`, async t => {
    const directory = await fs.mkdtemp(path.join(root, 'report-'));
    const messages = [];
    t.mock.method(consoleLogger, 'info', message => { messages.push(message); return consoleLogger; });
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
            const summary = await fs.readFile(fileURLToPath(url), 'utf8');
            assert.match(summary, /<html/i);
            assert.doesNotMatch(summary, /Total active scan time/);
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
    const working = path.join(directory, 'checkpoints', 'temporary-scan-state');
    let progress = trackProgress
      ? await CheckpointScanPageProgressTracker.open('report-fixture', working, path.dirname(working))
      : undefined;
    t.after(() => progress?.close());
    if (!trackProgress) await fs.mkdir(dataset, { recursive: true });
    for (const [index, page] of pages.entries()) {
      const node = {
        html: '<img src="test.png">',
        target: ['img'],
        impact: 'serious',
        failureSummary: 'Add alternative text',
        ...(trackProgress && { screenshotPath: await writeIssueScreenshot(path.dirname(working)) }),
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
      if (progress) {
        if (index === 1) progress.recordFailure(page.url, 503, 'Failure before recovery');
        const capture = await writePageCapture(working, page.actualUrl);
        const saved = await progress.saveFindings(page.url, page.actualUrl, 200, result, undefined, capture);
        progress.markScanned(saved);
      } else {
        await fs.writeFile(
          path.join(dataset, `${index + 1}.json`),
          JSON.stringify({ ...result, ...page }),
        );
      }
    }

    if (progress) {
      // Unreferenced findings and failed/pending URLs are not accepted results.
      await progress.saveFindings(
        'https://example.test/orphan',
        'https://example.test/orphan',
        200,
        {},
      );
      await writeIssueScreenshot(path.dirname(working), Buffer.concat([issueScreenshot, Buffer.from('unaccepted')]));
      progress.recordFailure(notScanned[0].url, 403, 'Forbidden');
      progress.recordFailure('https://example.test/earlier-failure', 529, 'Still unavailable',
        'https://example.test/failure-destination');
      progress.recordFailure('https://example.test/gone', 410, 'Gone');
      progress.recordExclusion('https://example.test/policy-excluded', 0, 'Excluded by supplied pattern');
      progress.discover('https://example.test/pending');
      progress.beginAttempt('https://example.test/interrupted');
      let clock = 0;
      t.mock.method(performance, 'now', () => clock);
      progress.startScanTimer();
      clock = 25 * 60_000;
      progress.stopScanTimer();
      progress.close();
      progress = await CheckpointScanPageProgressTracker.open('report-fixture', working, path.dirname(working));
      assert.equal(await fs.stat(dataset).catch(() => null), null, 'No report dataset is required');

      // A resumed crawler does not reload earlier failures/exclusions into memory.
      // Current-only exclusions must also remain visible.
      notScanned.push(
        { ...notScanned[0], httpStatusCode: 500, metadata: 'Outdated failure' },
        { ...pages[1], httpStatusCode: 503, metadata: 'Failure before recovery' },
        { url: 'https://example.test/current-exclusion', actualUrl: 'https://example.test/current-exclusion',
          pageTitle: '', httpStatusCode: 0, metadata: 'Blocked by robots.txt' },
      );
    }

    const generate = () =>
      generateArtifacts(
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
          isIncludeScreenshots: trackProgress,
          isAllowSubdomains: 'same-domain',
          isEnableCustomChecks: ['default'],
          isEnableWcagAaa: [],
          isSlowScanMode: 0,
          isAdhereRobots: false,
        },
        undefined,
        generateJsonFiles,
        'chromium',
        progress,
      );
    const ruleIds = await generate();

    assert.equal(ruleIds.mustFix['image-alt'].occurrences, 2);
    assert.equal(pdfCalls, 1);
    assert.equal(browserCloses, 1);
    const html = await fs.readFile(path.join(directory, 'report.html'), 'utf8');
    const embeddedData = decodePayload(html, 'scanDataRaw');
    const embeddedItems = decodePayload(html, 'scanItemsRaw1');
    assert.equal(embeddedData.activeScanDurationMs, trackProgress ? 25 * 60_000 : undefined);
    if (trackProgress) {
      assert.deepEqual(embeddedData.resumeScanHistory, progress.getScanAttemptHistory());
      assert.equal(embeddedData.resumeScanHistory.attempts[0].activeDurationMs, 25 * 60_000);
      assert.equal(embeddedData.resumeScanHistory.attempts[0].pages.scanned, 2);
      assert.equal(embeddedItems.resumeScanHistory, undefined, 'Attempt history belongs to scanData, not accessibility findings');
    } else {
      assert.equal('resumeScanHistory' in embeddedData, false, 'Untracked reports do not include resume history');
    }
    assert.doesNotMatch(html, /Total active scan time/);
    if (trackProgress) {
      assert.ok(messages.includes('Total active scan time: 25 minutes'));
    } else {
      assert.ok(messages.includes('Elapsed Time: 60s'));
      assert.ok(!messages.some(message => message.startsWith('Total active scan time:')));
    }
    assert.equal(embeddedData.totalPagesScanned, 2);
    assert.equal(embeddedData.totalPagesNotScanned, trackProgress ? 5 : 1);
    if (trackProgress) {
      const notScannedByUrl = new Map(embeddedData.pagesNotScanned.map(page => [page.url, page]));
      assert.equal(notScannedByUrl.size, 5, 'One final outcome per requested URL');
      for (const page of progress.getPages().filter(page => ['failed', 'excluded'].includes(page.status))) {
        const reported = notScannedByUrl.get(page.url);
        assert.ok(reported, `Missing retained outcome for ${page.url}`);
        assert.equal(reported.httpStatusCode, page.http_status);
        assert.equal(reported.metadata, page.reason);
        assert.equal(reported.actualUrl, page.actual_url);
      }
      for (const url of [pages[1].url, 'https://example.test/pending', 'https://example.test/interrupted']) {
        assert.equal(notScannedByUrl.has(url), false, 'Recovered successes and unfinished work are not failures');
      }
      assert.ok(notScannedByUrl.has('https://example.test/current-exclusion'));
      assert.deepEqual(embeddedData.scanPagesDetail.pagesNotScanned, embeddedData.pagesNotScanned);
      assert.equal(embeddedData.scanPagesDetail.pagesNotScannedCount, 5);
    }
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
    if (trackProgress) {
      for (const reason of ['Forbidden', 'Still unavailable', 'Gone', 'Excluded by supplied pattern', 'Blocked by robots.txt']) {
        assert.ok(csv.includes(reason), `CSV must retain ${reason}`);
      }
      assert.doesNotMatch(csv, /Outdated failure|Failure before recovery/);
    }
    assert.equal(
      await fs.readFile(path.join(directory, 'sitemap.txt'), 'utf8'),
      pages.map(page => page.url).join('\n'),
    );
    assert.ok((await fs.stat(path.join(directory, 'scanDetails.csv'))).size > 0);
    assert.ok((await fs.stat(path.join(directory, 'results.zip'))).size > 0);
    if (progress) {
      const archive = await JSZip.loadAsync(await fs.readFile(path.join(directory, 'results.zip')));
      assert.ok(!Object.keys(archive.files).some(file => file.includes('/findings/')));
      assert.deepEqual(Object.keys(archive.files).filter(file => /^checkpoints\/elemScreenshots\/html\/.*\.jpeg$/.test(file)), [`checkpoints/${issueScreenshotPath}`]);
      assert.deepEqual(await fs.readFile(path.join(directory, 'checkpoints', issueScreenshotPath)), issueScreenshot);
      assert.deepEqual(await archive.file(`checkpoints/${issueScreenshotPath}`).async('nodebuffer'), issueScreenshot);
      const captures = JSON.parse(await fs.readFile(path.join(directory, 'checkpoints/pageDOMs/domManifest.json'), 'utf8'));
      assert.deepEqual(captures.pages.map(page => page.url), progress.getPages().filter(page => page.status === 'scanned').map(page => page.actual_url));
      for (const capture of captures.pages) {
        for (const [field, file] of Object.entries(capture).filter(([field]) => /Dom$|Screenshot$|ComputedStyles$/.test(field))) {
          assert.ok((await fs.stat(path.join(directory, file))).size > 0, field);
          assert.deepEqual(await archive.file(file).async('nodebuffer'), await fs.readFile(path.join(directory, file)));
        }
      }
      assert.equal(embeddedItems.mustFix.rules[0].htmlGroups['<img src="test.png">\u0000img'].screenshotPath,
        `checkpoints/${issueScreenshotPath}`);
      assert.ok(
        !Object.keys(archive.files).some(file => /progress\.sqlite|crawlee-queues\.json|scan-config\.json|checkpoint\.json|findings\//.test(file)),
        'Report ZIP must not contain the retained checkpoint store',
      );
    }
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

    if (progress) {
      const saved = progress.getPages().filter(page => page.status === 'scanned');
      for (const page of saved) {
        assert.equal(
          (await progress.readFindings(page)).pageTitle,
          pages.find(item => item.url === page.url).pageTitle,
        );
      }
      // A missing accepted file must stop reports, rather than silently omit a page.
      await fs.unlink(path.join(path.dirname(working), saved[1].findings_file));
      await assert.rejects(generate(), /ENOENT/);
      assert.equal(await fs.readFile(path.join(directory, 'report.html'), 'utf8'), html);
      assert.equal(await fs.stat(path.join(directory, 'tmp-items')).catch(() => null), null);
    }
  });
}
