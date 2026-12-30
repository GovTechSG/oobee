import crawlee, { EnqueueStrategy, LaunchContext, Request, RequestList, Dataset } from 'crawlee';
import fs from 'fs';
import type { Response } from 'playwright';
import { CrawlRateController, type PageSaveOutcome, startConcurrencyEnforcer } from './crawlRateController.js';
import {
  createCrawleeSubFolders,
  getPreLaunchHook,
  getPostPageCloseHook,
  preNavigationHooks,
  runAxeScript,
  isUrlPdf,
  splitAuthHeaders,
  addAuthRouteHandler,
  addScopedHeaderRoute,
  hasCredentialHeaders,
  recordUserExcluded,
  getOperatorHeaderScope,
} from './commonCrawlerFunc.js';

import constants, {
  STATUS_CODE_METADATA,
  guiInfoStatusTypes,
  UrlsCrawled,
  blackListedFileExtensions,
  disallowedListOfPatterns,
  disallowedSelectorPatterns,
  FileTypes,
  RuleFlags,
} from '../constants/constants.js';
import {
  getLinksFromSitemap,
  getEgressLaunchOptions,
  isDisallowedInRobotsTxt,
  waitForPageLoaded,
  isFilePath,
  isEntryInternal,
  isLinkLocalOrMetadataUrl,
  makeHostKindCache,
  isRefusedHostKind,
  classifyUrlHost,
  classifyServerAddress,
  getDirectServerAddr,
  getResponseHopUrls,
  clonedProfileHasCookies,
} from '../constants/common.js';
import {
  areLinksEqual,
  isFollowStrategy,
  isWhitelistedContentType,
  normUrl,
  register,
} from '../utils.js';
import {
  handlePdfDownload,
  runPdfScan,
  waitForPdfDownloads,
  mapPdfScanResults,
  doPdfScreenshots,
} from './pdfScanFunc.js';
import { consoleLogger, guiInfoLog } from '../logs.js';
import { ViewportSettingsClass } from '../combine.js';
import { capturePageData } from './pageCapture.js';
import { addUrlGuardScript } from './guards/urlGuard.js';
import { registerCrawler, unregisterCrawler, isShutdownRequested } from '../shutdownController.js';
import type { CheckpointScanPageProgressTracker } from '../resume/checkpointScanPageProgressTracker.js';
import type { ScanDiscoveryQueue } from '../resume/pageDiscovery/scanDiscoveryQueue.js';
import type { ScanCheckpointCoordinator } from '../resume/scanCheckpointCoordinator.js';

export const SitemapCrawlStopReasons = {
  Completed: 'completed',
  FailureThreshold: 'failure-threshold',
  IdleTimeout: 'idle-timeout',
  PageLimit: 'page-limit',
  DurationLimit: 'duration-limit',
  Shutdown: 'shutdown',
  CheckpointFailure: 'checkpoint-failure',
} as const;

export type SitemapCrawlStopReason =
  (typeof SitemapCrawlStopReasons)[keyof typeof SitemapCrawlStopReasons];

export type SitemapCrawlResult = {
  urlsCrawled: UrlsCrawled;
  durationExceeded: boolean;
  stopReason: SitemapCrawlStopReason;
};

// Operator exclusion patterns apply to every sitemap-listed and enqueued URL,
// not only redirected pages, matching crawlDomain's isBlacklisted
// (01a25de4-asgard-0004).
export const isExcludedByOperator = (target: string, blacklistedPatterns: string[]): boolean => {
  if (!blacklistedPatterns || blacklistedPatterns.length === 0) return false;
  try {
    const { hostname } = new URL(target);
    return blacklistedPatterns.some(
      pattern => new RegExp(pattern).test(hostname) || new RegExp(pattern).test(target),
    );
  } catch {
    return false;
  }
};

