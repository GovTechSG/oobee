// Real browser/crawler regression tests. All fixture responses are intercepted;
// optional live coverage: OOBEE_REDIRECT_TEST_URLS='["https://proxy.example/path"]'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const proxy = 'https://proxy.example.test/page';
const destination = 'https://site.example.test/page';

// Each crawl gets a fresh process: Crawlee caches its dataset and queue globally.
const worker = `
  import fs from 'node:fs';
  import path from 'node:path';
  import { pathToFileURL } from 'node:url';
  import dns from 'node:dns/promises';
  import { chromium } from 'playwright';
  import { Minimatch } from 'minimatch';
  const config = JSON.parse(process.env.OOBEE_REDIRECT_CASE);
  let suppressedNavigationResponses = 0;
  const routeReadyAtNavigation = [];
  let checkpointPauseRequested = false;
  let injectedPeriodicFailures = 0;
  const navigationVisits = [];
  if (config.intelligentStop) {
    delete process.env.GOOGLE_SAFE_BROWSING;
    process.env.OOBEE_CONSECUTIVE_MAX_RETRIES = config.intelligentStop === 'failure-threshold' ? '1' : '0';
    process.env.OOBEE_MAX_RATCHET_CYCLES = '0';
    process.env.OOBEE_MAX_IDLE_MINUTES = config.intelligentStop === 'idle-timeout' ? '0.25' : '0';
  }
  const checkpointPauses = [];
  const load = p => import(pathToFileURL(path.resolve('dist', p)).href);
  if (!config.live) {
    const lookup = dns.lookup;
    dns.lookup = (host, options) => host.endsWith('.test')
      ? Promise.resolve([{ address: '93.184.216.34', family: 4 }])
      : lookup(host, options);
    const launch = chromium.launchPersistentContext.bind(chromium);
    chromium.launchPersistentContext = async (...args) => {
      const context = await launch(...args);
      if (config.checkpointDrain) {
        context.on('page', page => {
          const query = page.$$.bind(page);
          page.$$ = async (...args) => {
            // Hold the seed's post-scan click discovery until checkpoint pause starts.
            // Other handlers can run: accepting outcome 2 must request the pause,
            // without waiting for the seed's discovery to finish first.
            if (page.url() === config.url && !checkpointPauseRequested) {
              const deadline = Date.now() + 30_000;
              while (!checkpointPauseRequested && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 20));
              }
              if (!checkpointPauseRequested) throw new Error('Checkpoint pause was never requested');
            }
            return query(...args);
          };
        });
      }
      if (config.missingNavigationResponse) {
        context.on('page', page => {
          if (config.missingNavigationResponse === 'always') {
            const on = page.on.bind(page);
            page.on = (event, listener) => event === 'response' ? page : on(event, listener);
          }
          const goto = page.goto.bind(page);
          page.goto = async (...navigationArgs) => {
            const response = await goto(...navigationArgs);
            if (navigationArgs[0] === config.url &&
              (config.missingNavigationResponse === 'always' || suppressedNavigationResponses === 0)) {
              suppressedNavigationResponses++;
              return null;
            }
            return response;
          };
        });
      }
      await context.route('**/*', route => {
        const url = route.request().url();
        if (config.intelligentStop && route.request().isNavigationRequest()) navigationVisits.push(url);
        if (config.intelligentStop && config.intelligentStop !== 'failure-threshold' &&
          config.sitemapSources.includes(url)) {
          // Let one source exceed the idle window without delaying healthy domain pages.
          if (config.intelligentStop === 'idle-timeout') {
            return new Promise(resolve => setTimeout(resolve, 16_000)).then(() => route.abort('blockedbyclient'));
          }
          return route.abort('blockedbyclient');
        }
        if (config.safeBrowsingBlock && url === config.url) {
          // Simulate the navigation error used by the Safe Browsing handler.
          process.env.GOOGLE_SAFE_BROWSING = '1';
          return route.abort('blockedbyclient');
        }
        if (config.routes?.[url]) return route.fulfill(config.routes[url]);
        if (config.remote && url === config.sitemap) return route.fulfill({
          contentType: config.extension === 'txt' ? 'text/plain' : 'application/xml',
          body: config.sitemapBody,
        });
        if (url === config.url) return route.fulfill({
          contentType: 'text/html',
          body: '<script>location.replace(' + JSON.stringify(config.destination) + ')</script>',
        });
        if (url === config.destination) return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html lang="en"><title>Redirect destination</title><main><h1>Destination</h1><img src="data:image/png;base64,AA=="></main></html>',
        });
        return route.abort();
      });
      if (config.slowRouteSetup) {
        // Keep the fixture route active while the crawler installs its own guard.
        const registerRoute = context.route.bind(context);
        let routeReady = false;
        context.route = async (...args) => {
          await new Promise(resolve => setTimeout(resolve, 150));
          await registerRoute(...args);
          routeReady = true;
        };
        context.on('page', page => {
          const goto = page.goto.bind(page);
          page.goto = (url, options) => {
            if (url === config.url) routeReadyAtNavigation.push(routeReady);
            return goto(url, options);
          };
        });
      }
      return context;
    };
  }
  const { default: constants, FileTypes } = await load('constants/constants.js');
  if (config.robotsDisallowedUrls) {
    constants.robotsTxtUrls = {
      [new URL(config.url).origin]: { disallowedUrls: config.robotsDisallowedUrls.map(pattern => new Minimatch(pattern)), allowedUrls: [] },
    };
  }
  const { crawlLocalFile } = await load('crawlers/crawlLocalFile.js');
  const { default: crawlSitemap } = await load('crawlers/crawlSitemap.js');
  const { default: crawlDomain } = await load('crawlers/crawlDomain.js');
  const { default: crawlIntelligent } = await load('crawlers/crawlIntelligentSitemap.js');
  const crawl = config.domain ? crawlDomain : config.sitemapDefaults || config.remote ? crawlSitemap : crawlLocalFile;
  constants.exportDirectory = path.join(config.dir, 'results');
  process.env.CRAWLEE_STORAGE_DIR = constants.exportDirectory;
  let checkpointProgressTracker;
  let scanDiscovery;
  let scanCheckpoint;
  if (config.trackProgress) {
    const { CheckpointScanPageProgressTracker } = await load('resume/checkpointScanPageProgressTracker.js');
    checkpointProgressTracker = await CheckpointScanPageProgressTracker.open('discovery-test', path.join(config.dir, 'temporary-scan-state'), config.dir);
    const { ScanDiscoveryQueue } = await load('resume/pageDiscovery/scanDiscoveryQueue.js');
    scanDiscovery = await ScanDiscoveryQueue.open('discovery-test', path.join(config.dir, 'temporary-scan-state'),
      config.intelligentStop ? 'crawlIntelligent-sitemap' : config.domain ? 'crawlDomain' : 'crawlSitemap',
      config.intelligentStop ? 'crawlIntelligent-discovery' : undefined);
    if (config.intelligentStop) {
      scanDiscovery.intelligentCrawl = { phase: 'sitemap', sitemapUrls: [config.sitemap] };
      scanDiscovery.sitemapFetchSummary = { totalLinksFetchedFromSitemaps: config.sitemapSources.length, fetchedSitemaps: [] };
      for (const url of config.sitemapSources) {
        await scanDiscovery.queue.addRequest({ url, label: url });
        checkpointProgressTracker.discover(url);
      }
    }
    if (config.duplicateResumeRequests || config.competingClaim) {
      // Distinct screenshot bytes expose orphan assets even for identical pages.
      const { issueScreenshot, writeIssueScreenshot } = await import('./tests/fixtures/issueScreenshot.mjs');
      const source = path.join(config.dir, 'attempt');
      const save = checkpointProgressTracker.saveFindings.bind(checkpointProgressTracker);
      let sequence = 0;
      checkpointProgressTracker.saveFindings = async (...args) => {
        const image = Buffer.concat([issueScreenshot, Buffer.from(String(++sequence))]);
        const screenshotPath = await writeIssueScreenshot(source, image);
        args[3].mustFix.rules['fixture-image'] = { items: [{ screenshotPath }] };
        args[4] = source;
        return save(...args);
      };
    }
    if (config.competingClaim) {
      // Simulate another handler taking the last slot just before this one tries.
      const { CrawlRateController } = await load('crawlers/crawlRateController.js');
      const claim = CrawlRateController.prototype.claimSlot;
      CrawlRateController.prototype.claimSlot = function () {
        claim.call(this);
        return claim.call(this);
      };
    }
    if (config.failFindingsAssetUrl) {
      const saveFindings = checkpointProgressTracker.saveFindings.bind(checkpointProgressTracker);
      checkpointProgressTracker.saveFindings = (...args) => {
        if (args[0] === config.failFindingsAssetUrl) {
          const findings = structuredClone(args[3]);
          findings.mustFix.rules['missing-checkpoint-image'] = {
            items: [{ screenshotPath: 'elemScreenshots/html/' + 'f'.repeat(64) + '.jpeg' }],
          };
          args[3] = findings;
        }
        return saveFindings(...args);
      };
    }
    if (config.checkpointDrain || config.failFindingsAssetUrl || config.failFirstPeriodicCheckpoint ||
      config.intelligentStop || config.checkpointAtPageLimit) {
      const { ScanCheckpointCoordinator } = await load('resume/scanCheckpointCoordinator.js');
      scanCheckpoint = new ScanCheckpointCoordinator({
        schemaVersion: 1, scanId: 'discovery-test',
        checkpoint: { kind: 'local', directory: config.dir },
        checkpointEveryOutcomes: 2,
        entryUrl: config.url,
        scanOptions: { scanner: config.intelligentStop ? 'Intelligent' : 'Website', maxpages: config.maxPages, fileTypes: FileTypes.HtmlOnly },
      }, checkpointProgressTracker, scanDiscovery);
      if (config.failFirstPeriodicCheckpoint) {
        const publish = scanCheckpoint.publishCheckpoint.bind(scanCheckpoint);
        scanCheckpoint.publishCheckpoint = async reason => {
          if (reason === 'periodic' && injectedPeriodicFailures === 0) {
            injectedPeriodicFailures++;
            throw Object.assign(new Error('Intentional transient checkpoint write failure'), { code: 'ENOSPC' });
          }
          return publish(reason);
        };
      }
      const record = scanCheckpoint.recordOutcome.bind(scanCheckpoint);
      const observedPools = new WeakSet();
      scanCheckpoint.recordOutcome = (pool, canResume) => {
        if (!observedPools.has(pool)) {
          observedPools.add(pool);
          const pause = pool.pause.bind(pool);
          pool.pause = async () => {
            checkpointPauseRequested = true;
            const observation = {
              acceptedAtPause: checkpointProgressTracker.getPages().filter(page => page.status === 'scanned').length,
              activeAtPause: pool.currentConcurrency,
              maxConcurrencyAtPause: pool.maxConcurrency,
            };
            checkpointPauses.push(observation);
            await pause();
            observation.activeAfterDrain = pool.currentConcurrency;
          };
        }
        record(pool, canResume);
      };
    }
    if (config.duplicateResumeRequests) {
      // A previous 403 can leave both the original request and its retry record.
      checkpointProgressTracker.recordFailure(config.url, 403, 'Previous attempt was forbidden');
      await scanDiscovery.queue.addRequest({ url: config.url, label: config.url });
      await scanDiscovery.queue.addRequest({
        url: config.url, label: config.url, uniqueKey: 'ratelimit_' + config.url,
        userData: { rateLimitRetried: true },
      });
    }
  }
  const { urlsCrawled } = config.intelligentStop ? await crawlIntelligent(
    config.url, 'redirect-test', '',
    { playwrightDeviceDetailsObject: { viewport: { width: 1280, height: 720 } } },
    config.maxPages, process.env.OOBEE_REDIRECT_TEST_BROWSER || 'chromium', path.join(config.dir, 'profile'),
    'same-domain', 1, FileTypes.HtmlOnly, [], false, false, {}, true, 0, [],
    checkpointProgressTracker, scanDiscovery, scanCheckpoint,
  ) : await crawl({
    ...(config.domain ? { url: config.url, safeMode: !config.checkpointDrain } : config.sitemapDefaults || config.remote
      ? { sitemapUrl: config.sitemap, crawledFromLocalFile: !config.remote }
      : { url: config.sitemap }),
    randomToken: 'redirect-test', host: '',
    viewportSettings: { playwrightDeviceDetailsObject: { viewport: { width: 1280, height: 720 } } },
    maxRequestsPerCrawl: config.maxPages || 10, browser: process.env.OOBEE_REDIRECT_TEST_BROWSER || 'chromium',
    userDataDirectory: path.join(config.dir, 'profile'), specifiedMaxConcurrency: config.concurrency || 1,
    fileTypes: FileTypes.HtmlOnly, blacklistedPatterns: [],
    includeScreenshots: false, extraHTTPHeaders: {},
    ...(config.strategy && { strategy: config.strategy }),
    ...(checkpointProgressTracker && { checkpointProgressTracker }),
    ...(scanDiscovery && { scanDiscovery }),
    ...(scanCheckpoint && { scanCheckpoint }),
  });
  fs.writeFileSync(path.join(config.dir, 'outcome.json'), JSON.stringify({
    ...urlsCrawled,
    ...(config.intelligentStop && { navigationVisits }),
    ...(config.missingNavigationResponse && { suppressedNavigationResponses }),
    ...(config.slowRouteSetup && { routeReadyAtNavigation }),
    ...(config.failFirstPeriodicCheckpoint && { injectedPeriodicFailures }),
    ...(checkpointProgressTracker && { progress: checkpointProgressTracker.getPages() }),
    ...(scanDiscovery && { discovery: JSON.parse(fs.readFileSync(scanDiscovery.statePath, 'utf8')) }),
    ...(scanCheckpoint && {
      checkpointPauses,
      latestCheckpoint: JSON.parse(fs.readFileSync(path.join(config.dir, 'latest.json'), 'utf8')),
      checkpoints: fs.readdirSync(path.join(config.dir, 'checkpoint.snapshots'))
        .filter(name => !name.startsWith('.'))
        .map(name => JSON.parse(fs.readFileSync(path.join(config.dir, 'checkpoint.snapshots', name, 'checkpoint.json'), 'utf8'))),
    }),
  }));
  await scanDiscovery?.close();
  checkpointProgressTracker?.close();
  // Crawlee's shared local proxy keeps the worker alive after run() resolves.
  process.exit(0);
`;

