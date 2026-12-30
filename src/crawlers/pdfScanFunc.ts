import { IssueScreenshotDirectories } from '../constants/scanCapturePaths.js';
import { spawnSync } from 'child_process';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import type { FileHandle } from 'fs/promises';
import { ensureDirSync, ReadStream } from 'fs-extra';
import { Request } from 'crawlee';
import type { BaseHttpClient, Session, StreamingHttpResponse } from 'crawlee';
import { getPageFromContext, getPdfScreenshots, loadStructureTree } from '../screenshotFunc/pdfScreenshotFunc.js';
import type { PageInfo } from '../mergeAxeResults.js';
import { consoleLogger, guiInfoLog, silentLogger } from '../logs.js';
import constants, {
  getExecutablePath,
  guiInfoStatusTypes,
  STATUS_CODE_METADATA,
  UrlsCrawled,
} from '../constants/constants.js';
import { cleanUpAndExit, getPdfStoragePath, getStoragePath } from '../utils.js';
import { classifyServerAddress } from '../constants/common.js';
import { error } from 'console';

const require = createRequire(import.meta.url);

// CONSTANTS

type RulesMap = { [key: string]: TransformedRuleObject };
// Classes
class TranslatedObject {
  goodToFix: {
    rules: RulesMap;
    totalItems: number;
  };
  mustFix: {
    rules: RulesMap;
    totalItems: number;
  };
  needsReview: {
    rules: RulesMap;
    totalItems: number;
  };
  url: string = '';
  pageTitle: string = '';
  filePath: string = '';
  totalItems: number = 0;

  constructor() {
    this.goodToFix = {
      rules: {},
      totalItems: 0,
    };
    this.mustFix = {
      rules: {},
      totalItems: 0,
    };
    this.needsReview = {
      rules: {},
      totalItems: 0,
    };
  }
}
export class TransformedRuleObject {
  description: string;
  totalItems: number;
  conformance: string[];
  items: { message: string; page: number; screenshotPath?: string; context: string }[];

  constructor() {
    this.description = '';
    this.totalItems = 0;
    this.conformance = [];
    this.items = [];
  }
}

// VeraPDF Scan Results types
type VeraPdfScanResults = { report: Report };

type Report = {
  buildInformation: BuildInformation;
  jobs: Job[];
  batchSummary: BatchSummary;
};

type BuildInformation = {
  releaseDetails: ReleaseDetail[];
};

type ReleaseDetail = {
  id: string;
  version: string;
  buildDate: number;
};

type Job = {
  itemDetails: ItemDetails;
  validationResult: ValidationResult;
  processingTime: ProcessingTime;
};

type ItemDetails = {
  name: string;
  size: number;
};

type ValidationResult = {
  details: ValidationDetails;
  jobEndStatus: string;
  profileName: string;
  statement: string;
  compliant: boolean;
};

type ValidationDetails = {
  passedRules: number;
  failedRules: number;
  passedChecks: number;
  failedChecks: number;
  ruleSummaries: RuleSummary[];
};

type RuleSummary = {
  ruleStatus: string;
  specification: string;
  clause: string;
  testNumber: number;
  status: string;
  failedChecks: number;
  description: string;
  object: string;
  test: string;
  checks: Check[];
};

type Check = {
  status: string;
  context: string;
  errorMessage: string;
  errorArguments: any[];
};

type ProcessingTime = {
  start: number;
  finish: number;
  duration: string;
  difference: number;
};

type BatchSummary = {
  duration: Duration;
  totalJobs: number;
  outOfMemory: number;
  veraExceptions: number;
  failedEncryptedJobs: number;
  failedParsingJobs: number;
  validationSummary: ValidationSummary;
  featuresSummary: FeaturesSummary;
  repairSummary: RepairSummary;
  multiJob: boolean;
};

type Duration = {
  start: number;
  finish: number;
  duration: string;
  difference: number;
};

type ValidationSummary = {
  nonCompliantPdfaCount: number;
  compliantPdfaCount: number;
  failedJobCount: number;
  totalJobCount: number;
  successfulJobCount: number;
};

type FeaturesSummary = {
  failedJobCount: number;
  totalJobCount: number;
  successfulJobCount: number;
};

