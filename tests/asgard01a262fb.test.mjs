// Tests for the asgard 01a262fb scan fix. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a262fb.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a262fb-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const readDist = f => fs.readFileSync(path.join(root, 'dist', f), 'utf8');

const urlset = urls =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
    .map(u => `<url><loc>${u}</loc></url>`)
    .join('')}</urlset>`;
const index = children =>
  `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${children
    .map(c => `<sitemap><loc>${c}</loc></sitemap>`)
    .join('')}</sitemapindex>`;

describe('01a262fb-asgard-0001: requests are tagged with where they were listed', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a262fb-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('entries listed by the operator\'s local sitemap files are not tagged as remote', async () => {
    const { getLinksFromSitemap } = await load('constants/common.js');
    fs.writeFileSync(path.join(dir, 'child.xml'), urlset(['https://operator.example/a', 'https://operator.example/b']));
    fs.writeFileSync(path.join(dir, 'index.xml'), index([path.join(dir, 'child.xml')]));
    const reqs = await getLinksFromSitemap(path.join(dir, 'index.xml'), 100, 'chromium', path.join(dir, 'ud'), '', false, {});
    assert.deepEqual(reqs.map(r => r.url).sort(), ['https://operator.example/a', 'https://operator.example/b']);
    for (const r of reqs) assert.ok(!r.userData?.fromRemoteSitemap, r.url);
  });
});

describe('01a262fb-asgard-0001: the credential origin never comes from remote sitemap content', () => {
  test('crawlSitemap skips requests tagged fromRemoteSitemap when it picks the credential origin', () => {
    const src = readDist('crawlers/crawlSitemap.js');
    const at = src.indexOf('const credentialEntryUrl');
    assert.ok(at > 0);
    assert.match(src.slice(at, at + 400), /filter\(r => !r\.userData\?\.fromRemoteSitemap\)/);
  });
  test('getLinksFromSitemap tags remote-only entries and builds each request with the tag', () => {
    const src = readDist('constants/common.js');
    assert.match(src, /remoteListed\.add\(url\)/);
    assert.match(src, /remoteListed\.delete\(url\)/);
    assert.match(src, /userData: remoteListed\.has\(url\) \? \{ fromRemoteSitemap: true \} : \{\}/);
  });
  test('PDF entries and the request list are still built (the tag change did not drop them)', () => {
    const src = readDist('constants/common.js');
    const at = src.indexOf('remoteListed.has(url)');
    assert.match(src.slice(at, at + 400), /skipNavigation = true/);
    assert.match(src.slice(at, at + 400), /requestList\.push\(request\)/);
  });
});