async function crawl(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-redirect-'));
  try {
    const sitemap = config.sitemap || config.remote ? config.sitemap || `https://proxy.example.test/sitemap.${config.extension || 'xml'}`
      : path.join(dir, `sitemap.${config.extension || 'xml'}`);
    const sitemapBody = config.sitemapBody ?? (config.extension === 'txt' ? config.url
      : `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${config.url.replaceAll('&', '&amp;')}</loc></url></urlset>`);
    if (!config.remote) fs.writeFileSync(sitemap, sitemapBody);
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--use-system-ca', '--input-type=module', '-e', worker], {
        cwd: root,
        env: {
          ...process.env, OOBEE_DISABLE_TELEMETRY: '1', CRAWLEE_HEADLESS: '1',
          OOBEE_LOGS_PATH: dir, OOBEE_VERBOSE: '1', CRAWLEE_LOG_LEVEL: 'ERROR',
          OOBEE_REDIRECT_CASE: JSON.stringify({ ...config, dir, sitemap, sitemapBody }),
        },
      });
      let log = '';
      child.stdout.on('data', d => { log += d; });
      child.stderr.on('data', d => { log += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, log }); });
    });
    assert.equal(result.code, 0, result.log);
    assert.ok(fs.existsSync(path.join(dir, 'outcome.json')), result.log + fs.readdirSync(dir)
      .filter(f => f.endsWith('.txt')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n'));
    const outcome = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    if (config.duplicateResumeRequests || config.competingClaim) {
      const findings = path.join(dir, 'findings');
      const files = fs.existsSync(findings) ? fs.readdirSync(findings).map(name => 'findings/' + name) : [];
      const referenced = outcome.progress.map(row => row.findings_file).filter(Boolean);
      assert.deepEqual(files.sort(), referenced.sort(), 'Every retained findings file must have a scanned row');
      const images = path.join(dir, 'elemScreenshots', 'html');
      const screenshots = fs.existsSync(images) ? fs.readdirSync(images) : [];
      const expected = referenced.map(file => {
        const { findings } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        return path.basename(findings.mustFix.rules['fixture-image'].items[0].screenshotPath);
      });
      assert.deepEqual(screenshots.sort(), expected.sort(), 'Only referenced screenshots should be retained');
    }
    return outcome;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const extension of ['xml', 'txt']) {
  test(`local ${extension} sitemap follows a sibling-host redirect with same-domain`, async () => {
    const result = await crawl({ url: proxy, destination, extension, strategy: 'same-domain' });
    assert.equal(result.scanned.length, 1, JSON.stringify(result));
    assert.equal(result.scanned[0].url, proxy);
    assert.equal(result.scanned[0].actualUrl, destination);
    assert.equal(result.scanned[0].pageTitle, 'Redirect destination');
  });

  test(`local ${extension} sitemap follows a sibling-host redirect by default`, async () => {
    const result = await crawl({ url: proxy, destination, extension });
    assert.equal(result.scanned.length, 1, JSON.stringify(result));
    assert.equal(result.scanned[0].actualUrl, destination);
    assert.deepEqual(result.notScannedRedirects, []);
  });
}

for (const sitemapDefaults of [false, true]) {
  test(`${sitemapDefaults ? 'shared' : 'local'} sitemap: same-hostname excludes a sibling-host redirect`, async () => {
    const result = await crawl({ url: proxy, destination, sitemapDefaults, strategy: 'same-hostname' });
    assert.equal(result.scanned.length, 0);
    assert.deepEqual(result.notScannedRedirects, [{ fromUrl: proxy, toUrl: destination }]);
    assert.ok(result.userExcluded.some(p => p.url === proxy && p.actualUrl === destination));
  });

  test(`${sitemapDefaults ? 'shared' : 'local'} sitemap: default excludes a redirect to another parent domain`, async () => {
    const target = 'https://unrelated.test/page';
    const result = await crawl({ url: proxy, destination: target, sitemapDefaults });
    assert.equal(result.scanned.length, 0);
    assert.deepEqual(result.notScannedRedirects, [{ fromUrl: proxy, toUrl: target }]);
  });
}

test('same-domain still excludes a redirect to another parent domain', async () => {
  const target = 'https://unrelated.test/page';
  const result = await crawl({ url: proxy, destination: target, strategy: 'same-domain' });
  assert.equal(result.scanned.length, 0);
  assert.deepEqual(result.notScannedRedirects, [{ fromUrl: proxy, toUrl: target }]);
});

test('shared sitemap crawler follows a sibling-host redirect by default', async () => {
  const result = await crawl({ url: proxy, destination, sitemapDefaults: true });
  assert.equal(result.scanned.length, 1, JSON.stringify(result));
  assert.equal(result.scanned[0].actualUrl, destination);
  assert.deepEqual(result.notScannedRedirects, []);
});

test('shared sitemap crawler: explicit all permits an unrelated-domain redirect', async () => {
  const target = 'https://unrelated.test/page';
  const result = await crawl({ url: proxy, destination: target, sitemapDefaults: true, strategy: 'all' });
  assert.equal(result.scanned.length, 1, JSON.stringify(result));
  assert.equal(result.scanned[0].actualUrl, target);
});

for (const strategy of [undefined, 'same-hostname', 'all']) {
  test(`remote sitemap: ${strategy || 'default'} controls redirects`, async () => {
    const target = strategy === 'all' ? 'https://unrelated.test/page' : destination;
    const result = await crawl({ url: proxy, destination: target, remote: true, strategy });
    if (strategy === 'same-hostname') {
      assert.equal(result.scanned.length, 0);
      assert.deepEqual(result.notScannedRedirects, [{ fromUrl: proxy, toUrl: target }]);
    } else {
      assert.equal(result.scanned.length, 1, JSON.stringify(result));
      assert.equal(result.scanned[0].actualUrl, target);
    }
  });
}

// Remote sitemap index whose children and pages span a sibling host and an unrelated domain.
const page = (title, content = '') => ({ contentType: 'text/html', body: `<!doctype html><html lang="en"><title>${title}</title><main><h1>${title}</h1>${content}</main></html>` });

for (const scanner of ['website', 'sitemap', 'local sitemap']) {
  test(`${scanner}: a transient periodic checkpoint failure resumes crawling and later publishes`, async () => {
    const urls = Array.from({ length: 5 }, (_, index) => `https://proxy.example.test/page-${index + 1}`);
    const routes = Object.fromEntries(urls.map((url, index) => [url, page(`Page ${index + 1}`)]));
    routes[urls[0]].body += urls.slice(1).map(url => `<a href="${url}">Next page</a>`).join('');
    const result = await crawl({
      url: urls[0],
      domain: scanner === 'website',
      remote: scanner === 'sitemap',
      trackProgress: true,
      maxPages: 5,
      failFirstPeriodicCheckpoint: true,
      sitemapBody: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
        urls.map(url => `<url><loc>${url}</loc></url>`).join('')
      }</urlset>`,
      routes,
    });
    assert.equal(result.injectedPeriodicFailures, 1);
    assert.deepEqual(result.scanned.map(page => page.url).sort(), urls.sort());
    assert.equal(result.progress.filter(page => page.status === 'scanned').length, 5);
    assert.ok(result.checkpoints.some(checkpoint => checkpoint.reason === 'periodic' && checkpoint.outcomeCount >= 4));
    assert.ok(!result.checkpoints.some(checkpoint => checkpoint.reason === 'periodic' && checkpoint.outcomeCount === 2));
    const final = result.checkpoints.find(checkpoint => checkpoint.reason === 'final');
    assert.equal(final.pages.scanned, 5);
    assert.equal(final.findingsCount, 5);
  });

  test(`${scanner}: a page findings save failure does not stop other pages or checkpoints`, async () => {
    const failedUrl = 'https://proxy.example.test/missing-image';
    const nextUrl = 'https://proxy.example.test/next-page';
    const urls = [proxy, failedUrl, nextUrl];
    const seed = page('Seed page');
    seed.body += urls.slice(1).map(url => `<a href="${url}">Next page</a>`).join('');
    const result = await crawl({
      url: proxy,
      domain: scanner === 'website',
      remote: scanner === 'sitemap',
      trackProgress: true,
      maxPages: 3,
      failFindingsAssetUrl: failedUrl,
      sitemapBody: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
        urls.map(url => `<url><loc>${url}</loc></url>`).join('')
      }</urlset>`,
      routes: {
        [proxy]: seed,
        [failedUrl]: page('Page with a missing screenshot'),
        [nextUrl]: page('Later page still scans'),
      },
    });

    assert.deepEqual(result.scanned.map(page => page.url).sort(), [proxy, nextUrl].sort());
    const failed = result.progress.find(page => page.url === failedUrl);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.http_status, 200, 'Navigation succeeded; saving the result failed');
    assert.equal(failed.findings_file, null);
    assert.match(failed.reason, /ENOENT/);
    assert.ok(result.error.some(page => page.url === failedUrl));
    assert.ok(result.checkpoints.some(checkpoint => checkpoint.reason === 'periodic'));
    const final = result.checkpoints.find(checkpoint => checkpoint.reason === 'final');
    assert.equal(final.pages.scanned, 2);
    assert.equal(final.pages.failed, 1);
    assert.equal(final.findingsCount, 2);
  });
}