type RepairSummary = {
  failedJobCount: number;
  totalJobCount: number;
  successfulJobCount: number;
};
// AAA: 1.4.8, 2.4.9
// AA: 1.3.4, 1.4.3, 1.4.4, 1.4.10
// A: 1.3.1, 4.1.1, 4.1.2
const LEVEL_AAA = ['2.4.9', '1.4.8'];
const LEVEL_AA = ['1.3.4', '1.4.3', '1.4.4', '1.4.10'];
const LEVEL_A = ['1.3.1', '4.1.1', '4.1.2'];
const clauseToLevel = {
  // mapping of clause to its A/AA/AAA level
  ...LEVEL_AAA.reduce((prev, curr) => {
    prev[curr] = 'wcag2aaa';
    return prev;
  }, {}),
  ...LEVEL_AA.reduce((prev, curr) => {
    prev[curr] = 'wcag2aa';
    return prev;
  }, {}),
  ...LEVEL_A.reduce((prev, curr) => {
    prev[curr] = 'wcag2a';
    return prev;
  }, {}),
};

const metaToCategoryMap = {
  critical: 'mustFix',
  error: 'goodToFix',
  serious: 'goodToFix',
  warning: 'goodToFix',
  ignore: 'goodToFix',
};

const EXCLUDED_RULES = {
  '1.3.4': { 1: true }, // test for page orientation deemed a false positive, so its excluded
};

const isRuleExcluded = (rule: RuleSummary) => {
  const isExcluded = EXCLUDED_RULES[rule.clause]
    ? EXCLUDED_RULES[rule.clause][rule.testNumber]
    : false;
  return isExcluded || LEVEL_AAA.includes(rule.clause);
};

const getVeraExecutable = () => {
  let veraPdfExe: string;
  if (os.platform() === 'win32') {
    veraPdfExe = getExecutablePath('**/verapdf', 'verapdf.bat');
  } else {
    veraPdfExe = getExecutablePath('**/verapdf', 'verapdf');
  }
  if (!veraPdfExe) {
    const veraPdfExeNotFoundError =
      'Could not find veraPDF executable.  Please ensure veraPDF is installed at current directory.';
    consoleLogger.error(veraPdfExeNotFoundError);
    consoleLogger.error(veraPdfExeNotFoundError);
  }
  return veraPdfExe;
};

const PDF_MAGIC = Buffer.from('%PDF-');

// PDF 1.7 §7.5.5 requires %%EOF to be the last line of the file; allow for trailing
// whitespace and the byte-offset slack that real-world writers introduce.
const PDF_EOF_SEARCH_WINDOW = 1024;

// Checked against the file on disk rather than an in-memory buffer so that arbitrarily
// large PDFs never have to be fully resident.
const isPdfFile = async (filePath: string): Promise<boolean> => {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const { size } = await handle.stat();
    if (size < PDF_MAGIC.length) return false;

    const head = Buffer.alloc(PDF_MAGIC.length);
    await handle.read(head, 0, head.length, 0);
    if (!head.equals(PDF_MAGIC)) return false;

    const tailLength = Math.min(PDF_EOF_SEARCH_WINDOW, size);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, size - tailLength);
    return tail.includes('%%EOF');
  } catch (e) {
    consoleLogger.error(`Unable to verify PDF at ${filePath}: ${e}`);
    return false;
  } finally {
    await handle?.close();
  }
};

// Downloads are kicked off from the request handler and only awaited once the crawl has
// finished, so Crawlee's autoscaled pool does not throttle them. Without a cap, a
// PDF-heavy site opens one socket per PDF link found. Shared across crawlers so an
// intelligent scan running crawlSitemap then crawlDomain stays under one budget.
const MAX_CONCURRENT_PDF_DOWNLOADS = 4;

