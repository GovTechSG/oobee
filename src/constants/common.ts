/* eslint-disable consistent-return */
/* eslint-disable no-console */
/* eslint-disable camelcase */
/* eslint-disable no-use-before-define */
import validator from 'validator';
import { JSDOM } from 'jsdom';
import * as cheerio from 'cheerio';
import crawlee, { EnqueueStrategy, Request } from 'crawlee';
import { parseString } from 'xml2js';
import fs from 'fs';
import path from 'path';
import url, { fileURLToPath, pathToFileURL } from 'url';
import safe from 'safe-regex';
import * as https from 'https';
import os from 'os';
import mime from 'mime';
import { Minimatch } from 'minimatch';
import { globSync, GlobOptionsWithFileTypesFalse } from 'glob';
import { LaunchOptions, Locator, Page, chromium, devices, webkit } from 'playwright';
import printMessage from '../printMessage.js';
import constants, {
  getDefaultChromeDataDir,
  getDefaultEdgeDataDir,
  getDefaultChromiumDataDir,
  ScannerTypes,
  BrowserTypes,
  FileTypes,
  getEnumKey,
  isRunningInContainer,
} from './constants.js';
import { consoleLogger } from '../logs.js';
import {
  isUrlPdf,
  splitAuthHeaders,
  addAuthRouteHandler,
  makeHeaderScopeMatcher,
  getOperatorHeaderScope,
  addScopedHeaderRoute,
  hasCredentialHeaders,
} from '../crawlers/commonCrawlerFunc.js';
import {
  cleanUpAndExit,
  isFollowStrategy,
  randomThreeDigitNumberString,
  register,
} from '../utils.js';
import { Answers, Data } from '../index.js';
import { DeviceDescriptor } from '../types/types.js';
import { tc } from '../i18n/cliText.js';
import { getProxyInfo, proxyInfoToResolution, ProxySettings } from '../proxyService.js';
import { ensureAndInjectSafeBrowsing, getSafeBrowsingIgnoredArgs } from '../safeBrowsingProfile.js';
import { waitForMainThreadIdleInPage } from '../crawlers/custom/waitForMainThreadIdleInPage.js';
import { addUrlGuardScript } from '../crawlers/guards/urlGuard.js';
import { readSettledContent, settleClientRedirects } from '../settleNavigation.js';

// validateDirPath validates a provided directory path
// returns null if no error
export const validateDirPath = (dirPath: string): string => {
  if (typeof dirPath !== 'string') {
    return 'Please provide string value of directory path.';
  }

  try {
    fs.accessSync(dirPath);
    if (!fs.statSync(dirPath).isDirectory()) {
      return 'Please provide a directory path.';
    }

    return null;
  } catch {
    return 'Please ensure path provided exists.';
  }
};

export class RES {
  status: number;
  httpStatus?: number;
  url: string;
  content: string;
  constructor(res?: Partial<RES>) {
    if (res) {
      Object.assign(this, res);
    }
  }
}

export const validateCustomFlowLabel = (customFlowLabel: string) => {
  const containsReserveWithDot = constants.reserveFileNameKeywords.some(char =>
    customFlowLabel.toLowerCase().includes(`${char.toLowerCase()}.`),
  );
  const containsForbiddenCharacters = constants.forbiddenCharactersInDirPath.some(char =>
    customFlowLabel.includes(char),
  );
  const exceedsMaxLength = customFlowLabel.length > 80;

  if (containsForbiddenCharacters) {
    const displayForbiddenCharacters = constants.forbiddenCharactersInDirPath
      .toString()
      .replaceAll(',', ' , ');
    return {
      isValid: false,
      errorMessage: tc('messages.labelForbiddenChars', { chars: displayForbiddenCharacters }),
    };
  }
  if (exceedsMaxLength) {
    return { isValid: false, errorMessage: tc('messages.labelTooLong') };
  }
  if (containsReserveWithDot) {
    const displayReserveKeywords = constants.reserveFileNameKeywords
      .toString()
      .replaceAll(',', ' , ');
    return {
      isValid: false,
      errorMessage: tc('messages.labelReservedKeywords', { keywords: displayReserveKeywords }),
    };
  }
  return { isValid: true };
};

// validateFilePath validates a provided file path
// returns null if no error
export const validateFilePath = (filePath: string, cliDir: string) => {
  if (typeof filePath !== 'string') {
    throw new Error('Please provide string value of file path.');
  }

  const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(cliDir, filePath);
  try {
    fs.accessSync(absolutePath);
    if (!fs.statSync(absolutePath).isFile()) {
      throw new Error('Please provide a file path.');
    }

    if (path.extname(absolutePath) !== '.txt') {
      throw new Error('Please provide a file with txt extension.');
    }

    return absolutePath;
  } catch {
    throw new Error(`Please ensure path provided exists and writable: ${absolutePath}`);
  }
};

export const getBlackListedPatterns = (
  blacklistedPatternsFilename: string | null,
): string[] | null => {
  let exclusionsFile = null;
  if (blacklistedPatternsFilename) {
    exclusionsFile = blacklistedPatternsFilename;
  } else if (fs.existsSync('exclusions.txt')) {
    exclusionsFile = 'exclusions.txt';
  }

  if (!exclusionsFile) {
    return null;
  }

  const rawPatterns = fs.readFileSync(exclusionsFile).toString();
  const blacklistedPatterns = rawPatterns
    .split('\n')
    .map(p => p.trim())
    .filter(p => p !== '');

  const unsafe = blacklistedPatterns.filter(pattern => !safe(pattern));
  if (unsafe.length > 0) {
    const unsafeExpressionsError = `Unsafe expressions detected: ${unsafe} Please revise ${exclusionsFile}`;
    throw new Error(unsafeExpressionsError);
  }

  return blacklistedPatterns;
};

export const isBlacklistedFileExtensions = (url: string, blacklistedFileExtensions: string[]) => {
  const urlExtension = url.split('.').pop();
  return blacklistedFileExtensions.includes(urlExtension);
};

const document = new JSDOM('').window;

const httpsAgent = new https.Agent({
  // Run in environments with custom certificates
  rejectUnauthorized: false,
  keepAlive: true,
});

export const messageOptions = {
  border: false,
  marginTop: 2,
  marginBottom: 2,
};

const urlOptions = {
  // http and https for normal scans, file for local file scan
  protocols: ['http', 'https', 'file'],
  require_protocol: true,
  require_tld: false,
  require_host: false,
  // being explicit; fragments/queries are fine for local files
  allow_fragments: true,
  allow_query_components: true,
};

const queryCheck = (s: string) => document.createDocumentFragment().querySelector(s);
export const isSelectorValid = (selector: string): boolean => {
  try {
    queryCheck(selector);
  } catch {
    return false;
  }
  return true;
};

// Don't sanitise for now as we have changed the logic for URL validation / local file scan
// Only use this when we find characters to validate against
const blackListCharacters = '';

export const validateXML = (content: string): { isValid: boolean; parsedContent: string } => {
  let isValid: boolean;
  let parsedContent: string;
  parseString(content, (_err, result) => {
    if (result) {
      isValid = true;
      parsedContent = result;
    } else {
      isValid = false;
    }
  });
  return { isValid, parsedContent };
};

export const validateTXT = (content: string): { isValid: boolean } => {
  // Strip HTML tags first — browsers wrap .txt files in HTML when fetched via Playwright
  const plainText = content.replace(/<[^>]+>/g, '\n');
  const lines = plainText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  // Allow http, https and relative paths (starting with /) for txt sitemaps, as some sitemaps use relative paths and some txt sitemaps are fetched as HTML by Playwright
  const urlPattern = /^(https?:\/\/|\/)[^\s]+$/i;
  return { isValid: lines.some(line => urlPattern.test(line)) };
};

export const isSkippedUrl = (pageUrl: string, whitelistedDomains: string[]) => {
  const matched =
    whitelistedDomains.filter(p => {
      const pattern = p.replace(/[\n\r]+/g, '');

      // is url
      if (pattern.startsWith('http') && pattern === pageUrl) {
        return true;
      }

      // is regex (default)
      return new RegExp(pattern).test(pageUrl);
    }).length > 0;

  return matched;
};

