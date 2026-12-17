import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { consoleLogger } from '../logs.js';
import { ResumeCheckpointLocationType, FileTypes, ScannerTypes } from '../constants/constants.js';
import { ScanDiscoveryQueue, type DiscoveryQueueSnapshot } from './scanDiscoveryQueue.js';
import type { CheckpointManifest, LatestCheckpoint } from './scanCheckpointCoordinator.js';
import type { PageProgress, PageProgressStatus } from './checkpointProgressTracker.js';
import type { SavedScanConfiguration } from './savedScanConfiguration.js';
import { RESUME_SCHEMA_VERSION, RESUME_SQLITE_SCHEMA_VERSION } from './resumeSchemaVersion.js';
import {
  collectIssueScreenshotPaths,
  copyIssueScreenshots,
  validateIssueScreenshots,
} from './checkpointIssueScreenshots.js';
import {
  copyPageCaptures,
  validatePageCaptureEntry,
  validatePageCaptures,
} from './checkpointPageCaptures.js';
import type { PageCaptureEntry } from '../crawlers/pageCapture.js';

export type LocalCheckpoint = {
  configuration: SavedScanConfiguration;
  checkpointMetadata: CheckpointManifest;
  discoveryQueueSnapshot: DiscoveryQueueSnapshot;
  pageProgressRecords: PageProgress[];
  issueScreenshotPaths: string[];
  pageCaptures: PageCaptureEntry[];
  checkpointSnapshotDirectory: string;
  temporaryScanStateDirectory: string;
};

/** Read only a published checkpoint. Newer working files never influence restore. */
export async function loadLocalCheckpoint(scanDirectory: string): Promise<LocalCheckpoint> {
  const latest = await readVersionedJson<LatestCheckpoint>(path.join(scanDirectory, 'latest.json'));
  validateCheckpointPointer(latest);

  const scanId = latest.scanId;
  const checkpointSnapshotDirectory = path.join(scanDirectory, latest.checkpointDirectory);

  const checkpointMetadata = await readVersionedJson<CheckpointManifest>(
    path.join(checkpointSnapshotDirectory, 'checkpoint.json'),
    scanId,
  );
  validateCheckpointManifest(checkpointMetadata, latest);

  const configuration = await readVersionedJson<SavedScanConfiguration>(
    path.join(checkpointSnapshotDirectory, 'scan-config.json'),
    scanId,
  );
  validateSavedScanConfiguration(configuration);

  // A retained folder may have moved since its original scan.
  configuration.checkpoint = {
    kind: ResumeCheckpointLocationType.AbsoluteDirectoryPath,
    directory: scanDirectory,
  };

  const discoveryQueueSnapshot = await readVersionedJson<DiscoveryQueueSnapshot>(
    path.join(checkpointSnapshotDirectory, 'crawlee-queues.json'),
    scanId,
  );
  validateDiscoveryQueueSnapshot(discoveryQueueSnapshot, configuration);

  const pageProgressRecords = readAndValidateProgressDatabase(checkpointSnapshotDirectory, scanId);
  const { counts, findingsCount, issueScreenshotPaths, pageCaptures } = await validateSavedFindings(
    checkpointSnapshotDirectory,
    scanId,
    pageProgressRecords,
  );
  validateCheckpointCounts(checkpointMetadata, counts, findingsCount);

  consoleLogger.info(
    `Resume checkpoint validated: scanId=${scanId}, checkpointId=${checkpointMetadata.checkpointId}, outcomes=${checkpointMetadata.outcomeCount}, ` +
      `scanned=${counts.scanned}, failed=${counts.failed}, pending=${counts.pending}, interrupted=${counts.in_progress}, ` +
      `excluded=${counts.excluded}, findings=${findingsCount}.`,
  );

  return {
    configuration,
    checkpointMetadata,
    discoveryQueueSnapshot,
    pageProgressRecords,
    issueScreenshotPaths,
    pageCaptures,
    checkpointSnapshotDirectory,
    temporaryScanStateDirectory: path.join(scanDirectory, 'temporary-scan-state'),
  };
}

