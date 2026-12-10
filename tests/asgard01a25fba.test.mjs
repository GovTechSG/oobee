// Tests for the asgard 01a25fba scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25fba.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import dns from 'node:dns';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25fba-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);

describe('01a25fba-asgard-0001: the entry counts as internal only when every address is', () => {
  const realLookup = dns.promises.lookup;
  const answer = records => {
    dns.promises.lookup = async () => records;
    syncBuiltinESMExports();
  };
  after(() => {
    dns.promises.lookup = realLookup;
    syncBuiltinESMExports();
  });

  test('a public site that adds a private record does not unlock internal egress', async () => {
    const { isEntryInternal } = await load('constants/common.js');
    answer([{ address: '203.0.113.10', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    assert.equal(await isEntryInternal('https://mixed-a.example/'), false);
    answer([{ address: '203.0.113.10', family: 4 }, { address: 'fd00::1', family: 6 }]);
    assert.equal(await isEntryInternal('https://mixed-b.example/'), false);
  });
  test('an all-internal answer, IP literals and localhost still count as internal', async () => {
    const { isEntryInternal } = await load('constants/common.js');
    answer([{ address: '10.0.0.5', family: 4 }, { address: '192.168.1.5', family: 4 }]);
    assert.equal(await isEntryInternal('https://intranet.example/'), true);
    assert.equal(await isEntryInternal('http://127.0.0.1:8080/'), true);
    assert.equal(await isEntryInternal('http://[::1]/'), true);
    assert.equal(await isEntryInternal('http://localhost:3000/'), true);
    assert.equal(await isEntryInternal('https://app.localhost/'), true);
  });
  test('the verdict is pinned per host, so a later answer cannot flip it', async () => {
    const { isEntryInternal } = await load('constants/common.js');
    answer([{ address: '10.1.1.1', family: 4 }]);
    assert.equal(await isEntryInternal('https://pinned.example/'), true);
    answer([{ address: '203.0.113.9', family: 4 }]);
    assert.equal(await isEntryInternal('https://pinned.example/'), true);
  });
  test('a DNS failure is not internal', async () => {
    const { isEntryInternal } = await load('constants/common.js');
    dns.promises.lookup = async () => { throw new Error('ENOTFOUND'); };
    syncBuiltinESMExports();
    assert.equal(await isEntryInternal('https://nx.example/'), false);
  });
  test('no crawler decides the entry with the any-answer check any more', () => {
    for (const f of ['crawlDomain', 'crawlSitemap', 'crawlIntelligentSitemap', 'runCustom']) {
      const src = fs.readFileSync(path.join(root, 'dist', 'crawlers', `${f}.js`), 'utf8');
      assert.doesNotMatch(src, /isInternalOrLoopbackUrl\(/, f);
      assert.match(src, /isEntryInternal\(/, f);
    }
  });
});

describe('01a25fba-asgard-0002: the Sentry SRI pin is not taken from the CDN response', () => {
  const generator = path.join(root, 'dist', 'generateOobeeClientScanner.js');
  const VALID = 'sha384-rtfUMq82bneIHVOpL/60roC5pIJ9kDO15w13yGEBKZSJp3aIbrOAhimB61EwPClB';
  let tmp;
  let tamperPreload;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a25fba-sri-'));
    tamperPreload = path.join(tmp, 'tamper.cjs');
    // https.request answers 200 with a body that is not the real SDK.
    fs.writeFileSync(
      tamperPreload,
      `const https = require('https');
const { syncBuiltinESMExports } = require('module');
const { EventEmitter } = require('events');
https.request = (url, opts, cb) => {
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = () => {};
  req.end = () => setImmediate(() => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.resume = () => {};
    cb(res);
    res.emit('data', Buffer.from('tampered sdk'));
    res.emit('end');
  });
  return req;
};
syncBuiltinESMExports();
`,
    );
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const run = (out, sri) => {
    const env = { ...process.env, OOBEE_DISABLE_TELEMETRY: '1' };
    delete env.OOBEE_SENTRY_SDK_SRI;
    if (sri) env.OOBEE_SENTRY_SDK_SRI = sri;
    return spawnSync(process.execPath, ['--require', tamperPreload, generator, out], {
      env,
      encoding: 'utf8',
      timeout: 120_000,
    });
  };

  test('a CDN that serves a tampered bundle fails the build and nothing is written', () => {
    const out = path.join(tmp, 'tampered.js');
    const r = run(out);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /does not match the pinned SRI/);
    assert.equal(fs.existsSync(out), false);
  });
  test('an operator override is the operator\'s own pin and is used as-is, not compared with the CDN', () => {
    const out = path.join(tmp, 'override.js');
    const stub = 'sha384-' + 'A'.repeat(64);
    const r = run(out, stub);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.readFileSync(out, 'utf8').includes(stub));
  });
  test('the source no longer hashes the CDN response into the pin', () => {
    const src = fs.readFileSync(generator, 'utf8');
    assert.match(src, /KNOWN_SENTRY_SDK_SRI/);
    assert.doesNotMatch(src, /return fetchSentryBundleSri\(version\)/);
  });
});

describe('01a25fba-asgard-0003: Azure WireServer is a metadata address', () => {
  test('168.63.129.16 is metadata and its neighbour is not', async () => {
    const { classifyServerAddress } = await load('constants/common.js');
    assert.equal(classifyServerAddress('168.63.129.16'), 'metadata');
    assert.notEqual(classifyServerAddress('168.63.129.17'), 'metadata');
    assert.equal(classifyServerAddress('169.254.169.254'), 'metadata');
  });
  test('it stays refused for an internal entry', async () => {
    const { classifyServerAddress, isRefusedHostKind } = await load('constants/common.js');
    assert.equal(isRefusedHostKind(classifyServerAddress('168.63.129.16'), true), true);
  });
});


describe('01a25fba-asgard-0004: fetchHopPinned is bounded across requests', () => {
  let server;
  let port;
  let mode = 'hold';
  const open = [];
  before(async () => {
    server = http.createServer((req, res) => {
      if (mode === 'hold') {
        open.push(res);
        res.writeHead(200);
        res.write('x');
        return;
      }
      if (mode === 'big') {
        res.writeHead(200);
        res.end(Buffer.alloc(600 * 1024));
        return;
      }
      if (mode === 'bomb') {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.alloc(6 * 1024 * 1024)));
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });
  after(() => {
    for (const r of open) r.destroy();
    server?.close();
  });
  const call = async (extra = {}) => {
    const { fetchHopPinned } = await load('crawlers/guards/pinnedFetch.js');
    return fetchHopPinned({
      url: `http://127.0.0.1:${port}/`,
      method: 'GET',
      headers: {},
      postData: null,
      isRefusedAddressUrl: async () => false,
      ...extra,
    });
  };

  test('no more than maxInflight hops run at once; the rest wait', async () => {
    const { hopLimits, hopStats } = await load('crawlers/guards/hopLimits.js');
    const saved = { ...hopLimits };
    hopLimits.maxInflight = 2;
    mode = 'hold';
    open.length = 0;
    const pending = [call({ timeoutMs: 800 }), call({ timeoutMs: 800 }), call({ timeoutMs: 800 }), call({ timeoutMs: 800 })].map(p => p.catch(() => 'err'));
    await new Promise(r => setTimeout(r, 300));
    const mid = hopStats();
    assert.equal(mid.inflight, 2);
    assert.equal(mid.waiting, 2);
    assert.equal(open.length, 2, 'only two requests reached the server');
    await Promise.all(pending);
    Object.assign(hopLimits, saved);
    assert.equal(hopStats().inflight, 0);
  });

  test('the shared byte budget fails a hop instead of buffering past it, and is given back', async () => {
    const { hopLimits, hopStats } = await load('crawlers/guards/hopLimits.js');
    const saved = { ...hopLimits };
    hopLimits.maxTotalBytes = 512 * 1024;
    mode = 'big';
    await assert.rejects(call(), /budget exhausted/);
    assert.equal(hopStats().buffered, 0);
    Object.assign(hopLimits, saved);
    const ok = await call();
    assert.equal(ok.body.length, 600 * 1024);
    ok.release();
    assert.equal(hopStats().buffered, 0);
  });

  test('a small gzip body that expands past the shared budget is refused', async () => {
    const { hopLimits, hopStats } = await load('crawlers/guards/hopLimits.js');
    const saved = { ...hopLimits };
    hopLimits.maxTotalBytes = 1024 * 1024;
    mode = 'bomb';
    await assert.rejects(call());
    assert.equal(hopStats().buffered, 0);
    Object.assign(hopLimits, saved);
  });

  test('a slow server is cut off by the total time limit even though bytes keep arriving', async () => {
    const { hopLimits } = await load('crawlers/guards/hopLimits.js');
    const saved = { ...hopLimits };
    hopLimits.maxHopMs = 400;
    mode = 'hold';
    const started = Date.now();
    await assert.rejects(call({ timeoutMs: 30_000 }), /total time limit/);
    assert.ok(Date.now() - started < 3000);
    Object.assign(hopLimits, saved);
  });
});


describe('01a25fba-asgard-0005: a cross-origin iframe cannot borrow the main page scope for a top navigation', async () => {
  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(path.join(root, 'package.json'))('playwright');
  let skip = false;
  try {
    await (await chromium.launch()).close();
  } catch {
    skip = 'no Playwright Chromium available';
  }
  let fns;
  let seen;
  let entry;
  let other;
  let entryOrigin;
  let otherOrigin;
  let browser;
  before(async () => {
    if (skip) return;
    fns = await load('crawlers/commonCrawlerFunc.js');
    seen = [];
    const listen = async handler => {
      const s = http.createServer(handler);
      await new Promise(r => s.listen(0, '127.0.0.1', r));
      return s;
    };
    // "other" is reached as localhost: a different site from the 127.0.0.1 entry.
    other = await listen((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<a id="t" target="_top" href="${entryOrigin}/by-iframe">go</a>`);
    });
    otherOrigin = `http://localhost:${other.address().port}`;
    entry = await listen((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || null });
      res.setHeader('content-type', 'text/html');
      if (req.url === '/with-foreign-frame') res.end(`<iframe src="${otherOrigin}/"></iframe>`);
      else if (req.url === '/with-own-frame') res.end('<iframe src="/inner"></iframe>');
      else res.end('<p>entry</p>');
    });
    entryOrigin = `http://127.0.0.1:${entry.address().port}`;
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    entry?.close();
    other?.close();
  });
  const authFor = url => seen.filter(s => s.url === url).map(s => s.auth);
  const ctx = async () => {
    const c = await browser.newContext();
    await fns.addAuthRouteHandler(c, `${entryOrigin}/`, 'Bearer SECRET');
    return c;
  };

  test('a link with target=_top inside a foreign iframe gets no operator credentials', { skip }, async () => {
    seen.length = 0;
    const c = await ctx();
    const page = await c.newPage();
    await page.goto(`${entryOrigin}/with-foreign-frame`);
    const frame = page.frames().find(f => f.url().startsWith(otherOrigin));
    await frame.waitForSelector('#t');
    await frame.click('#t');
    await page.waitForURL(`${entryOrigin}/by-iframe`);
    await c.close();
    assert.deepEqual(authFor('/by-iframe'), [null]);
  });

  test('the crawler\'s own goto and a navigation from an in-scope page with its own iframe keep credentials', { skip }, async () => {
    seen.length = 0;
    const c = await ctx();
    const page = await c.newPage();
    await page.goto(`${entryOrigin}/with-own-frame`);
    await page.evaluate(() => { window.location.href = '/next'; });
    await page.waitForURL(`${entryOrigin}/next`);
    await c.close();
    assert.deepEqual(authFor('/with-own-frame'), ['Bearer SECRET']);
    assert.deepEqual(authFor('/next'), ['Bearer SECRET']);
  });
});