export const getFileSitemap = (filePath: string): string | null => {
  if (filePath.startsWith('file:///')) {
    if (os.platform() === 'win32') {
      filePath = filePath.match(/^file:\/\/\/([A-Z]:\/[^?#]+)/)?.[1];
    } else {
      filePath = filePath.match(/^file:\/\/(\/[^?#]+)/)?.[1];
    }
  }

  filePath = convertToFilePath(filePath);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  const file = fs.readFileSync(filePath, 'utf8');
  const isLocalFileScan = isSitemapContent(file);
  return isLocalFileScan || file !== undefined ? filePath : null;
};

export const getUrlMessage = (scanner: ScannerTypes): string => {
  switch (scanner) {
    case ScannerTypes.WEBSITE:
    case ScannerTypes.CUSTOM:
    case ScannerTypes.INTELLIGENT:
      return tc('interactive.urlWebsite');
    case ScannerTypes.SITEMAP:
      return tc('interactive.urlSitemap');
    case ScannerTypes.LOCALFILE:
      return tc('interactive.urlLocalFile');
    default:
      return tc('interactive.invalidOption');
  }
};

/** User-facing message for a failed checkUrl() status, in the CLI language. */
export const getUrlCheckMessage = (status: number, httpStatus?: number, lang?: string): string => {
  const key = Object.keys(constants.urlCheckStatuses).find(
    k => constants.urlCheckStatuses[k].code === status && 'message' in constants.urlCheckStatuses[k],
  );
  if (!key) return tc('urlCheck.unknown', undefined, lang);
  if (key === 'errorStatusReceived' && httpStatus) {
    return tc('urlCheck.errorStatusReceivedCode', { code: httpStatus }, lang);
  }
  return tc(`urlCheck.${key}`, undefined, lang);
};

export const isInputValid = (inputString: string): boolean => {
  if (!validator.isEmpty(inputString)) {
    const removeBlackListCharacters = validator.escape(inputString);

    if (validator.isAscii(removeBlackListCharacters)) {
      return true;
    }
  }

  return false;
};

export const sanitizeUrlInput = (url: string): { isValid: boolean; url: string } => {
  // Sanitize that there is no blacklist characters
  const sanitizeUrl = validator.blacklist(url, blackListCharacters);
  if (url.toLowerCase().startsWith('file://') || validator.isURL(sanitizeUrl, urlOptions)) {
    return { isValid: true, url: sanitizeUrl };
  }
  return { isValid: false, url: sanitizeUrl };
};

const isAllowedContentType = (ct: string): boolean => {
  const c = (ct || '').toLowerCase();
  return (
    c.startsWith('text/html') || // html
    c.startsWith('application/xhtml+xml') || // xhtml
    c.startsWith('text/plain') || // txt
    c.startsWith('application/xml') || // xml
    c.startsWith('text/xml') || // xml (alt)
    c.startsWith('application/pdf') // pdf
  );
};

export const checkUrlConnectivityWithBrowser = async (
  url: string,
  browserToRun: string,
  clonedDataDir: string,
  playwrightDeviceDetailsObject: DeviceDescriptor,
  extraHTTPHeaders: Record<string, string>,
) => {
  const res = new RES();

  const data = sanitizeUrlInput(url);
  if (!data.isValid) {
    res.status = constants.urlCheckStatuses.invalidUrl.code;
    return res;
  }

  // STEP 1: For local file scans
  let contentType = '';
  const protocol = new URL(url).protocol;

  if (protocol !== 'http:' && protocol !== 'https:') {
    try {
      const filePath = fileURLToPath(url);
      const stat = fs.statSync(filePath);

      if (!stat.isFile()) {
        res.status = constants.urlCheckStatuses.notALocalFile.code;
        return res;
      }

      const statusCode = 200;
      contentType = mime.getType(filePath) || 'application/octet-stream';

      if (!isAllowedContentType(contentType)) {
        res.status = constants.urlCheckStatuses.notASupportedDocument.code;
        return res;
      }

      // Short-circuit for pdfs
      if (contentType.includes('pdf')) {
        res.status = constants.urlCheckStatuses.success.code;
        res.httpStatus = statusCode;
        res.url = url;
        res.content = '%PDF-'; // Avoid putting the binary in memory
        return res;
      }
    } catch (e) {
      consoleLogger.info(`Local file check failed: ${e.message}`);
      res.status = constants.urlCheckStatuses.systemError.code;
      return res;
    }
  }

  // Ensure Accept header for non-html content fallback — use a local copy to avoid
  // mutating the caller's extraHTTPHeaders object (which is later checked by crawlers
  // to decide whether to enable preNavigationHooks header rewriting).
  const localHeaders = { ...extraHTTPHeaders };
  localHeaders.Accept ||= 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

  await initModifiedUserAgent(browserToRun, playwrightDeviceDetailsObject, clonedDataDir);

  let browserContext;
  let browserInstance;
  // Status of the last main-frame document response. Chrome can abort
  // navigation with net::ERR_HTTP_RESPONSE_CODE_FAILURE (e.g. 4xx/5xx with an
  // empty body), so page.goto() throws and never returns the Response.
  let mainFrameStatus: number | undefined;
  let blockedHop: string | null = null;


  const rawDevice = (playwrightDeviceDetailsObject || {}) as Record<string, unknown>;
  const {
    viewport,
    isMobile,
    hasTouch,
    userAgent: deviceUserAgent,
    ...restDevice
  } = rawDevice;

  // Every connection the check makes (redirect hops, sub-resources, workers)
  // goes through the DNS-checking egress proxy, as for the robots/sitemap
  // fetches and the crawlers.
  const entryIsInternal = /^https?:/i.test(url) && (await isEntryInternal(url));
  const { egressProxyNetError } = await import('../crawlers/guards/egressProxy.js');
  const launchOptions = await getEgressLaunchOptions(browserToRun, entryIsInternal);

  const { authHeader, nonAuthHeaders, httpCredentials } = splitAuthHeaders(localHeaders, url);

  // Never send caller-supplied credentials — Basic or any other Authorization
  // header (e.g. Bearer tokens) — over a session that ignores TLS validation:
  // an on-path attacker could present any certificate, complete the TLS
  // handshake, and capture the configured secret. Hold TLS validation ON
  // whenever the context carries credentials of any kind; credential-less
  // scans only get the permissive default if the operator explicitly opts
  // in via OOBEE_ALLOW_INSECURE_TLS.
  const hasCredentials =
    !!authHeader || !!httpCredentials || hasCredentialHeaders(nonAuthHeaders);
  const ignoreHTTPSErrors =
    !hasCredentials &&
    ['1', 'true', 'yes'].includes(String(process.env.OOBEE_ALLOW_INSECURE_TLS || '').toLowerCase());

  // Operator headers (Cookie, API keys, ...) are attached per request inside
  // the entry URL's scope; only the harmless Accept default stays context-wide.
  const headerScope = getOperatorHeaderScope();
  let contextHeaders: Record<string, string> | null = nonAuthHeaders;
  let scopedHeaders: Record<string, string> | null = null;
  if (nonAuthHeaders && headerScope !== 'all') {
    const { Accept: accept, ...rest } = nonAuthHeaders;
    const acceptIsDefault = !extraHTTPHeaders?.Accept;
    contextHeaders = acceptIsDefault && accept ? { Accept: accept } : null;
    scopedHeaders = acceptIsDefault ? rest : nonAuthHeaders;
    if (Object.keys(scopedHeaders).length === 0) scopedHeaders = null;
  }

  const contextOptions: Record<string, unknown> = {
    ...restDevice,
    ...(contextHeaders && { extraHTTPHeaders: contextHeaders }),
    ...(httpCredentials && { httpCredentials }),
    ignoreHTTPSErrors,
    ...(process.env.OOBEE_DISABLE_BROWSER_DOWNLOAD && { acceptDownloads: false }),
  };

  // Keep UA emulation explicitly.
  contextOptions.userAgent = process.env.OOBEE_USER_AGENT || (deviceUserAgent as string | undefined);

  const launchPersistent = async (effectiveLaunchOptions: LaunchOptions) => {
    browserContext = await launchPersistentSafeContext(clonedDataDir, {
      ...effectiveLaunchOptions,
      ...contextOptions,
    });
    register(browserContext);
  };

  const launchEphemeral = async (effectiveLaunchOptions: LaunchOptions) => {
    browserInstance = await constants.launcher.launch(effectiveLaunchOptions);
    register(browserInstance as unknown as { close: () => Promise<void> });
    browserContext = await browserInstance.newContext(contextOptions);
  };

  const launchBrowserContext = async (effectiveLaunchOptions: LaunchOptions) => {
    // A persistent context needs a profile dir; without one go straight to ephemeral.
    if (process.env.CRAWLEE_HEADLESS === '1' && clonedDataDir) {
      try {
        await launchPersistent(effectiveLaunchOptions);
      } catch (error) {
        // Fallback to ephemeral context if persistent context fails (e.g. protocol errors)
        // More prone to falling back here when running localFile scans
        consoleLogger.warn(`Persistent context launch failed, retrying with ephemeral context: ${error.message}`);
        await launchEphemeral(effectiveLaunchOptions);
      }
    } else {
      await launchEphemeral(effectiveLaunchOptions);
    }
  };

  try {
    await launchBrowserContext(launchOptions);
  } catch (err) {
    printMessage([`Unable to launch browser\n${err}`], messageOptions);
    res.status = constants.urlCheckStatuses.browserError.code;
    return res;
  }

  try {
    // Only enable generic Authorization header routing interception broadly if
    // a non-Basic Bearer auth string is heavily relied upon, thereby bypassing
    // performance warnings inside the check checkUrl phase for typical public scans
    if (authHeader && !httpCredentials) {
      await addAuthRouteHandler(browserContext, url, authHeader);
    }
    await addScopedHeaderRoute(browserContext, url, scopedHeaders);

    // Sub-resources and navigations in every frame are classified before they
    // are sent. Registered after the credential routes so it runs before them,
    // and before the hop route below so that route still records blockedHop.
    // chrome-error: is allowed so a failed hop is classified below, not restored.
    addUrlGuardScript(browserContext, {
      fallbackUrl: url,
      allowChromeErrors: true,
      refuseNavigation: (target: string) => isRefusedRedirectTarget(url, target),
    });

    // Abort refused client-side hops (meta refresh, location changes) before the
    // request leaves; the post-settle checks below only refuse after the fact.
    // Server 3xx hops are not routed and are still caught by those checks.
    await browserContext.route('**/*', async (route: any, request: any) => {
      const target = request.url();
      if (
        request.isNavigationRequest() &&
        /^https?:/i.test(target) &&
        target !== url &&
        (await isRefusedRedirectTarget(url, target))
      ) {
        blockedHop ||= target;
        await route.abort('blockedbyclient');
        return;
      }
      await route.fallback();
    });

    const page = await browserContext.newPage();

    // Block native Chrome download UI
    try {
      const cdp = await browserContext.newCDPSession(page as any);
      await cdp.send('Page.setDownloadBehavior', { behavior: 'deny' });
    } catch (e) {
      consoleLogger.info(`Unable to set download deny: ${(e as Error).message}`);
    }


    // STEP 2: Navigate (follows server-side redirects)
    page.once('download', () => {
      res.status = constants.urlCheckStatuses.notASupportedDocument.code;
      return res;
    });

    page.on('response', (r: any) => {
      try {
        if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) {
          mainFrameStatus = r.status();
        }
      } catch {
        // frame detached / page closed — ignore
      }
    });

    // Follow client-side redirects (meta refresh, JS location changes, window.open)
    // until the main frame stops navigating, instead of guessing with a fixed delay.
    let entryResponse;
    const settled = await settleClientRedirects(browserContext, page, async () => {
      entryResponse = await page.goto(url, { timeout: 15000, waitUntil: 'domcontentloaded' });
      return entryResponse;
    });
    const settledPage = settled.page;
    const response = settled.finalResponse ?? entryResponse;

    if (blockedHop) {
      consoleLogger.info(
        `Connectivity check refused: ${url} reached internal address ${blockedHop}`,
      );
      res.status = constants.urlCheckStatuses.systemError.code;
      return res;
    }

    if (!response) throw new Error('No response from navigation');
    const proxyNetError = egressProxyNetError(response);
    if (proxyNetError) throw new Error(`page.goto: net::${proxyNetError} at ${url}`);

    const finalUrl = settledPage.url();
    // A client redirect whose target failed leaves the page on chrome-error://;
    // classify it like a failed goto() in the catch block below.
    if (settled.failedNavigation && !/^https?:/i.test(finalUrl)) {
      throw new Error(`Client-side redirect failed: ${settled.failedNavigation}`);
    }

    // asgard-0001: the connectivity check follows server/JS/meta redirects and
    // its final URL becomes the crawl seed. A public entry URL must not be able
    // to redirect us onto an internal/loopback/metadata address, otherwise the
    // seed (and crawlDomain's entryIsInternal flag) is silently flipped.
    // Checks every redirect hop and the final URL; the connected address only
    // when the connection was direct (behind FAMILY_DNS / CF Worker / proxy it
    // is the proxy's address and would refuse every public site).
    // Client-side hops never go through response.redirectedFrom(), so vet every
    // requested main-frame URL (including failed ones) and every document response.
    let refusedAt: string | null = null;
    for (const hopUrl of settled.requestedUrls) {
      if (await isRefusedRedirectTarget(url, hopUrl)) {
        refusedAt = hopUrl;
        break;
      }
    }
    for (const hop of [...new Set([entryResponse, ...settled.responses, response].filter(Boolean))]) {
      if (refusedAt) break;
      refusedAt = await isRefusedNavigation(url, hop, hop === response ? finalUrl : undefined);
    }
    if (refusedAt) {
      consoleLogger.info(`Connectivity check refused: ${url} reached internal address ${refusedAt}`);
      res.status = constants.urlCheckStatuses.systemError.code;
      return res;
    }

    const finalStatus = response.status();
    const headers = response.headers();
    contentType = headers['content-type'] || '';

    if (!isAllowedContentType(contentType)) {
      res.status = constants.urlCheckStatuses.notASupportedDocument.code;
      return res;
    }

    res.httpStatus = finalStatus;
    res.url = finalUrl;

    if (finalStatus === 401) {
      res.status = constants.urlCheckStatuses.unauthorised.code;
    } else if (finalStatus >= 200 && finalStatus < 400) {
      res.status = constants.urlCheckStatuses.success.code;
    } else if (finalStatus === 405 || finalStatus === 501) {
      // Some origins 405/501 but the browser-rendered page is still reachable after client redirects.
      // As a last resort, consider DOM presence as success if we actually have a document.
      const hasDOM = await settledPage.evaluate(() => !!document && !!document.documentElement);
      res.status = hasDOM
        ? constants.urlCheckStatuses.success.code
        : constants.urlCheckStatuses.systemError.code;
    } else if (finalStatus >= 400) {
      // The server answered with an error status (e.g. 403 from a WAF/CDN or
      // IP allowlist). Report the actual code instead of a generic system error.
      res.status = constants.urlCheckStatuses.errorStatusReceived.code;
    } else {
      res.status = constants.urlCheckStatuses.systemError.code;
    }

    // Content handling
    if (contentType.includes('pdf') || contentType.includes('octet-stream')) {
      res.content = '%PDF-'; // avoid binary in memory / download
    } else {
      res.content = await readSettledContent(settledPage);
    }
  } catch (error) {
    if (blockedHop) {
      consoleLogger.info(
        `Connectivity check refused: ${url} reached internal address ${blockedHop}`,
      );
      res.status = constants.urlCheckStatuses.systemError.code;
    } else if (error.message.includes('net::ERR_INVALID_AUTH_CREDENTIALS')) {
      res.status = constants.urlCheckStatuses.unauthorised.code;
    } else if (error.message.includes('net::ERR_NAME_NOT_RESOLVED')) {
      res.status = constants.urlCheckStatuses.cannotBeResolved.code;
    } else if (error.message.includes('net::ERR_CONNECTION_REFUSED')) {
      res.status = constants.urlCheckStatuses.connectionRefused.code;
    } else if (error.message.includes('net::ERR_TIMED_OUT')) {
      res.status = constants.urlCheckStatuses.timedOut.code;
    } else if (error.message.includes('net::ERR_SSL_PROTOCOL_ERROR')) {
      res.status = constants.urlCheckStatuses.sslProtocolError.code;
    } else if (
      error.message.includes('net::ERR_BLOCKED_BY_CLIENT') ||
      error.message.includes('net::ERR_BLOCKED_BY_RESPONSE')
    ) {
      res.status = constants.urlCheckStatuses.blockedByClient.code;
    } else if (
      error.message.includes('net::ERR_HTTP_RESPONSE_CODE_FAILURE') &&
      mainFrameStatus === 401
    ) {
      res.httpStatus = mainFrameStatus;
      res.status = constants.urlCheckStatuses.unauthorised.code;
    } else if (
      error.message.includes('net::ERR_HTTP_RESPONSE_CODE_FAILURE') ||
      (mainFrameStatus !== undefined && mainFrameStatus >= 400)
    ) {
      if (mainFrameStatus !== undefined) res.httpStatus = mainFrameStatus;
      res.status = constants.urlCheckStatuses.errorStatusReceived.code;
    } else {
      consoleLogger.error(error);
      res.status = constants.urlCheckStatuses.systemError.code;
    }
  } finally {
    await browserContext?.close();
    if (browserInstance) {
      await browserInstance.close();
    }
  }

  return res;
};

export const isPdfContent = (content: Buffer | string): boolean => {
  let header: string;
  if (Buffer.isBuffer(content)) {
    header = content.toString('utf8', 0, 5);
  } else {
    header = content.substring(0, 5);
  }
  return header === '%PDF-';
};

export const isSitemapContent = (content: string) => {
  const { isValid } = validateXML(content);
  if (isValid) {
    return true;
  }

  const regexForHtml = new RegExp('<(?:!doctype html|html|head|body)+?>', 'gmi');
  // asgard-0010 (2026-10-12 re-scan): the previous pattern
  // `<(?:urlset|sitemapindex|feed|rss)+?.*>` combines a lazy one-or-more
  // group with a trailing `.*>` — on a long run of
  // urlset/sitemapindex/feed/rss tokens with no closing `>`, the engine
  // expands the group one repetition at a time and re-scans `.*` on every
  // attempt, which is O(n^2) on attacker-sized malformed input (content here
  // is unvalidated — validateXML already returned isValid=false by this
  // point). Rewritten as a possessive-style check: match the literal open
  // tag once (no repeated alternation group) and allow at most a bounded run
  // of non-'>' characters before the closing bracket, so there is no
  // backtracking group left to blow up regardless of input length.
  const regexForXmlSitemap = new RegExp('<(?:urlset|sitemapindex|feed|rss)\\b[^>]{0,2000}>', 'gmi');
  if (content.match(regexForHtml) && content.match(regexForXmlSitemap)) {
    // is an XML sitemap wrapped in a HTML document
    return true;
  }
  const { isValid: isTxtSitemap } = validateTXT(content);
  if (isTxtSitemap) {
    // treat this as a txt sitemap (plain text or browser-wrapped with HTML)
    return true;
  }
  // is HTML webpage
  return false;
};

export const checkUrl = async (
  scanner: ScannerTypes,
  url: string,
  browser: string,
  clonedDataDir: string,
  playwrightDeviceDetailsObject: DeviceDescriptor,
  extraHTTPHeaders: Record<string, string>,
  fileTypes: FileTypes,
) => {
  let urlToCheck = url;

  if (scanner === ScannerTypes.LOCALFILE) {
    if (!isFilePath(url)) {
      const res = new RES();
      res.status = constants.urlCheckStatuses.notALocalFile.code;
      return res;
    }

    if (!url.toLowerCase().startsWith('file://')) {
      urlToCheck = pathToFileURL(path.resolve(url)).toString();
    }
  }

  const res = await checkUrlConnectivityWithBrowser(
    urlToCheck,
    browser,
    clonedDataDir,
    playwrightDeviceDetailsObject,
    extraHTTPHeaders,
  );

  // If response is 200 (meaning no other code was set earlier)
  if (res.status === constants.urlCheckStatuses.success.code) {
    // Check if document is pdf type
    const isPdf = isPdfContent(res.content);

    // Check if only HTML document is allowed to be scanned
    if (fileTypes === FileTypes.HtmlOnly && isPdf) {
      res.status = constants.urlCheckStatuses.notASupportedDocument.code;

      // Check if only PDF document is allowed to be scanned
    } else if (fileTypes === FileTypes.PdfOnly && !isPdf) {
      res.status = constants.urlCheckStatuses.notAPdf.code;

      // Check if sitemap is expected
    } else if (scanner === ScannerTypes.SITEMAP) {
      const isSitemap = isSitemapContent(res.content);

      if (!isSitemap) {
        res.status = constants.urlCheckStatuses.notASitemap.code;
      }
    }

    // else proceed as normal
  }

  return res;
};

const isEmptyObject = (obj: object): boolean => !Object.keys(obj).length;

export const parseHeaders = (header?: string): Record<string, string> => {
  // parse HTTP headers from string
  if (!header) return {};
  const headerValues = header.split(', ');
  const allHeaders: Record<string, string> = {};
  headerValues.map((headerValue: string) => {
    const headerValuePair = headerValue.split(/ (.*)/s);
    if (headerValuePair.length < 2) {
      printMessage(
        [
          `Invalid value for authorisation request header. Please provide valid keywords in the format: "<header> <value>". For multiple authentication headers, please provide the keywords in the format:  "<header> <value>, <header2> <value2>, ..." .`,
        ],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    allHeaders[headerValuePair[0]] = headerValuePair[1]; // {"header": "value", "header2": "value2", ...}
  });
  return allHeaders;
};

export const prepareData = async (argv: Answers): Promise<Data> => {
  if (isEmptyObject(argv)) {
    throw Error('No inputs should be provided');
  }
  let {
    scanner,
    headless,
    url,
    deviceChosen,
    customDevice,
    viewportWidth,
    maxpages,
    strategy,
    isLocalFileScan = argv.scanner === ScannerTypes.LOCALFILE,
    browserToRun,
    nameEmail,
    customFlowLabel,
    specifiedMaxConcurrency,
    fileTypes,
    blacklistedPatternsFilename,
    additional,
    metadata,
    followRobots,
    header,
    safeMode,
    exportDirectory,
    zip,
    ruleset,
    generateJsonFiles,
    scanDuration,
    finalUrl,
  } = argv;

  const extraHTTPHeaders = parseHeaders(header);

  // Set default username and password for basic auth
  let username = '';
  let password = '';

  // If a file path is provided
  if (isFilePath(url)) {
    // Set is as local file scan if not already so
    isLocalFileScan = true;

    // path.resolve treats "file:///abs/path" as relative (no leading "/") and joins
    // it with cwd, producing "<cwd>/file:/abs/path". Strip the file:// wrapper
    // first so we resolve a real path.
    url = convertLocalFileToPath(url);

    // Convert to absolute path
    url = path.resolve(url);

    // Convert to file:// URL
    url = convertPathToLocalFile(url);
  } else {
    // Check URL for basic auth embedded and move it to extraHTTPHeaders
    const temp = new URL(url);
    username = temp.username;
    password = temp.password;

    if (username !== '' || password !== '') {
      extraHTTPHeaders.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    }

    temp.username = '';
    temp.password = '';
    url = temp.toString();
  }

  // Keep browser-resolved URL (if provided by pre-check flow) as canonical entry URL.
  // For local file paths, keep using the normalized `url` value below.
  const resolvedEntryUrl = finalUrl && !isFilePath(finalUrl) ? finalUrl : url;

  // construct filename for scan results
  const [date, time] = new Date().toLocaleString('sv').replaceAll(/-|:/g, '').split(' ');
  const domain = isLocalFileScan ? path.basename(url) : new URL(url).hostname;

  // Constrain the label to the same character class getStoragePath accepts
  // ([A-Za-z0-9._-]) so non-ASCII inputs (CJK, Cyrillic, accented Latin, etc.)
  // don't produce a randomToken that later trips assertSafeRandomToken.
  const sanitisedLabel = customFlowLabel
    ? `_${customFlowLabel.replaceAll(' ', '_').replace(/[^A-Za-z0-9._-]/g, '_')}`
    : '';
  let resultFilename: string;
  const randomThreeDigitNumber = randomThreeDigitNumberString();
  // domain may be a hostname (ASCII, punycode-encoded for IDNs) or a local
  // filename which can contain arbitrary characters — normalize it too.
  const sanitisedDomain = domain.replace(/[^A-Za-z0-9._-]/g, '_');
  resultFilename = `${date}_${time}${sanitisedLabel}_${sanitisedDomain}_${randomThreeDigitNumber}`;

  // Set exported directory
  if (exportDirectory) {
    constants.exportDirectory = path.join(exportDirectory, resultFilename);
  }

  // Creating the playwrightDeviceDetailObject
  deviceChosen =
    customDevice === 'Desktop' || customDevice === 'Mobile' ? customDevice : deviceChosen;

  const playwrightDeviceDetailsObject = getPlaywrightDeviceDetailsObject(
    deviceChosen,
    customDevice,
    viewportWidth,
  );

  const { browserToRun: resolvedBrowser, clonedBrowserDataDir } = getBrowserToRun(
    resultFilename,
    browserToRun,
    true,
  );
  browserToRun = resolvedBrowser;

  const resolvedUserDataDirectory = getClonedProfilesWithRandomToken(browserToRun, resultFilename);

  if (followRobots) {
    constants.robotsTxtUrls = {};
    await getUrlsFromRobotsTxt(url, browserToRun, resolvedUserDataDirectory, extraHTTPHeaders);
  }

  constants.userDataDirectory = resolvedUserDataDirectory;
  constants.randomToken = resultFilename;

  return {
    type: scanner,
    url,
    entryUrl: resolvedEntryUrl,
    isHeadless: headless,
    deviceChosen,
    customDevice,
    viewportWidth,
    playwrightDeviceDetailsObject,
    maxRequestsPerCrawl: maxpages || constants.maxRequestsPerCrawl,
    strategy:
      strategy === 'same-hostname' ? EnqueueStrategy.SameHostname
      : strategy === 'ignore' ? EnqueueStrategy.All
      : EnqueueStrategy.SameDomain,
    isLocalFileScan,
    browser: browserToRun,
    nameEmail,
    customFlowLabel,
    specifiedMaxConcurrency,
    randomToken: resultFilename,
    fileTypes: FileTypes[getEnumKey(FileTypes, fileTypes) as keyof typeof FileTypes],
    blacklistedPatternsFilename,
    includeScreenshots: !(additional === 'none'),
    metadata,
    followRobots,
    extraHTTPHeaders,
    safeMode,
    userDataDirectory: resolvedUserDataDirectory,
    zip,
    ruleset,
    generateJsonFiles,
    scanDuration,
  };
};

// robots.txt comes from the scanned site, so its rules are compiled once with
// brace and extglob expansion off (brace groups expand exponentially) and
// bounded in number and length.
const ROBOTS_MATCH_OPTIONS = { nobrace: true, noext: true, nocomment: true, nonegate: true };
const MAX_ROBOTS_RULES = 2000;
const MAX_ROBOTS_RULE_LENGTH = 2048;

const addRobotsRules = (
  target: Minimatch[],
  toPatterns: (rule: string) => string[],
  rule: string,
): boolean => {
  if (rule.length > MAX_ROBOTS_RULE_LENGTH) return false;
  for (const pattern of toPatterns(rule)) {
    if (target.length >= MAX_ROBOTS_RULES) return false;
    target.push(new Minimatch(pattern, ROBOTS_MATCH_OPTIONS));
  }
  return true;
};

export const getUrlsFromRobotsTxt = async (
  url: string,
  browserToRun: string,
  userDataDirectory: string,
  extraHTTPHeaders: Record<string, string>,
  // asgard-0002 (2026-10-09 re-scan): the operator's full headers (including
  // Authorization) used to be sent to whatever origin `url` resolves to. Under
  // the default same-domain crawl strategy `url` is the page currently being
  // scanned — which can be a sibling subdomain, not the operator's entry URL —
  // so the credential was reaching hosts the operator never targeted directly.
  // Pin header scoping to the operator's actual entry URL, defaulting to `url`
  // itself for callers (prepareData, intelligent-sitemap) where the robots.txt
  // IS for the entry URL's own origin.
  entryUrl: string = url,
): Promise<void> => {
  if (!constants.robotsTxtUrls) return;

  const domain = new URL(url).origin;
  if (constants.robotsTxtUrls[domain]) return;
  const robotsUrl = domain.concat('/robots.txt');

  let robotsTxt: string;
  try {
    robotsTxt = await getRobotsTxtViaPlaywright(
      robotsUrl,
      browserToRun,
      userDataDirectory,
      extraHTTPHeaders,
      entryUrl,
    );
    consoleLogger.info(`Fetched robots.txt from ${robotsUrl}`);
  } catch (e) {
    // if robots.txt is not found, do nothing
    consoleLogger.info(`Unable to fetch robots.txt from ${robotsUrl}`);
  }

  if (!robotsTxt) {
    constants.robotsTxtUrls[domain] = {};
    return;
  }

  const lines = robotsTxt.split(/\r?\n/);
  let shouldCapture = false;
  const disallowedUrls: Minimatch[] = [];
  const allowedUrls: Minimatch[] = [];
  let truncated = false;

  // Returns 1–2 minimatch glob patterns for a single robots.txt path pattern.
  // Two patterns are returned for bare paths (no trailing wildcard) so that
  // both the exact URL and all child paths are blocked, matching robots.txt
  // prefix semantics.
  const sanitisePattern = (pattern: string): string[] => {
    const directoryRegex = /^\/(?:[^?#/]+\/)*[^?#]*$/;
    const subdirWildcardRegex = /\/\*\//g;
    const filePathRegex = /^\/(?:[^\/]+\/)*[^\/]+\.[a-zA-Z0-9]{1,6}$/;

    if (subdirWildcardRegex.test(pattern)) {
      pattern = pattern.replace(subdirWildcardRegex, '/**/');
    }

    // Query-string patterns (e.g. /faq?faqItem= or /faq/?faq&faqItem=):
    // '?' is the query separator in robots.txt but a single-char wildcard in
    // minimatch. Escape it to a literal match and append '*' so any query
    // value after the stated prefix is also blocked.
    if (pattern.includes('?')) {
      return [domain + pattern.replace('?', '\\?') + '*'];
    }

    if (pattern.match(directoryRegex) && !pattern.match(filePathRegex)) {
      if (pattern.endsWith('*')) {
        // e.g. /ebook/* → /ebook/** (already covers all children)
        return [domain + pattern.concat('*')];
      } else {
        // Bare path (e.g. /subscription/unsubscribe): robots.txt blocks the
        // exact URL *and* every descendant. minimatch's '/**' glob does not
        // match the bare path itself (no trailing slash), so we emit both the
        // exact-path pattern and a children glob.
        const base = domain + pattern;
        const children = domain + (pattern.endsWith('/') ? pattern : pattern + '/') + '**';
        return [base, children];
      }
    }
    return [domain + pattern];
  };

  for (const line of lines) {
    if (line.toLowerCase().startsWith('user-agent: *')) {
      shouldCapture = true;
    } else if (line.toLowerCase().startsWith('user-agent:') && shouldCapture) {
      break;
    } else if (shouldCapture && line.toLowerCase().startsWith('disallow:')) {
      let disallowed = line.substring('disallow: '.length).trim();
      if (disallowed) {
        truncated = !addRobotsRules(disallowedUrls, sanitisePattern, disallowed) || truncated;
      }
    } else if (shouldCapture && line.toLowerCase().startsWith('allow:')) {
      let allowed = line.substring('allow: '.length).trim();
      if (allowed) {
        truncated = !addRobotsRules(allowedUrls, sanitisePattern, allowed) || truncated;
      }
    }
  }
  if (truncated) consoleLogger.warn(`Ignored oversized or excess rules in ${robotsUrl}`);
  constants.robotsTxtUrls[domain] = { disallowedUrls, allowedUrls };
};

const getRobotsTxtViaPlaywright = async (
  robotsUrl: string,
  browser: string,
  userDataDirectory: string,
  extraHTTPHeaders: Record<string, string>,
  entryUrl: string,
): Promise<string> => {
  let robotsDataDir = '';
  let browserContext;
  let browserInstance;

  // asgard-0002 (2026-10-09 re-scan): this fetch only ever navigates to
  // `robotsUrl` itself (no subresources), so scoping can be computed once up
  // front instead of via a per-request route handler. Authorization is only
  // sent when robotsUrl is the exact entry origin (matches addAuthRouteHandler's
  // same-origin rule elsewhere); other headers (Cookie, X-Api-Key, ...) are
  // sent only when robotsUrl is within the entry URL's configured scope
  // (site/origin/all, per OOBEE_SCOPE_HEADERS_TO_ORIGIN / OOBEE_UNSCOPED_OPERATOR_HEADERS).
  const scopedHeaders = ((): Record<string, string> | undefined => {
    if (!extraHTTPHeaders || Object.keys(extraHTTPHeaders).length === 0) return undefined;
    const inScope = makeHeaderScopeMatcher(entryUrl);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(extraHTTPHeaders)) {
      if (k.toLowerCase() === 'authorization') {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(robotsUrl).origin === new URL(entryUrl).origin;
        } catch {
          sameOrigin = false;
        }
        if (sameOrigin) out[k] = v;
      } else if (inScope(robotsUrl)) {
        out[k] = v;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  })();

  // Bug in Chrome which causes browser pool crash when userDataDirectory is set in non-headless mode
  if (process.env.CRAWLEE_HEADLESS === '1') {
    // Create robots own user data directory else SingletonLock: File exists (17) with crawlDomain or crawlSitemap's own browser
    robotsDataDir = path.join(userDataDirectory, 'robots');
    if (!fs.existsSync(robotsDataDir)) {
      fs.mkdirSync(robotsDataDir, { recursive: true });
    }
  }

  try {
    // asgard-0007: robots.txt is fetched for whatever origin is being scanned,
    // including intranet/localhost/Tailscale targets, so a blanket internal-IP
    // refusal (asgard's patch) would silently drop robots rules for those scans.
    // Instead: never touch metadata space, and refuse an internal server only
    // when the robots origin itself is public — that is the redirect / DNS
    // rebinding pivot. Throwing is safe: callers treat it as "no robots.txt".
    if (await isLinkLocalOrMetadataUrl(robotsUrl)) {
      throw new Error('Refusing robots.txt fetch targeting a link-local/metadata address');
    }
    const originIsInternal = await isEntryInternal(robotsUrl);
    // Redirect hops and anything the response loads go through the egress proxy and guard.
    const robotsLaunchOptions = await getEgressLaunchOptions(browser, originIsInternal);
    if (process.env.CRAWLEE_HEADLESS === '1') {
      browserContext = await launchPersistentSafeContext(robotsDataDir, {
        ...robotsLaunchOptions,
        javaScriptEnabled: false,
        ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
      });
      register(browserContext);
    } else {
      // In headful mode, avoid launchPersistentContext with custom user data dir to prevent "Browser window not found"
      browserInstance = await constants.launcher.launch(robotsLaunchOptions);
      register(browserInstance as unknown as { close: () => Promise<void> });

      browserContext = await browserInstance.newContext({
        javaScriptEnabled: false,
        ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
      });
    }
    addUrlGuardScript(browserContext, {
      fallbackUrl: robotsUrl,
      refuseNavigation: (target: string) => isRefusedRedirectTarget(robotsUrl, target),
    });

    // Headers go only on the first request to robotsUrl itself. Context-wide
    // extraHTTPHeaders, and route.continue() header overrides, are also sent
    // on every redirect hop, including a cross-site one. So that request is
    // fetched with maxRedirects: 0 and fulfilled; the browser then follows any
    // 3xx itself as a new request without the headers. If the direct fetch
    // fails (e.g. a PAC-only proxy), the browser retries it without them.
    if (scopedHeaders) {
      const robotsHref = new URL(robotsUrl).href;
      await browserContext.route('**/*', async route => {
        const request = route.request();
        if (request.url() !== robotsHref || request.redirectedFrom()) {
          await route.fallback();
          return;
        }
        let fetched;
        try {
          fetched = await route.fetch({
            headers: { ...request.headers(), ...scopedHeaders },
            maxRedirects: 0,
          });
        } catch {
          await route.continue();
          return;
        }
        await route.fulfill({ response: fetched });
      });
    }

    const page = await browserContext.newPage();
    const response = await page.goto(robotsUrl, { waitUntil: 'networkidle', timeout: 30000 });
    // Redirect hops + direct-connection address (proxy-safe; see isRefusedNavigation).
    for (const hopUrl of getResponseHopUrls(response, page.url())) {
      if (await isRefusedRedirectTarget(robotsUrl, hopUrl)) {
        throw new Error(`Refusing robots.txt redirected to internal address ${hopUrl}`);
      }
    }
    const remoteIp = await getDirectServerAddr(response);
    if (remoteIp) {
      const kind = classifyServerAddress(remoteIp);
      if (kind === 'metadata' || (kind === 'internal' && !originIsInternal)) {
        throw new Error(`Refusing robots.txt body served from internal address ${remoteIp}`);
      }
    }
    const robotsTxt: string | null = await page.evaluate(() => document.body.textContent);
    return robotsTxt;
  } catch (e) {
    consoleLogger.error(`Error fetching robots.txt: ${(e as Error).message}`);
    throw e;
  } finally {
    await browserContext?.close();
    if (browserInstance) {
      await browserInstance.close();
    }
  }
};

export const getSitemapsFromRobotsTxt = async (
  url: string,
  browser: string,
  userDataDirectory: string,
  extraHTTPHeaders: Record<string, string>,
): Promise<string[]> => {
  const domain = new URL(url).origin;
  const robotsUrl = domain.concat('/robots.txt');

  let robotsTxt: string;
  try {
    robotsTxt = await getRobotsTxtViaPlaywright(robotsUrl, browser, userDataDirectory, extraHTTPHeaders, url);
  } catch (e) {
    consoleLogger.info(`Unable to fetch robots.txt from ${robotsUrl} for sitemap discovery`);
    return [];
  }

  if (!robotsTxt) return [];

  // robots.txt is attacker-controlled: keep unique http(s) entries up to a cap
  // (01a25a5c-asgard-0003).
  const MAX_ROBOTS_SITEMAPS = 50;
  const sitemaps: string[] = [];
  const seen = new Set<string>();
  const lines = robotsTxt.split(/\r?\n/);
  for (const line of lines) {
    if (line.toLowerCase().startsWith('sitemap:')) {
      const sitemapUrl = line.substring('sitemap:'.length).trim();
      if (sitemapUrl && /^https?:\/\//i.test(sitemapUrl) && !seen.has(sitemapUrl)) {
        seen.add(sitemapUrl);
        sitemaps.push(sitemapUrl);
        if (sitemaps.length >= MAX_ROBOTS_SITEMAPS) break;
      }
    }
  }
  return sitemaps;
};

export const isDisallowedInRobotsTxt = (url: string): boolean => {
  if (!constants.robotsTxtUrls) return;

  const domain = new URL(url).origin;
  if (constants.robotsTxtUrls[domain]) {
    const { disallowedUrls = [], allowedUrls = [] } = constants.robotsTxtUrls[domain];
    const isDisallowed = disallowedUrls.some((rule: Minimatch) => rule.match(url));
    const isAllowed = allowedUrls.some((rule: Minimatch) => rule.match(url));
    return isDisallowed && !isAllowed;
  }
  return false;
};

// Reject hostnames pointing at private, loopback, or link-local address
// space. Used to guard the recursive sitemap fetch against a hostile
// server listing ``http://169.254.169.254/latest/meta-data/...`` (cloud
// metadata) or ``http://127.0.0.1/...`` (loopback) as a child sitemap.
// Both IP literals and DNS names are handled: for names we resolve via
// the OS resolver and check every returned address. Failure to resolve
// is not fatal — the subsequent page.goto() will handle DNS errors —
// but if any resolved address falls in a blocked range we refuse.
//
// The ranges are split in two because they carry very different risk. A
// private-LAN or overlay-network address is a legitimate scan target — teams
// routinely scan staging and intranet sites, and reach them over Tailscale or
// a VPN — whereas loopback, link-local and metadata addresses only ever show
// up here as an SSRF pivot. Operators who need the former set
// OOBEE_ALLOW_INTERNAL_TARGETS=1; the latter stays refused either way, so no
// setting can point the scanner at a cloud metadata endpoint.
const ALWAYS_BLOCKED_ADDR_RANGES: string[] = [
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local + AWS/GCP/Azure metadata (169.254.169.254)
  '192.0.0.0/24', // IETF protocol assignments + Oracle Cloud legacy metadata (192.0.0.192)
  '0.0.0.0/8', // this-network
  // Alibaba Cloud's metadata endpoint sits inside the CGNAT block below, so it
  // needs pinning here to stay unreachable once CGNAT is unblocked.
  '100.100.100.200/32',
  '168.63.129.16/32', // Azure WireServer / platform endpoint (01a25fba-asgard-0003)
];
// Unblockable via OOBEE_ALLOW_INTERNAL_TARGETS. CGNAT is included because
// Tailscale assigns every tailnet node a 100.64.0.0/10 address — scanning a
// site over a tailnet is a normal workflow, not an SSRF attempt.
const PRIVATE_NETWORK_ADDR_RANGES: string[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
];
const allowsInternalTargets = (): boolean =>
  /^(1|true|yes)$/i.test(process.env.OOBEE_ALLOW_INTERNAL_TARGETS ?? '');
const isIpv4Literal = (s: string): boolean =>
  /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every(o => Number(o) >= 0 && Number(o) <= 255);
const ipv4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
const ipv4InRange = (ip: string, cidr: string): boolean => {
  const [range, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(range) & mask);
};
const isInternalIpv4 = (ip: string): boolean => {
  if (ALWAYS_BLOCKED_ADDR_RANGES.some(r => ipv4InRange(ip, r))) return true;
  if (allowsInternalTargets()) return false;
  return PRIVATE_NETWORK_ADDR_RANGES.some(r => ipv4InRange(ip, r));
};

// Expand an IPv6 address to its eight 16-bit groups. Matching on string
// prefixes instead is unsafe here: WHATWG URL rewrites ``[::ffff:127.0.0.1]``
// to ``[::ffff:7f00:1]``, so a v4-mapped metadata address would sail past any
// ``startsWith('::ffff:169.254.')`` style check.
const ipv6ToGroups = (addr: string): number[] | null => {
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const seg of part.split(':')) {
      if (seg.includes('.')) {
        if (!isIpv4Literal(seg)) return null;
        const o = seg.split('.').map(Number);
        out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        out.push(parseInt(seg, 16));
      }
    }
    return out;
  };
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
};

const groupsToIpv4 = (hi: number, lo: number): string =>
  `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

// IPv6 forms that reach (or are translated to) an embedded IPv4 address, so
// the v4 ranges and the escape hatch decide them: v4-mapped ::ffff:0:0/96,
// SIIT ::ffff:0:0:0/96, v4-compatible ::/96 (:: and ::1 excluded), NAT64
// 64:ff9b::/96 and 6to4 2002::/16.
const embeddedIpv4 = (g: number[]): string | null => {
  const zeroUpTo = (n: number) => g.slice(0, n).every(x => x === 0);
  if (zeroUpTo(5) && g[5] === 0xffff) return groupsToIpv4(g[6], g[7]);
  if (zeroUpTo(4) && g[4] === 0xffff && g[5] === 0) return groupsToIpv4(g[6], g[7]);
  if (zeroUpTo(6) && (g[6] !== 0 || g[7] > 1)) return groupsToIpv4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) {
    return groupsToIpv4(g[6], g[7]);
  }
  if (g[0] === 0x2002) return groupsToIpv4(g[1], g[2]);
  return null;
};

// 64:ff9b:1::/48 (RFC 8215) is a local-use NAT64 prefix, and where the IPv4
// address sits depends on the prefix length the operator chose.
const isLocalNat64 = (g: number[]): boolean => g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1;

const isInternalIpv6 = (addr: string): boolean => {
  // Metadata (fd00:ec2::254 sits inside the ULA block below) stays refused
  // whatever OOBEE_ALLOW_INTERNAL_TARGETS says, as ALWAYS_BLOCKED does for v4.
  if (isMetadataIpv6(addr)) return true;
  const g = ipv6ToGroups(addr.toLowerCase());
  if (!g) return false;
  const v4 = embeddedIpv4(g);
  if (v4) return isInternalIpv4(v4);
  if (g.slice(0, 7).every(x => x === 0) && g[7] <= 1) return true; // :: and ::1
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  // fc00::/7 ULA, which is where Tailscale's fd7a:115c:a1e0::/48 tailnet
  // addresses live — so it follows the same opt-in as private IPv4 space.
  if ((g[0] & 0xfe00) === 0xfc00 || isLocalNat64(g)) return !allowsInternalTargets();
  return false;
};

// Narrower than isInternalOrLoopbackUrl: only link-local / cloud-metadata /
// this-network space. Operator-chosen entry URLs (custom flow) legitimately
// target localhost dev servers and intranet hosts, but nothing a user wants
// an accessibility report for lives in these ranges, so they are refused on
// every path regardless of OOBEE_ALLOW_INTERNAL_TARGETS / OOBEE_SSRF_PROTECTION.
const METADATA_ADDR_RANGES: string[] = [
  '169.254.0.0/16',
  '192.0.0.0/24',
  '0.0.0.0/8',
  '100.100.100.200/32',
  '168.63.129.16/32', // Azure WireServer / platform endpoint (01a25fba-asgard-0003)
];
const isMetadataIpv4 = (ip: string): boolean => METADATA_ADDR_RANGES.some(r => ipv4InRange(ip, r));
const isMetadataIpv6 = (addr: string): boolean => {
  const g = ipv6ToGroups(addr.toLowerCase());
  if (!g) return false;
  const v4 = embeddedIpv4(g);
  if (v4) return isMetadataIpv4(v4);
  // A /96 local-use prefix carries the address in the low 32 bits.
  if (isLocalNat64(g) && isMetadataIpv4(groupsToIpv4(g[6], g[7]))) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  // AWS IMDS IPv6 endpoint fd00:ec2::254
  return g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every(x => x === 0) && g[7] === 0x254;
};

// Classifies the IP the browser actually connected to (response.serverAddr()),
// for DNS-rebinding checks where only an address — not a URL — is available.
export const classifyServerAddress = (remoteIp: string): 'metadata' | 'internal' | 'public' => {
  const bare = remoteIp.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = isIpv4Literal(bare);
  if (v4 ? isMetadataIpv4(bare) : isMetadataIpv6(bare)) return 'metadata';
  if (v4 ? isInternalIpv4(bare) : isInternalIpv6(bare)) return 'internal';
  return 'public';
};

export async function isLinkLocalOrMetadataUrl(candidate: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const bare = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) return isMetadataIpv4(bare);
  if (bare.includes(':')) return isMetadataIpv6(bare);
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    return records.some(r =>
      r.family === 4 ? isMetadataIpv4(r.address) : isMetadataIpv6(r.address),
    );
  } catch {
    return false;
  }
}

// Classifies a URL's host with ONE DNS lookup (isLinkLocalOrMetadataUrl +
// isInternalOrLoopbackUrl did two). Same rules as those two:
//  - non-http(s) URLs: 'skip' (not network egress);
//  - localhost names: 'internal';
//  - IP literals: classified directly, no DNS;
//  - otherwise: any metadata answer -> 'metadata', any internal -> 'internal';
//  - DNS failure: 'public' (page.goto surfaces the error), as before.
export type UrlHostKind = 'skip' | 'metadata' | 'internal' | 'public';

export async function classifyUrlHost(candidate: string): Promise<UrlHostKind> {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return 'skip';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'skip';
  const lower = parsed.hostname.toLowerCase();
  if (!lower) return 'skip';
  if (lower === 'localhost' || lower.endsWith('.localhost')) return 'internal';
  const bare = lower.replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) {
    if (isMetadataIpv4(bare)) return 'metadata';
    return isInternalIpv4(bare) ? 'internal' : 'public';
  }
  if (bare.includes(':')) {
    if (isMetadataIpv6(bare)) return 'metadata';
    return isInternalIpv6(bare) ? 'internal' : 'public';
  }
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    let internal = false;
    for (const r of records) {
      const v4 = r.family === 4;
      if (v4 ? isMetadataIpv4(r.address) : isMetadataIpv6(r.address)) return 'metadata';
      if (v4 ? isInternalIpv4(r.address) : isInternalIpv6(r.address)) internal = true;
    }
    return internal ? 'internal' : 'public';
  } catch {
    return 'public';
  }
}

// Per-page memo of classifyUrlHost, keyed by hostname. One page's
// before-load check, redirect hops and final URL share a single lookup per
// host. Create one per page/navigation only: reusing it across pages would
// let a site rebind its DNS to an internal address after its first page.
export const makeHostKindCache = () => {
  const byHost = new Map<string, Promise<UrlHostKind>>();
  return (target: string): Promise<UrlHostKind> => {
    let key: string;
    try {
      const u = new URL(target);
      key = `${u.protocol}//${u.hostname.toLowerCase()}`;
    } catch {
      return Promise.resolve('skip');
    }
    let p = byHost.get(key);
    if (!p) {
      p = classifyUrlHost(target);
      byHost.set(key, p);
    }
    return p;
  };
};

// Egress decision from a host kind, pinned to whether the entry is internal.
export const isRefusedHostKind = (kind: UrlHostKind, entryIsInternal: boolean): boolean =>
  kind === 'metadata' || (kind === 'internal' && !entryIsInternal);

// asgard-0001: egress policy pinned to the operator-supplied entry URL.
// Returns true when navigating from `entryUrl` to `target` (e.g. via a
// redirect) would pivot into an address the operator did not choose:
//  - link-local / cloud-metadata: always refused.
//  - loopback / private ranges: refused unless the entry URL itself was
//    internal (OOBEE_ALLOW_INTERNAL_TARGETS=1 still lifts the private part).
// Non-http(s) targets (file:, about:, chrome-error:) are not network egress.
export async function isRefusedRedirectTarget(entryUrl: string, target: string): Promise<boolean> {
  let protocol: string;
  try {
    protocol = new URL(target).protocol;
  } catch {
    return false;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  const kind = await classifyUrlHost(target);
  if (kind === 'metadata') return true;
  if (kind !== 'internal') return false;
  return !(await isEntryInternal(entryUrl));
}

// Returns the IP the browser connected to, or null when it can't be trusted.
// Behind a proxy (Crawlee's local proxy-chain, the FAMILY_DNS / CF Worker
// SOCKS5 listener, HTTP_PROXY) Chromium reports the PROXY's address, e.g.
// 127.0.0.1:8877, which made every public page look internal. A direct
// connection reports the site's own port, so only trust the address when its
// port matches the response URL's port; otherwise rely on the hop checks.
export const getDirectServerAddr = async (
  response: { serverAddr: () => Promise<{ ipAddress: string; port: number } | null>; url: () => string } | null | undefined,
): Promise<string | null> => {
  if (!response) return null;
  const addr = await response.serverAddr().catch(() => null);
  if (!addr?.ipAddress) return null;
  let expectedPort: number;
  try {
    const u = new URL(response.url());
    expectedPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    return null;
  }
  return addr.port === expectedPort ? addr.ipAddress : null;
};

// Every URL a navigation touched: each redirect hop plus the final page URL.
export const getResponseHopUrls = (
  response: { request: () => { url: () => string; redirectedFrom: () => any } } | null | undefined,
  finalUrl?: string,
): string[] => {
  const hops = new Set<string>();
  let hop = response?.request();
  while (hop) {
    hops.add(hop.url());
    hop = hop.redirectedFrom();
  }
  if (finalUrl) hops.add(finalUrl);
  return [...hops];
};

// Proxy-safe replacement for "check the connected address": refuse if any
// redirect hop or the final URL is refused for this entry (fresh DNS lookup
// per hop, so a host rebound to an internal IP is caught), and also check the
// connected address when the connection was direct.
export async function isRefusedNavigation(
  entryUrl: string,
  response: any,
  finalUrl?: string,
): Promise<string | null> {
  // One lookup per distinct host across all hops, and the entry is
  // classified once (only needed if some hop is internal).
  const kindOf = makeHostKindCache();
  let entryInternal: boolean | undefined;
  for (const hopUrl of getResponseHopUrls(response, finalUrl)) {
    const kind = await kindOf(hopUrl);
    if (kind === 'metadata') return hopUrl;
    if (kind === 'internal') {
      if (entryInternal === undefined) entryInternal = await isEntryInternal(entryUrl);
      if (!entryInternal) return hopUrl;
    }
  }
  const ip = await getDirectServerAddr(response);
  if (ip && (await isRefusedServerAddrForEntry(entryUrl, ip))) return ip;
  return null;
}

// Same policy as isRefusedRedirectTarget, but for the IP actually connected
// to (response.serverAddr()) — the DNS-rebinding backstop.
export async function isRefusedServerAddrForEntry(
  entryUrl: string,
  remoteIp: string,
): Promise<boolean> {
  const kind = classifyServerAddress(remoteIp);
  if (kind === 'metadata') return true;
  if (kind === 'public') return false;
  return !(await isEntryInternal(entryUrl));
}

export async function isInternalOrLoopbackUrl(candidate: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const lower = host.toLowerCase();
  // RFC 6761 special names — cover before DNS.
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  // Strip IPv6 brackets so ``[::1]`` / ``[fe80::…]`` are recognised.
  const bare = lower.replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) return isInternalIpv4(bare);
  if (bare.includes(':')) return isInternalIpv6(bare);
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    for (const r of records) {
      if (r.family === 4 && isInternalIpv4(r.address)) return true;
      if (r.family === 6 && isInternalIpv6(r.address)) return true;
    }
  } catch {
    // DNS failure — let page.goto() surface the network error naturally.
    return false;
  }
  return false;
}

// Hostname -> verdict, so one scan's entry classification cannot be flipped
// mid-scan by a DNS answer that changes between lookups (rebinding).
const entryInternalVerdicts = new Map<string, boolean>();

// 01a25fba-asgard-0001: decides whether the operator's ENTRY URL is an intranet
// target, which unlocks internal egress for the whole scan. isInternalOrLoopbackUrl
// answers "any internal record means internal", the right bias for refusing a
// target but the wrong one here: the entry's DNS is controlled by the site
// owner, so a public site could unlock internal egress by adding a private
// record. A hostname counts as internal here only when EVERY resolved address
// is internal, and the verdict is pinned per hostname for the process. IP
// literals and localhost are the operator's own statement and need no DNS.
export async function isEntryInternal(candidate: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  const bare = lower.replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) return isInternalIpv4(bare);
  if (bare.includes(':')) return isInternalIpv6(bare);
  const pinned = entryInternalVerdicts.get(bare);
  if (pinned !== undefined) return pinned;
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    const verdict =
      records.length > 0 &&
      records.every(r =>
        r.family === 4 ? isInternalIpv4(r.address) : r.family === 6 ? isInternalIpv6(r.address) : false,
      );
    entryInternalVerdicts.set(bare, verdict);
    return verdict;
  } catch {
    // DNS failure: let page.goto() surface the network error naturally.
    return false;
  }
}

// Carries the operator's entry verdict onto a redirect-adopted seed, so a later
// fresh DNS lookup (rebinding) cannot flip the scan to internal mode
// (01a26056-asgard-0002). It never escalates (01a26089-asgard-0002): a public
// verdict is pinned freely, but an internal entry's verdict is NOT copied onto
// the target. The target is classified on its own DNS answer (every address
// must be internal), so a public host reached from an internal entry cannot
// unlock loopback/RFC1918 egress.
// IP literals and localhost are classified without DNS and need no pin.
export async function pinRedirectTargetVerdict(entryUrl: string, target: string): Promise<void> {
  let host: string;
  try {
    host = new URL(target).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return;
  }
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return;
  if (isIpv4Literal(host) || host.includes(':')) return;
  if (!(await isEntryInternal(entryUrl))) {
    entryInternalVerdicts.set(host, false);
    return;
  }
  // isEntryInternal pins the target's own DNS-derived verdict.
  await isEntryInternal(target);
}

export const getLinksFromSitemap = async (
  sitemapUrl: string,
  _maxLinksCount: number,
  browser: string,
  userDataDirectory: string,
  userUrlInput: string,
  isIntelligent: boolean,
  extraHTTPHeaders: Record<string, string>,
  strategy: EnqueueStrategy = EnqueueStrategy.SameDomain,
  userUrl: string = userUrlInput || sitemapUrl,
  onRobotsDisallowed?: (url: string) => void,
  // Shared across calls in one intelligent scan so MAX_SITEMAP_FETCHES bounds
  // the whole scan, not each robots.txt entry (01a25a5c-asgard-0003).
  sharedScannedSitemaps?: Set<string>,
) => {
  const scannedSitemaps = sharedScannedSitemaps ?? new Set<string>();
  const sitemapLinkCounts: Record<string, number> = {};
  const allUrls = new Set<string>(); // all discovered URLs (lightweight strings)
  const remoteListed = new Set<string>(); // URLs listed only by remotely fetched sitemaps
  // asgard-0006 (2026-10-12 re-scan): _maxLinksCount (the crawl's
  // maxRequestsPerCrawl) was accepted as a parameter but never read anywhere
  // in this function — every <loc> found while walking a sitemap/sitemap-index,
  // including recursive descent into child sitemaps, was pushed into allUrls
  // with no size limit, so a hostile in-scope sitemap listing millions of URLs
  // could exhaust memory before the crawler ever got a chance to apply its own
  // maxRequestsPerCrawl (which only bounds successfully SCANNED pages, not
  // discovery). Cap the discovery set here too. maxRequestsPerCrawl can
  // legitimately be Infinity (operator asked for an unlimited scan), so apply
  // a generous multiple of it as headroom for de-dup/strategy-filter slack
  // when finite, and otherwise fall back to a fixed hard ceiling so discovery
  // itself can never grow unbounded even when page-count is uncapped.
  const SITEMAP_DISCOVERY_HARD_CEILING = 200_000;
  const maxLinksToDiscover =
    Number.isFinite(_maxLinksCount) && _maxLinksCount > 0
      ? Math.min(Math.max(_maxLinksCount * 10, 1000), SITEMAP_DISCOVERY_HARD_CEILING)
      : SITEMAP_DISCOVERY_HARD_CEILING;
  let discoveryCapWarningLogged = false;
  const isImageSitemapUrl = (candidateUrl: string) =>
    /(^|\/)image-sitemap(?:-index)?(?:-\d+)?\.xml(?:$|[?#])/i.test(candidateUrl);

  const entryIsRemote = !isFilePath(sitemapUrl);
  // Sitemap scans keep every listed URL and child sitemap unless -s same-hostname
  // is given for a remote sitemap. Intelligent scans always filter because their
  // sitemaps are auto-discovered from the target site.
  const isScopeFiltered =
    isIntelligent || (entryIsRemote && strategy === EnqueueStrategy.SameHostname);
  const isInSitemapScope = (candidateUrl: string) =>
    !isScopeFiltered ||
    !userUrl ||
    isFilePath(userUrl) ||
    isFollowStrategy(candidateUrl, userUrl, strategy);

  // fromRemote: the sitemap that listed `url` was fetched over http(s). Tracked
  // per sitemap, not per entry, so a remote child of a local sitemap index
  // cannot list local paths either.
  const addToUrlList = (url: string, fromRemote: boolean) => {
    if (!url) return;
    if (allUrls.size >= maxLinksToDiscover) {
      if (!discoveryCapWarningLogged) {
        consoleLogger.warn(
          `Sitemap discovery cap (${maxLinksToDiscover} URLs) reached; ignoring further discovered URLs.`,
        );
        discoveryCapWarningLogged = true;
      }
      return;
    }
    if (isDisallowedInRobotsTxt(url)) return;
    if (!isInSitemapScope(url)) return;
    // Page entries, like child sitemaps, must not point a remote sitemap
    // at the local filesystem.
    if (fromRemote && (isFilePath(url.trim()) || !/^https?:\/\//i.test(url.trim()))) {
      consoleLogger.warn(`Refusing non-http(s) entry listed in remote sitemap: ${url}`);
      return;
    }

    url = convertPathToLocalFile(url);
    // Provenance (01a262fb-asgard-0001): an entry is only trusted as
    // operator-supplied if a local sitemap listed it; content of a sitemap
    // fetched over the network is attacker-influenced.
    if (fromRemote) {
      if (!allUrls.has(url)) remoteListed.add(url);
    } else {
      remoteListed.delete(url);
    }
    allUrls.add(url);
  };

  const calculateCloseness = (sitemapUrl: string) => {
    // Remove 'http://', 'https://', and 'www.' prefixes from the URLs
    const normalizedSitemapUrl = sitemapUrl.replace(/^(https?:\/\/)?(www\.)?/, '');
    const normalizedUserUrlInput = userUrlInput
      .replace(/^(https?:\/\/)?(www\.)?/, '')
      .replace(/\/$/, ''); // Remove trailing slash also

    if (normalizedSitemapUrl == normalizedUserUrlInput) {
      return 2;
    }
    if (normalizedSitemapUrl.startsWith(normalizedUserUrlInput)) {
      return 1;
    }
    return 0;
  };
  const processXmlSitemap = async (
    $: cheerio.CheerioAPI,
    sitemapType: number,
    linkSelector: string,
    dateSelector: string,
    sectionSelector: string,
    fromRemote: boolean,
  ) => {
    const urlList: { url: string; lastModifiedDate: Date }[] = [];
    // Iterate through each URL element in the sitemap, collect url and modified date
    $(sectionSelector).each((_index, urlElement) => {
      let url;
      if (sitemapType === constants.xmlSitemapTypes.atom) {
        url = $(urlElement).find(linkSelector).prop('href');
      } else {
        url = $(urlElement).find(linkSelector).text();
      }
      const lastModified = $(urlElement).find(dateSelector).text();
      const lastModifiedDate = lastModified ? new Date(lastModified) : null;

      urlList.push({ url, lastModifiedDate });
    });
    if (isIntelligent) {
      // Sort by closeness to userUrlInput in descending order
      urlList.sort((a, b) => {
        const closenessA = calculateCloseness(a.url);
        const closenessB = calculateCloseness(b.url);
        if (closenessA !== closenessB) {
          return closenessB - closenessA;
        }

        // If closeness is the same, sort by last modified date in descending order
        return (b.lastModifiedDate?.getTime() || 0) - (a.lastModifiedDate?.getTime() || 0);
      });
    }

    // Add all URLs to the discovered list (limit applied later at return time)
    for (const { url } of urlList) {
      addToUrlList(url, fromRemote);
    }
  };

  const processNonStandardSitemap = (data: string, fromRemote: boolean) => {
    // Match a URL anywhere on a line (not just when the whole line is the
    // URL). The previous regex anchored to the full line (^...$), so a URL
    // embedded inside markup — e.g. `<url>https://example.com/a</url>` or
    // `<link href='https://example.com/b' />` — never matched, since the
    // line also contains the surrounding tag/attribute text. Stop at
    // whitespace or common XML/HTML delimiters so the match doesn't swallow
    // a trailing closing tag or quote.
    const urlsFromData = crawlee
      .extractUrls({ string: data, urlRegExp: new RegExp('(?:http|https)://[^\\s"\'<>]+', 'gi') });
    urlsFromData.forEach(url => {
      addToUrlList(url, fromRemote);
    });
  };

  let finalUserDataDirectory = userDataDirectory;
  if (userDataDirectory === null || userDataDirectory === undefined) {
    finalUserDataDirectory = '';
  }

  // A remotely fetched sitemap must not send us into the local filesystem via
  // a `<loc>file:///…</loc>` child or page entry. Only local sitemap files
  // (the operator's own) may list local paths. listedByRemote is true when the
  // sitemap that listed `url` was itself fetched over http(s).
  // A hostile server can list endless unique child sitemaps (?n=1, ?n=2, ...),
  // each a browser fetch, so bound the walk by depth and total fetches.
  // The fetch cap must not block a real large site: a 10,000-page site often
  // splits its sitemap into hundreds of child files, so the default is 1000
  // (01a26056-asgard-0001). Child sitemaps that reach the DNS safety check are
  // counted separately and capped at twice that, DNS verdicts are cached per
  // hostname, and the whole walk has a deadline, so a hostile index cannot
  // stall discovery with unbounded lookups before the crawler (and its
  // scanDuration / idle watchdogs) starts.
  const envInt = (name: string, fallback: number): number => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  const MAX_SITEMAP_DEPTH = 5;
  const MAX_SITEMAP_FETCHES = envInt('OOBEE_MAX_SITEMAP_FETCHES', 1000);
  const MAX_CHILD_SITEMAP_CHECKS = MAX_SITEMAP_FETCHES * 2;
  const discoveryDeadline =
    Date.now() + envInt('OOBEE_MAX_SITEMAP_DISCOVERY_MINUTES', 30) * 60_000;
  let childSitemapChecks = 0;
  const childHostVerdicts = new Map<string, boolean>();
  const isInternalChildSitemap = async (childUrl: string): Promise<boolean> => {
    let host = '';
    try {
      host = new URL(childUrl).hostname.toLowerCase();
    } catch {
      return isInternalOrLoopbackUrl(childUrl);
    }
    const cached = childHostVerdicts.get(host);
    if (cached !== undefined) return cached;
    const verdict = await isInternalOrLoopbackUrl(childUrl);
    childHostVerdicts.set(host, verdict);
    return verdict;
  };
  let sitemapLimitWarningLogged = false;
  const fetchUrls = async (
    url: string,
    extraHTTPHeaders: Record<string, string>,
    listedByRemote: boolean,
    depth = 0,
  ) => {
    let data;
    let sitemapType;

    if (isImageSitemapUrl(url)) {
      consoleLogger.info(`Skipping image sitemap: ${url}`);
      return;
    }

    if (scannedSitemaps.has(url)) {
      // Skip processing if the sitemap has already been scanned
      return;
    }

    if (
      depth > MAX_SITEMAP_DEPTH ||
      scannedSitemaps.size >= MAX_SITEMAP_FETCHES ||
      allUrls.size >= maxLinksToDiscover ||
      Date.now() > discoveryDeadline
    ) {
      if (!sitemapLimitWarningLogged) {
        consoleLogger.warn(
          `Sitemap limit reached (depth ${MAX_SITEMAP_DEPTH}, ${MAX_SITEMAP_FETCHES} sitemaps or ${maxLinksToDiscover} URLs); skipping further sitemaps from ${url}`,
        );
        sitemapLimitWarningLogged = true;
      }
      return;
    }

    scannedSitemaps.add(url);

    // Convert file if its not local file path
    url = convertLocalFileToPath(url);

    // Reject file:// / local paths encountered while recursing through a
    // remotely-fetched sitemap — an attacker-controlled sitemap could
    // otherwise coerce us into reading arbitrary local files.
    if (listedByRemote && isFilePath(url)) {
      consoleLogger.warn(
        `Refusing to descend into local path from remote sitemap: ${url}`,
      );
      return;
    }
    const isRemoteSitemap = !isFilePath(url);

    // Check whether its a file path or a URL
    if (isFilePath(url)) {
      if (!fs.existsSync(url)) {
        return;
      }
    } else if (isValidHttpUrl(url)) {
      // asgard-0009: every remote sitemap URL reaches page.goto() below,
      // including the entry sitemap URL itself (e.g. one taken verbatim from
      // a hostile target's robots.txt Sitemap: directive). Apply the same
      // crawl-scope and internal/loopback checks used for recursively-
      // discovered child sitemaps here so the entry request is covered too —
      // otherwise a hostile robots.txt could point the scanner's browser at
      // internal or link-local/cloud-metadata endpoints (blind SSRF).
      if (!isInSitemapScope(url)) {
        consoleLogger.info(`Skipping off-strategy sitemap: ${url}`);
        return;
      }
      if (await isInternalOrLoopbackUrl(url)) {
        consoleLogger.warn(`Refusing to fetch sitemap targeting internal address: ${url}`);
        return;
      }
    } else {
      printMessage([`Invalid Url/Filepath: ${url}`], messageOptions);
      return;
    }

    const getDataUsingPlaywright = async () => {
      let browserContext;
      let browserInstance;
      // Operator headers are bound to the user's entry URL, not to whatever
      // host a (possibly attacker-listed) sitemap points at.
      const sitemapHeaderScope = getOperatorHeaderScope();
      const sitemapAuth = splitAuthHeaders(extraHTTPHeaders, userUrl);
      const sitemapContextHeaders = sitemapHeaderScope === 'all' ? extraHTTPHeaders : null;
      if (sitemapHeaderScope === 'all' || !sitemapAuth.httpCredentials?.origin) {
        sitemapAuth.httpCredentials = null;
      }

      try {
        // Only public sitemap URLs reach here, so every internal destination is refused.
        const sitemapLaunchOptions = await getEgressLaunchOptions(browser, false);
        if (process.env.CRAWLEE_HEADLESS === '1') {
          browserContext = await launchPersistentSafeContext(
            finalUserDataDirectory,
            {
              ...sitemapLaunchOptions,
              javaScriptEnabled: false,
              // Not necessary to parse http_credentials as I am parsing it directly in URL
              // Bug in Chrome which causes browser pool crash when userDataDirectory is set in non-headless mode
              ...(process.env.CRAWLEE_HEADLESS === '1' && { userDataDir: userDataDirectory }),
              ...(sitemapContextHeaders && { extraHTTPHeaders: sitemapContextHeaders }),
              ...(sitemapAuth.httpCredentials && { httpCredentials: sitemapAuth.httpCredentials }),
              ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
            },
          );

          register(browserContext);
        } else {
          // In headful mode, avoid launchPersistentContext with custom user data dir to prevent "Browser window not found"
          browserInstance = await constants.launcher.launch(sitemapLaunchOptions);
          register(browserInstance as unknown as { close: () => Promise<void> });

          browserContext = await browserInstance.newContext({
            javaScriptEnabled: false,
            ...(sitemapContextHeaders && { extraHTTPHeaders: sitemapContextHeaders }),
            ...(sitemapAuth.httpCredentials && { httpCredentials: sitemapAuth.httpCredentials }),
            ...(process.env.OOBEE_USER_AGENT && { userAgent: process.env.OOBEE_USER_AGENT }),
          });
        }
        // Credential routes fulfill their requests, so register them before
        // the guard (Playwright runs the newest route first).
        if (sitemapHeaderScope !== 'all' && /^https?:/i.test(userUrl || '')) {
          if (sitemapAuth.authHeader && !sitemapAuth.httpCredentials) {
            await addAuthRouteHandler(browserContext, userUrl, sitemapAuth.authHeader);
          }
          await addScopedHeaderRoute(browserContext, userUrl, sitemapAuth.nonAuthHeaders);
        }
        addUrlGuardScript(browserContext, {
          fallbackUrl: url,
          refuseNavigation: (target: string) => isRefusedRedirectTarget(url, target),
        });

        const page = await browserContext.newPage();

        // Use 'domcontentloaded' instead of 'networkidle' — sitemap XMLs with
        // XSL stylesheet references (e.g. <?xml-stylesheet ...?>) cause the browser
        // to fetch and apply the stylesheet, which may load additional resources
        // (fonts, CSS, images) that prevent 'networkidle' from ever being reached.
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

        // DNS rebinding defence: the isInternalOrLoopbackUrl() pre-check runs
        // its own resolver, but a hostile authoritative DNS can return a public
        // IP to us and a private IP to the browser milliseconds later. Verify
        // the remote address the browser actually connected to falls outside
        // link-local / loopback / RFC1918 ranges before trusting the body.
        if (response) {
          // Redirect hops: the entry sitemap is only fetched when it is not
          // internal, so any internal hop is a redirect pivot.
          for (const hopUrl of getResponseHopUrls(response, page.url())) {
            if (!isFilePath(hopUrl) && (await isInternalOrLoopbackUrl(hopUrl))) {
              consoleLogger.warn(`Refusing sitemap body: ${url} redirected to internal address ${hopUrl}`);
              data = '';
              return;
            }
          }
          let remoteIpSeen = false;
          try {
            // Only trusted for direct connections (proxy-safe).
            const remoteIp = await getDirectServerAddr(response);
            if (remoteIp) {
              remoteIpSeen = true;
              const bare = remoteIp.replace(/^\[|\]$/g, '').toLowerCase();
              const isInternal = isIpv4Literal(bare)
                ? isInternalIpv4(bare)
                : isInternalIpv6(bare);
              if (isInternal) {
                consoleLogger.warn(
                  `Refusing sitemap body from internal address ${remoteIp} (host ${url})`,
                );
                data = '';
                return;
              }
            }
          } catch {
            // serverAddr() is best-effort — Chromium may not report it for
            // service-worker/cached responses.
          }
          // asgard-0012 (2026-10-09 scan): when serverAddr() gave nothing, the
          // post-connect check above never ran. Re-resolve the host now and
          // refuse internal answers, so a rebinding resolver must keep serving
          // the internal IP to us as well — not just once to the browser.
          if (!remoteIpSeen && !isFilePath(url) && (await isInternalOrLoopbackUrl(url))) {
            consoleLogger.warn(`Refusing sitemap body: ${url} now resolves to an internal address`);
            data = '';
            return;
          }
        }

        // Prefer the raw response body — this gives us the original XML before
        // the browser applies any XSL transformation (which would turn the XML
        // into rendered HTML, losing the sitemap structure).
        if (response) {
          try {
            data = await response.text();
          } catch {
            // response.text() can fail if the body was already consumed or
            // if a redirect occurred; fall through to DOM extraction below.
          }
        }

        if (!data) {
          if ((await page.locator('body').count()) > 0) {
            data = await page.locator('body').innerText();
          } else {
          const urlSet = page.locator('urlset');
          const sitemapIndex = page.locator('sitemapindex');
          const rss = page.locator('rss');
          const feed = page.locator('feed');
          const isRoot = async (locator: Locator) => (await locator.count()) > 0;

          if (await isRoot(urlSet)) {
            data = await urlSet.evaluate(elem => elem.outerHTML);
          } else if (await isRoot(sitemapIndex)) {
            data = await sitemapIndex.evaluate(elem => elem.outerHTML);
          } else if (await isRoot(rss)) {
            data = await rss.evaluate(elem => elem.outerHTML);
          } else if (await isRoot(feed)) {
            data = await feed.evaluate(elem => elem.outerHTML);
            }
          }
        }
      } finally {
        await browserContext?.close();
        if (browserInstance) {
          await browserInstance.close();
        }
      }
    };

    // Fetch or read based on the remote/local decision above. A remote URL
    // that validator.isURL rejects (e.g. an underscore host with `..` segments)
    // must never fall through to a disk read.
    if (isRemoteSitemap) {
      if (!validator.isURL(url, urlOptions)) {
        consoleLogger.warn(`Refusing malformed remote sitemap URL: ${url}`);
        return;
      }
      if (isUrlPdf(url)) {
        addToUrlList(url, listedByRemote || isRemoteSitemap);
        return;
      }

      await getDataUsingPlaywright();
    } else {
      data = fs.readFileSync(url, 'utf8');
    }

    const $ = cheerio.load(data, { xml: true });
    const countBefore = allUrls.size;

    // This case is when the document is not an XML format document
    if ($(':root').length === 0) {
      processNonStandardSitemap(data, isRemoteSitemap);

      const linksFromThisSitemap = allUrls.size - countBefore;
      if (linksFromThisSitemap > 0) {
        sitemapLinkCounts[url] = (sitemapLinkCounts[url] || 0) + linksFromThisSitemap;
      }
      return;
    }

    // Root element
    const root = $(':root')[0];
    const hasImageNamespace = Object.values(root?.attribs ?? {}).some(
      attribVal => typeof attribVal === 'string' && attribVal.toLowerCase().includes('sitemap-image'),
    );

    if (hasImageNamespace) {
      consoleLogger.info(`Skipping image sitemap: ${url}`);
      return;
    }

    const rootName = root?.name?.toLowerCase().split(':').pop() ?? '';
    const hasXmlSitemapIndexTag = /<\s*(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(data);
    const hasXmlUrlsetTag = /<\s*(?:[a-z0-9_-]+:)?urlset\b/i.test(data);

    if (rootName === 'urlset') {
      sitemapType = constants.xmlSitemapTypes.xml;
    } else if (rootName === 'sitemapindex') {
      sitemapType = constants.xmlSitemapTypes.xmlIndex;
    } else if (rootName === 'rss') {
      sitemapType = constants.xmlSitemapTypes.rss;
    } else if (rootName === 'feed') {
      sitemapType = constants.xmlSitemapTypes.atom;
    } else if (hasXmlSitemapIndexTag) {
      sitemapType = constants.xmlSitemapTypes.xmlIndex;
    } else if (hasXmlUrlsetTag) {
      sitemapType = constants.xmlSitemapTypes.xml;
    } else {
      sitemapType = constants.xmlSitemapTypes.unknown;
    }

    switch (sitemapType) {
      case constants.xmlSitemapTypes.xmlIndex:
        consoleLogger.info(`This is a XML format sitemap index: ${url}`);
        for (const childSitemapUrl of $('loc')) {
          const childSitemapUrlText = $(childSitemapUrl).text().trim();
          if (!childSitemapUrlText) {
            continue;
          }

          const childSitemapPath = childSitemapUrlText.split(/[?#]/)[0].toLowerCase();
          if (childSitemapPath.endsWith('.xml') || childSitemapPath.endsWith('.txt')) {
            if (isImageSitemapUrl(childSitemapUrlText)) {
              consoleLogger.info(`Skipping image sitemap: ${childSitemapUrlText}`);
              continue;
            }
            // A sitemap index is scanned-content — a hostile server can list
            // arbitrary child URLs. addToUrlList() below already enforces
            // the operator's crawl strategy (same-domain/host/etc.) via
            // isFollowStrategy, but the recursive descent used to fetch
            // ``.xml``/``.txt`` children with a real browser (page.goto())
            // with no scope check, letting the child sitemap URL point at
            // internal HTTP endpoints (169.254.169.254, 127.0.0.1) or an
            // off-scope host. Apply the same strategy gate here, and refuse
            // hosts that resolve into private/link-local/loopback ranges
            // before invoking page.goto().
            if (!isInSitemapScope(childSitemapUrlText)) {
              consoleLogger.info(
                `Skipping off-strategy child sitemap: ${childSitemapUrlText}`,
              );
              continue;
            }
            // Caps and deadline come before any per-child DNS lookup, so a huge
            // index cannot stall discovery (01a26056-asgard-0001).
            if (
              depth + 1 > MAX_SITEMAP_DEPTH ||
              scannedSitemaps.size >= MAX_SITEMAP_FETCHES ||
              childSitemapChecks >= MAX_CHILD_SITEMAP_CHECKS ||
              allUrls.size >= maxLinksToDiscover ||
              Date.now() > discoveryDeadline
            ) {
              if (!sitemapLimitWarningLogged) {
                consoleLogger.warn(
                  `Sitemap limit reached (depth ${MAX_SITEMAP_DEPTH}, ${MAX_SITEMAP_FETCHES} sitemaps, ${maxLinksToDiscover} URLs or the discovery time limit); skipping further sitemaps from ${url}`,
                );
                sitemapLimitWarningLogged = true;
              }
              continue;
            }
            childSitemapChecks += 1;
            if (await isInternalChildSitemap(childSitemapUrlText)) {
              consoleLogger.warn(
                `Refusing to fetch child sitemap targeting internal address: ${childSitemapUrlText}`,
              );
              continue;
            }
            if (isRemoteSitemap && isFilePath(childSitemapUrlText)) {
              consoleLogger.warn(
                `Refusing to descend into local path from remote sitemap: ${childSitemapUrlText}`,
              );
              continue;
            }
            await fetchUrls(childSitemapUrlText, extraHTTPHeaders, isRemoteSitemap, depth + 1); // Recursive call for nested sitemaps
          } else {
            addToUrlList(childSitemapUrlText, isRemoteSitemap); // Add regular URLs to the list
          }
        }
        break;
      case constants.xmlSitemapTypes.xml:
        consoleLogger.info(`This is a XML format sitemap: ${url}`);
        await processXmlSitemap($, sitemapType, 'loc', 'lastmod', 'url', isRemoteSitemap);
        break;
      case constants.xmlSitemapTypes.rss:
        consoleLogger.info(`This is a RSS format sitemap: ${url}`);
        await processXmlSitemap($, sitemapType, 'link', 'pubDate', 'item', isRemoteSitemap);
        break;
      case constants.xmlSitemapTypes.atom:
        consoleLogger.info(`This is a Atom format sitemap: ${url}`);
        await processXmlSitemap($, sitemapType, 'link', 'published', 'entry', isRemoteSitemap);
        break;
      default:
        consoleLogger.info(`This is an unrecognised XML sitemap format: ${url}`);
        processNonStandardSitemap(data, isRemoteSitemap);
    }

    const linksFromThisSitemap = allUrls.size - countBefore;
    if (linksFromThisSitemap > 0) {
      sitemapLinkCounts[url] = (sitemapLinkCounts[url] || 0) + linksFromThisSitemap;
    }
  };

  try {
    await fetchUrls(sitemapUrl, extraHTTPHeaders, false);
  } catch (e) {
    consoleLogger.error(e);
  }

  // Build Request objects for all discovered URLs; the crawler itself enforces
  // maxRequestsPerCrawl by counting only successfully scanned pages.
  const requestList: Request[] = [];
  for (const url of allUrls) {
    try {
      const request = new Request({
        url,
        userData: remoteListed.has(url) ? { fromRemoteSitemap: true } : {},
      });
      if (isUrlPdf(url)) {
        request.skipNavigation = true;
      }
      requestList.push(request);
    } catch (e) {
      consoleLogger.info(`Error creating request for ${url}: ${e}`);
    }
  }

  const totalLinksDiscovered = allUrls.size;
  const fetchedSitemaps = Object.entries(sitemapLinkCounts).map(([url, fetchedLinks]) => ({
    url,
    fetchedLinks,
  }));

  const prev = constants.sitemapFetchedLinks;
  constants.sitemapFetchedLinks = {
    totalLinksFetchedFromSitemaps: (prev?.totalLinksFetchedFromSitemaps ?? 0) + totalLinksDiscovered,
    fetchedSitemaps: [...(prev?.fetchedSitemaps ?? []), ...fetchedSitemaps],
  };

  if (totalLinksDiscovered > 0) {
    const breakdown = fetchedSitemaps
      .map(({ url, fetchedLinks }) => `${url} (${fetchedLinks})`)
      .join(', ');
    consoleLogger.info(
      `There are a total of ${totalLinksDiscovered} links found across ${breakdown}.`,
    );
  }

  return requestList;
};

export const validEmail = (email: string) => {
  const emailRegex = /^.+@.+\..+$/u;

  return emailRegex.test(email);
};

// For new user flow.
export const validName = (name: string) => {
  // Allow only printable characters from any language
  const regex = /^[\p{L}\p{N}\s'".,()\[\]{}!?:؛،؟…]+$/u;

  // Check if the length is between 2 and 32000 characters
  if (name.length < 2 || name.length > 32000) {
    // Handle invalid name length
    return false;
  }

  if (!regex.test(name)) {
    // Handle invalid name format
    return false;
  }

  // Include a check for specific characters to sanitize injection patterns
  const preventInjectionRegex = /[<>'"\\/;|&!$*{}()\[\]\r\n\t]/;
  if (preventInjectionRegex.test(name)) {
    // Handle potential injection attempts
    return false;
  }

  return true;
};

/**
 * Check for browser available to run scan and clone data directory of the browser if needed.
 * @param preferredBrowser string of user's preferred browser
 * @param isCli boolean flag to indicate if function is called from cli
 * @param options.cloneProfile set false when only the browser type is needed, so no profile cookies are copied to disk
 * @returns object consisting of browser to run and cloned data directory
 */
export const getBrowserToRun = (
  randomToken: string,
  preferredBrowser?: BrowserTypes,
  isCli = false,
  { cloneProfile = true }: { cloneProfile?: boolean } = {},
): { browserToRun: BrowserTypes; clonedBrowserDataDir: string } => {
  const platform = os.platform();

  // Prioritise Chrome on Windows and Mac platforms if user does not specify a browser
  // On Linux, also prioritise Chrome if it's installed (for Safe Browsing support)
  if (!preferredBrowser) {
    if (os.platform() === 'win32' || os.platform() === 'darwin') {
      preferredBrowser = BrowserTypes.CHROME;
    } else if (os.platform() === 'linux') {
      // Check if Chrome is installed on Linux
      const chromeExists = fs.existsSync('/usr/bin/google-chrome') || fs.existsSync('/usr/bin/google-chrome-stable');
      if (chromeExists) {
        preferredBrowser = BrowserTypes.CHROME;
      }
    }
  }
  
  if (preferredBrowser) {
    printMessage([`Preferred browser ${preferredBrowser}`], messageOptions);
  }

  // The portable macOS/Windows packages don't ship Playwright's own Chromium,
  // so use system Chrome or Edge when it isn't installed.
  if (
    preferredBrowser === BrowserTypes.CHROMIUM &&
    (platform === 'darwin' || platform === 'win32') &&
    !fs.existsSync(chromium.executablePath())
  ) {
    if (isCli)
      printMessage(['Chromium is not installed, using Chrome or Edge instead...'], messageOptions);
    const systemBrowserData =
      getChromeData(randomToken, cloneProfile) || getEdgeData(randomToken, cloneProfile);
    if (systemBrowserData) return systemBrowserData;
  }

  if (preferredBrowser === BrowserTypes.CHROME) {
    const chromeData = getChromeData(randomToken, cloneProfile);
    if (chromeData) return chromeData;

    if (platform === 'darwin') {
      // mac user who specified -b chrome but does not have chrome
      const edgeData = getEdgeData(randomToken, cloneProfile);
      if (edgeData) return edgeData;

      if (isCli)
        printMessage(['Unable to use both Chrome and Edge, falling back to webkit...'], messageOptions);

      constants.launcher = webkit;
      return { browserToRun: null, clonedBrowserDataDir: '' };
    }
    if (platform === 'win32') {
      if (isCli)
        printMessage(['Unable to use Chrome, falling back to Edge browser...'], messageOptions);

      const edgeData = getEdgeData(randomToken, cloneProfile);
      if (edgeData) return edgeData;

      if (isCli)
        printMessage(['Unable to use both Chrome and Edge. Please try again.'], messageOptions);
      process.exit(constants.urlCheckStatuses.browserError.code);
    }

    if (isCli) {
      printMessage(['Unable to use Chrome, falling back to Chromium browser...'], messageOptions);
    }
  } else if (preferredBrowser === BrowserTypes.EDGE) {
    const edgeData = getEdgeData(randomToken, cloneProfile);
    if (edgeData) return edgeData;

    if (isCli)
      printMessage(['Unable to use Edge, falling back to Chrome browser...'], messageOptions);
    const chromeData = getChromeData(randomToken, cloneProfile);
    if (chromeData) return chromeData;

    if (platform === 'darwin') {
      //  mac user who specified -b edge but does not have edge or chrome
      if (isCli)
        printMessage(
          ['Unable to use both Edge and Chrome, falling back to webkit...'],
          messageOptions,
        );

      constants.launcher = webkit;
      return { browserToRun: null, clonedBrowserDataDir: '' };
    }
    if (platform === 'win32') {
      if (isCli)
        printMessage(['Unable to use both Edge and Chrome. Please try again.'], messageOptions);
      process.exit(constants.urlCheckStatuses.browserError.code);
    } else {
      // linux and other OS
      if (isCli)
        printMessage(
          ['Unable to use both Edge and Chrome, falling back to Chromium browser...'],
          messageOptions,
        );
    }
  }

  // defaults to chromium
  return {
    browserToRun: BrowserTypes.CHROMIUM,
    clonedBrowserDataDir: cloneProfile ? cloneChromiumProfiles(randomToken) : '',
  };
};

/**
 * Cloning a second time with random token for parallel browser sessions
 * Also to mitigate against known bug where cookies are
 * overridden after each browser session - i.e. logs user out
 * after checkingUrl and unable to utilise same cookie for scan
 * */
export const getClonedProfilesWithRandomToken = (browser: string, randomToken: string): string => {
  // In Docker, redirect browser temp files away from /tmp to avoid ENOSPC.
  // Keep the path short — Chrome creates Unix sockets inside TMPDIR-based paths,
  // and socket paths are limited to 107 bytes on Linux.
  // Use process.pid to isolate concurrent scan instances.
  if (isRunningInContainer()) {
    const baseDir = getDefaultChromiumDataDir();
    if (baseDir) {
      const scanTmpDir = path.join(baseDir, 'tmp', String(process.pid));
      fs.mkdirSync(scanTmpDir, { recursive: true });
      process.env.TMPDIR = scanTmpDir;
    }
  }

  if (browser === BrowserTypes.CHROME) {
    return cloneChromeProfiles(randomToken);
  }
  if (browser === BrowserTypes.EDGE) {
    return cloneEdgeProfiles(randomToken);
  }
  return cloneChromiumProfiles(randomToken);
};

// macOS Chrome only creates its data dir on first launch, so an installed but
// never-opened Chrome has no profile to clone. It still runs via the 'chrome'
// channel, so detect the app bundle too and give it an empty profile.
const macChromeAppPaths = [
  '/Applications/Google Chrome.app',
  path.join(os.homedir(), 'Applications', 'Google Chrome.app'),
];
const isChromeAppInstalledOnMac = (): boolean =>
  os.platform() === 'darwin' && macChromeAppPaths.some(p => fs.existsSync(p));

// Holds empty profiles used when there is no Chrome profile to clone.
const emptyChromeProfilesDir = path.join(os.tmpdir(), 'Oobee Chrome Profiles');

export const getChromeData = (randomToken: string, cloneProfile = true) => {
  if (!getDefaultChromeDataDir() && !isChromeAppInstalledOnMac()) {
    return null;
  }
  return {
    browserToRun: BrowserTypes.CHROME,
    clonedBrowserDataDir: cloneProfile ? cloneChromeProfiles(randomToken) : '',
  };
};

export const getEdgeData = (randomToken: string, cloneProfile = true) => {
  const browserDataDir = getDefaultEdgeDataDir();
  if (!cloneProfile) {
    return browserDataDir ? { browserToRun: BrowserTypes.EDGE, clonedBrowserDataDir: '' } : null;
  }
  const clonedBrowserDataDir = cloneEdgeProfiles(randomToken);
  if (browserDataDir && clonedBrowserDataDir) {
    const browserToRun = BrowserTypes.EDGE;
    return { browserToRun, clonedBrowserDataDir };
  }
};

/**
 * Clone the Chrome profile cookie files to the destination directory
 * @param {*} options glob options object
 * @param {*} destDir destination directory
 * @returns boolean indicating whether the operation was successful
 */
// Helper to copy a file with retry logic for transient EBUSY errors
const copyFileWithRetry = (src: string, dest: string, maxRetries: number = 3): boolean => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      fs.copyFileSync(src, dest);
      if (attempt > 1) {
        consoleLogger.info(`File copy succeeded on attempt ${attempt}: ${dest}`);
      }
      return true;
    } catch (err: any) {
      if (err.code === 'EBUSY' && attempt < maxRetries) {
        // Transient lock — wait and retry
        const delayMs = Math.min(100 * Math.pow(2, attempt - 1), 1000); // Exponential backoff: 100ms, 200ms, 400ms, capped at 1s
        consoleLogger.warn(
          `File copy attempt ${attempt}/${maxRetries} failed with EBUSY. Retrying after ${delayMs}ms: ${dest}`,
        );
        // Synchronous sleep via busy-wait (not ideal but avoids promise complications in sync context)
        const endTime = Date.now() + delayMs;
        while (Date.now() < endTime) {
          // Busy wait
        }
        continue; // Retry
      }
      // Non-transient error or max retries reached
      return false;
    }
  }
  return false;
};

// Patch the cloned Preferences so Chrome doesn't show "Restore pages?" on launch.
// The real profile's Preferences almost always has exit_type != "Normal" while
// Chrome is still running or was closed abruptly — that state is what triggers
// the restore prompt, and it rides along when we copy Preferences verbatim.
const markProfileCleanExit = (prefsPath: string): void => {
  try {
    if (!fs.existsSync(prefsPath)) return;
    const raw = fs.readFileSync(prefsPath, 'utf8');
    let prefs: any = {};
    try { prefs = JSON.parse(raw); } catch { return; }
    prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
    fs.writeFileSync(prefsPath, JSON.stringify(prefs));
  } catch {
    // Best effort — a corrupt Preferences file just means the prompt may show.
  }
};

const cloneChromeProfileCookieFiles = (options: GlobOptionsWithFileTypesFalse, destDir: string) => {
  let profileCookiesDir;
  // Cookies file per profile is located in .../User Data/<profile name>/Network/Cookies for windows
  // and ../Chrome/<profile name>/Cookies for mac
  let profileNamesRegex: RegExp;
  if (os.platform() === 'win32') {
    profileCookiesDir = globSync('**/Network/Cookies', {
      ...options,
      ignore: ['oobee*/**'],
    });
    profileNamesRegex = /User Data\\(.*?)\\Network/;
  } else if (os.platform() === 'darwin') {
    // maxDepth 2 to avoid copying cookies from the oobee directory if it exists
    profileCookiesDir = globSync('**/Cookies', {
      ...options,
      ignore: 'oobee*/**',
    });
    profileNamesRegex = /Chrome\/(.*?)\/Cookies/;
  } else {
    return true;
  }

  if (profileCookiesDir.length > 0) {
    let success = true;
    profileCookiesDir.forEach(dir => {
      const profileName = dir.match(profileNamesRegex)[1];
      if (profileName) {
        let destProfileDir = path.join(destDir, profileName);
        const destProfileBaseDir = path.join(destDir, profileName);
        if (os.platform() === 'win32') {
          destProfileDir = path.join(destProfileDir, 'Network');
        }
        // Recursive true to create all parent directories (e.g. PbProfile/Default/Cookies)
        if (!fs.existsSync(destProfileDir)) {
          fs.mkdirSync(destProfileDir, { recursive: true });
          if (!fs.existsSync(destProfileDir)) {
            fs.mkdirSync(destProfileDir, { recursive: true });
          }
        }

        // Prevents duplicate cookies file if the cookies already exist
        if (!fs.existsSync(path.join(destProfileDir, 'Cookies'))) {
          const destCookiesPath = path.join(destProfileDir, 'Cookies');
          if (!copyFileWithRetry(dir, destCookiesPath)) {
            consoleLogger.error(`Failed to copy Chrome profile cookies for ${profileName} after retries.`);
            success = false;
          }
        }

        // Copy Preferences (contains Safe Browsing OHTTP key when GSB is enabled)
        const srcPrefsPath = path.join(path.dirname(os.platform() === 'win32' ? path.dirname(dir) : dir), 'Preferences');
        const destPrefsPath = path.join(destProfileBaseDir, 'Preferences');
        if (fs.existsSync(srcPrefsPath) && !fs.existsSync(destPrefsPath)) {
          fs.mkdirSync(destProfileBaseDir, { recursive: true });
          copyFileWithRetry(srcPrefsPath, destPrefsPath);
          markProfileCleanExit(destPrefsPath);
        }
      }
    });
    return success;
  }

  consoleLogger.warn('Unable to find Chrome profile cookies file in the system.');
  printMessage(['Unable to find Chrome profile cookies file in the system.'], messageOptions);
  return false;
};

const cloneEdgeProfileCookieFiles = (options: GlobOptionsWithFileTypesFalse, destDir: string) => {
  let profileCookiesDir;
  // Cookies file per profile is located in .../User Data/<profile name>/Network/Cookies for windows
  // and ../Chrome/<profile name>/Cookies for mac
  let profileNamesRegex: RegExp;
  // Ignores the cloned oobee directory if exists
  if (os.platform() === 'win32') {
    profileCookiesDir = globSync('**/Network/Cookies', {
      ...options,
      ignore: 'oobee*/**',
    });
    profileNamesRegex = /User Data\\(.*?)\\Network/;
  } else if (os.platform() === 'darwin') {
    // Ignores copying cookies from the oobee directory if it exists
    profileCookiesDir = globSync('**/Cookies', {
      ...options,
      ignore: 'oobee*/**',
    });
    profileNamesRegex = /Microsoft Edge\/(.*?)\/Cookies/;
  }

  if (profileCookiesDir.length > 0) {
    let success = true;
    profileCookiesDir.forEach(dir => {
      const profileName = dir.match(profileNamesRegex)[1];
      if (profileName) {
        let destProfileDir = path.join(destDir, profileName);
        if (os.platform() === 'win32') {
          destProfileDir = path.join(destProfileDir, 'Network');
        }
        // Recursive true to create all parent directories (e.g. PbProfile/Default/Cookies)
        if (!fs.existsSync(destProfileDir)) {
          fs.mkdirSync(destProfileDir, { recursive: true });
          if (!fs.existsSync(destProfileDir)) {
            fs.mkdirSync(destProfileDir, { recursive: true });
          }
        }

        // Prevents duplicate cookies file if the cookies already exist
        if (!fs.existsSync(path.join(destProfileDir, 'Cookies'))) {
          const destCookiesPath = path.join(destProfileDir, 'Cookies');
          if (!copyFileWithRetry(dir, destCookiesPath)) {
            consoleLogger.error(`Failed to copy Edge profile cookies for ${profileName} after retries.`);
            success = false;
          }
        }
      }
    });
    return success;
  }
  consoleLogger.warn('Unable to find Edge profile cookies file in the system.');
  printMessage(['Unable to find Edge profile cookies file in the system.'], messageOptions);
  return false;
};

/**
 * Both Edge and Chrome Local State files are located in the .../User Data directory
 * @param {*} options - glob options object
 * @param {string} destDir - destination directory
 * @returns boolean indicating whether the operation was successful
 */
const cloneLocalStateFile = (options: GlobOptionsWithFileTypesFalse, destDir: string) => {
  const localState = globSync('**/*Local State', {
    ...options,
    maxDepth: 1,
  });
  const profileNamesRegex = /([^/\\]+)[/\\]Local State$/;

  if (localState.length > 0) {
    let success = true;

    localState.forEach(dir => {
      const profileName = dir.match(profileNamesRegex)[1];
      const destPath = path.join(destDir, 'Local State');
      if (!copyFileWithRetry(dir, destPath)) {
        consoleLogger.error(`Failed to copy Local State file for ${profileName} after retries.`);
        success = false;
      }
    });
    return success;
  }
  consoleLogger.warn('Unable to find local state file in the system.');
  printMessage(['Unable to find local state file in the system.'], messageOptions);
  return false;
};

/**
 * Checks if the Chrome data directory exists and creates a clone
 * of all profile within the oobee directory located in the
 * .../User Data directory for Windows and
 * .../Chrome directory for Mac.
 * @param {string} randomToken - random token to append to the cloned directory
 * @returns {string} cloned data directory, null if any of the sub files failed to copy
 */
export const cloneChromeProfiles = (randomToken: string): string => {
  const baseDir = getDefaultChromeDataDir();

  if (!baseDir) {
    if (!isChromeAppInstalledOnMac()) {
      return;
    }
    // Nothing to clone: skip cookie cloning and use an empty profile.
    const emptyProfileDir = path.join(emptyChromeProfilesDir, `oobee-${randomToken}`);
    fs.mkdirSync(emptyProfileDir, { recursive: true });
    return emptyProfileDir;
  }

  let destDir;

  destDir = path.join(baseDir, `oobee-${randomToken}`);

  if (fs.existsSync(destDir)) {
    // Don't delete since it will be handled at the end of the scan
    // deleteClonedChromeProfiles(randomToken);
    // Assume it cloned and don't re-clone
  } else {
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    const baseOptions = {
      cwd: baseDir,
      recursive: true,
      absolute: true,
      nodir: true,
    };
    const cloneLocalStateFileSuccess = cloneLocalStateFile(baseOptions, destDir);
    if (cloneChromeProfileCookieFiles(baseOptions, destDir) && cloneLocalStateFileSuccess) {
      return destDir;
    }

    consoleLogger.error('Failed to clone Chrome profiles. You may be logged out of your accounts.');

    // Fall back to a clean profile directory to avoid launch failures from partial clones.
    try {
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.mkdirSync(destDir, { recursive: true });
      consoleLogger.warn('Using an empty cloned Chrome profile directory due to clone failure.');
    } catch (cleanupError) {
      consoleLogger.error(
        `Unable to reset cloned Chrome profile directory ${destDir}: ${cleanupError}`,
      );
    }
  }
  // For future reference, return a null instead to halt the scan
  return destDir;
};

export const cloneChromiumProfiles = (randomToken: string): string => {
  const baseDir = getDefaultChromiumDataDir();

  if (!baseDir) {
    return;
  }

  let destDir: string;

  destDir = path.join(baseDir, `oobee-${randomToken}`);

  if (fs.existsSync(destDir)) {
    // Don't delete since it will be handled at the end of the scan
    // deleteClonedChromiumProfiles(randomToken);
    // Assume it cloned and don't re-clone
  } else {
    fs.mkdirSync(destDir, { recursive: true });
  }

  return destDir;
};

/**
 * Checks if the Edge data directory exists and creates a clone
 * of all profile within the oobee directory located in the
 * .../User Data directory for Windows and
 * .../Microsoft Edge directory for Mac.
 * @param {string} randomToken - random token to append to the cloned directory
 * @returns {string} cloned data directory, null if any of the sub files failed to copy
 */
export const cloneEdgeProfiles = (randomToken: string): string => {
  const baseDir = getDefaultEdgeDataDir();

  if (!baseDir) {
    return;
  }

  let destDir;

  destDir = path.join(baseDir, `oobee-${randomToken}`);

  if (fs.existsSync(destDir)) {
    // Don't delete since it will be handled at the end of the scan
    // deleteClonedEdgeProfiles(randomToken);
    // Assume it cloned and don't re-clone
  } else {
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    const baseOptions = {
      cwd: baseDir,
      recursive: true,
      absolute: true,
      nodir: true,
    };

    const cloneLocalStateFileSuccess = cloneLocalStateFile(baseOptions, destDir);
    if (cloneEdgeProfileCookieFiles(baseOptions, destDir) && cloneLocalStateFileSuccess) {
      return destDir;
    }

    consoleLogger.error('Failed to clone Edge profiles. You may be logged out of your accounts.');

    // Fall back to a clean profile directory to avoid launch failures from partial clones.
    try {
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.mkdirSync(destDir, { recursive: true });
      consoleLogger.warn('Using an empty cloned Edge profile directory due to clone failure.');
    } catch (cleanupError) {
      consoleLogger.error(`Unable to reset cloned Edge profile directory ${destDir}: ${cleanupError}`);
    }
  }

  // For future reference, return a null instead to halt the scan
  return destDir;
};

export const deleteClonedProfiles = (browser: string, randomToken: string): void => {
  if (browser === BrowserTypes.CHROME) {
    deleteClonedChromeProfiles(randomToken);
  } else if (browser === BrowserTypes.EDGE) {
    deleteClonedEdgeProfiles(randomToken);
  } else if (browser === BrowserTypes.CHROMIUM) {
    deleteClonedChromiumProfiles(randomToken);
  }
};

/**
 * Deletes all the cloned oobee directories in the Chrome data directory
 * @returns null
 */
export const deleteClonedChromeProfiles = (randomToken?: string): void => {
  const baseDir =
    getDefaultChromeDataDir() || (isChromeAppInstalledOnMac() ? emptyChromeProfilesDir : null);

  if (!baseDir) {
    return;
  }
  let destDir: string[];
  if (randomToken) {
    // Also match _pool* directories created by browser pool re-launches
    destDir = globSync(`oobee-${randomToken}*`, {
      cwd: baseDir,
      absolute: true,
    });
    if (destDir.length === 0) {
      destDir = [`${baseDir}/oobee-${randomToken}`];
    }
  } else {
    // Find all the oobee directories in the Chrome data directory
    destDir = globSync('**/oobee*', {
      cwd: baseDir,
      absolute: true,
    });
  }

  if (destDir.length > 0) {
    destDir.forEach(dir => {
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true });
        } catch (err) {
          consoleLogger.error(
            `CHROME Unable to delete ${dir} folder in the Chrome data directory. ${err}`,
          );
        }
      }
    });
    return;
  }

  consoleLogger.warn('Unable to find oobee directory in the Chrome data directory.');
  console.warn('Unable to find oobee directory in the Chrome data directory.');
};

/**
 * Deletes all the cloned oobee directories in the Edge data directory
 * @returns null
 */
export const deleteClonedEdgeProfiles = (randomToken?: string): void => {
  const baseDir = getDefaultEdgeDataDir();

  if (!baseDir) {
    console.warn(`Unable to find Edge data directory in the system.`);
    return;
  }
  let destDir: string[];
  if (randomToken) {
    // Also match _pool* directories created by browser pool re-launches
    destDir = globSync(`oobee-${randomToken}*`, {
      cwd: baseDir,
      absolute: true,
    });
    if (destDir.length === 0) {
      destDir = [`${baseDir}/oobee-${randomToken}`];
    }
  } else {
    // Find all the oobee directories in the Edge data directory
    destDir = globSync('**/oobee*', {
      cwd: baseDir,
      absolute: true,
    });
  }

  if (destDir.length > 0) {
    destDir.forEach(dir => {
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true });
        } catch (err) {
          consoleLogger.error(
            `EDGE Unable to delete ${dir} folder in the Chrome data directory. ${err}`,
          );
        }
      }
    });
  }
};

