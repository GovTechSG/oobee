// Tests for the asgard 01a25427 scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25427-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const require = createRequire(path.join(root, 'package.json'));

describe('01a25427-asgard-0001: npm install/build never runs with write or OIDC tokens', () => {
  const yaml = require('js-yaml');
  const runsRepoCode = job =>
    job.steps.some(s => /\bnpm (ci|install(?! -g npm@)|run|pack|version)\b|node dist\//.test(s.run || ''));

  for (const file of ['publish.yml', 'bump-package-version.yml']) {
    const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8'));
    const perms = job => job.permissions ?? wf.permissions ?? {};

    test(`${file}: build jobs hold only read permissions and no persisted credentials`, () => {
      const builders = Object.entries(wf.jobs).filter(([, j]) => runsRepoCode(j));
      assert.ok(builders.length > 0);
      for (const [name, job] of builders) {
        const p = perms(job);
        assert.notEqual(p['id-token'], 'write', `${name} runs npm with id-token: write`);
        for (const [scope, level] of Object.entries(p)) {
          assert.notEqual(level, 'write', `${name} runs npm with ${scope}: write`);
        }
        for (const s of job.steps.filter(st => String(st.uses || '').startsWith('actions/checkout'))) {
          assert.equal(s.with?.['persist-credentials'], false, `${name} checkout persists the token`);
        }
      }
    });
  }

  test('publish.yml: publish job uploads a prebuilt tarball and pins npm', () => {
    const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8'));
    const pub = wf.jobs.publish;
    assert.equal(pub.environment, 'npm-publish');
    assert.equal(pub.permissions['id-token'], 'write');
    const runs = pub.steps.map(s => s.run || '').join('\n');
    assert.match(runs, /npm publish \.\/pkg\/\*\.tgz/);
    assert.doesNotMatch(runs, /npm@latest/);
    assert.ok(pub.steps.every(s => !String(s.uses || '').startsWith('actions/checkout')));
  });
});
