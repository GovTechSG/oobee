import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Minimatch } from 'minimatch';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { recordUserExcluded } = await import('../dist/crawlers/commonCrawlerFunc.js');
const { getLinksFromSitemap } = await import('../dist/constants/common.js');
const { default: constants, UrlsCrawled, STATUS_CODE_METADATA } = await import('../dist/constants/constants.js');
const { CheckpointScanPageProgressTracker } = await import('../dist/resume/checkpointScanPageProgressTracker.js');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-resume-exclusions-'));
  const tracker = await CheckpointScanPageProgressTracker.open('exclusion-test', directory, directory);
  const previousRobots = constants.robotsTxtUrls;
  const previousSitemapSummary = constants.sitemapFetchedLinks;
  t.after(async () => {
    tracker.close();
    constants.robotsTxtUrls = previousRobots;
    constants.sitemapFetchedLinks = previousSitemapSummary;
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, tracker, urlsCrawled: new UrlsCrawled() };
}

test('untracked exclusion recording keeps its existing fields and deduplication', () => {
  const urlsCrawled = new UrlsCrawled();
  const url = 'https://example.test/blocked';
  recordUserExcluded(urlsCrawled, url, 4);
  recordUserExcluded(urlsCrawled, url, 4);
  assert.deepEqual(urlsCrawled.userExcluded, [{
    url, actualUrl: url, pageTitle: url, metadata: 'Blocked by robots.txt', httpStatusCode: 0,
  }]);
});

test('excluded URLs persist without queue records, attempts or findings', async t => {
  const { directory, tracker, urlsCrawled } = await fixture(t);
  for (const statusCode of [0, 1, 4]) {
    const url = `https://example.test/excluded-${statusCode}`;
    const actualUrl = `${url}/destination`;
    recordUserExcluded(urlsCrawled, url, statusCode, actualUrl);
    // Memory deduplication must not prevent a later tracked call from saving it.
    recordUserExcluded(urlsCrawled, url, statusCode, actualUrl, tracker);
    recordUserExcluded(urlsCrawled, url, statusCode, actualUrl, tracker);
  }
  assert.equal(urlsCrawled.userExcluded.length, 3);
  const snapshot = path.join(directory, 'snapshot');
  await fs.mkdir(snapshot);
  await tracker.saveSnapshot(path.join(snapshot, 'progress.sqlite'));
  const saved = CheckpointScanPageProgressTracker.openReadOnly('exclusion-test', snapshot, directory);
  try {
    assert.equal(saved.getPages().length, 3);
    for (const page of saved.getPages()) {
      assert.equal(page.status, 'excluded');
      assert.equal(page.attempts, 0);
      assert.equal(page.findings_file, null);
      assert.equal(page.actual_url, `${page.url}/destination`);
      const statusCode = Number(page.url.slice(-1));
      assert.equal(page.reason, STATUS_CODE_METADATA[statusCode]);
      assert.equal(page.http_status, 0, 'Internal reason codes are not HTTP status codes');
    }
  } finally {
    saved.close();
  }
});

test('recording an exclusion cannot replace a retained successful evaluation', async t => {
  const { tracker, urlsCrawled } = await fixture(t);
  const url = 'https://example.test/scanned';
  tracker.markScanned(await tracker.saveFindings(url, url, 200, { pageTitle: 'Saved page' }));
  const before = tracker.getPage(url);
  recordUserExcluded(urlsCrawled, url, 4, url, tracker);
  assert.deepEqual(tracker.getPage(url), before);
});

for (const extension of ['xml', 'txt']) {
  for (const isIntelligent of [false, true]) {
    test(`${extension} sitemap reports robots exclusions during ${isIntelligent ? 'intelligent' : 'sitemap'} discovery`, async t => {
      const { directory, tracker, urlsCrawled } = await fixture(t);
      const origin = 'https://example.test';
      const allowedUrl = `${origin}/allowed`;
      const blockedUrl = `${origin}/blocked`;
      const exceptionUrl = `${origin}/blocked-allowed`;
      constants.robotsTxtUrls = {
        [origin]: { disallowedUrls: [new Minimatch(`${origin}/blocked*`)], allowedUrls: [new Minimatch(exceptionUrl)] },
      };
      const urls = [allowedUrl, blockedUrl, blockedUrl, exceptionUrl];
      const sitemap = path.join(directory, `source.${extension}`);
      await fs.writeFile(sitemap, extension === 'txt' ? urls.join('\n') :
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(url => `<url><loc>${url}</loc></url>`).join('')}</urlset>`);
      const requests = await getLinksFromSitemap(
        sitemap, 10, 'chromium', '', origin, isIntelligent, {}, 'same-domain', origin,
        url => recordUserExcluded(urlsCrawled, url, 4, url, tracker),
      );
      assert.deepEqual(requests.map(request => request.url).sort(), [allowedUrl, exceptionUrl].sort());
      assert.deepEqual(urlsCrawled.userExcluded.map(page => page.url), [blockedUrl]);
      assert.equal(tracker.getPages().length, 1);
      assert.equal(tracker.getPage(blockedUrl).status, 'excluded');
      assert.equal(tracker.getPage(blockedUrl).reason, 'Blocked by robots.txt');
      assert.equal(tracker.getPage(blockedUrl).attempts, 0);
    });
  }
}
