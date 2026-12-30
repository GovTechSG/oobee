import crawlee, { EnqueueStrategy } from 'crawlee';
import type { BrowserContext, ElementHandle, Frame, Page, Response } from 'playwright';
import type { PlaywrightCrawlingContext, RequestOptions } from 'crawlee';
import { CrawlRateController, type PageSaveOutcome, startConcurrencyEnforcer } from './crawlRateController.js';
import {
  createCrawleeSubFolders,
  getPreLaunchHook,
  getPostPageCloseHook,
  preNavigationHooks,
  runAxeScript,
  isUrlPdf,
  shouldSkipClickDueToDisallowedHref,
  shouldSkipDueToUnsupportedContent,
  splitAuthHeaders,
  addAuthRouteHandler,
  addScopedHeaderRoute,
  getOperatorHeaderScope,
  hasCredentialHeaders,
  recordUserExcluded,
} from './commonCrawlerFunc.js';
import constants, {
  UrlsCrawled,
  blackListedFileExtensions,
  guiInfoStatusTypes,
  cssQuerySelectors,
  RuleFlags,
  STATUS_CODE_METADATA,
  disallowedListOfPatterns,
  disallowedSelectorPatterns,
  FileTypes,
} from '../constants/constants.js';
import {
  getEgressLaunchOptions,
  isBlacklistedFileExtensions,
  isSkippedUrl,
  isDisallowedInRobotsTxt,
  getUrlsFromRobotsTxt,
  waitForPageLoaded,
  PAGE_GONE_ERROR_RE,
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
import { areLinksEqual, isFollowStrategy, isSameHostname, normUrl, register } from '../utils.js';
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
import { registerCrawler, unregisterCrawler, isShutdownRequested } from '../shutdownController.js';
import { addUrlGuardScript } from './guards/urlGuard.js';
import type { CheckpointScanPageProgressTracker } from '../resume/checkpointScanPageProgressTracker.js';
import type { ScanDiscoveryQueue } from '../resume/pageDiscovery/scanDiscoveryQueue.js';
import type { ScanCheckpointCoordinator } from '../resume/scanCheckpointCoordinator.js';

const ALLOWED_NAV_PROTOCOLS = new Set(['http:', 'https:']);
const CLICK_PASS_LABEL_PREFIX = '__clickpass__';

const isBlacklisted = (url: string, blacklistedPatterns: string[]) => {
  if (!blacklistedPatterns) {
    return false;
  }
  try {
    const parsedUrl = new URL(url);

    return blacklistedPatterns.some(
      pattern => new RegExp(pattern).test(parsedUrl.hostname) || new RegExp(pattern).test(url),
    );
  } catch (error) {
    console.error(`Error parsing URL: ${url}`, error);
    return false;
  }
};

const crawlDomain = async ({
  url,
  randomToken,
  host: _host,
  viewportSettings,
  maxRequestsPerCrawl,
  browser,
  userDataDirectory,
  strategy = EnqueueStrategy.SameDomain,
  specifiedMaxConcurrency,
  fileTypes,
  blacklistedPatterns,
  includeScreenshots,
  followRobots,
  extraHTTPHeaders,
  scanDuration = 0,
  safeMode = false,
  fromCrawlIntelligentSitemap = false,
  datasetFromIntelligent = null,
  urlsCrawledFromIntelligent = null,
  ruleset = [],
  requestQueueName,
  requestQueueOverride,
  shouldAddStartingUrlToQueue = true,
  sitemapPageUrls,
  checkpointProgressTracker,
  scanDiscovery,
  scanCheckpoint,
}: {
  url: string;
  randomToken: string;
  host: string;
  viewportSettings: ViewportSettingsClass;
  maxRequestsPerCrawl: number;
  browser: string;
  userDataDirectory: string;
  strategy?: EnqueueStrategy;
  specifiedMaxConcurrency: number;
  fileTypes: FileTypes;
  blacklistedPatterns: string[];
  includeScreenshots: boolean;
  followRobots: boolean;
  extraHTTPHeaders: Record<string, string>;
  scanDuration?: number;
  safeMode?: boolean;
  fromCrawlIntelligentSitemap?: boolean;
  datasetFromIntelligent?: crawlee.Dataset;
  urlsCrawledFromIntelligent?: UrlsCrawled;
  ruleset?: RuleFlags[];
  requestQueueName?: string;
  requestQueueOverride?: crawlee.RequestQueue;
  shouldAddStartingUrlToQueue?: boolean;
  sitemapPageUrls?: Set<string>;
  checkpointProgressTracker?: CheckpointScanPageProgressTracker;
  scanDiscovery?: ScanDiscoveryQueue;
  scanCheckpoint?: ScanCheckpointCoordinator;
}) => {
  const crawlStartTime = Date.now();
  let dataset: crawlee.Dataset;
  let urlsCrawled: UrlsCrawled;
  const { requestQueue }: { requestQueue: crawlee.RequestQueue } = await createCrawleeSubFolders(
    randomToken,
    requestQueueName,
    requestQueueOverride ?? scanDiscovery?.queue,
  );
  let durationExceeded = false;

  if (fromCrawlIntelligentSitemap) {
    dataset = datasetFromIntelligent;
    urlsCrawled = urlsCrawledFromIntelligent;
  } else {
    ({ dataset } = await createCrawleeSubFolders(
      randomToken,
      requestQueueName,
      requestQueueOverride ?? scanDiscovery?.queue,
    ));
    urlsCrawled = { ...constants.urlsCrawledObj };
  }

  // These pages count towards the page limit.
  // Visiting them again just to find links does not count as a new checkpoint outcome.
  const retainedSuccessfulUrls = new Set<string>();

  if (checkpointProgressTracker) {
    // Avoid duplicate page summaries, including those loaded by an earlier Intelligent phase.
    const loadedSuccessfulUrls = new Set(urlsCrawled.scanned.map(page => page.url));
    for (const saved of checkpointProgressTracker
      .getPages()
      .filter(page => page.status === 'scanned')) {
      retainedSuccessfulUrls.add(saved.url);
      if (loadedSuccessfulUrls.has(saved.url)) continue;
      const findings = await checkpointProgressTracker.readFindings(saved);
      urlsCrawled.scanned.push({
        url: saved.url,
        actualUrl: saved.actual_url || saved.url,
        pageTitle: findings.pageTitle,
      });
      loadedSuccessfulUrls.add(saved.url);
    }
  }

  if (retainedSuccessfulUrls.size > 0) {
    consoleLogger.info(
      `Retained accessibility findings available: crawler=crawlDomain, scannedPages=${retainedSuccessfulUrls.size}, ` +
        `remainingPageAllowance=${Math.max(0, maxRequestsPerCrawl - urlsCrawled.scanned.length)}; saved evaluations will be reused.`,
    );
  }

  const pdfDownloads: Promise<void>[] = [];
  const navigationResponses = new WeakMap<
    crawlee.Request,
    { response?: Response; stop: () => void }
  >();
  const uuidToPdfMapping: Record<string, string> = {};
  const queuedUrlSet = new Set<string>();
  const scannedUrlSet = new Set<string>(urlsCrawled.scanned.map(item => normUrl(item.url)));
  const scannedResolvedUrlSet = new Set<string>(
    urlsCrawled.scanned.map(item => normUrl(item.actualUrl || item.url)),
  );
  const isScanHtml = [FileTypes.All, FileTypes.HtmlOnly].includes(fileTypes as FileTypes);
  const isScanPdfs = [FileTypes.All, FileTypes.PdfOnly].includes(fileTypes as FileTypes);
  const { maxConcurrency } = constants;
  const { playwrightDeviceDetailsObject } = viewportSettings;

  const enqueueUniqueRequest = async ({
    url,
    skipNavigation,
    label,
  }: {
    url: string;
    skipNavigation?: boolean;
    label?: string;
  }) => {
    if (queuedUrlSet.has(url)) {
      return;
    }
    queuedUrlSet.add(url);

    try {
      const queueOperation = await requestQueue.addRequest({
        url,
        skipNavigation,
        label,
      });
      if (!queueOperation.wasAlreadyPresent) checkpointProgressTracker?.discover(url);
    } catch (error) {
      queuedUrlSet.delete(url);
      throw error;
    }
  };

  const isExcludedFromEnqueue = (candidateUrl: string): boolean => {
    if (sitemapPageUrls?.has(normUrl(candidateUrl))) return true;
    if (scannedUrlSet.has(normUrl(candidateUrl))) return true;
    if (isBlacklisted(candidateUrl, blacklistedPatterns)) return true;
    if (!isFollowStrategy(candidateUrl, url, strategy)) return true;
    if (disallowedListOfPatterns.some(pattern => candidateUrl.toLowerCase().startsWith(pattern))) {
      return true;
    }
    if (isDisallowedInRobotsTxt(candidateUrl)) return true;
    return false;
  };

  if (shouldAddStartingUrlToQueue) {
    await enqueueUniqueRequest({
      url,
      skipNavigation: isUrlPdf(url),
      label: url,
    });
  }

  // Skip if checkpoint-dir is not provided
  if (scanCheckpoint) {
    await scanCheckpoint.initialize();
  } else if (scanDiscovery) {
    await scanDiscovery.saveState();
  }

  const customEnqueueLinksByClickingElements = async (
    currentPage: Page,
    browserContext: BrowserContext,
  ): Promise<void> => {
    let workingPage = currentPage;
    const initialPageUrl: string = workingPage.url().toString();
    const selectedElementsString = cssQuerySelectors.join(', ');

    const isExcluded = (newPageUrl: string): boolean => {
      const isUrlManagedBySitemapQueue = sitemapPageUrls?.has(normUrl(newPageUrl)) ?? false;

      if (isUrlManagedBySitemapQueue) {
        return true;
      }

      const isAlreadyScanned: boolean = scannedUrlSet.has(normUrl(newPageUrl));
      const isBlacklistedUrl: boolean = isBlacklisted(newPageUrl, blacklistedPatterns);
      const isNotFollowStrategy: boolean = !isFollowStrategy(newPageUrl, initialPageUrl, strategy);
      const isNotSupportedDocument: boolean = disallowedListOfPatterns.some(pattern =>
        newPageUrl.toLowerCase().startsWith(pattern),
      );
      const isRobotsDisallowed: boolean = isDisallowedInRobotsTxt(newPageUrl);
      return (
        isNotSupportedDocument ||
        isAlreadyScanned ||
        isBlacklistedUrl ||
        isNotFollowStrategy ||
        isRobotsDisallowed
      );
    };
    const setPageListeners = (pageListener: Page): void => {
      // event listener to handle new page popups upon button click
      pageListener.on('popup', async (newPage: Page) => {
        try {
          if (newPage.url() !== initialPageUrl && !isExcluded(newPage.url())) {
            const newPageUrl: string = newPage.url().replace(/(?<=&|\?)utm_.*?(&|$)/gim, '');
            await enqueueUniqueRequest({
              url: newPageUrl,
              skipNavigation: isUrlPdf(newPage.url()),
              label: newPageUrl,
            });
          } else {
            try {
              await newPage.close();
            } catch {
              // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
              // Handles browser page object been closed.
            }
          }
        } catch {
          // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
          // Handles browser page object been closed.
        }
      });

      // event listener to handle navigation to new url within same page upon element click
      pageListener.on('framenavigated', async (newFrame: Frame) => {
        try {
          if (
            newFrame.url() !== initialPageUrl &&
            !isExcluded(newFrame.url()) &&
            !(newFrame.url() === 'about:blank')
          ) {
            const newFrameUrl: string = newFrame.url().replace(/(?<=&|\?)utm_.*?(&|$)/gim, '');
            await enqueueUniqueRequest({
              url: newFrameUrl,
              skipNavigation: isUrlPdf(newFrame.url()),
              label: newFrameUrl,
            });
          }
        } catch {
          // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
          // Handles browser page object been closed.
        }
      });
    };
    setPageListeners(workingPage);
    let currentElementIndex: number = 0;
    let isAllElementsHandled: boolean = false;
    // This loop is intentionally sequential because each step depends on the latest page state
    // (navigation, popup/frame events, and potential page recreation).
    // Running iterations in parallel (for example with Promise.all) would race on shared `page`
    // state, causing stale element handles and nondeterministic enqueue/navigation behavior.
    // Hard bound on click discovery. Crawlee can't cancel a timed-out
    // requestHandler — it just closes the page — so without an exit on a
    // closed page and a deadline, every Playwright call below fails instantly,
    // the catch swallows it and this loop spins forever at 100% CPU (one leaked
    // loop per timed-out page). On a CPU-starved container that compounds into
    // multi-hour stalls.
    const clickDiscoveryDeadline =
      Date.now() + (Number(process.env.OOBEE_CLICK_DISCOVERY_MAX_MS) || 30000);
    const isPageGone = (err?: unknown): boolean =>
      workingPage.isClosed() || (err instanceof Error && PAGE_GONE_ERROR_RE.test(err.message));
    /* eslint-disable no-await-in-loop */
    while (!isAllElementsHandled) {
      if (isPageGone() || Date.now() > clickDiscoveryDeadline) break;
      try {
        // navigate back to initial page if clicking on a element previously caused it to navigate to a new url
        if (workingPage.url() !== initialPageUrl) {
          try {
            await workingPage.close();
          } catch {
            // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
            // Handles browser page object been closed.
          }
          workingPage = await browserContext.newPage();
          // asgard-0003 (2026-10-10 re-scan): Crawlee's egress checks
          // (isRefusedEgressUrl / preNavigationHooks) only run for
          // navigations Crawlee itself drives from the request queue. This
          // goto() is a manual re-navigation back to the already-approved
          // initialPageUrl, so it's not re-fetching a new attacker-supplied
          // target — but guard it anyway in case initialPageUrl has since
          // been rebound to something unsafe by an in-page redirect that
          // slipped past isExcluded. addUrlGuardScript only enforces the
          // scheme allowlist, not internal/loopback/metadata classification.
          if (await isRefusedEgressUrl(initialPageUrl, {})) {
            consoleLogger.warn(
              `Refusing click-discovery re-navigation to internal/metadata address: ${initialPageUrl}`,
            );
            break;
          }
          await workingPage.goto(initialPageUrl, {
            waitUntil: 'domcontentloaded',
          });
          setPageListeners(workingPage);
        }
        const selectedElements: ElementHandle<SVGElement | HTMLElement>[] =
          await workingPage.$$(selectedElementsString);
        // edge case where there might be elements on page that appears intermittently
        if (currentElementIndex + 1 > selectedElements.length || !selectedElements) {
          break;
        }
        // handle the last element in selectedElements
        if (currentElementIndex + 1 === selectedElements.length) {
          isAllElementsHandled = true;
        }
        const element: ElementHandle<SVGElement | HTMLElement> =
          selectedElements[currentElementIndex];
        currentElementIndex += 1;
        let newUrlFoundInElement: string = null;
        if (await element.isVisible()) {
          const currentPageUrl = workingPage.url();
          // Find url in html elements without clicking them
          const result = await workingPage.evaluate(pageElement => {
            // find href attribute
            const hrefUrl: string = pageElement.getAttribute('href');

            // find url in datapath
            const dataPathUrl: string = pageElement.getAttribute('data-path');

            return hrefUrl || dataPathUrl;
          }, element);
          if (result) {
            newUrlFoundInElement = result;
            const pageUrl: URL = new URL(currentPageUrl);
            const baseUrl: string = `${pageUrl.protocol}//${pageUrl.host}`;
            let absoluteUrl: URL;
            // Construct absolute URL using base URL
            try {
              // Check if newUrlFoundInElement is a valid absolute URL
              absoluteUrl = new URL(newUrlFoundInElement);
            } catch {
              // If it's not a valid URL, treat it as a relative URL
              absoluteUrl = new URL(newUrlFoundInElement, baseUrl);
            }
            newUrlFoundInElement = absoluteUrl.href;
          }
          if (newUrlFoundInElement && !isExcluded(newUrlFoundInElement)) {
            const newUrlFoundInElementUrl: string = newUrlFoundInElement.replace(
              /(?<=&|\?)utm_.*?(&|$)/gim,
              '',
            );

            await enqueueUniqueRequest({
              url: newUrlFoundInElementUrl,
              skipNavigation: isUrlPdf(newUrlFoundInElement),
              label: newUrlFoundInElementUrl,
            });
          } else if (!newUrlFoundInElement) {
            try {
              const shouldSkip = await shouldSkipClickDueToDisallowedHref(workingPage, element);
              if (shouldSkip) {
                const elementHtml = await workingPage.evaluate(el => el.outerHTML, element);
                consoleLogger.info(
                  'Skipping a click due to disallowed href nearby. Element HTML:',
                  elementHtml,
                );
              } else {
                // Find url in html elements by manually clicking them. New page navigation/popups will be handled by event listeners above
                await element.click({ force: true });
                await workingPage.waitForTimeout(1000); // Add a delay of 1 second between each Element click
              }
            } catch {
              // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
              // Handles browser page object been closed.
            }
          }
        }
      } catch (err) {
        // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
        // Handles browser page object been closed.
        if (isPageGone(err)) break;
      }
    }
    /* eslint-enable no-await-in-loop */
  };

  const enqueueProcess = async (
    page: Page,
    enqueueLinks: PlaywrightCrawlingContext['enqueueLinks'],
    browserContext: BrowserContext,
    request?: crawlee.Request,
  ) => {
    if (request) {
      scanDiscovery?.setPageLinkDiscoveryCompleted(request, false);
    }
    // Crawlee builds its strategy filter as a glob from the origin, and minimatch
    // reads "[::1]" as a character class, so every link on an IPv6-literal site
    // was dropped. For those hosts, filter with isFollowStrategy ourselves.
    const pageUrl = page.url();
    const isIpv6Host = (() => {
      try {
        return new URL(pageUrl).hostname.startsWith('[');
      } catch {
        return false;
      }
    })();
    try {
      const { processedRequests } = await enqueueLinks({
        // set selector matches anchor elements with href but not contains # or starting with mailto:
        selector: `a:not(${disallowedSelectorPatterns})`,
        strategy: isIpv6Host ? EnqueueStrategy.All : strategy,
        requestQueue,
        // Tracking needs the accepted URLs from every batch, after scope filters.
        waitForAllRequestsToBeAdded: Boolean(checkpointProgressTracker),
        transformRequestFunction: (req: RequestOptions): RequestOptions | null | false => {
          if (isIpv6Host && !isFollowStrategy(req.url, url, strategy)) return null;
          try {
            req.url = req.url.replace(/(?<=&|\?)utm_.*?(&|$)/gim, '');
          } catch (e) {
            consoleLogger.error(e);
          }

          // Intelligent source URLs stay in the sitemap queue, including failures.
          const isUrlManagedBySitemapQueue = sitemapPageUrls?.has(normUrl(req.url)) ?? false;

          if (isUrlManagedBySitemapQueue) {
            return false;
          }

          if (scannedUrlSet.has(normUrl(req.url))) {
            req.skipNavigation = true;
          }
          if (isDisallowedInRobotsTxt(req.url)) {
            recordUserExcluded(urlsCrawled, req.url, 4, req.url, checkpointProgressTracker);
            return null;
          }
          if (isBlacklisted(req.url, blacklistedPatterns)) return null;
          if (isUrlPdf(req.url)) {
            // playwright headless mode does not support navigation to pdf document
            req.skipNavigation = true;
          }
          req.label = req.url;

          return req;
        },
      });

      if (checkpointProgressTracker) {
        for (const acceptedRequest of processedRequests) {
          if (acceptedRequest.wasAlreadyPresent) {
            continue;
          }

          const queuedRequest = await requestQueue.getRequest(acceptedRequest.requestId);

          if (queuedRequest) {
            checkpointProgressTracker.discover(queuedRequest.url);
          }
        }
      }

      // If safeMode flag is enabled, skip enqueueLinksByClickingElements
      if (!safeMode) {
        // Only run the expensive element-clicking discovery on pages sharing the
        // same hostname as the seed URL.  Cross-subdomain pages (reachable via
        // same-domain strategy) still contribute their <a> links above, but
        // clicking every interactive element on them is too slow and starves
        // the crawler of time to discover pages on the primary hostname.
        if (isSameHostname(new URL(page.url()).hostname, new URL(url).hostname)) {
          // Try catch is necessary as clicking links is best effort, it may result in new pages that cause browser load or navigation errors that PlaywrightCrawler does not handle
          try {
            await customEnqueueLinksByClickingElements(page, browserContext);
          } catch {
            return;
          }
        }
      }
      if (request && !page.isClosed()) scanDiscovery?.setPageLinkDiscoveryCompleted(request, true);
    } catch {
      // No logging for this case as it is best effort to handle dynamic client-side JavaScript redirects and clicks.
      // Handles browser page object been closed.
    }
  };

  let isAbortingScanNow = false;
  const checkpointedAttempts = new WeakMap<crawlee.Request, number>();

  const recordCheckpointOutcome = (request: crawlee.Request) => {
    const isCheckpointingDisabled = !scanCheckpoint;
    const hasRetainedSuccessfulEvaluation = retainedSuccessfulUrls.has(request.url);
    const isClickPassRequest = request.label?.startsWith(CLICK_PASS_LABEL_PREFIX) ?? false;
    const isRequestAttemptAlreadyCounted = checkpointedAttempts.get(request) === request.retryCount;

    const shouldSkipRecordingCheckpointOutcome =
      isCheckpointingDisabled ||
      hasRetainedSuccessfulEvaluation ||
      isClickPassRequest ||
      isRequestAttemptAlreadyCounted;

    if (shouldSkipRecordingCheckpointOutcome) {
      return;
    }

    const progress = checkpointProgressTracker?.getPage(request.url);

    if (!progress || progress.status === 'pending' || progress.status === 'in_progress') {
      return;
    }

    checkpointedAttempts.set(request, request.retryCount);

    scanCheckpoint.recordOutcome(
      crawler.autoscaledPool,
      () => !isAbortingScanNow && !isShutdownRequested(),
    );
  };

  let lastSuccessTime = Date.now();
  // Default 0 = disabled (no idle-timeout abort). Any positive value enables
  // aborting after that many minutes without a successful scan.
  const maxIdleMinutes = Number(process.env.OOBEE_MAX_IDLE_MINUTES) || 0;
  const maxIdleMs = maxIdleMinutes > 0 ? maxIdleMinutes * 60 * 1000 : 0;
  const remainingBudget = fromCrawlIntelligentSitemap
    ? Math.max(0, maxRequestsPerCrawl - urlsCrawledFromIntelligent.scanned.length)
    : Math.max(0, maxRequestsPerCrawl - retainedSuccessfulUrls.size);
  const requestedMaxConcurrency = specifiedMaxConcurrency || constants.maxConcurrency;
  const rateController = new CrawlRateController(
    remainingBudget,
    scanCheckpoint?.limitConcurrencyToCheckpointInterval(requestedMaxConcurrency) ??
      requestedMaxConcurrency,
  );

  // Bind Basic-auth credentials to the entry URL's origin so Playwright
  // won't auto-attach them after a cross-origin redirect (credential leak).
  const { authHeader, nonAuthHeaders, httpCredentials } = splitAuthHeaders(extraHTTPHeaders, url);

  // Never send caller-supplied credentials to a server whose certificate
  // couldn't be validated (asgard-0004). Matches the crawlSitemap /
  // runCustom / launchPersistentSafeContext safe pattern: hold TLS validation
  // ON whenever credentials are attached, and require an explicit opt-in env
  // var for credential-less scans that legitimately need to reach hosts with
  // broken certs.
  // asgard-0008 (2026-10-09 scan): Cookie / API-key style headers are
  // credentials too, so they also keep TLS validation on.
  // A cloned profile with copied cookies counts too (01a263a3-asgard-0002).
  const hasCredentials =
    !!httpCredentials ||
    hasCredentialHeaders(extraHTTPHeaders) ||
    clonedProfileHasCookies(userDataDirectory);
  const scopeOperatorHeaders = getOperatorHeaderScope() !== 'all';
  const scopedHeaderContexts = new WeakSet<BrowserContext>();
  const allowInsecureTls =
    !hasCredentials &&
    ['1', 'true', 'yes'].includes(String(process.env.OOBEE_ALLOW_INSECURE_TLS || '').toLowerCase());
  if (hasCredentials) {
    consoleLogger.info(
      '[crawlDomain] Credentials detected — enforcing TLS certificate validation for this scan',
    );
  }

  // asgard-0005: egress policy for URLs discovered on scanned pages.
  // Not a blanket private-range block (as asgard suggested): crawling an
  // intranet, localhost dev server or Tailscale-hosted site is a core use
  // case, and its own links naturally point at internal addresses.
  //  - link-local / cloud-metadata: always refused; no a11y target lives there.
  //  - loopback / RFC1918 / CGNAT / ULA: refused only when the entry URL is
  //    itself public, i.e. a public site trying to pivot the browser inward.
  //    OOBEE_ALLOW_INTERNAL_TARGETS=1 still lifts the private-range part.
  const entryIsInternal = await isEntryInternal(url);
  // One DNS lookup per host per page, shared by the before-load check and the
  // after-load hop checks of the same request (WeakMap on the Request, never
  // reused across pages).
  const pageHostKinds = new WeakMap<object, ReturnType<typeof makeHostKindCache>>();
  const hostKindsFor = (req: object) => {
    let c = pageHostKinds.get(req);
    if (!c) {
      c = makeHostKindCache();
      pageHostKinds.set(req, c);
    }
    return c;
  };
  const isRefusedEgressUrl = async (target: string, req: object): Promise<boolean> => {
    const kind = await hostKindsFor(req)(target);
    // Non-http(s) targets are rejected separately by ALLOWED_NAV_PROTOCOLS.
    return isRefusedHostKind(kind, entryIsInternal);
  };
  // Fresh lookup, for checks after load: reusing the pre-navigation verdict
  // would let a host that rebound to an internal address pass.
  const isRefusedEgressUrlNow = async (target: string): Promise<boolean> =>
    isRefusedHostKind(await classifyUrlHost(target), entryIsInternal);
  const isRefusedServerAddress = (remoteIp: string): boolean => {
    const kind = classifyServerAddress(remoteIp);
    return kind === 'metadata' || (kind === 'internal' && !entryIsInternal);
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
            // eslint-disable-next-line no-param-reassign
            launchContext.launchOptions = {
              ...launchContext.launchOptions,
              ignoreHTTPSErrors: allowInsecureTls,
              ...playwrightDeviceDetailsObject,
              ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
              ...(process.env.OOBEE_DISABLE_BROWSER_DOWNLOAD && { acceptDownloads: false }),
              // asgard-0008: scoped per request below unless the operator
              // opted back into legacy send-everywhere headers.
              ...(!scopeOperatorHeaders && nonAuthHeaders && { extraHTTPHeaders: nonAuthHeaders }),
              ...(httpCredentials && { httpCredentials }),
            };
          },
        ],
        postPageCloseHooks: [getPostPageCloseHook(userDataDirectory)],
      },
      requestQueue,
      maxRequestRetries: 3,
      preNavigationHooks: [
        async ({ page, request }) => {
          if (!checkpointProgressTracker) {
            return;
          }

          navigationResponses.get(request)?.stop();
          const captureNavigationResponse = (response: Response) => {
            if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
              const navigationResponseCapture = navigationResponses.get(request);
              if (navigationResponseCapture) {
                navigationResponseCapture.response = response;
              }
            }
          };

          const stop = () => {
            page.off('response', captureNavigationResponse);
            page.off('close', stop);
            navigationResponses.delete(request);
          };

          navigationResponses.set(request, { stop });
          page.on('response', captureNavigationResponse);
          page.once('close', stop);
        },
        async ({ request }) => {
          if (!request.label?.startsWith(CLICK_PASS_LABEL_PREFIX)) {
            checkpointProgressTracker?.beginAttempt(request.url);
          }
        },
        // asgard-0008: preNavigationHooks applies its headers page-wide, so
        // when scoping it gets none. Authorization is attached per request for
        // the exact entry origin only (01a23ead-asgard-0001), the other
        // operator headers per request within the entry site.
        ...preNavigationHooks(scopeOperatorHeaders ? {} : extraHTTPHeaders),
        async ({ page }) => {
          if (!authHeader && !(scopeOperatorHeaders && nonAuthHeaders)) return;
          const ctx = page.context();
          if (scopedHeaderContexts.has(ctx)) return;
          scopedHeaderContexts.add(ctx);
          await addAuthRouteHandler(ctx, url, authHeader);
          if (scopeOperatorHeaders) await addScopedHeaderRoute(ctx, url, nonAuthHeaders);
        },
        // Renderer crashes are almost always OOM; let the controller shed load.
        async ({ page, request }) => {
          page.once('crash', () =>
            rateController.onRendererCrash(crawler.autoscaledPool, request.url),
          );
        },
        // Attach URL-scheme guards to each new BrowserContext the first time
        // Crawlee routes a request through it. Complements the up-front URL
        // filter below by catching in-page navigations (window.open,
        // form submissions, redirects) that would otherwise bypass the check.
        (() => {
          const routeSetupByContext = new WeakMap<BrowserContext, Promise<void>>();
          return async ({ page }: PlaywrightCrawlingContext) => {
            const ctx = page.context();
            // Every page must wait for interception before navigating, including
            // concurrent pages sharing a context that's still being configured.
            let routeReady = routeSetupByContext.get(ctx);
            if (!routeReady) {
              routeReady = addUrlGuardScript(ctx, { fallbackUrl: url, refuseNavigation: isRefusedEgressUrlNow });
              routeSetupByContext.set(ctx, routeReady);
            }
            await routeReady;
          };
        })(),
        async ({ request }) => {
          try {
            const parsed = new URL(request.url);
            if (!ALLOWED_NAV_PROTOCOLS.has(parsed.protocol)) {
              // Reject file://, javascript:, data:, etc. before navigation.
              request.skipNavigation = true;
              return;
            }
            if (await isRefusedEgressUrl(request.url, request)) {
              consoleLogger.warn(
                `Refusing to navigate to internal/metadata address: ${request.url}`,
              );
              request.skipNavigation = true;
              return;
            }
            const ext = parsed.pathname.toLowerCase().split('.').pop();
            if (ext && blackListedFileExtensions.includes(ext)) {
              request.skipNavigation = true;
            }
          } catch {
            request.skipNavigation = true;
          }
        },
      ],
      postNavigationHooks: [
        async crawlingContext => {
          // goto() can return null even when the document response was observed.
          const navigationResponseCapture = navigationResponses.get(crawlingContext.request);

          if (!crawlingContext.response && navigationResponseCapture?.response) {
            crawlingContext.response = navigationResponseCapture.response;
          }

          navigationResponseCapture?.stop();
          const { page, request, response } = crawlingContext;

          // A loaded DOM without its HTTP response is not evidence of success.
          // Retain an unknown failure for a later resume if neither source has it.
          if (
            checkpointProgressTracker &&
            !response &&
            !request.skipNavigation &&
            !request.label?.startsWith(CLICK_PASS_LABEL_PREFIX)
          ) {
            request.noRetry = true;
            throw new Error(`Missing HTTP navigation response for ${request.url}`);
          }

          // Blocked responses are recorded/retried without being scanned, so
          // there's nothing to wait for. Without this, every 403/429 paid the
          // full observer cap — serialised once the rate controller has
          // dropped concurrency to 1, that's 5s × every blocked URL × 2.
          const navStatus = response?.status();
          const isBlockedResponse = navStatus === 403 || navStatus === 429;

          try {
            if (!isBlockedResponse)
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

                    mutationCount += 1;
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
            if (err.message?.includes('was destroyed')) {
              return;
            }
            throw err;
          }

          let finalUrl = page.url();
          const requestLabelUrl = request.label;

          // to handle scenario where the redirected link is not within the scanning website
          const isLoadedUrlFollowStrategy = isFollowStrategy(finalUrl, requestLabelUrl, strategy);
          if (!isLoadedUrlFollowStrategy) {
            // Crawlee can drop this request before requestHandler runs, so record it here.
            urlsCrawled.notScannedRedirects.push({ fromUrl: requestLabelUrl, toUrl: finalUrl });
            recordUserExcluded(
              urlsCrawled,
              requestLabelUrl,
              0,
              finalUrl,
              checkpointProgressTracker,
            );
            finalUrl = requestLabelUrl;
          }

          const isRedirected = !areLinksEqual(finalUrl, requestLabelUrl);
          if (isRedirected && !isDisallowedInRobotsTxt(finalUrl)) {
            await enqueueUniqueRequest({ url: finalUrl, label: finalUrl });
          } else {
            request.skipNavigation = false;
          }
        },
      ],
      errorHandler: async ({ request, response }, error) => {
        if (checkpointProgressTracker?.failure) {
          request.noRetry = true;
          isAbortingScanNow = true;
          crawler.autoscaledPool?.abort();
          return;
        }

        if (!request.label?.startsWith(CLICK_PASS_LABEL_PREFIX)) {
          checkpointProgressTracker?.recordFailure(
            request.url,
            response?.status() ?? 0,
            error.message,
            request.loadedUrl || request.url,
          );
        }

        const msg = error?.message || '';
        if (msg.includes('ERR_BLOCKED_BY_CLIENT') || msg.includes('ERR_BLOCKED_BY_RESPONSE')) {
          request.noRetry = true;
        }
      },
      requestHandlerTimeoutSecs: 90, // Allow each page to be processed by up from default 60 seconds
      requestHandler: async ({
        page,
        request,
        response,
        crawler: activeCrawler,
        enqueueLinks,
        session,
      }) => {
        const pageStatusCode = response?.status();
        const pageMessage = response?.statusText() || '';
        const browserContext: BrowserContext = page.context();
        if (scanDiscovery) scanDiscovery.setPageLinkDiscoveryCompleted(request, false);
        const errorsBeforeRequest = urlsCrawled.error.length;
        const exclusionsBeforeRequest = urlsCrawled.userExcluded.length;
        try {
          // Blocked responses are recorded (or retried) below without being
          // scanned — don't spend the full page-stability budget on a WAF page.
          const earlyStatus = response?.status();
          if (earlyStatus !== 403 && earlyStatus !== 429) {
            const { mainThreadBusy } = await waitForPageLoaded(page);
            rateController.onPageLoad(mainThreadBusy, crawler.autoscaledPool);
          }
          let actualUrl = page.url() || request.loadedUrl || request.url;

          if (page.url() !== 'about:blank') {
            actualUrl = page.url();
          }

          // asgard-0005: the pre-nav check can't see 3xx targets or a DNS answer
          // that changes between our lookup and the browser's. Crawlee routes
          // Chrome through a local proxy (and FAMILY_DNS / CF Worker add a
          // SOCKS5 one), so serverAddr() is usually the proxy's 127.0.0.1 and
          // can't be trusted. Check every redirect hop and the final URL
          // (fresh DNS lookup each), plus the connected address only when the
          // connection was direct.
          if (response) {
            let refusedAt: string | null = null;
            for (const hopUrl of getResponseHopUrls(response, actualUrl)) {
              if (await isRefusedEgressUrlNow(hopUrl)) {
                refusedAt = hopUrl;
                break;
              }
            }
            if (!refusedAt) {
              const directIp = await getDirectServerAddr(response);
              if (directIp && isRefusedServerAddress(directIp)) refusedAt = directIp;
            }
            if (refusedAt) {
              consoleLogger.warn(
                `Refusing content from internal address ${refusedAt} (${actualUrl})`,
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
                metadata: STATUS_CODE_METADATA[1],
                httpStatusCode: 1,
              });
              return;
            }
          }

          if (actualUrl.startsWith('chrome-error:')) {
            const isSafeBrowsingBlock = !!process.env.GOOGLE_SAFE_BROWSING;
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
              metadata: isSafeBrowsingBlock ? STATUS_CODE_METADATA[3] : STATUS_CODE_METADATA[1],
              httpStatusCode: isSafeBrowsingBlock ? 3 : 1,
            });
            return;
          }

          // Second-pass requests: only do click-discovery, skip scanning
          if (request.label?.startsWith(CLICK_PASS_LABEL_PREFIX)) {
            // The duration check below is never reached for click-pass requests
            // (01a25b21-asgard-0003).
            if (scanDuration > 0 && Date.now() - crawlStartTime > scanDuration * 1000) {
              console.log(`Crawl duration of ${scanDuration}s exceeded. Aborting website crawl.`);
              durationExceeded = true;
              isAbortingScanNow = true;
              activeCrawler.autoscaledPool.abort();
              return;
            }
            await enqueueProcess(page, enqueueLinks, browserContext, request);
            return;
          }

          if (
            !isFollowStrategy(url, actualUrl, strategy) &&
            (isBlacklisted(actualUrl, blacklistedPatterns) || (isUrlPdf(actualUrl) && !isScanPdfs))
          ) {
            guiInfoLog(guiInfoStatusTypes.SKIPPED, {
              statusCode: pageStatusCode,
              message: pageMessage,
              numScanned: urlsCrawled.scanned.length,
              urlScanned: actualUrl,
            });
            recordUserExcluded(
              urlsCrawled,
              request.url,
              isBlacklisted(actualUrl, blacklistedPatterns) ? 0 : 1,
              actualUrl,
              checkpointProgressTracker,
            );
            return;
          }

          const hasExceededDuration =
            scanDuration > 0 && Date.now() - crawlStartTime > scanDuration * 1000;

          if (hasExceededDuration) {
            console.log(`Crawl duration of ${scanDuration}s exceeded. Aborting website crawl.`);
            durationExceeded = true;
            isAbortingScanNow = true;
            activeCrawler.autoscaledPool.abort();
            return;
          }

          // if URL has already been scanned
          if (scannedUrlSet.has(normUrl(request.url))) {
            await enqueueProcess(page, enqueueLinks, browserContext, request);
            return;
          }

          if (isDisallowedInRobotsTxt(request.url)) {
            recordUserExcluded(urlsCrawled, request.url, 4, request.url, checkpointProgressTracker);
            await enqueueProcess(page, enqueueLinks, browserContext, request);
            return;
          }

          // handle pdfs
          if (
            shouldSkipDueToUnsupportedContent(response, request.url) ||
            (request.skipNavigation && actualUrl === 'about:blank')
          ) {
            if (!isScanPdfs) {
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
                metadata: STATUS_CODE_METADATA[1],
                httpStatusCode: 1,
              });
              return;
            }
            // PDFs spend from the same page budget as HTML pages. The slot is
            // reserved now so concurrent downloads cannot overshoot, and given back
            // if the download does not end up scanned.
            if (!rateController.claimSlot()) return;
            const { pdfFileName, url: downloadedPdfUrl } = handlePdfDownload(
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
                    isAbortingScanNow = true;
                    activeCrawler.autoscaledPool?.abort();
                  }
                },
                onNotScanned: () => rateController.releaseSlot(),
              },
              allowInsecureTls,
            );

            uuidToPdfMapping[pdfFileName] = downloadedPdfUrl;
            return;
          }

          if (isBlacklistedFileExtensions(actualUrl, blackListedFileExtensions)) {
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
              metadata: STATUS_CODE_METADATA[1],
              httpStatusCode: 1,
            });
            return;
          }

          if (
            !isFollowStrategy(url, actualUrl, strategy) &&
            blacklistedPatterns &&
            isSkippedUrl(actualUrl, blacklistedPatterns)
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

            await enqueueProcess(page, enqueueLinks, browserContext, request);
            return;
          }

          if (isScanHtml) {
            // For deduplication, if the URL is redirected, we want to store the original URL and the redirected URL (actualUrl)
            const isRedirected = !areLinksEqual(actualUrl, request.url);

            // check if redirected link is following strategy (same-domain/same-hostname)
            const isLoadedUrlFollowStrategy = isFollowStrategy(actualUrl, request.url, strategy);
            if (isRedirected && !isLoadedUrlFollowStrategy) {
              urlsCrawled.notScannedRedirects.push({
                fromUrl: request.url,
                toUrl: actualUrl, // i.e. actualUrl
              });
              urlsCrawled.userExcluded.push({
                url: request.url,
                pageTitle: request.url,
                actualUrl,
                metadata: STATUS_CODE_METADATA[0],
                httpStatusCode: 0,
              });
              return;
            }

            const responseStatus = response?.status();
            if (responseStatus === 403 || responseStatus === 429) {
              const isRetry = request.userData?.rateLimitRetried === true;
              if (
                rateController.onFailure(responseStatus, activeCrawler.autoscaledPool, {
                  skipConcurrencyReduction: isRetry,
                })
              ) {
                consoleLogger.info(
                  `Aborting crawl: consecutive HTTP failures threshold reached (site may be rate-limiting). Successfully scanned ${urlsCrawled.scanned.length} pages.`,
                );
                isAbortingScanNow = true;
                activeCrawler.autoscaledPool?.abort();
              }
              // Retry once (at the back of the queue, after concurrency has
              // dropped) before recording the URL as blocked.
              if (!isRetry && !isAbortingScanNow) {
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
                metadata: STATUS_CODE_METADATA[responseStatus] || STATUS_CODE_METADATA[599],
                httpStatusCode: responseStatus,
              });
              return;
            }
            // Transient 5xx from load balancers / origin overload often resolves
            // on a second attempt. Re-enqueue once (mirrors the 403 pattern) so
            // a single flaky response doesn't drop the URL entirely. We do NOT
            // call rateController.onFailure here — 5xx isn't a rate-limit signal,
            // and halving concurrency for a transient upstream error would hurt
            // throughput on the rest of the crawl.
            const isTransient5xx =
              responseStatus === 500 ||
              responseStatus === 502 ||
              responseStatus === 503 ||
              responseStatus === 504;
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

            if (responseStatus && responseStatus >= 300) {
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
                metadata: STATUS_CODE_METADATA[responseStatus] || STATUS_CODE_METADATA[599],
                httpStatusCode: responseStatus,
              });
              return;
            }

            if (isAbortingScanNow) return;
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
              urlsCrawled.userExcluded.push({
                url: request.url,
                pageTitle: request.url,
                actualUrl: request.url,
                metadata: STATUS_CODE_METADATA[1],
                httpStatusCode: 1,
              });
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
              const onFrameNavigated = (frame: Frame) => {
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
                !isFollowStrategy(postScanUrl, request.url, strategy)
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
                return;
              }
            } catch (_) {
              // Page/context was destroyed during navigation — handled by outer catch
            }

            const normalizedRequestUrl = normUrl(request.url);
            const normalizedResolvedUrl = isRedirected ? normUrl(actualUrl) : normalizedRequestUrl;
            const duplicateRedirect = () =>
              isRedirected && scannedResolvedUrlSet.has(normalizedResolvedUrl);
            let pageSaveOutcome: PageSaveOutcome;

            if (checkpointProgressTracker) {
              const urlDeduplicationKeys: [string, string] = [
                `request:${normalizedRequestUrl}`,
                `resolved:${normalizedResolvedUrl}`,
              ];

              const isPageAlreadyScanned = () =>
                scannedUrlSet.has(normalizedRequestUrl) || duplicateRedirect();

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
                scannedResolvedUrlSet.add(normalizedResolvedUrl);
              };

              pageSaveOutcome = await rateController.saveCheckpointPageFindings(
                urlDeduplicationKeys,
                isPageAlreadyScanned,
                saveFindingsAndMarkScanned,
              );
            } else if (duplicateRedirect()) {
              pageSaveOutcome = 'duplicate';
            } else {
              pageSaveOutcome = rateController.claimSlot() ? 'saved' : 'full';
            }

            if (pageSaveOutcome === 'duplicate') {
              if (checkpointProgressTracker && scannedUrlSet.has(normalizedRequestUrl)) {
                await enqueueProcess(page, enqueueLinks, browserContext, request);
              } else {
                urlsCrawled.notScannedRedirects.push({ fromUrl: request.url, toUrl: actualUrl });
              }
              return;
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
                actualUrl: isRedirected ? actualUrl : request.url,
                pageTitle: results.pageTitle,
              });
              rateController.onSuccess(crawler.autoscaledPool);
              lastSuccessTime = Date.now();
              // Active handlers still finish discovery before the checkpoint is captured.
              recordCheckpointOutcome(request);
              if (rateController.isLimitReached()) {
                isAbortingScanNow = true;
                activeCrawler.autoscaledPool.abort();
              }
              if (isRedirected) {
                urlsCrawled.scannedRedirects.push({ fromUrl: request.url, toUrl: actualUrl });
                results.url = request.url;
                results.actualUrl = actualUrl;
              }
              if (!checkpointProgressTracker) {
                scannedUrlSet.add(normalizedRequestUrl);
                scannedResolvedUrlSet.add(normalizedResolvedUrl);
                await dataset.pushData(results);
              }
            }
          } else {
            recordUserExcluded(urlsCrawled, request.url, 0, actualUrl, checkpointProgressTracker);
          }

          if (followRobots)
            await getUrlsFromRobotsTxt(
              request.url,
              browser,
              userDataDirectory,
              extraHTTPHeaders,
              url,
            );
          await enqueueProcess(page, enqueueLinks, browserContext, request);
        } catch (e) {
          if (checkpointProgressTracker?.failure) {
            isAbortingScanNow = true;
            activeCrawler.autoscaledPool?.abort();
            throw e;
          }
          // asgard-0013: this recovery path used to leak a browser page on every
          // request that threw a non-`page.evaluate` error — the newPage() below
          // was never paired with a close(). Under a long crawl of adversarial
          // content that reliably throws, this accumulates renderer processes
          // until the host is starved. Wrap in try/finally so the page is
          // released regardless of what happens inside.
          let recoveryPage: Awaited<ReturnType<typeof browserContext.newPage>> | undefined;
          try {
            if (!e.message.includes('page.evaluate')) {
              // do nothing;
              guiInfoLog(guiInfoStatusTypes.ERROR, {
                statusCode: pageStatusCode,
                message: e instanceof Error ? e.message : String(e),
                numScanned: urlsCrawled.scanned.length,
                urlScanned: request.url,
              });

              recoveryPage = await browserContext.newPage();
              // asgard-0003 (2026-10-10 re-scan): this error-recovery
              // navigation re-requests request.url outside Crawlee's
              // request-queue-driven navigation path, so preNavigationHooks'
              // isRefusedEgressUrl check never runs for it. Apply the same
              // egress policy here before navigating.
              if (await isRefusedEgressUrl(request.url, request)) {
                consoleLogger.warn(
                  `Refusing error-recovery navigation to internal/metadata address: ${request.url}`,
                );
              } else {
                await recoveryPage.goto(request.url);

                await recoveryPage.route('**/*', async route => {
                  const interceptedRequest = route.request();
                  if (interceptedRequest.resourceType() === 'document') {
                    const interceptedRequestUrl = interceptedRequest
                      .url()
                      .replace(/(?<=&|\?)utm_.*?(&|$)/gim, '');
                    if (!isExcludedFromEnqueue(interceptedRequestUrl)) {
                      await enqueueUniqueRequest({
                        url: interceptedRequestUrl,
                        skipNavigation: isUrlPdf(interceptedRequest.url()),
                        label: interceptedRequestUrl,
                      });
                    }
                  }
                });
              }
            }
          } catch {
            // Recovery failed; Crawlee will retry the request automatically
          } finally {
            if (recoveryPage) {
              try {
                await recoveryPage.close();
              } catch {
                // page may already be closed / context torn down
              }
            }
          }

          // Rethrow so Crawlee retries (up to maxRequestRetries) and, once
          // retries are exhausted, failedRequestHandler records the URL as an
          // error. Swallowing here made the request look successful, so the URL
          // vanished from both scanned and unscanned lists. Skip the rethrow
          // when the page was already recorded as scanned (avoids a duplicate
          // scan on retry) or the crawl is aborting.
          const alreadyScanned = urlsCrawled.scanned.some(item => item.url === request.url);
          if (!isAbortingScanNow && !alreadyScanned) {
            throw e;
          }
        } finally {
          if (
            checkpointProgressTracker &&
            !checkpointProgressTracker.failure &&
            !request.label?.startsWith(CLICK_PASS_LABEL_PREFIX)
          ) {
            const pageError = urlsCrawled.error
              .slice(errorsBeforeRequest)
              .find(item => item.url === request.url);
            const excludedPage = urlsCrawled.userExcluded
              .slice(exclusionsBeforeRequest)
              .find(item => item.url === request.url);

            if (pageError) {
              checkpointProgressTracker.recordFailure(
                request.url,
                pageStatusCode ?? 0,
                pageError.metadata || 'Accessibility scan failed',
                pageError.actualUrl,
              );
            } else if (excludedPage) {
              if ((excludedPage.httpStatusCode ?? 0) >= 400) {
                checkpointProgressTracker.recordFailure(
                  request.url,
                  pageStatusCode ?? 0,
                  excludedPage.metadata || pageMessage,
                  excludedPage.actualUrl,
                );
              } else {
                checkpointProgressTracker.recordExclusion(
                  request.url,
                  pageStatusCode ?? 0,
                  excludedPage.metadata || 'Page excluded',
                  excludedPage.actualUrl,
                );
              }
            } else if (pageStatusCode && pageStatusCode >= 400) {
              checkpointProgressTracker.recordFailure(
                request.url,
                pageStatusCode,
                pageMessage || `HTTP ${pageStatusCode}`,
              );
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
        if (scanDuration > 0 && Date.now() - crawlStartTime > scanDuration * 1000) {
          durationExceeded = true;
          isAbortingScanNow = true;
          crawler.autoscaledPool?.abort();
        }
        if (isAbortingScanNow) {
          return;
        }
        if (!request.label?.startsWith(CLICK_PASS_LABEL_PREFIX)) {
          checkpointProgressTracker?.recordFailure(
            request.url,
            pageStatusCode ?? 0,
            pageMessage,
            request.loadedUrl || request.url,
          );
          recordCheckpointOutcome(request);
        }

        // Handle download-triggered navigation errors: Playwright throws
        // "Download is starting" when page.goto() hits a file download URL.
        // Crawlee retries 3 times (all fail) then lands here.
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
          isAbortingScanNow = true;
          crawler.autoscaledPool?.abort();
          return;
        }

        const timeSinceLastSuccess = Date.now() - lastSuccessTime;
        if (maxIdleMs > 0 && timeSinceLastSuccess > maxIdleMs) {
          consoleLogger.info(
            `Aborting crawl: no successful scan in ${Math.round(timeSinceLastSuccess / 1000)}s. Generating partial report with ${urlsCrawled.scanned.length} pages.`,
          );
          isAbortingScanNow = true;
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
            'Blocked by Safe Browsing',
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

  // Reset the idle timer right before crawler.run() so that pre-crawl setup
  // (browser pool warmup, robots.txt fetch, etc.) doesn't count against the
  // idle window.
  lastSuccessTime = Date.now();
  const idleCheckInterval = setInterval(() => {
    const timeSinceLastSuccess = Date.now() - lastSuccessTime;
    if (maxIdleMs > 0 && timeSinceLastSuccess > maxIdleMs) {
      consoleLogger.info(
        `Aborting crawl: no successful scan in ${Math.round(timeSinceLastSuccess / 1000)}s. Generating partial report with ${urlsCrawled.scanned.length} pages.`,
      );
      isAbortingScanNow = true;
      crawler.autoscaledPool?.abort();
    }
  }, 30_000);

  // Publish the crawler to the shutdown controller so a SIGTERM/SIGINT that
  // arrives during crawler.run() can abort the autoscaledPool. Without this,
  // the container's SIGKILL lands mid-write and produces a corrupted results.zip.
  registerCrawler(crawler);
  const stopEnforcer = startConcurrencyEnforcer(
    'domain',
    () => crawler.autoscaledPool,
    rateController,
  );
  // Real timer: the per-request check only runs after a successful navigation,
  // so failing or hanging requests could keep the crawl past the cap
  // (01a25a5c-asgard-0004).
  const deadlineTimer =
    scanDuration > 0
      ? setTimeout(
          () => {
            console.log(`Crawl duration of ${scanDuration}s exceeded. Aborting website crawl.`);
            durationExceeded = true;
            isAbortingScanNow = true;
            crawler.autoscaledPool?.abort();
          },
          Math.max(0, crawlStartTime + scanDuration * 1000 - Date.now()),
        )
      : null;
  try {
    if (remainingBudget > 0) {
      await crawler.run();
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    stopEnforcer();
    // Always unregister and clear the idle watchdog, even if crawler.run()
    // threw — otherwise the click-pass loop below could inherit a stale
    // reference or the interval could keep firing after the crawler exited.
    unregisterCrawler(crawler);
    clearInterval(idleCheckInterval);
    await scanCheckpoint?.waitForPublication();
    if (fromCrawlIntelligentSitemap && scanCheckpoint && crawler.autoscaledPool) {
      await scanCheckpoint.waitForIdle(crawler.autoscaledPool);
    }
  }
  // If we got here because of SIGTERM/SIGINT (not a natural finish), route
  // into the same partial-report finalization path that idle-abort and
  // duration-cap use. The `!isAbortingScanNow` guard on the click-pass loop
  // below then skips the extra passes.
  if (isShutdownRequested()) {
    isAbortingScanNow = true;
  }

  // Additional passes: keep re-visiting scanned seed-hostname pages for
  // click-discovery until no new pages are found or limits are reached.
  // Skip when called from intelligent sitemap — the domain phase is only meant
  // to discover new pages via <a> links, not re-click 3000+ already-scanned pages.
  if (!safeMode && !isAbortingScanNow && !durationExceeded && !fromCrawlIntelligentSitemap) {
    const seedHostname = new URL(url).hostname;
    const clickPassVisited = new Set<string>();
    let prevScannedCount: number;

    do {
      prevScannedCount = urlsCrawled.scanned.length;

      if (prevScannedCount >= maxRequestsPerCrawl) break;
      if (scanDuration > 0 && Date.now() - crawlStartTime > scanDuration * 1000) break;

      const seedHostnamePages = urlsCrawled.scanned
        .map(item => item.actualUrl || item.url)
        .filter(pageUrl => {
          try {
            return (
              isSameHostname(new URL(pageUrl).hostname, seedHostname) &&
              !clickPassVisited.has(pageUrl)
            );
          } catch {
            return false;
          }
        });

      if (seedHostnamePages.length === 0) break;

      let enqueued = 0;
      for (const pageUrl of seedHostnamePages) {
        if (urlsCrawled.scanned.length >= maxRequestsPerCrawl) break;
        if (scanDuration > 0 && Date.now() - crawlStartTime > scanDuration * 1000) break;

        clickPassVisited.add(pageUrl);
        try {
          const clickPassLabel = `${CLICK_PASS_LABEL_PREFIX}${pageUrl}`;
          if (!queuedUrlSet.has(clickPassLabel)) {
            queuedUrlSet.add(clickPassLabel);
            await requestQueue.addRequest({
              url: pageUrl,
              label: clickPassLabel,
              skipNavigation: false,
            });
            enqueued += 1;
          }
        } catch {
          // ignore enqueue errors
        }
      }

      if (enqueued === 0) break;

      lastSuccessTime = Date.now();
      const clickPassIdleCheck = setInterval(() => {
        const timeSinceLastSuccess = Date.now() - lastSuccessTime;
        if (maxIdleMs > 0 && timeSinceLastSuccess > maxIdleMs) {
          consoleLogger.info(
            `Aborting crawl: no successful scan in ${Math.round(timeSinceLastSuccess / 1000)}s. Generating partial report with ${urlsCrawled.scanned.length} pages.`,
          );
          isAbortingScanNow = true;
          crawler.autoscaledPool?.abort();
        }
      }, 30_000);
      // Same register/unregister pattern as the initial run — each click-pass
      // iteration reuses the crawler instance and re-publishes it so a signal
      // during this pass can still abort the pool cleanly.
      registerCrawler(crawler);
      const stopClickPassEnforcer = startConcurrencyEnforcer(
        'domain-clickpass',
        () => crawler.autoscaledPool,
        rateController,
      );
      // Real deadline timer for this pass: the first run's timer was cleared, and
      // click-pass requests can run long without hitting a per-request check
      // (01a25b21-asgard-0003).
      const clickPassDeadlineTimer =
        scanDuration > 0
          ? setTimeout(
              () => {
                console.log(`Crawl duration of ${scanDuration}s exceeded. Aborting website crawl.`);
                durationExceeded = true;
                isAbortingScanNow = true;
                crawler.autoscaledPool?.abort();
              },
              Math.max(0, crawlStartTime + scanDuration * 1000 - Date.now()),
            )
          : null;
      try {
        await crawler.run();
      } finally {
        if (clickPassDeadlineTimer) clearTimeout(clickPassDeadlineTimer);
        stopClickPassEnforcer();
        unregisterCrawler(crawler);
        clearInterval(clickPassIdleCheck);
        await scanCheckpoint?.waitForPublication();
      }
      if (durationExceeded) break;
      // Break out of the do/while explicitly on shutdown. Without the break,
      // the loop condition (`urlsCrawled.scanned.length > prevScannedCount`)
      // might still be true after a signal-triggered abort, and we'd start
      // another pass instead of proceeding to finalization.
      if (isShutdownRequested()) {
        isAbortingScanNow = true;
        break;
      }

      // Stop looping if no new pages were discovered in this pass
    } while (urlsCrawled.scanned.length > prevScannedCount);
  }

  if (checkpointProgressTracker?.failure) throw checkpointProgressTracker.failure;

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
      await Promise.all(pdfResults.map(result => doPdfScreenshots(randomToken, result)));
    }

    // push results for each pdf document to key value store
    await Promise.all(pdfResults.map(result => dataset.pushData(result)));
  }

  if (!fromCrawlIntelligentSitemap) {
    if (scanCheckpoint) {
      await scanCheckpoint.finish(crawler.autoscaledPool);
    } else if (scanDiscovery) {
      const snapshot = await scanDiscovery.saveState();
      const queueState = snapshot.queues[0];
      consoleLogger.info(
        `Discovery state saved: queue=${queueState.name}, handledRequests=${queueState.handledRequests}, pendingRequests=${queueState.pendingRequests}, path=${scanDiscovery.statePath}.`,
      );
    }
    guiInfoLog(guiInfoStatusTypes.COMPLETED, {});
  }

  if (scanDuration > 0) {
    const elapsed = Math.round((Date.now() - crawlStartTime) / 1000);
    console.log(`Crawl ended after ${elapsed}s. Limit: ${scanDuration}s.`);
  }
  return { urlsCrawled, durationExceeded };
};

export default crawlDomain;
