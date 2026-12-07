// Manual verification: synthetic scan findings, real report rendering and Chrome PDF.
// This checks reports, not a 1,005-page axe crawl. Excluded from npm test.
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { createReportResults } from './fixtures/reportResults.mjs';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.PROXY_API_BASE_URL = '';
const execFileAsync = promisify(execFile);
const runner = fileURLToPath(new URL('../dist/runGenerateReports.js', import.meta.url));
const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
const browser =
  process.env.OOBEE_REPORT_TEST_BROWSER || (process.platform === 'linux' ? 'chromium' : 'chrome');

test(
  'report command renders a 1,005-page merged report and matching PDF/CSV/JSON with real Chrome',
  { timeout: 180_000 },
  async t => {
    const directory = process.env.OOBEE_REPORT_TEST_DIR
      ? path.resolve(process.env.OOBEE_REPORT_TEST_DIR)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-report-browser-'));
    if (process.env.OOBEE_REPORT_TEST_DIR) {
      await fs.mkdir(path.dirname(directory), { recursive: true });
      await fs.mkdir(directory);
    }
    console.log(`[reports] Artifacts: ${directory}`);
    const { results, expected } = createReportResults({
      pageCount: 1005,
      largeHtml: true,
      omitPassed: true,
    });
    const input = path.join(directory, 'results.json');
    await fs.writeFile(input, JSON.stringify(results));
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        '--use-system-ca',
        runner,
        input,
        '--output-dir',
        path.join(directory, 'report'),
        '--browser',
        browser,
      ],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
    await fs.writeFile(path.join(directory, 'command.log'), stdout + stderr);
    const event = stdout.split('\n').find(line => line.startsWith('{"event":"reports.generated"'));
    assert.ok(event, stdout);
    const generated = JSON.parse(event);
    const data = JSON.parse(await fs.readFile(generated.scanDataPath, 'utf8'));
    const items = JSON.parse(await fs.readFile(generated.scanItemsPath, 'utf8'));
    assert.equal(data.totalPagesScanned, expected.scanned);
    assert.equal(items.mustFix.totalItems, expected.issues);
    const pdfBytes = await fs.readFile(generated.pdfPath);
    assert.equal(pdfBytes.subarray(0, 5).toString(), '%PDF-');
    const document = await getDocument({ data: new Uint8Array(pdfBytes), useSystemFonts: true })
      .promise;
    try {
      let text = '';
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number);
        text += (await page.getTextContent()).items.map(item => item.str ?? '').join(' ');
      }
      assert.match(text, /1,?004/, 'PDF must contain the cumulative scanned-page count');
    } finally {
      await document.destroy();
    }
    const browserInstance = await chromium.launch({
      headless: true,
      ...(browser !== 'chromium' && { channel: browser }),
    });
    t.after(() => browserInstance.close());
    const page = await browserInstance.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**', route => route.abort());
    await page.goto(pathToFileURL(generated.htmlPath).href, { waitUntil: 'load' });
    await page.waitForFunction(
      () =>
        typeof scanData !== 'undefined' &&
        scanData &&
        typeof scanItems !== 'undefined' &&
        scanItems,
      undefined,
      { timeout: 60_000 },
    );
    const embedded = await page.evaluate(() => ({
      scanned: scanData.totalPagesScanned,
      issues: scanItems.mustFix.totalItems,
      passed: scanItems.passed.totalItems,
      chunks: document.querySelectorAll('[id^="scanItemsRaw"]').length,
    }));
    assert.equal(embedded.scanned, expected.scanned);
    assert.equal(embedded.issues, expected.issues);
    assert.equal(embedded.passed, expected.passed);
    assert.ok(embedded.chunks > 1);
    assert.deepEqual(errors, []);
    const csv = await fs.readFile(generated.csvPath, 'utf8');
    assert.equal(csv.trim().split('\n').length, 1 + expected.issues + expected.unscanned);
    await fs.writeFile(
      path.join(directory, 'inspection.json'),
      JSON.stringify({ generated, expected, embedded, pdfBytes: pdfBytes.length }, null, 2),
    );
  },
);