export const deleteClonedChromiumProfiles = (randomToken?: string): void => {
  const baseDir = getDefaultChromiumDataDir();

  if (!baseDir) {
    return;
  }
  let destDir: string[];
  if (randomToken) {
    destDir = [`${baseDir}/oobee-${randomToken}`];
  } else {
    // Find all the oobee directories in the Chrome data directory
    destDir = globSync('**/oobee*', {
      cwd: baseDir,
      absolute: true,
    });
  }

  if (destDir.length > 0) {
    destDir.forEach(dir => {
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true });
        } catch (err) {
          consoleLogger.error(
            `CHROMIUM Unable to delete ${dir} folder in the Chromium data directory. ${err}`,
          );
        }
      }
    });
    return;
  }

  consoleLogger.warn('Unable to find oobee directory in Chromium support directory');
  console.warn('Unable to find oobee directory in Chromium support directory');
};

export const getPlaywrightDeviceDetailsObject = (
  deviceChosen: string,
  customDevice: string,
  viewportWidth: number,
): DeviceDescriptor => {
  let playwrightDeviceDetailsObject = devices['Desktop Chrome']; // default to Desktop Chrome

  if (deviceChosen === 'Mobile' || customDevice === 'iPhone 11') {
    playwrightDeviceDetailsObject = devices['iPhone 11'];
  } else if (customDevice === 'Samsung Galaxy S9+') {
    playwrightDeviceDetailsObject = devices['Galaxy S9+'];
  } else if (viewportWidth) {
    playwrightDeviceDetailsObject = {
      viewport: { width: viewportWidth, height: 720 },
      isMobile: false,
      hasTouch: false,
      userAgent: devices['Desktop Chrome'].userAgent,
      deviceScaleFactor: 1,
      defaultBrowserType: 'chromium',
    };
  } else if (customDevice) {
    playwrightDeviceDetailsObject = devices[customDevice.replace(/_/g, ' ')];
  }
  return playwrightDeviceDetailsObject;
};

