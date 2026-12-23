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
import { collectIssueScreenshotPaths } from '../dist/resume/pageCaptureFiles/checkpointIssueScreenshots.js';
import { getPageCapturePaths } from '../dist/resume/pageCaptureFiles/checkpointHtmlPageAndFullScreenshotCaptures.js';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser =
  process.env.OOBEE_RESUME_TEST_BROWSER || (process.platform === 'linux' ? 'chromium' : 'chrome');
const verifyIssueScreenshots = process.env.OOBEE_RESUME_TEST_SCREENSHOTS === '1';
const verifyPageCaptures = process.env.OOBEE_RESUME_TEST_PAGE_CAPTURES === '1';

function stopScanner(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  const processes = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map(line => line.trim().split(/\s+/).map(Number));
  const family = new Set([child.pid]);
  let changed;
  do {
    changed = false;
    for (const [pid, parent] of processes) {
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

function readPages(file) {
  const database = new DatabaseSync(file);
  try {
    return database.prepare('SELECT * FROM pages').all();
  } finally {
    database.close();
  }
}

async function generatedCheckpointDirectory(reports) {
  const folders = (await fs.readdir(reports, { withFileTypes: true })).filter(item =>
    item.isDirectory(),
  );
  assert.equal(folders.length, 1, 'Expected one generated scan folder');
  return path.join(reports, folders[0].name, 'checkpoints');
}

async function checkpoint(directory) {
  const pointer = JSON.parse(await fs.readFile(path.join(directory, 'latest.json'), 'utf8'));
  const folder = path.join(directory, pointer.checkpointDirectory);
  const database = new DatabaseSync(path.join(folder, 'progress.sqlite'), { readOnly: true });
  let timing;
  try {
    timing = database.prepare('SELECT active_duration_ms, started_at FROM scan_metadata').get();
  } finally {
    database.close();
  }
  return {
    pointer,
    folder,
    assetsDirectory: directory,
    timing,
    pages: readPages(path.join(folder, 'progress.sqlite')),
    discovery: JSON.parse(await fs.readFile(path.join(folder, 'crawlee-queues.json'), 'utf8')),
  };
}

test(
  'a page-limited local sitemap selects the same URLs after interruption and fresh-worker restore',
  { timeout: 600_000 },
  async t => {
    const directory = process.env.OOBEE_RESUME_TEST_DIR
      ? path.resolve(process.env.OOBEE_RESUME_TEST_DIR)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-resume-order-browser-'));
    if (process.env.OOBEE_RESUME_TEST_DIR) await fs.mkdir(directory);
    const origin = 'https://order.example.test';
    const urls = Array.from({ length: 40 }, (_, index) => `${origin}/page-${index + 1}`);
    const expected = urls.slice(0, 5);
    const source = path.join(directory, 'sitemap.txt');
    await fs.writeFile(source, urls.join('\n'));
    await fs.mkdir(path.join(directory, 'cli-work'));
    let child;
    let phase = 0;
    const visits = [[], [], []];
    const server = createServer((request, response) => {
      visits[phase].push(request.url);
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(`<!doctype html><html lang="en"><title>${request.url}</title>
        <main><h1>${request.url}</h1><button></button></main></html>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      stopScanner(child);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const preload = path.join(directory, 'routing.mjs');
    await fs.writeFile(
      preload,
      `
      import dns from 'node:dns/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { chromium } from ${JSON.stringify(import.meta.resolve('playwright'))};
      const lookup = dns.lookup;
      dns.lookup = (host, options) => host === 'order.example.test'
        ? Promise.resolve(options?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 })
        : lookup(host, options);
      syncBuiltinESMExports();
      const launch = chromium.launchPersistentContext.bind(chromium);
      chromium.launchPersistentContext = async (...args) => {
        const context = await launch(...args);
        await context.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.protocol === 'file:') return route.continue();
          if (url.hostname !== 'order.example.test') return route.abort();
          const response = await fetch('http://127.0.0.1:${server.address().port}' + url.pathname);
          await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
            body: Buffer.from(await response.arrayBuffer()) });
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
    let resumedDirectory = path.join(directory, 'interrupted');
    let retained;
    console.log(`[resume-order] Artifacts: ${directory}`);
    for (phase = 0; phase < 3; phase++) {
      let scanDirectory = phase < 2 ? undefined : resumedDirectory;
      const reports = path.join(directory, `reports-${phase === 2 ? 1 : phase}`);
      if (phase < 2) await fs.mkdir(reports);
      const args = [
        '--use-system-ca',
        '--import',
        preload,
        path.join(repository, 'dist/cli.js'),
        '-k',
        'GovTech Accessibility:accessibility@tech.gov.sg',
        '--checkpoint-dir',
        phase < 2 ? 'auto' : scanDirectory,
      ];
      if (phase < 2) args.push('-e', reports);
      else args.push('-c', '5', '-u', source, '-p', '5', '-t', '1', '-g', 'yes',
        '--checkpoint-every-outcomes', '2');
      if (phase < 2)
        args.push(
          '-c',
          'localfile',
          '-u',
          source,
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
          verifyIssueScreenshots ? 'screenshots' : 'none',
          '-g',
          'yes',
          '-f',
          'yes',
          '--checkpoint-every-outcomes',
          '2',
        );
      let log = '';
      let interrupted = false;
      child = spawn(process.execPath, args, {
        cwd: path.join(directory, 'cli-work'),
        env: {
          ...env,
          ...(verifyPageCaptures && {
            OOBEE_SAVE_DOM: phase < 2 ? '1' : '0',
            OOBEE_SAVE_PAGE_SCREENSHOT: phase < 2 ? '1' : '0',
            OOBEE_SAVE_COMPUTED_STYLES: phase < 2 ? '1' : '0',
          }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', chunk => {
        log += chunk;
        // The scanned log follows the SQLite commit. Avoid polling the live DB:
        // a separate reader can briefly lock a scanner write in DELETE mode.
        if (phase === 1 && !interrupted && (log.match(/^crawling::\d+::scanned::/gm) ?? []).length >= 3) {
          interrupted = true;
          stopScanner(child);
        }
      });
      child.stderr.on('data', chunk => {
        log += chunk;
      });
      const watchdog = setTimeout(() => stopScanner(child), 150_000);
      let code;
      try {
        code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
      } finally {
        clearTimeout(watchdog);
        await fs.writeFile(path.join(directory, `attempt-${phase}.log`), log);
      }
      child = undefined;
      if (!interrupted) assert.equal(code, 0, log);
      scanDirectory ??= await generatedCheckpointDirectory(reports);
      const saved = await checkpoint(scanDirectory);
      const metadata = JSON.parse(await fs.readFile(path.join(saved.folder, 'checkpoint.json'), 'utf8'));
      assert.equal(Object.hasOwn(metadata, 'assetFiles'), false);
      const assetEvents = log.split('\n').flatMap(line => {
        try {
          const event = JSON.parse(line);
          return event.event === 'checkpoint.assets' ? [event] : [];
        } catch { return []; }
      });
      assert.ok(assetEvents.length > 0, 'Published checkpoints must provide upload instructions');
      assert.equal(assetEvents[0].previousCheckpointId, phase === 2 ? retained.pointer.checkpointId : null);
      for (let index = 1; index < assetEvents.length; index++) {
        assert.equal(assetEvents[index].previousCheckpointId, assetEvents[index - 1].checkpointId);
      }
      for (const event of assetEvents) {
        assert.equal(event.latestCheckpoint.checkpointId, event.checkpointId);
        assert.equal(event.checkpointSnapshotFiles.length, 4);
      }
      assert.equal(new Set(assetEvents.map(event => event.checkpointId)).size, assetEvents.length);
      const announcedAssets = assetEvents.flatMap(event => event.assets);
      assert.equal(new Set(announcedAssets.map(asset => asset.relativePath)).size, announcedAssets.length);
      for (const asset of announcedAssets) {
        assert.equal(asset.filePath, path.join(scanDirectory, asset.relativePath));
        if (phase === 2) assert.ok(!retained.assetFiles.has(asset.relativePath), 'Resume must not announce retained files again');
      }
      const issueScreenshotPaths = new Set();
      const pageCaptureFiles = new Set();

      if (verifyPageCaptures) {
        for (const page of saved.pages.filter(page => page.status === 'scanned')) {
          const payload = JSON.parse(await fs.readFile(path.join(saved.assetsDirectory, page.findings_file), 'utf8'));
          assert.ok(payload.pageCapture, 'Capture settings must survive a fresh resume process');
          assert.equal(getPageCapturePaths(payload.pageCapture).length, 6, JSON.stringify(payload.pageCapture));
          for (const file of getPageCapturePaths(payload.pageCapture)) {
            pageCaptureFiles.add(file);
            assert.ok((await fs.stat(path.join(saved.assetsDirectory, file))).size > 0);
          }
        }
      }

      if (verifyIssueScreenshots) {
        for (const page of saved.pages.filter(page => page.status === 'scanned')) {
          const payload = JSON.parse(await fs.readFile(path.join(saved.assetsDirectory, page.findings_file), 'utf8'));
          for (const screenshotPath of collectIssueScreenshotPaths(payload.findings)) {
            issueScreenshotPaths.add(screenshotPath);
            assert.ok((await fs.stat(path.join(saved.assetsDirectory, screenshotPath))).size > 0);
          }
        }
        assert.ok(issueScreenshotPaths.size > 0, 'Real axe findings must retain captured issue screenshots');
      }
      const entries = log.split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const hasInfo = prefix => entries.some(entry => entry.level === 'info' &&
        typeof entry.timestamp === 'string' && entry.message?.startsWith(prefix));
      assert.ok(hasInfo(phase === 2 ? 'Checkpointed scan restored:' : 'Checkpointed scan initialized:'), log);
      assert.doesNotMatch(log, /\[resume-poc\]/);
      if (phase === 2) {
        for (const prefix of ['Resume checkpoint validated:', 'Resume queue rebuilt:',
          'Resume working state restored:', 'Retained accessibility findings available:']) {
          assert.ok(hasInfo(prefix), log);
        }
      }
      if (phase === 1) {
        assert.ok(interrupted, log);
        assert.notEqual(code, 0);
        const reportFiles = await fs.readdir(reports, { recursive: true });
        assert.deepEqual(
          reportFiles.filter(
            file =>
              file.includes(path.join('datasets', 'crawlee')) &&
              /^\d+\.json$/.test(path.basename(file)),
          ),
          [],
          'Tracked handlers must not write a duplicate per-page report dataset',
        );
        assert.equal(saved.pages.filter(page => page.status === 'scanned').length, 2);
        const byId = new Map(
          saved.discovery.queues[0].requests.map(item => [item.request.id, item.request.url]),
        );
        assert.deepEqual(
          saved.discovery.queues[0].pendingRequestIds.map(id => byId.get(id)),
          urls.slice(2),
        );
        retained = saved;
        const savedConfiguration = JSON.parse(await fs.readFile(path.join(saved.folder, 'scan-config.json'), 'utf8'));
        await fs.writeFile(path.join(savedConfiguration.reportDirectory, 'report.html'), 'previous partial report');
        await fs.writeFile(path.join(savedConfiguration.reportDirectory, 'report.csv'), 'previous partial CSV');
        resumedDirectory = path.join(directory, 'restored', 'checkpoints');
        await copyPublishedCheckpoint(scanDirectory, resumedDirectory);
        // Remove the old shared files as well as the attempt's capture files.
        if (verifyIssueScreenshots) {
          await fs.rm(path.join(directory, 'cli-work', savedConfiguration.initialRunToken), { recursive: true, force: true });
        }
        await fs.rm(saved.assetsDirectory, { recursive: true, force: true });
        retained.assetsDirectory = resumedDirectory;
        retained.assetFiles = new Set([
          ...retained.pages.filter(page => page.status === 'scanned').map(page => page.findings_file),
          ...issueScreenshotPaths,
          ...pageCaptureFiles,
        ]);
        await fs.unlink(source);
      } else {
        assert.equal(code, 0, log);
        assert.ok(hasInfo('Checkpointed scan finished:'), log);
        const folders = await fs.readdir(reports);
        assert.equal(folders.length, 1);
        const report = JSON.parse(
          await fs.readFile(path.join(reports, folders[0], 'scanData.json'), 'utf8'),
        );
        for (const screenshotPath of issueScreenshotPaths) {
          assert.deepEqual(
            await fs.readFile(path.join(reports, folders[0], 'checkpoints', screenshotPath)),
            await fs.readFile(path.join(saved.assetsDirectory, screenshotPath)),
          );
        }
        if (verifyPageCaptures) {
          const reportDirectory = path.join(reports, folders[0]);
          const manifest = JSON.parse(await fs.readFile(path.join(reportDirectory, 'checkpoints/pageDOMs/domManifest.json'), 'utf8'));
          assert.deepEqual(manifest.pages.map(page => page.url).sort(), [...expected].sort());
          for (const file of pageCaptureFiles) {
            assert.deepEqual(await fs.readFile(path.join(reportDirectory, 'checkpoints', file)), await fs.readFile(path.join(saved.assetsDirectory, file)));
          }
        }
        assert.equal(report.totalPagesScanned, 5);
        assert.equal(report.activeScanDurationMs, saved.timing.active_duration_ms);
        assert.ok(report.activeScanDurationMs > 0);
        assert.equal(new Date(report.startTime).toISOString(), saved.timing.started_at);
        assert.deepEqual(report.pagesScanned.map(page => page.url).sort(), [...expected].sort());
        if (phase === 2) {
          assert.ok(saved.timing.active_duration_ms > retained.timing.active_duration_ms);
          assert.equal(await fs.stat(path.join(directory, 'cli-work', 'results')).catch(() => null), null,
            'Resume must reuse the original report folder without creating another results folder');
          for (const filename of ['report.html', 'report.csv']) {
            assert.doesNotMatch(await fs.readFile(path.join(reports, folders[0], filename), 'utf8'),
              /previous partial/);
          }
          assert.deepEqual(
            visits[phase].filter(url => /^\/page-\d+$/.test(url)),
            ['/page-3', '/page-4', '/page-5'],
          );
          for (const page of retained.pages.filter(page => page.status === 'scanned')) {
            const kept = saved.pages.find(row => row.url === page.url);
            assert.equal(kept.attempts, page.attempts);
            assert.equal(kept.findings_file, page.findings_file);
            assert.deepEqual(
              await fs.readFile(path.join(saved.assetsDirectory, kept.findings_file)),
              await fs.readFile(path.join(retained.assetsDirectory, page.findings_file)),
            );
          }
        }
      }
      await fs.writeFile(path.join(directory, 'visits.json'), JSON.stringify(visits, null, 2));
      console.log(
        `[resume-order] Attempt ${phase}: ${phase === 1 ? 'interrupted after C2' : 'first five URLs verified'}`,
      );
    }
  },
);
