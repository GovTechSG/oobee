import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { StatementResultingChanges } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { collectIssueScreenshotPaths, copyIssueScreenshots } from './pageCaptureFiles/checkpointIssueScreenshots.js';
import type { PageCaptureEntry } from '../crawlers/pageCapture.js';
import { retainPageCapture } from './pageCaptureFiles/checkpointHtmlPageAndFullScreenshotCaptures.js';
import { RESUME_SCHEMA_VERSION, RESUME_SQLITE_SCHEMA_VERSION } from './resumeSchemaVersion.js';
import { CheckpointFileIntegrityError, writeCheckpointFile } from './checkpointFileStorage.js';
import { CheckpointScanAttemptHistory, type CheckpointScanHistory } from './checkpointScanAttemptHistory.js';

export type PageProgressStatus = 'pending' | 'in_progress' | 'scanned' | 'failed' | 'excluded';

export type PageProgress = {
  url: string;
  status: PageProgressStatus;
  attempts: number;
  http_status: number | null;
  reason: string | null;
  actual_url: string | null;
  findings_file: string | null;
  scanned_at: string | null;
  updated_at: string;
};

type SavedFindings = {
  url: string;
  actualUrl: string;
  httpStatus: number;
  scannedAt: string;
  findingsFile: string;
};

/** One local database per scan. Crawlee remains responsible for its work queue. */
export class CheckpointScanPageProgressTracker {
  private scanTimerStartedAt: number | undefined;
  private retainedDurationMs = 0;
  private attemptStartingDurationMs = 0;
  private readonly scanAttemptHistory: CheckpointScanAttemptHistory;

  private constructor(
    private readonly database: DatabaseSync,
    private readonly scanId: string,
    readonly temporaryScanStateDirectory: string,
    readonly sharedAssetsDirectory: string,
  ) {
    this.scanAttemptHistory = new CheckpointScanAttemptHistory(database);
  }

  failure: Error | undefined;

