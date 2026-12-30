/* eslint-disable no-console */
import fs from 'fs-extra';
import path from 'path';
import ejs from 'ejs';
import { fileURLToPath } from 'url';
import constants, { BrowserTypes } from '../constants/constants.js';
import { getBrowserToRun, getPlaywrightLaunchOptions } from '../constants/common.js';
import { register, retryFunction } from '../utils.js';
import { consoleLogger } from '../logs.js';
import { convertItemsToReferences } from './itemReferences.js';
import { buildScanWcagDiscoveriesByAttempt } from './scanWcagDiscoveriesByAttempt.js';
import { writeJsonAndBase64Files, writeJsonFileAndCompressedJsonFile } from './jsonArtifacts.js';
import writeCsv from './writeCsv.js';
import writeScanDetailsCsv from './writeScanDetailsCsv.js';
import writeSitemap from './writeSitemap.js';
import type { AllIssues, ScanHistoryDetails } from './types.js';
import type { ItemsStore } from './itemsStore.js';
import { getBundle, getLanguage, t } from '../i18n/index.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const BUFFER_LIMIT = 100 * 1024 * 1024; // 100MB size

// Adds the template-side i18n helpers (`t`, `lang`, `uiBundle`) to the EJS render data.
const withI18n = (allIssues: AllIssues) => {
  const lang = allIssues.lang || getLanguage();
  return {
    ...allIssues,
    lang,
    t: (key: string, vars?: Record<string, string | number>) => t(`ui.${key}`, vars, lang),
    uiBundle: getBundle(lang).ui ?? {},
  };
};

const compileHtmlWithEJS = async (
  allIssues: AllIssues,
  storagePath: string,
  htmlFilename = 'report',
) => {
  const htmlFilePath = `${path.join(storagePath, htmlFilename)}.html`;
  const ejsString = fs.readFileSync(path.join(dirname, '../static/ejs/report.ejs'), 'utf-8');
  const template = ejs.compile(ejsString, {
    filename: path.join(dirname, '../static/ejs/report.ejs'),
  });

  const html = template({ ...withI18n(allIssues), storagePath: JSON.stringify(storagePath) });
  await fs.writeFile(htmlFilePath, html);

  let htmlContent = await fs.readFile(htmlFilePath, { encoding: 'utf8' });

  const headIndex = htmlContent.indexOf('</head>');
  const injectScript = `
  <script>
    // IMPORTANT! DO NOT REMOVE ME: Decode the encoded data

  </script>
  `;

  if (headIndex !== -1) {
    htmlContent = htmlContent.slice(0, headIndex) + injectScript + htmlContent.slice(headIndex);
  } else {
    htmlContent += injectScript;
  }

  await fs.writeFile(htmlFilePath, htmlContent);

  return htmlFilePath;
};

const splitHtmlAndCreateFiles = async (htmlFilePath, storagePath) => {
  try {
    const htmlContent = await fs.readFile(htmlFilePath, { encoding: 'utf8' });
    const splitMarker = '// IMPORTANT! DO NOT REMOVE ME: Decode the encoded data';
    const splitIndex = htmlContent.indexOf(splitMarker);

    if (splitIndex === -1) {
      throw new Error('Marker comment not found in the HTML file.');
    }

    const topContent = `${htmlContent.slice(0, splitIndex + splitMarker.length)}\n\n`;
    const bottomContent = htmlContent.slice(splitIndex + splitMarker.length);

    const topFilePath = path.join(storagePath, 'report-partial-top.htm.txt');
    const bottomFilePath = path.join(storagePath, 'report-partial-bottom.htm.txt');

    await fs.writeFile(topFilePath, topContent, { encoding: 'utf8' });
    await fs.writeFile(bottomFilePath, bottomContent, { encoding: 'utf8' });

    await fs.unlink(htmlFilePath);

    return { topFilePath, bottomFilePath };
  } catch (error) {
    console.error('Error splitting HTML and creating files:', error);
  }
};

const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB per chunk