/** Prepare all stores before replacing temporary-scan-state/. Published snapshots remain untouched. */
export async function restoreLocalCheckpoint(checkpoint: LocalCheckpoint): Promise<void> {
  const {
    configuration,
    checkpointSnapshotDirectory,
    temporaryScanStateDirectory,
    pageProgressRecords,
    issueScreenshotPaths,
    pageCaptures,
    discoveryQueueSnapshot,
  } = checkpoint;
  const staging = path.join(configuration.checkpoint.directory, `.restore-${randomUUID()}.tmp`);
  const previous = `${temporaryScanStateDirectory}.${randomUUID()}.previous`;
  let previousMoved = false;
  let queue: ScanDiscoveryQueue | undefined;

  try {
    await mkdir(path.join(staging, 'findings'), { recursive: true, mode: 0o700 });
    await copyFile(
      path.join(checkpointSnapshotDirectory, 'progress.sqlite'),
      path.join(staging, 'progress.sqlite'),
    );

    for (const page of pageProgressRecords.filter(page => page.status === 'scanned')) {
      const findingsFile = page.findings_file;
      const isMissingSavedFindingsReference = !findingsFile;

      if (isMissingSavedFindingsReference) {
        throw new Error(`Missing saved findings reference for ${page.url}`);
      }

      await copyFile(
        path.join(checkpointSnapshotDirectory, findingsFile),
        path.join(staging, findingsFile),
      );
    }

    await copyIssueScreenshots(checkpointSnapshotDirectory, staging, issueScreenshotPaths);
    await copyPageCaptures(checkpointSnapshotDirectory, staging, pageCaptures);

    // Intelligent's second queue holds links found on main-queue pages and subsequent linked pages.
    const [mainCrawlQueueSnapshot, discoveredLinksQueueSnapshot] = discoveryQueueSnapshot.queues;
    queue = await ScanDiscoveryQueue.open(
      configuration.scanId,
      staging,
      mainCrawlQueueSnapshot.name,
      discoveredLinksQueueSnapshot?.name,
    );

    await queue.restore(discoveryQueueSnapshot, pageProgressRecords);
    await queue.close();
    queue = undefined;

    try {
      await rename(temporaryScanStateDirectory, previous);
      previousMoved = true;
    } catch (error) {
      const isMissingWorkingDirectory =
        error instanceof Error && 'code' in error && error.code === 'ENOENT';

      if (!isMissingWorkingDirectory) {
        throw error;
      }
    }

    try {
      await rename(staging, temporaryScanStateDirectory);
    } catch (error) {
      if (previousMoved) await rename(previous, temporaryScanStateDirectory);
      throw error;
    }

    await rm(previous, { recursive: true, force: true });
    consoleLogger.info(
      `Resume working state restored: scanId=${configuration.scanId}, checkpointId=${checkpoint.checkpointMetadata.checkpointId}, temporaryScanStateDirectory=${temporaryScanStateDirectory}.`,
    );
  } finally {
    await queue?.close();
    await rm(staging, { recursive: true, force: true });
  }
}

async function readVersionedJson<T extends { schemaVersion: number; scanId: string }>(
  file: string,
  scanId?: string,
): Promise<T> {
  const value = JSON.parse(await readFile(file, 'utf8'));
  const isSupportedSchemaVersion = value?.schemaVersion === RESUME_SCHEMA_VERSION;

  if (!isSupportedSchemaVersion) {
    throw new Error(`Unsupported schema version in ${file}`);
  }

  const hasMismatchedScanId = scanId !== undefined && value.scanId !== scanId;

  if (hasMismatchedScanId) {
    throw new Error(`Scan ID mismatch in ${file}`);
  }

  return value;
}

function validateCheckpointPointer(latest: LatestCheckpoint): void {
  const isValidScanId =
    typeof latest.scanId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(latest.scanId);

  if (!isValidScanId) {
    throw new Error('Invalid scan ID in latest.json.');
  }

  const hasInvalidCheckpointDirectory =
    !/^C\d+-[a-f0-9-]{36}$/.test(latest.checkpointId) ||
    latest.checkpointDirectory !== `checkpoint.snapshots/${latest.checkpointId}`;

  if (hasInvalidCheckpointDirectory) {
    throw new Error('Invalid checkpoint directory in latest.json.');
  }
}

function validateCheckpointManifest(
  checkpointMetadata: CheckpointManifest,
  latest: LatestCheckpoint,
): void {
  const hasMismatchedCheckpointManifest =
    checkpointMetadata.checkpointId !== latest.checkpointId ||
    checkpointMetadata.outcomeCount !== latest.outcomeCount ||
    !Number.isSafeInteger(checkpointMetadata.outcomeCount) ||
    checkpointMetadata.outcomeCount < 0;

  if (hasMismatchedCheckpointManifest) {
    throw new Error('Checkpoint manifest does not match latest.json.');
  }
}

