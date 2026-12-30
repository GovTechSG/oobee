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
const statuses = [
  [200, 403, 429, 410, 500, 529],
  [200, 404, 500, 200, 529, 529],
  [200, 200, 529, 200, 200, 529],
  [200, 200, 200, 200, 200, 200],
  [200, 200, 200, 200, 200, 200],
];

function terminateScanner(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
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

test(
  'eligible HTTP failures recover across four resumes without duplicating successes or exceeding the budget',
  { timeout: 900_000 },
  async t => {
    const directory = process.env.OOBEE_RESUME_TEST_DIR
      ? path.resolve(process.env.OOBEE_RESUME_TEST_DIR)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-resume-retries-'));
    if (process.env.OOBEE_RESUME_TEST_DIR) {
      await fs.mkdir(path.dirname(directory), { recursive: true });
      await fs.mkdir(directory, { mode: 0o700 });
    }
    const scanDirectory = path.join(directory, 'scan');
    await fs.mkdir(path.join(directory, 'cli-work'));
    let phase = 0;
    let child;
    const requests = statuses.map(() => ({}));
    const server = createServer((request, response) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      const match = /^\/page-([1-6])$/.exec(pathname);
      if (!match) return response.writeHead(404).end('Not found');
      const page = Number(match[1]);
      requests[phase][pathname] = (requests[phase][pathname] || 0) + 1;
      const links =
        page === 1
          ? [2, 3, 4, 5, 6].map(number => `<a href="/page-${number}">Page ${number}</a>`).join(' ')
          : '';
      response.writeHead(statuses[phase][page - 1], {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(`<!doctype html><html lang="en"><head><title>Retry page ${page}</title></head>
      <body><main><h1>Page ${page}</h1><button></button><nav>${links}</nav></main></body></html>`);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    t.after(async () => {
      if (child) terminateScanner(child);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const entryUrl = `http://127.0.0.1:${server.address().port}/page-1`;
    console.log(`[resume-retries] Artifacts: ${directory}`);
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
    const summaries = [];
    let previous;
    let previousSnapshotFiles;
    for (phase = 0; phase < statuses.length; phase++) {
      const attempt = phase + 1;
      const reportRoot = path.join(directory, `reports-${attempt}`);
      await fs.mkdir(reportRoot);
      const args = [
        '--use-system-ca',
        path.join(repository, 'dist/cli.js'),
        '-k',
        'GovTech Accessibility:accessibility@tech.gov.sg',
        '--checkpoint-dir',
        scanDirectory,
        '-e',
        reportRoot,
      ];
      if (phase === 0)
        args.push(
          '-c',
          'website',
          '-u',
          entryUrl,
          '-p',
          '4',
          '-t',
          '2',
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
      else args.push('-c', 'website');
      if (phase === 4) args.push('--regenerate-reports');
      console.log(
        `[resume-retries] Attempt ${attempt}: ${phase ? 'resume' : 'start'}; statuses=${statuses[phase].join(',')}`,
      );
      let log = '';
      child = spawn(process.execPath, args, {
        cwd: path.join(directory, 'cli-work'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', chunk => {
        log += chunk;
      });
      child.stderr.on('data', chunk => {
        log += chunk;
      });
      const runningChild = child;
      const timer = setTimeout(() => terminateScanner(runningChild), 180_000);
      let code;
      try {
        code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
      } finally {
        clearTimeout(timer);
        await fs.writeFile(path.join(directory, `attempt-${attempt}.log`), log);
        await fs.writeFile(
          path.join(directory, 'requests.json'),
          JSON.stringify(requests, null, 2),
        );
      }
      assert.equal(code, 0, log);
      child = undefined;
      const checkpoint = await loadCheckpoint(scanDirectory);
      const scanned = checkpoint.pages.filter(page => page.status === 'scanned');
      for (const page of scanned) {
        assert.equal(
          page.http_status,
          200,
          `Accepted fixture page must have HTTP 200: ${page.url}`,
        );
      }
      assert.equal(scanned.length, [1, 1, 3, 4, 4][phase], log);
      assert.equal(checkpoint.manifest.findingsCount, scanned.length);
      assert.ok(scanned.length <= 4);
      const excluded = checkpoint.pages.find(page => new URL(page.url).pathname === '/page-4');
      assert.equal(excluded.status, 'excluded');
      assert.equal(excluded.http_status, 410);
      if (phase > 0) {
        assert.equal(
          requests[phase]['/page-4'] || 0,
          0,
          'HTTP 410 must remain excluded even after the fixture returns 200',
        );
        assert.ok(checkpoint.manifest.outcomeCount >= previous.manifest.outcomeCount);
        for (const saved of previous.pages.filter(page => page.status === 'scanned')) {
          const retained = checkpoint.pages.find(page => page.url === saved.url);
          assert.equal(retained.findings_file, saved.findings_file);
          assert.equal(retained.scanned_at, saved.scanned_at);
          assert.equal(retained.attempts, saved.attempts);
          assert.deepEqual(
            await fs.readFile(path.join(checkpoint.assetsDirectory, retained.findings_file)),
            previousSnapshotFiles.get(saved.url),
          );
          const needsDiscovery = previous.discovery.queues.some(queue =>
            queue.requests.some(
              item =>
                item.request.url === saved.url &&
                (item.state === 'pending' ||
                  item.request.userData?.oobeeDiscoveryComplete === false),
            ),
          );
          assert.ok(
            !log
              .split('\n')
              .some(line => line.includes('::scanned::') && line.endsWith(`::${saved.url}`)),
            `Retained success must not be scanned again: ${saved.url}`,
          );
          if (new URL(saved.url).pathname !== '/page-1' && !needsDiscovery)
            assert.equal(requests[phase][new URL(saved.url).pathname] || 0, 0);
        }
      }
      if (phase <= 1) {
        for (const page of checkpoint.pages.filter(page => page.status === 'failed')) {
          const number = Number(new URL(page.url).pathname.slice('/page-'.length));
          assert.equal(page.http_status, statuses[phase][number - 1]);
          if (previous)
            assert.ok(
              page.attempts > previous.pages.find(saved => saved.url === page.url).attempts,
            );
        }
      }
      if (phase === 2) {
        assert.equal(
          checkpoint.pages.find(page => new URL(page.url).pathname === '/page-3').http_status,
          529,
        );
        assert.equal(
          checkpoint.pages.find(page => new URL(page.url).pathname === '/page-6').http_status,
          529,
        );
      }
      if (phase === 4) {
        assert.equal(checkpoint.manifest.outcomeCount, previous.manifest.outcomeCount);
        assert.equal(
          checkpoint.pages.filter(page => page.status !== 'scanned' && page.status !== 'excluded')
            .length,
          1,
        );
        for (let page = 2; page <= 6; page++)
          assert.equal(requests[phase][`/page-${page}`] || 0, 0);
      }
      const reportFolders = await fs.readdir(reportRoot);
      assert.equal(reportFolders.length, 1);
      if (phase === 4) assert.match(log, /already reached its successful-page limit/);
      const reportDirectory = path.join(reportRoot, reportFolders[0]);
      const report = JSON.parse(
        await fs.readFile(path.join(reportDirectory, 'scanData.json'), 'utf8'),
      );
      const attemptHistory = report.resumeScanHistory.attempts;
      assert.equal(attemptHistory.length, Math.min(attempt, 4), 'Report-only regeneration must not create a scan attempt');
      assert.equal(attemptHistory[0].kind, 'initial');
      assert.ok(attemptHistory.slice(1).every(item => item.kind === 'resume'));
      assert.equal(attemptHistory.at(-1).pages.scanned, scanned.length);
      assert.ok(attemptHistory.every(item => item.state === 'finished' && item.finishedAt));
      assert.equal(
        report.totalPagesScanned,
        scanned.length,
        'Report and SQLite must agree on successful pages',
      );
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
      assert.equal(
        new Set(report.pagesScanned.map(page => page.url)).size,
        scanned.length,
        'Successful URLs must not be duplicated',
      );
      const reportFiles = await fs.readdir(reportDirectory);
      for (const file of ['report.html', 'summary.pdf', 'report.csv', 'scanItems.json'])
        assert.ok(reportFiles.includes(file));
      for (const page of scanned) {
        const saved = JSON.parse(
          await fs.readFile(path.join(checkpoint.assetsDirectory, page.findings_file), 'utf8'),
        );
        assert.ok(saved.findings.mustFix.totalItems > 0, 'The fixture must run real axe checks');
        assert.ok(saved.findings.passed);
      }
      previousSnapshotFiles = new Map(
        await Promise.all(
          scanned.map(async page => [
            page.url,
            await fs.readFile(path.join(checkpoint.assetsDirectory, page.findings_file)),
          ]),
        ),
      );
      summaries.push({
        attempt,
        checkpoint: checkpoint.manifest,
        pages: checkpoint.pages,
        reportDirectory,
        requests: requests[phase],
      });
      await fs.writeFile(
        path.join(directory, 'inspection.json'),
        JSON.stringify(summaries, null, 2),
      );
      previous = checkpoint;
      console.log(
        `[resume-retries] Attempt ${attempt} verified: ${scanned.length} retained/new successes; outcomes=${checkpoint.manifest.outcomeCount}`,
      );
    }
  },
);

async function loadCheckpoint(directory) {
  const latest = JSON.parse(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'));
  const folder = path.join(directory, latest.checkpointDirectory);
  const manifest = JSON.parse(await fs.readFile(path.join(folder, 'checkpoint.json'), 'utf8'));
  const discovery = JSON.parse(await fs.readFile(path.join(folder, 'crawlee-queues.json'), 'utf8'));
  const database = new DatabaseSync(path.join(folder, 'progress.sqlite'), { readOnly: true });
  try {
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return {
      folder,
    assetsDirectory: directory,
      manifest,
      discovery,
      pages: database.prepare('SELECT * FROM pages ORDER BY url').all(),
    };
  } finally {
    database.close();
  }
}
