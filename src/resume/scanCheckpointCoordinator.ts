import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { consoleLogger } from '../logs.js';
import type { AutoscaledPool } from 'crawlee';
import type { ScanDiscoveryQueue } from './pageDiscovery/scanDiscoveryQueue.js';
import type { PageProgress, PageProgressStatus, CheckpointScanPageProgressTracker } from './checkpointScanPageProgressTracker.js';
import type { SavedScanConfiguration } from './configuration/savedScanConfiguration.js';
import { RESUME_SCHEMA_VERSION } from './resumeSchemaVersion.js';
import { collectIssueScreenshotPaths, validateIssueScreenshots } from './pageCaptureFiles/checkpointIssueScreenshots.js';
import { getPageCapturePaths, validatePageCaptures } from './pageCaptureFiles/checkpointHtmlPageAndFullScreenshotCaptures.js';
import { readCheckpointFile } from './checkpointFileStorage.js';
import { PageCaptureRootDirectory } from '../constants/scanCapturePaths.js';
import type { PageCaptureEntry } from '../crawlers/pageCapture.js';

type CheckpointPool = Pick<AutoscaledPool, 'pause' | 'resume' | 'abort' | 'currentConcurrency'>;

export type CheckpointManifest = {
  // Shared version for the resume JSON bundle; SQLite is versioned separately.
  schemaVersion: typeof RESUME_SCHEMA_VERSION;
  scanId: string;
  checkpointId: string;
  createdAt: string;
  reason: 'initial' | 'periodic' | 'final';
  outcomeCount: number;
  pages: Record<PageProgressStatus, number>;
  findingsCount: number;
};

export type LatestCheckpoint = {
  schemaVersion: typeof RESUME_SCHEMA_VERSION;
  scanId: string;
  checkpointId: string;
  checkpointDirectory: string;
  publishedAt: string;
  outcomeCount: number;
};

/** One worker owns a scan. Call publication only while crawler work is idle. */
export class ScanCheckpointCoordinator {
  private outcomeCount = 0;
  private publishedOutcomeCount = 0;
  private publication: Promise<void> | undefined;
  private finishing = false;
  private publishedAssetFiles: Set<string>;
  private publishedCheckpointId: string | undefined;
  failure: Error | undefined;

  constructor(
    private readonly configuration: SavedScanConfiguration,
    private readonly progress: CheckpointScanPageProgressTracker,
    private readonly discovery: ScanDiscoveryQueue,
    restoredOutcomeCount?: number,
    restoredAssetFiles: readonly string[] = [],
    restoredCheckpointId?: string,
  ) {
    this.publishedAssetFiles = new Set(restoredAssetFiles);
    this.publishedCheckpointId = restoredCheckpointId;
    this.restored = restoredOutcomeCount !== undefined;
    this.outcomeCount = restoredOutcomeCount ?? 0;
    this.publishedOutcomeCount = this.outcomeCount;
    if (
      !Number.isSafeInteger(configuration.checkpointEveryOutcomes) ||
      configuration.checkpointEveryOutcomes < 1
    ) {
      throw new Error('Checkpoint interval must be a positive integer.');
    }
  }

