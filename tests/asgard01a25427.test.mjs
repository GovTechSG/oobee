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

describe('01a25427-asgard-0008: crawlLocalFile launches behind the egress proxy', () => {
  test('the local-file browser uses the public-entry egress proxy', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    process.env.CRAWLEE_HEADLESS = '1';
    const { default: constants } = await load('constants/constants.js');
    const { getEgressProxyUrl } = await load('crawlers/guards/egressProxy.js');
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
      assert.equal((r.urlsCrawled || r).scanned.length, 1);
      assert.equal(launched.length, 1);
      assert.equal(launched[0].proxy?.server, await getEgressProxyUrl(false));
    } finally {
      constants.launcher = original;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.join(root, 'results', token), { recursive: true, force: true });
    }
  });
});
