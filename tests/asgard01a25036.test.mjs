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

const hasChromium = async () => {
  try {
    const { chromium } = require('playwright');
    await (await chromium.launch()).close();
    return true;
  } catch {
    return false;
  }
};

const listen = async handler => {
  const http = await import('node:http');
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
};

describe('01a25036-asgard-0002: Basic credentials are never handed out without an origin', async () => {
  const fns = await load('crawlers/commonCrawlerFunc.js');
  const basic = { Authorization: `Basic ${Buffer.from('user:pass').toString('base64')}` };

  test('a local path, file: URL or missing entry yields no httpCredentials', () => {
    for (const entry of ['/home/u/sitemap.xml', 'C:\\u\\sitemap.xml', 'file:///home/u/sitemap.xml', undefined]) {
      assert.equal(fns.splitAuthHeaders(basic, entry).httpCredentials, null, String(entry));
      assert.equal(fns.splitAuthHeaders(basic, entry).authHeader, basic.Authorization);
    }
  });

  test('an http(s) entry binds the credentials to its origin', () => {
    assert.deepEqual(fns.splitAuthHeaders(basic, 'https://staging.example/a/sitemap.xml').httpCredentials, {
      username: 'user',
      password: 'pass',
      origin: 'https://staging.example',
    });
  });

  const skip = !(await hasChromium());
  test('a 401 challenge from a third-party host gets no credentials; a local-file entry still loads', { skip }, async () => {
    const { chromium } = require('playwright');
    const auth = [];
    const server = await listen((req, res) => {
      auth.push(req.headers.authorization || null);
      if (!req.headers.authorization) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm=x' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('in');
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25036-lf-'));
    const local = path.join(dir, 'page.html');
    fs.writeFileSync(local, '<p>local</p>');
    const browser = await chromium.launch();
    try {
      const { authHeader, httpCredentials } = fns.splitAuthHeaders(basic, local);
      const ctx = await browser.newContext({ ...(httpCredentials && { httpCredentials }) });
      await fns.addAuthRouteHandler(ctx, local, authHeader);
      await fns.addAuthRouteHandler(ctx, pathToFileURL(local).href, authHeader);
      const page = await ctx.newPage();
      await page.goto(pathToFileURL(local).href);
      assert.equal(await page.textContent('p'), 'local');
      await page.goto(`http://localhost:${server.address().port}/`).catch(() => {});
      await ctx.close();
    } finally {
      await browser.close();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.ok(auth.length >= 1);
    assert.ok(auth.every(a => a === null), JSON.stringify(auth));
  });
});

describe('01a25036-asgard-0003: the connectivity check browser applies the egress policy', async () => {
  const skip = !(await hasChromium());
  let common;
  let constants;
  before(async () => {
    if (skip) return;
    common = await load('constants/common.js');
    constants = (await load('constants/constants.js')).default;
  });

  test('a local file entry cannot make the check reach loopback with sub-resources', { skip }, async () => {
    const hits = [];
    const server = await listen((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
      res.end('x');
    });
    const port = server.address().port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25036-cc-'));
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(
      file,
      `<html lang="en"><title>t</title><main>local</main><img src="http://127.0.0.1:${port}/img">` +
        `<script>fetch("http://127.0.0.1:${port}/fetch").catch(() => {})</script></html>`,
    );
    try {
      const res = await common.checkUrlConnectivityWithBrowser(pathToFileURL(file).href, 'chromium', '', {}, {});
      assert.equal(res.status, constants.urlCheckStatuses.success.code);
      assert.match(res.content, /local/);
      await new Promise(r => setTimeout(r, 300));
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(hits, []);
  });

  test('an internal http entry still loads its own sub-resources', { skip }, async () => {
    const hits = [];
    const server = await listen((req, res) => {
      hits.push(req.url);
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html lang="en"><title>t</title><main>home</main><img src="/img"></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end();
    });
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      const res = await common.checkUrlConnectivityWithBrowser(url, 'chromium', '', {}, {});
      assert.equal(res.status, constants.urlCheckStatuses.success.code);
      assert.equal(res.url, url);
    } finally {
      server.close();
    }
    assert.ok(hits.includes('/img'), JSON.stringify(hits));
  });

  // Through the egress proxy a dead http:// host is an HTTP error page from
  // proxy-chain; it must still be reported like the direct net:: error.
  test('a dead port is still "connection refused", not a 594 response', { skip }, async () => {
    const net = await import('node:net');
    const probe = net.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise(r => probe.close(r));
    const res = await common.checkUrlConnectivityWithBrowser(`http://127.0.0.1:${port}/`, 'chromium', '', {}, {});
    assert.equal(res.status, constants.urlCheckStatuses.connectionRefused.code, JSON.stringify(res));
  });

  test('an unresolvable host is still "cannot be resolved", not a 404 response', { skip }, async () => {
    const res = await common.checkUrlConnectivityWithBrowser('http://oobee-no-such-host.invalid/', 'chromium', '', {}, {});
    assert.equal(res.status, constants.urlCheckStatuses.cannotBeResolved.code, JSON.stringify(res));
  });
});

describe('01a25036-asgard-0004: WebSockets are guarded and the custom flow uses the egress proxy', async () => {
  const skip = !(await hasChromium());
  let browser;
  let guard;
  let target;
  let upgrades;
  before(async () => {
    if (skip) return;
    const { chromium } = require('playwright');
    const { WebSocketServer } = require('ws');
    guard = await load('crawlers/guards/urlGuard.js');
    upgrades = [];
    target = await listen((req, res) => {
      upgrades.push(`http:${req.url}`);
      res.writeHead(200, { 'access-control-allow-origin': '*' });
      res.end('internal');
    });
    const wss = new WebSocketServer({ server: target });
    wss.on('connection', (sock, req) => {
      upgrades.push(`ws:${req.url}`);
      sock.on('message', m => sock.send(`echo:${m}`));
    });
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    target?.close();
  });

  // The page is served from localhost; the guard refuses 127.0.0.1.
  const guardedPage = async ctx => {
    const entry = `http://localhost:${target.address().port}/`;
    guard.addUrlGuardScript(ctx, {
      fallbackUrl: entry,
      refuseNavigation: t => new URL(t).hostname === '127.0.0.1',
    });
    const page = await ctx.newPage();
    await page.goto(entry);
    upgrades.length = 0;
    return page;
  };

  const openWs = (page, url) =>
    page.evaluate(
      u =>
        new Promise(resolve => {
          const ws = new WebSocket(u);
          ws.onopen = () => ws.send('hi');
          ws.onmessage = e => resolve(String(e.data));
          ws.onerror = () => resolve('error');
          ws.onclose = () => resolve('closed');
          setTimeout(() => resolve('timeout'), 3000);
        }),
      url,
    );

  test('a WebSocket to a refused host is closed before it connects', { skip }, async () => {
    upgrades.length = 0;
    const ctx = await browser.newContext();
    const page = await guardedPage(ctx);
    const out = await openWs(page, `ws://127.0.0.1:${target.address().port}/refused`);
    await ctx.close();
    assert.notEqual(out, 'echo:hi');
    assert.deepEqual(upgrades, []);
  });

  test('a WebSocket to an allowed host still works', { skip }, async () => {
    upgrades.length = 0;
    const ctx = await browser.newContext();
    const page = await guardedPage(ctx);
    const out = await openWs(page, `ws://localhost:${target.address().port}/ok`);
    await ctx.close();
    assert.equal(out, 'echo:hi');
    assert.deepEqual(upgrades, ['ws:/ok']);
  });

  test('the custom flow browser is launched through the egress proxy', () => {
    const src = fs.readFileSync(path.join(root, 'dist', 'crawlers', 'runCustom.js'), 'utf8');
    assert.match(src, /withEgressProxy\(baseLaunchOptions, entryIsInternal\)/);
    assert.match(src, /launchPersistentSafeContext\(userDataDirectory, \{\s*\.\.\.egressLaunchOptions/);
  });
});

describe('01a25036-asgard-0005: a FIFO planted as the pre-populated zip cannot hang startup', () => {
  const skip = process.platform === 'win32';
  test('findPrePopulatedSource returns instead of blocking on the FIFO', { skip }, async () => {
    const { execFileSync, spawn } = await import('node:child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25036-fifo-'));
    const fifo = path.join(dir, 'safe-browsing-db.zip');
    execFileSync('mkfifo', [fifo]);
    const mod = pathToFileURL(path.join(root, 'dist', 'safeBrowsingProfile.js')).href;
    const result = await new Promise(resolve => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', `const m = await import(${JSON.stringify(mod)}); await m.findPrePopulatedSource(); console.log('returned');`],
        { env: { ...process.env, SB_PREPOPULATED_ZIP: fifo, OOBEE_DISABLE_TELEMETRY: '1' } },
      );
      let out = '';
      child.stdout.on('data', d => { out += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve(out);
      });
    });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.match(result, /returned/);
  });
});

describe('01a25036-asgard-0006/0007: every -m header except content negotiation is a credential', async () => {
  const { hasCredentialHeaders } = await load('crawlers/commonCrawlerFunc.js');

  test('vendor API-key headers count as credentials', () => {
    for (const h of ['Ocp-Apim-Subscription-Key', 'X-Goog-Api-Key', 'X-Functions-Key', 'X-Algolia-API-Key', 'X-Gateway-Key']) {
      assert.equal(hasCredentialHeaders({ [h]: 'k' }), true, h);
    }
  });

  test('content-negotiation headers alone are not credentials', () => {
    assert.equal(hasCredentialHeaders({ Accept: 'text/html', 'Accept-Language': 'en', 'User-Agent': 'x' }), false);
    assert.equal(hasCredentialHeaders({}), false);
    assert.equal(hasCredentialHeaders(undefined), false);
  });

  const skip = !(await hasChromium());
  const { spawn } = await import('node:child_process');
  const runCli = args =>
    new Promise(resolve => {
      const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a25036-cli-'));
      const child = spawn(
        process.execPath,
        [path.join(root, 'dist', 'cli.js'), ...args, '-h', 'yes', '-g', 'yes', '-k', 'Oobee Test:accessibility@tech.gov.sg', '-e', outRoot],
        { cwd: root, env: { ...process.env, OOBEE_DISABLE_TELEMETRY: '1', OOBEE_VALIDATE_URL: '1' } },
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

  test('a cross-site entry redirect is refused for an Ocp-Apim-Subscription-Key header', { skip }, async () => {
    const seen = [];
    const target = await listen((req, res) => {
      seen.push(req.headers['ocp-apim-subscription-key'] || null);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html lang="en"><title>t</title><main>target</main></html>');
    });
    // localhost -> 127.0.0.1 is a different site.
    const entry = await listen((req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/` });
      res.end();
    });
    try {
      const { code, log } = await runCli(['-c', '2', '-u', `http://localhost:${entry.address().port}/`, '-m', 'Ocp-Apim-Subscription-Key SECRET']);
      assert.match(log, /redirected to a different site or origin/);
      assert.notEqual(code, 0);
    } finally {
      entry.close();
      target.close();
    }
    assert.ok(!seen.includes('SECRET'), JSON.stringify(seen));
  });
});
