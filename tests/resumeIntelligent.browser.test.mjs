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
    .map((line) => line.trim().split(/\s+/).map(Number));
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

test(
  'intelligent resume prioritizes retained sitemap work before buffered discovery',
  { timeout: 600_000 },
  async (t) => {
    const directory = process.env.OOBEE_RESUME_TEST_DIR
      ? path.resolve(process.env.OOBEE_RESUME_TEST_DIR)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-intelligent-resume-'));
    if (process.env.OOBEE_RESUME_TEST_DIR) await fs.mkdir(directory);
    await fs.mkdir(path.join(directory, 'cli-work'));
    let scanDirectory = path.join(directory, 'original-scan');
    let phase = 0;
    let child;
    const requests = Array.from({ length: 6 }, () => ({}));
    const origin = 'https://intelligent.example.test';
    const robotsExcludedPaths = ['/blocked-sitemap', '/blocked-discovery'];
    const server = createServer((request, response) => {
      const pathname = new URL(request.url, origin).pathname;
      requests[phase][pathname] = (requests[phase][pathname] || 0) + 1;
      if (pathname === '/robots.txt') {
        return response
          .writeHead(200, { 'Content-Type': 'text/plain' })
          .end(
            phase === 0 || phase === 4
              ? `User-agent: *\nSitemap: ${origin}/first.xml\nSitemap: ${origin}/second.xml\n`
              : `User-agent: *\nSitemap: ${origin}/changed.xml\n`,
          );
      }
      if (pathname.endsWith('.xml')) {
        const pages = phase > 0 && phase !== 4 ? [99] : pathname === '/first.xml' ? [2, 3] : [4];
        return response
          .writeHead(200, { 'Content-Type': 'application/xml' })
          .end(
            `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages
              .map((number) => `<url><loc>${origin}/page-${number}</loc></url>`)
              .join('')}<url><loc>${origin}/blocked-sitemap</loc></url></urlset>`,
          );
      }
      const status = phase === 1 ? { '/page-4': 403, '/page-5': 529 }[pathname] || 200 : 200;
      const send = () =>
        response.writeHead(status, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
          .end(`<!doctype html><html lang="en"><title>Intelligent ${pathname}</title><main>
          <h1>${pathname}</h1><button></button>${pathname === '/' || pathname === '/page-2' ? '<a href="/page-5">Discovered page</a><a href="/page-4">Sitemap page</a><a href="/blocked-discovery">Robots-excluded link</a>' : ''}</main></html>`);
      // Keep the domain child active long enough to kill after its root checkpoint.
      if (phase === 1 && pathname === '/page-5') {
        const timer = setTimeout(send, 8000);
        response.once('close', () => clearTimeout(timer));
      } else send();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      stopScanner(child);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const fixtureOrigin = `http://127.0.0.1:${server.address().port}`;
    const preload = path.join(directory, 'fixture-routing.mjs');
    await fs.writeFile(
      preload,
      `
      import dns from 'node:dns/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { chromium } from ${JSON.stringify(import.meta.resolve('playwright'))};
      import { Minimatch } from ${JSON.stringify(import.meta.resolve('minimatch'))};
      // Supply known robots rules without adding network dependencies to this fixture.
      const { default: constants } = await import(${JSON.stringify(new URL('../dist/constants/constants.js', import.meta.url).href)});
      constants.robotsTxtUrls = {
        ${JSON.stringify(origin)}: { disallowedUrls: ${JSON.stringify(robotsExcludedPaths.map(pathname => `${origin}${pathname}`))}.map(pattern => new Minimatch(pattern)), allowedUrls: [] },
      };
      const lookup = dns.lookup;
      dns.lookup = (host, options) => host === 'intelligent.example.test'
        ? Promise.resolve(options?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 })
        : lookup(host, options);
      syncBuiltinESMExports();
      const launch = chromium.launchPersistentContext.bind(chromium);
      chromium.launchPersistentContext = async (...args) => {
        const context = await launch(...args);
        await context.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.hostname !== 'intelligent.example.test') return route.abort();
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
    console.log(`[intelligent-resume] Artifacts: ${directory}`);
    const summaries = [];
    let previous;
    for (phase = 0; phase < 4; phase++) {
      const reports = path.join(directory, `reports-${phase + 1}`);
      await fs.mkdir(reports);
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
        reports,
      ];
      if (phase === 0)
        args.push(
          '-c',
          'intelligent',
          '-u',
          origin,
          '-p',
          '5',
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
      else args.push('-c', 'intelligent');
      if (phase === 3) args.push('--regenerate-reports');
      let log = '';
      let interrupted = false;
      let checking = false;
      child = spawn(process.execPath, args, {
        cwd: path.join(directory, 'cli-work'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk) => {
        log += chunk;
      });
      child.stderr.on('data', (chunk) => {
        log += chunk;
      });
      const watchdog = setTimeout(() => stopScanner(child), 180_000);
      const watcher =
        phase < 2
          ? setInterval(async () => {
              if (interrupted || checking) return;
              checking = true;
              try {
                const ready =
                  phase === 0
                    // Scan logs follow commits; polling live SQLite can lock a scanner write.
                    ? (log.match(/^crawling::\d+::scanned::/gm) ?? []).length >= 3
                    : await snapshot(scanDirectory).then(
                        (saved) =>
                          saved.discovery.intelligentCrawl.phase === 'domain' &&
                          saved.manifest.pages.scanned >= 3,
                      );
                if (ready) {
                  interrupted = true;
                  stopScanner(child);
                }
              } catch {
                /* checkpoint or database not ready */
              } finally {
                checking = false;
              }
            }, 25)
          : undefined;
      let code;
      try {
        code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
      } finally {
        clearTimeout(watchdog);
        clearInterval(watcher);
        await fs.writeFile(path.join(directory, `attempt-${phase + 1}.log`), log);
        await fs.writeFile(
          path.join(directory, 'requests.json'),
          JSON.stringify(requests, null, 2),
        );
      }
      child = undefined;
      if (!interrupted) assert.equal(code, 0, log);
      const saved = await snapshot(scanDirectory);
      const scanned = saved.pages.filter((page) => page.status === 'scanned');
      for (const pathname of robotsExcludedPaths) {
        const excludedUrl = `${origin}${pathname}`;
        const excluded = saved.pages.find(page => page.url === excludedUrl);
        assert.equal(excluded?.status, 'excluded', `Missing saved robots exclusion: ${pathname}`);
        assert.equal(excluded.attempts, 0);
        assert.equal(excluded.reason, 'Blocked by robots.txt');
        assert.equal(excluded.findings_file, null);
        assert.equal(requests[phase][pathname] || 0, 0, 'Excluded pages must never be visited');
        assert.equal(saved.discovery.queues.some(queue => queue.requests.some(item => item.request.url === excludedUrl)), false);
      }
      assert.equal(saved.discovery.queues[0].name, 'crawlIntelligent-sitemap');
      assert.deepEqual(
        saved.discovery.queues.map((queue) => queue.role),
        ['sitemap', 'discovery'],
      );
      assert.equal(
        saved.discovery.queues[1].requests.some((item) => /page-[234]$/.test(item.request.url)),
        false,
      );
      assert.deepEqual(saved.discovery.intelligentCrawl.sitemapUrls, [
        `${origin}/first.xml`,
        `${origin}/second.xml`,
      ]);
      assert.equal(saved.discovery.sitemapFetchSummary.totalLinksFetchedFromSitemaps, 3);
      assert.equal(scanned.length, [2, 3, 5, 5][phase], log);
      assert.equal(saved.manifest.findingsCount, scanned.length);
      assert.equal(saved.discovery.intelligentCrawl.phase, phase === 0 ? 'sitemap' : 'domain');
      assert.equal(
        saved.pages.some((page) => /page-99/.test(page.url)),
        false,
      );
      if (previous) {
        assert.equal(saved.pointer.scanId, previous.pointer.scanId);
        for (const page of previous.pages.filter((page) => page.status === 'scanned')) {
          const retained = saved.pages.find((item) => item.url === page.url);
          assert.equal(retained.attempts, page.attempts);
          assert.equal(retained.findings_file, page.findings_file);
          assert.deepEqual(
            await fs.readFile(path.join(saved.assetsDirectory, retained.findings_file)),
            await fs.readFile(path.join(previous.assetsDirectory, page.findings_file)),
          );
          if (new URL(page.url).pathname !== '/')
            assert.equal(requests[phase][new URL(page.url).pathname] || 0, 0);
        }
        for (const source of ['/robots.txt', '/first.xml', '/second.xml', '/changed.xml']) {
          assert.equal(requests[phase][source] || 0, 0, `Resume refetched ${source}`);
        }
      }
      if (phase < 2) {
        assert.ok(interrupted, log);
        assert.notEqual(code, 0);
        if (phase === 0) {
          assert.equal(
            saved.discovery.queues[0].totalRequests,
            3,
            'All sitemap sources are seeded before the first checkpoint',
          );
          assert.ok(
            saved.discovery.queues[1].requests.some((item) => item.request.url.endsWith('/page-5')),
          );
          assert.equal(
            requests[phase]['/page-5'] || 0,
            0,
            'Discovered pages must wait for sitemap exhaustion',
          );
          assert.equal(saved.pointer.outcomeCount, 2);
        } else {
          assert.equal(saved.pages.find((page) => page.url.endsWith('/page-4')).http_status, 403);
          assert.ok(
            ['pending', 'in_progress', 'failed'].includes(
              saved.pages.find((page) => page.url.endsWith('/page-5')).status,
            ),
          );
        }
        // Each interruption hands only a published bundle to a fresh worker directory.
        const fresh = path.join(directory, `restored-${phase + 1}`);
        await copyPublishedCheckpoint(scanDirectory, fresh);
        scanDirectory = fresh;
      } else {
        assert.equal(code, 0, log);
        if (phase === 2) {
          const scannedUrls = log
            .split('\n')
            .filter((line) => line.startsWith('crawling::') && line.includes('::scanned::'))
            .map((line) => line.split('::').at(-1));
          assert.deepEqual(
            scannedUrls,
            [`${origin}/page-4`, `${origin}/page-5`],
            'Eligible sitemap failures must run before already-discovered pages on resume',
          );
        }
        const folders = await fs.readdir(reports);
        assert.equal(folders.length, 1);
        if (phase === 3) assert.match(log, /already reached its successful-page limit/);
        const reportDirectory = path.join(reports, folders[0]);
        const data = JSON.parse(
          await fs.readFile(path.join(reportDirectory, 'scanData.json'), 'utf8'),
        );
        assert.equal(data.totalPagesScanned, 5);
        assert.equal(data.totalPagesNotScanned, robotsExcludedPaths.length);
        for (const pathname of robotsExcludedPaths) {
          const excluded = data.pagesNotScanned.find(page => page.url === `${origin}${pathname}`);
          assert.equal(excluded?.metadata, 'Blocked by robots.txt');
        }
        assert.equal(new Set(data.pagesScanned.map((page) => page.url)).size, 5);
        assert.equal(data.totalLinksFetchedFromSitemaps, 3);
        for (const name of [
          'report.html',
          'summary.pdf',
          'report.csv',
          'scanData.json',
          'scanItems.json',
        ]) {
          assert.ok((await fs.stat(path.join(reportDirectory, name))).size > 0);
        }
        if (phase === 3) assert.equal(saved.pointer.outcomeCount, previous.pointer.outcomeCount);
      }
      summaries.push({
        attempt: phase + 1,
        checkpointId: saved.pointer.checkpointId,
        phase: saved.discovery.intelligentCrawl.phase,
        scanned: scanned.length,
        outcomes: saved.pointer.outcomeCount,
      });
      previous = saved;
      await fs.writeFile(
        path.join(directory, 'inspection.json'),
        JSON.stringify(summaries, null, 2),
      );
      console.log(
        `[intelligent-resume] Attempt ${phase + 1}: phase=${saved.discovery.intelligentCrawl.phase}, successes=${scanned.length}`,
      );
    }

    const limitedScan = path.join(directory, 'limited-scan');
    for (phase = 4; phase < 6; phase++) {
      const reports = path.join(directory, `reports-${phase + 1}`);
      await fs.mkdir(reports);
      const args = [
        '--use-system-ca',
        '--import',
        preload,
        path.join(repository, 'dist/cli.js'),
        '-k',
        'GovTech Accessibility:accessibility@tech.gov.sg',
        '--checkpoint-dir',
        limitedScan,
        '-e',
        reports,
      ];
      if (phase === 4)
        args.push(
          '-c',
          'intelligent',
          '-u',
          origin,
          '-p',
          '2',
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
          '1',
        );
      else args.push('-c', 'intelligent');
      if (phase === 5) args.push('--regenerate-reports');
      let log = '';
      child = spawn(process.execPath, args, {
        cwd: path.join(directory, 'cli-work'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk) => {
        log += chunk;
      });
      child.stderr.on('data', (chunk) => {
        log += chunk;
      });
      const timer = setTimeout(() => stopScanner(child), 120_000);
      let code;
      try {
        code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
      } finally {
        clearTimeout(timer);
        await fs.writeFile(path.join(directory, `attempt-${phase + 1}.log`), log);
      }
      child = undefined;
      assert.equal(code, 0, log);
      const saved = await snapshot(limitedScan);
      assert.equal(saved.manifest.pages.scanned, 2);
      // The last accepted success can still have unfinished discovery when the
      // page budget aborts the crawler, so native pending count can exceed one.
      assert.ok(saved.discovery.queues[0].pendingRequests >= 1);
      assert.equal(
        saved.pages.filter((page) => /page-[234]$/.test(page.url) && page.status !== 'scanned').length,
        1,
      );
      assert.ok(saved.discovery.queues[1].pendingRequests >= 1);
      assert.equal(saved.discovery.intelligentCrawl.phase, 'sitemap');
      assert.equal(
        requests[phase]['/page-5'] || 0,
        0,
        'Discovery must not run while sitemap pages are pending',
      );
      assert.ok(
        saved.pages
          .filter((page) => page.status === 'scanned')
          .every((page) => /page-[234]$/.test(page.url)),
      );
      console.log(
        `[intelligent-resume] Attempt ${phase + 1}: sitemap-only budget retained; discovered pages remain queued`,
      );
    }
  },
);
