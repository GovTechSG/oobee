import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { GeneratedHtmlPreview, GeneratedReports } from './mergeAxeResults/generateReports.js';
import type { ScanResultPair } from './mergeAxeResults/mergeScanResults.js';

const usage = `Generate HTML, PDF, CSV and JSON from saved Oobee result pairs.

Usage:
  npm run reports:generate -- <input> [more-inputs...] --output-dir <new-directory> [options]
  npm run reports:regenerate-html-only -- <input> --output-dir <new-directory>

Inputs:
  A report directory containing scanData.json, scanItems.json and optional scanHistory.json, or
  a JSON file containing { scanData, scanItems, scanHistory? } or an array of those pairs.

Options:
  -o, --output-dir <directory>  Required fresh output directory
  -b, --browser <browser>       PDF browser: chrome, chromium or msedge
      --no-json                 Remove JSON/base64 files after embedding in HTML
      --html-only               Preview templates from one saved report; no PDF/browser
  -h, --help                    Show this help

Examples:
  npm run reports:generate -- ./results/report-1 -o ./results/regenerated-001 -b chrome
  npm run reports:generate -- ./results/report-1 ./results/report-2 -o ./results/merged-001
  npm run reports:generate -- ./merged-results.json -o ./results/regenerated-002
  npm run reports:regenerate-html-only -- ./results/report-1 -o ./results/css-preview-001
`;

async function readJson(file: string): Promise<unknown> {
  const contents = await readFile(file, 'utf8');
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function readResultPairs(input: string, includeHistory: boolean): Promise<ScanResultPair[]> {
  if ((await stat(input)).isDirectory()) {
    const [scanData, scanItems] = await Promise.all([
      readJson(path.join(input, 'scanData.json')),
      readJson(path.join(input, 'scanItems.json')),
    ]);

    const scanHistory =
      includeHistory && scanData && typeof scanData === 'object' && 'resumeScanHistory' in scanData
        ? await readJson(path.join(input, 'scanHistory.json')).catch(error => {
            if (error.code !== 'ENOENT') {
              throw error;
            }

            return undefined;
          })
        : undefined;
    return [
      {
        scanData,
        scanItems,
        scanHistory,
      } as ScanResultPair,
    ];
  }

  const content = await readJson(input);
  const pairs = Array.isArray(content) ? content : [content];

  if (
    !pairs.length ||
    pairs.some(
      pair =>
        !pair ||
        typeof pair !== 'object' ||
        Array.isArray(pair) ||
        !('scanData' in pair) ||
        !('scanItems' in pair),
    )
  ) {
    throw new Error(
      `Expected a scanData / scanItems pair or a non-empty array of pairs in ${input}.`,
    );
  }
  return pairs as ScanResultPair[];
}

export async function runGenerateReports(
  args: string[],
): Promise<GeneratedReports | GeneratedHtmlPreview | undefined> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'output-dir': { type: 'string', short: 'o' },
      browser: { type: 'string', short: 'b' },
      'no-json': { type: 'boolean', default: false },
      'html-only': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(usage);
    return undefined;
  }

  if (!positionals.length) {
    throw new Error(
      'Supply at least one saved report directory or result-pair JSON file. Use --help for examples.',
    );
  }

  if (!values['output-dir']?.trim()) {
    throw new Error('--output-dir is required and must name a new directory.');
  }

  if (values.browser && !['chrome', 'chromium', 'msedge'].includes(values.browser)) {
    throw new Error('--browser must be chrome, chromium or msedge.');
  }

  const inputs = positionals.map(input => path.resolve(input));
  const results = (
    await Promise.all(inputs.map(input => readResultPairs(input, inputs.length === 1)))
  ).flat();

  // Keep help/argument errors lightweight; load the report pipeline only after inputs are read.
  const { generateHtmlPreview, generateReports } =
    await import('./mergeAxeResults/generateReports.js');

  if (values['html-only'] && results.length !== 1) {
    throw new Error(
      '--html-only accepts exactly one saved report pair; merging requires full scanItems findings.',
    );
  }

  const generated = values['html-only']
    ? await generateHtmlPreview({
        result: results[0],
        outputDirectory: values['output-dir'],
      })
    : await generateReports({
        results,
        outputDirectory: values['output-dir'],
        preferredBrowser: values.browser,
        generateJsonFiles: !values['no-json'],
      });

  console.log(JSON.stringify({ event: 'reports.generated', inputs, ...generated }));
  return generated;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runGenerateReports(process.argv.slice(2)).catch(error => {
    console.error(
      `Report generation failed: ${error instanceof Error ? error.message : String(error)}${
        error instanceof Error && error.message.includes('Full scanItems findings are required')
          ? ' For CSS/EJS previews of one saved report, add --html-only.'
          : ''
      }`,
    );
    process.exitCode = 1;
  });
}