export const getScreenToScan = (
  deviceChosen: string,
  customDevice: string,
  viewportWidth: number,
): string => {
  if (deviceChosen) {
    return deviceChosen;
  }
  if (customDevice) {
    return customDevice;
  }
  if (viewportWidth) {
    return `CustomWidth_${viewportWidth}px`;
  }
  return 'Desktop';
};

export async function initModifiedUserAgent(
  browser?: string,
  _playwrightDeviceDetailsObject?: object,
  _userDataDirectory?: string,
) {
  // If the caller already set OOBEE_USER_AGENT, respect it and skip the
  // browser bootstrap.
  const preset = process.env.OOBEE_USER_AGENT?.trim();
  if (preset) {
    process.env.OOBEE_USER_AGENT = preset;
    return;
  }

  // UA bootstrap must not use persistent context / user-data-dir.
  // Force headless so this transient browser never flashes a visible window
  // (particularly on macOS, where there's no Xvfb indirection).
  const launchOptions = { ...getPlaywrightLaunchOptions(browser), headless: true };
  let browserInstance: Awaited<ReturnType<typeof constants.launcher.launch>> | undefined;

  try {
    browserInstance = await constants.launcher.launch(launchOptions);
    register(browserInstance as unknown as { close: () => Promise<void> });

    const context = await browserInstance.newContext();
    const page = await context.newPage();
    const defaultUA = await page.evaluate(() => navigator.userAgent);
    await context.close();

    const modifiedUA = defaultUA.includes('HeadlessChrome')
      ? defaultUA.replace('HeadlessChrome', 'Chrome')
      : defaultUA;

    // Do not mutate global CLI args with --user-agent=
    process.env.OOBEE_USER_AGENT = modifiedUA;
  } catch (error) {
    const fallbackUA =
      (typeof (_playwrightDeviceDetailsObject as any)?.userAgent === 'string' &&
        (_playwrightDeviceDetailsObject as any).userAgent) ||
      devices['Desktop Chrome'].userAgent;

    process.env.OOBEE_USER_AGENT = fallbackUA.includes('HeadlessChrome')
      ? fallbackUA.replace('HeadlessChrome', 'Chrome')
      : fallbackUA;

    consoleLogger.warn(
      `[UA] Failed to bootstrap user agent from browser (${(error as Error).message}). Using fallback Chrome UA string.`,
    );
  } finally {
    await browserInstance?.close();
  }
}