// Hard cap on a single PDF download (asgard-0008). Streaming keeps memory flat
// but leaves disk unbounded without this — enforced via a Content-Length
// pre-check plus a running byte counter that aborts the stream.
const MAX_PDF_DOWNLOAD_BYTES = (() => {
  const v = parseInt(process.env.OOBEE_PDF_MAX_DOWNLOAD_BYTES ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 100 * 1024 * 1024; // default 100 MB
})();

// asgard-0004: egress policy for the server-side PDF fetch.
//
// handlePdfDownload fetches from the Node process, not the browser, so none
// of the browser-side guards apply. The URL comes from scanned content (page
// links, sitemap <loc> entries), so a hostile site can point it anywhere.
// Policy matches crawlDomain's navigation guard:
//  - link-local / cloud-metadata: always refused.
//  - loopback / RFC1918 / CGNAT / ULA: refused unless the operator's entry URL
//    is itself internal (scanning an intranet or localhost app keeps working).
//    OOBEE_ALLOW_INTERNAL_TARGETS=1 still lifts the private-range part.
// Enforced at every point the destination can change:
//  1. the request URL, when its host is an IP literal (got skips DNS for those);
//  2. every DNS answer, via got's dnsLookup — covers hostnames, redirect hops to
//     hostnames and DNS rebinding, because the check runs on the exact address
//     the socket will connect to;
//  3. every redirect hop, via followRedirect — covers IP-literal Location headers;
//  4. the connected peer address (response.ip) as a final backstop.
const REFUSED_ADDR_CODE = 'EOOBEE_REFUSED_ADDR';

const refusedAddrError = (detail: string): Error =>
  Object.assign(new Error(`Refusing PDF download from internal/metadata address: ${detail}`), {
    code: REFUSED_ADDR_CODE,
  });

const isRefusedAddrError = (e: unknown): boolean => {
  const err = e as { code?: string; cause?: { code?: string }; message?: string } | undefined;
  return (
    err?.code === REFUSED_ADDR_CODE ||
    err?.cause?.code === REFUSED_ADDR_CODE ||
    String(err?.message ?? '').includes('Refusing PDF download from internal/metadata address')
  );
};

export const isRefusedPdfEgressAddress = (ip: string, entryIsInternal: boolean): boolean => {
  const kind = classifyServerAddress(ip);
  return kind === 'metadata' || (kind === 'internal' && !entryIsInternal);
};

const ipLiteralOf = (hostname: string): string | null => {
  const bare = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(bare) ? bare : null;
};

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | dns.LookupAddress[],
  family?: number,
) => void;

export const createPdfEgressGuards = (entryIsInternal: boolean) => {
  const assertUrlAllowed = (target: string): void => {
    const parsed = new URL(target);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw refusedAddrError(`${target} (non-http(s) scheme)`);
    }
    const literal = ipLiteralOf(parsed.hostname);
    if (literal && isRefusedPdfEgressAddress(literal, entryIsInternal)) {
      throw refusedAddrError(target);
    }
  };

  const dnsLookup = (
    hostname: string,
    options: dns.LookupOptions | LookupCallback,
    callback?: LookupCallback,
  ): void => {
    let opts: dns.LookupOptions = {};
    let cb = callback as LookupCallback;
    if (typeof options === 'function') {
      cb = options;
    } else {
      opts = options || {};
    }
    dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) {
        cb(err);
        return;
      }
      const list = addresses as dns.LookupAddress[];
      if (list.some(a => isRefusedPdfEgressAddress(a.address, entryIsInternal))) {
        cb(refusedAddrError(`${hostname} -> ${list.map(a => a.address).join(', ')}`) as NodeJS.ErrnoException);
        return;
      }
      if (opts.all) {
        cb(null, list);
        return;
      }
      if (list.length === 0) {
        cb(Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
        return;
      }
      cb(null, list[0].address, list[0].family);
    });
  };

  const followRedirect = (response: { url?: string; headers?: Record<string, unknown> }): boolean => {
    const location = response?.headers?.location;
    if (typeof location !== 'string' || !location) return true;
    // got follows a UTF-8 re-decoding of the latin1 header string, e.g. raw
    // bytes "²130706433" become 127.0.0.1 there but a punycode host here.
    assertUrlAllowed(new URL(Buffer.from(location, 'binary').toString(), response.url).href);
    assertUrlAllowed(new URL(location, response.url).href);
    return true;
  };

  // got-scraping probes ALPN with its own tls.connect() before each https
  // request, and that socket never uses got's dnsLookup. This probe does.
  const resolveProtocol = (options: AlpnProbeOptions): Promise<AlpnProbeResult> => {
    const key = `${options.host}:${options.port}:${[...(options.ALPNProtocols || [])].sort().join(',')}`;
    if (alpnCache.has(key)) return Promise.resolve({ alpnProtocol: alpnCache.get(key) });
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        ...options,
        port: Number(options.port),
        lookup: dnsLookup as unknown as net.LookupFunction,
      });
      socket.once('secureConnect', () => {
        const { alpnProtocol } = socket;
        socket.destroy();
        if (alpnCache.size >= 256) alpnCache.clear();
        alpnCache.set(key, alpnProtocol);
        resolve({ alpnProtocol });
      });
      socket.once('timeout', () => {
        const { alpnProtocol } = socket;
        socket.destroy();
        resolve({ alpnProtocol, timeout: true });
      });
      socket.once('error', reject);
    });
  };

  // got rejects unknown top-level options, so set it where got-scraping reads it.
  // got rebuilds Options on each redirect without re-running init hooks, so set
  // it again in beforeRedirect, which runs before the hop's beforeRequest hooks
  // (including got-scraping's ALPN probe) (01a25a5c-asgard-0002).
  const installResolveProtocol = (options: object) => {
    (options as { resolveProtocol?: typeof resolveProtocol }).resolveProtocol = resolveProtocol;
  };
  // got keeps a static Cookie header across same-host redirects whatever the
  // scheme, so an https -> http hop would send Secure cookies in cleartext.
  // Drop the header on a downgrade instead of refusing the download
  // (01a25de4-asgard-0002).
  const onRedirect = (options: any, response?: { url?: string }) => {
    installResolveProtocol(options);
    try {
      const from = response?.url ? new URL(response.url) : null;
      const to = options?.url ? new URL(String(options.url)) : null;
      if (from && to && from.protocol === 'https:' && to.protocol === 'http:' && options.headers) {
        for (const name of Object.keys(options.headers)) {
          if (name.toLowerCase() === 'cookie') delete options.headers[name];
        }
      }
    } catch {
      // unparseable hop: the egress followRedirect hook refuses it anyway
    }
  };
  const hooks = {
    init: [(_raw: unknown, options: object) => installResolveProtocol(options)],
    beforeRedirect: [onRedirect],
  };

  return { assertUrlAllowed, dnsLookup, followRedirect, hooks };
};

