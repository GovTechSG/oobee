// Tests for the asgard 01a24e77 scan fixes. Runs against dist/:
// `npm run build && npm test`. Skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'e77-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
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

describe('01a24e77-asgard-0002: credential headers are not replayed on redirect hops', async () => {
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
    const record = (srv, req, body) =>
      seen.push({
        srv,
        url: req.url,
        method: req.method,
        body,
        auth: req.headers.authorization || null,
        op: req.headers['x-op-token'] || null,
      });
    // The other server is reached as "localhost" so it is a different site
    // from the 127.0.0.1 entry, not just a different origin.
    other = await listen((req, res) => {
      record('other', req, '');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('landed');
    });
    otherOrigin = `http://localhost:${other.address().port}`;
    entry = await listen((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        record('entry', req, body);
        if (req.url.startsWith('/r')) {
          res.writeHead(302, { Location: `${otherOrigin}/landed${req.url}`, 'Set-Cookie': 'sid=abc; Path=/' });
          res.end();
          return;
        }
        if (req.url === '/page') {
          res.writeHead(200, { 'content-type': 'text/html' });
          // The direct cross-origin image checks that a fulfilled intranet page
          // can still load other intranet hosts (Local Network Access).
          res.end(`<img src="${otherOrigin}/direct-img"><img src="/r-img"><script>fetch("/r-fetch")</script>ok`);
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`echo:${req.method}:${body}`);
      });
    });
    entryOrigin = `http://127.0.0.1:${entry.address().port}`;
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    entry?.close();
    other?.close();
  });

  const credentialedContext = async () => {
    const ctx = await browser.newContext();
    await fns.addAuthRouteHandler(ctx, `${entryOrigin}/`, 'Bearer SECRET');
    await fns.addScopedHeaderRoute(ctx, `${entryOrigin}/`, { 'X-Op-Token': 'op' }, 'site');
    return ctx;
  };

  test('navigation, img and fetch redirects to another site carry no operator headers; intranet subresources still load', { skip }, async () => {
    seen.length = 0;
    const ctx = await credentialedContext();
    const page = await ctx.newPage();
    await page.goto(`${entryOrigin}/r-nav`);
    assert.equal(new URL(page.url()).origin, otherOrigin);
    // The crawler opens a fresh page per request. A goto from a page that is
    // still on the off-site landing page is attributed to that page and gets no
    // credentials (01a25de4-asgard-0003).
    const page2 = await ctx.newPage();
    await page2.goto(`${entryOrigin}/page`);
    for (let i = 0; i < 50 && seen.filter(s => s.srv === 'other').length < 4; i += 1) {
      await page.waitForTimeout(100);
    }
    const cookies = (await ctx.cookies()).map(c => c.name);
    await ctx.close();

    const entryHits = seen.filter(s => s.srv === 'entry');
    const otherHits = seen.filter(s => s.srv === 'other');
    assert.ok(entryHits.length >= 4, JSON.stringify(seen));
    for (const hit of entryHits) {
      assert.equal(hit.auth, 'Bearer SECRET', hit.url);
      assert.equal(hit.op, 'op', hit.url);
    }
    assert.deepEqual(otherHits.map(h => h.url.replace(/^\/landed/, '')).sort(), ['/direct-img', '/r-fetch', '/r-img', '/r-nav']);
    for (const hit of otherHits) {
      assert.equal(hit.auth, null, `Authorization leaked to ${hit.url}`);
      assert.equal(hit.op, null, `operator header leaked to ${hit.url}`);
    }
    assert.ok(cookies.includes('sid'), 'Set-Cookie on the 302 is kept');
  });

  test('same-origin POST keeps its method and body', { skip }, async () => {
    seen.length = 0;
    const ctx = await credentialedContext();
    const page = await ctx.newPage();
    await page.goto(`${entryOrigin}/plain`);
    const text = await page.evaluate(() =>
      fetch('/echo', { method: 'POST', body: 'a=1' }).then(r => r.text()),
    );
    await ctx.close();
    assert.equal(text, 'echo:POST:a=1');
    const post = seen.find(s => s.url === '/echo');
    assert.equal(post.auth, 'Bearer SECRET');
  });

  test('a failed credentialed fetch is aborted, not resent without credentials', { skip }, async () => {
    const dead = await listen(() => {});
    const deadOrigin = `http://127.0.0.1:${dead.address().port}`;
    await new Promise(r => dead.close(r));
    const ctx = await browser.newContext();
    await fns.addAuthRouteHandler(ctx, `${deadOrigin}/`, 'Bearer SECRET');
    const page = await ctx.newPage();
    await assert.rejects(page.goto(`${deadOrigin}/`));
    await ctx.close();
  });
});

