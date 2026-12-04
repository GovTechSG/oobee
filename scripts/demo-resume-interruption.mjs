// Development runner: intentionally terminates only the CLI process tree it starts.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { finished } from 'node:stream/promises';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fixtureLinks, startResumeFixture } from './resume-fixture.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    'run-dir': {
      type: 'string',
      default: `./checkpoints/interruption-demo-${Date.now()}`,
    },
    browser: {
      type: 'string',
      default: process.platform === 'linux' ? 'chromium' : 'chrome',
    },
    'crash-after-pages': {
      type: 'string',
      default: '3',
    },
    'checkpoint-every-outcomes': {
      type: 'string',
      default: '2',
    },
  },
});
const crashAfter = Number(values['crash-after-pages']);
const interval = Number(values['checkpoint-every-outcomes']);

assert.ok(
  Number.isInteger(crashAfter) && crashAfter >= 1 && crashAfter < 5,
  '--crash-after-pages must be 1–4.',
);
assert.ok(Number.isSafeInteger(interval) && interval >= 1, 'Checkpoint interval must be positive.');
assert.ok(
  ['chrome', 'chromium', 'msedge', 'webkit'].includes(values.browser),
  'Unsupported browser.',
);
assert.ok(existsSync(path.join(repository, 'dist/cli.js')), 'Run npm run build first.');

function terminateScanner(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }

  // Playwright browsers may have their own process group. Collect descendants
  // before killing the scanner so its browser children are not left running.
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

async function inspectStore(directory, readOnly = true) {
  const database = new DatabaseSync(path.join(directory, 'progress.sqlite'), { readOnly });
  let pages;
  try {
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    pages = database
      .prepare('SELECT url, status, attempts, http_status, findings_file FROM pages ORDER BY url')
      .all();
  } finally {
    database.close();
  }
  for (const page of pages.filter(page => page.status === 'scanned')) {
    const result = JSON.parse(await readFile(path.join(directory, page.findings_file), 'utf8'));
    assert.equal(result.url, page.url);
    assert.equal(result.scanId, 'interruption-demo');
    assert.ok(
      result.findings.mustFix.totalItems > 0,
      'Expected real axe findings from the empty fixture button.',
    );
    assert.ok(result.findings.passed, 'Expected the complete per-page axe result.');
  }
  return pages;
}