type AlpnProbeOptions = tls.ConnectionOptions & {
  host: string;
  port: number | string;
  ALPNProtocols?: string[];
};
type AlpnProbeResult = { alpnProtocol?: string | false | null; timeout?: boolean };
const alpnCache = new Map<string, string | false | null>();

// asgard-0009 (2026-10-09 scan): PDF URLs come from scanned pages and can carry
// a malformed percent-escape (e.g. "%E0%A4%A"), on which decodeURI throws
// URIError and aborts the PDF scan. Fall back to the raw URL instead.
export const safeDecodeUri = (value: string): string => {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
};

let inFlightPdfDownloads = 0;
const waitingPdfDownloads: (() => void)[] = [];

const acquirePdfDownloadSlot = (): Promise<void> => {
  if (inFlightPdfDownloads < MAX_CONCURRENT_PDF_DOWNLOADS) {
    inFlightPdfDownloads += 1;
    return Promise.resolve();
  }
  return new Promise<void>(resolve => waitingPdfDownloads.push(resolve));
};

const releasePdfDownloadSlot = () => {
  const next = waitingPdfDownloads.shift();
  if (next) {
    // Hand the slot straight over so the in-flight count never dips and lets an
    // unrelated caller slip past the cap.
    next();
    return;
  }
  inFlightPdfDownloads -= 1;
};

// One controller per crawl's download list, so the PDF stage can cancel the
// downloads still running when the scan duration runs out.
const pdfDownloadAborts = new WeakMap<Promise<void>[], AbortController>();
const pdfDownloadController = (pdfDownloads: Promise<void>[]) => {
  let controller = pdfDownloadAborts.get(pdfDownloads);
  if (!controller) {
    controller = new AbortController();
    pdfDownloadAborts.set(pdfDownloads, controller);
  }
  return controller;
};

