// Tests for the asgard 01a25036 scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25036-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const require = createRequire(path.join(root, 'package.json'));

describe('01a25036-asgard-0001: release jobs never run npm', () => {
  const yaml = require('js-yaml');
  const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/image.yml'), 'utf8'));
  const runsNpm = job =>
    job.steps.some(s => /\bnpm\b|install_oobee_dependencies|\/bin\/node\b/.test(s.run || ''));
  const writes = job => (job.permissions ?? wf.permissions)?.contents === 'write';

  test('workflow default token is read-only', () => {
    assert.equal(wf.permissions.contents, 'read');
  });

  test('no job both installs dependencies and holds contents: write', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (runsNpm(job)) assert.ok(!writes(job), `${name} runs npm with contents: write`);
    }
  });

  test('every release step is in a write job fed by an artifact from a build job', () => {
    const releaseJobs = Object.entries(wf.jobs).filter(([, j]) =>
      j.steps.some(s => String(s.uses || '').startsWith('softprops/action-gh-release')),
    );
    assert.equal(releaseJobs.length, 2);
    for (const [name, job] of releaseJobs) {
      assert.ok(writes(job), name);
      assert.ok(job.needs, `${name} has no build job`);
      assert.ok(job.steps.some(s => String(s.uses || '').startsWith('actions/download-artifact')), name);
    }
  });
});
