// Tests for the asgard 01a25427 scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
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
  // A job that only calls a reusable workflow (`uses:`) has no steps of its own.
  const runsRepoCode = job =>
    (job.steps || []).some(s => /\bnpm (ci|install(?! -g npm@)|run|pack|version)\b|node dist\//.test(s.run || ''));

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

describe('01a25427-asgard-0002: PDF downloads validate TLS certificates', () => {
  const https = require('node:https');
  const { execFileSync } = require('node:child_process');
  const { GotScrapingHttpClient } = require('crawlee');
  let handlePdfDownload;
  let srv;
  let port;
  let dir;
  const seenCookies = [];

  const hasOpenssl = (() => {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  const download = async (allowInsecureTls, session) => {
    const urlsCrawled = { scanned: [], userExcluded: [], error: [], invalid: [] };
    const pdfDownloads = [];
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      handlePdfDownload(
        'tok',
        pdfDownloads,
        { url: `https://127.0.0.1:${port}/doc.pdf`, headers: {} },
        new GotScrapingHttpClient(),
        urlsCrawled,
        session,
        true,
        undefined,
        allowInsecureTls,
      );
      await Promise.all(pdfDownloads);
    } finally {
      process.chdir(cwd);
    }
    return urlsCrawled;
  };

  test('setup', { skip: !hasOpenssl && 'openssl not installed' }, async () => {
    ({ handlePdfDownload } = await load('crawlers/pdfScanFunc.js'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25427-tls-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    srv = https.createServer(
      { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) },
      (req, res) => {
        seenCookies.push(req.headers.cookie);
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end(Buffer.from('%PDF-1.4\n%%EOF\n'));
      },
    );
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    port = srv.address().port;
  });

  test('a self-signed certificate is refused by default and no request is sent', { skip: !hasOpenssl }, async () => {
    seenCookies.length = 0;
    const session = { getCookieString: () => 'sid=secret' };
    const res = await download(false, session);
    assert.equal(res.scanned.length, 0);
    assert.equal(res.error.length, 1);
    assert.deepEqual(seenCookies, []);
  });

  test('OOBEE_ALLOW_INSECURE_TLS policy still downloads from a self-signed host', { skip: !hasOpenssl }, async () => {
    const res = await download(true);
    assert.equal(res.error.length, 0);
    assert.equal(res.scanned.length, 1);
  });

  test('teardown', { skip: !hasOpenssl }, async () => {
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

const http = require('node:http');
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

describe('01a25427-asgard-0003: sub-resource redirect hops get the egress check', () => {
  let skip = false;
  let target;
  let entry;
  const hits = [];
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    target = await listen((req, res) => {
      hits.push(req.url);
      res.end('SECRET');
    });
    const t = `http://0.0.0.0:${target.address().port}`;
    entry = await listen((req, res) => {
      if (req.url.startsWith('/r')) {
        res.statusCode = 302;
        res.setHeader('location', `${t}/hop${req.url}`);
        return res.end();
      }
      if (req.url !== '/') {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html lang="en"><title>t</title><main><h1>Page</h1>
<img src="/r-img" alt="x"><script>fetch('/r-fetch', { mode: 'no-cors' }).catch(() => {});</script></main></html>`);
    });
  });
  after(() => {
    entry?.close();
    target?.close();
  });

  test('npm API screenshot reopen does not follow redirects to 0.0.0.0', async t => {
    if (skip) return t.skip(skip);
    const entryUrl = `http://127.0.0.1:${entry.address().port}/`;
    const { init } = await load('npmIndex.js');
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25427-npm-'));
    process.chdir(dir);
    try {
      const oobee = await init({
        entryUrl,
        testLabel: 't',
        name: 'n',
        email: 'e@example.com',
        includeScreenshots: true,
      });
      hits.length = 0;
      await oobee.pushScanResults(
        {
          pageUrl: entryUrl,
          pageTitle: 't',
          axeScanResults: { violations: [], incomplete: [], passes: [], inapplicable: [], url: entryUrl },
        },
        'meta',
        [],
      );
      assert.deepEqual(hits, []);
    } finally {
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('01a25427-asgard-0005: one violation cannot fan out to a screenshot per page', () => {
  const pages = 40;
  const minimalPdf = n => {
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>'];
    const kids = Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(' ');
    objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
    for (let i = 0; i < n; i++) objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>');
    let out = '%PDF-1.4\n';
    const offsets = objs.map((body, i) => {
      const at = Buffer.byteLength(out);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
      return at;
    });
    const xref = Buffer.byteLength(out);
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    out += offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return out;
  };

  test('a violation spanning every page writes one PNG, for its last page', async () => {
    const { getPdfScreenshots } = await load('screenshotFunc/pdfScreenshotFunc.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25427-pdfshot-'));
    try {
      const pdfPath = path.join(dir, 'doc.pdf');
      fs.writeFileSync(pdfPath, minimalPdf(pages));
      const context = JSON.stringify({
        bbox: Array.from({ length: pages }, (_, p) => ({ p, rect: [10, 20, 110, 220] })),
      });
      const items = [
        { message: 'm', page: 1, context },
        { message: 'm', page: 1, context },
      ];
      const out = await getPdfScreenshots(pdfPath, items, path.join(dir, 'shot'));
      const pngs = fs.readdirSync(dir).filter(f => f.endsWith('.png')).sort();
      assert.deepEqual(pngs, ['shot-0.png', 'shot-1.png']);
      assert.deepEqual(out.map(it => path.basename(it.screenshotPath)), ['shot-0.png', 'shot-1.png']);
      assert.deepEqual(out.map(it => it.page), [pages, pages]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('01a25427-asgard-0006: the shipped client scanner never reuses the host Sentry', () => {
  const bundlePath = path.join(root, 'oobee-client-scanner.js');

  test('the committed bundle loads its SDK in an isolated frame and matches its SRI file', async () => {
    const { createHash } = await import('node:crypto');
    const bundle = fs.readFileSync(bundlePath, 'utf8');
    const start = bundle.indexOf('function _oobeeLoadSentry()');
    assert.ok(start > 0, '_oobeeLoadSentry missing from the bundle');
    const loader = bundle.slice(start, bundle.indexOf('function _oobeeBuildWcagData', start));
    assert.doesNotMatch(loader, /resolve\(window\.Sentry\)/);
    assert.match(loader, /data-oobee-telemetry/);
    assert.match(loader, /resolve\(frameWindow\.Sentry\)/);
    const sri = `sha384-${createHash('sha384').update(fs.readFileSync(bundlePath)).digest('base64')}`;
    assert.equal(fs.readFileSync(`${bundlePath}.sha384`, 'utf8').trim(), sri);
  });
});

describe('01a25427-asgard-0007: the CF worker example refuses header syntax in the hostname', () => {
  // The worker imports cloudflare:sockets, so its pure helpers are evaluated in isolation.
  const src = fs.readFileSync(path.join(root, 'examples', 'cf-worker-proxy.example.js'), 'utf8');
  const fnSource = name => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} missing from the worker example`);
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
      if (src[i] === '{') depth++;
      if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(`unterminated ${name}`);
  };
  const helpers = () =>
    new Function(
      `${fnSource('ipToBytes')}\n${fnSource('isValidTargetHostname')}\n${fnSource('connectAuthority')}\n` +
        'return { isValidTargetHostname, connectAuthority };',
    )();

  test('CRLF, spaces and non-strings are refused; names and IP literals pass', () => {
    const { isValidTargetHostname } = helpers();
    for (const bad of [
      'a.example:443 HTTP/1.1\r\nX-Injected: 1\r\n\r\nGET http://internal.example/ HTTP/1.1',
      'a.example\r\n',
      'a.example\n',
      'a example',
      'a.example:443',
      '1\r\n::',
      '',
      ['a.example'],
      { toString: () => 'a.example' },
      'a'.repeat(254),
    ]) {
      assert.equal(isValidTargetHostname(bad), false, JSON.stringify(String(bad)));
    }
    for (const good of ['example.com', 'www.tech.gov.sg', '_dmarc.example.com', 'xn--bcher-kva.example', '8.8.8.8', '2001:db8:0:0:0:0:0:1', '::1']) {
      assert.equal(isValidTargetHostname(good), true, good);
    }
  });

  test('the message handler checks the hostname and IPv6 targets are bracketed in CONNECT', () => {
    const handler = src.slice(src.indexOf("addEventListener(\n      'message'"));
    assert.ok(
      handler.indexOf('isValidTargetHostname(hostname)') > 0 &&
        handler.indexOf('isValidTargetHostname(hostname)') < handler.indexOf('connectViaUpstreamProxy(hostname'),
    );
    const { connectAuthority } = helpers();
    assert.equal(connectAuthority('2001:db8:0:0:0:0:0:1', 443), '[2001:db8:0:0:0:0:0:1]:443');
    assert.equal(connectAuthority('example.com', 443), 'example.com:443');
    assert.match(fnSource('connectViaUpstreamProxy'), /CONNECT \$\{authority\} HTTP\/1\.1/);
  });
});

describe('01a25427-asgard-0009: a remote sitemap cannot list file: or other non-http(s) entries', () => {
  // Loopback sitemaps are refused up front, so `pub.test` (unresolvable, hence
  // "public" to the pre-checks) is pointed at a loopback server in a child process.
  const worker = `
    import net from 'node:net';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { port, dir } = JSON.parse(process.env.OOBEE_A25427_CASE);
    const load = p => import(pathToFileURL(path.resolve('dist', p)).href);
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      const o = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (o && typeof o === 'object' && o.host === 'pub.test') { o.host = '127.0.0.1'; delete o.lookup; }
      return connect.apply(this, args);
    };
    const { default: constants } = await load('constants/constants.js');
    const common = await load('constants/common.js');
    const rules = '--host-resolver-rules=MAP pub.test 127.0.0.1';
    const launcher = constants.launcher;
    constants.launcher = {
      launch: o => launcher.launch({ ...o, args: [...(o.args || []), rules] }),
      launchPersistentContext: (d, o) => launcher.launchPersistentContext(d, { ...o, args: [...(o.args || []), rules] }),
    };
    const base = 'http://pub.test:' + port;
    const links = await common.getLinksFromSitemap(base + '/sitemap.xml', 10, 'chromium', dir, base + '/', false, {});
    console.log('RESULT' + JSON.stringify(links.map(l => l.url ?? l)));
    process.exit(0);
  `;

  test('isFilePath recognises every file: spelling', async () => {
    const { isFilePath } = await load('constants/common.js');
    for (const u of ['file:///etc/hosts', 'file:/etc/hosts', 'file:etc/hosts', 'FILE:///etc/hosts', ' file:/etc/hosts']) {
      assert.equal(isFilePath(u), true, u);
    }
    assert.equal(isFilePath('https://example.com/file:/x'), false);
  });

  test('only the http(s) entry of a remote urlset is kept', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { spawn } = await import('node:child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25427-s9-'));
    const site = await listen((req, res) => {
      const b = `http://pub.test:${site.address().port}`;
      res.setHeader('content-type', 'application/xml');
      res.end(
        '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
          [`${b}/ok`, 'file:/etc/hosts', 'file:etc/hosts', 'FILE:///etc/hosts', 'javascript:alert(1)', 'data:text/html,x']
            .map(u => `<url><loc>${u}</loc></url>`)
            .join('') +
          '</urlset>',
      );
    });
    try {
      const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
        cwd: root,
        env: { ...process.env, CRAWLEE_HEADLESS: '1', OOBEE_A25427_CASE: JSON.stringify({ port: site.address().port, dir }) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', d => { output += d; });
      child.stderr.on('data', d => { output += d; });
      assert.equal(await new Promise(r => child.on('exit', r)), 0, output.slice(-2000));
      assert.deepEqual(JSON.parse(output.match(/RESULT(.*)/)[1]), [`http://pub.test:${site.address().port}/ok`]);
    } finally {
      site.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('01a25427-asgard-0010: page scripts cannot read the overlay scanned-page history', () => {
  test('the list renders in a shadow root the main world cannot reach', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { addOverlayMenu } = await load('crawlers/custom/utils.js');
    const { createOverlayWorld } = await load('crawlers/custom/overlayWorld.js');
    const secret = 'https://intranet.example/admin/users?token=SECRET123';
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.route('http://third-party.test/**', r =>
        r.fulfill({
          contentType: 'text/html',
          body: `<html><head><title>t</title><script>
            window.__roots = [];
            const orig = Element.prototype.attachShadow;
            Element.prototype.attachShadow = function (o) { const r = orig.call(this, o); window.__roots.push(r); return r; };
          </script></head><body><main><h1>Third party</h1></main></body></html>`,
        }),
      );
      await page.goto('http://third-party.test/');
      const world = await createOverlayWorld(page, {
        handleOnScanClick: () => null,
        handleOnStopClick: () => null,
        updateMenuPos: () => null,
      });
      assert.ok(world);
      await addOverlayMenu(
        page,
        { scanned: [{ url: secret, pageTitle: 'Admin users SECRET123' }] },
        'RIGHT',
        { inProgress: false, collapsed: false },
        world,
      );
      const seen = await page.evaluate(() => {
        const host = document.getElementById('oobeeShadowHost');
        return {
          host: !!host,
          shadowRoot: host ? host.shadowRoot : 'no host',
          hooked: window.__roots.length,
          text: document.documentElement.innerHTML.includes('SECRET123') || document.body.innerText.includes('SECRET123'),
        };
      });
      assert.deepEqual(seen, { host: true, shadowRoot: null, hooked: 0, text: false });

      const cdp = await page.context().newCDPSession(page);
      const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
      const texts = [];
      const walk = n => {
        if (n.nodeType === 3) texts.push(n.nodeValue);
        [...(n.children || []), ...(n.shadowRoots || [])].forEach(walk);
      };
      walk(root);
      assert.ok(texts.some(v => v.includes('Admin users SECRET123')), 'scanned history is no longer rendered');
    } finally {
      await browser.close();
    }
  });
});

describe('01a25427-asgard-0008: crawlLocalFile launches behind the egress proxy', () => {
  test('the local-file browser uses the public-entry egress proxy', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    process.env.CRAWLEE_HEADLESS = '1';
    const { default: constants } = await load('constants/constants.js');
    const { getEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const { crawlLocalFile } = await load('crawlers/crawlLocalFile.js');
    const launched = [];
    const original = constants.launcher;
    constants.launcher = new Proxy(original, {
      get(target, prop) {
        if (prop === 'launchPersistentContext') {
          return (dir, opts) => {
            launched.push(opts);
            return target.launchPersistentContext(dir, opts);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25427-lf-'));
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, '<html lang="en"><head><title>p</title></head><body><main><h1>p</h1></main></body></html>');
    const token = `a25427_lf_${Date.now()}`;
    // crawlLocalFile shallow-copies the process-wide urlsCrawledObj, so earlier tests share its arrays.
    const scannedBefore = constants.urlsCrawledObj.scanned.length;
    try {
      const r = await crawlLocalFile({
        url: file,
        randomToken: token,
        host: '',
        viewportSettings: { playwrightDeviceDetailsObject: {} },
        maxRequestsPerCrawl: 1,
        browser: 'chromium',
        userDataDirectory: path.join(dir, 'ud'),
        specifiedMaxConcurrency: 1,
        fileTypes: 'html-only',
        blacklistedPatterns: [],
        includeScreenshots: false,
        extraHTTPHeaders: {},
      });
      assert.equal((r.urlsCrawled || r).scanned.length, scannedBefore + 1);
      assert.equal(launched.length, 1);
      assert.deepEqual(launched[0].proxy, await getEgressProxy(false));
    } finally {
      constants.launcher = original;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.join(root, 'results', token), { recursive: true, force: true });
    }
  });
});

describe('01a25427-asgard-0004: the local tunnel demands credentials', () => {
  const net = require('node:net');
  const saved = {};
  let proxy;
  let target;
  let targetHits = 0;

  const firstReply = (port, bytes) =>
    new Promise(resolve => {
      const c = net.connect(port, '127.0.0.1');
      const done = v => {
        clearTimeout(t);
        c.destroy();
        resolve(v);
      };
      const t = setTimeout(() => done('timeout'), 2000);
      c.on('data', d => done([...d]));
      c.on('error', () => done('error'));
      c.on('close', () => done('closed'));
      c.write(Buffer.from(bytes));
    });
  const connectVia = (auth, dest) =>
    new Promise(resolve => {
      const headers = auth ? { 'proxy-authorization': `Basic ${Buffer.from(auth).toString('base64')}` } : {};
      const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: dest, headers });
      req.on('connect', (res, sock) => {
        sock.destroy();
        resolve(res.statusCode);
      });
      req.on('response', res => resolve(res.statusCode));
      req.on('error', () => resolve('error'));
      req.end();
    });

  before(async () => {
    for (const k of ['FAMILY_DNS', 'CF_FAMILY_DNS', 'CF_WORKER_PROXY', 'CF_WORKER_PROXY_PORT', 'INCLUDE_PROXY']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    const probe = await listen(() => {});
    process.env.CF_WORKER_PROXY_PORT = String(probe.address().port);
    await new Promise(r => probe.close(r));
    process.env.FAMILY_DNS = '1';
    target = await listen((req, res) => {
      targetHits++;
      res.end('SECRET');
    });
    const { startFamilyDnsLocalProxy } = await load('cfProxyWorker.js');
    proxy = startFamilyDnsLocalProxy();
    await proxy.ready;
  });
  after(async () => {
    await proxy?.stop();
    target?.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('a NO-AUTH SOCKS5 client gets no tunnel on the advertised port', async () => {
    assert.notDeepEqual(await firstReply(proxy.port, [5, 1, 0]), [5, 0]);
  });

  test('a CONNECT without the tunnel credentials is answered 407', async () => {
    assert.equal(await connectVia(null, `127.0.0.1:${target.address().port}`), 407);
    assert.equal(await connectVia('user:wrong', `127.0.0.1:${target.address().port}`), 407);
  });

  test('the internal SOCKS5 listener refuses NO-AUTH and wrong credentials', async () => {
    const { port, username } = proxy.socks;
    assert.deepEqual(await firstReply(port, [5, 1, 0]), [5, 0xff]);
    const c = net.connect(port, '127.0.0.1');
    c.write(Buffer.from([5, 1, 2]));
    assert.deepEqual([...(await new Promise(r => c.once('data', r)))], [5, 2]);
    c.write(Buffer.concat([Buffer.from([1, username.length]), Buffer.from(username), Buffer.from([1, 0x78])]));
    assert.deepEqual([...(await new Promise(r => c.once('data', r)))], [1, 1]);
    c.destroy();
  });

  test('with credentials the tunnel still applies its egress policy', async () => {
    const status = await connectVia(`${proxy.username}:${proxy.password}`, `127.0.0.1:${target.address().port}`);
    assert.notEqual(status, 407);
    assert.notEqual(status, 200);
    assert.equal(targetHits, 0);
  });

  test('the browser is pointed at the tunnel with credentials, even with INCLUDE_PROXY', async () => {
    process.env.INCLUDE_PROXY = 'only.example';
    try {
      const { getProxyInfo, proxyInfoToResolution } = await load('proxyService.js');
      const res = proxyInfoToResolution(getProxyInfo());
      assert.equal(res.kind, 'manual');
      assert.match(res.settings.server, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(res.settings.username && res.settings.password);
      assert.equal(res.settings.server, proxy.server);
      assert.equal(res.settings.username, proxy.username);
      assert.equal(res.settings.password, proxy.password);
    } finally {
      delete process.env.INCLUDE_PROXY;
    }
  });
});