export const handlePdfDownload = (
  randomToken: string,
  pdfDownloads: Promise<void>[],
  request: Request,
  httpClient: BaseHttpClient,
  urlsCrawled: UrlsCrawled,
  session?: Session,
  // asgard-0004: true when the operator's entry URL is itself internal
  // (localhost / intranet scan). Required so no caller silently gets the
  // wrong egress policy.
  entryIsInternal = false,
  // Settles a page-budget slot the caller claimed before the download.
  budget?: { onScanned: () => void; onNotScanned: () => void },
  // Mirrors the crawl's TLS policy (OOBEE_ALLOW_INSECURE_TLS, never with
  // credentials). Defaults to enforcing certificate validation.
  allowInsecureTls = false,
): { pdfFileName: string; url: string } => {
  const pdfFileName = randomUUID();
  const { url } = request;
  const pageTitle = safeDecodeUri(request.url).split('/').pop() || request.url;
  const pdfFilePath = `${getPdfStoragePath(randomToken)}/${pdfFileName}.pdf`;

  let pageStatusCode: number | undefined;
  let pageStatusMessage = '';
  const recordNotScanned = (bucket: PageInfo[], metadata: string, httpStatusCode: number, message = metadata) => {
    guiInfoLog(guiInfoStatusTypes.SKIPPED, {
      numScanned: urlsCrawled.scanned.length,
      urlScanned: request.url,
      statusCode: pageStatusCode,
      message,
    });
    bucket.push({
      url: request.url,
      pageTitle: request.url,
      actualUrl: request.url, // because about:blank is not useful
      metadata,
      httpStatusCode,
    });
  };

  let scanned = false;
  const { signal } = pdfDownloadController(pdfDownloads);
  const cancelled = () => consoleLogger.info(`Scan duration exceeded. Skipping PDF download: ${url}`);
  pdfDownloads.push(
    (async () => {
      // Only http(s) is fetched here. A file:// PDF is already on disk — crawlLocalFile
      // copies it into the scan folder directly — and got has no file:// handler, so a
      // local-sitemap entry reaching this point would otherwise throw.
      let protocol = '';
      try {
        protocol = new URL(url).protocol;
      } catch {
        protocol = '';
      }
      if (protocol !== 'http:' && protocol !== 'https:') {
        consoleLogger.info(`Skipping PDF with non-http(s) scheme: ${url}`);
        recordNotScanned(urlsCrawled.userExcluded, STATUS_CODE_METADATA[1], 0);
        return;
      }

      const egress = createPdfEgressGuards(entryIsInternal);
      try {
        egress.assertUrlAllowed(url);
      } catch (e) {
        consoleLogger.warn(`${(e as Error).message}`);
        recordNotScanned(urlsCrawled.userExcluded, STATUS_CODE_METADATA[0], 0);
        return;
      }

      await acquirePdfDownloadSlot();
      try {
        if (signal.aborted) {
          cancelled();
          return;
        }
        let response: StreamingHttpResponse;
        try {
          // This fetch bypasses the browser, so it inherits none of the cookies the
          // crawl has already earned (login, consent gate, WAF clearance). Crawlee's
          // `sendRequest` used to inject the session cookie jar for us, but
          // `GotScrapingHttpClient.stream()` discards `cookieJar` outright — the
          // cookies have to travel as a plain header instead. Without this, PDFs on
          // an authenticated or challenge-gated origin come back 403 and get filed
          // as skipped rather than scanned.
          const cookieHeader = session?.getCookieString(url);
          response = await httpClient.stream({
            url,
            method: 'GET',
            headers: { ...request.headers, ...(cookieHeader ? { Cookie: cookieHeader } : {}) },
            // Keeps got-scraping's generated TLS/header fingerprint stable per
            // session, matching what the browser already presented to this origin.
            sessionToken: session,
            // got-scraping defaults to rejectUnauthorized:false; follow the crawl's TLS policy.
            https: { rejectUnauthorized: !allowInsecureTls },
            // asgard-0004: check every resolved address and every redirect hop.
            dnsLookup: egress.dnsLookup,
            followRedirect: egress.followRedirect,
            hooks: egress.hooks,
            signal,
          });
        } catch (e) {
          if (signal.aborted) {
            cancelled();
            return;
          }
          if (isRefusedAddrError(e)) {
            consoleLogger.warn(`Refusing PDF download from internal/metadata address: ${url}`);
            recordNotScanned(urlsCrawled.userExcluded, STATUS_CODE_METADATA[0], 0);
            return;
          }
          consoleLogger.error(`Unable to request PDF at ${url}: ${e}`);
          recordNotScanned(urlsCrawled.error, STATUS_CODE_METADATA[2], 0, e instanceof Error ? e.message : String(e));
          return;
        }

        pageStatusCode = response.statusCode;
        pageStatusMessage = response.statusMessage || '';

        // Backstop: the address actually connected to (e.g. via a proxy-less
        // path that bypassed dnsLookup).
        if (response.ip && isRefusedPdfEgressAddress(response.ip, entryIsInternal)) {
          response.stream.destroy();
          consoleLogger.warn(`Refusing PDF download: ${url} connected to internal/metadata address ${response.ip}`);
          recordNotScanned(urlsCrawled.userExcluded, STATUS_CODE_METADATA[0], 0);
          return;
        }

        if (response.statusCode !== 200) {
          response.stream.destroy();
          recordNotScanned(
            urlsCrawled.userExcluded,
            STATUS_CODE_METADATA[response.statusCode] || STATUS_CODE_METADATA[1],
            0,
            pageStatusMessage,
          );
          return;
        }

        // Reject before streaming when the server advertises an oversized body.
        const declaredLength = Number(response.headers?.['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_PDF_DOWNLOAD_BYTES) {
          response.stream.destroy();
          recordNotScanned(urlsCrawled.userExcluded, STATUS_CODE_METADATA[1], 0);
          return;
        }

        try {
          // Abort mid-stream once the running byte count exceeds the cap, so a
          // server that lies about (or omits) Content-Length still can't fill disk.
          let downloadedBytes = 0;
          const enforceSizeCap = new Transform({
            transform(chunk, _encoding, callback) {
              downloadedBytes += chunk.length;
              if (downloadedBytes > MAX_PDF_DOWNLOAD_BYTES) {
                callback(new Error(`PDF at ${url} exceeds ${MAX_PDF_DOWNLOAD_BYTES}-byte download cap`));
                return;
              }
              callback(null, chunk);
            },
          });
          await pipeline(response.stream, enforceSizeCap, fs.createWriteStream(pdfFilePath, { flags: 'w' }));
        } catch (e) {
          await fs.promises.rm(pdfFilePath, { force: true });
          if (signal.aborted) {
            cancelled();
            return;
          }
          consoleLogger.error(`Unable to save PDF at ${url}: ${e}`);
          recordNotScanned(urlsCrawled.error, STATUS_CODE_METADATA[2], 0, e instanceof Error ? e.message : String(e));
          return;
        }
      } finally {
        releasePdfDownloadSlot();
      }

      if (await isPdfFile(pdfFilePath)) {
        guiInfoLog(guiInfoStatusTypes.SCANNED, {
          numScanned: urlsCrawled.scanned.length,
          urlScanned: request.url,
          statusCode: pageStatusCode,
          message: pageStatusMessage,
        });
        urlsCrawled.scanned.push({
          url: request.url,
          pageTitle,
          actualUrl: url,
        });
        scanned = true;
        return;
      }

      // Keep non-PDF payloads out of the folder veraPDF is pointed at.
      await fs.promises.rm(pdfFilePath, { force: true });
      guiInfoLog(guiInfoStatusTypes.SKIPPED, {
        numScanned: urlsCrawled.scanned.length,
        urlScanned: request.url,
        statusCode: pageStatusCode,
        message: 'Downloaded content is not a PDF',
      });
      urlsCrawled.invalid.push({
        url: request.url,
        pageTitle: url,
        actualUrl: url,
        metadata: STATUS_CODE_METADATA[1],
      });
    })().finally(() => {
      if (!budget) return;
      if (scanned) budget.onScanned();
      else budget.onNotScanned();
    }),
  );

  return { pdfFileName, url };
};

const MAX_TIMER_MS = 2 ** 31 - 1;

// Waits for the crawl's PDF downloads, cancelling those still running at the
// scan deadline (epoch ms, 0 = no limit) and waiting for them to clean up.
export const waitForPdfDownloads = async (pdfDownloads: Promise<void>[], deadlineMs = 0) => {
  if (deadlineMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    const expired = await Promise.race([
      Promise.allSettled(pdfDownloads).then(() => false),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(true), Math.min(Math.max(deadlineMs - Date.now(), 0), MAX_TIMER_MS));
      }),
    ]);
    clearTimeout(timer);
    if (expired) pdfDownloadController(pdfDownloads).abort();
  }
  await Promise.all(pdfDownloads);
};

