import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Exercise the real phase coordinator with controlled crawler outcomes, without browsers.
const worker = `
  import { registerHooks } from 'node:module';
  import fs from 'node:fs/promises';
  import path from 'node:path';
  import { Dataset } from 'crawlee';
  import { chromium } from 'playwright';
  const [directory, scenarioJson] = process.argv.slice(1);
  const scenario = JSON.parse(scenarioJson);
  globalThis.fixture = { scenario, calls: [], pending: 6, now: 1000, shutdown: false };
  Date.now = () => fixture.now;
  Dataset.open = async () => ({});
  chromium.launch = chromium.launchPersistentContext = async () => { throw new Error('Unexpected browser launch'); };
  const sitemapModule = new URL('./dist/crawlers/crawlSitemap.js', import.meta.url).href;
  const domainModule = new URL('./dist/crawlers/crawlDomain.js', import.meta.url).href;
  const shutdownModule = new URL('./dist/shutdownController.js', import.meta.url).href;
  registerHooks({
    load(url, context, nextLoad) {
      if (url === sitemapModule) return { format: 'module', shortCircuit: true, source:
        'export * from ' + JSON.stringify(sitemapModule + '?original') + ';' +
        'export default async args => {' +
        '  fixture.calls.push("sitemap");' +
        '  if (fixture.scenario.throwFromSitemap) throw new Error("Sitemap storage failure");' +
        '  fixture.pending = fixture.scenario.exhausted ? 0 : 6;' +
        '  args.urlsCrawledFromIntelligent.scanned = Array.from({ length: fixture.scenario.successes || 0 }, (_, i) => ({ url: "https://example.test/success-" + i }));' +
        '  fixture.now += fixture.scenario.elapsedMs || 0;' +
        '  fixture.shutdown = Boolean(fixture.scenario.shutdown);' +
        '  return { urlsCrawled: args.urlsCrawledFromIntelligent, durationExceeded: Boolean(fixture.scenario.durationExceeded), stopReason: fixture.scenario.reason };' +
        '};'
      };
      if (url === domainModule) return { format: 'module', shortCircuit: true, source:
        'export default async args => {' +
        '  fixture.calls.push("domain");' +
        '  if (fixture.scenario.throwFromDomain) throw new Error("Domain drain timeout");' +
        '  fixture.domainDuration = args.scanDuration;' +
        '  fixture.separateQueue = args.requestQueueOverride === fixture.discoveryQueue;' +
        '  fixture.sitemapUrlCount = args.sitemapPageUrls.size;' +
        '  return { urlsCrawled: args.urlsCrawledFromIntelligent, durationExceeded: false };' +
        '};'
      };
      if (url === shutdownModule) return { format: 'module', shortCircuit: true, source:
        'export * from ' + JSON.stringify(shutdownModule + '?original') + ';' +
        'export const isShutdownRequested = () => fixture.shutdown;'
      };
      return nextLoad(url, context);
    },
  });
  const { default: crawlIntelligent } = await import('./dist/crawlers/crawlIntelligentSitemap.js');
  const { FileTypes } = await import('./dist/constants/constants.js');
  const requests = Array.from({ length: 6 }, (_, i) => ({ request: { url: 'https://example.test/source-' + i } }));
  const statePath = path.join(directory, 'crawlee-queues.json');
  await fs.writeFile(statePath, JSON.stringify({ queues: [{ requests }] }));
  fixture.discoveryQueue = {};
  const discovery = {
    queue: { getInfo: async () => ({ pendingRequestCount: fixture.pending }) },
    discoveryQueue: fixture.discoveryQueue, statePath,
    intelligentCrawl: { phase: 'sitemap', sitemapUrls: ['https://example.test/sitemap.xml'] },
    sitemapFetchSummary: { totalLinksFetchedFromSitemaps: 6, fetchedSitemaps: [] },
  };
  let finalCheckpoints = 0;
  const checkpoint = {
    initialize: async () => {},
    finish: async () => {
      finalCheckpoints++;
      if (scenario.failFinalCheckpoint) throw new Error('Unsafe final publication');
    },
  };
  let failure;
  try {
    await crawlIntelligent('https://example.test/', 'fallback-fixture', '', {}, 3, 'chromium', '',
      'same-domain', 1, FileTypes.HtmlOnly, [], false, false, {}, true, scenario.scanDuration || 0,
      [], {}, discovery, checkpoint);
  } catch (error) { failure = error.message; }
  console.log('RESULT:' + JSON.stringify({
    calls: fixture.calls, pending: fixture.pending, phase: discovery.intelligentCrawl.phase,
    separateQueue: fixture.separateQueue, sitemapUrlCount: fixture.sitemapUrlCount,
    domainDuration: fixture.domainDuration, finalCheckpoints, failure,
  }));
  process.exit(0);
`;

