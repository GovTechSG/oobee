// Tests for the asgard 01a23bf5 scan fixes. Runs against dist/:
// `npm run build && npm test`. The urlGuard browser tests are skipped when no
// Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const { procNetTcpIpv4Hex, findLoopbackClientUid, isForeignUserLoopbackClient } =
  await load('cfProxyWorker.js');
const { redactSnippetForTelemetry } = await load('mergeAxeResults/sentryTelemetry.js');
const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('01a23bf5-asgard-0001 SOCKS loopback owner lookup', () => {
  const procNetTcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:D431 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 1 1',
    '   1: 0200007F:D431 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  2000        0 2 1',
  ].join('\n');

  test('encodes IPv4 and IPv4-mapped addresses as /proc little-endian hex', () => {
    assert.equal(procNetTcpIpv4Hex('127.0.0.1'), '0100007F');
    assert.equal(procNetTcpIpv4Hex('127.0.0.2'), '0200007F');
    assert.equal(procNetTcpIpv4Hex('::ffff:10.1.2.3'), '0302010A');
    assert.equal(procNetTcpIpv4Hex('::1'), null);
    assert.equal(procNetTcpIpv4Hex('300.0.0.1'), null);
  });

  test('matches the real client address, not only 127.0.0.1', () => {
    assert.equal(findLoopbackClientUid(procNetTcp, 0xd431, 0x1f90), 1000);
    assert.equal(findLoopbackClientUid(procNetTcp, 0xd431, 0x1f90, '127.0.0.2'), 2000);
    assert.equal(findLoopbackClientUid(procNetTcp, 0xd431, 0x1f90, '127.0.0.3'), null);
    assert.equal(findLoopbackClientUid(procNetTcp, 0xd431, 0x1f90, '::1'), null);
  });

  test('fails closed on Linux for sockets without address info', () => {
    const fake = { remoteAddress: undefined, remotePort: undefined };
    assert.equal(isForeignUserLoopbackClient(fake), process.platform === 'linux');
  });
});

describe('01a23bf5-asgard-0008 telemetry snippet redaction', () => {
  test('keeps known tags and attribute names, drops text and values', () => {
    assert.equal(
      redactSnippetForTelemetry('<a href="https://secret.test/?t=1" class="x">Jane Doe</a>'),
      '<a href="..." class="..."></a>',
    );
  });

  test('keeps fixed-vocabulary attribute values', () => {
    assert.equal(
      redactSnippetForTelemetry('<input type="email" tabindex="-1" name="acct-123">'),
      '<input type="email" tabindex="-1" name="...">',
    );
  });

  test('generalises data-* names and drops unknown attributes', () => {
    const out = redactSnippetForTelemetry('<div data-user-email="a@b.test" secret-token="x">');
    assert.equal(out, '<div data-*="...">');
  });

  test('unknown tags and page text that looks like a tag are redacted', () => {
    assert.equal(redactSnippetForTelemetry('<jane-doe-widget>'), '<redacted>');
    const out = redactSnippetForTelemetry('<div title="a > <nric S1234567A x=1">');
    assert.doesNotMatch(out, /nric|S1234567A/i);
  });
});

describe('01a23bf5-asgard-0003 urlGuard re-checks loaded frames (browser)', () => {
  let browser = null;
  let skip = false;
  let pub;
  let internal;
  let pubBase;
  let internalHits = 0;
  before(async () => {
    try {
      browser = await chromium.launch();
    } catch {
      skip = 'no Playwright Chromium available';
      return;
    }
    internal = http.createServer((req, res) => {
      internalHits++;
      res.setHeader('content-type', 'text/html');
      res.end('<h1>SECRET</h1>');
    });
    await new Promise(r => internal.listen(0, '127.0.0.1', r));
    const secret = `http://localhost:${internal.address().port}/secret`;
    pub = http.createServer((req, res) => {
      if (req.url === '/redir') {
        res.statusCode = 302;
        res.setHeader('location', secret);
        return res.end();
      }
      res.setHeader('content-type', 'text/html');
      res.end(req.url === '/' ? '<h1>pub</h1><iframe src="/redir"></iframe>' : '<h1>plain</h1>');
    });
    await new Promise(r => pub.listen(0, '127.0.0.1', r));
    pubBase = `http://127.0.0.1:${pub.address().port}`;
  });
  after(async () => {
    if (browser) await browser.close();
    pub?.close();
    internal?.close();
  });

  const refuse = async u => new URL(u).hostname === 'localhost';

  test('a subframe redirected to a refused host is blanked', async t => {
    if (skip) return t.skip(skip);
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, { fallbackUrl: `${pubBase}/`, refuseNavigation: refuse });
    const page = await ctx.newPage();
    await page.goto(`${pubBase}/`);
    await page.waitForTimeout(1500);
    assert.ok(!page.frames().some(f => f.url().includes('secret')));
    await ctx.close();
  });

  test('a main-frame redirect to a refused host is restored', async t => {
    if (skip) return t.skip(skip);
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, { fallbackUrl: `${pubBase}/`, refuseNavigation: refuse });
    const page = await ctx.newPage();
    await page.goto(`${pubBase}/plain`);
    await page.evaluate(() => {
      location.href = '/redir';
    });
    await page.waitForTimeout(2000);
    assert.ok(!page.url().includes('secret'), page.url());
    await ctx.close();
  });

  test('an entry that always redirects to a refused host ends on about:blank', async t => {
    if (skip) return t.skip(skip);
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, { fallbackUrl: `${pubBase}/redir`, refuseNavigation: refuse });
    const page = await ctx.newPage();
    let navs = 0;
    page.on('framenavigated', f => {
      if (f === page.mainFrame()) navs++;
    });
    await page.goto(`${pubBase}/redir`).catch(() => {});
    await page.waitForTimeout(3000);
    assert.equal(page.url(), 'about:blank');
    assert.ok(navs < 10, `navs=${navs}`);
    await ctx.close();
  });

  test('direct page-script navigation never reaches the refused host', async t => {
    if (skip) return t.skip(skip);
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, { fallbackUrl: `${pubBase}/`, refuseNavigation: refuse });
    const page = await ctx.newPage();
    await page.goto(`${pubBase}/plain`);
    const before = internalHits;
    const target = `http://localhost:${internal.address().port}/direct`;
    await page.evaluate(u => {
      location.href = u;
    }, target);
    await page.waitForTimeout(1500);
    assert.equal(internalHits - before, 0);
    await ctx.close();
  });
});
