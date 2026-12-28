import type { DatabaseSync } from 'node:sqlite';
import type { PageProgressStatus } from './checkpointScanPageProgressTracker.js';

export type ScanAttemptPageOutcome = {
  url: string;
  previousStatus: PageProgressStatus | null;
  status: PageProgressStatus;
  httpStatus: number | null;
  reason: string | null;
  actualUrl: string | null;
  updatedAt: string;
  // Derived from accepted findings only when writing reports.
  wcagMustFix?: string[];
  newWcagMustFix?: string[];
  wcagGoodToFix?: string[];
  newWcagGoodToFix?: string[];
  wcagNeedsReview?: string[];
  newWcagNeedsReview?: string[];
  wcagPassedChecks?: string[];
  newWcagPassedChecks?: string[];
};

export type CheckpointScanAttempt = {
  attemptNumber: number;
  kind: 'initial' | 'resume';
  state: 'running' | 'finished' | 'interrupted';
  startedAt: string;
  capturedAt: string;
  finishedAt: string | null;
  activeDurationMs: number;
  retainedSuccessfulPages: number;
  pages: Record<PageProgressStatus, number>;
  pageOutcomes: ScanAttemptPageOutcome[];
};

export type CheckpointScanHistory = {
  attempts: CheckpointScanAttempt[];
};

/** Store one outcome per URL per invocation; findings and screenshots stay in their existing stores. */
export class CheckpointScanAttemptHistory {
  private currentScanRunNumber: number | undefined;

  constructor(private readonly database: DatabaseSync) {
    CheckpointScanAttemptHistory.validateSchema(database);
  }

  static validateSchema(database: DatabaseSync): void {
    try {
      database
        .prepare(
          `SELECT scan_run_number, kind, state, started_at, captured_at,
        finished_at, active_duration_ms, retained_successes FROM checkpoint_scan_runs LIMIT 0`,
        )
        .all();
      database
        .prepare(
          `SELECT scan_run_number, url, previous_status, status,
        http_status, reason, actual_url, updated_at FROM checkpoint_page_outcome_history LIMIT 0`,
        )
        .all();
    } catch {
      throw new Error(
        'Checkpoint scan history schema is missing or invalid. Start a fresh checkpoint-enabled scan.',
      );
    }
  }

  static createTables(database: DatabaseSync): void {
    database.exec(`
      CREATE TABLE checkpoint_scan_runs (
        scan_run_number INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('initial', 'resume')),
        state TEXT NOT NULL CHECK (state IN ('running', 'finished', 'interrupted')),
        started_at TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        finished_at TEXT,
        active_duration_ms INTEGER NOT NULL DEFAULT 0,
        retained_successes INTEGER NOT NULL
      );
      CREATE TABLE checkpoint_page_outcome_history (
        scan_run_number INTEGER NOT NULL,
        url TEXT NOT NULL,
        previous_status TEXT CHECK (previous_status IN ('pending', 'in_progress', 'scanned', 'failed', 'excluded')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'scanned', 'failed', 'excluded')),
        http_status INTEGER,
        reason TEXT,
        actual_url TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scan_run_number, url)
      );
    `);
  }