for (const scenario of [
  { name: 'failure threshold', reason: 'failure-threshold', fallback: true },
  { name: 'idle timeout', reason: 'idle-timeout', fallback: true },
  { name: 'normal exhaustion', reason: 'completed', exhausted: true, fallback: true },
  { name: 'pending sitemap without a recoverable stop', reason: 'completed', fallback: false },
  { name: 'page limit', reason: 'page-limit', successes: 3, fallback: false },
  { name: 'page budget filled while a failure stop drains', reason: 'failure-threshold', successes: 3, fallback: false },
  { name: 'duration limit', reason: 'duration-limit', durationExceeded: true, fallback: false },
  { name: 'elapsed time after a failure stop', reason: 'failure-threshold', scanDuration: 1, elapsedMs: 2000, fallback: false },
  { name: 'remaining time is passed to domain discovery', reason: 'failure-threshold', scanDuration: 10, elapsedMs: 3000, fallback: true },
  { name: 'shutdown after a failure stop', reason: 'failure-threshold', shutdown: true, fallback: false },
  { name: 'checkpoint failure with an empty queue', reason: 'checkpoint-failure', exhausted: true, fallback: false },
  { name: 'thrown sitemap failure', throwFromSitemap: true, fallback: false },
  { name: 'sitemap error is preserved without final publication', throwFromSitemap: true, failFinalCheckpoint: true, fallback: false },
  { name: 'domain drain failure skips final publication', reason: 'failure-threshold', throwFromDomain: true, failFinalCheckpoint: true, fallback: true },
]) {
  test(`intelligent fallback: ${scenario.name}`, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-intelligent-fallback-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, ['--use-system-ca', '--input-type=module', '-e', worker, directory, JSON.stringify(scenario)], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 30_000, encoding: 'utf8',
      env: { ...process.env, OOBEE_DISABLE_TELEMETRY: '1', OOBEE_USER_AGENT: 'Fallback test browser' },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout.split('RESULT:')[1]);
    assert.deepEqual(output.calls, scenario.fallback ? ['sitemap', 'domain'] : ['sitemap']);
    assert.equal(output.phase, scenario.fallback ? 'domain' : 'sitemap');
    assert.equal(output.pending, scenario.exhausted ? 0 : 6, 'Fallback must retain unfinished sitemap work');
    const didPhaseThrow = scenario.throwFromSitemap || scenario.throwFromDomain;
    assert.equal(output.finalCheckpoints, didPhaseThrow ? 0 : 1);
    assert.equal(output.failure, scenario.throwFromSitemap ? 'Sitemap storage failure' :
      scenario.throwFromDomain ? 'Domain drain timeout' : undefined);
    if (scenario.fallback && !scenario.throwFromDomain) {
      assert.equal(output.separateQueue, true);
      assert.equal(output.sitemapUrlCount, 6);
      assert.equal(output.domainDuration, scenario.scanDuration ? scenario.scanDuration - scenario.elapsedMs / 1000 : 0);
    }
  });
}
