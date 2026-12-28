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

for (const [scanType, generateJsonFiles, trackProgress = false, resumeBoth = false] of [
  [ScannerTypes.WEBSITE, true],
  [ScannerTypes.CUSTOM, true],
  [ScannerTypes.WEBSITE, false],
  [ScannerTypes.WEBSITE, true, true],
  [ScannerTypes.WEBSITE, false, true],
  [ScannerTypes.WEBSITE, true, true, true],
]) {
  test(`${scanType} reports preserve findings; retain JSON=${generateJsonFiles}; tracked=${trackProgress}; resume both URLs=${resumeBoth}`, async t => {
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
    let clock = 0;
    if (progress) {
      t.mock.method(performance, 'now', () => clock);
      progress.startScanTimer();
    } else await fs.mkdir(dataset, { recursive: true });
    const includeReview = trackProgress && generateJsonFiles;
    const expectedItems = 4 + (trackProgress ? 2 : 0) + (includeReview ? 2 : 0);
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
            ...(trackProgress ? [{
              id: 'color-contrast-enhanced',
              help: 'Enhanced contrast',
              helpUrl: 'https://example.test/enhanced-contrast',
              tags: ['wcag2aaa', 'wcag146', 'wcag146'],
              nodes: [{ ...node, html: '<p>Low contrast</p>', target: ['p'] }],
            }] : []),
          ],
          incomplete: includeReview ? [
            {
              id: 'color-contrast',
              help: 'Check contrast',
              helpUrl: 'https://example.test/contrast',
              tags: ['wcag2aa', 'wcag143', 'wcag143', ...(index === 1 ? ['wcag311'] : [])],
              nodes: [{ ...node, html: '<span>Check</span>', target: ['span'] }],
            },
          ] : [],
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
        if (index === (resumeBoth ? 0 : 1)) {
          progress.recordFailure(page.url, 503, 'Failure before recovery');
          clock = 25 * 60_000;
          progress.stopScanTimer();
          progress.close();
          progress = await CheckpointScanPageProgressTracker.open('report-fixture', working, path.dirname(working));
          progress.startScanTimer();
        }
        // A pass on page one must not hide a violation on page two, or vice versa.
        result.passed.rules['html-has-lang'].conformance.push('wcag311', index === 0 ? 'wcag2410' : 'wcag111');
        if (index === 1) result.mustFix.rules['image-alt'].conformance.push('wcag111', 'wcag2410');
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
    assert.doesNotMatch(html, /scanHistoryRaw/);
    const discoveries = trackProgress ? decodePayload(html, 'scanWcagDiscoveriesByAttemptRaw') : undefined;
    let history;
    assert.equal(embeddedData.activeScanDurationMs, trackProgress ? 25 * 60_000 : undefined);
    if (trackProgress) {
      const expected = progress.getScanAttemptHistory();
      const successes = expected.attempts.flatMap(attempt =>
        attempt.pageOutcomes.filter(page => page.status === 'scanned'),
      );
      assert.deepEqual(successes.map(page => page.url), pages.map(page => page.url));
      successes[0].wcagMustFix = ['wcag111'];
      successes[0].newWcagMustFix = ['wcag111'];
      successes[1].wcagMustFix = ['wcag111', 'wcag2410'];
      successes[1].newWcagMustFix = resumeBoth ? ['wcag111', 'wcag2410'] : ['wcag2410'];
      successes[0].wcagGoodToFix = ['wcag146'];
      successes[0].newWcagGoodToFix = ['wcag146'];
      successes[1].wcagGoodToFix = ['wcag146'];
      successes[1].newWcagGoodToFix = resumeBoth ? ['wcag146'] : [];
      successes[0].wcagPassedChecks = ['wcag2410', 'wcag311'];
      successes[0].newWcagPassedChecks = ['wcag2410', 'wcag311'];
      successes[1].wcagPassedChecks = ['wcag111', 'wcag311'];
      successes[1].newWcagPassedChecks = resumeBoth ? ['wcag111', 'wcag311'] : ['wcag111'];
      successes[0].wcagNeedsReview = includeReview ? ['wcag143'] : [];
      successes[0].newWcagNeedsReview = includeReview ? ['wcag143'] : [];
      successes[1].wcagNeedsReview = includeReview ? ['wcag143', 'wcag311'] : [];
      successes[1].newWcagNeedsReview = includeReview ? (resumeBoth ? ['wcag143', 'wcag311'] : ['wcag311']) : [];
      // AAA criteria remain in report-wide violations but do not reduce the A/AA score.
      assert.deepEqual(embeddedData.wcagViolations, ['wcag111', 'wcag146', 'wcag2410']);
      assert.equal(embeddedData.wcagPassPercentage.totalWcagViolationsAA, 2);
      history = { attempts: expected.attempts.map(({ attemptNumber, pageOutcomes }) =>
        ({ attemptNumber, pageOutcomes })) };
      const both = [0, 1];
      assert.deepEqual(discoveries.attempts, [
        resumeBoth ? { attemptNumber: 1 } : {
          attemptNumber: 1,
          newWcagMustFix: { wcag111: [0] },
          newWcagGoodToFix: { wcag146: [0] },
          ...(includeReview && { newWcagNeedsReview: { wcag143: [0] } }),
          newWcagPassedChecks: { wcag2410: [0], wcag311: [0] },
        },
        {
          attemptNumber: 2,
          newWcagMustFix: { ...(resumeBoth && { wcag111: both }), wcag2410: [1] },
          ...(resumeBoth && { newWcagGoodToFix: { wcag146: both } }),
          ...(includeReview && {
            newWcagNeedsReview: { ...(resumeBoth && { wcag143: both }), wcag311: [1] },
          }),
          newWcagPassedChecks: { wcag111: [1], ...(resumeBoth && { wcag2410: [0], wcag311: both }) },
        },
      ]);
      assert.equal(embeddedData.pagesScanned[discoveries.attempts[1].newWcagMustFix.wcag2410[0]].url, pages[1].url);
      const summaries = embeddedData.resumeScanHistory.attempts;
      assert.ok(summaries.every(attempt => !('pageOutcomes' in attempt)));
      const total = embeddedData.wcagPassPercentage.totalWcagChecksAA;
      assert.deepEqual(summaries[0].wcagScore, resumeBoth ? null : { passed: total - 1, total });
      assert.deepEqual(summaries[1].wcagScore, { passed: total - 2, total });
      assert.deepEqual(summaries[1].newWcagMustFix, successes[1].newWcagMustFix);
      assert.deepEqual(summaries[1].newWcagGoodToFix, successes[1].newWcagGoodToFix);
      assert.deepEqual(summaries[1].newWcagNeedsReview, successes[1].newWcagNeedsReview);
      assert.deepEqual(summaries[1].newWcagPassedChecks,
        resumeBoth ? ['wcag111', 'wcag2410', 'wcag311'] : ['wcag111']);
      const loader = html.match(/<script>\s*(let scanHistoryPromise;[\s\S]*?)<\/script>/)[1];
      let decodes = 0;
      const context = {
        window: {},
        document: { getElementById: id => ({ textContent: id }) },
        decodeUnzipParse: async id => { decodes++; return decodePayload(html, id); },
      };
      new Script(loader).runInNewContext(context);
      assert.equal(decodes, 0);
      assert.deepEqual(await context.window.loadScanHistory(), discoveries);
      await context.window.loadScanHistory();
      assert.equal(decodes, 1);
      assert.equal(embeddedData.resumeScanHistory.attempts[0].activeDurationMs, 25 * 60_000);
      assert.equal(embeddedData.resumeScanHistory.attempts[1].pages.scanned, 2);
      assert.equal(embeddedItems.resumeScanHistory, undefined, 'Attempt history belongs to scanData, not accessibility findings');
    } else {
      assert.equal('resumeScanHistory' in embeddedData, false, 'Untracked reports do not include resume history');
      assert.doesNotMatch(html, /scanWcagDiscoveriesByAttemptRaw|loadScanHistory/);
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
    assert.equal(embeddedData.totalItems, expectedItems);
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
      assert.equal(!!archive.file('scanHistory.json'), generateJsonFiles);
      assert.equal(!!archive.file('scanHistory.json.gz.b64'), generateJsonFiles);
      assert.equal(!!archive.file('scanWcagDiscoveriesByAttempt.json'), generateJsonFiles);
      assert.equal(!!archive.file('scanWcagDiscoveriesByAttempt.json.gz.b64'), generateJsonFiles);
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
    assert.equal(files.includes('scanHistory.json'), trackProgress && generateJsonFiles);
    assert.equal(files.includes('scanHistory.json.gz.b64'), trackProgress && generateJsonFiles);
    assert.equal(files.includes('scanWcagDiscoveriesByAttempt.json'), trackProgress && generateJsonFiles);
    assert.equal(files.includes('scanWcagDiscoveriesByAttempt.json.gz.b64'), trackProgress && generateJsonFiles);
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
        assert.deepEqual(scanData.resumeScanHistory, embeddedData.resumeScanHistory);
        if (trackProgress) {
          assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'scanHistory.json'), 'utf8')), history);
          assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'scanWcagDiscoveriesByAttempt.json'), 'utf8')), discoveries);
          const combined = await mergeScanResults([scanData, scanData].map(data =>
            ({ scanData: data, scanItems: items, scanHistory: history })));
          assert.equal(combined.scanData.resumeScanHistory, undefined);
          assert.equal(combined.scanHistory, undefined);
        }
        const merged = await mergeScanResults([{ scanData, scanItems: items }]);
        assert.equal(merged.scanData.totalItems, expectedItems);
        assert.equal(merged.scanItems.passed.totalItems, 2);
        assert.equal(merged.scanData.mergeMetadata.passedCountsComplete, true);
        assert.equal(merged.scanData.mergeMetadata.passedDetailsComplete, false);
        const regenerated = await generateReports({
          results: [{ scanData, scanItems: items, scanHistory: history }],
          outputDirectory: path.join(directory, 'regenerated'),
          preferredBrowser: 'chromium',
        });
        const regeneratedData = JSON.parse(await fs.readFile(regenerated.scanDataPath, 'utf8'));
        if (trackProgress) {
          assert.deepEqual(JSON.parse(await fs.readFile(regenerated.scanHistoryPath, 'utf8')), history);
          assert.deepEqual(JSON.parse(await fs.readFile(regenerated.scanWcagDiscoveriesByAttemptPath, 'utf8')), discoveries);
          assert.deepEqual(regeneratedData.resumeScanHistory, scanData.resumeScanHistory);
        }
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
