import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import JSZip from 'jszip';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { zipResults } = await import('../dist/utils.js');

async function fixture(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'oobee-report-zip-'));
  const zipPath = path.join(directory, 'report.zip');
  await fsp.writeFile(path.join(directory, 'report.html'), 'Retained report');
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  return { directory, zipPath };
}

async function assertRetrySucceeds(directory, zipPath) {
  await zipResults('report.zip', directory);
  const archive = await JSZip.loadAsync(await fsp.readFile(zipPath));
  assert.equal(await archive.file('report.html').async('string'), 'Retained report');
}

test('a missing report asset rejects ZIP creation and permits retry', { timeout: 10_000 }, async t => {
  const { directory, zipPath } = await fixture(t);
  await assert.rejects(zipResults('report.zip', directory, undefined, {
    reportAssetFiles: new Set(['elemScreenshots/html/missing.jpeg']),
  }), /ENOENT.*missing\.jpeg/);
  assert.equal(await fsp.stat(zipPath).catch(() => null), null);
  await assertRetrySucceeds(directory, zipPath);
});

test('an empty ZIP stream rejects and removes the empty archive', { timeout: 10_000 }, async t => {
  const { directory, zipPath } = await fixture(t);
  const generateNodeStream = t.mock.method(JSZip.prototype, 'generateNodeStream', () => Readable.from([]));
  await assert.rejects(zipResults('report.zip', directory), /ZIP archive is empty/);
  assert.equal(await fsp.stat(zipPath).catch(() => null), null);
  generateNodeStream.mock.restore();
  await assertRetrySucceeds(directory, zipPath);
});

test('a ZIP destination failure rejects and removes the partial archive', { timeout: 10_000 }, async t => {
  const { directory, zipPath } = await fixture(t);
  const createWriteStream = t.mock.method(fs, 'createWriteStream', file => {
    fs.writeFileSync(file, 'Incomplete archive');
    return new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('Intentional archive write failure'));
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    createWriteStream.mock.restore();
    syncBuiltinESMExports();
  });

  await assert.rejects(zipResults('report.zip', directory), /Intentional archive write failure/);
  assert.equal(await fsp.stat(zipPath).catch(() => null), null);
  createWriteStream.mock.restore();
  syncBuiltinESMExports();
  await assertRetrySucceeds(directory, zipPath);
});
