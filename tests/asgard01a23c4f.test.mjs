// Tests for the asgard 01a23c4f scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright
// Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);

// remote.test resolves to a public address so sitemap URLs on it count as remote.
const dnsP = require('dns').promises;

const realLookup = dnsP.lookup;
dnsP.lookup = async (host, opts) =>
  host === 'remote.test' || host === 'x_y.remote.test'
    ? opts && opts.all
      ? [{ address: '93.184.216.34', family: 4 }]
      : { address: '93.184.216.34', family: 4 }
    : realLookup(host, opts);
syncBuiltinESMExports();

const yaml = require('js-yaml');
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const { getLinksFromSitemap } = await load('constants/common.js');
const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
const { handlePdfDownload } = await load('crawlers/pdfScanFunc.js');
const { CrawlRateController } = await load('crawlers/crawlRateController.js');

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe('01a23c4f-asgard-0001 GHCR publish workflow', () => {
  const wf = yaml.load(
    fs.readFileSync(path.join(root, '.github/workflows/docker-push-ghcr.yml'), 'utf8'),
  );

  test('every publishing job runs in the ghcr-publish environment', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      const env = typeof job.environment === 'string' ? job.environment : job.environment?.name;
      assert.equal(env, 'ghcr-publish', `job ${name}`);
    }
  });

  test('manual release builds check out the validated tag, not the dispatching branch', () => {
    const steps = Object.values(wf.jobs).flatMap(j => j.steps || []);
    const validate = steps.find(s => /Validate release_tag/i.test(s.name || ''));
    assert.ok(validate, 'release_tag validation step');
    assert.match(validate.run, /\$\{?INPUT_RELEASE_TAG/);
    assert.doesNotMatch(validate.run, /\$\{\{\s*inputs\.release_tag/);
    const checkouts = steps.filter(s => String(s.uses || '').startsWith('actions/checkout'));
    assert.ok(checkouts.length > 0);
    for (const c of checkouts) assert.match(String(c.with?.ref), /refs\/tags\/\{0\}/);
  });
});

describe('01a23c4f-asgard-0002 sitemap recursion bound', () => {
  const idx = children =>
    `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${children
      .map(c => `<sitemap><loc>${c}</loc></sitemap>`)
      .join('')}</sitemapindex>`;
  const set = urls =>
    `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
      .map(u => `<url><loc>${u}</loc></url>`)
      .join('')}</urlset>`;
  let dir;
  before(() => {
    dir = tmp('c4f-sm-');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('stops following nested sitemap indexes past depth 5', async () => {
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(dir, `leaf${i}.xml`), set([`http://example.com/d${i}`]));
      const children = [
        path.join(dir, `leaf${i}.xml`),
        ...(i < 9 ? [path.join(dir, `s${i + 1}.xml`)] : []),
      ];
      fs.writeFileSync(path.join(dir, `s${i}.xml`), idx(children));
    }
    const reqs = await getLinksFromSitemap(
      path.join(dir, 's0.xml'),
      1000,
      'chromium',
      path.join(dir, 'ud'),
      '',
      false,
      {},
    );
    assert.deepEqual(
      reqs.map(r => r.url),
      [0, 1, 2, 3, 4].map(i => `http://example.com/d${i}`),
    );
  });

  test('fetches at most 50 sitemaps per walk (OOBEE_MAX_SITEMAP_FETCHES=50; the default is 1000, 01a26056-asgard-0001)', async () => {
    const prev = process.env.OOBEE_MAX_SITEMAP_FETCHES;
    process.env.OOBEE_MAX_SITEMAP_FETCHES = '50';
    try {
      const leaves = [];
      for (let i = 0; i < 80; i++) {
        const f = path.join(dir, `w${i}.xml`);
        fs.writeFileSync(f, set([`http://example.com/w${i}`]));
        leaves.push(f);
      }
      fs.writeFileSync(path.join(dir, 'wide.xml'), idx(leaves));
      const reqs = await getLinksFromSitemap(
        path.join(dir, 'wide.xml'),
        1000,
        'chromium',
        path.join(dir, 'ud'),
        '',
        false,
        {},
      );
      assert.equal(reqs.length, 49); // the index itself is one of the 50
    } finally {
      if (prev === undefined) delete process.env.OOBEE_MAX_SITEMAP_FETCHES;
      else process.env.OOBEE_MAX_SITEMAP_FETCHES = prev;
    }
  });

  test('with the default limit a 300-child index is walked in full', async () => {
    const dir2 = tmp('c4f-wide300-');
    try {
      const leaves = [];
      for (let i = 0; i < 300; i++) {
        const f = path.join(dir2, `x${i}.xml`);
        fs.writeFileSync(f, set([`http://example.com/x${i}`]));
        leaves.push(f);
      }
      fs.writeFileSync(path.join(dir2, 'wide.xml'), idx(leaves));
      const reqs = await getLinksFromSitemap(
        path.join(dir2, 'wide.xml'),
        10000,
        'chromium',
        path.join(dir2, 'ud'),
        '',
        false,
        {},
      );
      assert.equal(reqs.length, 300);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe('01a23c4f-asgard-0006 remote sitemap URL never read from disk', () => {
  test('a malformed remote URL that path.resolve maps onto a local file is refused', async () => {
    const dir = tmp('c4f-mal-');
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      fs.mkdirSync(path.join(dir, 'https:', 'x_y.remote.test'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'leak.xml'),
        '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://x_y.remote.test/LEAKED</loc></url></urlset>',
      );
      const bad = 'https://x_y.remote.test/../../leak.xml';
      assert.ok(
        fs.existsSync(path.resolve(bad)),
        'precondition: the URL resolves to the local file',
      );
      const reqs = await getLinksFromSitemap(
        bad,
        100,
        'chromium',
        path.join(dir, 'ud'),
        '',
        false,
        {},
      );
      assert.deepEqual(
        reqs.map(r => r.url),
        [],
      );
    } finally {
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('01a23c4f-asgard-0003 local file entry under the URL guard', () => {
  let browser;
  let skip = false;
  let server;
  let hits = 0;
  let dir;
  before(async () => {
    try {
      browser = await chromium.launch();
    } catch {
      skip = 'no Playwright Chromium available';
      return;
    }
    dir = tmp('c4f-lf-');
    server = http.createServer((q, r) => {
      hits++;
      r.end('<title>SECRET</title>');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
  });
  after(async () => {
    await browser?.close();
    server?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const guarded = async (file, refuse) => {
    const context = await browser.newContext();
    const entry = pathToFileURL(file).href;
    addUrlGuardScript(context, {
      fallbackUrl: entry,
      allowChromeErrors: true,
      refuseNavigation: refuse,
    });
    const page = await context.newPage();
    let mainNavs = 0;
    page.on('framenavigated', f => {
      if (f === page.mainFrame()) mainNavs++;
    });
    const resp = await page.goto(entry);
    await page.waitForTimeout(1200);
    return { context, page, resp, entry, mainNavs: () => mainNavs };
  };

  test('the exact file:// entry is not blocked by the route', async t => {
    if (skip) return t.skip(skip);
    const file = path.join(dir, 'ok.html');
    fs.writeFileSync(file, '<title>ok</title><h1>ok</h1>');
    const { context, page, entry } = await guarded(file, async () => true);
    assert.equal(page.url(), entry);
    assert.equal(await page.title(), 'ok');
    await context.close();
  });

  test('a meta refresh to an internal host is aborted before it is sent and does not loop', async t => {
    if (skip) return t.skip(skip);
    hits = 0;
    const { port } = server.address();
    const file = path.join(dir, 'meta.html');
    fs.writeFileSync(
      file,
      `<meta http-equiv="refresh" content="0;url=http://localhost:${port}/latest/meta-data/">`,
    );
    const { context, page, mainNavs } = await guarded(
      file,
      async u => new URL(u).hostname === 'localhost',
    );
    assert.equal(hits, 0);
    assert.doesNotMatch(await page.content().catch(() => ''), /SECRET/);
    assert.ok(mainNavs() <= 3, `main-frame navigations: ${mainNavs()}`);
    await context.close();
  });
});

describe('01a23c4f-asgard-0004 PDFs spend from the page budget', () => {
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  const client = {
    stream: async ({ url }) => ({
      statusCode: url.includes('missing') ? 404 : 200,
      statusMessage: '',
      headers: {},
      ip: '93.184.216.34',
      stream: Readable.from([url.includes('notpdf') ? Buffer.from('<html></html>') : pdf]),
    }),
  };

  test('releaseSlot gives back a claimed slot', () => {
    const rc = new CrawlRateController(1, 1);
    assert.equal(rc.claimSlot(), true);
    assert.equal(rc.claimSlot(), false);
    rc.releaseSlot();
    assert.equal(rc.isLimitReached(), false);
    assert.equal(rc.claimSlot(), true);
    rc.releaseSlot();
    rc.releaseSlot();
    assert.equal(rc.claimSlot(), true);
    assert.equal(rc.claimSlot(), false);
  });

  test('only scanned PDFs keep their slot', async () => {
    const dir = tmp('c4f-pdf-');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const rc = new CrawlRateController(2, 4);
      const urlsCrawled = { scanned: [], userExcluded: [], error: [], invalid: [] };
      const pdfDownloads = [];
      const events = [];
      const urls = ['a', 'missing', 'notpdf', 'b', 'c'].map(n => `https://pub.example/${n}.pdf`);
      urls.splice(3, 0, 'file:///x.pdf');
      for (const u of urls) {
        if (!rc.claimSlot()) {
          events.push(`skip ${u}`);
          continue;
        }
        handlePdfDownload(
          'tok',
          pdfDownloads,
          { url: u, headers: {} },
          client,
          urlsCrawled,
          undefined,
          false,
          {
            onScanned: () => events.push(`scanned ${u} ${rc.isLimitReached()}`),
            onNotScanned: () => {
              rc.releaseSlot();
              events.push(`released ${u}`);
            },
          },
        );
        await Promise.all(pdfDownloads);
      }
      assert.deepEqual(events, [
        'scanned https://pub.example/a.pdf false',
        'released https://pub.example/missing.pdf',
        'released https://pub.example/notpdf.pdf',
        'released file:///x.pdf',
        'scanned https://pub.example/b.pdf true',
        'skip https://pub.example/c.pdf',
      ]);
      assert.equal(urlsCrawled.scanned.length, 2);
    } finally {
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('01a23c4f-asgard-0005 SOCKS tunnel backpressure', () => {
  const TOTAL = 64 * 1024 * 1024;
  const CHUNK = 64 * 1024;
  let srv;
  let wss;
  let proxyPort;
  let mode;
  let workerFlushed = 0;
  let proxy;
  const sockets = new Set();

  before(async () => {
    srv = http.createServer((q, r) => {
      r.setHeader('content-type', 'application/json');
      r.end('{}');
    });
    srv.on('connection', sock => sockets.add(sock));
    wss = new WebSocketServer({ server: srv });
    wss.on('connection', ws => {
      ws.once('message', () => {
        ws.send(JSON.stringify({ type: 'ready' }));
        if (mode === 'upload') {
          ws._socket.pause();
          return;
        }
        if (mode === 'flow') {
          ws.on('message', d => ws.send(d));
          return;
        }
        let sent = 0;
        const pump = () => {
          while (sent < TOTAL && ws.readyState === ws.OPEN && ws.bufferedAmount < 1024 * 1024) {
            sent += CHUNK;
            ws.send(Buffer.alloc(CHUNK), () => {
              workerFlushed += CHUNK;
            });
          }
          if (sent < TOTAL && ws.readyState === ws.OPEN) setTimeout(pump, 5);
        };
        pump();
      });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const probe = net.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    proxyPort = probe.address().port;
    await new Promise(r => probe.close(r));
    process.env.CF_WORKER_PROXY = `http://127.0.0.1:${srv.address().port}`;
    process.env.CF_WORKER_PROXY_PORT = String(proxyPort);
    const { startCfProxyWorker } = await load('cfProxyWorker.js');
    proxy = startCfProxyWorker();
    await proxy.ready;
  });
  after(async () => {
    for (const sock of sockets) sock.destroy();
    await proxy?.stop();
    wss.close();
    srv.close();
  });

  const openTunnel = async () => {
    const { port, username, password } = proxy.socks;
    const c = net.connect(port, '127.0.0.1');
    await new Promise(r => c.once('connect', r));
    c.write(Buffer.from([5, 1, 2]));
    await new Promise(r => c.once('data', r));
    c.write(Buffer.concat([
      Buffer.from([1, username.length]), Buffer.from(username),
      Buffer.from([password.length]), Buffer.from(password),
    ]));
    await new Promise(r => c.once('data', r));
    c.write(Buffer.from([5, 1, 0, 1, 93, 184, 216, 34, 1, 187]));
    const reply = await new Promise(r => c.once('data', r));
    assert.equal(reply[1], 0x00, 'SOCKS connect succeeded');
    return c;
  };
  const writeAll = (c, onAccepted) => {
    let n = 0;
    const pump = () => {
      while (n < TOTAL) {
        n += CHUNK;
        if (!c.write(Buffer.alloc(CHUNK), onAccepted)) {
          c.once('drain', pump);
          return;
        }
      }
    };
    pump();
  };
  const wait = ms => new Promise(r => setTimeout(r, ms));

  test('a client that stops reading stops the Worker stream', async () => {
    mode = 'download';
    workerFlushed = 0;
    const c = await openTunnel();
    c.pause();
    await wait(2500);
    assert.ok(workerFlushed < 16 * 1024 * 1024, `worker flushed ${workerFlushed} bytes`);
    c.destroy();
  });

  test('a stalled Worker stops accepting client data', async () => {
    mode = 'upload';
    let accepted = 0;
    const c = await openTunnel();
    writeAll(c, () => {
      accepted += CHUNK;
    });
    await wait(2500);
    assert.ok(accepted < 24 * 1024 * 1024, `client accepted ${accepted} bytes`);
    c.destroy();
  });

  test('data still flows end to end when both sides read', async () => {
    mode = 'flow';
    const c = await openTunnel();
    let got = 0;
    c.on('data', d => {
      got += d.length;
    });
    writeAll(c);
    const t = Date.now();
    while (got < TOTAL && Date.now() - t < 20000) await wait(50);
    assert.equal(got, TOTAL);
    c.destroy();
  });
});