const writeHTML = async (
  allIssues: AllIssues,
  storagePath: string,
  htmlFilename = 'report',
  scanDetailsFilePath: string,
  _scanItemsFilePath?: string,
  discoveriesBase64FilePath?: string,
): Promise<void> => {
  const htmlFilePath = await compileHtmlWithEJS(allIssues, storagePath, htmlFilename);
  const { topFilePath, bottomFilePath } = await splitHtmlAndCreateFiles(htmlFilePath, storagePath);
  const prefixData = fs.readFileSync(path.join(storagePath, 'report-partial-top.htm.txt'), 'utf-8');
  const suffixData = fs.readFileSync(
    path.join(storagePath, 'report-partial-bottom.htm.txt'),
    'utf-8',
  );

  // Create the lighter scanItems payload for embedding in the HTML report.
  const lightScanItemsPayload = convertItemsToReferences(allIssues);

  // Write the lighter items to a file and get the base64 path
  const {
    jsonFilePath: lightScanItemsPayloadJsonFilePath,
    base64FilePath: lightScanItemsPayloadBase64FilePath,
  } = await writeJsonFileAndCompressedJsonFile(
    lightScanItemsPayload,
    storagePath,
    'scanItems-light',
  );

  return new Promise<void>((resolve, reject) => {
    const scanDetailsReadStream = fs.createReadStream(scanDetailsFilePath, {
      encoding: 'utf8',
      highWaterMark: BUFFER_LIMIT,
    });

    const outputFilePath = `${storagePath}/${htmlFilename}.html`;
    const outputStream = fs.createWriteStream(outputFilePath, { flags: 'a' });

    const cleanupFiles = async () => {
      try {
        await Promise.all([
          fs.promises.unlink(topFilePath),
          fs.promises.unlink(bottomFilePath),
          fs.promises.unlink(lightScanItemsPayloadBase64FilePath),
          fs.promises.unlink(lightScanItemsPayloadJsonFilePath),
        ]);
      } catch (err) {
        console.error('Error cleaning up temporary files:', err);
      }
    };

    outputStream.write(prefixData);

    // For Proxied AI environments only. asgard-0010 (2026-10-09 re-scan):
    // JSON.stringify produces a correctly quoted/escaped JS string literal,
    // so a value containing `"` can no longer break out of the assignment
    // and inject script into the generated report.
    outputStream.write(`let proxyUrl = ${JSON.stringify(process.env.PROXY_API_BASE_URL || '')}\n`);

    // Initialize GenAI feature flag
    outputStream.write(`
  // Fetch GenAI feature flag from backend
  window.oobeeGenAiFeatureEnabled = false;
  if (proxyUrl !== "" && proxyUrl !== undefined && proxyUrl !== null) {
    (async () => {
      try {
        const featuresUrl = proxyUrl + '/api/ai/features';
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        let response;
        try {
          response = await fetch(featuresUrl, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            signal: controller.signal
          });
        } finally {
          clearTimeout(timeoutId);
        }
        if (response.ok) {
          const features = await response.json();
          window.oobeeGenAiFeatureEnabled = features.genai_ui_enabled || false;
          console.log('GenAI UI feature flag:', window.oobeeGenAiFeatureEnabled);
        } else {
          console.info('GenAI feature flag unavailable (HTTP ' + response.status + '); GenAI features disabled.');
        }
      } catch (error) {
        // Backend unreachable (offline, CORS, blocked): keep GenAI disabled without noisy errors.
        console.info('GenAI feature flag backend unreachable; GenAI features disabled.');
      }
    })();
  } else {
    console.warn('Skipping fetch GenAI feature as it is local report');
  }

  var scanData = null;
  var scanItems = null;
  \n`);

    outputStream.write('</script>\n<script type="text/plain" id="scanDataRaw">');
    scanDetailsReadStream.pipe(outputStream, { end: false });

    scanDetailsReadStream.on('end', async () => {
      outputStream.write('</script>\n<script>\n');
      outputStream.write(
        "var scanDataPromise = (async () => { console.log('Loading scanData...'); scanData = await decodeUnzipParse(document.getElementById('scanDataRaw').textContent); console.log('[report] scanData loaded'); })();\n",
      );
      outputStream.write('</script>\n');

      try {
        if (discoveriesBase64FilePath) {
          outputStream.write('<script type="text/plain" id="scanWcagDiscoveriesByAttemptRaw">');
          for await (const chunk of fs.createReadStream(discoveriesBase64FilePath)) {
            if (!outputStream.write(chunk)) {
              await new Promise<void>(resolve => outputStream.once('drain', resolve));
            }
          }
          outputStream.write(`</script>
<script>
let scanHistoryPromise;
window.loadScanHistory = function () {
  return scanHistoryPromise ??= decodeUnzipParse(document.getElementById('scanWcagDiscoveriesByAttemptRaw').textContent);
};
</script>
`);
        }

        // Write scanItems in 2MB chunks without loading the whole file into memory.
        let chunkIndex = 1;
        const scanItemsStream = fs.createReadStream(lightScanItemsPayloadBase64FilePath, {
          encoding: 'utf8',
          highWaterMark: CHUNK_SIZE,
        });

        for await (const chunk of scanItemsStream) {
          const ok = outputStream.write(
            `<script type="text/plain" id="scanItemsRaw${chunkIndex}">${chunk}</script>\n`,
          );
          if (!ok) {
            await new Promise<void>(resolve => outputStream.once('drain', resolve));
          }
          chunkIndex++;
        }

        outputStream.write('<script>\n');
        outputStream.write(`
var scanItemsPromise = (async () => {
  console.log('Loading scanItems...');
  const chunks = [];
  let i = 1;
  while (true) {
    const el = document.getElementById('scanItemsRaw' + i);
    if (!el) break;
    chunks.push(el.textContent);
    i++;
  }
  scanItems = await decodeUnzipParse(chunks);
  console.log('[report] scanItems loaded');
})();\n`);
        outputStream.write(suffixData);
        outputStream.end();
      } catch (err) {
        console.error('Error embedding report data:', err);
        outputStream.destroy(err as Error);
        reject(err);
      }
    });

    scanDetailsReadStream.on('error', err => {
      console.error('Read stream error:', err);
      outputStream.destroy(err);
      reject(err);
    });

    // Resolve only when output stream fully finishes — this is what makes
    // `await writeHTML(...)` wait before cleanUpJsonFiles runs
    outputStream.on('finish', async () => {
      consoleLogger.info('Content appended successfully.');
      await cleanupFiles();
      resolve();
    });

    outputStream.on('error', err => {
      consoleLogger.error('Error writing to output file:', err);
      reject(err);
    });
  });
};

