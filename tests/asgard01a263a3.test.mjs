// Tests for the asgard 01a263a3 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a263a3.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a263a3-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const readDist = f => fs.readFileSync(path.join(root, 'dist', f), 'utf8');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

const hasChromium = async () => {
  try {
    await (await chromium.launch()).close();
    return true;
  } catch {
    return false;
  }
};
const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
};

describe('01a263a3-asgard-0001: a popup whose opener was closed gets no operator credentials', async () => {
  const skip = !(await hasChromium());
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
    other = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<p>off-site</p>');
    });
    otherOrigin = `http://localhost:${other.address().port}`;
    entry = await listen((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || null });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<p>entry</p>');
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
  const newCtx = async () => {
    const ctx = await browser.newContext();
    await fns.addAuthRouteHandler(ctx, `${entryOrigin}/`, 'Bearer SECRET');
    return ctx;
  };

  test('a popup of a popup, with the middle page closed, navigated by script gets none', { skip }, async () => {
    seen.length = 0;
    const ctx = await newCtx();
    const page = await ctx.newPage();
    await page.goto(`${otherOrigin}/`);
    // P opens Q, Q opens R, Q is closed (R.opener() is now null), then script navigates R.
    await page.evaluate(u => {
      const q = window.open('about:blank');
      const r = q.open('about:blank');
      q.close();
      window.setTimeout(() => {
        r.location.href = u;
      }, 300);
    }, `${entryOrigin}/by-chain`);
    for (let i = 0; i < 50 && authFor('/by-chain').length === 0; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    await ctx.close();
    assert.deepEqual(authFor('/by-chain'), [null]);
  });

  test('the crawler\'s own goto on a fresh page still gets credentials', { skip }, async () => {
    seen.length = 0;
    const ctx = await newCtx();
    const page = await ctx.newPage();
    await page.goto(`${entryOrigin}/crawler`);
    await ctx.close();
    assert.deepEqual(authFor('/crawler'), ['Bearer SECRET']);
  });

  test('a goto on each of several fresh pages in one context still gets credentials', { skip }, async () => {
    seen.length = 0;
    const ctx = await newCtx();
    for (const p of ['/one', '/two']) {
      const page = await ctx.newPage();
      await page.goto(`${entryOrigin}${p}`);
      await page.close();
    }
    await ctx.close();
    assert.deepEqual(authFor('/one'), ['Bearer SECRET']);
    assert.deepEqual(authFor('/two'), ['Bearer SECRET']);
  });
});


describe('01a263a3-asgard-0002: a cloned profile with cookies keeps TLS validation on', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a263a3-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('clonedProfileHasCookies sees a copied Cookies database (mac and Windows layouts)', async () => {
    const { clonedProfileHasCookies } = await load('constants/common.js');
    const mac = path.join(dir, 'mac');
    fs.mkdirSync(path.join(mac, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(mac, 'Default', 'Cookies'), 'x');
    assert.equal(clonedProfileHasCookies(mac), true);
    const win = path.join(dir, 'win');
    fs.mkdirSync(path.join(win, 'Profile 1', 'Network'), { recursive: true });
    fs.writeFileSync(path.join(win, 'Profile 1', 'Network', 'Cookies'), 'x');
    assert.equal(clonedProfileHasCookies(win), true);
  });

  test('an empty, missing or unset profile is not a credential', async () => {
    const { clonedProfileHasCookies } = await load('constants/common.js');
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(path.join(empty, 'Default'), { recursive: true });
    assert.equal(clonedProfileHasCookies(empty), false);
    assert.equal(clonedProfileHasCookies(path.join(dir, 'nope')), false);
    assert.equal(clonedProfileHasCookies(''), false);
    assert.equal(clonedProfileHasCookies(undefined), false);
    assert.equal(clonedProfileHasCookies(null), false);
  });

  test('every browser launcher counts a cookie-bearing profile as credentials', () => {
    const uses = {
      'constants/common.js': /clonedProfileHasCookies\(clonedDataDir\)/,
      'crawlers/crawlDomain.js': /clonedProfileHasCookies\(userDataDirectory\)/,
      'crawlers/crawlSitemap.js': /clonedProfileHasCookies\(userDataDirectory\)/,
      'crawlers/runCustom.js': /clonedProfileHasCookies\(userDataDirectory\)/,
    };
    for (const [file, re] of Object.entries(uses)) {
      assert.match(readDist(file), re, file);
    }
  });
});