const runCli = (args, env = {}) =>
  new Promise(resolve => {
    const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'e77-cli-'));
    const child = spawn(
      process.execPath,
      [path.join(root, 'dist', 'cli.js'), ...args, '-h', 'yes', '-g', 'yes', '-k', 'Oobee Test:accessibility@tech.gov.sg', '-e', outRoot],
      { cwd: root, env: { ...process.env, OOBEE_DISABLE_TELEMETRY: '1', OOBEE_VALIDATE_URL: '1', ...env } },
    );
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', code => {
      clearTimeout(timer);
      fs.rmSync(outRoot, { recursive: true, force: true });
      resolve({ code, log });
    });
  });

describe('01a24e77-asgard-0003: entry redirect to another origin is refused when Authorization is set', async () => {
  const skip = !(await hasChromium());
  let target;
  let entry;
  let targetAuth;

  before(async () => {
    if (skip) return;
    targetAuth = [];
    target = await listen((req, res) => {
      targetAuth.push(req.headers.authorization || null);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>t</title><main>target</main>');
    });
    // Same site (127.0.0.1), different origin (port).
    entry = await listen((req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/` });
      res.end();
    });
  });

  after(() => {
    entry?.close();
    target?.close();
  });

  const entryUrl = () => `http://127.0.0.1:${entry.address().port}/`;

  test('Authorization: refused', { skip }, async () => {
    const { code, log } = await runCli(['-c', '2', '-u', entryUrl(), '-m', 'Authorization Bearer SECRET']);
    assert.match(log, /redirected to a different site or origin/);
    assert.notEqual(code, 0);
  });

  test('same-site non-Authorization credential header: still accepted', { skip }, async () => {
    const { code, log } = await runCli(['-c', '2', '-u', entryUrl(), '-m', 'X-Api-Key k']);
    assert.doesNotMatch(log, /Refusing to scan/);
    assert.equal(code, 0);
  });
});

describe('01a24e77-asgard-0004: the intelligent-scan sitemap probe runs without JavaScript', async () => {
  const skip = !(await hasChromium());

  const scan = async handler => {
    const hits = [];
    const server = await listen((req, res) => {
      hits.push(req.url);
      handler(req, res);
    });
    try {
      const { code, log } = await runCli(
        ['-c', '4', '-u', `http://127.0.0.1:${server.address().port}/`, '-p', '1', '-a', 'none'],
        { OOBEE_VALIDATE_URL: '' },
      );
      return { code, log, hits };
    } finally {
      server.close();
    }
  };
  const page = res => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html lang="en"><title>t</title><main><h1>home</h1></main></html>');
  };

  test('a script in the probed sitemap response never runs', { skip }, async () => {
    const { code, hits } = await scan((req, res) => {
      if (req.url === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><script>new Image().src = "/beacon-js"</script></body></html>');
        return;
      }
      page(res);
    });
    assert.equal(code, 0);
    assert.ok(hits.includes('/sitemap.xml'), JSON.stringify(hits));
    assert.ok(!hits.some(h => h.startsWith('/beacon-js')), JSON.stringify(hits));
  });

  test('probe status handling is unchanged: 404 moves on, 200 stops', { skip }, async () => {
    const { code, hits } = await scan((req, res) => {
      if (req.url === '/sitemap.xml') {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<html><body>not found</body></html>');
        return;
      }
      if (req.url === '/sitemap/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>');
        return;
      }
      page(res);
    });
    assert.equal(code, 0);
    assert.ok(hits.includes('/sitemap/sitemap.xml'), JSON.stringify(hits));
    assert.ok(!hits.includes('/sitemap-index.xml'), JSON.stringify(hits));
  });
});