function validateSavedScanConfiguration(configuration: SavedScanConfiguration): void {
  const captureOptions = configuration.pageCaptureOptions;
  const hasInvalidCaptureOptions =
    captureOptions !== undefined &&
    (!captureOptions ||
      typeof captureOptions.saveDom !== 'boolean' ||
      typeof captureOptions.savePageScreenshot !== 'boolean' ||
      typeof captureOptions.saveComputedStyles !== 'boolean');
  if (hasInvalidCaptureOptions) throw new Error('Invalid saved page capture options.');

  const hasUnsupportedScanOptions =
    ![
      ScannerTypes.WEBSITE,
      ScannerTypes.SITEMAP,
      ScannerTypes.LOCALFILE,
      ScannerTypes.INTELLIGENT,
    ].includes(configuration.scanOptions?.scanner) ||
    (configuration.scanOptions.fileTypes &&
      configuration.scanOptions.fileTypes !== FileTypes.HtmlOnly);

  if (hasUnsupportedScanOptions) {
    throw new Error(
      'Local restore currently supports html-only website, sitemap, intelligent and local sitemap scans.',
    );
  }

  const entryUrl = new URL(configuration.entryUrl);

  const hasInvalidSavedReportRunToken =
    typeof configuration.initialRunToken !== 'string' ||
    !/^[\w.-]+$/.test(configuration.initialRunToken) ||
    ['.', '..'].includes(configuration.initialRunToken);

  if (hasInvalidSavedReportRunToken) {
    throw new Error('Invalid saved report run token.');
  }

  const hasInvalidSavedReportDirectory =
    configuration.reportDirectory !== undefined &&
    (typeof configuration.reportDirectory !== 'string' || !configuration.reportDirectory.trim());

  if (hasInvalidSavedReportDirectory) {
    throw new Error('Invalid saved report directory.');
  }

  const isLocalSitemap = configuration.scanOptions.scanner === ScannerTypes.LOCALFILE;

  const hasInvalidSavedScanConfiguration =
    !Number.isSafeInteger(configuration.scanOptions.maxpages) ||
    configuration.scanOptions.maxpages < 1 ||
    !Number.isSafeInteger(configuration.checkpointEveryOutcomes) ||
    configuration.checkpointEveryOutcomes < 1 ||
    (isLocalSitemap
      ? entryUrl.protocol !== 'file:' || !/\.(xml|txt)$/i.test(entryUrl.pathname)
      : !['http:', 'https:'].includes(entryUrl.protocol));

  if (hasInvalidSavedScanConfiguration) {
    throw new Error('Invalid saved scan configuration.');
  }
}

