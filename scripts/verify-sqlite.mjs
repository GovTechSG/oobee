import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Runtime verification only; this is not the resume progress schema.
const directory = mkdtempSync(path.join(tmpdir(), 'oobee-sqlite-check-'));
const databasePath = path.join(directory, 'runtime-check.sqlite');
let database;

try {
  console.log(`[sqlite] Node ${process.version}; using built-in node:sqlite`);
  database = new DatabaseSync(databasePath);
  database.exec('CREATE TABLE runtime_check (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  database.prepare('INSERT INTO runtime_check (id, value) VALUES (?, ?)').run(1, 'persisted');
  database.close();
  database = undefined;
  console.log('[sqlite] Created a temporary database, wrote a value and closed it');

  database = new DatabaseSync(databasePath, { readOnly: true });
  const row = database.prepare('SELECT value FROM runtime_check WHERE id = ?').get(1);
  assert.equal(row?.value, 'persisted');
  console.log('[sqlite] Reopened the database and verified the saved value');
} finally {
  try {
    database?.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