export const runPdfScan = async (randomToken: string, deadlineMs = 0) => {
  const intermediateFolder = getPdfStoragePath(randomToken);

  // store in a intermediate folder as we transfer final results later
  const intermediateResultPath = `${intermediateFolder}/${constants.pdfScanResultFileName}`;

  const remainingMs = deadlineMs > 0 ? deadlineMs - Date.now() : 0;
  if (deadlineMs > 0 && remainingMs <= 0) {
    consoleLogger.info('Scan duration exceeded. Skipping the PDF accessibility scan.');
    fs.writeFileSync(intermediateResultPath, '', { encoding: 'utf-8' });
    return;
  }

  const execFile = getVeraExecutable();
  const veraPdfProfile = path.join(
    path.dirname(execFile),
    'profiles/veraPDF-validation-profiles-rel-1.26/PDF_UA/WCAG-2-2.xml',
  );
  if (!execFile || !veraPdfProfile) {
    cleanUpAndExit(1);
  }

  // Invoke veraPDF as an argv array with shell:false so ``intermediateFolder``
  // (derived from randomToken and the scanned URL's hostname) is passed
  // verbatim to execve rather than concatenated into a shell command line.
  // The old ``shell: true`` + `"${intermediateFolder}"` wrapping let a
  // hostname such as ``example.com"; rm -rf ~; #`` break out of the quoting
  // and execute arbitrary commands.
  const veraPdfCmdArgs = [
    '-p',
    veraPdfProfile,
    '--format',
    'json',
    '-r', // recurse through directory
    intermediateFolder,
  ];

  // The launcher script execs Java, so the kill reaches the JVM on macOS/Linux.
  const ls = spawnSync(execFile, veraPdfCmdArgs, {
    shell: false,
    ...(deadlineMs > 0 && {
      timeout: Math.min(Math.max(deadlineMs - Date.now(), 1), MAX_TIMER_MS),
      killSignal: 'SIGKILL' as const,
    }),
  });
  if (ls.error) consoleLogger.error(`veraPDF did not complete: ${ls.error.message}`);
  if (ls.stderr && ls.stderr.length > 0)
    consoleLogger.error(ls.stderr.toString());

  fs.writeFileSync(intermediateResultPath, ls.error ? '' : (ls.stdout ?? ''), { encoding: 'utf-8' });
};

