import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { consoleLogger } from '../logs.js';
import { ResumeCheckpointLocationType, FileTypes, ScannerTypes } from '../constants/constants.js';
import { ScanDiscoveryQueue, type DiscoveryQueueSnapshot } from './scanDiscoveryQueue.js';
import type { CheckpointManifest, LatestCheckpoint } from './scanCheckpointCoordinator.js';
import type { PageProgress } from './checkpointProgressTracker.js';
import type { SavedScanConfiguration } from './savedScanConfiguration.js';

export type LocalCheckpoint = {
  configuration: SavedScanConfiguration;
  manifest: CheckpointManifest;
  discovery: DiscoveryQueueSnapshot;
  pages: PageProgress[];
  directory: string;
  workingDirectory: string;
};

async function readVersionedJson<T extends { schemaVersion: number; scanId: string }>(
  file: string,
  scanId?: string,
): Promise<T> {
  const value = JSON.parse(await readFile(file, 'utf8'));

  if (value?.schemaVersion !== 1) {
    throw new Error(`Unsupported schema version in ${file}`);
  }

  if (scanId !== undefined && value.scanId !== scanId) {
    throw new Error(`Scan ID mismatch in ${file}`);
  }

  return value;
}

/** Read only a published checkpoint. Newer working files never influence restore. */
export async function loadLocalCheckpoint(scanDirectory: string): Promise<LocalCheckpoint> {
  const latest = await readVersionedJson<LatestCheckpoint>(
    path.join(scanDirectory, 'latest.json'),
  );

  if (typeof latest.scanId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(latest.scanId)) {
    throw new Error('Invalid scan ID in latest.json.');
  }
  const scanId = latest.scanId;

  if (
    !/^C\d+-[a-f0-9-]{36}$/.test(latest.checkpointId) ||
    latest.checkpointDirectory !== `checkpoint.snapshots/${latest.checkpointId}`
  ) {
    throw new Error('Invalid checkpoint directory in latest.json.');
  }

  const directory = path.join(scanDirectory, latest.checkpointDirectory);
  const manifest = await readVersionedJson<CheckpointManifest>(
    path.join(directory, 'checkpoint.json'),
    scanId,
  );

  if (
    manifest.checkpointId !== latest.checkpointId ||
    manifest.outcomeCount !== latest.outcomeCount ||
    !Number.isSafeInteger(manifest.outcomeCount) ||
    manifest.outcomeCount < 0
  ) {
    throw new Error('Checkpoint manifest does not match latest.json.');
  }

  const configuration = await readVersionedJson<SavedScanConfiguration>(
    path.join(directory, 'scan-config.json'),
    scanId,
  );

  if (
    ![ScannerTypes.WEBSITE, ScannerTypes.SITEMAP, ScannerTypes.LOCALFILE, ScannerTypes.INTELLIGENT].includes(configuration.scanOptions?.scanner) ||
    (configuration.scanOptions.fileTypes &&
      configuration.scanOptions.fileTypes !== FileTypes.HtmlOnly)
  ) {
    throw new Error('Local restore currently supports html-only website, sitemap, intelligent and local sitemap scans.');
  }

  const entryUrl = new URL(configuration.entryUrl);
  if (typeof configuration.initialRunToken !== 'string' ||
    !/^[\w.-]+$/.test(configuration.initialRunToken) ||
    ['.', '..'].includes(configuration.initialRunToken)) {
    throw new Error('Invalid saved report run token.');
  }
  if (configuration.reportDirectory !== undefined &&
    (typeof configuration.reportDirectory !== 'string' || !configuration.reportDirectory.trim())) {
    throw new Error('Invalid saved report directory.');
  }
  const isLocalSitemap = configuration.scanOptions.scanner === ScannerTypes.LOCALFILE;
  if (
    !Number.isSafeInteger(configuration.scanOptions.maxpages) ||
    configuration.scanOptions.maxpages < 1 ||
    !Number.isSafeInteger(configuration.checkpointEveryOutcomes) ||
    configuration.checkpointEveryOutcomes < 1 ||
    (isLocalSitemap
      ? entryUrl.protocol !== 'file:' || !/\.(xml|txt)$/i.test(entryUrl.pathname)
      : !['http:', 'https:'].includes(entryUrl.protocol))
  ) {
    throw new Error('Invalid saved scan configuration.');
  }

  // A retained folder may have moved since its original scan.
  configuration.checkpoint = {
    kind: ResumeCheckpointLocationType.AbsoluteDirectoryPath,
    directory: scanDirectory,
  };
  const discovery = await readVersionedJson<DiscoveryQueueSnapshot>(
    path.join(directory, 'crawlee-queues.json'),
    scanId,
  );

  const sitemapSummary = discovery.sitemapFetchSummary;
  if (isLocalSitemap && !sitemapSummary) {
    throw new Error('Local sitemap restore requires its retained URL list and fetch summary.');
  }
  if (sitemapSummary !== undefined && (
    !Number.isSafeInteger(sitemapSummary?.totalLinksFetchedFromSitemaps) ||
    sitemapSummary.totalLinksFetchedFromSitemaps < 0 ||
    !Array.isArray(sitemapSummary.fetchedSitemaps) ||
    sitemapSummary.fetchedSitemaps.some(item => typeof item?.url !== 'string' ||
      !Number.isSafeInteger(item.fetchedLinks) || item.fetchedLinks < 0)
  )) {
    throw new Error('Invalid retained sitemap fetch summary.');
  }

  const intelligent = discovery.intelligentCrawl;

  if (configuration.scanOptions.scanner === ScannerTypes.INTELLIGENT && !intelligent) {
    throw new Error('Intelligent restore requires its saved crawl phase and sitemap plan.');
  }

  if (intelligent !== undefined && (
    !['sitemap', 'domain'].includes(intelligent?.phase) ||
    !Array.isArray(intelligent.sitemapUrls) ||
    intelligent.sitemapUrls.some(url => typeof url !== 'string' || !URL.canParse(url) ||
      !['http:', 'https:'].includes(new URL(url).protocol)) ||
    (intelligent.phase === 'sitemap' && !intelligent.sitemapUrls.length) ||
    (intelligent.sitemapUrls.length > 0 && !sitemapSummary)
  )) {
    throw new Error('Invalid retained intelligent crawl state.');
  }

  const isIntelligent = configuration.scanOptions.scanner === ScannerTypes.INTELLIGENT;
  if (!Array.isArray(discovery.queues) || discovery.queues.length !== (isIntelligent ? 2 : 1)) {
    throw new Error(isIntelligent ? 'Expected separate sitemap and discovery queues.' : 'Expected one retained discovery queue.');
  }
  if (isIntelligent && (discovery.queues[0].role !== 'sitemap' || discovery.queues[1].role !== 'discovery')) {
    throw new Error('Invalid intelligent queue roles.');
  }

  if (isIntelligent && intelligent && !intelligent.sitemapUrls.length && discovery.queues[0].totalRequests > 0) {
    throw new Error('Sitemap work requires a retained sitemap source plan.');
  }

  const names = new Set<string>();

  for (const queue of discovery.queues) {
    if (
      !queue || !/^[a-zA-Z0-9_-]+$/.test(queue.name) || names.has(queue.name) ||
      !Array.isArray(queue.requests) ||
      queue.totalRequests !== queue.requests.length ||
      queue.handledRequests !== queue.requests.filter(item => item.state === 'handled').length ||
      queue.pendingRequests !== queue.requests.filter(item => item.state === 'pending').length ||
      queue.totalRequests !== queue.handledRequests + queue.pendingRequests
    ) {
      throw new Error('Invalid discovery queue snapshot.');
    }
    names.add(queue.name);
    const keys = new Set<string>();
    for (const item of queue.requests) {
      if (
        !item.request ||
        !['http:', 'https:'].includes(new URL(item.request.url).protocol) ||
        typeof item.request.uniqueKey !== 'string' || keys.has(item.request.uniqueKey)
      ) {
        throw new Error('Invalid or duplicate discovery request.');
      }
      keys.add(item.request.uniqueKey);
    }

    const pendingIds = new Set(queue.requests.filter(item => item.state === 'pending').map(item => item.request.id));

    if (!Array.isArray(queue.pendingRequestIds) ||
      queue.pendingRequestIds.length !== queue.pendingRequests ||
      new Set(queue.pendingRequestIds).size !== queue.pendingRequestIds.length ||
      queue.pendingRequestIds.some(id => typeof id !== 'string' || !pendingIds.has(id))) {
      throw new Error('Invalid pending discovery request order.');
    }
  }

  const database = new DatabaseSync(
    path.join(directory, 'progress.sqlite'),
    { readOnly: true }
  );
  let pages: PageProgress[];

  try {
    const metadata = database.prepare('SELECT * FROM scan_metadata').get();
    if (
      database.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
      database.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      metadata?.scan_id !== scanId ||
      (metadata.active_duration_ms !== undefined &&
        (!Number.isSafeInteger(metadata.active_duration_ms) || Number(metadata.active_duration_ms) < 0)) ||
      (metadata.started_at !== undefined && metadata.started_at !== null &&
        (typeof metadata.started_at !== 'string' || !Number.isFinite(Date.parse(metadata.started_at))))
    ) {
      throw new Error('Invalid progress database schema, integrity or scan ID.');
    }
    pages = database.prepare('SELECT * FROM pages ORDER BY url').all() as unknown as PageProgress[];
  } finally {
    database.close();
  }

  const counts = {
    pending: 0,
    in_progress: 0,
    scanned: 0,
    failed: 0,
    excluded: 0,
  };
  const findings = new Set<string>();

  for (const page of pages) {
    counts[page.status]++;
    if (page.status !== 'scanned') {
      continue;
    }

    if (!page.findings_file || !/^findings\/[a-f0-9]{64}\.json$/.test(page.findings_file)) {
      throw new Error(`Invalid saved findings reference for ${page.url}`);
    }

    const payload = await readFile(path.join(directory, page.findings_file));
    const digest = createHash('sha256').update(payload).digest('hex');
    const saved = JSON.parse(payload.toString('utf8'));

    if (
      page.findings_file !== `findings/${digest}.json` ||
      saved.schemaVersion !== 1 ||
      saved.scanId !== scanId ||
      saved.url !== page.url ||
      !saved.findings
    ) {
      throw new Error(`Invalid saved findings for ${page.url}`);
    }
    findings.add(page.findings_file);
  }

  if (
    manifest.findingsCount !== findings.size ||
    (Object.keys(counts) as (keyof typeof counts)[]).some(
      status => manifest.pages?.[status] !== counts[status],
    )
  ) {
    throw new Error('Checkpoint counts do not match retained progress and findings.');
  }

  consoleLogger.info(
    `Resume checkpoint validated: scanId=${scanId}, checkpointId=${manifest.checkpointId}, outcomes=${manifest.outcomeCount}, ` +
    `scanned=${counts.scanned}, failed=${counts.failed}, pending=${counts.pending}, interrupted=${counts.in_progress}, ` +
    `excluded=${counts.excluded}, findings=${findings.size}.`,
  );

  return {
    configuration,
    manifest,
    discovery,
    pages,
    directory,
    workingDirectory: path.join(scanDirectory, 'working'),
  };
}

