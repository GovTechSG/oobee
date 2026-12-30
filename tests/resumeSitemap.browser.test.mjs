import { copyPublishedCheckpoint } from './fixtures/copyPublishedCheckpoint.mjs';
// Real CLI/browser/axe integration; runs in CI separately from npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser =
  process.env.OOBEE_RESUME_TEST_BROWSER || (process.platform === 'linux' ? 'chromium' : 'chrome');

function stopScanner(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }

  const rows = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map(line => line.trim().split(/\s+/).map(Number));
  const family = new Set([child.pid]);
  let changed;
  do {
    changed = false;
    for (const [pid, parent] of rows) {
      if (family.has(parent) && !family.has(pid)) {
        family.add(pid);
        changed = true;
      }
    }
  } while (changed);
  for (const pid of family) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

function rows(databasePath, readOnly = true) {
  const database = new DatabaseSync(databasePath, { readOnly });
  try {
    return database.prepare('SELECT * FROM pages ORDER BY url').all();
  } finally {
    database.close();
  }
}

async function snapshot(directory) {
  const pointer = JSON.parse(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'));
  const folder = path.join(directory, pointer.checkpointDirectory);
  return {
    folder,
    assetsDirectory: directory,
    pointer,
    manifest: JSON.parse(await fs.readFile(path.join(folder, 'checkpoint.json'), 'utf8')),
    discovery: JSON.parse(await fs.readFile(path.join(folder, 'crawlee-queues.json'), 'utf8')),
    pages: rows(path.join(folder, 'progress.sqlite')),
  };
}

for (const localSitemap of [false, true]) test(
  `${localSitemap ? 'local' : 'remote'} sitemap resume retains its original URL list, findings, retries and cumulative budget in a fresh directory`,
  { timeout: 600_000 },
  async t => {
    const directory = process.env.OOBEE_RESUME_TEST_DIR
      ? path.resolve(`${process.env.OOBEE_RESUME_TEST_DIR}${localSitemap ? '-local' : ''}`)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-sitemap-resume-'));

    if (process.env.OOBEE_RESUME_TEST_DIR) {
      await fs.mkdir(directory);
    }

    await fs.mkdir(path.join(directory, 'cli-work'));
    let scanDirectory = path.join(directory, 'original-scan');
    let phase = 0;
    let child;

    const requests = Array.from({ length: 4 }, () => ({}));
    const server = createServer((request, response) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      requests[phase][pathname] = (requests[phase][pathname] || 0) + 1;
      const origin = 'https://sitemap.example.test';
      const xml = body => response.writeHead(200, { 'Content-Type': 'application/xml' }).end(body);
      if (pathname === '/sitemap.xml') {
        return xml(`<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <sitemap><loc>${origin}/first.xml</loc></sitemap><sitemap><loc>${origin}/second.xml</loc></sitemap></sitemapindex>`);
      }

      if (pathname === '/first.xml' || pathname === '/second.xml') {
        // A changed sitemap must not replace or extend the published work list on resume.
        const numbers = phase ? [99] : pathname === '/first.xml' ? [1, 2, 3] : [4, 5];
        return xml(
          `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${numbers
            .map(number => `<url><loc>${origin}/page-${number}</loc></url>`)
            .join('')}</urlset>`,
        );
      }

      const match = /^\/page-(\d+)$/.exec(pathname);
      if (!match) {
        return response.writeHead(404).end();
      }

      const number = Number(match[1]);
      const status = phase === 1 ? { 3: 403, 4: 529, 5: 410 }[number] || 200 : 200;
      response.writeHead(status, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      // This link is outside the sitemap and must not become crawlDomain-style work.
      response.end(`<!doctype html><html lang="en"><title>Sitemap page ${number}</title>
        <main><h1>Page ${number}</h1><button></button><a href="/outside">Outside sitemap</a></main></html>`);
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    t.after(async () => {
      stopScanner(child);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });

    const fixtureOrigin = `http://127.0.0.1:${server.address().port}`;
    const sitemapUrl = localSitemap ? path.join(directory, 'original-source.xml') : 'https://sitemap.example.test/sitemap.xml';
    if (localSitemap) {
      await fs.writeFile(sitemapUrl, `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
        [1, 2, 3, 4, 5].map(number => `<url><loc>https://sitemap.example.test/page-${number}</loc></url>`).join('')
      }</urlset>`);
    }
    // Existing sitemap guards reject loopback sources. Route a public-looking
    // fixture host to our own server in the test process; keep production guards intact.
    const preload = path.join(directory, 'fixture-routing.mjs');
    await fs.writeFile(
      preload,
      `
      import dns from 'node:dns/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { chromium } from ${JSON.stringify(import.meta.resolve('playwright'))};
      const lookup = dns.lookup;
      dns.lookup = (host, options) => host === 'sitemap.example.test'
        ? Promise.resolve(options?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 })
        : lookup(host, options);
      syncBuiltinESMExports();
      const launch = chromium.launchPersistentContext.bind(chromium);
      chromium.launchPersistentContext = async (...args) => {
        const context = await launch(...args);
        await context.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.protocol === 'file:') return route.continue();
          if (url.hostname !== 'sitemap.example.test') return route.abort();
          const response = await fetch(${JSON.stringify(fixtureOrigin)} + url.pathname + url.search);
          await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
        });
        return context;
      };
    `,
    );

    const env = {
      ...process.env,
      OOBEE_DISABLE_TELEMETRY: '1',
      OOBEE_VERBOSE: 'true',
      OOBEE_LOGS_PATH: path.join(directory, 'logs'),
      RUNNING_FROM_PH_GUI: '',
      OOBEE_CONSECUTIVE_MAX_RETRIES: '0',
      OOBEE_MAX_RATCHET_CYCLES: '0',
      OOBEE_MAX_IDLE_MINUTES: '0',
    };

    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'CF_WORKER_PROXY',
      'FAMILY_DNS',
      'CF_FAMILY_DNS',
      'GOOGLE_SAFE_BROWSING',
      'OOBEE_VALIDATE_URL',
      'S3_BUCKET_NAME',
    ])
      delete env[key];
    console.log(`[sitemap-resume] Artifacts: ${directory}`);
    let previous;
    const summaries = [];
    for (phase = 0; phase < 4; phase++) {
      const reportRoot = path.join(directory, `reports-${phase + 1}`);
      await fs.mkdir(reportRoot);
      const args = [
        '--use-system-ca',
        '--import',
        preload,
        path.join(repository, 'dist/cli.js'),
        '-k',
        'GovTech Accessibility:accessibility@tech.gov.sg',
        '--checkpoint-dir',
        scanDirectory,
        '-e',
        reportRoot,
      ];

      if (!phase) {
        args.push(
          '-c',
          localSitemap ? 'localfile' : 'sitemap',
          '-u',
          sitemapUrl,
          '-p',
          '4',
          '-t',
          '1',
          '-b',
          browser,
          '-h',
          'yes',
          '-d',
          'Desktop',
          '-a',
          'none',
          '-g',
          'yes',
          '-f',
          'yes',
          '--checkpoint-every-outcomes',
          '2',
        );
      } else {
        args.push('-c', localSitemap ? 'localfile' : 'sitemap');
      }
      if (phase === 3) args.push('--regenerate-reports');

      let log = '';
      let interrupted = false;

      child = spawn(process.execPath, args, {
        cwd: path.join(directory, 'cli-work'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child.stdout.on('data', chunk => {
        log += chunk;
        // The scanned log follows the SQLite commit. Do not poll the live DB:
        // a separate reader can briefly block the scanner's next write.
        const successfulPageCount = (log.match(/^crawling::\d+::scanned::/gm) ?? []).length;
        if (phase === 0 && !interrupted && successfulPageCount >= 3) {
          interrupted = true;
          stopScanner(child);
        }
      });

      child.stderr.on('data', chunk => {
        log += chunk;
      });

      const timer = setTimeout(() => stopScanner(child), 180_000);

      let code;

      try {
        code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
      } finally {
        clearTimeout(timer);
        await fs.writeFile(path.join(directory, `attempt-${phase + 1}.log`), log);
        await fs.writeFile(
          path.join(directory, 'requests.json'),
          JSON.stringify(requests, null, 2),
        );
      }

      child = undefined;
      if (!interrupted) assert.equal(code, 0, log);
      const checkpoint = await snapshot(scanDirectory);
      assert.equal(checkpoint.discovery.queues[0].name, localSitemap ? 'crawlLocalFile' : 'crawlSitemap');

      if (previous) {
        assert.equal(checkpoint.pointer.scanId, previous.pointer.scanId);
      }

      if (localSitemap && !phase) {
        assert.match(checkpoint.pointer.scanId, /^[a-f0-9-]{36}$/);
      }

      assert.equal(checkpoint.discovery.sitemapFetchSummary.totalLinksFetchedFromSitemaps, 5);
      if (!localSitemap) {
        assert.ok(
          checkpoint.discovery.sitemapFetchSummary.fetchedSitemaps.some(item =>
            item.url.endsWith('/first.xml'),
          ),
        );
        assert.ok(
          checkpoint.discovery.sitemapFetchSummary.fetchedSitemaps.some(item =>
            item.url.endsWith('/second.xml'),
          ),
        );
      }
      assert.equal(checkpoint.pages.length, 5);
      const scanned = checkpoint.pages.filter(page => page.status === 'scanned');
      assert.equal(scanned.length, [2, 2, 4, 4][phase], log);
      assert.equal(checkpoint.manifest.findingsCount, scanned.length);
      assert.equal(
        checkpoint.pages.some(page => /page-99|outside/.test(page.url)),
        false,
      );
      assert.equal(requests[phase]['/outside'] || 0, 0);
      if (!phase) {
        assert.ok(interrupted, log);
        assert.notEqual(code, 0);
        assert.equal(
          rows(path.join(scanDirectory, 'temporary-scan-state/progress.sqlite'), false).filter(
            page => page.status === 'scanned',
          ).length,
          3,
        );
        assert.equal(checkpoint.pointer.outcomeCount, 2);
        assert.equal(checkpoint.discovery.queues[0].pendingRequests, 3);
        // Handoff only the selected published snapshot; no original working state survives.
        const fresh = path.join(directory, 'restored-scan');
        await copyPublishedCheckpoint(scanDirectory, fresh);
        scanDirectory = fresh;
        if (localSitemap) {
          await fs.unlink(sitemapUrl);
          assert.equal(await fs.stat(sitemapUrl).catch(() => null), null);
        }
      } else {
        assert.equal(code, 0, log);
        assert.equal(
          requests[phase]['/first.xml'] || 0,
          0,
          'Resume must not refetch child sitemap work lists',
        );
        assert.equal(requests[phase]['/second.xml'] || 0, 0);
        for (const saved of previous.pages.filter(page => page.status === 'scanned')) {
          const retained = checkpoint.pages.find(page => page.url === saved.url);
          assert.equal(retained.findings_file, saved.findings_file);
          assert.equal(retained.attempts, saved.attempts);
          assert.equal(
            requests[phase][new URL(saved.url).pathname] || 0,
            0,
            `Retained success revisited: ${saved.url}`,
          );
          assert.deepEqual(
            await fs.readFile(path.join(checkpoint.assetsDirectory, retained.findings_file)),
            await fs.readFile(path.join(previous.assetsDirectory, saved.findings_file)),
          );
        }
        if (phase === 1) {
          assert.equal(
            checkpoint.pages.find(page => page.url.endsWith('/page-3')).http_status,
            403,
          );
          assert.equal(
            checkpoint.pages.find(page => page.url.endsWith('/page-4')).http_status,
            529,
          );
          assert.equal(
            checkpoint.pages.find(page => page.url.endsWith('/page-5')).status,
            'excluded',
          );
        } else {
          assert.equal(requests[phase]['/page-5'] || 0, 0, '410 stays excluded');
          assert.equal(checkpoint.pages.filter(page => page.status === 'excluded').length, 1);
        }
        if (phase === 3)
          assert.equal(checkpoint.manifest.outcomeCount, previous.manifest.outcomeCount);
        const reportDirectories = await fs.readdir(reportRoot);
        assert.equal(reportDirectories.length, 1);
        if (phase === 3) assert.match(log, /already reached its successful-page limit/);
        const reportDirectory = path.join(reportRoot, reportDirectories[0]);
        const report = JSON.parse(
          await fs.readFile(path.join(reportDirectory, 'scanData.json'), 'utf8'),
        );
        assert.equal(report.totalPagesScanned, scanned.length);
        assert.equal(new Set(report.pagesScanned.map(page => page.url)).size, scanned.length);
        const savedNotScanned = checkpoint.pages.filter(page => ['failed', 'excluded'].includes(page.status));
        assert.equal(report.totalPagesNotScanned, savedNotScanned.length);
        assert.equal(new Set(report.pagesNotScanned.map(page => page.url)).size, savedNotScanned.length);
        for (const saved of savedNotScanned) {
          const reported = report.pagesNotScanned.find(page => page.url === saved.url);
          assert.ok(reported, `Report must retain saved ${saved.status}: ${saved.url}`);
          assert.equal(reported.httpStatusCode, saved.http_status);
          assert.equal(reported.metadata, saved.reason);
          assert.equal(reported.actualUrl, saved.actual_url);
        }
        assert.equal(report.totalLinksFetchedFromSitemaps, 5);
        for (const file of [
          'report.html',
          'summary.pdf',
          'report.csv',
          'scanData.json',
          'scanItems.json',
        ]) {
          assert.ok((await fs.stat(path.join(reportDirectory, file))).size > 0, file);
        }
      }
      summaries.push({
        attempt: phase + 1,
        checkpointId: checkpoint.pointer.checkpointId,
        scanned: scanned.length,
        outcomeCount: checkpoint.manifest.outcomeCount,
      });
      previous = checkpoint;
      await fs.writeFile(
        path.join(directory, 'inspection.json'),
        JSON.stringify(summaries, null, 2),
      );
      console.log(
        `[sitemap-resume] Attempt ${phase + 1} verified: retained/new successes=${scanned.length}; outcomes=${checkpoint.manifest.outcomeCount}`,
      );
    }
  },
);