const crawlSitemap = async ({
  sitemapUrl,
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
  strategy = EnqueueStrategy.SameDomain,
  // Follow the crawl strategy unless a caller supplies a redirect override.
  redirectStrategy = strategy,
  userUrl = '',
  scanDuration = 0,
  fromCrawlIntelligentSitemap = false,
  userUrlInputFromIntelligent = '',
  datasetFromIntelligent,
  urlsCrawledFromIntelligent,
  crawledFromLocalFile = false,
  ruleset = [],
  requestQueueName,
  discoveredPageRequestQueue,
  sitemapPageUrls,
  checkpointProgressTracker,
  scanDiscovery,
  scanCheckpoint,
  scannedSitemapsFromIntelligent,
}: {
  sitemapUrl: string;
  randomToken: string;
  host: string;
  viewportSettings: ViewportSettingsClass;
  maxRequestsPerCrawl: number;
  browser: string;
  userDataDirectory: string;
  specifiedMaxConcurrency: number;
  fileTypes: FileTypes;
  blacklistedPatterns: string[];
  includeScreenshots: boolean;
  extraHTTPHeaders: Record<string, string>;
  strategy?: EnqueueStrategy;
  redirectStrategy?: EnqueueStrategy;
  userUrl?: string;
  scanDuration?: number;
  fromCrawlIntelligentSitemap?: boolean;
  userUrlInputFromIntelligent?: string;
  datasetFromIntelligent?: Dataset;
  urlsCrawledFromIntelligent?: UrlsCrawled;
  crawledFromLocalFile?: boolean;
  ruleset?: RuleFlags[];
  requestQueueName?: string;
  scannedSitemapsFromIntelligent?: Set<string>;
  discoveredPageRequestQueue?: crawlee.RequestQueue;
  sitemapPageUrls?: Set<string>;
  checkpointProgressTracker?: CheckpointScanPageProgressTracker;
  scanDiscovery?: ScanDiscoveryQueue;
  scanCheckpoint?: ScanCheckpointCoordinator;
}): Promise<SitemapCrawlResult | undefined> => {
  const crawlStartTime = Date.now();
  let dataset: crawlee.Dataset;
  let urlsCrawled: UrlsCrawled;
  let durationExceeded = false;
  let isAbortingScan = false;
  let stopReason: SitemapCrawlStopReason = SitemapCrawlStopReasons.Completed;
  let lastSuccessTime = Date.now();
  // Default 0 = disabled (no idle-timeout abort). Any positive value enables
  // aborting after that many minutes without a successful scan.
  const maxIdleMinutes = Number(process.env.OOBEE_MAX_IDLE_MINUTES) || 0;
  const maxIdleMs = maxIdleMinutes > 0 ? maxIdleMinutes * 60 * 1000 : 0;
  const initialNoSuccessFailureAbortThreshold = Math.max(5, Math.min(maxRequestsPerCrawl, 25));

  if (fromCrawlIntelligentSitemap) {
    if (!datasetFromIntelligent || !urlsCrawledFromIntelligent) {
      throw new Error('Intelligent sitemap scans require a shared dataset and crawl results.');
    }

    dataset = datasetFromIntelligent;
    urlsCrawled = urlsCrawledFromIntelligent;
  } else {
    ({ dataset } = await createCrawleeSubFolders(
      randomToken,
      requestQueueName,
      scanDiscovery?.queue,
    ));
    urlsCrawled = { ...constants.urlsCrawledObj };
  }

  // Visiting already scanned pages just to find links does not count as a new checkpoint outcome.
  const retainedSuccessfulUrls = new Set<string>();

  if (checkpointProgressTracker) {
    for (const saved of checkpointProgressTracker
      .getPages()
      .filter(page => page.status === 'scanned')) {
      const findings = await checkpointProgressTracker.readFindings(saved);

      urlsCrawled.scanned.push({
        url: saved.url,
        actualUrl: saved.actual_url || saved.url,
        pageTitle: findings.pageTitle,
      });

      retainedSuccessfulUrls.add(saved.url);
    }
  }

  if (retainedSuccessfulUrls.size > 0) {
    consoleLogger.info(
      `Retained accessibility findings available: crawler=crawlSitemap, scannedPages=${retainedSuccessfulUrls.size}, ` +
        `remainingPageAllowance=${Math.max(0, maxRequestsPerCrawl - urlsCrawled.scanned.length)}; saved evaluations will be reused.`,
    );
  }

  const remainingBudget =
    fromCrawlIntelligentSitemap || checkpointProgressTracker
      ? Math.max(0, maxRequestsPerCrawl - urlsCrawled.scanned.length)
      : maxRequestsPerCrawl;

  const requestedMaxConcurrency = specifiedMaxConcurrency || constants.maxConcurrency;
  const rateController = new CrawlRateController(
    remainingBudget,
    scanCheckpoint?.limitConcurrencyToCheckpointInterval(requestedMaxConcurrency) ??
      requestedMaxConcurrency,
  );

  if (!crawledFromLocalFile && isFilePath(sitemapUrl)) {
    console.log('Local file crawling not supported for sitemap. Please provide a valid URL.');
    return;
  }

  // A restored queue is the retained work list. Do not add URLs from a newer sitemap.
  const linksFromSitemap = scanDiscovery?.sitemapFetchSummary
    ? []
    : await getLinksFromSitemap(
        sitemapUrl,
        maxRequestsPerCrawl,
        browser,
        userDataDirectory,
        userUrlInputFromIntelligent,
        fromCrawlIntelligentSitemap,
        extraHTTPHeaders,
        strategy,
        userUrl || sitemapUrl,
        robotsUrl =>
          recordUserExcluded(urlsCrawled, robotsUrl, 4, robotsUrl, checkpointProgressTracker),
        scannedSitemapsFromIntelligent,
      );

  if (scanDiscovery) {
    scanDiscovery.sitemapFetchSummary ??= structuredClone(
      constants.sitemapFetchedLinks ?? {
        totalLinksFetchedFromSitemaps: 0,
        fetchedSitemaps: [],
      },
    );
    constants.sitemapFetchedLinks = scanDiscovery.sitemapFetchSummary;
  }

  sitemapUrl = encodeURI(sitemapUrl);

  const pdfDownloads: Promise<void>[] = [];
  const uuidToPdfMapping: Record<string, string> = {};
  const isScanHtml = [FileTypes.All, FileTypes.HtmlOnly].includes(fileTypes as FileTypes);
  const isScanPdfs = [FileTypes.All, FileTypes.PdfOnly].includes(fileTypes as FileTypes);
  // Intelligent scans process multiple sitemaps sequentially. The shared request
  // queue deduplicates enqueueLinks discoveries, but each phase builds its own
  // RequestList from the sitemap XML — RequestList entries bypass queue dedup.
  // Track previously scanned URLs so we can filter the RequestList upfront and
  // short-circuit the handler for any that slip through.
  const scannedUrlSet =
    fromCrawlIntelligentSitemap || checkpointProgressTracker
      ? new Set<string>(urlsCrawled.scanned.map(item => normUrl(item.url)))
      : null;
  const { playwrightDeviceDetailsObject } = viewportSettings;
  const { maxConcurrency } = constants;
  // Bind Basic-auth credentials to the entry URL's origin so Playwright
  // won't auto-attach them after a cross-origin redirect (credential leak).
  // A local sitemap file has no origin, so the operator's credentials are
  // bound to the first http(s) page the local file itself lists. Entries that
  // came from remotely fetched child sitemaps are never used, because that
  // content is attacker-influenced (01a262fb-asgard-0001). None are sent if
  // there is no such page.
  const credentialEntryUrl = [
    userUrl,
    sitemapUrl,
    ...linksFromSitemap.filter(r => !r.userData?.fromRemoteSitemap).map(r => r.url),
  ].find(u => u && /^https?:\/\//i.test(u));
  const { authHeader, nonAuthHeaders, httpCredentials } = splitAuthHeaders(
    extraHTTPHeaders,
    credentialEntryUrl,
  );
  const attachOperatorHeaders = Boolean(credentialEntryUrl);
  if (!attachOperatorHeaders && Object.keys(extraHTTPHeaders || {}).length > 0) {
    consoleLogger.warn(
      '[crawlSitemap] Authorization and scoped operator headers not sent: the sitemap lists no http(s) page to bind them to',
    );
  } else if (
    credentialEntryUrl !== (userUrl || sitemapUrl) &&
    Object.keys(extraHTTPHeaders || {}).length > 0
  ) {
    consoleLogger.info(
      `[crawlSitemap] Operator headers bound to ${new URL(credentialEntryUrl).origin}`,
    );
  }

  // asgard-0004: operator headers (Cookie, X-Api-Key, WAF bypass tokens, ...)
  // are scoped to the entry URL's registrable domain by default, so a sitemap
  // entry or third-party subresource on another site never receives them.
  // Site rather than origin is the default because these headers commonly
  // authenticate same-site subdomains too (static./cdn./api.) — stripping
  // them there could change what renders, which would invalidate the scan.
  // OOBEE_SCOPE_HEADERS_TO_ORIGIN=1 tightens to exact origin;
  // OOBEE_UNSCOPED_OPERATOR_HEADERS=1 restores the legacy send-everywhere
  // behaviour for setups that genuinely need it.
  const headerScope = getOperatorHeaderScope();
  const scopeHeaders = headerScope !== 'all';
  const headerScopedContexts = new WeakSet<object>();
  // preNavigationHooks applies its headers page-wide via setExtraHTTPHeaders,
  // which would re-leak them to every subresource, so when scoping it gets
  // none and the route handlers below attach them per request.
  const navHeaders = scopeHeaders ? {} : extraHTTPHeaders;

  // Never send caller-supplied credentials to a server whose certificate
  // couldn't be validated (asgard-0006). Matches the runCustom /
  // launchPersistentSafeContext safe pattern: hold TLS validation ON whenever
  // credentials are attached, and require an explicit opt-in env var for
  // credential-less scans that legitimately need to reach hosts with broken
  // certs.
  // asgard-0008: Cookie / API-key style headers count as credentials too.
  // A cloned profile with copied cookies counts too (01a263a3-asgard-0002).
  const hasCredentials =
    !!httpCredentials ||
    hasCredentialHeaders(extraHTTPHeaders) ||
    clonedProfileHasCookies(userDataDirectory);
  const allowInsecureTls =
    !hasCredentials &&
    ['1', 'true', 'yes'].includes(String(process.env.OOBEE_ALLOW_INSECURE_TLS || '').toLowerCase());
  if (hasCredentials) {
    consoleLogger.info(
      '[crawlSitemap] Credentials detected — enforcing TLS certificate validation for this scan',
    );
  }

  // Filter out URLs already scanned in previous phases to avoid navigating to
  // them at all (the handler-level check is a safety net, not the primary gate).
  const notScannedSources = scannedUrlSet
    ? linksFromSitemap.filter(req => !scannedUrlSet.has(normUrl(req.url)))
    : linksFromSitemap;

  const filteredSources = notScannedSources.filter(req => {
    if (isExcludedByOperator(req.url, blacklistedPatterns)) {
      recordUserExcluded(urlsCrawled, req.url, 0, req.url, checkpointProgressTracker);
      return false;
    }
    return true;
  });

  if (scannedUrlSet && notScannedSources.length < linksFromSitemap.length) {
    consoleLogger.info(
      `Skipped ${linksFromSitemap.length - notScannedSources.length} URLs already scanned in previous phases`,
    );
  }

  const requestList = scanDiscovery
    ? undefined
    : await RequestList.open({
        sources: filteredSources,
      });

  // Ordinary scans pair RequestList with a queue for retries, PDF downloads and
  // intelligent discovery. Tracked scans use only the retained queue.
  const { requestQueue } = await createCrawleeSubFolders(
    randomToken,
    requestQueueName,
    scanDiscovery?.queue,
  );

  if (scanDiscovery) {
    for (const source of filteredSources) {
      const added = await requestQueue.addRequest(source);

      if (!added.wasAlreadyPresent) {
        checkpointProgressTracker?.discover(source.url);
      }
    }

    await scanCheckpoint?.initialize();

    if (!scanCheckpoint) {
      await scanDiscovery.saveState();
    }
  }

  const navigationResponses = new WeakMap<Request, { response?: Response; stop: () => void }>();
  const checkpointedAttempts = new WeakMap<Request, number>();

  const recordCheckpointOutcome = (request: Request) => {
    if (
      !scanCheckpoint ||
      retainedSuccessfulUrls.has(request.url) ||
      checkpointedAttempts.get(request) === request.retryCount
    ) {
      return;
    }

    const progress = checkpointProgressTracker?.getPage(request.url);

    if (!progress || progress.status === 'pending' || progress.status === 'in_progress') {
      return;
    }

    checkpointedAttempts.set(request, request.retryCount);
    scanCheckpoint.recordOutcome(
      crawler.autoscaledPool,
      () => !isAbortingScan && !isShutdownRequested(),
    );
  };

  // asgard-0004: PDF downloads may reach internal addresses only when the
  // operator's own entry URL is internal (localhost / intranet scans).
  const entryIsInternal = await isEntryInternal(userUrl || sitemapUrl);

  // asgard-0004 (2026-10-09 scan): sitemap <loc> entries are scanned content,
  // so they can point anywhere. Same policy as crawlDomain's navigation guard:
  //  - link-local / cloud-metadata: always refused;
  //  - loopback / private: refused unless the operator's entry is internal.
  // Non-http(s) entries (local-file sitemaps) are not network egress.
  // One DNS lookup per host per page: the before-load check and the after-load
  // hop checks of the same request share a cache (WeakMap on the Request, so
  // it is never reused across pages and can't go stale or leak).
  const pageHostKinds = new WeakMap<object, ReturnType<typeof makeHostKindCache>>();
  const hostKindsFor = (req: object) => {
    let c = pageHostKinds.get(req);
    if (!c) {
      c = makeHostKindCache();
      pageHostKinds.set(req, c);
    }
    return c;
  };
  const isRefusedEgressUrl = async (target: string, req: object): Promise<boolean> =>
    isRefusedHostKind(await hostKindsFor(req)(target), entryIsInternal);
  // Fresh lookup, for checks after load: reusing the pre-navigation verdict
  // would let a host that rebound to an internal address pass.
  const isRefusedEgressUrlNow = async (target: string): Promise<boolean> =>
    isRefusedHostKind(await classifyUrlHost(target), entryIsInternal);
  const routeSetupByContext = new WeakMap<object, Promise<void>>();
  const recordRefusedEgress = (request: Request, statusCode?: number) => {
    const requestUrl = request.url;
    guiInfoLog(guiInfoStatusTypes.SKIPPED, {
      numScanned: urlsCrawled.scanned.length,
      urlScanned: requestUrl,
      statusCode,
      message: 'Navigation to an internal/metadata address refused',
    });
    urlsCrawled.userExcluded.push({
      url: requestUrl,
      pageTitle: requestUrl,
      actualUrl: requestUrl,
      metadata: STATUS_CODE_METADATA[0],
      httpStatusCode: 0,
    });
    checkpointProgressTracker?.recordExclusion(
      requestUrl,
      statusCode ?? 0,
      'Navigation to an internal/metadata address refused',
      requestUrl,
    );
    recordCheckpointOutcome(request);
  };

  // Shared with handlePdfDownload so PDFs stream through the same client the crawler uses.
  const httpClient = new crawlee.GotScrapingHttpClient();

  const crawler = register(
    new crawlee.PlaywrightCrawler({
      httpClient,
      launchContext: {
        launcher: constants.launcher,
        launchOptions: await getEgressLaunchOptions(browser, entryIsInternal),
      },
      retryOnBlocked: false,
      // Crawlee's session pool treats 401/403/429 as "blocked" by default: it
      // throws before the requestHandler runs and retires the session, which
      // retires the whole browser. Combined with maxRequestRetries and the
      // ratelimit_ re-enqueue below, every blocked URL cost ~8 navigations and
      // ~8 Chrome relaunches — hours on a 2 vCPU container when a WAF blocks
      // most of a large sitemap. Let these statuses reach the requestHandler,
      // which records them and retries once via the ratelimit_ re-enqueue.
      sessionPoolOptions: { blockedStatusCodes: [] },
      browserPoolOptions: {
        useFingerprints: false,
        retireBrowserAfterPageCount: 500,
        closeInactiveBrowserAfterSecs: 30,
        preLaunchHooks: [
          getPreLaunchHook(userDataDirectory),
          async (_pageId, launchContext) => {
            launchContext.launchOptions = {
              ...launchContext.launchOptions,
              ignoreHTTPSErrors: allowInsecureTls,
              ...playwrightDeviceDetailsObject,
              ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
              ...(process.env.OOBEE_DISABLE_BROWSER_DOWNLOAD && { acceptDownloads: false }),
              ...(!scopeHeaders && nonAuthHeaders && { extraHTTPHeaders: nonAuthHeaders }),
              ...(httpCredentials && { httpCredentials }),
            };
          },
        ],
        postPageCloseHooks: [getPostPageCloseHook(userDataDirectory)],
      },
      requestList,
      requestQueue,
      maxRequestRetries: 3,
      postNavigationHooks: [
        async context => {
          const navigationResponseCapture = navigationResponses.get(context.request);

          if (!context.response && navigationResponseCapture?.response) {
            context.response = navigationResponseCapture.response;
          }

          navigationResponseCapture?.stop();

          if (checkpointProgressTracker && !context.response && !context.request.skipNavigation) {
            context.request.noRetry = true;
            throw new Error(`Missing HTTP navigation response for ${context.request.url}`);
          }
        },
        async ({ page, response }) => {
          // Blocked responses are recorded/retried without being scanned, so
          // there's nothing to wait for. Without this, every 403/429 paid the
          // full observer cap — serialised once the rate controller has
          // dropped concurrency to 1, that's 5s × every blocked URL × 2.
          const status = response?.status();
          if (status === 403 || status === 429) return;
          try {
            // Wait for a quiet period in the DOM, but with safeguards
            await page.evaluate(() => {
              return new Promise(resolve => {
                let timeout: ReturnType<typeof setTimeout>;
                let hardCap: ReturnType<typeof setTimeout>;
                let mutationCount = 0;
                const MAX_MUTATIONS = 500; // stop if things never quiet down
                const OBSERVER_TIMEOUT = 5000; // hard cap on total wait
                const QUIET_MS = 1000;

                const finish = (reason: string) => {
                  clearTimeout(timeout);
                  clearTimeout(hardCap);
                  observer.disconnect();
                  resolve(reason);
                };

                const observer = new MutationObserver(() => {
                  clearTimeout(timeout);

                  mutationCount++;
                  if (mutationCount > MAX_MUTATIONS) {
                    finish('Too many mutations, exiting.');
                    return;
                  }

                  // restart quiet‑period timer
                  timeout = setTimeout(() => finish('DOM stabilized.'), QUIET_MS);
                });

                // Initial quiet window: a page that never mutates is already
                // stable. This previously used OBSERVER_TIMEOUT, so every
                // static page (incl. WAF block pages) waited the full 5s.
                timeout = setTimeout(() => finish('No mutations, DOM stable.'), QUIET_MS);
                // Overall cap in case the page never settles. Separate timer:
                // the old code reused `timeout`, so the first mutation cleared
                // the cap and a steady trickle of mutations could extend the
                // wait indefinitely (bounded only by MAX_MUTATIONS).
                hardCap = setTimeout(() => finish('Observer timeout reached.'), OBSERVER_TIMEOUT);

                const root = document.documentElement || document.body || document;
                if (!root || typeof observer.observe !== 'function') {
                  resolve('No root node to observe.');
                } else {
                  observer.observe(root, { childList: true, subtree: true });
                }
              });
            });
          } catch (err) {
            // Handle page navigation errors gracefully
            if (err instanceof Error && err.message.includes('was destroyed')) {
              return; // Page navigated or closed, no need to handle
            }
            throw err; // Rethrow unknown errors
          }
        },
      ],
      preNavigationHooks: [
        async ({ page, request }) => {
          if (!checkpointProgressTracker) {
            return;
          }

          checkpointProgressTracker.beginAttempt(request.url);
          navigationResponses.get(request)?.stop();

          const capture = (response: Response) => {
            if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
              const navigationResponseCapture = navigationResponses.get(request);

              if (navigationResponseCapture) {
                navigationResponseCapture.response = response;
              }
            }
          };

          const stop = () => {
            page.off('response', capture);
            page.off('close', stop);
            navigationResponses.delete(request);
          };

          navigationResponses.set(request, { stop });
          page.on('response', capture);
          page.once('close', stop);
        },
        ...preNavigationHooks(navHeaders),
        // Renderer crashes are almost always OOM; let the controller shed load.
        async ({ page, request }) => {
          page.once('crash', () =>
            rateController.onRendererCrash(crawler.autoscaledPool, request.url),
          );
        },
        // asgard-0004: attach non-Authorization operator headers per request,
        // only when the request is within headerScope.
        // Authorization: exact entry origin only (01a23ead-asgard-0001).
        async ({ page }) => {
          if (!attachOperatorHeaders || (!authHeader && !(scopeHeaders && nonAuthHeaders))) return;
          const ctx = page.context();
          if (headerScopedContexts.has(ctx)) return;
          headerScopedContexts.add(ctx);
          await addAuthRouteHandler(ctx, credentialEntryUrl, authHeader);
          if (!scopeHeaders || !nonAuthHeaders) return;
          await addScopedHeaderRoute(ctx, credentialEntryUrl, nonAuthHeaders, headerScope);
        },
        // Page-initiated navigations (location =, forms, iframes) never pass
        // the pre-nav check below, so apply the egress policy where the
        // browser requests them.
        async ({ page }) => {
          const ctx = page.context();
          let routeReady = routeSetupByContext.get(ctx);
          // Shared guard (01a25b21-asgard-0002): same egress policy as the other
          // crawlers, and in PAC mode it also follows and checks redirect hops of
          // sub-resources and frames. No fallbackUrl: the sitemap URL is not a page
          // to restore, so a refused landing goes to about:blank.
          if (!routeReady) {
            routeReady = addUrlGuardScript(ctx, { refuseNavigation: isRefusedEgressUrlNow });
            routeSetupByContext.set(ctx, routeReady);
          }
          await routeReady;
        },
        async ({ request, page }, gotoOptions) => {
          if (await isRefusedEgressUrl(request.url, request)) {
            consoleLogger.warn(`Refusing to navigate to internal/metadata address: ${request.url}`);
            request.skipNavigation = true;
            request.userData.isRefusedEgress = true;
            return;
          }
          if (!crawledFromLocalFile && !/^https?:/i.test(request.url)) {
            consoleLogger.warn(`Refusing non-http(s) URL from remote sitemap: ${request.url}`);
            request.skipNavigation = true;
            request.userData.isRefusedEgress = true;
            return;
          }
          const url = request.url.toLowerCase();

          const isNotSupportedDocument = disallowedListOfPatterns.some(pattern =>
            url.startsWith(pattern),
          );

          if (isNotSupportedDocument) {
            request.skipNavigation = true;
            request.userData.isNotSupportedDocument = true;
            return;
          }

          try {
            const { pathname } = new URL(url);
            const ext = pathname.split('.').pop();
            if (ext && blackListedFileExtensions.includes(ext)) {
              request.skipNavigation = true;
              request.userData.isNotSupportedDocument = true;
            }
          } catch {}
        },
      ],
      errorHandler: async ({ request, response }, error) => {
        if (checkpointProgressTracker?.failure) {
          request.noRetry = true;
          isAbortingScan = true;
          crawler.autoscaledPool?.abort();
          return;
        }

        checkpointProgressTracker?.recordFailure(
          request.url,
          response?.status() ?? 0,
          error.message,
          request.loadedUrl || request.url,
        );
        const msg = error?.message || '';
        if (msg.includes('ERR_BLOCKED_BY_CLIENT') || msg.includes('ERR_BLOCKED_BY_RESPONSE')) {
          request.noRetry = true;
        }
      },
      requestHandlerTimeoutSecs: 90,
      requestHandler: async ({ page, request, response, enqueueLinks, session }) => {
        const pageStatusCode = response?.status();
        const pageMessage = response?.statusText() || '';
        const errorsBeforeRequest = urlsCrawled.error.length;
        const exclusionsBeforeRequest = urlsCrawled.userExcluded.length;
        const invalidBeforeRequest = urlsCrawled.invalid.length;
        const redirectsBeforeRequest = urlsCrawled.notScannedRedirects.length;
        if (scanDiscovery) scanDiscovery.setPageLinkDiscoveryCompleted(request, false);
        const enqueueIntelligentLinks = async () => {
          if (!fromCrawlIntelligentSitemap) {
            return;
          }

          try {
            // Checkpoint-enabled intelligent scans keep discovered pages in a separate queue.
            // For resume restoring a shared queue could put discovered pages ahead of pending sitemap URLs.
            const targetQueue = discoveredPageRequestQueue ?? requestQueue;

            const { processedRequests } = await enqueueLinks({
              selector: `a:not(${disallowedSelectorPatterns})`,
              strategy,
              requestQueue: targetQueue,
              waitForAllRequestsToBeAdded: Boolean(checkpointProgressTracker),
              transformRequestFunction: req => {
                try {
                  req.url = req.url.replace(/(?<=&|\?)utm_.*?(&|$)/gim, '');
                } catch {}

                if (isDisallowedInRobotsTxt(req.url)) {
                  recordUserExcluded(urlsCrawled, req.url, 4, req.url, checkpointProgressTracker);
                  return false;
                }

                if (isExcludedByOperator(req.url, blacklistedPatterns)) {
                  recordUserExcluded(urlsCrawled, req.url, 0, req.url, checkpointProgressTracker);
                  return false;
                }

                // Keep sitemap URLs out of the separate discovery queue.
                if (sitemapPageUrls?.has(normUrl(req.url))) {
                  return false;
                }

                if (scannedUrlSet?.has(normUrl(req.url))) {
                  return false;
                }

                if (isUrlPdf(req.url)) {
                  req.skipNavigation = true;
                }

                req.label = req.url;
                return req;
              },
            });

            if (checkpointProgressTracker) {
              for (const accepted of processedRequests) {
                if (accepted.wasAlreadyPresent) {
                  continue;
                }

                const queued = await targetQueue.getRequest(accepted.requestId);

                if (queued) {
                  checkpointProgressTracker.discover(queued.url);
                }
              }
            }

            scanDiscovery?.setPageLinkDiscoveryCompleted(request, true);
          } catch (error) {
            // Keep unfinished discovery retryable, but never swallow a storage failure.
            if (checkpointProgressTracker?.failure) {
              throw error;
            }
          }
        };
        // asgard-0004: refused before navigation (internal/metadata target).
        if (request.userData?.isRefusedEgress) {
          recordRefusedEgress(request, pageStatusCode);
          return;
        }

        // asgard-0004: the pre-nav check can't see 3xx targets or a DNS answer
        // that changes after our lookup. response.serverAddr() can't be used
        // here: Crawlee routes Chrome through its own local proxy, so it always
        // reports 127.0.0.1 (that refused every page). Instead re-check every
        // redirect hop and the final URL with a fresh DNS lookup, so a host
        // that has since rebound to an internal address is refused. Uses the
        // shared proxy-safe helpers: every hop is re-checked, and the
        // connected address is only trusted on a direct connection.
        if (response) {
          let refusedHop: string | null = null;
          for (const hopUrl of getResponseHopUrls(response, page.url())) {
            if (await isRefusedEgressUrlNow(hopUrl)) {
              refusedHop = hopUrl;
              break;
            }
          }
          if (!refusedHop) {
            const directIp = await getDirectServerAddr(response);
            if (directIp) {
              const kind = classifyServerAddress(directIp);
              if (kind === 'metadata' || (kind === 'internal' && !entryIsInternal))
                refusedHop = directIp;
            }
          }
          if (refusedHop) {
            consoleLogger.warn(
              `Refusing content from internal address ${refusedHop} (${request.url})`,
            );
            recordRefusedEgress(request, pageStatusCode);
            return;
          }
        }

        // Log documents that are not supported
        if (request.userData?.isNotSupportedDocument) {
          guiInfoLog(guiInfoStatusTypes.SKIPPED, {
            statusCode: pageStatusCode,
            message: pageMessage,
            numScanned: urlsCrawled.scanned.length,
            urlScanned: request.url,
          });
          urlsCrawled.userExcluded.push({
            url: request.url,
            pageTitle: request.url,
            actualUrl: request.url, // because about:blank is not useful
            metadata: STATUS_CODE_METADATA[1],
            httpStatusCode: 1,
          });
          checkpointProgressTracker?.recordExclusion(
            request.url,
            pageStatusCode ?? 0,
            STATUS_CODE_METADATA[1],
            request.url,
          );
          recordCheckpointOutcome(request);
          return;
        }

        try {
          // Blocked responses are recorded (or retried) below without being
          // scanned — don't spend the full page-stability budget on a WAF page.
          const earlyStatus = response?.status();
          if (earlyStatus !== 403 && earlyStatus !== 429) {
            const { mainThreadBusy } = await waitForPageLoaded(page);
            rateController.onPageLoad(mainThreadBusy, crawler.autoscaledPool);
          }

          // Cross-phase dedup for intelligent scans: skip URLs already scanned by a
          // previous phase or a restored checkpoint. Ordinary standalone scans
          // have scannedUrlSet === null and fall through unchanged. Placed after
          // waitForPageLoaded so every loaded page still stabilizes the browser
          // context before we return.
          if (scannedUrlSet?.has(normUrl(request.url))) {
            if (checkpointProgressTracker && pageStatusCode !== undefined && pageStatusCode < 400)
              await enqueueIntelligentLinks();
            return;
          }

          const actualUrl = page.url() || request.loadedUrl || request.url;

          if (actualUrl.startsWith('chrome-error:')) {
            guiInfoLog(guiInfoStatusTypes.SKIPPED, {
              statusCode: pageStatusCode,
              message: pageMessage,
              numScanned: urlsCrawled.scanned.length,
              urlScanned: request.url,
            });
            urlsCrawled.userExcluded.push({
              url: request.url,
              pageTitle: request.url,
              actualUrl: request.url,
              metadata: STATUS_CODE_METADATA[3],
              httpStatusCode: 3,
            });
            return;
          }

          const hasExceededDuration =
            scanDuration > 0 && Date.now() - crawlStartTime > scanDuration * 1000;

          if (hasExceededDuration) {
            consoleLogger.info(
              `Crawl duration of ${scanDuration}s exceeded. Aborting sitemap crawl.`,
            );
            durationExceeded = true;
            isAbortingScan = true;
            crawler.autoscaledPool.abort();
            return;
          }

          if (request.skipNavigation && actualUrl === 'about:blank') {
            if (isScanPdfs) {
              // PDFs spend from the same page budget as HTML pages. The slot is
              // reserved now so concurrent downloads cannot overshoot, and given back
              // if the download does not end up scanned.
              if (!rateController.claimSlot()) return;
              // pushes download promise into pdfDownloads
              const { pdfFileName, url } = handlePdfDownload(
                randomToken,
                pdfDownloads,
                request,
                httpClient,
                urlsCrawled,
                session,
                entryIsInternal,
                {
                  onScanned: () => {
                    if (rateController.isLimitReached()) {
                      isAbortingScan = true;
                      crawler.autoscaledPool?.abort();
                    }
                  },
                  onNotScanned: () => rateController.releaseSlot(),
                },
                allowInsecureTls,
              );

              uuidToPdfMapping[pdfFileName] = url;
              return;
            }

            guiInfoLog(guiInfoStatusTypes.SKIPPED, {
              statusCode: pageStatusCode,
              message: pageMessage,
              numScanned: urlsCrawled.scanned.length,
              urlScanned: request.url,
            });
            urlsCrawled.userExcluded.push({
              url: request.url,
              pageTitle: request.url,
              actualUrl: request.url, // because about:blank is not useful
              metadata: STATUS_CODE_METADATA[1],
              httpStatusCode: 1,
            });

            return;
          }

          const contentType = response?.headers?.()['content-type'] || '';
          const status = response ? response.status() : 0;

          if (status === 403 || status === 429) {
            const isRetry = request.userData?.rateLimitRetried === true;
            if (
              rateController.onFailure(status, crawler.autoscaledPool, {
                skipConcurrencyReduction: isRetry,
              })
            ) {
              consoleLogger.info(
                `Aborting crawl: consecutive HTTP failures threshold reached (site may be rate-limiting). Successfully scanned ${urlsCrawled.scanned.length} pages.`,
              );
              isAbortingScan = true;
              stopReason = SitemapCrawlStopReasons.FailureThreshold;
              crawler.autoscaledPool?.abort();
            }
            // Retry once (at the back of the queue, after concurrency has
            // dropped) before recording the URL as blocked.
            if (!isRetry && !isAbortingScan) {
              try {
                await requestQueue.addRequest({
                  url: request.url,
                  label: request.url,
                  uniqueKey: `ratelimit_${request.url}`,
                  userData: { rateLimitRetried: true },
                });
                return;
              } catch {}
            }
            guiInfoLog(guiInfoStatusTypes.SKIPPED, {
              statusCode: pageStatusCode,
              message: pageMessage,
              numScanned: urlsCrawled.scanned.length,
              urlScanned: request.url,
            });
            urlsCrawled.userExcluded.push({
              url: request.url,
              pageTitle: request.url,
              actualUrl,
              metadata: STATUS_CODE_METADATA[status] || STATUS_CODE_METADATA[599],
              httpStatusCode: status,
            });
            return;
          }

          // Transient 5xx from load balancers / origin overload often resolves
          // on a second attempt. Re-enqueue once (mirrors the 403 pattern) so
          // a single flaky response doesn't drop the URL as "invalid". We do
          // NOT call rateController.onFailure here — 5xx isn't a rate-limit
          // signal, and halving concurrency for a transient upstream error
          // would hurt throughput on the rest of the crawl.
          const isTransient5xx =
            status === 500 || status === 502 || status === 503 || status === 504;
          if (isTransient5xx && !request.userData?.serverErrorRetried) {
            try {
              await requestQueue.addRequest({
                url: request.url,
                label: request.url,
                uniqueKey: `5xx_${request.url}`,
                userData: { serverErrorRetried: true },
              });
              return;
            } catch {
              // Re-enqueue failed: fall through so the URL is recorded below.
            }
          }

          if (isScanHtml && status < 300 && isWhitelistedContentType(contentType)) {
            const isRedirected = !areLinksEqual(page.url(), request.url);
            const isLoadedUrlInCrawledUrls = urlsCrawled.scanned.some(
              item => normUrl(item.actualUrl || item.url) === normUrl(page.url()),
            );

            if (isRedirected && isLoadedUrlInCrawledUrls) {
              urlsCrawled.notScannedRedirects.push({
                fromUrl: request.url,
                toUrl: actualUrl, // i.e. actualUrl
              });
              return;
            }

            // Recheck both the queued URL and its final destination after navigation.
            if (
              isExcludedByOperator(actualUrl, blacklistedPatterns) ||
              isExcludedByOperator(request.url, blacklistedPatterns)
            ) {
              urlsCrawled.userExcluded.push({
                url: request.url,
                pageTitle: request.url,
                actualUrl,
                metadata: STATUS_CODE_METADATA[0],
                httpStatusCode: 0,
              });

              guiInfoLog(guiInfoStatusTypes.SKIPPED, {
                statusCode: pageStatusCode,
                message: pageMessage,
                numScanned: urlsCrawled.scanned.length,
                urlScanned: request.url,
              });
              return;
            }

            if (isRedirected && !isFollowStrategy(actualUrl, request.url, redirectStrategy)) {
              urlsCrawled.notScannedRedirects.push({
                fromUrl: request.url,
                toUrl: actualUrl,
              });
              urlsCrawled.userExcluded.push({
                url: request.url,
                pageTitle: request.url,
                actualUrl,
                metadata: STATUS_CODE_METADATA[0],
                httpStatusCode: 0,
              });
              guiInfoLog(guiInfoStatusTypes.SKIPPED, {
                statusCode: pageStatusCode,
                message: pageMessage,
                numScanned: urlsCrawled.scanned.length,
                urlScanned: request.url,
              });
              return;
            }

            if (isAbortingScan) return;
            // A closed page mid-request is a failure, not a skip: throw so the
            // request is retried/recorded instead of silently disappearing.
            if (page.isClosed()) throw new Error(`Page closed before scan: ${request.url}`);

            const results = await runAxeScript({ includeScreenshots, page, randomToken, ruleset });

            if (results.axeScanFailed) {
              guiInfoLog(guiInfoStatusTypes.ERROR, {
                statusCode: pageStatusCode,
                message: 'Axe scan failed',
                numScanned: urlsCrawled.scanned.length,
                urlScanned: request.url,
              });
              urlsCrawled.error.push({
                url: request.url,
                pageTitle: results.pageTitle,
                actualUrl,
                metadata: STATUS_CODE_METADATA[2],
                httpStatusCode: 2,
              });
              return;
            }

            // The page may have navigated itself during the scan; the route
            // guard blocks refused hosts, this re-checks before reading content.
            const refuseMovedPage = async (movedTo: string): Promise<boolean> => {
              if (!movedTo || movedTo === actualUrl || !(await isRefusedEgressUrlNow(movedTo))) {
                return false;
              }
              consoleLogger.warn(
                `Refusing content from internal address ${movedTo} (${request.url})`,
              );
              recordRefusedEgress(request, pageStatusCode);
              return true;
            };
            if (await refuseMovedPage(page.url())) return;

            const pageCapture = await capturePageData(
              page,
              actualUrl,
              randomToken,
              checkpointProgressTracker?.temporaryScanStateDirectory,
            );

            // Detect JS redirects that fire during/after axe scan.
            // Listen for navigation, then give a brief window for pending redirects to complete.
            try {
              let navigatedToUrl: string | null = null;
              const onFrameNavigated = (frame: any) => {
                if (frame === page.mainFrame()) {
                  navigatedToUrl = frame.url();
                }
              };
              page.on('framenavigated', onFrameNavigated);
              await page.waitForTimeout(1000);
              page.off('framenavigated', onFrameNavigated);

              const postScanUrl = navigatedToUrl || page.url();
              if (await refuseMovedPage(postScanUrl)) return;
              if (
                postScanUrl &&
                postScanUrl !== 'about:blank' &&
                !isFollowStrategy(postScanUrl, request.url, redirectStrategy)
              ) {
                urlsCrawled.notScannedRedirects.push({
                  fromUrl: request.url,
                  toUrl: postScanUrl,
                });
                urlsCrawled.userExcluded.push({
                  url: request.url,
                  pageTitle: request.url,
                  actualUrl: postScanUrl,
                  metadata: STATUS_CODE_METADATA[0],
                  httpStatusCode: 0,
                });
                guiInfoLog(guiInfoStatusTypes.SKIPPED, {
                  statusCode: pageStatusCode,
                  message: pageMessage,
                  numScanned: urlsCrawled.scanned.length,
                  urlScanned: request.url,
                });
                return;
              }
            } catch (_) {
              // Page/context was destroyed during navigation — handled by outer catch
            }

            const normalizedRequestUrl = normUrl(request.url);
            let pageSaveOutcome: PageSaveOutcome;

            if (checkpointProgressTracker) {
              const urlDeduplicationKeys: [string] = [normalizedRequestUrl];
              const isPageAlreadyScanned = () => scannedUrlSet.has(normalizedRequestUrl);

              const saveFindingsAndMarkScanned = async () => {
                const savedFindings = await checkpointProgressTracker.saveFindings(
                  request.url,
                  actualUrl,
                  pageStatusCode ?? 0,
                  results,
                  randomToken,
                  pageCapture,
                );
                checkpointProgressTracker.markScanned(savedFindings);
                scannedUrlSet.add(normalizedRequestUrl);
              };

              pageSaveOutcome = await rateController.saveCheckpointPageFindings(
                urlDeduplicationKeys,
                isPageAlreadyScanned,
                saveFindingsAndMarkScanned,
              );
            } else {
              pageSaveOutcome = rateController.claimSlot() ? 'saved' : 'full';
            }

            if (pageSaveOutcome === 'saved') {
              guiInfoLog(guiInfoStatusTypes.SCANNED, {
                statusCode: pageStatusCode,
                message: pageMessage,
                numScanned: urlsCrawled.scanned.length,
                urlScanned: request.url,
              });

              urlsCrawled.scanned.push({
                url: request.url,
                pageTitle: results.pageTitle,
                actualUrl, // i.e. actualUrl
              });
              if (!checkpointProgressTracker) scannedUrlSet?.add(normalizedRequestUrl);
              rateController.onSuccess(crawler.autoscaledPool);
              lastSuccessTime = Date.now();
              // Intelligent link discovery can continue while the pool drains.
              recordCheckpointOutcome(request);
              if (rateController.isLimitReached()) {
                isAbortingScan = true;
                crawler.autoscaledPool.abort();
              }

              urlsCrawled.scannedRedirects.push({
                fromUrl: request.url,
                toUrl: actualUrl,
              });

              results.url = request.url;
              results.actualUrl = actualUrl;

              if (!checkpointProgressTracker) {
                await dataset.pushData(results);
              }

              // Intelligent scans retain accepted child URLs before acknowledging the parent.
              await enqueueIntelligentLinks();
            }
          } else {
            guiInfoLog(guiInfoStatusTypes.SKIPPED, {
              statusCode: pageStatusCode,
              message: pageMessage,
              numScanned: urlsCrawled.scanned.length,
              urlScanned: request.url,
            });

            if (isScanHtml) {
              // Non-HTML content types (images, PDFs, binary files) and URLs
              // that redirect to non-HTML resources should be classified as
              // unsupported documents, not generic page errors.
              const isNonHtmlContent =
                contentType &&
                !contentType.startsWith('text/html') &&
                !contentType.includes('html');

              if (isNonHtmlContent && status !== 0) {
                urlsCrawled.userExcluded.push({
                  actualUrl,
                  url: request.url,
                  pageTitle: request.url,
                  metadata: STATUS_CODE_METADATA[1],
                  httpStatusCode: 1,
                });
              } else {
                const httpStatus = response?.status();
                const metadata =
                  typeof httpStatus === 'number'
                    ? STATUS_CODE_METADATA[httpStatus] || STATUS_CODE_METADATA[599]
                    : STATUS_CODE_METADATA[2];

                urlsCrawled.invalid.push({
                  actualUrl,
                  url: request.url,
                  pageTitle: request.url,
                  metadata,
                  httpStatusCode: typeof httpStatus === 'number' ? httpStatus : 0,
                });
              }
            }
          }
        } catch (e) {
          if (checkpointProgressTracker?.failure) {
            isAbortingScan = true;
            crawler.autoscaledPool?.abort();
            throw e;
          }
          // Rethrow so Crawlee retries (up to maxRequestRetries) and, once
          // retries are exhausted, failedRequestHandler records the URL as an
          // error. Swallowing here made the request look successful, so the URL
          // vanished from both scanned and unscanned lists. Skip the rethrow
          // when the page was already recorded as scanned (avoids a duplicate
          // scan on retry) or the crawl is aborting (failedRequestHandler
          // ignores aborted requests anyway).
          const alreadyScanned = urlsCrawled.scanned.some(item => item.url === request.url);
          if (!isAbortingScan && !alreadyScanned) {
            throw e;
          }
        } finally {
          if (checkpointProgressTracker && !checkpointProgressTracker.failure) {
            const pageFailure =
              urlsCrawled.error.slice(errorsBeforeRequest).find(item => item.url === request.url) ??
              urlsCrawled.invalid
                .slice(invalidBeforeRequest)
                .find(item => item.url === request.url);
            const excluded = urlsCrawled.userExcluded
              .slice(exclusionsBeforeRequest)
              .find(item => item.url === request.url);
            const redirected = urlsCrawled.notScannedRedirects
              .slice(redirectsBeforeRequest)
              .find(item => item.fromUrl === request.url);

            if (pageStatusCode !== undefined && pageStatusCode >= 400) {
              checkpointProgressTracker.recordFailure(
                request.url,
                pageStatusCode,
                pageMessage || `HTTP ${pageStatusCode}`,
                request.loadedUrl || request.url,
              );
            } else if (pageFailure) {
              checkpointProgressTracker.recordFailure(
                request.url,
                pageStatusCode ?? 0,
                pageFailure.metadata || 'Accessibility scan failed',
                pageFailure.actualUrl,
              );
            } else if (excluded || redirected) {
              checkpointProgressTracker.recordExclusion(
                request.url,
                pageStatusCode ?? 0,
                excluded?.metadata || 'Redirect target already scanned',
                excluded?.actualUrl || redirected?.toUrl || request.url,
              );
            }

            if (
              !fromCrawlIntelligentSitemap &&
              checkpointProgressTracker.getPage(request.url)?.status === 'scanned'
            ) {
              scanDiscovery?.setPageLinkDiscoveryCompleted(request, true);
            }

            recordCheckpointOutcome(request);
          }
        }
      },
      failedRequestHandler: async ({ request, response, error }) => {
        const pageStatusCode = response?.status();
        const pageMessage =
          (error instanceof Error ? error.message : typeof error === 'string' ? error : '') ||
          request.errorMessages?.join('; ') ||
          response?.statusText() ||
          '';
        if (isAbortingScan) {
          return;
        }

        if (checkpointProgressTracker?.failure) {
          isAbortingScan = true;
          await crawler.autoscaledPool?.abort();
          return;
        }

        checkpointProgressTracker?.recordFailure(
          request.url,
          pageStatusCode ?? 0,
          pageMessage,
          request.loadedUrl || request.url,
        );
        recordCheckpointOutcome(request);

        // Handle download-triggered navigation errors: Playwright throws
        // "Download is starting" when page.goto() hits a file download URL.
        const isDownloadError = request.errorMessages?.some((msg: string) =>
          msg.includes('Download is starting'),
        );
        if (isDownloadError) {
          if (isScanPdfs) {
            // Re-enqueue with skipNavigation so the requestHandler's PDF download path handles it
            try {
              await requestQueue.addRequest({
                url: request.url,
                skipNavigation: true,
                label: request.url,
                uniqueKey: `download_${request.url}`,
              });
            } catch {}
          } else {
            guiInfoLog(guiInfoStatusTypes.SKIPPED, {
              statusCode: pageStatusCode,
              message: pageMessage,
              numScanned: urlsCrawled.scanned.length,
              urlScanned: request.url,
            });
            recordUserExcluded(urlsCrawled, request.url, 1, request.url, checkpointProgressTracker);
          }
          return;
        }

        const status = response?.status();

        // Re-enqueue rate-limited (403) URLs once for a retry after concurrency recovers.
        // Call onFailure to reduce concurrency immediately on rate-limit detection.
        if (status === 403 && !request.userData?.rateLimitRetried) {
          rateController.onFailure(status, crawler.autoscaledPool);
          try {
            await requestQueue.addRequest({
              url: request.url,
              label: request.url,
              uniqueKey: `ratelimit_${request.url}`,
              userData: { rateLimitRetried: true },
            });
            return;
          } catch {
            // Re-enqueue failed: fall through so the URL is recorded as an error.
          }
        }

        if (
          rateController.onFailure(status, crawler.autoscaledPool, {
            skipConcurrencyReduction: request.userData?.rateLimitRetried === true,
          })
        ) {
          consoleLogger.info(
            `Aborting crawl: consecutive HTTP failures threshold reached (site may be rate-limiting). Successfully scanned ${urlsCrawled.scanned.length} pages.`,
          );
          isAbortingScan = true;
          stopReason = SitemapCrawlStopReasons.FailureThreshold;
          crawler.autoscaledPool?.abort();
          return;
        }

        const timeSinceLastSuccess = Date.now() - lastSuccessTime;
        if (maxIdleMs > 0 && timeSinceLastSuccess > maxIdleMs) {
          consoleLogger.info(
            `Aborting crawl: no successful scan in ${Math.round(timeSinceLastSuccess / 1000)}s. Generating partial report with ${urlsCrawled.scanned.length} pages.`,
          );
          isAbortingScan = true;
          stopReason = SitemapCrawlStopReasons.IdleTimeout;
          crawler.autoscaledPool?.abort();
          return;
        }

        const isSafeBrowsingBlock =
          !!process.env.GOOGLE_SAFE_BROWSING &&
          request.errorMessages?.some(
            (msg: string) =>
              msg.includes('ERR_BLOCKED_BY_CLIENT') || msg.includes('ERR_BLOCKED_BY_RESPONSE'),
          );

        if (isSafeBrowsingBlock) {
          checkpointProgressTracker?.recordExclusion(
            request.url,
            pageStatusCode ?? 0,
            STATUS_CODE_METADATA[3],
          );
          guiInfoLog(guiInfoStatusTypes.SKIPPED, {
            statusCode: pageStatusCode,
            message: pageMessage,
            numScanned: urlsCrawled.scanned.length,
            urlScanned: request.url,
          });
          urlsCrawled.userExcluded.push({
            url: request.url,
            pageTitle: request.url,
            actualUrl: request.url,
            metadata: STATUS_CODE_METADATA[3],
            httpStatusCode: 3,
          });
          return;
        }

        guiInfoLog(guiInfoStatusTypes.ERROR, {
          statusCode: pageStatusCode,
          message: pageMessage,
          numScanned: urlsCrawled.scanned.length,
          urlScanned: request.url,
        });

        const metadata =
          typeof status === 'number'
            ? STATUS_CODE_METADATA[status] || STATUS_CODE_METADATA[599]
            : STATUS_CODE_METADATA[2];

        urlsCrawled.error.push({
          url: request.url,
          pageTitle: request.url,
          actualUrl: request.url,
          metadata,
          httpStatusCode: typeof status === 'number' ? status : 0,
        });
        crawlee.log.error(`Failed Request - ${request.url}: ${request.errorMessages}`);

        if (
          urlsCrawled.scanned.length === 0 &&
          urlsCrawled.error.length >= initialNoSuccessFailureAbortThreshold
        ) {
          consoleLogger.info(
            `Aborting sitemap crawl: ${urlsCrawled.error.length} failed pages with 0 successful scans.`,
          );
          isAbortingScan = true;
          stopReason = SitemapCrawlStopReasons.FailureThreshold;
          crawler.autoscaledPool?.abort();
        }
      },
      maxRequestsPerCrawl: Infinity,
      maxConcurrency: rateController.target,
      autoscaledPoolOptions: {
        // Pinned to the rate controller's target (min = desired = max). Only
        // 403/429 and measured main-thread starvation lower it — not Crawlee's
        // overload heuristic, which on shared CI runners pins scans at 1.
        minConcurrency: rateController.target,
        desiredConcurrency: rateController.target,
        maxConcurrency: rateController.target,
        desiredConcurrencyRatio: 0.98, // Increase threshold for scaling up
        scaleUpStepRatio: 0.99, // Scale up faster
        scaleDownStepRatio: 0.1, // Scale down slower
      },
    }),
  );

  // Reset the idle timer right before crawler.run() so that sitemap-discovery
  // time (URL sitemaps can take minutes to walk a big sitemap index) doesn't
  // count against the idle window.
  lastSuccessTime = Date.now();
  const idleCheckInterval = setInterval(() => {
    const timeSinceLastSuccess = Date.now() - lastSuccessTime;
    if (maxIdleMs > 0 && timeSinceLastSuccess > maxIdleMs) {
      consoleLogger.info(
        `Aborting crawl: no successful scan in ${Math.round(timeSinceLastSuccess / 1000)}s. Generating partial report with ${urlsCrawled.scanned.length} pages.`,
      );
      isAbortingScan = true;
      stopReason = SitemapCrawlStopReasons.IdleTimeout;
      crawler.autoscaledPool?.abort();
    }
  }, 30_000);

  // Publish the crawler to the shutdown controller so a SIGTERM/SIGINT that
  // arrives during crawler.run() can abort the autoscaledPool. Without this,
  // the container's SIGKILL lands mid-write and produces a corrupted results.zip.
  registerCrawler(crawler);
  const stopEnforcer = startConcurrencyEnforcer(
    'sitemap',
    () => crawler.autoscaledPool,
    rateController,
  );
  try {
    if (!checkpointProgressTracker || remainingBudget > 0) {
      await crawler.run();
    }
  } finally {
    stopEnforcer();
    // Always unregister and clear the idle watchdog, even if crawler.run()
    // threw — otherwise a later phase could inherit a stale reference or the
    // interval could keep firing after the crawler has exited.
    unregisterCrawler(crawler);
    clearInterval(idleCheckInterval);
    await scanCheckpoint?.waitForPublication();
    if (fromCrawlIntelligentSitemap && scanCheckpoint && crawler.autoscaledPool) {
      await scanCheckpoint.waitForIdle(crawler.autoscaledPool);
    }
  }
  // If we got here because of SIGTERM/SIGINT (not a natural finish), route
  // into the same partial-report finalization path that idle-abort and
  // duration-cap use. Downstream code branches on isAbortingScan.
  if (isShutdownRequested()) {
    isAbortingScan = true;
  }

  await requestList?.isFinished();
  if (scanCheckpoint) {
    if (!fromCrawlIntelligentSitemap) {
      await scanCheckpoint.finish(crawler.autoscaledPool);
    }
  } else if (scanDiscovery) {
    await scanDiscovery.saveState();
  }

  if (pdfDownloads.length > 0) {
    // wait for pdf downloads to complete
    const pdfDeadlineMs = scanDuration > 0 ? crawlStartTime + scanDuration * 1000 : 0;
    await waitForPdfDownloads(pdfDownloads, pdfDeadlineMs);

    // scan and process pdf documents
    await runPdfScan(randomToken, pdfDeadlineMs);

    // transform result format
    const pdfResults = await mapPdfScanResults(randomToken, uuidToPdfMapping);

    // get screenshots from pdf docs
    if (includeScreenshots) {
      await Promise.all(
        pdfResults.map(async result => await doPdfScreenshots(randomToken, result)),
      );
    }

    // push results for each pdf document to key value store
    await Promise.all(pdfResults.map(result => dataset.pushData(result)));
  }

  if (!fromCrawlIntelligentSitemap) {
    guiInfoLog(guiInfoStatusTypes.COMPLETED, {});
  }

  if (scanDuration > 0) {
    const elapsed = Math.round((Date.now() - crawlStartTime) / 1000);
    console.log(`Crawl ended after ${elapsed}s (limit: ${scanDuration}s).`);
  }

  // These limits take priority if another handler also stopped the crawl.
  if (checkpointProgressTracker?.failure || scanCheckpoint?.failure) {
    stopReason = SitemapCrawlStopReasons.CheckpointFailure;
  } else if (isShutdownRequested()) {
    stopReason = SitemapCrawlStopReasons.Shutdown;
  } else if (durationExceeded) {
    stopReason = SitemapCrawlStopReasons.DurationLimit;
  } else if (rateController.isLimitReached()) {
    stopReason = SitemapCrawlStopReasons.PageLimit;
  }

  return { urlsCrawled, durationExceeded, stopReason };
};

export default crawlSitemap;
