/* eslint-env browser */
import { Configuration } from 'crawlee';
import {
  createCrawleeSubFolders,
  splitAuthHeaders,
  addAuthRouteHandler,
  addScopedHeaderRoute,
  getOperatorHeaderScope,
  hasCredentialHeaders,
} from './commonCrawlerFunc.js';
import { cleanUpAndExit, getStoragePath, register, registerSoftClose } from '../utils.js';
import constants, {
  getIntermediateScreenshotsPath,
  guiInfoStatusTypes,
  UrlsCrawled,
} from '../constants/constants.js';
import { DEBUG, initNewPage, log } from './custom/utils.js';
import { consoleLogger, guiInfoLog } from '../logs.js';
import { ViewportSettingsClass } from '../combine.js';
import { addUrlGuardScript } from './guards/urlGuard.js';
import { egressProxyNetError, withEgressProxy } from './guards/egressProxy.js';
import {
  classifyUrlHost,
  getBrowserToRun,
  getPlaywrightLaunchOptions,
  initModifiedUserAgent,
  isEntryInternal,
  isRefusedHostKind,
  launchPersistentSafeContext,
  clonedProfileHasCookies,
} from '../constants/common.js';
import { BrowserTypes } from '../constants/constants.js';
import type { CustomFlowOverlayScope } from '../types/scanCustomFlow.js';

// Export of classes

export class ProcessPageParams {
  scannedIdx: number;
  blacklistedPatterns: string[] | null;
  includeScreenshots: boolean;
  dataset: any;
  intermediateScreenshotsPath: string;
  urlsCrawled: UrlsCrawled;
  randomToken: string;
  customFlowLabel?: string;
  stopAll?: () => Promise<void>;
  entryUrl!: string;
  strategy: string;
  maxPagesToScan?: number;
  overlayScope?: CustomFlowOverlayScope;
  useExtensionOverlayUi?: boolean;
  extensionSessionOrigin?: string;

  constructor(
    scannedIdx: number,
    blacklistedPatterns: string[] | null,
    includeScreenshots: boolean,
    dataset: any,
    intermediateScreenshotsPath: string,
    urlsCrawled: UrlsCrawled,
    randomToken: string,
  ) {
    this.scannedIdx = scannedIdx;
    this.blacklistedPatterns = blacklistedPatterns;
    this.includeScreenshots = includeScreenshots;
    this.dataset = dataset;
    this.intermediateScreenshotsPath = intermediateScreenshotsPath;
    this.urlsCrawled = urlsCrawled;
    this.randomToken = randomToken;
  }
}

export interface RunCustomControls {
  stop: () => Promise<void>;
  focus: () => Promise<void>;
}

export interface RunCustomHooks {
  onReady?: (controls: RunCustomControls) => void | Promise<void>;
  exitOnError?: boolean;
}

