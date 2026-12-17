import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { collectIssueScreenshotPaths, copyIssueScreenshots } from './checkpointIssueScreenshots.js';
import type { PageCaptureEntry } from '../crawlers/pageCapture.js';
import { retainPageCapture } from './checkpointPageCaptures.js';
import {
  RESUME_SCHEMA_VERSION,
  RESUME_SQLITE_SCHEMA_VERSION,
  UNVERSIONED_SQLITE_SCHEMA_VERSION,
} from './resumeSchemaVersion.js';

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
export class CheckpointProgressTracker {
  private scanTimerStartedAt: number | undefined;
  private retainedDurationMs = 0;

  private constructor(
    private readonly database: DatabaseSync,
    private readonly scanId: string,
    readonly temporaryScanStateDirectory: string,
  ) {}

  failure: Error | undefined;

  /** Read a validated checkpoint for reporting without changing its database. */
  static openReadOnly(scanId: string, directory: string): CheckpointProgressTracker {
    const database = new DatabaseSync(path.join(directory, 'progress.sqlite'), { readOnly: true });

    try {
      const metadata = database.prepare('SELECT * FROM scan_metadata').get();

      if (metadata?.scan_id !== scanId) {
        throw new Error('Progress database belongs to a different scan ID.');
      }

      const tracker = new CheckpointProgressTracker(database, scanId, directory);
      tracker.retainedDurationMs = Number(metadata.active_duration_ms ?? 0);

      return tracker;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  static async open(
    scanId: string,
    temporaryScanStateDirectory: string,
  ): Promise<CheckpointProgressTracker> {
    await mkdir(path.join(temporaryScanStateDirectory, 'findings'), {
      recursive: true,
      mode: 0o700,
    });

    const database = new DatabaseSync(path.join(temporaryScanStateDirectory, 'progress.sqlite'));

    try {
      const databaseSchemaVersion = database.prepare('PRAGMA user_version').get()?.user_version;
      const isSupportedDatabaseSchemaVersion =
        databaseSchemaVersion === UNVERSIONED_SQLITE_SCHEMA_VERSION ||
        databaseSchemaVersion === RESUME_SQLITE_SCHEMA_VERSION;

      if (!isSupportedDatabaseSchemaVersion) {
        throw new Error(`Unsupported progress database schema: ${databaseSchemaVersion}`);
      }

      database.exec(`
        CREATE TABLE IF NOT EXISTS scan_metadata (
          scan_id TEXT NOT NULL PRIMARY KEY,
          active_duration_ms INTEGER NOT NULL DEFAULT 0,
          started_at TEXT
        );
        CREATE TABLE IF NOT EXISTS pages (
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

      const savedIdentity = database.prepare('SELECT scan_id FROM scan_metadata').get();

      if (savedIdentity && savedIdentity.scan_id !== scanId) {
        throw new Error('Progress database belongs to a different scan ID.');
      }

      const metadataColumns = database.prepare('PRAGMA table_info(scan_metadata)').all();

      if (!metadataColumns.some(column => column.name === 'active_duration_ms')) {
        database.exec(
          'ALTER TABLE scan_metadata ADD COLUMN active_duration_ms INTEGER NOT NULL DEFAULT 0',
        );
      }

      if (!metadataColumns.some(column => column.name === 'started_at')) {
        database.exec('ALTER TABLE scan_metadata ADD COLUMN started_at TEXT');
      }

      database.prepare('INSERT OR IGNORE INTO scan_metadata (scan_id) VALUES (?)').run(scanId);
      database.exec(`PRAGMA user_version = ${RESUME_SQLITE_SCHEMA_VERSION}`);

      const tracker = new CheckpointProgressTracker(database, scanId, temporaryScanStateDirectory);
      tracker.retainedDurationMs = Number(
        database.prepare('SELECT active_duration_ms FROM scan_metadata').get()
          ?.active_duration_ms ?? 0,
      );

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

  discover(url: string): void {
    this.write(() =>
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

    this.write(() =>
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

  /** Write findings first; the caller commits success only after claiming a scan slot. */
  async saveFindings(
    url: string,
    actualUrl: string,
    httpStatus: number,
    findings: unknown,
    screenshotSourceDirectory = this.temporaryScanStateDirectory,
    pageCapture?: PageCaptureEntry,
  ): Promise<SavedFindings> {
    if (this.failure) {
      throw this.failure;
    }

    const scannedAt = new Date().toISOString();
    let temporaryPath: string | undefined;

    try {
      await copyIssueScreenshots(
        screenshotSourceDirectory,
        this.temporaryScanStateDirectory,
        collectIssueScreenshotPaths(findings),
      );
      const retainedPageCapture = pageCapture
        ? await retainPageCapture(
            pageCapture,
            this.temporaryScanStateDirectory,
            this.temporaryScanStateDirectory,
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
      const destination = path.join(this.temporaryScanStateDirectory, findingsFile);

      temporaryPath = `${destination}.${randomUUID()}.tmp`;

      const handle = await open(temporaryPath, 'wx', 0o600);

      try {
        await handle.writeFile(payload);
        await handle.sync();
      } finally {
        await handle.close();
      }

      await rename(temporaryPath, destination);

      return { url, actualUrl, httpStatus, scannedAt, findingsFile };
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));

      throw this.failure;
    } finally {
      if (temporaryPath) {
        await rm(temporaryPath, { force: true }).catch(() => {});
      }
    }
  }

  markScanned(saved: SavedFindings): void {
    this.discover(saved.url);

    this.write(() =>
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

    this.write(() =>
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

    this.write(() =>
      this.database
        .prepare('UPDATE scan_metadata SET started_at = COALESCE(started_at, ?) WHERE scan_id = ?')
        .run(new Date().toISOString(), this.scanId),
    );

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
    const value = this.database.prepare('SELECT * FROM scan_metadata').get()?.started_at;
    return typeof value === 'string' ? new Date(value) : undefined;
  }

  stopScanTimer(): void {
    this.retainedDurationMs = this.getActiveScanDurationMs();
    this.scanTimerStartedAt = undefined;
    this.saveScanDuration();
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
      await readFile(path.join(this.temporaryScanStateDirectory, page.findings_file), 'utf8'),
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
    await backup(this.database, destination);
  }

  close(): void {
    if (this.database.isOpen) this.database.close();
  }
}
