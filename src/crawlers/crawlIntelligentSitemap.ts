import fs from 'fs';
import { chromium, Page } from 'playwright';
import { EnqueueStrategy } from 'crawlee';
import { createCrawleeSubFolders, splitAuthHeaders, addAuthRouteHandler, addScopedHeaderRoute, recordUserExcluded } from './commonCrawlerFunc.js';
import constants, { FileTypes, guiInfoStatusTypes, RuleFlags, sitemapPaths } from '../constants/constants.js';
import { consoleLogger, guiInfoLog } from '../logs.js';
import crawlDomain from './crawlDomain.js';
import crawlSitemap, { isExcludedByOperator, SitemapCrawlStopReasons, type SitemapCrawlStopReason } from './crawlSitemap.js';
import { ViewportSettingsClass } from '../combine.js';
import {
  getEgressLaunchOptions,
  getSitemapsFromRobotsTxt,
  initModifiedUserAgent,
  launchPersistentSafeContext,
  isRefusedRedirectTarget,
  isRefusedNavigation,
  getLinksFromSitemap,
  isEntryInternal,
} from '../constants/common.js';
import { register, normUrl } from '../utils.js';
import { isShutdownRequested } from '../shutdownController.js';
import type { CheckpointScanPageProgressTracker } from '../resume/checkpointScanPageProgressTracker.js';
import type { ScanDiscoveryQueue, DiscoveryQueueSnapshot } from '../resume/pageDiscovery/scanDiscoveryQueue.js';
import type { ScanCheckpointCoordinator } from '../resume/scanCheckpointCoordinator.js';
import { addUrlGuardScript } from './guards/urlGuard.js';