test('website checkpoints pause at the outcome threshold before slow discovery and drain concurrent work', async () => {
  const url = 'https://drain.example.test/page-1';
  const urls = Array.from({ length: 15 }, (_, index) => 'https://drain.example.test/page-' + (index + 1));
  const routes = Object.fromEntries(urls.map((url, index) => [url, page('Page ' + (index + 1))]));
  routes[url].body += urls.slice(1).map(url => '<a href="' + url + '">Next page</a>').join('');
  const result = await crawl({
    url, routes, domain: true, trackProgress: true, checkpointDrain: true,
    maxPages: 15, concurrency: 10,
  });
  assert.equal(result.scanned.length, 15);
  assert.ok(result.checkpointPauses.length > 0);
  assert.equal(result.checkpointPauses[0].acceptedAtPause, 2,
    'Accepting the second result must request pause before further discovery');
  assert.ok(result.checkpointPauses[0].activeAtPause > 1);
  assert.ok(result.checkpointPauses.every(pause => pause.maxConcurrencyAtPause === 2),
    'Requested concurrency 10 must be capped to the checkpoint interval of 2');
  assert.ok(result.checkpointPauses.every(pause => pause.activeAfterDrain === 0));
  const periodic = result.checkpoints.filter(checkpoint => checkpoint.reason === 'periodic')
    .sort((a, b) => a.outcomeCount - b.outcomeCount);
  assert.ok(periodic.length > 0);
  assert.ok(periodic[0].outcomeCount >= 2 && periodic[0].outcomeCount < 15,
    'Publish drained progress before the full 15-page budget is consumed');
  assert.equal(periodic[0].findingsCount, periodic[0].pages.scanned);
  assert.equal(periodic[0].pages.in_progress, 0);
});
const urlset = urls => ({ contentType: 'application/xml', body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(u => `<url><loc>${u}</loc></url>`).join('')}</urlset>` });
const remoteIndex = 'https://proxy.example.test/sitemap.xml';
const remotePages = ['https://proxy.example.test/a', 'https://site.example.test/b', 'https://unrelated.test/c', 'https://unrelated.test/d'];
const remoteRoutes = {
  [remoteIndex]: {
    contentType: 'application/xml',
    body: `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://proxy.example.test/child.xml</loc></sitemap><sitemap><loc>https://unrelated.test/child.xml</loc></sitemap></sitemapindex>`,
  },
  'https://proxy.example.test/child.xml': urlset(remotePages.slice(0, 3)),
  'https://unrelated.test/child.xml': urlset(remotePages.slice(3)),
  ...Object.fromEntries(remotePages.map(u => [u, page(u)])),
};