// transform results from veraPDF to desired format for report
export const mapPdfScanResults = async (
  randomToken: string,
  uuidToUrlMapping: Record<string, string>,
) => {
  const intermediateFolder = getPdfStoragePath(randomToken);
  const intermediateResultPath = `${intermediateFolder}/${constants.pdfScanResultFileName}`;

  const rawdata = fs.readFileSync(intermediateResultPath, 'utf-8');

  let parsedJsonData: VeraPdfScanResults;
  try {
    if (rawdata.trim()) parsedJsonData = JSON.parse(rawdata);
  } catch (err) {
    consoleLogger.error(err);
  }

  const errorMeta = require('../constants/errorMeta.json');

  const resultsList = [];

  if (parsedJsonData) {
    // jobs: files that are scanned
    const {
      report: { jobs },
    } = parsedJsonData;

    // loop through all jobs
    for (let jobIdx = 0; jobIdx < jobs.length; jobIdx++) {
      const translated = new TranslatedObject();

      const { itemDetails, validationResult } = jobs[jobIdx];
      const { name: fileName } = itemDetails;

      const rawFileName = fileName.split(os.platform() === 'win32' ? '\\' : '/').pop();
      const fileNameWithoutExt = rawFileName.replace(/\.pdf$/i, '');

      const url =
        uuidToUrlMapping[rawFileName] || // exact match like 'Some-filename.pdf'
        uuidToUrlMapping[fileNameWithoutExt] || // uuid-based key like 'a9f7ebbd-5a90...'
        `file://${fileName}`; // fallback

      const filePath = path.join(getPdfStoragePath(randomToken), rawFileName);


      const pageTitle = safeDecodeUri(url).split('/').pop();
      translated.url = url;
      translated.pageTitle = pageTitle;
      
      translated.url = url;
      translated.pageTitle = pageTitle;
      translated.filePath = filePath;

      if (!validationResult) {
        // check for error in scan
        consoleLogger.info(`Unable to scan ${pageTitle}, skipping`);
        continue; // skip this job
      }

      // destructure validation result
      const { passedChecks, failedChecks, ruleSummaries } = validationResult.details;
      const totalChecks = passedChecks + failedChecks;

      translated.totalItems = totalChecks;

      // Parse the structure tree once per file, lazily, and reuse it for every
      // check (01a25ace-asgard-0002).
      let structureTreePromise: Promise<any> | undefined;
      const getTree = () => (structureTreePromise ??= loadStructureTree(filePath));

      // loop through all failed rules
      for (let ruleIdx = 0; ruleIdx < ruleSummaries.length; ruleIdx++) {
        const rule = ruleSummaries[ruleIdx];
        const { specification, testNumber, clause } = rule;

        if (isRuleExcluded(rule)) continue;
        const [ruleId, transformedRule] = await transformRule(rule, filePath, await getTree());

        // ignore if violation is not in the meta file
        const meta = errorMeta[specification][clause][testNumber]?.STATUS ?? 'ignore';
        const category = translated[metaToCategoryMap[meta]];

        category.rules[ruleId] = transformedRule;
        category.totalItems += transformedRule.totalItems;
      }

      resultsList.push(translated);
    }
  }
  return resultsList;
};