const crawlIntelligentSitemap = async (
  url: string,
  randomToken: string,
  host: string,
  viewportSettings: ViewportSettingsClass,
  maxRequestsPerCrawl: number,
  browser: string,
  userDataDirectory: string,
  strategy: EnqueueStrategy = EnqueueStrategy.SameDomain,
  specifiedMaxConcurrency: number,
  fileTypes: FileTypes,
  blacklistedPatterns: string[],
  includeScreenshots: boolean,
  followRobots: boolean,
  extraHTTPHeaders: Record<string, string>,
  safeMode: boolean,
  scanDuration: number,
  ruleset: RuleFlags[] = [],
  checkpointProgressTracker?: CheckpointScanPageProgressTracker,
  scanDiscovery?: ScanDiscoveryQueue,
  scanCheckpoint?: ScanCheckpointCoordinator,
) => {
  const startTime = Date.now(); // Track start time

  let urlsCrawledFinal;
  const urlsCrawled = { ...constants.urlsCrawledObj };
  let dataset;
  let sitemapExist = Boolean(scanDiscovery?.intelligentCrawl?.sitemapUrls.length);
  const fromCrawlIntelligentSitemap = true;
  let sitemapUrl;
  let durationExceeded = false;

  ({ dataset } = await createCrawleeSubFolders(randomToken, undefined, scanDiscovery?.queue));

  // Initialise modified User-Agent early so sitemap discovery requests
  // don't expose "HeadlessChrome" (which triggers bot-blocking on some sites).
  await initModifiedUserAgent(browser);

  function getHomeUrl(parsedUrl: string) {
    const urlObject = new URL(parsedUrl);
    return `${urlObject.protocol}//${urlObject.hostname}${urlObject.port ? `:${urlObject.port}` : ''}`;
  }

  async function findSitemap(
    link: string,
    userDataDirectory: string,
    extraHTTPHeaders: Record<string, string>,
  ) {
    const homeUrl = getHomeUrl(link);
    let sitemapLink = '';

    // The probe only needs a status code, so run with JavaScript off and route
    // through the egress proxy and URL guard like the robots.txt fetch does.
    const entryIsInternal = await isEntryInternal(url);
    const launchOptions = await getEgressLaunchOptions(browser, entryIsInternal);
    const { authHeader, nonAuthHeaders, httpCredentials } = splitAuthHeaders(extraHTTPHeaders, link);
    let context;
    let browserInstance;

    // asgard-0005 (2026-10-09 re-scan): nonAuthHeaders (Cookie, X-Api-Key,
    // bearer tokens, ...) used to be set as context-wide extraHTTPHeaders, so
    // they were resent to every redirect hop checkUrlExists follows — not just
    // internal/metadata hops (which asgard-0003 already blocks), but any public
    // cross-origin hop too. Drop them from the context and attach them per
    // request only within the entry URL's scope via addScopedHeaderRoute,
    // matching the pattern crawlDomain/crawlSitemap already use.
    if (process.env.CRAWLEE_HEADLESS === '1') {
      const effectiveUserDataDirectory = userDataDirectory || '';
      context = await launchPersistentSafeContext(effectiveUserDataDirectory, {
        ...launchOptions,
        javaScriptEnabled: false,
        ...(httpCredentials && { httpCredentials }),
        ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
      });
      register(context);
    } else {
      browserInstance = await constants.launcher.launch(launchOptions);
      register(browserInstance as unknown as { close: () => Promise<void> });
      context = await browserInstance.newContext({
        javaScriptEnabled: false,
        ...(httpCredentials && { httpCredentials }),
        ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
      });
    }

    if (authHeader) {
      await addAuthRouteHandler(context, link, authHeader);
    }
    if (nonAuthHeaders) {
      await addScopedHeaderRoute(context, link, nonAuthHeaders);
    }
    // Registered after the credential routes so it runs first.
    addUrlGuardScript(context, {
      fallbackUrl: link,
      refuseNavigation: (target: string) => isRefusedRedirectTarget(url, target),
    });

    const page = await context.newPage();

    for (const path of sitemapPaths) {
      sitemapLink = homeUrl + path;
      if (await checkUrlExists(page, sitemapLink)) {
        sitemapExist = true;
        break;
      }
    }
    await page.close();
    await context.close().catch(() => {});
    if (browserInstance) {
      await browserInstance.close().catch(() => {});
    }
    return sitemapExist ? sitemapLink : '';
  }

  // asgard-0003 (2026-10-09 scan): the probed sitemap paths are on the scanned
  // (untrusted) site, which can redirect them anywhere. Apply the same policy
  // as checkUrlConnectivityWithBrowser, pinned to the operator's entry URL:
  // refuse a probe that targets or is redirected (at any hop) to an
  // internal/metadata address the operator did not choose. Each check
  // resolves DNS again, so a host rebound to an internal IP is refused too.
  // response.serverAddr() is not used: behind a configured proxy it reports
  // the proxy's address, not the site's. A refused probe is treated as
  // "no sitemap here", so the scan falls back to a domain crawl.
  const checkUrlExists = async (page: Page, parsedUrl: string) => {
    try {
      if (await isRefusedRedirectTarget(url, parsedUrl)) {
        consoleLogger.warn(`Refusing sitemap probe to internal/metadata address: ${parsedUrl}`);
        return false;
      }
      const response = await page.goto(parsedUrl);
      if (!response) return false;
      // Shared proxy-safe check: every redirect hop plus the connected
      // address when the connection was direct.
      const refusedAt = await isRefusedNavigation(url, response, page.url());
      if (refusedAt) {
        consoleLogger.warn(`Refusing sitemap probe ${parsedUrl}: reached internal address ${refusedAt}`);
        return false;
      }
      return response.ok();
    } catch (e) {
      consoleLogger.error(e);
      return false;
    }
  };

  // Discover sitemaps from robots.txt first (supports multiple Sitemap: directives)
  let sitemapUrls: string[] = scanDiscovery?.intelligentCrawl?.sitemapUrls ?? [];

  if (!scanDiscovery?.intelligentCrawl) {
    try {
      sitemapUrls = await getSitemapsFromRobotsTxt(url, browser, userDataDirectory, extraHTTPHeaders);
      if (sitemapUrls.length > 0) {
        consoleLogger.info(`Found ${sitemapUrls.length} sitemap(s) in robots.txt: ${sitemapUrls.join(', ')}`);
        sitemapExist = true;
      }
    } catch (error) {
      consoleLogger.error(error);
    }

    // Fall back to hardcoded path probing if robots.txt had no sitemaps.
    if (!sitemapExist) {
      try {
        sitemapUrl = await findSitemap(url, userDataDirectory, extraHTTPHeaders);
        if (sitemapExist) sitemapUrls = [sitemapUrl];
      } catch (error) {
        consoleLogger.error(error);
      }
    }
  }

  const sharedScannedSitemaps = new Set<string>();
  if (checkpointProgressTracker && scanDiscovery) {
    const discoveryQueue = scanDiscovery.discoveryQueue;

    if (!discoveryQueue) {
      throw new Error('Intelligent checkpoints require separate sitemap and discovery queues.');
    }

    // Resolve every sitemap before the first checkpoint so later attempts reuse
    // the original work list, including sources not reached before interruption.
    if (!scanDiscovery.intelligentCrawl) {
      for (const source of sitemapUrls) {
        const requests = await getLinksFromSitemap(
          source,
          maxRequestsPerCrawl,
          browser,
          userDataDirectory,
          url,
          true,
          extraHTTPHeaders,
          strategy,
          url,
          robotsUrl => recordUserExcluded(urlsCrawled, robotsUrl, 4, robotsUrl, checkpointProgressTracker),
          sharedScannedSitemaps,
        );

        for (const request of requests) {
          if (isExcludedByOperator(request.url, blacklistedPatterns)) {
            recordUserExcluded(urlsCrawled, request.url, 0, request.url, checkpointProgressTracker);
            continue;
          }
          const added = await scanDiscovery.queue.addRequest(request);

          if (!added.wasAlreadyPresent) {
            checkpointProgressTracker.discover(request.url);
          }
        }
      }

      scanDiscovery.sitemapFetchSummary = sitemapExist
        ? structuredClone(constants.sitemapFetchedLinks ?? { totalLinksFetchedFromSitemaps: 0, fetchedSitemaps: [] })
        : undefined;

      scanDiscovery.intelligentCrawl = {
        phase: sitemapExist ? 'sitemap' : 'domain',
        sitemapUrls
      };
    }

    const state = scanDiscovery.intelligentCrawl;
    constants.sitemapFetchedLinks = scanDiscovery.sitemapFetchSummary ?? null;

    // Restore reopens eligible sitemap failures even if the last published phase
    // was domain. Always give that queue the first attempt in each invocation.
    const initialSitemapState = await scanDiscovery.queue.getInfo();
    state.phase = (initialSitemapState?.pendingRequestCount ?? 0) > 0 ? 'sitemap' : 'domain';

    if (!state.sitemapUrls.length) {
      const added = await discoveryQueue.addRequest({ url, label: url });

      if (!added.wasAlreadyPresent) {
        checkpointProgressTracker.discover(url);
      }
    }

    if (scanCheckpoint) {
      await scanCheckpoint.initialize();
    } else {
      await scanDiscovery.saveState();
    }

    const sitemapPageUrls = new Set(
      (
        JSON.parse(await fs.promises.readFile(scanDiscovery.statePath, 'utf8')) as DiscoveryQueueSnapshot
      ).queues[0].requests.map(item => normUrl(item.request.url))
    );

    const remainingDuration = () => scanDuration > 0
      ? Math.max(0, scanDuration - (Date.now() - startTime) / 1000) : 0;

    const hasTime = () => scanDuration === 0 || remainingDuration() > 0;

    const common = {
      url,
      randomToken,
      host,
      viewportSettings,
      maxRequestsPerCrawl,
      browser,
      userDataDirectory,
      strategy,
      specifiedMaxConcurrency,
      fileTypes,
      blacklistedPatterns,
      includeScreenshots,
      extraHTTPHeaders,
      ruleset,
      fromCrawlIntelligentSitemap,
      datasetFromIntelligent: dataset,
      urlsCrawledFromIntelligent: urlsCrawled,
      checkpointProgressTracker,
      scanDiscovery,
      scanCheckpoint,
    };

    let didCrawlPhasesComplete = false;
    try {
      let sitemapStopReason: SitemapCrawlStopReason = SitemapCrawlStopReasons.Completed;
      if (state.phase === 'sitemap' && hasTime() && !isShutdownRequested()) {
        consoleLogger.info('Continuing intelligent scan from its retained sitemap queue.');

        const result = await crawlSitemap(
          {
            ...common,
            sitemapUrl: state.sitemapUrls[0],
            userUrl: url,
            userUrlInputFromIntelligent: url,
            scanDuration: remainingDuration(),
            discoveredPageRequestQueue: discoveryQueue,
            sitemapPageUrls
          }
        );
        durationExceeded ||= Boolean(result?.durationExceeded);
        sitemapStopReason = result?.stopReason ?? SitemapCrawlStopReasons.Completed;
      }

      const sitemapState = await scanDiscovery.queue.getInfo();
      const sitemapExhausted = (sitemapState?.pendingRequestCount ?? 0) === 0;
      const didSitemapStopForFailuresOrIdleTimeout =
        sitemapStopReason === SitemapCrawlStopReasons.FailureThreshold ||
        sitemapStopReason === SitemapCrawlStopReasons.IdleTimeout;
      const canContinueWithDomainDiscovery = didSitemapStopForFailuresOrIdleTimeout ||
        (sitemapExhausted && sitemapStopReason === SitemapCrawlStopReasons.Completed);
      const remainingDomainDuration = remainingDuration();
      const hasDomainTimeRemaining = scanDuration === 0 || remainingDomainDuration > 0;

      if (
        canContinueWithDomainDiscovery &&
        urlsCrawled.scanned.length < maxRequestsPerCrawl &&
        hasDomainTimeRemaining &&
        !durationExceeded &&
        !isShutdownRequested()
      ) {
        state.phase = 'domain';
        consoleLogger.info(
          `Continuing intelligent scan with domain discovery: sitemapStopReason=${sitemapStopReason}, ` +
          `pendingSitemapRequests=${sitemapState?.pendingRequestCount ?? 0}.`,
        );
        const result = await crawlDomain(
          {
            ...common,
            followRobots,
            safeMode,
            requestQueueOverride: discoveryQueue,
            shouldAddStartingUrlToQueue: !sitemapPageUrls.has(normUrl(url)),
            sitemapPageUrls,
            scanDuration: remainingDomainDuration
          }
        );
        durationExceeded ||= Boolean(result.durationExceeded);
      }
      durationExceeded ||= !hasTime();
      didCrawlPhasesComplete = true;
    } finally {
      // A throwing phase may still have active handlers. Keep the last published
      // checkpoint and original error instead of trying another capture here.
      if (didCrawlPhasesComplete) {
        if (scanCheckpoint) {
          await scanCheckpoint.finish();
        } else {
          await scanDiscovery.saveState();
        }
      }
    }

    guiInfoLog(guiInfoStatusTypes.COMPLETED, {});
    return { urlsCrawled, durationExceeded };
  }

  if (!sitemapExist) {
    consoleLogger.info('Unable to find sitemap. Commencing website crawl instead.');
    return await crawlDomain({
      url,
      randomToken,
      host,
      viewportSettings,
      maxRequestsPerCrawl,
      browser,
      userDataDirectory,
      strategy,
      specifiedMaxConcurrency,
      fileTypes,
      blacklistedPatterns,
      includeScreenshots,
      followRobots,
      extraHTTPHeaders,
      safeMode,
      scanDuration,
    });
  }

  // Process all discovered sitemaps sequentially, sharing dataset, urlsCrawled,
  // and a single request queue. The shared queue gives us Crawlee's built-in
  // uniqueKey dedup across phases for free — a URL enqueued in phase 1 won't be
  // re-enqueued in phase 2.
  for (let i = 0; i < sitemapUrls.length; i += 1) {
    const currentSitemapUrl = sitemapUrls[i];
    if (urlsCrawled.scanned.length >= maxRequestsPerCrawl) break;

    const elapsed = Date.now() - startTime;
    const remainingDuration = scanDuration > 0 ? Math.max(scanDuration - elapsed / 1000, 0) : scanDuration;
    if (scanDuration > 0 && remainingDuration <= 0) {
      durationExceeded = true;
      break;
    }

    consoleLogger.info(`Processing sitemap: ${currentSitemapUrl}`);
    urlsCrawledFinal = await crawlSitemap({
      sitemapUrl: currentSitemapUrl,
      randomToken,
      host,
      viewportSettings,
      maxRequestsPerCrawl,
      browser,
      userDataDirectory,
      specifiedMaxConcurrency,
      fileTypes,
      blacklistedPatterns,
      includeScreenshots,
      extraHTTPHeaders,
      strategy,
      userUrl: url,
      fromCrawlIntelligentSitemap,
      userUrlInputFromIntelligent: url,
      datasetFromIntelligent: dataset,
      urlsCrawledFromIntelligent: urlsCrawled,
      crawledFromLocalFile: false,
      scanDuration: scanDuration > 0 ? remainingDuration : 0,
      ruleset,
      scannedSitemapsFromIntelligent: sharedScannedSitemaps,
    });
  }

  const elapsed = Date.now() - startTime;
  const remainingScanDuration = scanDuration > 0 ? Math.max(scanDuration - elapsed / 1000, 0) : 0;
  const hasDurationRemaining = scanDuration === 0 || remainingScanDuration > 0;

  if (urlsCrawled.scanned.length < maxRequestsPerCrawl && hasDurationRemaining) {
    consoleLogger.info(
      `Continuing crawl from root website.${scanDuration > 0 ? ` Remaining scan time: ${remainingScanDuration.toFixed(1)}s` : ''}`,
    );
    urlsCrawledFinal = await crawlDomain({
      url,
      randomToken,
      host,
      viewportSettings,
      maxRequestsPerCrawl,
      browser,
      userDataDirectory,
      strategy,
      specifiedMaxConcurrency,
      fileTypes,
      blacklistedPatterns,
      includeScreenshots,
      followRobots,
      extraHTTPHeaders,
      safeMode,
      fromCrawlIntelligentSitemap,
      datasetFromIntelligent: dataset,
      urlsCrawledFromIntelligent: urlsCrawled,
      scanDuration: remainingScanDuration,
      ruleset,
    });
  } else if (!hasDurationRemaining) {
    consoleLogger.info(
      `Crawl duration exceeded before more pages could be found (limit: ${scanDuration}s).`,
    );
    durationExceeded = true;
  }

  guiInfoLog(guiInfoStatusTypes.COMPLETED, {});
  return { urlsCrawled, durationExceeded };
};

export default crawlIntelligentSitemap;