function validateDiscoveryQueueSnapshot(
  discoveryQueueSnapshot: DiscoveryQueueSnapshot,
  configuration: SavedScanConfiguration,
): void {
  const isLocalSitemap = configuration.scanOptions.scanner === ScannerTypes.LOCALFILE;
  const sitemapSummary = discoveryQueueSnapshot.sitemapFetchSummary;
  const isMissingLocalSitemapSummary = isLocalSitemap && !sitemapSummary;

  if (isMissingLocalSitemapSummary) {
    throw new Error('Local sitemap restore requires its retained URL list and fetch summary.');
  }

  const hasInvalidSitemapFetchSummary =
    sitemapSummary !== undefined &&
    (!Number.isSafeInteger(sitemapSummary?.totalLinksFetchedFromSitemaps) ||
      sitemapSummary.totalLinksFetchedFromSitemaps < 0 ||
      !Array.isArray(sitemapSummary.fetchedSitemaps) ||
      sitemapSummary.fetchedSitemaps.some(
        item =>
          typeof item?.url !== 'string' ||
          !Number.isSafeInteger(item.fetchedLinks) ||
          item.fetchedLinks < 0,
      ));

  if (hasInvalidSitemapFetchSummary) {
    throw new Error('Invalid retained sitemap fetch summary.');
  }

  const intelligent = discoveryQueueSnapshot.intelligentCrawl;
  const isMissingIntelligentCrawlState =
    configuration.scanOptions.scanner === ScannerTypes.INTELLIGENT && !intelligent;

  if (isMissingIntelligentCrawlState) {
    throw new Error('Intelligent restore requires its saved crawl phase and sitemap plan.');
  }

  const hasInvalidIntelligentCrawlState =
    intelligent !== undefined &&
    (!['sitemap', 'domain'].includes(intelligent?.phase) ||
      !Array.isArray(intelligent.sitemapUrls) ||
      intelligent.sitemapUrls.some(
        url =>
          typeof url !== 'string' ||
          !URL.canParse(url) ||
          !['http:', 'https:'].includes(new URL(url).protocol),
      ) ||
      (intelligent.phase === 'sitemap' && !intelligent.sitemapUrls.length) ||
      (intelligent.sitemapUrls.length > 0 && !sitemapSummary));

  if (hasInvalidIntelligentCrawlState) {
    throw new Error('Invalid retained intelligent crawl state.');
  }

  const isIntelligent = configuration.scanOptions.scanner === ScannerTypes.INTELLIGENT;
  const hasInvalidDiscoveryQueueCount =
    !Array.isArray(discoveryQueueSnapshot.queues) ||
    discoveryQueueSnapshot.queues.length !== (isIntelligent ? 2 : 1);

  if (hasInvalidDiscoveryQueueCount) {
    throw new Error(
      isIntelligent
        ? 'Expected separate sitemap and discovery queues.'
        : 'Expected one retained discovery queue.',
    );
  }

  const hasInvalidIntelligentQueueRoles =
    isIntelligent &&
    (discoveryQueueSnapshot.queues[0].role !== 'sitemap' ||
      discoveryQueueSnapshot.queues[1].role !== 'discovery');

  if (hasInvalidIntelligentQueueRoles) {
    throw new Error('Invalid intelligent queue roles.');
  }

  const isMissingSitemapSourcePlan =
    isIntelligent &&
    intelligent &&
    !intelligent.sitemapUrls.length &&
    discoveryQueueSnapshot.queues[0].totalRequests > 0;

  if (isMissingSitemapSourcePlan) {
    throw new Error('Sitemap work requires a retained sitemap source plan.');
  }

  // Intelligent checkpoints keep two queues:
  // - 'crawlIntelligent-sitemap': URLs from the sitemap, attempted first.
  // - 'crawlIntelligent-discovery': links found on pages, scanned if page allowance remains.
  // Separate queues preserve this priority after resume; a shared queue could put
  // discovered links ahead of pending sitemap URLs. Require distinct queue names,
  // e.g. reject two queues both named 'crawlIntelligent-sitemap'.
  const seenDiscoveryQueueNames = new Set<string>();

  for (const queue of discoveryQueueSnapshot.queues) {
    const hasInvalidDiscoveryQueueSnapshot =
      !queue ||
      !/^[a-zA-Z0-9_-]+$/.test(queue.name) ||
      seenDiscoveryQueueNames.has(queue.name) ||
      !Array.isArray(queue.requests) ||
      queue.totalRequests !== queue.requests.length ||
      queue.handledRequests !== queue.requests.filter(item => item.state === 'handled').length ||
      queue.pendingRequests !== queue.requests.filter(item => item.state === 'pending').length ||
      queue.totalRequests !== queue.handledRequests + queue.pendingRequests;

    if (hasInvalidDiscoveryQueueSnapshot) {
      throw new Error('Invalid discovery queue snapshot.');
    }

    seenDiscoveryQueueNames.add(queue.name);
    // For normal GET requests, Crawlee derives uniqueKey from the requested URL, before redirects.
    // Track these keys to reject duplicate requests within this saved queue.
    const seenCrawleeRequestUniqueKeys = new Set<string>();

    for (const item of queue.requests) {
      const hasInvalidDiscoveryRequest =
        !item.request ||
        !['http:', 'https:'].includes(new URL(item.request.url).protocol) ||
        typeof item.request.uniqueKey !== 'string' ||
        seenCrawleeRequestUniqueKeys.has(item.request.uniqueKey);

      if (hasInvalidDiscoveryRequest) {
        throw new Error('Invalid or duplicate discovery request.');
      }

      seenCrawleeRequestUniqueKeys.add(item.request.uniqueKey);
    }

    const pendingIds = new Set(
      queue.requests.filter(item => item.state === 'pending').map(item => item.request.id),
    );

    const hasInvalidPendingRequestOrder =
      !Array.isArray(queue.pendingRequestIds) ||
      queue.pendingRequestIds.length !== queue.pendingRequests ||
      new Set(queue.pendingRequestIds).size !== queue.pendingRequestIds.length ||
      queue.pendingRequestIds.some(id => typeof id !== 'string' || !pendingIds.has(id));

    if (hasInvalidPendingRequestOrder) {
      throw new Error('Invalid pending discovery request order.');
    }
  }
}