for (const strategy of [undefined, 'same-domain', 'all']) {
  test(`remote sitemap index: ${strategy || 'default'} scans every listed URL and child sitemap`, async () => {
    const result = await crawl({ url: proxy, destination, remote: true, sitemap: remoteIndex, routes: remoteRoutes, strategy });
    assert.deepEqual(result.scanned.map(p => p.url).sort(), [...remotePages].sort(), JSON.stringify(result));
  });
}

test('remote sitemap index: same-hostname keeps only the entry hostname', async () => {
  const result = await crawl({ url: proxy, destination, remote: true, sitemap: remoteIndex, routes: remoteRoutes, strategy: 'same-hostname' });
  assert.deepEqual(result.scanned.map(p => p.url), ['https://proxy.example.test/a'], JSON.stringify(result));
});

// www.example.test/sitemap.xml lists bare-host pages that redirect back to www.
const wwwIndex = 'https://www.example.test/sitemap.xml';
const wwwRoutes = {
  [wwwIndex]: {
    contentType: 'application/xml',
    body: `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://example.test/child.xml</loc></sitemap></sitemapindex>`,
  },
  'https://example.test/child.xml': urlset(['https://example.test/a', 'https://www.example.test/b']),
  'https://example.test/a': { contentType: 'text/html', body: '<script>location.replace("https://www.example.test/a")</script>' },
  'https://www.example.test/a': page('www a'),
  'https://www.example.test/b': page('www b'),
};