const cacheProxyInfo = getProxyInfo();

export async function launchPersistentSafeContext(
  userDataDir: string,
  options: Parameters<typeof constants.launcher.launchPersistentContext>[1],
) {
  await ensureAndInjectSafeBrowsing(userDataDir);
  return constants.launcher.launchPersistentContext(userDataDir, options);
}



/**
 * @param {string} browser browser name ("chrome" or "edge", null for chromium, the default Playwright browser)
 * @returns playwright launch options object. For more details: https://playwright.dev/docs/api/class-browsertype#browser-type-launch
 */
export const getPlaywrightLaunchOptions = (browser?: string): LaunchOptions => {
  const channel = browser || undefined;

  const resolution = proxyInfoToResolution(cacheProxyInfo);
  const shouldIgnoreMuteAudio =
    process.env.OOBEE_PLAYWRIGHT_IGNORE_DEFAULT_ARGS === '--mute-audio';

  // Start with your base args and sanitise
  const finalArgs = [...constants.launchOptionsArgs].filter(
    arg =>
      !arg.startsWith('--headless') &&
      !arg.startsWith('--user-agent=') &&
      arg !== '--mute-audio' &&
      !(browser === BrowserTypes.CHROME && arg === '--edge-skip-compat-layer-relaunch'),
  );

  // Cap browser disk cache to 10MB per instance to prevent storage bloat
  // during long crawls with multiple pool rotations
  finalArgs.push('--disk-cache-size=10485760');

  // A proxy only carries TCP. Without this, WebRTC (STUN/TURN over UDP) from a
  // scanned page goes straight to any address, bypassing the egress proxy
  // (01a25ace-asgard-0001).
  if (!finalArgs.some(arg => arg.startsWith('--force-webrtc-ip-handling-policy='))) {
    finalArgs.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  }

  // Prevent Windows from throttling background Chromium processes
  if (os.platform() === 'win32') {
    finalArgs.push('--disable-features=UseEcoQoSForBackgroundProcess');
  }

  // Headless flags (unchanged)
  if (process.env.CRAWLEE_HEADLESS === '1') {
    if (!finalArgs.includes('--mute-audio')) finalArgs.push('--mute-audio');
  }

  // Map resolution to Playwright options
  let proxyOpt: ProxySettings | undefined;
  switch (resolution.kind) {
    case 'manual':
      proxyOpt = resolution.settings;
      break;
    case 'none':
      // nothing
      break;
  }

  const safeBrowsingEnabled = !!process.env.GOOGLE_SAFE_BROWSING;

  const baseIgnoredArgs = shouldIgnoreMuteAudio
    ? ['--use-mock-keychain', '--mute-audio']
    : ['--use-mock-keychain'];

  const headless = process.env.CRAWLEE_HEADLESS === '1';

  // Playwright pushes --no-sandbox by default unless chromiumSandbox: true is set,
  // and Chrome shows an "unsupported command-line flag: --no-sandbox" yellow banner
  // whenever that flag is present. On host OSes we opt back into the sandbox so the
  // banner never appears. In containers (Docker / ECS Fargate) the sandbox cannot
  // start under default seccomp, so we leave --no-sandbox in place AND add
  // --test-type, which tells Chrome this is a test harness and suppresses the
  // yellow banner (and the "controlled by automated test software" one).
  // Playwright injects --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE <host>"
  // whenever a SOCKS5 proxy is set, which triggers Chrome's yellow
  // "unsupported command-line flag" banner. --test-type suppresses it (and the
  // automation info bar), matching what we already do in Docker.
  // Container detection covers non-Docker runtimes too (see
  // isRunningInContainer) — otherwise we'd re-enable the Chrome sandbox and
  // SIGABRT during zygote init under those seccomp profiles.
  const inDocker = isRunningInContainer();
  const usingProxy = resolution.kind === 'manual';
  if ((inDocker || usingProxy) && !finalArgs.includes('--test-type')) {
    finalArgs.push('--test-type');
  }

  const options: LaunchOptions = {
    ...(inDocker ? {} : { chromiumSandbox: true }),
    ignoreDefaultArgs: [...baseIgnoredArgs, ...getSafeBrowsingIgnoredArgs()],
    args: finalArgs,
    headless,
    ...(channel && { channel }),
    ...(proxyOpt ? { proxy: proxyOpt } : {}),
  };

  // SlowMo for debugging, can be set via env variable OOBEE_SLOWMO to avoid adding it as a CLI argument and causing confusion for users who don't need it
  if (!options.slowMo && process.env.OOBEE_SLOWMO && Number(process.env.OOBEE_SLOWMO) >= 1) {
    options.slowMo = Number(process.env.OOBEE_SLOWMO);
    consoleLogger.info(`Enabled browser slowMo with value: ${process.env.OOBEE_SLOWMO}ms`);
  }

  return options;
};