  /** Called once when the crawl timer starts, including Intelligent's two phases. */
  start(now: string): void {
    if (this.currentScanRunNumber !== undefined) {
      return;
    }

    // An unfinished invocation ends at its last saved checkpoint, not at this resume's start time.
    this.database
      .prepare("UPDATE checkpoint_scan_runs SET state = 'interrupted' WHERE state = 'running'")
      .run();

    const earlierAttempts = Number(
      this.database.prepare('SELECT COUNT(*) AS count FROM checkpoint_scan_runs').get()!.count,
    );

    const retainedSuccesses = Number(
      this.database.prepare("SELECT COUNT(*) AS count FROM pages WHERE status = 'scanned'").get()!
        .count,
    );

    const added = this.database
      .prepare(
        `
      INSERT INTO checkpoint_scan_runs (kind, state, started_at, captured_at, retained_successes)
      VALUES (?, 'running', ?, ?, ?)
    `,
      )
      .run(earlierAttempts === 0 ? 'initial' : 'resume', now, now, retainedSuccesses);
    const scanRunNumber = Number(added.lastInsertRowid);

    // Keep all unfinished work from the restored checkpoint, including URLs not retried this time.
    this.database
      .prepare(
        `
      INSERT INTO checkpoint_page_outcome_history
        (scan_run_number, url, previous_status, status, http_status, reason, actual_url, updated_at)
      SELECT ?, url, status, status, http_status, reason, actual_url, updated_at
      FROM pages WHERE status != 'scanned'
    `,
      )
      .run(scanRunNumber);
    this.currentScanRunNumber = scanRunNumber;
  }

  /** Keep the attempt's starting status while updating its latest page outcome atomically. */
  recordPageOutcome(url: string): void {
    if (this.currentScanRunNumber === undefined) {
      return;
    }

    this.database
      .prepare(
        `
      INSERT INTO checkpoint_page_outcome_history
        (scan_run_number, url, previous_status, status, http_status, reason, actual_url, updated_at)
      SELECT ?, url, NULL, status, http_status, reason, actual_url, updated_at FROM pages WHERE url = ?
      ON CONFLICT(scan_run_number, url) DO UPDATE SET
        status = excluded.status, http_status = excluded.http_status, reason = excluded.reason,
        actual_url = excluded.actual_url, updated_at = excluded.updated_at
    `,
      )
      .run(this.currentScanRunNumber, url);
  }

  capture(activeDurationMs: number, finished = false): void {
    if (this.currentScanRunNumber === undefined) {
      return;
    }

    const now = new Date().toISOString();
    this.database
      .prepare(
        `
      UPDATE checkpoint_scan_runs SET captured_at = ?, active_duration_ms = ?,
        state = CASE WHEN ? THEN 'finished' ELSE state END,
        finished_at = CASE WHEN ? THEN COALESCE(finished_at, ?) ELSE finished_at END
      WHERE scan_run_number = ?
    `,
      )
      .run(
        now,
        activeDurationMs,
        Number(finished),
        Number(finished),
        now,
        this.currentScanRunNumber,
      );
  }

  getReportHistory(): CheckpointScanHistory | undefined {
    const records = this.database
      .prepare('SELECT * FROM checkpoint_scan_runs ORDER BY scan_run_number')
      .all();

    if (!records.length) {
      return undefined;
    }

    const attempts = records.map(record => {
      const pageOutcomes = this.database
        .prepare(
          `
        SELECT url, previous_status AS previousStatus, status, http_status AS httpStatus,
          reason, actual_url AS actualUrl, updated_at AS updatedAt
        FROM checkpoint_page_outcome_history WHERE scan_run_number = ? ORDER BY url
      `,
        )
        .all(record.scan_run_number)
        .map(page => ({ ...page })) as unknown as ScanAttemptPageOutcome[];
      const pages: Record<PageProgressStatus, number> = {
        pending: 0,
        in_progress: 0,
        scanned: Number(record.retained_successes),
        failed: 0,
        excluded: 0,
      };
      pageOutcomes.forEach(page => {
        pages[page.status] += 1;
      });

      return {
        attemptNumber: Number(record.scan_run_number),
        kind: record.kind as CheckpointScanAttempt['kind'],
        state: record.state as CheckpointScanAttempt['state'],
        startedAt: String(record.started_at),
        capturedAt: String(record.captured_at),
        finishedAt: record.finished_at === null ? null : String(record.finished_at),
        activeDurationMs: Number(record.active_duration_ms),
        retainedSuccessfulPages: Number(record.retained_successes),
        pages,
        pageOutcomes,
      };
    });

    return { attempts };
  }
}