const writeSummaryHTML = async (
  allIssues: AllIssues,
  storagePath: string,
  htmlFilename = 'summary',
) => {
  const ejsString = fs.readFileSync(path.join(dirname, '../static/ejs/summary.ejs'), 'utf-8');
  const template = ejs.compile(ejsString, {
    filename: path.join(dirname, '../static/ejs/summary.ejs'),
  });
  const html = template(withI18n(allIssues));
  fs.writeFileSync(`${storagePath}/${htmlFilename}.html`, html);
};

const cleanUpJsonFiles = async (filesToDelete: string[]) => {
  consoleLogger.info('Cleaning up JSON files...');
  filesToDelete.forEach(file => {
    fs.unlinkSync(file);
    consoleLogger.info(`Deleted ${file}`);
  });
};

const writeSummaryPdf = async (
  storagePath: string,
  pagesScanned: number,
  filename = 'summary',
  browser: string,
  _userDataDirectory: string,
) => {
  // Flush stale browser temp files before launching PDF browser (Docker only,
  // where TMPDIR is a per-scan subdirectory we control).
  if (process.env.TMPDIR && fs.existsSync('/.dockerenv')) {
    try {
      fs.emptyDirSync(process.env.TMPDIR);
    } catch {
      // Best-effort; locked files from prior browser sessions are non-fatal.
    }
  }

  const renderPdfWithBrowser = async (browserToUse: string) => {
    let browserInstance;
    let context;
    let page;

    try {
      const htmlFilePath = path.join(storagePath, `${filename}.html`);
      const fileDestinationPath = path.join(storagePath, `${filename}.pdf`);
      const htmlFileUrl = `file://${htmlFilePath}`;

      const launchOptions = getPlaywrightLaunchOptions(browserToUse);

      browserInstance = await constants.launcher.launch({
        ...launchOptions,
        headless: true,
      });

      register(browserInstance as unknown as { close: () => Promise<void> });

      context = await browserInstance.newContext();
      page = await context.newPage();

      await page.goto(htmlFileUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 120000,
      });

      await page.emulateMedia({ media: 'print' });

      await page.pdf({
        margin: { bottom: '32px' },
        path: fileDestinationPath,
        format: 'A4',
        displayHeaderFooter: true,
        footerTemplate: `
    <div style="margin-top:50px;color:#26241b;font-family:Open Sans;text-align: center;width: 100%;font-weight:400">
      <span style="color:#26241b;font-size: 14px;font-weight:400">Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
    </div>
  `,
      });

      fs.unlinkSync(htmlFilePath);
    } finally {
      try {
        await page?.close();
      } catch (err) {
        consoleLogger.info(`Error at page close writeSummaryPDF ${err}`);
      }
      try {
        await context?.close();
      } catch (err) {
        consoleLogger.info(`Error at context close writeSummaryPDF ${err}`);
      }
      try {
        await browserInstance?.close();
      } catch (err) {
        consoleLogger.info(`Error at browserInstance close writeSummaryPDF ${err}`);
      }
    }
  };

  const browserAttempts = [browser];

  // Runtime fallback: if Chrome launch fails on Windows, try Edge once for PDF generation.
  if (process.platform === 'win32' && browser === BrowserTypes.CHROME) {
    browserAttempts.push(BrowserTypes.EDGE);
  }

  for (let i = 0; i < browserAttempts.length; i++) {
    const currentBrowser = browserAttempts[i];
    try {
      await renderPdfWithBrowser(currentBrowser);
      if (i > 0) {
        consoleLogger.warn(
          `writeSummaryPDF succeeded with fallback browser '${currentBrowser}' after '${browser}' failed.`,
        );
      }
      return;
    } catch (err) {
      const isLastAttempt = i === browserAttempts.length - 1;
      consoleLogger.info(
        `Error at writeSummaryPDF using browser '${currentBrowser}': ${err instanceof Error ? err.stack : err}`,
      );
      if (isLastAttempt) {
        return;
      }
      const nextBrowser = browserAttempts[i + 1];
      consoleLogger.warn(
        `writeSummaryPDF failed using browser '${currentBrowser}', retrying with '${nextBrowser}'.`,
      );
    }
  }
};