for (const strategy of [undefined, 'same-hostname']) {
  test(`remote www sitemap: ${strategy || 'default'} treats bare and www hosts as the same`, async () => {
    const result = await crawl({ url: proxy, destination, remote: true, sitemap: wwwIndex, routes: wwwRoutes, strategy });
    assert.deepEqual(result.scanned.map(p => p.url).sort(), ['https://example.test/a', 'https://www.example.test/b'], JSON.stringify(result));
    assert.equal(result.scanned.find(p => p.url === 'https://example.test/a').actualUrl, 'https://www.example.test/a');
    assert.deepEqual(result.notScannedRedirects, []);
  });
}

for (const strategy of [undefined, 'same-hostname']) {
  test(`website crawl: ${strategy || 'default'} controls sibling-host redirects`, async () => {
    const result = await crawl({ url: proxy, destination, domain: true, strategy });
    if (strategy === 'same-hostname') {
      assert.equal(result.scanned.length, 0);
      assert.ok(result.notScannedRedirects.some(p => p.toUrl === destination));
    } else {
      assert.ok(result.scanned.some(p => p.url === proxy && p.actualUrl === destination), JSON.stringify(result));
      assert.deepEqual(result.notScannedRedirects, []);
    }
  });
}

test('website resume accepts a successful URL only once when restored retry records run concurrently', async () => {
  const result = await crawl({
    url: proxy, domain: true, trackProgress: true, duplicateResumeRequests: true,
    concurrency: 2, maxPages: 3,
    routes: { [proxy]: page('Concurrent resumed page') },
  });
  assert.equal(result.progress.filter(page => page.status === 'scanned').length, 1);
  assert.equal(result.scanned.length, 1, 'Duplicate requests must not claim two successful-page slots');
  assert.equal(result.scanned[0].url, proxy);
});