function readAndValidateProgressDatabase(
  checkpointSnapshotDirectory: string,
  scanId: string,
): PageProgress[] {
  const database = new DatabaseSync(path.join(checkpointSnapshotDirectory, 'progress.sqlite'), {
    readOnly: true,
  });
  let pageProgressRecords: PageProgress[];

  try {
    const metadata = database.prepare('SELECT * FROM scan_metadata').get();

    const hasInvalidProgressDatabase =
      database.prepare('PRAGMA user_version').get()?.user_version !==
        RESUME_SQLITE_SCHEMA_VERSION ||
      database.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      metadata?.scan_id !== scanId ||
      (metadata.active_duration_ms !== undefined &&
        (!Number.isSafeInteger(metadata.active_duration_ms) ||
          Number(metadata.active_duration_ms) < 0)) ||
      (metadata.started_at !== undefined &&
        metadata.started_at !== null &&
        (typeof metadata.started_at !== 'string' ||
          !Number.isFinite(Date.parse(metadata.started_at))));

    if (hasInvalidProgressDatabase) {
      throw new Error('Invalid progress database schema, integrity or scan ID.');
    }

    pageProgressRecords = database
      .prepare('SELECT * FROM pages ORDER BY url')
      .all() as unknown as PageProgress[];
  } finally {
    database.close();
  }

  return pageProgressRecords;
}

async function validateSavedFindings(
  checkpointSnapshotDirectory: string,
  scanId: string,
  pageProgressRecords: PageProgress[],
): Promise<{
  counts: Record<PageProgressStatus, number>;
  findingsCount: number;
  issueScreenshotPaths: string[];
  pageCaptures: PageCaptureEntry[];
}> {
  const counts = {
    pending: 0,
    in_progress: 0,
    scanned: 0,
    failed: 0,
    excluded: 0,
  };
  const findings = new Set<string>();
  const issueScreenshotPaths = new Set<string>();
  const pageCaptures: PageCaptureEntry[] = [];

  for (const page of pageProgressRecords) {
    counts[page.status]++;
    const isSuccessfullyScannedPage = page.status === 'scanned';

    if (!isSuccessfullyScannedPage) {
      continue;
    }

    const savedFindingsFile = page.findings_file;
    const isValidSavedFindingsReference =
      typeof savedFindingsFile === 'string' &&
      /^findings\/[a-f0-9]{64}\.json$/.test(savedFindingsFile);

    if (!isValidSavedFindingsReference) {
      throw new Error(`Invalid saved findings reference for ${page.url}`);
    }

    const payload = await readFile(path.join(checkpointSnapshotDirectory, savedFindingsFile));
    const digest = createHash('sha256').update(payload).digest('hex');
    const saved = JSON.parse(payload.toString('utf8'));

    const hasInvalidSavedFindings =
      savedFindingsFile !== `findings/${digest}.json` ||
      saved.schemaVersion !== RESUME_SCHEMA_VERSION ||
      saved.scanId !== scanId ||
      saved.url !== page.url ||
      !saved.findings;

    if (hasInvalidSavedFindings) {
      throw new Error(`Invalid saved findings for ${page.url}`);
    }

    findings.add(savedFindingsFile);
    if (saved.pageCapture !== undefined) {
      validatePageCaptureEntry(saved.pageCapture, page.actual_url || page.url);
      pageCaptures.push(saved.pageCapture);
    }
    for (const screenshotPath of collectIssueScreenshotPaths(saved.findings)) {
      issueScreenshotPaths.add(screenshotPath);
    }
  }

  await validateIssueScreenshots(checkpointSnapshotDirectory, issueScreenshotPaths);
  await validatePageCaptures(checkpointSnapshotDirectory, pageCaptures);

  return {
    counts,
    findingsCount: findings.size,
    issueScreenshotPaths: [...issueScreenshotPaths],
    pageCaptures,
  };
}

function validateCheckpointCounts(
  checkpointMetadata: CheckpointManifest,
  counts: Record<PageProgressStatus, number>,
  findingsCount: number,
): void {
  const hasMismatchedCheckpointCounts =
    checkpointMetadata.findingsCount !== findingsCount ||
    (Object.keys(counts) as (keyof typeof counts)[]).some(
      status => checkpointMetadata.pages?.[status] !== counts[status],
    );

  if (hasMismatchedCheckpointCounts) {
    throw new Error('Checkpoint counts do not match retained progress and findings.');
  }
}
