import path from 'node:path';
import { randomUUID } from 'node:crypto';
import constants, { ScannerTypes } from '../constants/constants.js';
import type { Answers } from '../index.js';
import { isFilePath } from '../constants/common.js';

export type ResumeCliArgs = Omit<Partial<Answers>, 'scanner'> & {
  scanner?: ScannerTypes | 'resume';
  'resume-preview'?: boolean;
  'scan-id'?: string;
  'checkpoint-dir'?: string;
  'checkpoint-s3'?: string;
  'checkpoint-every-outcomes'?: number;
};

type CheckpointLocation =
  | { kind: 'local'; directory: string }
  | { kind: 's3'; bucket: string; prefix: string };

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

/** Validate values from the existing CLI parser for previews and opted-in scans. */
export function buildResumeRequest(
  args: ResumeCliArgs,
  cwd = process.cwd(),
): ResumeRequest | undefined {
  const hasResumeOptions =
    args.scanner === 'resume' ||
    [
      args['scan-id'],
      args['checkpoint-dir'],
      args['checkpoint-s3'],
      args['checkpoint-every-outcomes'],
    ].some(value => value !== undefined);

  if (!hasResumeOptions && !args['resume-preview']) return undefined;

  if (args['scan-id'] !== undefined &&
    (typeof args['scan-id'] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(args['scan-id']))) {
    throw new Error(
      '--scan-id must contain 1–64 letters, digits, underscores or hyphens, starting with a letter or digit.',
    );
  }
  const local = args['checkpoint-dir'];
  const remote = args['checkpoint-s3'];
  if ((local !== undefined) === (remote !== undefined)) {
    throw new Error('Provide exactly one of --checkpoint-dir or --checkpoint-s3.');
  }

  let checkpoint: NewScanRequest['checkpoint'];
  if (local !== undefined) {
    if (!local.trim()) throw new Error('--checkpoint-dir must not be empty.');
    checkpoint = local === 'auto'
      ? { kind: 'scan-results' }
      : { kind: 'local', directory: path.resolve(cwd, local) };
  } else {
    const match = /^s3:\/\/([a-z0-9][a-z0-9.-]*)\/([^?#\s\\]+)$/.exec(remote ?? '');
    if (!match || match[2].split('/').some(part => part === '.' || part === '..')) {
      throw new Error(
        '--checkpoint-s3 must be an s3://bucket/prefix URI without query, fragment or dot path segments.',
      );
    }
    checkpoint = { kind: 's3', bucket: match[1], prefix: match[2].replace(/\/+$/, '') };
    if (!checkpoint.prefix)
      throw new Error('--checkpoint-s3 must include a non-empty scan prefix.');
  }

  if (args.scanner === 'resume') {
    if (checkpoint.kind === 'scan-results') {
      throw new Error('Resume requires the saved checkpoint directory; auto is only available for new scans.');
    }
    if (!args['resume-preview'] && checkpoint.kind === 's3') {
      throw new Error(
        'S3 checkpoints are not implemented yet. Add --resume-preview to inspect the request.',
      );
    }
    if (
      args.url !== undefined ||
      args.maxpages !== undefined ||
      args['checkpoint-every-outcomes'] !== undefined
    ) {
      throw new Error(
        '-c resume uses saved configuration; omit URL, page budget and checkpoint interval.',
      );
    }
    return { mode: 'resume', scanId: args['scan-id'], checkpoint };
  }

  if (!args.scanner || !args.url?.trim()) {
    throw new Error('A new scan requires --scanner and --url.');
  }
  if (args.scanner === ScannerTypes.CUSTOM) {
    throw new Error('Custom flow resume is outside this POC.');
  }
  if (!args['resume-preview']) {
    if (checkpoint.kind === 's3') {
      throw new Error(
        'S3 checkpoints are not implemented yet. Add --resume-preview to inspect the request.',
      );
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
    if (args.fileTypes && args.fileTypes !== 'html-only') {
      throw new Error('Progress tracking currently supports html-only website, sitemap, intelligent and local sitemap scans.');
    }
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
