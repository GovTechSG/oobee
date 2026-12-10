// Tests for the asgard 01a26056 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a26056.test.mjs`.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a26056-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const readDist = f => fs.readFileSync(path.join(root, 'dist', f), 'utf8');

describe('01a26056-asgard-0001: sitemap discovery limits suit a 10,000-page site and stay bounded', () => {
  // Source-level only: getLinksFromSitemap refuses loopback servers and Chromium
  // does its own DNS, so a local fixture cannot stand in for a public site.
  const src = readDist('constants/common.js');
  test('defaults allow hundreds of child sitemaps and can be overridden', () => {
    assert.match(src, /envInt\('OOBEE_MAX_SITEMAP_FETCHES', 1000\)/);
    assert.match(src, /envInt\('OOBEE_MAX_SITEMAP_DISCOVERY_MINUTES', 30\)/);
    assert.doesNotMatch(src, /MAX_SITEMAP_FETCHES = 50;/);
  });
  test('the caps and the deadline are checked before the per-child DNS lookup', () => {
    const capIdx = src.indexOf('childSitemapChecks >= MAX_CHILD_SITEMAP_CHECKS');
    const dnsIdx = src.indexOf('await isInternalChildSitemap(childSitemapUrlText)');
    assert.ok(capIdx > 0 && dnsIdx > capIdx);
    assert.match(src, /MAX_CHILD_SITEMAP_CHECKS = MAX_SITEMAP_FETCHES \* 2/);
    assert.match(src, /Date\.now\(\) > discoveryDeadline/);
  });
  test('child hosts are resolved once, not once per child', () => {
    assert.match(src, /childHostVerdicts\.get\(host\)/);
    assert.match(src, /childHostVerdicts\.set\(host, verdict\)/);
  });
});

describe('01a26056-asgard-0002: a redirect-adopted seed inherits the operator entry verdict', () => {
  const realLookup = dns.promises.lookup;
  const answer = records => {
    dns.promises.lookup = async () => records;
    syncBuiltinESMExports();
  };
  after(() => {
    dns.promises.lookup = realLookup;
    syncBuiltinESMExports();
  });
  test('a public entry whose redirect target later resolves privately stays public', async () => {
    const { pinRedirectTargetVerdict, isEntryInternal } = await load('constants/common.js');
    answer([{ address: '203.0.113.20', family: 4 }]);
    await pinRedirectTargetVerdict('https://pub-entry.example/', 'https://landing.example/home');
    answer([{ address: '10.0.0.9', family: 4 }]);
    assert.equal(await isEntryInternal('https://landing.example/home'), false);
  });
  test('an internal entry keeps its redirect target internal; IP literals are untouched', async () => {
    const { pinRedirectTargetVerdict, isEntryInternal } = await load('constants/common.js');
    answer([{ address: '10.0.0.5', family: 4 }]);
    await pinRedirectTargetVerdict('https://intra-entry.example/', 'https://intra-landing.example/');
    answer([{ address: '203.0.113.30', family: 4 }]);
    assert.equal(await isEntryInternal('https://intra-landing.example/'), true);
    await pinRedirectTargetVerdict('https://pub-entry.example/', 'http://127.0.0.1:9/');
    assert.equal(await isEntryInternal('http://127.0.0.1:9/'), true);
  });
  test('the CLI pins the verdict before it adopts the redirect', () => {
    const src = readDist('cli.js');
    const pin = src.indexOf('pinRedirectTargetVerdict(data.entryUrl, res.url)');
    const adopt = src.indexOf('data.entryUrl = res.url');
    assert.ok(pin > 0, 'the pin call exists');
    assert.ok(adopt > pin, 'and runs before the redirect target is adopted');
  });
});

describe('01a26056-asgard-0003: a local file cannot load other local files as sub-resources', async () => {
  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(path.join(root, 'package.json'))('playwright');
  let skip = false;
  try {
    await (await chromium.launch()).close();
  } catch {
    skip = 'no Playwright Chromium available';
  }
  test('same-directory assets load; a sibling directory and the parent do not', { skip }, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'a26056-file-'));
    fs.mkdirSync(path.join(base, 'site', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(base, 'other'));
    fs.writeFileSync(path.join(base, 'site', 'own.js'), 'window.__own = 1;');
    fs.writeFileSync(path.join(base, 'site', 'assets', 'deep.js'), 'window.__deep = 1;');
    fs.writeFileSync(path.join(base, 'other', 'secret.js'), 'window.__secret = 1;');
    fs.writeFileSync(path.join(base, 'parent.js'), 'window.__parent = 1;');
    const entry = path.join(base, 'site', 'index.html');
    fs.writeFileSync(
      entry,
      '<script src="own.js"></script><script src="assets/deep.js"></script>' +
        '<script src="../other/secret.js"></script><script src="../parent.js"></script>' +
        '<script src="assets/%2e%2e%2f%2e%2e/other/secret.js"></script>',
    );
    const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const entryUrl = pathToFileURL(entry).href;
      addUrlGuardScript(context, { fallbackUrl: entryUrl, refuseNavigation: async () => false });
      const page = await context.newPage();
      await page.goto(entryUrl);
      const seen = await page.evaluate(() => ({ own: !!window.__own, deep: !!window.__deep, secret: !!window.__secret, parent: !!window.__parent }));
      assert.deepEqual(seen, { own: true, deep: true, secret: false, parent: false });
    } finally {
      await browser.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  test('without a file entry no file: sub-resource is allowed', () => {
    const src = readDist('crawlers/guards/urlGuard.js');
    assert.match(src, /!entryDirUrl \|\| !sub\.href\.startsWith\(entryDirUrl\)/);
  });
});

describe('01a26056-asgard-0004: a pre-populated Safe Browsing zip must not be a link or sit in a shared directory', () => {
  const skip = process.platform === 'win32' ? 'POSIX permission checks do not apply on Windows' : false;
  const mk = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a26056-sb-'));
    fs.chmodSync(dir, 0o700);
    const zip = path.join(dir, 'safe-browsing-db.zip');
    fs.writeFileSync(zip, 'PK-not-a-real-zip');
    fs.chmodSync(zip, 0o600);
    return { dir, zip };
  };
  test('a regular file in a private directory is accepted', { skip }, async () => {
    const { readVerifiedPrePopulatedZip } = await load('safeBrowsingProfile.js');
    const { dir, zip } = mk();
    try {
      assert.ok(readVerifiedPrePopulatedZip(zip));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('a symlink in place of the archive is refused', { skip }, async () => {
    const { readVerifiedPrePopulatedZip } = await load('safeBrowsingProfile.js');
    const { dir, zip } = mk();
    try {
      const link = path.join(dir, 'link.zip');
      fs.symlinkSync(zip, link);
      assert.equal(readVerifiedPrePopulatedZip(link), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('a hard link to another file is refused', { skip }, async () => {
    const { readVerifiedPrePopulatedZip } = await load('safeBrowsingProfile.js');
    const { dir, zip } = mk();
    try {
      fs.linkSync(zip, path.join(dir, 'second-name.zip'));
      assert.equal(readVerifiedPrePopulatedZip(zip), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('a group/world-writable directory holding the archive is refused', { skip }, async () => {
    const { readVerifiedPrePopulatedZip } = await load('safeBrowsingProfile.js');
    const { dir, zip } = mk();
    try {
      fs.chmodSync(dir, 0o777);
      assert.equal(readVerifiedPrePopulatedZip(zip), null);
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