async function main() {
  const runDirectory = path.resolve(values['run-dir']);
  await mkdir(path.dirname(runDirectory), { recursive: true });
  await mkdir(runDirectory, { mode: 0o700 }); // Refuse reuse; never delete earlier runs.
  const scanDirectory = path.join(runDirectory, 'scan');
  const workDirectory = path.join(runDirectory, 'cli-work');
  await mkdir(workDirectory);
  await mkdir(path.join(runDirectory, 'reports'));
  const fixture = await startResumeFixture();
  const log = createWriteStream(path.join(runDirectory, 'scan.log'), { flags: 'wx', mode: 0o600 });

  let child;
  let database;
  let scannerClosed;
  let interrupted = false;

  const interrupt = () => {
    interrupted = true;
    if (child) terminateScanner(child);
  };

  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupt);

  try {
    await writeFile(
      path.join(runDirectory, 'fixture.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          entryUrl: fixture.entryUrl,
          port: fixture.port,
          links: fixtureLinks,
          scanId: 'interruption-demo',
          crashAfterPages: crashAfter,
          checkpointEveryOutcomes: interval,
        },
        null,
        2,
      ),
    );

    const env = {
      ...process.env,
      OOBEE_DISABLE_TELEMETRY: '1',
      OOBEE_VERBOSE: 'true',
      OOBEE_LOGS_PATH: path.join(runDirectory, 'logs'),
      RUNNING_FROM_PH_GUI: '',
    };

    // Keep the loopback-only fixture independent of production proxy/Safe Browsing settings.
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'CF_WORKER_PROXY',
      'FAMILY_DNS',
      'CF_FAMILY_DNS',
      'GOOGLE_SAFE_BROWSING',
      'OOBEE_VALIDATE_URL',
    ]) {
      delete env[key];
    }

    const args = [
      '--use-system-ca',
      path.join(repository, 'dist/cli.js'),
      '-c',
      '2',
      '-u',
      fixture.entryUrl,
      '-p',
      '5',
      '-t',
      '1',
      '-b',
      values.browser,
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
      '-e',
      path.join(runDirectory, 'reports'),
      '-k',
      'GovTech Accessibility:accessibility@tech.gov.sg',
      '--scan-id',
      'interruption-demo',
      '--checkpoint-dir',
      scanDirectory,
      '--checkpoint-every-outcomes',
      String(interval),
    ];

    console.log(`[interruption-demo] Real CLI + axe scan; fixture=${fixture.entryUrl}`);
    console.log(
      `[interruption-demo] Kill after ${crashAfter} successful pages; interval=${interval}; run=${runDirectory}`,
    );

    child = spawn(process.execPath, args, {
      cwd: workDirectory,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    for (const stream of [child.stdout, child.stderr]) {
      stream.pipe(log, { end: false });
      stream.on('data', chunk => process.stdout.write(chunk));
    }

    let exit;
    let spawnError;

    scannerClosed = new Promise(resolve => {
      child.once('error', error => {
        spawnError = error;
      });
      child.once('close', (code, signal) => {
        exit = { code, signal };
        resolve(exit);
      });
    });

    const databasePath = path.join(scanDirectory, 'working/progress.sqlite');
    const deadline = Date.now() + 180_000;
    let scanned = 0;

    while (scanned < crashAfter) {
      if (interrupted) {
        throw new Error('Interruption demo cancelled.');
      }
      if (spawnError) {
        throw spawnError;
      }
      if (exit) {
        throw new Error(
          `Scanner exited before the crash trigger: ${JSON.stringify(exit)}. See scan.log.`,
        );
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for the crash trigger. See scan.log.');
      }
      if (!database && existsSync(databasePath)) {
        database = new DatabaseSync(databasePath, { readOnly: true });
      }
      try {
        if (
          database &&
          database.prepare("SELECT name FROM sqlite_master WHERE name = 'pages'").get()
        ) {
          scanned = database
            .prepare("SELECT count(*) AS count FROM pages WHERE status = 'scanned'")
            .get().count;
        }
      } catch (error) {
        if (!/locked|busy/i.test(error.message)) throw error;
      }
      if (scanned < crashAfter) {
        await setTimeout(50);
      }
    }
    database.close();
    database = undefined;
    console.log(
      `[interruption-demo] ${scanned} successes committed to working SQLite; intentionally killing the scanner process tree.`,
    );
    terminateScanner(child);
    const result = await scannerClosed;
    if (process.platform !== 'win32') {
      assert.equal(result.signal, 'SIGKILL');
    } else {
      assert.notEqual(result.code, 0);
    }
    if (!log.writableEnded) {
      log.end();
    }
    await finished(log);

    // A killed writer may leave a rollback journal; opening the working DB
    // read/write lets SQLite recover it. Published snapshots stay read-only.
    const working = await inspectStore(path.join(scanDirectory, 'working'), false);
    const latest = JSON.parse(await readFile(path.join(scanDirectory, 'latest.json'), 'utf8'));
    const snapshotDirectory = path.join(scanDirectory, latest.checkpointDirectory);
    const checkpoint = await inspectStore(snapshotDirectory);
    const manifest = JSON.parse(
      await readFile(path.join(snapshotDirectory, 'checkpoint.json'), 'utf8'),
    );
    const discovery = JSON.parse(
      await readFile(path.join(snapshotDirectory, 'crawlee-queues.json'), 'utf8'),
    );

    assert.equal(working.filter(page => page.status === 'scanned').length, crashAfter);
    assert.ok(manifest.pages.scanned <= crashAfter);
    assert.equal(
      manifest.findingsCount,
      checkpoint.filter(page => page.status === 'scanned').length,
    );
    assert.notEqual(manifest.reason, 'final');
    assert.ok(discovery.queues[0].pendingRequests > 0);
    if (crashAfter === 3 && interval === 2) {
      assert.equal(manifest.pages.scanned, 2);
      assert.equal(manifest.outcomeCount, 2);
      assert.equal(discovery.queues[0].pendingRequests, 2);
      assert.ok(!discovery.queues[0].requests.some(item => item.request.url.endsWith('/page-5')));
    }
    const snapshots = await readdir(path.join(scanDirectory, 'checkpoint.snapshots'));
    const inspection = {
      working,
      checkpoint,
      latest,
      manifest,
      discovery: discovery.queues,
      snapshotFolders: snapshots,
    };
    await writeFile(
      path.join(runDirectory, 'inspection.json'),
      JSON.stringify(inspection, null, 2),
    );
    console.log(
      '\n[interruption-demo] Working SQLite (may be newer than the published checkpoint):',
    );
    console.table(working.map(({ url, status }) => ({ page: new URL(url).pathname, status })));
    console.log('[interruption-demo] Published checkpoint SQLite:');
    console.table(checkpoint.map(({ url, status }) => ({ page: new URL(url).pathname, status })));
    console.log(
      `[interruption-demo] PASS: working=${crashAfter} successes; checkpoint=${manifest.pages.scanned}; pending queue=${discovery.queues[0].pendingRequests}`,
    );
    console.log(`[interruption-demo] Inspect ${path.join(runDirectory, 'inspection.json')}`);
    console.log(
      `[interruption-demo] Fixture stopped. Restart later with: npm run demo:resume-fixture -- --port ${fixture.port}`,
    );
    console.log(
      '[interruption-demo] Restart the fixture, then use -c resume with --scan-id interruption-demo and --checkpoint-dir pointing to this run\'s scan folder.',
    );
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, interrupt);
    database?.close();
    if (child) terminateScanner(child);
    await scannerClosed;
    if (!log.writableEnded) log.end();
    await finished(log).catch(() => {});
    await fixture.close();
  }
}

await main().catch(error => {
  console.error(`[interruption-demo] ${error.message}`);
  process.exitCode = 1;
});