const transformRule = async (
  rule: RuleSummary,
  filePath: string,
  structureTree?: any,
): Promise<[string, TransformedRuleObject]> => {
  // get specific rule
  const transformed = new TransformedRuleObject();
  const { specification, description, clause, testNumber, checks } = rule;

  transformed.description = description;
  transformed.totalItems = checks.length;

  if (specification === 'WCAG2.1') {
    transformed.conformance = [clauseToLevel[clause], `wcag${clause.split('.').join('')}`];
  } else {
    transformed.conformance = ['best-practice'];
  }

  transformed.items = [];

  for (let checkIdx = 0; checkIdx < checks.length; checkIdx++) {
    const { errorMessage, context } = checks[checkIdx];
    const page = await getPageFromContext(context, filePath, structureTree);
    transformed.items.push({ message: errorMessage, page, context });
  }
  const ruleId = `pdf-${specification}-${clause}-${testNumber}`.replaceAll(' ', '_');

  return [ruleId, transformed];
};

// Truncate to at most maxBytes of UTF-8 without splitting a code point.
export const truncateUtf8 = (value: string, maxBytes: number): string => {
  let bytes = 0;
  let out = '';
  for (const ch of value) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > maxBytes) break;
    bytes += len;
    out += ch;
  }
  return out;
};

export const formatPdfScreenshotTitle = (pageTitle: string): string =>
  truncateUtf8(
    String(pageTitle || '')
      .normalize('NFC')
      .replaceAll(' ', '_')
      .split('.')[0]
      .replace(/[^\p{L}\p{M}\p{N}_-]/gu, '_'),
    150,
  ) || 'pdf';

export const doPdfScreenshots = async (randomToken: string, result: TranslatedObject) => {
  const { filePath, pageTitle } = result;
  // asgard-0002 (2026-10-09 scan): pageTitle comes from the PDF's URL, so it is
  // attacker-controlled and ends up in a filename and in report markup. Keep
  // the existing shape (spaces -> _, cut at the first '.') and then allow only
  // letters, marks and digits in ANY script plus _ and -, so quotes, tabs,
  // angle brackets and path separators can't reach either. \p{M} keeps Thai /
  // Devanagari / Tamil vowel signs, which are combining marks, not letters.
  // An ASCII-only allowlist turned every Chinese/Thai/Arabic title into "___".
  // Filenames are limited to 255 BYTES; non-Latin scripts take 3 bytes per
  // character, and "-<category>-<ruleId>-<n>.png" is appended, so the title
  // is capped at 150 bytes inside formatPdfScreenshotTitle.
  const formattedPageTitle = formatPdfScreenshotTitle(pageTitle);
  const screenshotsDir = path.join(getStoragePath(randomToken), IssueScreenshotDirectories.Pdf);

  ensureDirSync(screenshotsDir);

  for (const category of ['mustFix', 'goodToFix']) {
    const ruleItems = Object.entries(result[category].rules) as [
      keyof RulesMap,
      RulesMap[keyof RulesMap],
    ][];
    for (const [ruleId, ruleInfo] of ruleItems) {
      const { items } = ruleInfo;
      const filename = `${formattedPageTitle}-${category}-${ruleId}`;
      const screenshotPath = path.join(screenshotsDir, filename);
      const newItems = await getPdfScreenshots(filePath, items, screenshotPath);
      ruleInfo.items = newItems;
    }
  }
};