const runCustom = async (
  url: string,
  randomToken: string,
  browserToRun: string,
  userDataDirectory: string,
  viewportSettings: ViewportSettingsClass,
  blacklistedPatterns: string[] | null,
  includeScreenshots: boolean,
  initialCustomFlowLabel?: string,
  extraHTTPHeaders?: Record<string, string>,
  hooks?: RunCustomHooks,
  maxPagesToScan?: number,
  overlayOptions?: {
    overlayScope?: CustomFlowOverlayScope;
    useExtensionOverlayUi?: boolean;
    extensionSessionOrigin?: string;
  },
) => {
  // Crawlee keeps the storage client/manager on a process-global Configuration.
  // Programmatic callers such as the VS Code extension run multiple scans in the
  // same Node process, so force each scan to open its own result directory.
  const storagePath = getStoragePath(randomToken);
  const crawleeConfig = Configuration.getGlobalConfig();
  process.env.CRAWLEE_STORAGE_DIR = storagePath;
  crawleeConfig.set('storageClientOptions', { localDataDirectory: storagePath });
  crawleeConfig.storageManagers.clear();

  const urlsCrawled = new UrlsCrawled();
  const { dataset } = await createCrawleeSubFolders(randomToken);
  const intermediateScreenshotsPath = getIntermediateScreenshotsPath(randomToken);
  const processPageParams = new ProcessPageParams(
    0, // scannedIdx
    blacklistedPatterns,
    includeScreenshots,
    dataset,
    intermediateScreenshotsPath,
    urlsCrawled,
    randomToken,
  );

  processPageParams.entryUrl = url;
  processPageParams.maxPagesToScan = maxPagesToScan;
  processPageParams.overlayScope = overlayOptions?.overlayScope;
  processPageParams.useExtensionOverlayUi = overlayOptions?.useExtensionOverlayUi;
  processPageParams.extensionSessionOrigin = overlayOptions?.extensionSessionOrigin;

  if (initialCustomFlowLabel && initialCustomFlowLabel.trim()) {
    processPageParams.customFlowLabel = initialCustomFlowLabel.trim();
  }

  const pagesDict = {};
  const pageClosePromises = [];

  let launchedContext: { close: () => Promise<unknown> } | undefined;
  try {
    // Only the browser type is needed; the context below uses userDataDirectory,
    // so don't clone the user's profile cookies as a side effect.
    const { browserToRun: resolvedBrowserToRun } = getBrowserToRun(
      randomToken,
      browserToRun as BrowserTypes,
      false,
      { cloneProfile: false },
    );
    const deviceConfig = viewportSettings.playwrightDeviceDetailsObject;
    const hasCustomViewport = !!deviceConfig;
    const rawDevice = (deviceConfig || {}) as Record<string, unknown>;
    const { userAgent: deviceUserAgent, ...contextDeviceOptions } = rawDevice;

    await initModifiedUserAgent(resolvedBrowserToRun, viewportSettings.playwrightDeviceDetailsObject);

    const baseLaunchOptions = getPlaywrightLaunchOptions(resolvedBrowserToRun);

    // Merge base args with custom flow specific args
    const baseArgs = baseLaunchOptions.args || [];
    const customArgs = hasCustomViewport ? ['--window-size=1920,1040'] : ['--start-maximized'];
    const mergedArgs = [
      ...baseArgs.filter(a => !a.startsWith('--window-size') && a !== '--start-maximized'),
      ...customArgs,
    ];

    const { authHeader, nonAuthHeaders, httpCredentials } = splitAuthHeaders(extraHTTPHeaders, url);

    // Never send caller-supplied credentials to a server whose certificate
    // couldn't be validated. Leaving ignoreHTTPSErrors:true when Basic /
    // Authorization headers are attached lets an on-path attacker present
    // any certificate, complete the TLS handshake, and capture the
    // configured secret. Preserve the "scan sites with broken certs"
    // ergonomics for credential-less scans, but hold TLS validation ON
    // whenever the context carries credentials AND require the operator
    // to explicitly opt into insecure TLS via OOBEE_ALLOW_INSECURE_TLS
    // — silent disable of TLS validation is what the scanner flagged.
    // A cloned profile with copied cookies counts too (01a263a3-asgard-0002).
    const hasCredentials =
      !!authHeader ||
      !!httpCredentials ||
      hasCredentialHeaders(nonAuthHeaders) ||
      clonedProfileHasCookies(userDataDirectory);
    const allowInsecureTls =
      !hasCredentials &&
      ['1', 'true', 'yes'].includes(
        String(process.env.OOBEE_ALLOW_INSECURE_TLS || '').toLowerCase(),
      );
    if (hasCredentials) {
      consoleLogger.info(
        '[runCustom] Credentials detected — enforcing TLS certificate validation for this scan',
      );
    }

    // A file:// entry is operator-local content and may reach loopback/intranet hosts.
    const ssrfProtection = /^(1|true|yes)$/i.test(process.env.OOBEE_SSRF_PROTECTION ?? '');
    const entryIsInternal =
      !ssrfProtection && (/^(file:|[a-z]:[\\/])/i.test(url) || (await isEntryInternal(url)));
    // The route guard only sees the first URL of a request and never sees
    // WebSockets; the egress proxy checks every connection, redirect hops included.
    const egressLaunchOptions = await withEgressProxy(baseLaunchOptions, entryIsInternal);

    const context = await launchPersistentSafeContext(userDataDirectory, {
      ...egressLaunchOptions,
      args: mergedArgs,
      headless: false,
      ignoreHTTPSErrors: allowInsecureTls,
      serviceWorkers: 'block' as const,
      viewport: null,
      ...(hasCustomViewport ? contextDeviceOptions : {}),
      userAgent: process.env.OOBEE_USER_AGENT || (deviceUserAgent as string | undefined),
      // asgard-0007: non-Authorization operator headers are attached per
      // request within the entry URL's scope (addScopedHeaderRoute), not
      // context-wide, so cross-origin requests never receive them.
      ...(getOperatorHeaderScope() === 'all' && nonAuthHeaders && { extraHTTPHeaders: nonAuthHeaders }),
      ...(httpCredentials && { httpCredentials }),
    });
    launchedContext = context;

    if (getOperatorHeaderScope() !== 'all') {
      await addScopedHeaderRoute(context, url, nonAuthHeaders);
    }
    if (authHeader) {
      await addAuthRouteHandler(context, url, authHeader);
    }

    register(context);

    processPageParams.stopAll = async () => {
      try {
        await context.close().catch(() => {});
      } catch {}
    };

    // For handling closing playwright browser and continue generate artifacts etc
    registerSoftClose(processPageParams.stopAll);

    // Same navigation egress policy as crawlDomain, with a fresh lookup per
    // navigation: metadata is always refused; internal hosts are refused when
    // the entry is public or OOBEE_SSRF_PROTECTION is on.
    addUrlGuardScript(context, {
      fallbackUrl: url,
      allowChromeErrors: !!process.env.GOOGLE_SAFE_BROWSING,
      refuseNavigation: async (target: string) =>
        isRefusedHostKind(await classifyUrlHost(target), entryIsInternal),
    });

    // Persistent Chrome always opens an initial about:blank page. If context.pages()
    // is briefly empty right after launch, wait for that initial page rather than
    // calling context.newPage() — with viewport: null + --start-maximized, newPage()
    // spawns a second window and the original about:blank is left orphaned.
    let page = context.pages().find(existingPage => !existingPage.isClosed());
    if (!page) {
      page = await context
        .waitForEvent('page', { timeout: 5000 })
        .catch(() => undefined);
    }
    if (!page) {
      page = await context.newPage();
    }

    // Close any extra pages (stray about:blank windows) that came up during launch.
    for (const other of context.pages()) {
      if (other !== page && !other.isClosed()) {
        await other.close().catch(() => {});
      }
    }

    await initNewPage(page, pageClosePromises, processPageParams, pagesDict);

    // Detection of new page
    context.on('page', async newPage => {
      try {
        await initNewPage(newPage, pageClosePromises, processPageParams, pagesDict);
      } catch (e) {
        log(`Error initializing new page: ${e}`);
      }
    });

    const entryResponse = await page.goto(url, { timeout: 0 });
    const proxyNetError = egressProxyNetError(entryResponse);
    if (proxyNetError) throw new Error(`page.goto: net::${proxyNetError} at ${url}`);
    if (hooks?.onReady) {
      const focusBrowser = async () => {
        const pages = context.pages().filter(existingPage => !existingPage.isClosed());
        const targetPage = pages[pages.length - 1] || page;
        if (!targetPage || targetPage.isClosed()) return;

        await targetPage.bringToFront();
        await targetPage.evaluate(() => window.focus()).catch(() => {});
      };
      await hooks.onReady({
        stop: processPageParams.stopAll!,
        focus: focusBrowser,
      });
    }

    // to execute and wait for all pages to close
    // idea is for promise to be pending until page.on('close') detected
    const allPagesClosedPromise = async promises =>
      Promise.all(promises)
        // necessary to recheck as during time of execution, more pages added
        .then(() => {
          if (Object.keys(pagesDict).length > 0) {
            return allPagesClosedPromise(promises);
          }

          return Promise.resolve(true);
        });

    // Race the page-close wait against context 'close'. When the caller sends
    // SIGUSR1 (or otherwise triggers softCloseBrowserAndContext), context.close()
    // tears the browser down; individual pages may not fire their own 'close'
    // event before the context is gone. Without this race, pageClosePromises
    // stays pending, this await never resolves, and Node exits the process with
    // code 13 ("Unfinished Top-Level Await") from cli.ts's top-level await.
    const contextClosedPromise = new Promise<true>(resolve => {
      context.once('close', () => resolve(true));
    });

    await Promise.race([allPagesClosedPromise(pageClosePromises), contextClosedPromise]);
  } catch (error) {
    log(`PLAYWRIGHT EXECUTION ERROR ${error}`);
    // Close the headed browser before callers (scanCustomFlow) release their
    // single-flight lock and delete the session's results directory.
    await launchedContext?.close().catch(() => {});
    // Default to propagating the error when hooks are provided (library
    // consumers), so we don't kill the caller's process. CLI callers do not
    // pass hooks and continue to receive the historical cleanUpAndExit path.
    const propagate = hooks?.exitOnError === false || (!!hooks && hooks.exitOnError !== true);
    if (propagate) {
      throw error;
    }
    await cleanUpAndExit(1, randomToken, true);
  }

  guiInfoLog(guiInfoStatusTypes.COMPLETED, {});
  return {
    urlsCrawled,
    customFlowLabel: processPageParams.customFlowLabel,
  };
};

export default runCustom;