for (const scanner of ['website', 'sitemap']) {
  test(`tracked ${scanner} waits for route setup before the first navigation`, async () => {
    const result = await crawl({
      url: proxy, domain: scanner === 'website', remote: scanner === 'sitemap',
      trackProgress: true, slowRouteSetup: true,
      routes: { [proxy]: page('Entry page') },
    });
    assert.deepEqual(result.routeReadyAtNavigation, [true]);
    assert.equal(result.progress[0].status, 'scanned');
    assert.equal(result.progress[0].http_status, 200);
  });
}

test('website progress uses the observed document response when navigation returns no response', async () => {
  const result = await crawl({
    url: proxy, domain: true, trackProgress: true, missingNavigationResponse: true,
    routes: { [proxy]: { ...page('HTTP error fixture'), status: 529 } },
  });
  assert.equal(result.suppressedNavigationResponses, 1);
  assert.equal(result.scanned.length, 0, 'Missing HTTP response must never become a successful scan');
  assert.equal(result.progress[0].status, 'failed');
  assert.equal(result.progress[0].http_status, 529);
  assert.equal(result.progress[0].attempts, 1, 'Observed HTTP status needs no navigation retry');
});

test('website progress keeps an unavailable HTTP response failed for a later resume', async () => {
  const result = await crawl({
    url: proxy, domain: true, trackProgress: true, missingNavigationResponse: 'always',
    routes: { [proxy]: { ...page('HTTP error fixture'), status: 529 } },
  });
  assert.equal(result.suppressedNavigationResponses, 1);
  assert.equal(result.scanned.length, 0);
  assert.equal(result.progress[0].status, 'failed');
  assert.equal(result.progress[0].http_status, 0, 'Unavailable HTTP status must remain unknown');
  assert.equal(result.progress[0].findings_file, null);
  assert.match(result.progress[0].reason, /Missing HTTP navigation response/);
});