export type ReportArtifactsOptions = {
  allIssues: AllIssues;
  scanHistory?: ScanHistoryDetails;
  storagePath: string;
  itemsStore: ItemsStore;
  randomToken: string;
  generateJsonFiles?: boolean;
  preferredBrowser?: string;
};

/**
 * Write report files from prepared summaries and disk-backed issue items.
 * The caller owns aggregation, HTML groups, screenshots, ItemsStore cleanup
 * and scan lifecycle operations (Crawlee cleanup, telemetry and ZIP packaging).
 */
export const writeReportArtifacts = async ({
  allIssues,
  scanHistory,
  storagePath,
  itemsStore,
  randomToken,
  generateJsonFiles = false,
  preferredBrowser,
}: ReportArtifactsOptions): Promise<void> => {
  const { pagesScanned } = allIssues;
  await writeCsv(allIssues, storagePath, itemsStore);
  await writeSitemap(pagesScanned, storagePath);
  const {
    scanDataJsonFilePath,
    scanDataBase64FilePath,
    scanItemsJsonFilePath,
    scanItemsBase64FilePath,
    scanItemsSummaryJsonFilePath,
    scanItemsSummaryBase64FilePath,
    scanIssuesSummaryJsonFilePath,
    scanIssuesSummaryBase64FilePath,
    scanPagesDetailJsonFilePath,
    scanPagesDetailBase64FilePath,
    scanPagesSummaryJsonFilePath,
    scanPagesSummaryBase64FilePath,
    scanDataJsonFileSize,
    scanItemsJsonFileSize,
  } = await writeJsonAndBase64Files(allIssues, storagePath, itemsStore);
  if (scanHistory && generateJsonFiles) {
    await writeJsonFileAndCompressedJsonFile(scanHistory, storagePath, 'scanHistory');
  }
  const discoveryFiles = scanHistory
    ? await writeJsonFileAndCompressedJsonFile(
        buildScanWcagDiscoveriesByAttempt(scanHistory, pagesScanned),
        storagePath,
        'scanWcagDiscoveriesByAttempt',
      )
    : undefined;
  // Removed BIG_RESULTS_THRESHOLD check - always use full scanItems

  await writeScanDetailsCsv(
    scanDataBase64FilePath,
    scanItemsBase64FilePath,
    scanItemsSummaryBase64FilePath,
    storagePath,
  );
  await writeSummaryHTML(allIssues, storagePath);

  await writeHTML(
    allIssues,
    storagePath,
    'report',
    scanDataBase64FilePath,
    scanItemsBase64FilePath,
    discoveryFiles?.base64FilePath,
  );

  if (!generateJsonFiles) {
    await cleanUpJsonFiles([
      ...(discoveryFiles ? [discoveryFiles.jsonFilePath, discoveryFiles.base64FilePath] : []),
      scanDataJsonFilePath,
      scanDataBase64FilePath,
      scanItemsJsonFilePath,
      scanItemsBase64FilePath,
      scanItemsSummaryJsonFilePath,
      scanItemsSummaryBase64FilePath,
      scanIssuesSummaryJsonFilePath,
      scanIssuesSummaryBase64FilePath,
      scanPagesDetailJsonFilePath,
      scanPagesDetailBase64FilePath,
      scanPagesSummaryJsonFilePath,
      scanPagesSummaryBase64FilePath,
    ]);
  }

  // Only the channel is needed here; the PDF browser uses constants.userDataDirectory.
  const browserChannel = getBrowserToRun(
    randomToken,
    (preferredBrowser as BrowserTypes) || BrowserTypes.CHROME,
    false,
    { cloneProfile: false },
  ).browserToRun;

  // Should consider refactor constants.userDataDirectory to be a parameter in future
  await retryFunction(
    () =>
      writeSummaryPdf(
        storagePath,
        pagesScanned.length,
        'summary',
        browserChannel,
        constants.userDataDirectory,
      ),
    1,
  );
};

export { writeHTML };