export type MainThreadIdleResult = {
  reason: string;
  waitedMs: number;
};

/**
 * Waits until the page's main thread has had `requiredIdle` consecutive idle
 * periods (requestIdleCallback with real idle time and no long tasks observed
 * in between), or until `timeoutMs` elapses.
 *
 * This is the CPU-contention-safe complement to DOM-quiet heuristics: a
 * wall-clock "no mutations for N ms" window can elapse while a starved
 * renderer is still parsing/compiling the framework bundle, so hydration
 * hasn't even started yet. A starved main thread does not yield idle periods,
 * so this check cannot be satisfied until the page's pending JS has run.
 */
// Playwright's messages for a page that's gone — not net::ERR_CONNECTION_CLOSED.
export const PAGE_GONE_ERROR_RE = /has been closed|Target crashed|was destroyed/i;

export const waitForMainThreadIdle = async (
  page: Page,
  timeoutMs: number = Number(process.env.OOBEE_IDLE_TIMEOUT_MS) || 10000,
): Promise<MainThreadIdleResult> => {
  const requiredIdle = Number(process.env.OOBEE_IDLE_CALLBACKS) || 3;
  const start = Date.now();
  if (timeoutMs <= 0) {
    return { reason: 'no idle budget', waitedMs: 0 };
  }

  let deadlineTimer: ReturnType<typeof setTimeout>;
  const result = await Promise.race([
    new Promise<{ reason: string }>(resolve => {
      deadlineTimer = setTimeout(
        () => resolve({ reason: 'idle hard deadline' }),
        timeoutMs,
      );
    }),
    page
      .evaluate(waitForMainThreadIdleInPage, { requiredIdle, timeoutMs })
      .catch((err: unknown) =>
        page.isClosed() || PAGE_GONE_ERROR_RE.test(String((err as Error)?.message ?? err))
          ? { reason: 'page closed' }
          : { reason: 'idle probe errored' },
      ),
  ]);
  clearTimeout(deadlineTimer);

  return { ...result, waitedMs: Date.now() - start };
};