for (const strategy of ['same-domain', 'same-hostname']) {
  test(`website progress: ${strategy} records accepted URLs after scope filtering`, async () => {
    // Discover all links from the seed, then stop after one more successful page.
    const internalUrls = Array.from({ length: strategy === 'same-domain' ? 1001 : 2 },
      (_, index) => `https://proxy.example.test/pending-${index}`);
    const externalUrl = 'https://unrelated.test/external';
    const excludedUrl = 'mailto:ignored@example.test';
    const links = [...internalUrls, internalUrls[0], proxy, destination, externalUrl, excludedUrl];
    const result = await crawl({
      url: proxy, domain: true, trackProgress: true, maxPages: 2, strategy,
      routes: {
        [proxy]: {
          contentType: 'text/html',
          body: '<!doctype html><html lang="en"><title>Discovery fixture</title><main><h1>Discovery</h1><div hidden>' +
            links.map(url => `<a href="${url}">Discovered link</a>`).join('') + '</div></main></html>',
        },
        [internalUrls[0]]: page('Second scanned page'),
      },
    });
    assert.deepEqual(result.scanned.map(page => page.url).sort(), [proxy, internalUrls[0]].sort());
    const scannedUrls = new Set(result.scanned.map(page => page.url));
    const expectedUrls = [proxy, ...internalUrls, ...(strategy === 'same-domain' ? [destination] : [])];
    assert.deepEqual(result.progress.map(page => page.url).sort(), expectedUrls.sort());
    const queueState = result.discovery.queues[0];
    assert.deepEqual(queueState.requests.map(item => item.request.url).sort(), expectedUrls.sort());
    assert.equal(queueState.totalRequests, expectedUrls.length);
    assert.ok(queueState.pendingRequests > 0);
    const seedRequest = queueState.requests.find(item => item.request.url === proxy);
    assert.equal(seedRequest.request.userData.oobeeDiscoveryComplete, true);
    for (const item of queueState.requests) {
      if (item.state === 'handled') assert.ok(item.request.handledAt);
      else assert.equal(item.request.handledAt, undefined);
    }
    for (const page of result.progress) {
      assert.equal(page.status, scannedUrls.has(page.url) ? 'scanned' : 'pending');
      assert.equal(page.attempts, scannedUrls.has(page.url) ? 1 : 0);
      if (page.status === 'pending') {
        assert.equal(page.http_status, null);
        assert.equal(page.findings_file, null);
      }
    }
  });
}

const liveUrls = JSON.parse(process.env.OOBEE_REDIRECT_TEST_URLS || '[]');

test('tracked sitemap uses the observed document response when goto returns null', async () => {
  const result = await crawl({
    url: proxy,
    remote: true,
    trackProgress: true,
    missingNavigationResponse: true,
    routes: {
      [proxy]: {
        ...page('HTTP error fixture'),
        status: 529
      }
    },
  });

  assert.equal(result.suppressedNavigationResponses, 1);
  assert.equal(result.scanned.length, 0);
  assert.equal(result.progress[0].status, 'failed');
  assert.equal(result.progress[0].http_status, 529);
});

test('tracked sitemap keeps a wholly unavailable response eligible for a later resume', async () => {
  const result = await crawl({
    url: proxy,
    remote: true,
    trackProgress: true,
    missingNavigationResponse: 'always',
    routes: {
      [proxy]: page('Unknown response fixture')
    },
  });

  assert.equal(result.scanned.length, 0);
  assert.equal(result.progress[0].status, 'failed');
  assert.equal(result.progress[0].http_status, 0);
  assert.equal(result.progress[0].findings_file, null);
  assert.match(result.progress[0].reason, /Missing HTTP navigation response/);
});

test('tracked sitemap writes no findings when another handler claims the last slot', async () => {
  const result = await crawl({
    url: proxy, remote: true, trackProgress: true, competingClaim: true, maxPages: 1,
    routes: { [proxy]: page('Last slot') },
  });
  assert.equal(result.scanned.length, 0);
  assert.ok(result.progress.some(row => row.url === proxy));
});

test('tracked sitemap accepts concurrent restored retry records for a URL only once', async () => {
  const result = await crawl({
    url: proxy,
    remote: true,
    trackProgress: true,
    duplicateResumeRequests: true,
    concurrency: 2,
    maxPages: 3,
    routes: {
      [proxy]: page('Concurrent sitemap page')
    },
  });

  assert.equal(result.scanned.length, 1);
  assert.equal(result.progress.filter(page => page.status === 'scanned').length, 1);
  assert.equal(result.discovery.queues[0].name, 'crawlSitemap');
});

test('checkpoint exclusions: website retains robots-disallowed links without queueing them', async () => {
  const blocked = 'https://proxy.example.test/blocked';
  const next = 'https://proxy.example.test/next';
  const result = await crawl({
    url: proxy, domain: true, trackProgress: true, maxPages: 2,
    robotsDisallowedUrls: [blocked],
    routes: {
      [proxy]: page('Discovery', `<div hidden><a href="${blocked}">Blocked</a><a href="${next}">Next</a></div>`),
      [next]: page('Next'),
    },
  });
  const excluded = result.progress.find(page => page.url === blocked);
  assert.equal(excluded?.status, 'excluded');
  assert.equal(excluded.attempts, 0);
  assert.equal(excluded.reason, 'Blocked by robots.txt');
  assert.equal(excluded.findings_file, null);
  assert.equal(result.discovery.queues[0].requests.some(item => item.request.url === blocked), false);
});

test('checkpoint exclusions: website retains a rejected redirect as excluded', async () => {
  const result = await crawl({ url: proxy, destination, domain: true, trackProgress: true, strategy: 'same-hostname' });
  const excluded = result.progress.find(page => page.url === proxy);
  assert.equal(excluded?.status, 'excluded', JSON.stringify(result));
  assert.equal(excluded.actual_url, destination);
  assert.ok(result.notScannedRedirects.some(page => page.fromUrl === proxy && page.toUrl === destination));
  assert.ok(result.userExcluded.some(page => page.url === proxy && page.actualUrl === excluded.actual_url));
  assert.equal(excluded.findings_file, null);
});