  /** Read a validated checkpoint for reporting without changing its database. */
  static openReadOnly(
    scanId: string,
    directory: string,
    sharedAssetsDirectory: string,
  ): CheckpointScanPageProgressTracker {
    const database = new DatabaseSync(path.join(directory, 'progress.sqlite'), { readOnly: true });

    try {
      const metadata = database
        .prepare('SELECT scan_id, active_duration_ms, started_at FROM scan_metadata')
        .get();

      if (metadata?.scan_id !== scanId) {
        throw new Error('Progress database belongs to a different scan ID.');
      }

      const tracker = new CheckpointScanPageProgressTracker(
        database,
        scanId,
        directory,
        sharedAssetsDirectory,
      );
      tracker.retainedDurationMs = Number(metadata.active_duration_ms);

      return tracker;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  static async open(
    scanId: string,
    temporaryScanStateDirectory: string,
    sharedAssetsDirectory: string,
  ): Promise<CheckpointScanPageProgressTracker> {
    await mkdir(path.join(sharedAssetsDirectory, 'findings'), {
      recursive: true,
      mode: 0o700,
    });
    await mkdir(temporaryScanStateDirectory, { recursive: true, mode: 0o700 });

    const databasePath = path.join(temporaryScanStateDirectory, 'progress.sqlite');
    const isNewProgressDatabase = !existsSync(databasePath);
    const database = new DatabaseSync(databasePath);

    try {
      const databaseSchemaVersion = database.prepare('PRAGMA user_version').get()?.user_version;
      const isSupportedDatabaseSchemaVersion =
        isNewProgressDatabase || databaseSchemaVersion === RESUME_SQLITE_SCHEMA_VERSION;

      if (!isSupportedDatabaseSchemaVersion) {
        throw new Error(`Unsupported progress database schema: ${databaseSchemaVersion}`);
      }

      if (isNewProgressDatabase) {
        database.exec(`
        CREATE TABLE scan_metadata (
          scan_id TEXT NOT NULL PRIMARY KEY,
          active_duration_ms INTEGER NOT NULL DEFAULT 0,
          started_at TEXT
        );
        CREATE TABLE pages (
          url TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'scanned', 'failed', 'excluded')),
          attempts INTEGER NOT NULL DEFAULT 0,
          http_status INTEGER,
          reason TEXT,
          actual_url TEXT,
          findings_file TEXT,
          scanned_at TEXT,
          updated_at TEXT NOT NULL,
          CHECK (status != 'scanned' OR findings_file IS NOT NULL)
        );
      `);
        CheckpointScanAttemptHistory.createTables(database);
      }

      const savedIdentity = database.prepare('SELECT scan_id FROM scan_metadata').get();

      if (savedIdentity && savedIdentity.scan_id !== scanId) {
        throw new Error('Progress database belongs to a different scan ID.');
      }

      database.prepare('INSERT OR IGNORE INTO scan_metadata (scan_id) VALUES (?)').run(scanId);
      if (isNewProgressDatabase) {
        database.exec(`PRAGMA user_version = ${RESUME_SQLITE_SCHEMA_VERSION}`);
      }

      const savedTiming = database.prepare('SELECT active_duration_ms, started_at FROM scan_metadata').get()!;
      const tracker = new CheckpointScanPageProgressTracker(
        database,
        scanId,
        temporaryScanStateDirectory,
        sharedAssetsDirectory,
      );
      tracker.retainedDurationMs = Number(savedTiming.active_duration_ms);

      return tracker;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private write<T>(operation: () => T): T {
    if (this.failure) throw this.failure;

    try {
      return operation();
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      throw this.failure;
    }
  }

  private writeTransaction<T>(operation: () => T): T {
    return this.write(() => {
      this.database.exec('SAVEPOINT checkpoint_progress');
      try {
        const result = operation();
        this.database.exec('RELEASE checkpoint_progress');
        return result;
      } catch (error) {
        this.database.exec('ROLLBACK TO checkpoint_progress; RELEASE checkpoint_progress');
        throw error;
      }
    });
  }

  private writePageProgress(url: string, operation: () => StatementResultingChanges): void {
    this.writeTransaction(() => {
      const result = operation();
      if (Number(result.changes) > 0) this.scanAttemptHistory.recordPageOutcome(url);
    });
  }

  discover(url: string): void {
    this.writePageProgress(url, () =>
      this.database
        .prepare(
          `
      INSERT OR IGNORE INTO pages (url, status, updated_at) VALUES (?, 'pending', ?)
    `,
        )
        .run(url, new Date().toISOString()),
    );
  }

  beginAttempt(url: string): void {
    this.discover(url);

    this.writePageProgress(url, () =>
      this.database
        .prepare(
          `
      UPDATE pages SET status = 'in_progress', attempts = attempts + 1,
        http_status = NULL, reason = NULL, updated_at = ?
      WHERE url = ? AND status != 'scanned'
    `,
        )
        .run(new Date().toISOString(), url),
    );
  }

  /** The crawler reserves a slot before writing and commits success after the files are durable. */
  async saveFindings(
    url: string,
    actualUrl: string,
    httpStatus: number,
    findings: unknown,
    screenshotSourceDirectory = this.sharedAssetsDirectory,
    pageCapture?: PageCaptureEntry,
  ): Promise<SavedFindings> {
    if (this.failure) {
      throw this.failure;
    }

    const scannedAt = new Date().toISOString();

    try {
      await copyIssueScreenshots(
        screenshotSourceDirectory,
        this.sharedAssetsDirectory,
        collectIssueScreenshotPaths(findings),
      );
      const retainedPageCapture = pageCapture
        ? await retainPageCapture(
            pageCapture,
            this.temporaryScanStateDirectory,
            this.sharedAssetsDirectory,
          )
        : undefined;

      const payload = `${JSON.stringify({
        schemaVersion: RESUME_SCHEMA_VERSION,
        scanId: this.scanId,
        url,
        actualUrl,
        httpStatus,
        scannedAt,
        findings,
        ...(retainedPageCapture && { pageCapture: retainedPageCapture }),
      })}\n`;
      const digest = createHash('sha256').update(payload).digest('hex');
      const findingsFile = `findings/${digest}.json`;
      await writeCheckpointFile(this.sharedAssetsDirectory, findingsFile, Buffer.from(payload));

      return { url, actualUrl, httpStatus, scannedAt, findingsFile };
    } catch (error) {
      const findingsError = error instanceof Error ? error : new Error(String(error));
      const isSharedCheckpointStoreCorrupted =
        error instanceof CheckpointFileIntegrityError &&
        path.resolve(error.directory) === path.resolve(this.sharedAssetsDirectory);

      if (isSharedCheckpointStoreCorrupted) {
        this.failure = findingsError;
        throw this.failure;
      }

      // A page's files can fail without invalidating other accepted results.
      // If recording this failure in SQLite fails, write() still stops the scan.
      this.recordFailure(url, httpStatus, `Failed to save page findings: ${findingsError.message}`, actualUrl);
      throw findingsError;
    }
  }

  markScanned(saved: SavedFindings): void {
    this.discover(saved.url);

    this.writePageProgress(saved.url, () =>
      this.database
        .prepare(
          `
      UPDATE pages SET status = 'scanned', http_status = ?, reason = NULL,
        actual_url = ?, findings_file = ?, scanned_at = ?, updated_at = ?
      WHERE url = ? AND status != 'scanned'
    `,
        )
        .run(
          saved.httpStatus,
          saved.actualUrl,
          saved.findingsFile,
          saved.scannedAt,
          saved.scannedAt,
          saved.url,
        ),
    );
  }

  recordFailure(url: string, httpStatus: number, reason: string, actualUrl = url): void {
    this.recordOutcome(
      url,
      httpStatus === 410 ? 'excluded' : 'failed',
      httpStatus,
      reason,
      actualUrl,
    );
  }

  recordExclusion(url: string, httpStatus: number, reason: string, actualUrl = url): void {
    this.recordOutcome(url, 'excluded', httpStatus, reason, actualUrl);
  }

  private recordOutcome(
    url: string,
    status: 'failed' | 'excluded',
    httpStatus: number,
    reason: string,
    actualUrl: string,
  ): void {
    this.discover(url);

    this.writePageProgress(url, () =>
      this.database
        .prepare(
          `
      UPDATE pages SET status = ?, http_status = ?, reason = ?, actual_url = ?, updated_at = ?
      WHERE url = ? AND status != 'scanned'
    `,
        )
        .run(status, httpStatus, reason, actualUrl, new Date().toISOString(), url),
    );
  }

  getPages(): PageProgress[] {
    return this.database
      .prepare('SELECT * FROM pages ORDER BY url')
      .all() as unknown as PageProgress[];
  }

  startScanTimer(): void {
    if (this.scanTimerStartedAt !== undefined) {
      return;
    }

    const now = new Date().toISOString();
    this.writeTransaction(() => {
      this.scanAttemptHistory.start(now);
      this.database
        .prepare('UPDATE scan_metadata SET started_at = COALESCE(started_at, ?) WHERE scan_id = ?')
        .run(now, this.scanId);
    });

    this.attemptStartingDurationMs = this.retainedDurationMs;
    this.scanTimerStartedAt = performance.now();
  }

  getActiveScanDurationMs(): number {
    return (
      this.retainedDurationMs +
      (this.scanTimerStartedAt === undefined
        ? 0
        : Math.max(0, Math.floor(performance.now() - this.scanTimerStartedAt)))
    );
  }

  getScanStartedAt(): Date | undefined {
    const value = this.database.prepare('SELECT started_at FROM scan_metadata').get()?.started_at;
    return typeof value === 'string' ? new Date(value) : undefined;
  }

  stopScanTimer(): void {
    if (this.scanTimerStartedAt === undefined) return;

    this.retainedDurationMs = this.getActiveScanDurationMs();
    this.scanTimerStartedAt = undefined;
    this.saveScanDuration();
    this.write(() => this.scanAttemptHistory.capture(
      this.retainedDurationMs - this.attemptStartingDurationMs, true,
    ));
  }

  getScanAttemptHistory(): CheckpointScanHistory | undefined {
    return this.scanAttemptHistory.getReportHistory();
  }

  private saveScanDuration(): void {
    this.write(() =>
      this.database
        .prepare('UPDATE scan_metadata SET active_duration_ms = ? WHERE scan_id = ?')
        .run(this.getActiveScanDurationMs(), this.scanId),
    );
  }

  async readFindings(page: PageProgress): Promise<Record<string, unknown> & { pageTitle: string }> {
    return (await this.readSavedPageResult(page)).findings;
  }

  async readSavedPageResult(page: PageProgress): Promise<{
    findings: Record<string, unknown> & { pageTitle: string };
    pageCapture?: PageCaptureEntry;
  }> {
    if (!page.findings_file || !/^findings\/[a-f0-9]{64}\.json$/.test(page.findings_file)) {
      throw new Error(`Invalid saved findings reference for ${page.url}`);
    }

    const payload = JSON.parse(
      await readFile(path.join(this.sharedAssetsDirectory, page.findings_file), 'utf8'),
    );
    if (
      payload.schemaVersion !== RESUME_SCHEMA_VERSION ||
      payload.scanId !== this.scanId ||
      payload.url !== page.url ||
      !payload.findings
    ) {
      throw new Error(`Invalid saved findings for ${page.url}`);
    }

    return payload;
  }

  getPage(url: string): PageProgress | undefined {
    return this.database.prepare('SELECT * FROM pages WHERE url = ?').get(url) as
      | PageProgress
      | undefined;
  }

  async saveSnapshot(destination: string): Promise<void> {
    if (this.failure) {
      throw this.failure;
    }

    this.saveScanDuration();
    this.write(() => this.scanAttemptHistory.capture(
      this.getActiveScanDurationMs() - this.attemptStartingDurationMs,
    ));
    await backup(this.database, destination);
  }

  close(): void {
    if (this.database.isOpen) this.database.close();
  }
}