export const waitForPageLoaded = async (page: Page): Promise<{ mainThreadBusy: boolean }> => {
  // Budgets are stacked (load, then stability), not shared, so a slow-loading
  // page still gets a fresh window to hydrate. Defaults are sized for busy
  // Docker containers under CPU contention; lower them locally via env vars
  // if crawl throughput matters more than tail-end hydration coverage.
  const loadTimeout      = Number(process.env.OOBEE_LOAD_TIMEOUT_MS)      || 30000;
  const stabilityTimeout = Number(process.env.OOBEE_STABILITY_TIMEOUT_MS) || 30000;
  const quietMs          = Number(process.env.OOBEE_QUIET_MS)             || 1500;
  const maxMutations     = Number(process.env.OOBEE_MAX_MUTATIONS)        || 5000;
  const assetWaitMs      = Number(process.env.OOBEE_ASSET_WAIT_MS)        || 5000;
  const idleTimeout      = Number(process.env.OOBEE_IDLE_TIMEOUT_MS)      || 10000;
  // Overall ceiling across every phase. The stacked per-phase budgets above
  // sum to ~85-100s worst case, which exceeds the crawlers' 90s
  // requestHandlerTimeoutSecs: Crawlee then closes the page mid-handler and
  // the rest of the handler (axe, click discovery) runs against a dead page.
  // Each phase below is clipped to whatever remains of this budget.
  const totalBudgetMs    = Number(process.env.OOBEE_PAGE_LOAD_BUDGET_MS)  || 60000;
  const budgetDeadline = Date.now() + totalBudgetMs;
  const remaining = (phaseMs: number) => Math.max(0, Math.min(phaseMs, budgetDeadline - Date.now()));

  // Phase 1 — wait for the `load` event (or its own hard deadline).
  const phase1Start = Date.now();
  let loadTimer: ReturnType<typeof setTimeout>;
  const loadReason = await Promise.race([
    page.waitForLoadState('load').then(() => 'load event fired').catch(() => 'load errored'),
    new Promise<string>(resolve => {
      loadTimer = setTimeout(() => resolve('load hard deadline'), remaining(loadTimeout));
    }),
  ]);
  clearTimeout(loadTimer);

  // Phase 1.5 — wait for the main thread to go idle before starting the
  // DOM-quiet window. Under CPU contention (e.g. concurrent scans sharing a
  // container) a renderer can still be parsing/compiling the framework bundle
  // well after `load`; the phase-2 quiet window would elapse before hydration
  // even begins and axe would scan the pre-hydration SSR markup.
  const preIdle = await waitForMainThreadIdle(page, remaining(idleTimeout));
  if (page.isClosed()) return { mainThreadBusy: false };

  // Phase 2 — wait for the DOM to stabilize OR the stability budget.
  //
  // networkidle used to be one of the racers here, but it's a false signal for
  // hydration: it fires after 500ms of no in-flight requests, which can happen
  // while pure-JS hydration is still mutating the DOM (e.g. injecting
  // role="tab" children into a role="tablist" container). The observer's own
  // initial quiet window is the correct "no work in progress" signal.
  const phase2Start = Date.now();
  const phase2BudgetMs = remaining(stabilityTimeout);
  let stabilityTimer: ReturnType<typeof setTimeout>;
  const stabilityReason = await Promise.race([
    new Promise<string>(resolve => {
      stabilityTimer = setTimeout(() => resolve('stability hard deadline'), phase2BudgetMs);
    }),
    page.evaluate(
      ({
        stabilityTimeout: OBSERVER_TIMEOUT,
        quietMs: QUIET_MS,
        maxMutations: MAX_MUTATIONS,
      }) => {
        return new Promise<string>(resolve => {
          if (document.contentType === 'application/pdf') {
            resolve('pdf short-circuit');
            return;
          }

          const root = document.documentElement || document.body;
          if (!(root instanceof Node)) {
            resolve('no root to observe');
            return;
          }

          let timeout: ReturnType<typeof setTimeout>;
          let mutationCount = 0;
          const NOVELTY_THRESHOLD = 3;
          const signatureCounts = new WeakMap<Element, Map<string, number>>();

          const observer = new MutationObserver(mutationsList => {
            mutationCount++;
            if (mutationCount > MAX_MUTATIONS) {
              // Hitting the cap during heavy hydration would previously resolve
              // as "loaded" mid-storm — the exact race we're trying to close.
              // Instead, disconnect the observer (stop the runaway) and let the
              // outer stability deadline (or the pending quiet timer) decide
              // when to release. The page is either genuinely animating (in
              // which case we'll hit the deadline and scan what we have) or
              // still hydrating heavily (in which case the deadline gives it
              // as long as the budget allows).
              observer.disconnect();
              return;
            }

            // Only reset the quiet timer for novel mutations. Repeated mutations on
            // the same (element, attribute) — e.g. a dropdown flipping class during
            // page init — are treated as churn, not as a signal the DOM is still
            // loading.
            let sawNovel = false;
            for (const mutation of mutationsList) {
              if (!(mutation.target instanceof Element)) continue;
              const key =
                mutation.type === 'attributes'
                  ? `attr:${mutation.attributeName}`
                  : mutation.type;
              let perElement = signatureCounts.get(mutation.target);
              if (!perElement) {
                perElement = new Map<string, number>();
                signatureCounts.set(mutation.target, perElement);
              }
              const count = (perElement.get(key) || 0) + 1;
              perElement.set(key, count);
              if (count <= NOVELTY_THRESHOLD) sawNovel = true;
            }

            if (!sawNovel) return;

            clearTimeout(timeout);
            timeout = setTimeout(() => {
              observer.disconnect();
              resolve('dom stabilized after mutations');
            }, QUIET_MS);
          });

          // Initial quiet window: even if no mutations fire, hold for QUIET_MS
          // after load so hydration that starts slightly late still gets caught.
          timeout = setTimeout(() => {
            observer.disconnect();
            resolve('initial quiet window elapsed');
          }, Math.min(QUIET_MS, OBSERVER_TIMEOUT));

          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
          });
        });
      },
      { stabilityTimeout: phase2BudgetMs, quietMs, maxMutations },
    ).catch(() => 'observer errored'),
  ]);
  clearTimeout(stabilityTimer);

  // Post-quiet idle check — the quiet window is wall-clock based, so a
  // hydration task that was queued behind a starved main thread can run right
  // as it closes. If the main thread did work since, give the DOM one more
  // (bounded) quiet window to settle that work.
  const postIdleStart = Date.now();
  // A page that never yielded idle in phase 1.5 is perpetually busy (heavy
  // ads, spin loops) rather than starved — don't pay the full idle budget
  // twice; one quiet window's worth is enough to catch a just-queued task.
  const preIdleTimedOut = !preIdle.reason.startsWith('main thread idle');
  let postIdle = await waitForMainThreadIdle(page, remaining(preIdleTimedOut ? quietMs : idleTimeout));
  let resettleReason = 'skipped';
  // Only resettle when the thread demonstrably did work and then went idle —
  // re-running for a perpetually busy page would just burn more budget.
  if (
    postIdle.reason === 'main thread idle after work' &&
    stabilityReason !== 'stability hard deadline'
  ) {
    // Bounded by the same cap as the initial quiet window's outer deadline so
    // a page that never stops mutating can't extend the wait indefinitely.
    const resettleCapMs = remaining(Math.min(stabilityTimeout, quietMs * 4));
    let resettleTimer: ReturnType<typeof setTimeout>;
    resettleReason = await Promise.race([
      new Promise<string>(resolve => {
        resettleTimer = setTimeout(() => resolve('resettle hard deadline'), resettleCapMs);
      }),
      page
        .evaluate(
          ({ quietMs: QUIET_MS }) =>
            new Promise<string>(resolve => {
              const root = document.documentElement || document.body;
              if (!(root instanceof Node)) {
                resolve('no root to observe');
                return;
              }
              let timeout: ReturnType<typeof setTimeout>;
              const observer = new MutationObserver(() => {
                clearTimeout(timeout);
                timeout = setTimeout(() => {
                  observer.disconnect();
                  resolve('resettled after mutations');
                }, QUIET_MS);
              });
              timeout = setTimeout(() => {
                observer.disconnect();
                resolve('resettle quiet window elapsed');
              }, QUIET_MS);
              observer.observe(root, { childList: true, subtree: true, attributes: true });
            }),
          { quietMs },
        )
        .catch(() => 'resettle errored'),
    ]);
    clearTimeout(resettleTimer);
    postIdle = await waitForMainThreadIdle(page, remaining(idleTimeout));
  }
  const postIdleMs = Date.now() - postIdleStart;
  if (page.isClosed()) return { mainThreadBusy: false };

  // Phase 2.5 — wait for fonts and images (raster + SVG-as-<img>) to finish
  // loading. Both are deterministic browser signals: font swap reflows every
  // text-bearing element (color-contrast), and image/SVG load resolves the
  // intrinsic dimensions that anchor tags depend on (target-size). MutationObserver
  // in phase 2 doesn't catch these — a font swap or SVG paint doesn't necessarily
  // produce a DOM mutation, but it does change measured geometry.
  const phase25Start = Date.now();
  let assetTimer: ReturnType<typeof setTimeout>;
  const phase25Reason = await Promise.race([
    new Promise<string>(resolve => {
      assetTimer = setTimeout(() => resolve('asset hard deadline'), remaining(assetWaitMs));
    }),
    page
      .evaluate(
        () =>
          Promise.all([
            'fonts' in document && document.fonts?.ready
              ? document.fonts.ready.then(() => undefined)
              : Promise.resolve(),
            Promise.all(
              (Array.from(document.images) as HTMLImageElement[])
                .filter(img => !img.complete)
                .map(
                  img =>
                    new Promise<void>(res => {
                      const done = () => res();
                      img.addEventListener('load', done, { once: true });
                      img.addEventListener('error', done, { once: true });
                    }),
                ),
            ).then(() => undefined),
          ]).then(() => 'assets loaded'),
      )
      .catch(() => 'asset probe errored'),
  ]);
  clearTimeout(assetTimer);

  const phase1Ms = phase2Start - phase1Start - preIdle.waitedMs;
  const phase2Ms = postIdleStart - phase2Start;
  const phase25Ms = Date.now() - phase25Start;
  const idleSummary =
    `preIdle="${preIdle.reason}" (${preIdle.waitedMs}ms) ` +
    `postIdle="${postIdle.reason}" resettle="${resettleReason}" (${postIdleMs}ms)`;
  // Log at debug level so operators can spot pages that need bigger budgets
  // (i.e. pages resolving via a hard deadline rather than a stability signal).
  // Emit warn only when we time out on stability — that's the case that most
  // often produces the intermittent hydration-timing findings.
  if (page.isClosed()) return { mainThreadBusy: false };
  let pageUrl: string;
  try {
    pageUrl = page.url();
  } catch {
    pageUrl = '<unknown>';
  }

  if (Date.now() >= budgetDeadline) {
    consoleLogger.warn(
      `waitForPageLoaded: overall budget exhausted on ${pageUrl} (OOBEE_PAGE_LOAD_BUDGET_MS=${totalBudgetMs}); ` +
        `later phases were cut short. load="${loadReason}" stability="${stabilityReason}" assets="${phase25Reason}" ${idleSummary}`,
    );
  } else if (stabilityReason === 'stability hard deadline') {
    consoleLogger.warn(
      `waitForPageLoaded: stability hard deadline on ${pageUrl} after ${phase1Ms}ms load + ${phase2Ms}ms stability + ${phase25Ms}ms assets. ` +
        `Page may still be hydrating. Consider raising OOBEE_STABILITY_TIMEOUT_MS (current: ${stabilityTimeout}) ` +
        `or OOBEE_QUIET_MS (current: ${quietMs}). ${idleSummary}`,
    );
  } else if (preIdle.reason === 'page closed' || postIdle.reason === 'page closed') {
    consoleLogger.warn(
      `waitForPageLoaded: page closed or renderer crashed (likely out of memory) on ${pageUrl} during the idle gate. ${idleSummary}`,
    );
  } else if (postIdle.reason !== 'main thread idle' && postIdle.reason !== 'main thread idle after work') {
    // The main thread never went idle within budget — almost always CPU
    // starvation (too many concurrent pages/scans for the available cores).
    consoleLogger.warn(
      `waitForPageLoaded: main thread still busy on ${pageUrl} — results may reflect a partially hydrated page. ` +
        `Consider lowering concurrency (-t) or raising OOBEE_IDLE_TIMEOUT_MS (current: ${idleTimeout}). ${idleSummary}`,
    );
  } else {
    consoleLogger.debug(
      `waitForPageLoaded: ${pageUrl} load="${loadReason}" (${phase1Ms}ms) stability="${stabilityReason}" (${phase2Ms}ms) assets="${phase25Reason}" (${phase25Ms}ms) ${idleSummary}`,
    );
  }
  return {
    mainThreadBusy:
      postIdle.reason !== 'main thread idle' &&
      postIdle.reason !== 'main thread idle after work' &&
      postIdle.reason !== 'page closed',
  };
};