/** Prepare all stores before replacing working/. Published snapshots remain untouched. */
export async function restoreLocalCheckpoint(checkpoint: LocalCheckpoint): Promise<void> {
  const {
    configuration,
    directory,
    workingDirectory,
    pages,
    discovery,
  } = checkpoint;
  const staging = path.join(configuration.checkpoint.directory, `.restore-${randomUUID()}.tmp`);
  const previous = `${workingDirectory}.${randomUUID()}.previous`;
  let previousMoved = false;
  let queue: ScanDiscoveryQueue | undefined;

  try {
    await mkdir(path.join(staging, 'findings'), { recursive: true, mode: 0o700 });
    await copyFile(path.join(directory, 'progress.sqlite'), path.join(staging, 'progress.sqlite'));

    for (const page of pages.filter(page => page.status === 'scanned')) {
      const findingsFile = page.findings_file;
      if (!findingsFile) throw new Error(`Missing saved findings reference for ${page.url}`);
      await copyFile(
        path.join(directory, findingsFile),
        path.join(staging, findingsFile),
      );
    }

    // Intelligent's second queue holds links found on main-queue pages and subsequent linked pages.
    const [mainCrawlQueueSnapshot, discoveredLinksQueueSnapshot] = discovery.queues;
    queue = await ScanDiscoveryQueue.open(
      configuration.scanId,
      staging,
      mainCrawlQueueSnapshot.name,
      discoveredLinksQueueSnapshot?.name,
    );

    await queue.restore(discovery, pages);
    await queue.close();
    queue = undefined;

    try {
      await rename(workingDirectory, previous);
      previousMoved = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    try {
      await rename(staging, workingDirectory);
    } catch (error) {
      if (previousMoved) await rename(previous, workingDirectory);
      throw error;
    }

    await rm(previous, { recursive: true, force: true });
    consoleLogger.info(
      `Resume working state restored: scanId=${configuration.scanId}, checkpointId=${checkpoint.manifest.checkpointId}, workingDirectory=${workingDirectory}.`,
    );
  } finally {
    await queue?.close();
    await rm(staging, { recursive: true, force: true });
  }
}