for (const scanner of ['website', 'sitemap', 'local-sitemap']) {
  test(`checkpoint exclusions: ${scanner} retains unsupported downloads as excluded`, async () => {
    const result = await crawl({
      url: proxy, trackProgress: true, domain: scanner === 'website', remote: scanner === 'sitemap',
      routes: {
        [proxy]: { contentType: 'application/octet-stream',
          headers: { 'Content-Disposition': 'attachment; filename="fixture.bin"' }, body: 'fixture download' },
      },
    });
    const excluded = result.progress.find(page => page.url === proxy);
    assert.equal(excluded?.status, 'excluded');
    assert.equal(excluded.reason, 'Not A Supported Document');
    assert.equal(excluded.http_status, 0);
    assert.equal(excluded.findings_file, null);
    assert.ok(excluded.attempts > 0, 'The navigation reached the failed-request path');
  });
}

test('checkpoint exclusions: sitemap retains simulated Safe Browsing blocks as excluded', async () => {
  const result = await crawl({ url: proxy, remote: true, trackProgress: true, safeBrowsingBlock: true });
  const excluded = result.progress.find(page => page.url === proxy);
  assert.equal(excluded?.status, 'excluded');
  assert.equal(excluded.reason, 'Blocked by Safe Browsing');
  assert.equal(excluded.findings_file, null);
});

for (const scanner of ['website', 'sitemap', 'local-sitemap']) {
  test(`checkpoint finalization: ${scanner} reaches its page limit during periodic publication`, async () => {
    const second = 'https://proxy.example.test/finish-2';
    const result = await crawl({
      url: proxy, domain: scanner === 'website', remote: scanner === 'sitemap',
      trackProgress: true, maxPages: 2, checkpointAtPageLimit: true,
      sitemapBody: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${proxy}</loc></url><url><loc>${second}</loc></url></urlset>`,
      routes: {
        [proxy]: page('First', `<a href="${second}">Second</a>`),
        [second]: page('Second'),
      },
    });
    assert.deepEqual(result.scanned.map(page => page.url).sort(), [proxy, second].sort());
    const finalCheckpoint = result.checkpoints.find(item => item.checkpointId === result.latestCheckpoint.checkpointId);
    assert.ok(finalCheckpoint);
    assert.equal(finalCheckpoint.reason, 'final');
    assert.equal(finalCheckpoint.pages.scanned, 2);
  });
}

const intelligentStopCases = ['failure-threshold', 'initial-failures', 'idle-timeout']
  .flatMap(stop => [{ stop, maxPages: 4 }, { stop, maxPages: 3 }]);

for (const { stop, maxPages } of intelligentStopCases) {
  const description = maxPages === 3
    ? `intelligent finalization: ${stop} reaches the page limit during periodic publication`
    : `intelligent fallback: real ${stop} stop preserves sitemap work and scans discovered pages`;
  test(description, async () => {
    const sources = Array.from({ length: 8 }, (_, index) => `https://proxy.example.test/source-${index}`);
    const recovered = 'https://proxy.example.test/recovered';
    const another = 'https://proxy.example.test/another';
    const result = await crawl({
      // Three healthy URLs either exhaust discovery or reach the page limit,
      // depending on the scenario's allowance.
      url: proxy, remote: true, trackProgress: true, maxPages, intelligentStop: stop, sitemapSources: sources,
      routes: {
        ...Object.fromEntries(sources.map(url => [url, { ...page('Unavailable sitemap page'), status: 403 }])),
        [proxy]: page('Working root', `<div hidden><a href="${recovered}">Recovered</a><a href="${another}">Another</a></div>`),
        [recovered]: page('Recovered'), [another]: page('Another'),
      },
    });
    assert.deepEqual(result.scanned.map(page => page.url).sort(), [proxy, recovered, another].sort(),
      JSON.stringify(result.progress));
    assert.equal(result.discovery.intelligentCrawl.phase, 'domain');
    const [sitemapQueue, discoveredQueue] = result.discovery.queues;
    assert.ok(sitemapQueue.pendingRequests > 0, 'Unfinished sitemap work must stay available for resume');
    assert.ok(result.progress.some(page => sources.includes(page.url) && page.status === 'failed'));
    assert.equal(discoveredQueue.requests.some(item => sources.includes(item.request.url)), false);
    assert.equal(result.navigationVisits.filter(url => url === proxy).length, 1);
    const finalCheckpoint = result.checkpoints.find(item => item.checkpointId === result.latestCheckpoint.checkpointId);
    assert.ok(finalCheckpoint);
    assert.equal(finalCheckpoint.reason, 'final');
    assert.equal(finalCheckpoint.pages.scanned, 3);
  });
}

for (const [description, url] of [
  ['unsupported document', 'https://proxy.example.test/image.png'],
  ['metadata target', 'http://169.254.169.254/latest/meta-data/'],
]) {
  test(`tracked sitemap records an early ${description} exclusion without findings`, async () => {
    const result = await crawl({ url, remote: true, trackProgress: true });
    assert.equal(result.scanned.length, 0);
    assert.equal(result.progress.length, 1);
    assert.equal(result.progress[0].url, url);
    assert.equal(result.progress[0].status, 'excluded');
    assert.equal(result.progress[0].findings_file, null);
  });
}

test('live proxy URLs follow sibling-host redirects', { skip: !liveUrls.length }, async () => {
  for (const url of liveUrls) {
    const result = await crawl({ url, live: true });
    assert.equal(result.scanned.length, 1, JSON.stringify(result));
    assert.notEqual(new URL(result.scanned[0].actualUrl).hostname, new URL(url).hostname);
    const strict = await crawl({ url, live: true, strategy: 'same-hostname' });
    assert.equal(strict.scanned.length, 0);
    assert.ok(strict.notScannedRedirects.some(p => p.fromUrl === url));
  }
});
