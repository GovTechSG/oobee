import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import constants, { FileTypes, ScannerTypes } from '../constants/constants.js';
import type { Answers } from '../index.js';
import { isFilePath } from '../constants/common.js';
import type { SavedScanConfiguration } from './scanState.js';

export type ResumeCliArgs = Omit<Partial<Answers>, 'scanner'> & {
  scanner?: ScannerTypes;
  'scan-id'?: string;
  'checkpoint-dir'?: string;
  'checkpoint-every-outcomes'?: number;
};

type CheckpointLocation = { kind: 'local'; directory: string };

export type NewScanRequest = {
  mode: 'start';
  scanId: string;
  checkpoint: CheckpointLocation | { kind: 'scan-results' };
  scan: {
    scanner: ScannerTypes;
    entryUrl: string;
    maxPages: number;
    checkpointEveryOutcomes: number;
    browser?: string;
    device?: string;
    viewportWidth?: number;
    headless?: boolean;
    strategy?: string;
    fileTypes?: string;
  };
};

export type ResumeRequest =
  | NewScanRequest
  | {
      mode: 'resume';
      scanId?: string;
      checkpoint: CheckpointLocation;
    };

/** Validate values from the existing CLI parser for opted-in scans. */
export function buildResumeRequest(
  args: ResumeCliArgs,
  cwd = process.cwd(),
): ResumeRequest | undefined {
  const hasResumeOptions =
    [
      args['scan-id'],
      args['checkpoint-dir'],
      args['checkpoint-every-outcomes'],
    ].some(value => value !== undefined);

  if (!hasResumeOptions) return undefined;
  if (!args.scanner) throw new Error('Provide --scanner for checkpointed scans.');

  if (args['scan-id'] !== undefined &&
    (typeof args['scan-id'] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(args['scan-id']))) {
    throw new Error(
      '--scan-id must contain 1–64 letters, digits, underscores or hyphens, starting with a letter or digit.',
    );
  }
  const local = args['checkpoint-dir'];
  if (local === undefined) {
    throw new Error('Provide --checkpoint-dir for checkpointed scans.');
  }
  if (!local.trim()) throw new Error('--checkpoint-dir must not be empty.');
  if (local.toLowerCase().startsWith('s3://')) {
    throw new Error(
      '--checkpoint-dir must be a local directory. Download S3 checkpoints through your wrapper before resuming.',
    );
  }
  const checkpoint: NewScanRequest['checkpoint'] = local === 'auto'
    ? { kind: 'scan-results' }
    : { kind: 'local', directory: path.resolve(cwd, local) };

  if (checkpoint.kind === 'local' &&
    !existsSync(path.join(checkpoint.directory, 'latest.json')) &&
    existsSync(path.join(checkpoint.directory, 'checkpoints', 'latest.json'))) {
    checkpoint.directory = path.join(checkpoint.directory, 'checkpoints');
  }

  if (checkpoint.kind === 'local' && (
    !args.url || existsSync(path.join(checkpoint.directory, 'latest.json'))
  )) {
    return { mode: 'resume', scanId: args['scan-id'], checkpoint };
  }

  if (!args.scanner || !args.url?.trim()) {
    throw new Error('A new scan requires --scanner and --url.');
  }
  if (args.scanner === ScannerTypes.CUSTOM) {
    throw new Error('Custom flow resume is outside this POC.');
  }
  if (![ScannerTypes.WEBSITE, ScannerTypes.SITEMAP, ScannerTypes.LOCALFILE, ScannerTypes.INTELLIGENT].includes(args.scanner)) {
    throw new Error(
      'Checkpoint setup currently supports website, sitemap, intelligent and local sitemap scans only.',
    );
  }
  if (args.scanner === ScannerTypes.SITEMAP && !/^https?:\/\//i.test(args.url)) {
    throw new Error('Sitemap checkpoints require an HTTP(S) sitemap URL. Use -c localfile for a local XML or TXT sitemap.');
  }
  if (args.scanner === ScannerTypes.INTELLIGENT && !/^https?:\/\//i.test(args.url)) {
    throw new Error('Intelligent checkpoints require an HTTP(S) entry URL.');
  }
  if (args.scanner === ScannerTypes.LOCALFILE && (!isFilePath(args.url) || !/\.(xml|txt)$/i.test(args.url))) {
    throw new Error('Local-file checkpoints require a local XML or TXT sitemap. Direct HTML and PDF resume are not supported.');
  }
  if (args.fileTypes && args.fileTypes !== FileTypes.HtmlOnly) {
    throw new Error('Progress tracking currently supports html-only website, sitemap, intelligent and local sitemap scans.');
  }
  const interval = args['checkpoint-every-outcomes'] ?? 20;
  if (!Number.isSafeInteger(interval) || interval < 1) {
    throw new Error('--checkpoint-every-outcomes must be a positive integer.');
  }

  return {
    mode: 'start',
    scanId: args['scan-id'] ?? randomUUID(),
    checkpoint,
    scan: {
      scanner: args.scanner,
      entryUrl: args.url,
      maxPages: args.maxpages ?? constants.maxRequestsPerCrawl,
      checkpointEveryOutcomes: interval,
      browser: args.browserToRun,
      device: args.customDevice,
      viewportWidth: args.viewportWidth,
      headless: args.headless,
      strategy: args.strategy,
      fileTypes: args.fileTypes,
    },
  };
}

/** Repeated start arguments may describe the saved scan, but cannot replace it. */
export function validateResumeScanOptions(args: ResumeCliArgs, saved: SavedScanConfiguration): void {
  if (args.scanner !== saved.scanOptions.scanner) {
    throw new Error('The supplied scanner does not match the saved scan configuration.');
  }

  if (args.url !== undefined) {
    const canonicalUrl = (value: string) => saved.scanOptions.scanner === ScannerTypes.LOCALFILE &&
      !value.startsWith('file:') ? pathToFileURL(path.resolve(value)).href : new URL(value).href;
    const suppliedUrl = canonicalUrl(args.url);
    const savedUrls = [saved.scanOptions.url, saved.entryUrl].filter((value): value is string => typeof value === 'string');

    if (!savedUrls.some(value => canonicalUrl(value) === suppliedUrl)) {
      throw new Error('The supplied URL does not match the saved scan configuration.');
    }
  }

  if (args.maxpages !== undefined && args.maxpages !== saved.scanOptions.maxpages) {
    throw new Error('The supplied page limit does not match the saved scan configuration.');
  }

  if (args['checkpoint-every-outcomes'] !== undefined &&
    args['checkpoint-every-outcomes'] !== saved.checkpointEveryOutcomes) {
    throw new Error('The supplied checkpoint interval does not match the saved scan configuration.');
  }
}