  private readonly restored: boolean;
  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;
    // Keep the published restore point until new outcomes or finalization.
    if (!this.restored) {
      await this.publishCheckpoint('initial');
    }
    this.initialized = true;
  }

  limitConcurrencyToCheckpointInterval(requestedConcurrency: number): number {
    const effectiveConcurrency = Math.min(requestedConcurrency, this.configuration.checkpointEveryOutcomes);
    if (effectiveConcurrency < requestedConcurrency) {
      consoleLogger.info(
        `Checkpoint concurrency capped: scanId=${this.configuration.scanId}, requested=${requestedConcurrency}, ` +
        `effective=${effectiveConcurrency}, interval=${this.configuration.checkpointEveryOutcomes}. ` +
        `Concurrency cannot be higher than the checkpoint interval of ${this.configuration.checkpointEveryOutcomes} page outcomes; ` +
        `using ${effectiveConcurrency} instead of ${requestedConcurrency}.`,
      );
    }
    return effectiveConcurrency;
  }

  /** Do not await from a handler: pause must let that handler return to Crawlee. */
  recordOutcome(pool: CheckpointPool, canResume: () => boolean): void {
    if (this.failure) {
      return;
    }
    this.outcomeCount++;

    if (
      this.finishing ||
      this.publication ||
      !canResume() ||
      this.outcomeCount - this.publishedOutcomeCount < this.configuration.checkpointEveryOutcomes
    ) {
      return;
    }

    this.publication = (async () => {
      consoleLogger.info(
        `Checkpoint requested: scanId=${this.configuration.scanId}, outcomes=${this.outcomeCount}, ` +
        `interval=${this.configuration.checkpointEveryOutcomes}, activeRequests=${pool.currentConcurrency}; pausing new crawl tasks.`,
      );
      await pool.pause();
      await this.waitForIdle(pool);
      consoleLogger.info(
        `Checkpoint drain complete: scanId=${this.configuration.scanId}, outcomes=${this.outcomeCount}; publishing checkpoint.`,
      );
      await this.publishCheckpoint('periodic');
      if (!this.finishing && canResume()) {
        pool.resume();
      }
    })()
      .catch(async error => {
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.progress.failure = this.failure;
        await pool.abort().catch(() => {});
      })
      .finally(() => {
        this.publication = undefined;
      });
  }

  async waitForPublication(): Promise<void> {
    await this.publication;
    if (this.failure) {
      throw this.failure;
    }
  }

  async finish(pool?: CheckpointPool): Promise<void> {
    this.finishing = true;
    await this.waitForPublication();
    if (pool) {
      await this.waitForIdle(pool);
    }
    this.progress.stopScanTimer();
    await this.publishCheckpoint('final');
  }

  /** Drain an intelligent crawl phase before its orchestrator starts the next one. */
  async waitForIdle(pool: CheckpointPool): Promise<void> {
    // abort() can resolve crawler.run() before active request handlers finish.
    const deadline = Date.now() + 120_000;
    while (pool.currentConcurrency > 0) {
      if (Date.now() >= deadline) {
        throw new Error('Cannot checkpoint while crawl requests are still active.');
      }
      await setTimeout(50);
    }
  }

  private async publishCheckpoint(reason: CheckpointManifest['reason']): Promise<void> {
    if (this.progress.failure) {
      throw this.progress.failure;
    }

    const { scanId } = this.configuration;
    const scanDirectory = this.configuration.checkpoint.directory;
    const checkpointId = `C${this.outcomeCount}-${randomUUID()}`;
    const relativeDirectory = `checkpoint.snapshots/${checkpointId}`;
    const destination = path.join(scanDirectory, relativeDirectory);
    const staging = path.join(scanDirectory, 'checkpoint.snapshots', `.${checkpointId}.tmp`);
    const pointerTemporaryPath = path.join(scanDirectory, `.latest-${randomUUID()}.tmp`);

    await mkdir(path.join(scanDirectory, 'checkpoint.snapshots'), { recursive: true, mode: 0o700 });
    await mkdir(staging, { mode: 0o700 });

    try {
      const discoverySnapshot = await this.discovery.saveState();
      if (discoverySnapshot.scanId !== scanId) {
        throw new Error('Discovery state belongs to a different scan ID.');
      }

      await this.writeJson(path.join(staging, 'scan-config.json'), this.configuration);
      await this.writeJson(path.join(staging, 'crawlee-queues.json'), discoverySnapshot);
      const databasePath = path.join(staging, 'progress.sqlite');
      await this.progress.saveSnapshot(databasePath);
      await this.syncFile(databasePath);
      // Read references from the backup itself, never from a newer live database.
      const snapshotDatabase = new DatabaseSync(databasePath, { readOnly: true });
      let pages: PageProgress[];

      try {
        const identity = snapshotDatabase.prepare('SELECT scan_id FROM scan_metadata').get();
        if (identity?.scan_id !== scanId) {
          throw new Error('Progress database belongs to a different scan ID.');
        }

        pages = snapshotDatabase.prepare('SELECT * FROM pages').all() as unknown as PageProgress[];
      } finally {
        snapshotDatabase.close();
      }

      const counts: CheckpointManifest['pages'] = {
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
        findings.add(page.findings_file);
      }
      const issueScreenshotPaths = new Set<string>();
      const pageCaptures: PageCaptureEntry[] = [];

      for (const file of findings) {
        const content = await readCheckpointFile(this.progress.sharedAssetsDirectory, file, path.parse(file).name);
        const payload = JSON.parse(content.toString('utf8'));
        if (payload.pageCapture) pageCaptures.push(payload.pageCapture);
        for (const screenshotPath of collectIssueScreenshotPaths(payload.findings)) {
          issueScreenshotPaths.add(screenshotPath);
        }
      }

      await validateIssueScreenshots(this.progress.sharedAssetsDirectory, issueScreenshotPaths);
      await validatePageCaptures(this.progress.sharedAssetsDirectory, pageCaptures);

      const referencedAssetFiles = [
        ...new Set([...findings, ...issueScreenshotPaths, ...pageCaptures.flatMap(getPageCapturePaths)]),
      ].sort();
      const manifest: CheckpointManifest = {
        schemaVersion: RESUME_SCHEMA_VERSION,
        scanId,
        checkpointId,
        createdAt: new Date().toISOString(),
        reason,
        outcomeCount: this.outcomeCount,
        pages: counts,
        findingsCount: findings.size,
      };
      await this.writeJson(path.join(staging, 'checkpoint.json'), manifest);
      await rename(staging, destination);
      const latest: LatestCheckpoint = {
        schemaVersion: RESUME_SCHEMA_VERSION,
        scanId,
        checkpointId,
        checkpointDirectory: relativeDirectory,
        publishedAt: new Date().toISOString(),
        outcomeCount: manifest.outcomeCount,
      };
      await this.writeJson(pointerTemporaryPath, latest);
      await rename(pointerTemporaryPath, path.join(scanDirectory, 'latest.json'));
      // The wrapper copies these exact files after the matching publication marker.
      // Emit for every checkpoint, including seed/final checkpoints without new assets.
      const newAssets = referencedAssetFiles
        .filter(relativePath => !this.publishedAssetFiles.has(relativePath))
        .map(relativePath => ({
          relativePath,
          filePath: path.join(scanDirectory, relativePath),
        }));
      consoleLogger.info('Checkpoint files available', {
        event: 'checkpoint.assets',
        scanId,
        checkpointId,
        previousCheckpointId: this.publishedCheckpointId ?? null,
        latestCheckpoint: latest,
        checkpointSnapshotFiles: ['checkpoint.json', 'scan-config.json', 'progress.sqlite', 'crawlee-queues.json']
          .map(file => ({
            relativePath: `${relativeDirectory}/${file}`,
            filePath: path.join(destination, file),
          })),
        assets: newAssets,
      });
      this.publishedAssetFiles = new Set(referencedAssetFiles);
      this.publishedCheckpointId = checkpointId;
      this.publishedOutcomeCount = manifest.outcomeCount;
      // The pool is drained and accepted captures are retained in the shared store.
      await rm(path.join(this.progress.temporaryScanStateDirectory, PageCaptureRootDirectory), { recursive: true, force: true })
        .catch(error => consoleLogger.warn(`Could not remove temporary page captures: ${String(error)}`));
      consoleLogger.info(
        `Checkpoint published: ${checkpointId}; scanId=${scanId}, outcomes=${manifest.outcomeCount}, scanned=${counts.scanned}, findings=${findings.size}, reason=${reason}`,
      );
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      await rm(pointerTemporaryPath, { force: true }).catch(() => {});
    }
  }

  private async writeJson(destination: string, value: unknown): Promise<void> {
    const handle = await open(destination, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async syncFile(file: string): Promise<void> {
    const handle = await open(file, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