function isValidHttpUrl(urlString: string) {
  const pattern = /^(http|https):\/\/[^ "]+$/;
  return pattern.test(urlString);
}

export const isFilePath = (url: string): boolean => {
  const driveLetterPattern = /^[A-Z]:/i;
  const backslashPattern = /\\/;
  return (
    /^\s*file:/i.test(url) ||
    url.startsWith('/') ||
    driveLetterPattern.test(url) ||
    backslashPattern.test(url) ||
    url.startsWith('./') ||
    url.startsWith('../') ||
    url.startsWith('.\\') ||
    url.startsWith('..\\')
  );
};

export function convertLocalFileToPath(url: string): string {
  if (url.startsWith('file://')) {
    url = fileURLToPath(url);
  }
  return url;
}

export function convertPathToLocalFile(filePath: string): string {
  if (filePath.startsWith('/')) {
    filePath = pathToFileURL(filePath).toString();
  }
  return filePath;
}

export function convertToFilePath(fileUrl: string) {
  // Parse the file URL
  const parsedUrl = url.parse(fileUrl);
  // Decode the URL-encoded path
  const filePath = decodeURIComponent(parsedUrl.path);
  // Return the file path without the 'file://' prefix
  return filePath;
}

// Chromium launch options for a browser that scans untrusted pages: the guarded
// egress proxy sits in front of whatever proxy the operator configured. Every
// browser that runs addUrlGuardScript must be launched through this (or
// withEgressProxy directly); tests/asgard01a26360.test.mjs enforces it.
// egressProxy.ts imports from here, so it is loaded lazily.
export const getEgressLaunchOptions = async (
  browser: string | undefined,
  entryIsInternal: boolean,
): Promise<LaunchOptions> => {
  const { withEgressProxy } = await import('../crawlers/guards/egressProxy.js');
  return withEgressProxy(getPlaywrightLaunchOptions(browser), entryIsInternal);
};
