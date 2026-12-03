/* eslint-disable no-alert */
/* eslint-disable no-param-reassign */
/* eslint-env browser */
import path from 'path';
import { randomUUID } from 'crypto';
import { getDomain } from 'tldts';
import { runAxeScript } from '../commonCrawlerFunc.js';
import { capturePageData } from '../pageCapture.js';
import { consoleLogger, guiInfoLog, silentLogger } from '../../logs.js';
import { guiInfoStatusTypes, STATUS_CODE_METADATA } from '../../constants/constants.js';
import { isSkippedUrl, validateCustomFlowLabel } from '../../constants/common.js';
import type { CustomFlowOverlayScope } from '../../types/scanCustomFlow.js';

type StopDecision = { confirmed: boolean; label: string };
type StopClickResult = 'stopped' | 'confirm' | 'cancelled' | 'ignored';

declare global {
  interface Window {
    handleOnScanClick?: (nonce: string) => Promise<void> | void;
    handleOnStopClick?: (
      nonce: string,
      decision?: StopDecision,
    ) => Promise<StopClickResult> | StopClickResult;
    oobeeSetCollapsed?: (val: boolean) => void;
    oobeeShowFinalising?: () => void;
    oobeeScanShortcutHandler?: (event: KeyboardEvent) => void;
    oobeeScanShortcutInProgress?: boolean;
    updateMenuPos?: (nonce: string, pos: 'LEFT' | 'RIGHT') => void;
  }
}

const sameRegistrableDomain = (hostA: string, hostB: string) => {
  const domainA = getDomain(hostA);
  const domainB = getDomain(hostB);

  if (!domainA || !domainB) return hostA === hostB;

  return domainA === domainB;
};

const parseBoolEnv = (val: string | undefined, defaultVal: boolean) => {
  if (val == null) return defaultVal;
  const v = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false;
  return defaultVal;
};

const parseOverlayScope = (val: unknown): CustomFlowOverlayScope | undefined => {
  const v = String(val || '').trim().toLowerCase();
  return v === 'all' || v === 'same-domain' || v === 'same-origin' ? v : undefined;
};

const getOverlayScope = (scope?: CustomFlowOverlayScope): CustomFlowOverlayScope => {
  const restrictOverlayToEntryDomain = parseBoolEnv(
    process.env.RESTRICT_OVERLAY_TO_ENTRY_DOMAIN,
    false,
  );

  return parseOverlayScope(scope)
    ?? parseOverlayScope(process.env.OOBEE_OVERLAY_SCOPE)
    ?? (restrictOverlayToEntryDomain ? 'same-domain' : 'all');
};

const getUseExtensionOverlayUi = (useExtensionOverlayUi?: boolean): boolean =>
  typeof useExtensionOverlayUi === 'boolean'
    ? useExtensionOverlayUi
    : parseBoolEnv(process.env.DEV_SUITE_EXTENSION_OVERLAY_UI, false);

const getExtensionSessionOrigin = (extensionSessionOrigin?: string): string =>
  extensionSessionOrigin || process.env.OOBEE_EXTENSION_SESSION_ORIGIN || 'VS Code - Oobee Dev Suite extension';
const EXTENSION_WIDGET_FONT_FAMILY =
  '"Atkinson Hyperlegible Next", "Atkinson Hyperlegible", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
const EXTENSION_VSCODE_ICON_SVG = String.raw`<svg width="24" height="24" viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg" focusable="false">
<mask id="oobee-vscode-mask" mask-type="alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
<path fill-rule="evenodd" clip-rule="evenodd" d="M70.9119 99.3171C72.4869 99.9307 74.2828 99.8914 75.8725 99.1264L96.4608 89.2197C98.6242 88.1787 100 85.9892 100 83.5872V16.4133C100 14.0113 98.6243 11.8218 96.4609 10.7808L75.8725 0.873756C73.7862 -0.130129 71.3446 0.11576 69.5135 1.44695C69.252 1.63711 69.0028 1.84943 68.769 2.08341L29.3551 38.0415L12.1872 25.0096C10.589 23.7965 8.35363 23.8959 6.86933 25.2461L1.36303 30.2549C-0.452552 31.9064 -0.454633 34.7627 1.35853 36.417L16.2471 50.0001L1.35853 63.5832C-0.454633 65.2374 -0.452552 68.0938 1.36303 69.7453L6.86933 74.7541C8.35363 76.1043 10.589 76.2037 12.1872 74.9905L29.3551 61.9587L68.769 97.9167C69.3925 98.5406 70.1246 99.0104 70.9119 99.3171ZM75.0152 27.2989L45.1091 50.0001L75.0152 72.7012V27.2989Z" fill="white"/>
</mask>
<g mask="url(#oobee-vscode-mask)">
<path d="M96.4614 10.7962L75.8569 0.875542C73.4719 -0.272773 70.6217 0.211611 68.75 2.08333L1.29858 63.5832C-0.515693 65.2373 -0.513607 68.0937 1.30308 69.7452L6.81272 74.754C8.29793 76.1042 10.5347 76.2036 12.1338 74.9905L93.3609 13.3699C96.086 11.3026 100 13.2462 100 16.6667V16.4275C100 14.0265 98.6246 11.8378 96.4614 10.7962Z" fill="#0065A9"/>
<g filter="url(#oobee-vscode-filter0)">
<path d="M96.4614 89.2038L75.8569 99.1245C73.4719 100.273 70.6217 99.7884 68.75 97.9167L1.29858 36.4169C-0.515693 34.7627 -0.513607 31.9063 1.30308 30.2548L6.81272 25.246C8.29793 23.8958 10.5347 23.7964 12.1338 25.0095L93.3609 86.6301C96.086 88.6974 100 86.7538 100 83.3334V83.5726C100 85.9735 98.6246 88.1622 96.4614 89.2038Z" fill="#007ACC"/>
</g>
<g filter="url(#oobee-vscode-filter1)">
<path d="M75.8578 99.1263C73.4721 100.274 70.6219 99.7885 68.75 97.9166C71.0564 100.223 75 98.5895 75 95.3278V4.67213C75 1.41039 71.0564 -0.223106 68.75 2.08329C70.6219 0.211402 73.4721 -0.273666 75.8578 0.873633L96.4587 10.7807C98.6234 11.8217 100 14.0112 100 16.4132V83.5871C100 85.9891 98.6234 88.1786 96.4586 89.2196L75.8578 99.1263Z" fill="#1F9CF0"/>
</g>
<g style="mix-blend-mode:overlay" opacity="0.25">
<path fill-rule="evenodd" clip-rule="evenodd" d="M70.8511 99.3171C72.4261 99.9306 74.2221 99.8913 75.8117 99.1264L96.4 89.2197C98.5634 88.1787 99.9392 85.9892 99.9392 83.5871V16.4133C99.9392 14.0112 98.5635 11.8217 96.4001 10.7807L75.8117 0.873695C73.7255 -0.13019 71.2838 0.115699 69.4527 1.44688C69.1912 1.63705 68.942 1.84937 68.7082 2.08335L29.2943 38.0414L12.1264 25.0096C10.5283 23.7964 8.29285 23.8959 6.80855 25.246L1.30225 30.2548C-0.513334 31.9064 -0.515415 34.7627 1.29775 36.4169L16.1863 50L1.29775 63.5832C-0.515415 65.2374 -0.513334 68.0937 1.30225 69.7452L6.80855 74.754C8.29285 76.1042 10.5283 76.2036 12.1264 74.9905L29.2943 61.9586L68.7082 97.9167C69.3317 98.5405 70.0638 99.0104 70.8511 99.3171ZM74.9544 27.2989L45.0483 50L74.9544 72.7012V27.2989Z" fill="url(#oobee-vscode-gradient)"/>
</g>
</g>
<defs>
<filter id="oobee-vscode-filter0" x="-8.39411" y="15.8291" width="116.727" height="92.2456" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
<feFlood flood-opacity="0" result="BackgroundImageFix"/>
<feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0"/>
<feOffset/>
<feGaussianBlur stdDeviation="4.16667"/>
<feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.25 0"/>
<feBlend mode="overlay" in2="BackgroundImageFix" result="effect1_dropShadow"/>
<feBlend mode="normal" in="SourceGraphic" in2="effect1_dropShadow" result="shape"/>
</filter>
<filter id="oobee-vscode-filter1" x="60.4167" y="-8.07558" width="47.9167" height="116.151" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
<feFlood flood-opacity="0" result="BackgroundImageFix"/>
<feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0"/>
<feOffset/>
<feGaussianBlur stdDeviation="4.16667"/>
<feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.25 0"/>
<feBlend mode="overlay" in2="BackgroundImageFix" result="effect1_dropShadow"/>
<feBlend mode="normal" in="SourceGraphic" in2="effect1_dropShadow" result="shape"/>
</filter>
<linearGradient id="oobee-vscode-gradient" x1="49.9392" y1="0.257812" x2="49.9392" y2="99.7423" gradientUnits="userSpaceOnUse">
<stop stop-color="white"/>
<stop offset="1" stop-color="white" stop-opacity="0"/>
</linearGradient>
</defs>
</svg>`;
const OVERLAY_OPERATION_TIMEOUT_MS = 5000;
const EXTENSION_FINALISING_DISPLAY_MS = 1500;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const raceWithTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const isOverlayAllowed = (
  currentUrl: string,
  entryUrl: string,
  overlayScope: CustomFlowOverlayScope,
) => {
  try {
    const cur = new URL(currentUrl);

    if (cur.protocol !== 'http:' && cur.protocol !== 'https:') return false;

    const base = new URL(entryUrl);

    if (overlayScope === 'all') return true;
    if (overlayScope === 'same-origin') return cur.origin === base.origin;

    return sameRegistrableDomain(cur.hostname, base.hostname);
  } catch {
    return false;
  }
};

//! For Cypress Test
// env to check if Cypress test is running
const isCypressTest = process.env.IS_CYPRESS_TEST === 'true';

export const DEBUG = false;
export const log = str => {
  if (DEBUG) {
    console.log(str);
  }
};

export const screenshotFullPage = async (page, screenshotsDir: string, screenshotIdx) => {
  const imgName = `PHScan-screenshot${screenshotIdx}.png`;
  const imgPath = path.join(screenshotsDir, imgName);
  const originalSize = page.viewportSize();

  try {
    const fullPageSize = await page.evaluate(() => ({
      width: Math.max(
        document.body.scrollWidth,
        document.documentElement.scrollWidth,
        document.body.offsetWidth,
        document.documentElement.offsetWidth,
        document.body.clientWidth,
        document.documentElement.clientWidth,
      ),
      height: Math.max(
        document.body.scrollHeight,
        document.documentElement.scrollHeight,
        document.body.offsetHeight,
        document.documentElement.offsetHeight,
        document.body.clientHeight,
        document.documentElement.clientHeight,
      ),
    }));

    const usesInfiniteScroll = async () => {
      const prevHeight = await page.evaluate(() => document.body.scrollHeight);

      await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
      });

      const isLoadMoreContent = async () => {
        await new Promise(resolve => setTimeout(resolve, 2500));
        if (page.isClosed()) return false;
        try {
          await page.waitForLoadState('domcontentloaded');
          const newHeight = await page.evaluate(() => document.body.scrollHeight);
          return newHeight > prevHeight;
        } catch {
          return false;
        }
      };

      const result = await isLoadMoreContent();
      return result;
    };

    await usesInfiniteScroll();

    // scroll back to top of page for screenshot
    await page.evaluate(() => {
      window.scrollTo(0, 0);
    });

    consoleLogger.info(`Screenshot page at: ${page.url()}`);

    await page.screenshot({
      timeout: 5000,
      path: imgPath,
      clip: {
        x: 0,
        y: 0,
        width: fullPageSize.width,
        height: 5400,
      },
      fullPage: true,
      scale: 'css',
    });

    if (originalSize) await page.setViewportSize(originalSize);
  } catch {
    consoleLogger.error('Unable to take screenshot');
    // Do not return screenshot path if screenshot fails
    return '';
  }

  return `screenshots/${imgName}`; // relative path from reports folder
};

export const runAxeScan = async (
  page,
  includeScreenshots,
  randomToken,
  customFlowDetails,
  dataset,
  urlsCrawled,
) => {
  const result = await runAxeScript({ includeScreenshots, page, randomToken, customFlowDetails });

  if (result.axeScanFailed) {
    guiInfoLog(guiInfoStatusTypes.ERROR, {
      numScanned: urlsCrawled.scanned.length,
      urlScanned: page.url(),
      message: 'Axe scan failed',
    });
    urlsCrawled.error.push({
      url: page.url(),
      pageTitle: result.pageTitle,
      actualUrl: page.url(),
      metadata: STATUS_CODE_METADATA[2],
      httpStatusCode: 2,
    });
    return;
  }

  await capturePageData(page, page.url(), randomToken);

  await dataset.pushData(result);

  const rawTitle = result.pageTitle ?? '';
  let pageTitleTextOnly = rawTitle; // Note: The original pageTitle contains the index and is being used in top 10 issues

  if (typeof result.pageIndex === 'number') {
    const re = new RegExp(`^\\s*${result.pageIndex}\\s*:\\s*`);
    pageTitleTextOnly = rawTitle.replace(re, '');
  } else {
    pageTitleTextOnly = rawTitle.replace(/^\s*\d+\s*:\s*/, '');
  }

  urlsCrawled.scanned.push({
    url: page.url(),
    pageTitle: pageTitleTextOnly,
    pageImagePath: customFlowDetails.pageImagePath,
  });
};

export const processPage = async (page, processPageParams) => {
  // make sure to update processPageParams' scannedIdx
  processPageParams.scannedIdx += 1;

  let { includeScreenshots } = processPageParams;

  const {
    scannedIdx,
    blacklistedPatterns,
    dataset,
    intermediateScreenshotsPath,
    urlsCrawled,
    randomToken,
  } = processPageParams;

  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 });
  } catch {
    consoleLogger.info('Unable to detect page load state');
  }

  consoleLogger.info(`Attempting to scan: ${page.url()}`);

  const pageUrl = page.url();

  if (blacklistedPatterns && isSkippedUrl(pageUrl, blacklistedPatterns)) {
    const continueScan = await page.evaluate(() =>
      window.confirm('Page has been excluded, would you still like to proceed with the scan?'),
    );
    if (!continueScan) {
      urlsCrawled.userExcluded.push({
        url: pageUrl,
        pageTitle: pageUrl,
        actualUrl: pageUrl,
      });

      return;
    }
  }

  // TODO: Check if necessary
  // To skip already scanned pages
  // if (urlsCrawled.scanned.some(scan => scan.url === pageUrl)) {
  //   page.evaluate(() => {
  //     window.alert('Page has already been scanned, skipping scan.');
  //   });
  //   return;
  // }

  try {
    const initialScrollPos = await page.evaluate(() => ({
      x: window.scrollX,
      y: window.scrollY,
    }));

    const pageImagePath = await screenshotFullPage(page, intermediateScreenshotsPath, scannedIdx);

    // TODO: This is a temporary fix to not take element screenshots on pages when errors out at full page screenshot
    if (pageImagePath === '') {
      includeScreenshots = false;
    }

    await runAxeScan(
      page,
      includeScreenshots,
      randomToken,
      {
        pageIndex: scannedIdx,
        pageImagePath,
      },
      dataset,
      urlsCrawled,
    );

    if (includeScreenshots) {
      consoleLogger.info(`Successfully screenshot page at: ${page.url()}`);
      log(`Successfully screenshot page at: ${page.url()}`);
    }

    guiInfoLog(guiInfoStatusTypes.SCANNED, {
      numScanned: urlsCrawled.scanned.length,
      urlScanned: pageUrl,
    });

    await page.evaluate(pos => {
      window.scrollTo(pos.x, pos.y);
    }, initialScrollPos);
  } catch {
    consoleLogger.error(`Error in scanning page: ${pageUrl}`);
  }
};

export const MENU_POSITION = {
  left: 'LEFT',
  right: 'RIGHT',
};

type OverlayOpts = {
  inProgress?: boolean;
  collapsed?: boolean;
  hideStopInput?: boolean;
  entryUrl?: string;
  extensionOverlayUi?: boolean;
  sessionOrigin?: string;
  fontFamily?: string;
  vscodeIconSvg?: string;
  maxPagesToScan?: number;
  bindingNonce?: string;
};

export const updateMenu = async (page, urlsCrawled) => {
  log(`Overlay menu: updating: ${page.url()}`);
  await page.evaluate(
    vars => {
      const shadowHost = document.querySelector('#oobeeShadowHost');
      if (shadowHost) {
        const p = shadowHost.shadowRoot.querySelector('#oobee-p-pages-scanned');
        if (p) {
          p.textContent = `Pages Scanned: ${vars.urlsCrawled.scanned.length}`;
        }
      }
    },
    { urlsCrawled },
  );

  consoleLogger.info(`Overlay menu updated`);
};

export const addOverlayMenu = async (
  page,
  urlsCrawled,
  menuPos,
  opts: OverlayOpts = {
    inProgress: false,
    collapsed: false,
  },
) => {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 2000 });
  } catch {
    // In CDP mode the load state may not resolve after script injection (e.g. axe-core).
    // Proceed with injection anyway — the DOM is accessible if evaluate() succeeds.
  }
  consoleLogger.info(`Overlay menu: adding to ${menuPos}...`);

  // Add the overlay menu with initial styling
  return page
    .evaluate(
      async vars => {
        const customWindow: Window = window as unknown as Window;
        // The nonce stays in this closure and is only passed on trusted (user)
        // events, so page scripts cannot drive scan/stop via the window bindings.
        const bindingNonce = String(vars?.opts?.bindingNonce || '');
        const initialScanBinding = customWindow.handleOnScanClick;
        const initialStopBinding = customWindow.handleOnStopClick;
        const initialMenuPosBinding = customWindow.updateMenuPos;
        const scanBinding = (n: string) =>
          (initialScanBinding ?? customWindow.handleOnScanClick)?.(n);
        const stopBinding = (n: string, d?: { confirmed: boolean; label: string }) =>
          (initialStopBinding ?? customWindow.handleOnStopClick)?.(n, d);
        const menuPosBinding = (n: string, p: 'LEFT' | 'RIGHT') =>
          (initialMenuPosBinding ?? customWindow.updateMenuPos)?.(n, p);
        let showStopModal: null | (() => Promise<{ confirmed: boolean; label: string }>) = null;
        const requestScan = (e: Event) => (e.isTrusted ? scanBinding(bindingNonce) : undefined);
        const requestStop = async (e: Event) => {
          if (!e.isTrusted) return;
          try {
            if ((await stopBinding(bindingNonce)) !== 'confirm' || !showStopModal) return;
            const decision = await showStopModal();
            await stopBinding(bindingNonce, decision);
          } catch {
            // page may close once the scan stops
          }
        };
        const inProgress = !!(vars?.opts && vars.opts.inProgress);
        const collapsedOption = !!(vars?.opts && vars.opts.collapsed);
        const useExtensionUi = !!(vars?.opts && vars.opts.extensionOverlayUi);
        const scannedCount = vars.urlsCrawled.scanned.length;
        const maxPagesToScan = Number(vars?.opts?.maxPagesToScan);
        const hasScanLimit = Number.isFinite(maxPagesToScan) && maxPagesToScan > 0;
        const isScanLimitReached = hasScanLimit && scannedCount >= maxPagesToScan;

        const safeLocalGet = (key: string): string | null => {
          try {
            return localStorage.getItem(key);
          } catch {
            return null;
          }
        };
        const safeLocalSet = (key: string, value: string): void => {
          try {
            localStorage.setItem(key, value);
          } catch {
            // ignore
          }
        };
        const sessionOrigin = vars?.opts?.sessionOrigin || 'VS Code - Oobee Dev Suite extension';
        const widgetFontFamily =
          vars?.opts?.fontFamily ||
          '"Atkinson Hyperlegible Next", "Atkinson Hyperlegible", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
        const vscodeIconSvg = vars?.opts?.vscodeIconSvg || '';

        const panel = document.createElement('aside');
        panel.className = useExtensionUi ? 'oobee-panel oobee-panel-extension' : 'oobee-panel';
        panel.id = 'oobeePanel';
        if (useExtensionUi) {
          // The visible <h2 id="oobeeHPagesScanned"> is display:none'd in extension
          // mode, leaving the <aside> landmark unnamed for screen readers.
          panel.setAttribute('aria-label', 'Scanned pages');
        }

        const minBtn = document.createElement('button');
        minBtn.type = 'button';
        minBtn.className = 'oobee-minbtn';
        minBtn.setAttribute('aria-label', 'Minimize/expand panel');

        // Skip the SVG payload in extension mode — minBtn is never attached to
        // the shadow root there, so the icon is never rendered.
        if (!useExtensionUi) {
          minBtn.innerHTML = `
            <svg class="oobee-minbtn__icon" xmlns="http://www.w3.org/2000/svg"
                width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
              <path d="M6.41 6L5 7.41L9.58 12L5 16.59L6.41 18L12.41 12L6.41 6Z" fill="#613A97"/>
              <path d="M14.41 6L13 7.41L17.58 12L13 16.59L14.41 18L20.41 12L14.41 6Z" fill="#613A97"/>
            </svg>
          `;
        }

        let currentPos: 'LEFT' | 'RIGHT' = useExtensionUi ? 'RIGHT' : vars.menuPos || 'RIGHT';
        const isCollapsed = () => panel.classList.contains('collapsed');

        const setPosClass = (pos: 'LEFT' | 'RIGHT') => {
          panel.classList.remove('pos-left', 'pos-right');
          minBtn.classList.remove('pos-left', 'pos-right');
          if (pos === 'LEFT') {
            panel.classList.add('pos-left');
            minBtn.classList.add('pos-left');
          } else {
            panel.classList.add('pos-right');
            minBtn.classList.add('pos-right');
          }
          positionMinimizeBtn();
          setDraggableSidebarMenu();
        };

        const toggleCollapsed = (force?: boolean) => {
          const willCollapse = typeof force === 'boolean' ? force : !isCollapsed();
          if (willCollapse) {
            panel.classList.add('collapsed');
            safeLocalSet('oobee:overlay-collapsed', '1');
            customWindow.oobeeSetCollapsed?.(true);
          } else {
            panel.classList.remove('collapsed');
            safeLocalSet('oobee:overlay-collapsed', '0');
            customWindow.oobeeSetCollapsed?.(false);
          }
          positionMinimizeBtn();
          setDraggableSidebarMenu();
        };

        setPosClass(currentPos);
        const persisted = safeLocalGet('oobee:overlay-collapsed');
        const startCollapsed = persisted != null ? persisted === '1' : collapsedOption;
        if (startCollapsed) panel.classList.add('collapsed');

        const header = document.createElement('div');
        header.className = 'oobee-header';

        const grip = document.createElement('button');
        grip.type = 'button';
        grip.className = 'oobee-grip';
        grip.setAttribute('aria-label', 'Drag to move panel left or right');

        const GRIP_SVG = `
          <svg class="oobee-grip__icon" xmlns="http://www.w3.org/2000/svg"
              width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
            <path d="M6 11C4.9 11 4 10.1 4 9C4 7.9 4.9 7 6 7C7.1 7 8 7.9 8 9C8 10.1 7.1 11 6 11ZM14 9C14 7.9 13.1 7 12 7C10.9 7 10 7.9 10 9C10 10.1 10.9 11 12 11C13.1 11 14 10.1 14 9ZM20 9C20 7.9 19.1 7 18 7C16.9 7 16 7.9 16 9C16 10.1 16.9 11 18 11C19.1 11 20 10.1 20 9ZM16 15C16 16.1 16.9 17 18 17C19.1 17 20 16.1 20 15C20 13.9 19.1 13 18 13C16.9 13 16 13.9 16 15ZM14 15C14 13.9 13.1 13 12 13C10.9 13 10 13.9 10 15C10 16.1 10.9 17 12 17C13.1 17 14 16.1 14 15ZM8 15C8 13.9 7.1 13 6 13C4.9 13 4 13.9 4 15C4 16.1 4.9 17 6 17C7.1 17 8 16.1 8 15Z" fill="#AFAFB0"/>
          </svg>
        `;
        grip.innerHTML = GRIP_SVG;

        const leftSpacer = document.createElement('div');
        leftSpacer.className = 'oobee-spacer';
        const rightSpacer = document.createElement('div');
        rightSpacer.className = 'oobee-spacer';

        header.appendChild(leftSpacer);
        header.appendChild(grip);
        header.appendChild(rightSpacer);

        const body = document.createElement('div');
        body.className = 'oobee-body';

        const h2 = document.createElement('h2');
        h2.id = 'oobeeHPagesScanned';
        h2.className = 'oobee-section-title';
        if (!useExtensionUi) {
          const pagesIcon = document.createElement('span');
          pagesIcon.className = 'oobee-pages-icon';
          pagesIcon.setAttribute('aria-hidden', 'true');
          pagesIcon.innerHTML = `<svg width="16" height="16" viewBox="0 0 11 14" fill="none" xmlns="http://www.w3.org/2000/svg" focusable="false">
            <path d="M1.33333 0C0.6 0 0.00666682 0.6 0.00666682 1.33333L0 12C0 12.7333 0.593333 13.3333 1.32667 13.3333H9.33333C10.0667 13.3333 10.6667 12.7333 10.6667 12V4.55333C10.6667 4.2 10.5267 3.86 10.2733 3.61333L7.05333 0.393333C6.80667 0.14 6.46667 0 6.11333 0H1.33333ZM6 4V1L9.66667 4.66667H6.66667C6.3 4.66667 6 4.36667 6 4Z" fill="#282828"/>
          </svg>`;
          h2.appendChild(pagesIcon);
        }
        const pagesText = document.createElement('span');
        pagesText.className = 'oobee-pages-label';
        pagesText.textContent = hasScanLimit
          ? `Pages Scanned (${Math.min(scannedCount, maxPagesToScan)}/${maxPagesToScan})`
          : `Pages Scanned (${scannedCount})`;
        h2.setAttribute('aria-label', pagesText.textContent);
        h2.appendChild(pagesText);
        if (!useExtensionUi) {
          const collapsedCount = document.createElement('span');
          collapsedCount.className = 'oobee-pages-collapsed-count';
          collapsedCount.setAttribute('aria-hidden', 'true');
          collapsedCount.textContent = `(${hasScanLimit ? Math.min(scannedCount, maxPagesToScan) : scannedCount})`;
          h2.appendChild(collapsedCount);
        }

        const scanIcon = document.createElement('span');
        scanIcon.className = 'oobee-btn-icon';

        scanIcon.setAttribute('aria-hidden', 'true');
        const SCAN_SVG = `
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="2.6665 1.33333 10.6667 13.33337" fill="none" focusable="false">
            <path d="M13.3332 13.06V5.88666C13.3332 5.53333 13.1932 5.19333 12.9398 4.94666L9.71984 1.72666C9.47317 1.47333 9.13317 1.33333 8.77984 1.33333H3.99984C3.2665 1.33333 2.67317 1.93333 2.67317 2.66666L2.6665 13.3333C2.6665 14.0667 3.25984 14.6667 3.99317 14.6667H11.9998C12.2998 14.6667 12.5665 14.5667 12.7932 14.4L9.83984 11.4467C9.2665 11.82 8.57984 12.0333 7.83984 11.9933C6.25984 11.92 4.9065 10.6867 4.69317 9.11999C4.39984 6.88666 6.3265 4.99999 8.57984 5.37999C9.87984 5.59999 10.9598 6.61333 11.2465 7.89999C11.4665 8.87333 11.2532 9.77999 10.7798 10.5L13.3332 13.06ZM5.99984 8.66666C5.99984 9.77333 6.89317 10.6667 7.99984 10.6667C9.1065 10.6667 9.99984 9.77333 9.99984 8.66666C9.99984 7.55999 9.1065 6.66666 7.99984 6.66666C6.89317 6.66666 5.99984 7.55999 5.99984 8.66666Z" fill="#F9F7FC"/>
          </svg>
        `;

        scanIcon.innerHTML = SCAN_SVG; 
        const scanBtn = isScanLimitReached
          ? document.createElement('div') // Note: Using div instead of button to prevent user open inspector and remove disabled attributes
          : document.createElement('button');
        scanBtn.id = 'oobeeBtnScan';
        scanBtn.className = isScanLimitReached
          ? 'oobee-btn oobee-btn-primary oobee-btn-static'
          : 'oobee-btn oobee-btn-primary';
        if (scanBtn instanceof HTMLButtonElement) {
          scanBtn.type = 'button';
          scanBtn.disabled = inProgress;
        }
        scanBtn.appendChild(scanIcon);

        const scanText = document.createElement('span');
        scanText.className = 'oobee-btn-text';
        scanText.innerText = isScanLimitReached ? 'Scan limit reached' : 'Scan page';
        scanBtn.appendChild(scanText);

        if (scanBtn instanceof HTMLButtonElement) {
          scanBtn.addEventListener('click', async e => requestScan(e));
        }

        const endScanIcon = document.createElement('span');
        endScanIcon.className = 'oobee-btn-icon';

        endScanIcon.setAttribute('aria-hidden', 'true');
        const ENDSCAN_SVG = `
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 13.3333 13.3333" fill="none" focusable="false">
            <path d="M4.66667 9.33333H8.66667C9.03333 9.33333 9.33333 9.03333 9.33333 8.66667V4.66667C9.33333 4.3 9.03333 4 8.66667 4H4.66667C4.3 4 4 4.3 4 4.66667V8.66667C4 9.03333 4.3 9.33333 4.66667 9.33333ZM6.66667 0C2.98667 0 0 2.98667 0 6.66667C0 10.3467 2.98667 13.3333 6.66667 13.3333C10.3467 13.3333 13.3333 10.3467 13.3333 6.66667C13.3333 2.98667 10.3467 0 6.66667 0Z" fill-rule="evenodd" clip-rule="evenodd" fill="#613A97"/>
          </svg>
        `;

        endScanIcon.innerHTML = ENDSCAN_SVG;
        const endScanBtn = document.createElement('button');
        endScanBtn.id = 'oobeeBtnEndScan';
        endScanBtn.className = 'oobee-btn oobee-btn-secondary';
        endScanBtn.appendChild(endScanIcon);
        
        const endScanText = document.createElement('span');
        endScanText.className = 'oobee-btn-text';
        endScanText.innerText = 'End scan';
        endScanBtn.appendChild(endScanText);

        endScanBtn.addEventListener('click', e => { void requestStop(e); });

        // Topbar is only rendered in extension mode. All the DOM construction,
        // event bindings, and layout state below are extension-only — skipping
        // them in CLI mode avoids ~8 pointer listeners and a full DOM tree
        // that would never be attached.
        let topbar: HTMLElement | null = null;
        let getStoredToolbarY: () => number = () => 0;
        let setExtensionLayout: (nextY: number, persist?: boolean) => void = () => {};
        let setPagesPanelHidden: (hidden: boolean) => void = () => {};
        let getCurrentToolbarY: () => number = () => 0;

        if (useExtensionUi) {
          const topbarEl = document.createElement('div');
          topbarEl.className = 'oobee-topbar oobee-topbar-visible';
          topbarEl.setAttribute('role', 'toolbar');
          topbarEl.setAttribute('aria-label', 'Oobee scan controls');

          const topbarBrand = document.createElement('div');
          topbarBrand.className = 'oobee-topbar-brand';

          const topbarDrag = document.createElement('span');
          topbarDrag.className = 'oobee-topbar-drag';
          topbarDrag.setAttribute('aria-hidden', 'true');
          topbarDrag.innerHTML = '<svg width="10" height="16" viewBox="0 0 10 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 14C4 15.1 3.1 16 2 16C0.9 16 0 15.1 0 14C0 12.9 0.9 12 2 12C3.1 12 4 12.9 4 14ZM2 6C0.9 6 0 6.9 0 8C0 9.1 0.9 10 2 10C3.1 10 4 9.1 4 8C4 6.9 3.1 6 2 6ZM2 0C0.9 0 0 0.9 0 2C0 3.1 0.9 4 2 4C3.1 4 4 3.1 4 2C4 0.9 3.1 0 2 0ZM8 4C9.1 4 10 3.1 10 2C10 0.9 9.1 0 8 0C6.9 0 6 0.9 6 2C6 3.1 6.9 4 8 4ZM8 6C6.9 6 6 6.9 6 8C6 9.1 6.9 10 8 10C9.1 10 10 9.1 10 8C10 6.9 9.1 6 8 6ZM8 12C6.9 12 6 12.9 6 14C6 15.1 6.9 16 8 16C9.1 16 10 15.1 10 14C10 12.9 9.1 12 8 12Z" fill="#CCCCCC"/></svg>';

          const topbarLogo = document.createElement('span');
          topbarLogo.className = 'oobee-topbar-logo';
          topbarLogo.setAttribute('aria-hidden', 'true');
          topbarLogo.innerHTML = vscodeIconSvg;

          const topbarTitle = document.createElement('span');
          topbarTitle.className = 'oobee-topbar-title';
          topbarTitle.textContent = `Session Origin: ${sessionOrigin}`;

          topbarBrand.appendChild(topbarDrag);
          topbarBrand.appendChild(topbarLogo);
          topbarBrand.appendChild(topbarTitle);

          const topbarActions = document.createElement('div');
          topbarActions.className = 'oobee-topbar-actions';

          const topbarScanIconSvg = '<svg width="11" height="14" viewBox="0 0 11 14" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M10.6667 11.7267V4.55333C10.6667 4.2 10.5267 3.86 10.2733 3.61333L7.05333 0.393333C6.80667 0.14 6.46667 0 6.11333 0H1.33333C0.6 0 0.00666682 0.6 0.00666682 1.33333L0 12C0 12.7333 0.593333 13.3333 1.32667 13.3333H9.33333C9.63333 13.3333 9.9 13.2333 10.1267 13.0667L7.17333 10.1133C6.6 10.4867 5.91333 10.7 5.17333 10.66C3.59333 10.5867 2.24 9.35333 2.02667 7.78667C1.73333 5.55333 3.66 3.66667 5.91333 4.04667C7.21333 4.26667 8.29333 5.28 8.58 6.56667C8.8 7.54 8.58667 8.44667 8.11333 9.16667L10.6667 11.7267ZM3.33333 7.33333C3.33333 8.44 4.22667 9.33333 5.33333 9.33333C6.44 9.33333 7.33333 8.44 7.33333 7.33333C7.33333 6.22667 6.44 5.33333 5.33333 5.33333C4.22667 5.33333 3.33333 6.22667 3.33333 7.33333Z" fill="white"/></svg>';
          const topbarEndScanIconSvg = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" clip-rule="evenodd" d="M4.66667 9.33333H8.66667C9.03333 9.33333 9.33333 9.03333 9.33333 8.66667V4.66667C9.33333 4.3 9.03333 4 8.66667 4H4.66667C4.3 4 4 4.3 4 4.66667V8.66667C4 9.03333 4.3 9.33333 4.66667 9.33333ZM6.66667 0C2.98667 0 0 2.98667 0 6.66667C0 10.3467 2.98667 13.3333 6.66667 13.3333C10.3467 13.3333 13.3333 10.3467 13.3333 6.66667C13.3333 2.98667 10.3467 0 6.66667 0Z" fill="white"/></svg>';
          const topbarPagesIconSvg = '<svg width="11" height="14" viewBox="0 0 11 14" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1.33333 0C0.6 0 0.00666682 0.6 0.00666682 1.33333L0 12C0 12.7333 0.593333 13.3333 1.32667 13.3333H9.33333C10.0667 13.3333 10.6667 12.7333 10.6667 12V4.55333C10.6667 4.2 10.5267 3.86 10.2733 3.61333L7.05333 0.393333C6.80667 0.14 6.46667 0 6.11333 0H1.33333ZM6 4V1L9.66667 4.66667H6.66667C6.3 4.66667 6 4.36667 6 4Z" fill="white"/></svg>';
          const topbarDropdownIconSvg = '<svg width="8" height="5" viewBox="0 0 8 5" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6.30833 0.195L3.72167 2.78167L1.135 0.195C0.875 -0.065 0.455 -0.065 0.195 0.195C-0.065 0.455 -0.065 0.875 0.195 1.135L3.255 4.195C3.515 4.455 3.935 4.455 4.195 4.195L7.255 1.135C7.515 0.875 7.515 0.455 7.255 0.195C6.995 -0.0583333 6.56833 -0.065 6.30833 0.195Z" fill="white"/></svg>';

          const makeTopbarButton = (
            id: string,
            iconHtml: string,
            text: string,
            onClick: (e: MouseEvent) => void,
            extra?: (btn: HTMLButtonElement) => void,
          ): HTMLButtonElement => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.id = id;
            btn.className = 'oobee-topbar-action';
            const icon = document.createElement('span');
            icon.className = 'oobee-btn-icon';
            icon.innerHTML = iconHtml;
            const label = document.createElement('span');
            label.className = 'oobee-btn-text';
            label.textContent = text;
            btn.appendChild(icon);
            btn.appendChild(label);
            btn.addEventListener('click', onClick);
            if (extra) extra(btn);
            return btn;
          };

          const topbarScanBtn = makeTopbarButton(
            'oobeeTopbarBtnScan',
            topbarScanIconSvg,
            'Scan Page (Ctrl/Cmd+Shift+X)',
            e => { void requestScan(e); },
            btn => {
              btn.disabled = inProgress || isScanLimitReached;
              btn.setAttribute('aria-keyshortcuts', 'Control+Shift+X Meta+Shift+X');
              if (isScanLimitReached) {
                btn.classList.add('oobee-topbar-action-static');
                const label = btn.querySelector('.oobee-btn-text');
                if (label) label.textContent = 'Scan limit reached';
              }
            },
          );

          const topbarEndScanBtn = makeTopbarButton(
            'oobeeTopbarBtnEndScan',
            topbarEndScanIconSvg,
            'End scan',
            e => { void requestStop(e); },
          );

          const topbarPagesBtn = document.createElement('button');
          topbarPagesBtn.type = 'button';
          topbarPagesBtn.className = 'oobee-topbar-action oobee-topbar-pages';
          topbarPagesBtn.setAttribute('aria-controls', 'oobeePanel');
          topbarPagesBtn.setAttribute('aria-expanded', 'true');
          const pagesLabel = hasScanLimit
            ? `${Math.min(scannedCount, maxPagesToScan)}/${maxPagesToScan}`
            : String(scannedCount);
          topbarPagesBtn.innerHTML = `<span class="oobee-btn-icon">${topbarPagesIconSvg}</span><span class="oobee-btn-text">${pagesLabel} Pages scanned</span><span class="oobee-dropdown-icon" aria-hidden="true">${topbarDropdownIconSvg}</span>`;

          topbarActions.appendChild(topbarScanBtn);
          topbarActions.appendChild(topbarEndScanBtn);
          topbarActions.appendChild(topbarPagesBtn);

          topbarEl.appendChild(topbarBrand);
          const topbarDragSurface = document.createElement('div');
          topbarDragSurface.className = 'oobee-topbar-drag-surface';
          topbarDragSurface.setAttribute('aria-hidden', 'true');
          topbarEl.appendChild(topbarDragSurface);
          topbarEl.appendChild(topbarActions);

          const TOOLBAR_HEIGHT = 40;
          const MIN_PANEL_HEIGHT = 180;
          let toolbarY = 0;
          const clampToolbarY = (value: number) =>
            Math.max(0, Math.min(value, Math.max(0, window.innerHeight - TOOLBAR_HEIGHT)));
          getStoredToolbarY = () => {
            const raw = safeLocalGet('oobee:extension-toolbar-y');
            const parsed = raw == null ? 0 : Number(raw);
            return Number.isFinite(parsed) ? clampToolbarY(parsed) : 0;
          };
          getCurrentToolbarY = () => toolbarY;
          setExtensionLayout = (nextY, persist = true) => {
            toolbarY = clampToolbarY(nextY);
            const panelTop = toolbarY + TOOLBAR_HEIGHT;
            const spaceBelow = window.innerHeight - panelTop;
            const spaceAbove = toolbarY;
            const openPanelAbove = spaceBelow < MIN_PANEL_HEIGHT && spaceAbove > spaceBelow;
            topbarEl.style.top = `${toolbarY}px`;
            panel.classList.toggle('opens-above', openPanelAbove);
            if (openPanelAbove) {
              panel.style.top = '0';
              panel.style.bottom = `${window.innerHeight - toolbarY}px`;
              panel.style.height = `${spaceAbove}px`;
            } else {
              panel.style.top = `${panelTop}px`;
              panel.style.bottom = '';
              panel.style.height = `calc(100vh - ${panelTop}px)`;
            }
            const finalising = shadowRoot.querySelector<HTMLElement>('.oobee-finalising');
            if (finalising) {
              finalising.style.top = `${panelTop}px`;
            }
            if (persist) {
              safeLocalSet('oobee:extension-toolbar-y', String(toolbarY));
            }
          };
          setPagesPanelHidden = hidden => {
            panel.classList.toggle('is-pages-hidden', hidden);
            topbarPagesBtn.setAttribute('aria-expanded', String(!hidden));
            safeLocalSet('oobee:extension-pages-hidden', hidden ? '1' : '0');
          };
          topbarPagesBtn.addEventListener('click', () => {
            setPagesPanelHidden(!panel.classList.contains('is-pages-hidden'));
          });

          // Bind pointerdown on drag surfaces; window handles move/up/cancel so
          // the drag survives if the pointer leaves the surface.
          let dragStartY = 0;
          let dragOriginY = 0;
          let activeDragTarget: HTMLElement | null = null;
          const startTopbarDrag = (event: PointerEvent, dragTarget: HTMLElement) => {
            dragStartY = event.clientY;
            dragOriginY = toolbarY;
            activeDragTarget = dragTarget;
            try {
              dragTarget.setPointerCapture(event.pointerId);
            } catch {}
            topbarEl.classList.add('is-dragging');
            event.preventDefault();
          };
          const moveTopbarDrag = (event: PointerEvent) => {
            if (!activeDragTarget) return;
            setExtensionLayout(dragOriginY + event.clientY - dragStartY);
          };
          const stopTopbarDrag = (event: PointerEvent) => {
            if (!activeDragTarget) return;
            try {
              activeDragTarget.releasePointerCapture(event.pointerId);
            } catch {}
            activeDragTarget = null;
            topbarEl.classList.remove('is-dragging');
          };
          const bindTopbarDrag = (dragTarget: HTMLElement) => {
            dragTarget.addEventListener('pointerdown', event => startTopbarDrag(event, dragTarget));
          };
          window.addEventListener('pointermove', moveTopbarDrag);
          window.addEventListener('pointerup', stopTopbarDrag);
          window.addEventListener('pointercancel', stopTopbarDrag);
          bindTopbarDrag(topbarBrand);
          bindTopbarDrag(topbarDragSurface);

          topbar = topbarEl;
        }

        const btnGroup = document.createElement('div');
        btnGroup.className = 'oobee-actions';
        btnGroup.appendChild(scanBtn);
        btnGroup.appendChild(endScanBtn);

        const listWrap = document.createElement('div');
        listWrap.id = 'oobeeList';
        listWrap.className = 'oobee-list';
        if (useExtensionUi) {
          // Prevent scroll from bubbling to the page when the user scrolls the
          // extension pages panel. In classic (CLI) mode the list is inside the
          // sidebar and we want native scroll pass-through.
          listWrap.addEventListener('wheel', event => event.stopPropagation(), { passive: true });
          listWrap.addEventListener('touchmove', event => event.stopPropagation(), { passive: true });
        }

        const limitMessage = document.createElement('p');
        limitMessage.className = 'oobee-limit-message';
        limitMessage.textContent = hasScanLimit
          ? `Scan limit reached. You can scan up to ${maxPagesToScan} pages; additional pages will be ignored.`
          : '';
        limitMessage.hidden = !isScanLimitReached;

        if (useExtensionUi) {
          if (customWindow.oobeeScanShortcutHandler) {
            window.removeEventListener('keydown', customWindow.oobeeScanShortcutHandler, true);
          }
          customWindow.oobeeScanShortcutHandler = (event: KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.key.toLowerCase() !== 'x') {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (!inProgress && !isScanLimitReached && !customWindow.oobeeScanShortcutInProgress) {
              customWindow.oobeeScanShortcutInProgress = true;
              void Promise.resolve(requestScan(event)).finally(() => {
                customWindow.oobeeScanShortcutInProgress = false;
              });
            }
          };
          window.addEventListener('keydown', customWindow.oobeeScanShortcutHandler, true);
        }

        const renderList = () => {
          const scanned = vars.urlsCrawled.scanned || [];
          listWrap.innerHTML = '';

          if (scanned.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'oobee-empty';
            empty.textContent = 'Scan a page to start';
            listWrap.appendChild(empty);
            return;
          }

          const ol = document.createElement('ol');
          ol.className = 'oobee-ol';

          if (useExtensionUi) {
            const host = document.createElement('div');
            host.className = 'oobee-list-host';
            try {
              host.textContent = new URL(vars?.opts?.entryUrl || window.location.href).origin;
            } catch {
              host.textContent = vars?.opts?.entryUrl || window.location.origin;
            }
            listWrap.appendChild(host);
          }

          scanned.forEach(item => {
            const li = document.createElement('li');
            li.className = 'oobee-li';

            const title = document.createElement('div');
            title.className = 'oobee-item-title';
            title.textContent = item.pageTitle && item.pageTitle.trim() ? item.pageTitle : item.url;

            const url = document.createElement('div');
            url.className = 'oobee-item-url';
            url.textContent = item.url;

            li.appendChild(title);
            li.appendChild(url);
            ol.appendChild(li);
          });

          listWrap.appendChild(ol);
        };
        renderList();

        body.appendChild(btnGroup);
        body.appendChild(h2);
        body.appendChild(limitMessage);
        body.appendChild(listWrap);

        panel.appendChild(header);
        panel.appendChild(body);

        const sheet = new CSSStyleSheet();
        // TODO: separate out into css file if this gets too big
        sheet.replaceSync(`
          .oobee-panel{
            position: fixed;
            top: 0;
            height: 100vh;
            width: 320px;
            box-sizing: border-box;
            background: #F9F7FC;
            color: #282828;
            font-family: ${widgetFontFamily};
            z-index: 2147483647;
            display: flex;
            flex-direction: column;
            border: 1px solid rgba(0,0,0,.08);border-left: none;border-right: none;
            box-shadow: 0 6px 24px rgba(0,0,0,.08);
            transition: width .16s ease,left .16s ease,right .16s ease
          }
          .oobee-panel.pos-right {
            right: 0;
            border-left: 1px solid rgba(0,0,0,.08)
          }
          .oobee-panel.pos-left {
            left: 0;
            border-right: 1px solid rgba(0,0,0,.08)
          }
          .oobee-panel.collapsed {
            width: 64px;
            overflow: hidden
          }

          .oobee-panel-extension {
            top: 40px;
            height: calc(100vh - 40px);
            width: 240px;
            background: #333333;
            color: #f5f5f5;
            border: 0;
            box-shadow: none;
          }
          .oobee-panel-extension.is-pages-hidden {
            display: none;
          }

          :host {
            --oobee-gap: 8px;                 /* distance from panel edge */
            --oobee-panel-offset: 320px;      /* overwritten by JS to actual width */
          }

          /* external minimize button (always OUTSIDE the panel) */
          .oobee-minbtn {
            position: fixed;
            top: 0;
            z-index: 2147483647;
            width: 32px;
            height: 32px;
            border: none;
            background: #F9F7FC;
            cursor: pointer;
          }

          /* right-docked: button sits to the LEFT of the panel */
          .oobee-minbtn.pos-right{
            right: calc(var(--oobee-panel-offset) + var(--oobee-gap));
          }
          /* left-docked: button sits to the RIGHT of the panel */
          .oobee-minbtn.pos-left{
            left: calc(var(--oobee-panel-offset) + var(--oobee-gap));
          }
          .oobee-minbtn:hover {
            box-shadow:0 4px 12px rgba(0,0,0,.12);
          }
          .oobee-minbtn:active {
            transform:translateY(1px);
          }
          .oobee-minbtn:focus-visible {
            outline: 2px solid #7b4dff;
            outline-offset: 2px;
          }

          .oobee-panel-extension + .oobee-minbtn {
            display: none;
          }

          .oobee-header {
            position: relative;
            display: flex;
            align-items: center;
            justify-content: space-between;
          }

          .oobee-panel-extension .oobee-header {
            display: none;
          }

          .oobee-spacer {
            width:28px;
            height:28px;
          }

          .oobee-grip{
            border: 0;
            background: transparent;
            cursor: grab;
            margin-top: 0.4rem;
          }
          .oobee-grip:active {
            cursor:grabbing;
          }

          .oobee-body {
            display: flex;
            flex-direction: column;
            flex: 1;
            min-height: 0;
            overflow: hidden;
          }

          .oobee-actions {
            display: flex;
            flex-direction: column;
            gap: 12px;
            padding: 1rem;
          }

          .oobee-panel-extension .oobee-actions {
            display: none;
          }

          .oobee-panel.collapsed .oobee-actions {
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 1rem 0;
          }

          /* Base button */
          .oobee-btn {
            width: 100%;
            min-height: 44px;
            border-radius: 999px;
            padding: 12px 16px;
            font-size: 16px;
            line-height: 1.2;
            font-weight: 400;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
            transition: {
              box-shadow .12s ease,
              transform .02s ease,
              background-color .12s ease,
              color .12s ease,
              border-color .12s ease;
            }
          }
          .oobee-btn:disabled {
            opacity:.6;
            cursor:not-allowed
          }
          .oobee-btn-static {
            cursor: default;
            opacity: .85;
          }

          .oobee-panel.collapsed .oobee-btn {
            box-sizing: border-box;
            width: 44px !important;
            height: 44px !important;
            min-width: 44px !important;
            min-height: 44px !important;
            max-width: 44px !important;
            max-height: 44px !important;
            border-radius: 50% !important;
            padding: 0 !important;
            justify-content: center;
            gap: 0;
          }

          /* Primary (filled) */
          .oobee-btn-primary {
            background: #613A97;
            color: #F9F7FC;
            border: 1px solid transparent;
          }
          .oobee-btn-primary:hover:not(:disabled):not(.oobee-btn-static) {
            box-shadow:0 2px 10px rgba(0,0,0,.12);
          }
          .oobee-btn-primary:active:not(:disabled):not(.oobee-btn-static) {
            transform:translateY(1px);
          }
          .oobee-btn-primary:focus-visible:not(.oobee-btn-static) {
            outline:2px solid #7b4dff;
            outline-offset:2px;
          }

          /* Stop button */
          .oobee-btn-secondary{
            background: #F9F7FC;
            color: #613A97;
            border: 1px solid #613A97;
          }
          .oobee-btn:hover:not(:disabled):not(.oobee-btn-static) {
            background: #7958A7;
            color: #ffffff;
            border-color: #7958A7;
          }
          .oobee-btn:hover:not(:disabled):not(.oobee-btn-static) svg path {
            fill: #ffffff;
          }
          .oobee-btn-secondary:hover:not(:disabled):not(.oobee-btn-static) {
            background: #613A97;
            border-color: #613A97;
          }
          .oobee-btn-secondary:active:not(:disabled) {
            transform:translateY(1px);
          }
          .oobee-btn-secondary:focus-visible{
            outline: 2px solid #7b4dff;
            outline-offset:2px;
          }

          /* Text for empty scans */
          .oobee-empty{
            display: flex;
            justify-content: center;
            align-items: center;
            height: 100%;
            font-size: 14px;
            color: #555555;
          }

          .oobee-panel-extension .oobee-empty {
            justify-content: flex-start;
            align-items: flex-start;
            height: auto;
            padding: 0;
            color: #CCCCCC;
            font-size: 14px;
          }

          .oobee-limit-message {
            margin: 0 1rem 0.75rem;
            padding: 0.75rem;
            border-radius: 4px;
            background: #fff7ed;
            color: #9a3412;
            font-size: 12px;
            line-height: 1.4;
          }

          .oobee-limit-message[hidden] {
            display: none;
          }

          .oobee-panel-extension .oobee-limit-message {
            margin: 0 16px;
            background: #4a3528;
            color: #ffd7ba;
          }

          .oobee-list {
            flex: 1;
            min-height: 0;
            overflow-y: auto;
            padding-left: 1rem;
            padding-right: 1rem;
            padding-bottom: 1rem;
            padding-top: 0;
          }

          .oobee-panel-extension .oobee-list {
            padding: 16px;
            color: #CCCCCC;
            overscroll-behavior: contain;
          }

          .oobee-panel.collapsed .oobee-list {
            display: none;
          }

          .oobee-btn-icon {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 20px;
            height: 20px;
            vertical-align: middle;
          }
          .oobee-panel .oobee-btn-icon,
          .oobee-panel .oobee-btn-icon svg {
            width: 24px;
            height: 24px;
            flex-shrink: 0;
          }

          .oobee-btn-text {
            display: inline;
            white-space: nowrap;
            vertical-align: middle;
          }
          
          .oobee-panel.collapsed .oobee-btn-text {
            display: none;
          }

          #oobeeStopOverlay[hidden] {
            display:none !important;
          }
          #oobeeStopOverlay {
            display:grid;
          }

          .oobee-section-title {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 16px;
            font-weight: 700;
            color: #282828;
            border-top: 1px solid rgba(0, 0, 0, 0.08);
            padding: 1rem;
            margin: 0;
          }

          .oobee-pages-icon {
            display: inline-flex;
            flex: 0 0 auto;
          }
          .oobee-pages-icon svg {
            width: 24px;
            height: 24px;
          }
          .oobee-pages-collapsed-count,
          .oobee-panel.collapsed .oobee-pages-label {
            display: none;
          }
          .oobee-panel.collapsed .oobee-pages-collapsed-count {
            display: block;
          }

          .oobee-panel-extension .oobee-section-title {
            display: none;
          }

          .oobee-panel.collapsed .oobee-section-title {
            display: flex;
            flex-direction: column;
            justify-content: center;
            text-align: center;
            padding: 1rem 4px;
          }

          .oobee-ol {
            margin: 0;
            padding-left: 1.25rem;
            display: flex;
            flex-direction: column;
            gap: 10px;
          }

          .oobee-panel-extension .oobee-ol {
            padding-left: 18px;
            gap: 14px;
          }

          .oobee-li {
            list-style: decimal;
            font-size: 14px;
          }

          .oobee-panel-extension .oobee-li {
            color: #CCCCCC;
            font-size: 14px;
          }

          .oobee-item-title {
            font-size: 14px;
            color: #161616;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }

          .oobee-panel-extension .oobee-item-title {
            color: #CCCCCC;
            font-size: 14px;
          }

          .oobee-item-url {
            font-size: 12px;
            color: #6b7280;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            direction: rtl;
            text-align: left;
          }

          .oobee-panel-extension .oobee-item-url {
            color: #CCCCCC;
            font-size: 14px;
          }

          .oobee-list-host {
            margin: 2px 0 12px;
            color: #CCCCCC;
            font-size: 14px;
            font-weight: 700;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }

          .oobee-topbar {
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            height: 40px;
            z-index: 2147483647;
            box-sizing: border-box;
            display: none;
            align-items: center;
            justify-content: space-between;
            gap: 0;
            padding: 0 24px;
            background: #7D52B5;
            color: #ffffff;
            font: 600 16px/1.2 ${widgetFontFamily};
          }
          .oobee-topbar-brand,
          .oobee-topbar-drag-surface,
          .oobee-topbar-actions,
          .oobee-topbar-action {
            display: inline-flex;
            align-items: center;
          }
          .oobee-topbar-brand {
            min-width: 0;
            height: 100%;
            gap: 12px;
            cursor: grab;
            user-select: none;
            touch-action: none;
          }
          .oobee-topbar.is-dragging .oobee-topbar-brand {
            cursor: grabbing;
          }
          .oobee-topbar-drag-surface {
            flex: 1 1 auto;
            align-self: stretch;
            min-width: 24px;
            box-sizing: border-box;
            padding: 0 24px;
            cursor: grab;
            user-select: none;
            touch-action: none;
          }
          .oobee-topbar.is-dragging .oobee-topbar-drag-surface {
            cursor: grabbing;
          }
          .oobee-topbar-drag {
            width: 10px;
            height: 16px;
            flex: 0 0 auto;
            margin-right: 10px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
          }
          .oobee-topbar-drag svg {
            display: block;
          }
          .oobee-topbar-logo {
            width: 24px;
            height: 24px;
            border-radius: 4px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex: 0 0 auto;
            overflow: hidden;
            background: #ffffff;
            line-height: 0;
          }
          .oobee-topbar-logo svg {
            display: block;
            width: 18px;
            height: 18px;
          }
          .oobee-topbar-title {
            display: inline-flex;
            align-items: center;
            height: 100%;
            line-height: 1;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
          }
          .oobee-topbar-actions {
            height: 100%;
            gap: 16px;
            flex: 0 0 auto;
          }
          .oobee-topbar-action {
            border: 0;
            background: transparent;
            color: #ffffff;
            height: 100%;
            padding: 0 8px;
            gap: 8px;
            min-height: 0;
            border-radius: 4px;
            font: 400 16px/1.2 ${widgetFontFamily};
            cursor: pointer;
            transition: background-color .12s ease, box-shadow .12s ease;
          }
          .oobee-topbar-action:hover:not(:disabled):not(.oobee-topbar-action-static),
          .oobee-topbar-action:focus-visible:not(.oobee-topbar-action-static) {
            background: rgba(255, 255, 255, .16);
          }
          .oobee-topbar-action:focus-visible:not(.oobee-topbar-action-static) {
            outline: 2px solid rgba(255, 255, 255, .9);
            outline-offset: -2px;
            box-shadow: 0 0 0 1px rgba(125, 82, 181, .35);
          }
          .oobee-topbar-action:disabled {
            opacity: .58;
            cursor: not-allowed;
          }
          .oobee-topbar-action-static {
            opacity: .65;
            cursor: default;
          }
          .oobee-topbar-pages[aria-expanded="false"] {
            opacity: .88;
          }
          .oobee-dropdown-icon {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            transform: rotate(0deg);
            transition: transform .16s ease;
          }
          .oobee-topbar-pages[aria-expanded="false"] .oobee-dropdown-icon {
            transform: rotate(180deg);
          }
          .oobee-dropdown-icon svg {
            display: block;
          }
          .oobee-topbar-action .oobee-btn-icon {
            width: 16px;
            height: 16px;
          }
          .oobee-topbar-action .oobee-btn-icon svg {
            width: 16px;
            height: 16px;
          }
          .oobee-topbar-action .oobee-btn-text {
            display: inline-flex;
            align-items: center;
            height: 100%;
            font-size: 16px;
            font-weight: 400;
            line-height: 1;
          }
          .oobee-doc-icon {
            font-size: 12px;
          }
          .oobee-finalising {
            position: fixed;
            top: 40px;
            left: 0;
            right: 0;
            bottom: 0;
            z-index: 2147483646;
            display: grid;
            place-items: center;
            background: #333333;
            color: #f2f2f2;
            font: 14px/1.45 ${widgetFontFamily};
            text-align: center;
            padding: 24px;
            box-sizing: border-box;
          }
          .oobee-topbar-visible {
            display: flex;
          }
          .oobee-topbar-action svg path {
            fill: #ffffff;
          }
          .oobee-finalising-card {
            display: grid;
            gap: 14px;
            justify-items: center;
          }
          .oobee-finalising-title {
            margin: 0;
            font-weight: 500;
          }
          .oobee-finalising-body {
            margin: 0;
          }

          .oobee-minbtn__icon {
            transition: transform .18s ease;
            transform: rotate(0deg);
          }
          .oobee-minbtn__icon.is-left {
            transform: rotate(180deg);
          }

          :host-context(.oobee-snap) .oobee-panel,
          :host-context(.oobee-snap) .oobee-minbtn { display:none !important; }

          @media (max-width:1024px) {
            .oobee-panel {
              width:280px
            }
          }
          @media (max-width:768px) {
            .oobee-panel {
              width: 92vw;
              height: 100vh;
              top: 0;
              bottom: 0;
              border-radius: 0;
            }
            .oobee-panel.collapsed {
              width: auto;
              height: auto;
              padding: 0;
              display: flex;
              align-items: center;
              justify-content: center;
              border-radius: 999px;
              box-shadow: 0 6px 24px rgba(0,0,0,.4);
              top: auto;
              bottom: max(16px, env(safe-area-inset-bottom,0px))
            }
          }
        `);

        document.documentElement.classList.remove('oobee-snap');
        const shadowHost = document.createElement('div');
        shadowHost.id = 'oobeeShadowHost';
        const shadowRoot = shadowHost.attachShadow({ mode: 'open' });

        shadowRoot.adoptedStyleSheets = [sheet];

        if (useExtensionUi && topbar) {
          shadowRoot.appendChild(topbar);
          setExtensionLayout(getStoredToolbarY(), false);
          setPagesPanelHidden(safeLocalGet('oobee:extension-pages-hidden') === '1');
        }
        shadowRoot.appendChild(panel);
        // The minimize button is hidden in extension mode via CSS; keep it out
        // of the shadow tree entirely so it isn't paying rendering cost.
        if (!useExtensionUi) {
          shadowRoot.appendChild(minBtn);
        }

        function setDraggableSidebarMenu() {
          const icon = minBtn.querySelector<SVGElement>('.oobee-minbtn__icon');
          if (!icon) return;

          const closed = isCollapsed();
          const arrowPointsRight =
            (currentPos === 'RIGHT' && !closed) || (currentPos === 'LEFT' && closed);

          icon.classList.toggle('is-left', !arrowPointsRight);
          minBtn.setAttribute('aria-label', closed ? 'Expand panel' : 'Collapse panel');
        }

        function positionMinimizeBtn() {
          const OPEN_OFFSET = 318;
          const COLLAPSED_OFFSET = 61;
          const offset = isCollapsed() ? COLLAPSED_OFFSET : OPEN_OFFSET;

          minBtn.style.left = '';
          minBtn.style.right = '';

          if (currentPos === 'RIGHT') {
            minBtn.style.right = `${offset}px`;
          } else {
            minBtn.style.left = `${offset}px`;
          }
        }
        positionMinimizeBtn();
        setDraggableSidebarMenu();

        minBtn.addEventListener('click', () => toggleCollapsed());

        let startX = 0;
        const THRESH = 40;

        grip.addEventListener('pointerdown', (e: PointerEvent) => {
          startX = e.clientX;
          grip.setPointerCapture(e.pointerId); // <-- use the button
        });

        grip.addEventListener('pointermove', (e: PointerEvent) => {
          if (!grip.hasPointerCapture?.(e.pointerId)) return; // <-- check the button
          const dx = e.clientX - startX;
          if (Math.abs(dx) >= THRESH) {
            const nextPos: 'LEFT' | 'RIGHT' = dx < 0 ? 'LEFT' : 'RIGHT';
            if (nextPos !== currentPos) {
              currentPos = nextPos;
              setPosClass(currentPos);
              if (e.isTrusted) menuPosBinding(bindingNonce, currentPos);
            }
            startX = e.clientX;
          }
        });

        grip.addEventListener('pointerup', (e: PointerEvent) => {
          try {
            grip.releasePointerCapture(e.pointerId);
          } catch {}
        });

        const stopDialog = document.createElement('dialog');
        stopDialog.id = 'oobeeStopDialog';
        stopDialog.setAttribute('aria-labelledby', 'oobee-stop-title');
        Object.assign(stopDialog.style, {
          width: useExtensionUi ? 'min(480px, calc(100vw - 32px))' : 'min(560px, calc(100vw - 32px))',
          border: 'none',
          padding: '0',
          borderRadius: useExtensionUi ? '4px' : '16px',
          overflow: 'hidden',
          boxShadow: useExtensionUi ? 'none' : '0 10px 40px rgba(0,0,0,.35)',
          fontFamily: widgetFontFamily,
          background: useExtensionUi ? '#333333' : '#F9F7FC',
          color: useExtensionUi ? '#ffffff' : '#111111',
        });
        const dialogSheet = new CSSStyleSheet();
        dialogSheet.replaceSync(`
          #oobeeStopDialog::backdrop {
            background: ${useExtensionUi ? 'rgba(0,0,0,.62)' : 'rgba(0,0,0,.55)'};
          }

          /* primary button hover/focus */
          .oobee-stop-primary:hover {
            filter: brightness(0.95);
          }
          .oobee-stop-primary:focus-visible {
            outline: 2px solid #7b4dff; outline-offset: 2px;
          }

          /* cancel link hover */
          .oobee-stop-cancel {
            color: ${useExtensionUi ? '#c681ef' : '#613A97'};
            text-decoration: underline;
          }
          .oobee-stop-cancel:hover {
            filter: brightness(0.95);
          }

          /* close “X” hover ring */
          .oobee-stop-close:hover {
            background: ${useExtensionUi ? 'rgba(255,255,255,.1)' : '#f3f4f6'};
          }
        `);
        shadowRoot.adoptedStyleSheets = [sheet, dialogSheet];

        const head = document.createElement('div');
        Object.assign(head.style, {
          padding: useExtensionUi ? '24px 24px 8px 24px' : '20px 20px 8px 20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
        });

        const title = document.createElement('h2');
        title.id = 'oobee-stop-title';
        title.textContent = 'Are you sure you want to stop this scan?';
        Object.assign(title.style, {
          margin: '0',
          fontSize: useExtensionUi ? '20px' : '22px',
          fontWeight: '700',
          lineHeight: '1.25',
          color: useExtensionUi ? '#ffffff' : '#111111',
        });

        const closeX = document.createElement('button');
        closeX.type = 'button';
        closeX.setAttribute('aria-label', 'Close');
        closeX.textContent = '×';
        closeX.className = 'oobee-stop-close';
        Object.assign(closeX.style, {
          border: 'none',
          background: 'transparent',
          fontSize: '28px',
          lineHeight: '1',
          cursor: 'pointer',
          color: useExtensionUi ? '#f5f5f5' : '#4b5563',
          width: '36px',
          height: '36px',
          borderRadius: '12px',
          display: 'grid',
          placeItems: 'center',
        });
        head.appendChild(title);
        head.appendChild(closeX);

        const bodyWrap = document.createElement('div');
        Object.assign(bodyWrap.style, {
          padding: useExtensionUi ? '8px 24px 24px 24px' : '12px 20px 20px 20px',
        });

        const form = document.createElement('form');
        form.noValidate = true;
        form.autocomplete = 'off';
        Object.assign(form.style, {
          display: 'grid',
          gridTemplateColumns: '1fr',
          rowGap: '12px',
        });

        const label = document.createElement('label');
        label.setAttribute('for', 'oobeeStopInput');
        label.textContent = 'Enter a name for this scan';
        Object.assign(label.style, {
          fontSize: useExtensionUi ? '14px' : '15px',
          fontWeight: '600',
          color: useExtensionUi ? '#ffffff' : '#111111',
        });

        const input = document.createElement('input');
        input.id = 'oobeeStopInput';
        input.type = 'text';
        Object.assign(input.style, {
          width: '100%',
          borderRadius: '5px',
          border: useExtensionUi ? '1px solid #555555' : '1px solid #e5e7eb',
          padding: useExtensionUi ? '10px 12px' : '12px 14px',
          fontSize: '14px',
          outline: 'none',
          boxSizing: 'border-box',
          background: useExtensionUi ? '#242424' : '#ffffff',
          color: useExtensionUi ? '#ffffff' : '#111111',
        });
        input.addEventListener('focus', () => {
          input.style.borderColor = useExtensionUi ? '#c681ef' : '#7b4dff';
          input.style.boxShadow = useExtensionUi ? 'none' : '0 0 0 3px rgba(123,77,255,.25)';
        });
        input.addEventListener('blur', () => {
          input.style.borderColor = useExtensionUi ? '#555555' : '#e5e7eb';
          input.style.boxShadow = 'none';
        });

        const actions = document.createElement('div');
        Object.assign(actions.style, {
          display: 'grid',
          gap: useExtensionUi ? '10px' : '12px',
          marginTop: useExtensionUi ? '8px' : '4px',
        });

        const primary = document.createElement('button');
        primary.type = 'submit';
        primary.textContent = useExtensionUi ? 'End scan' : 'Stop scan';
        primary.className = 'oobee-stop-primary';
        Object.assign(primary.style, {
          border: 'none',
          borderRadius: '999px',
          padding: useExtensionUi ? '10px 16px' : '12px 16px',
          fontSize: '15px',
          fontWeight: '600',
          color: useExtensionUi ? '#111111' : '#F9F7FC',
          background: useExtensionUi ? '#c681ef' : '#613A97',
          cursor: 'pointer',
        });

        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'No, continue scan';
        cancel.className = 'oobee-stop-cancel';
        Object.assign(cancel.style, {
          border: 'none',
          background: 'transparent',
          fontSize: '14px',
          justifySelf: 'center',
          cursor: 'pointer',
          padding: '6px',
        });

        actions.appendChild(primary);
        actions.appendChild(cancel);
        const shouldHideInput = !!(vars?.opts && vars.opts.hideStopInput);
        if (!shouldHideInput) {
          form.appendChild(label);
          form.appendChild(input);
        }
        form.appendChild(actions);
        bodyWrap.appendChild(form);

        stopDialog.appendChild(head);
        stopDialog.appendChild(bodyWrap);
        shadowRoot.appendChild(stopDialog);

        let stopResolver: null | ((v: { confirmed: boolean; label: string }) => void) = null;
        const hideStop = () => {
          try {
            stopDialog.close();
          } catch {}
          stopResolver = null;
        };
        const showStop = () => {
          if (!shouldHideInput) input.value = '';
          try {
            stopDialog.showModal();
          } catch {}
          if (!shouldHideInput) {
            requestAnimationFrame(() => {
              try {
                input.focus({ preventScroll: true });
                input.select();
              } catch {}
            });
          }
        };
        form.addEventListener('submit', e => {
          e.preventDefault();
          const v = (input.value || '').trim();
          if (stopResolver) stopResolver({ confirmed: true, label: v });
          hideStop();
        });
        closeX.addEventListener('click', () => {
          if (stopResolver) stopResolver({ confirmed: false, label: '' });
          hideStop();
        });
        cancel.addEventListener('click', () => {
          if (stopResolver) stopResolver({ confirmed: false, label: '' });
          hideStop();
        });
        stopDialog.addEventListener('cancel', e => {
          e.preventDefault();
          if (stopResolver) stopResolver({ confirmed: false, label: '' });
          hideStop();
        });
        showStopModal = () =>
          new Promise<{ confirmed: boolean; label: string }>(resolve => {
            stopResolver = resolve;
            showStop();
          });
        if (useExtensionUi) {
          customWindow.oobeeShowFinalising = () => {
            if (shadowRoot.querySelector('.oobee-finalising')) return;
            panel.remove();
            minBtn.remove();
            const finalising = document.createElement('div');
            finalising.className = 'oobee-finalising';
            finalising.setAttribute('role', 'status');
            finalising.setAttribute('aria-live', 'polite');
            finalising.innerHTML = `
              <div class="oobee-finalising-card">
                <p class="oobee-finalising-title">Finalising headed scan report...</p>
                <p class="oobee-finalising-body">Head back to VS Code Oobee dev suite extension to view the scan results.</p>
              </div>
            `;
            shadowRoot.appendChild(finalising);
            setExtensionLayout(getCurrentToolbarY(), false);
          };
        }

        if (document.body) {
          document.body.appendChild(shadowHost);
        } else if (document.head) {
          // The <head> element exists
          // Append the variable below the head
          document.head.insertAdjacentElement('afterend', shadowHost);
        } else {
          // Neither <body> nor <head> nor <html> exists
          // Append the variable to the document
          document.documentElement.appendChild(shadowHost);
        }
        positionMinimizeBtn();
        setDraggableSidebarMenu();
      },
      {
        menuPos,
        MENU_POSITION,
        urlsCrawled,
        opts: {
          ...opts,
          extensionOverlayUi: getUseExtensionOverlayUi(opts.extensionOverlayUi),
          sessionOrigin: getExtensionSessionOrigin(opts.sessionOrigin),
          fontFamily: EXTENSION_WIDGET_FONT_FAMILY,
          vscodeIconSvg: EXTENSION_VSCODE_ICON_SVG,
        },
      },
    )
    .then(() => {
      log('Overlay menu: successfully added');
    })
    .catch(error => {
      consoleLogger.error('Overlay menu: failed to add', error);
      throw error;
    });
};

export const removeOverlayMenu = async page => {
  await page
    .evaluate(() => {
      const existingOverlay = document.querySelector('#oobeeShadowHost');
      if (existingOverlay) {
        existingOverlay.remove();
        return true;
      }
      return false;
    })
    .then(removed => {
      if (removed) {
        consoleLogger.info('Overlay Menu: successfully removed');
      }
    });
};

export const initNewPage = async (page, pageClosePromises, processPageParams, pagesDict) => {
  let menuPos = MENU_POSITION.right;
  const bindingNonce = randomUUID();
  let overlayRefreshSeq = 0;
  let overlayRefreshChain = Promise.resolve();

  // eslint-disable-next-line no-underscore-dangle
  const pageId = page._guid;

  page.on('dialog', async dialog => {
    try {
      await dialog.dismiss();
    } catch {
      // dialog may already be closed
    }
  });

  const pageClosePromise = new Promise(resolve => {
    page.on('close', () => {
      log(`Page: close detected: ${page.url()}`);
      delete pagesDict[pageId];
      resolve(true);
    });
  });
  pageClosePromises.push(pageClosePromise);

  if (!pagesDict[pageId]) {
    pagesDict[pageId] = {
      page,
      isScanning: false,
      collapsed: false,
    };
  }

  const reconcileOverlayMenu = async (trigger: string) => {
    // Mark this as the latest refresh so older ones can stop.
    const refreshSeq = ++overlayRefreshSeq;

    // Serialize overlay updates so multiple navigation events do not add/remove concurrently.
    overlayRefreshChain = overlayRefreshChain
      .catch(() => {})
      .then(async () => {
        if (refreshSeq !== overlayRefreshSeq || page.isClosed()) return;

        // Skip overlay work on schemes we can't inject into — about:blank (no origin,
        // blocks localStorage), chrome://new-tab-page and chrome-error:// (Trusted
        // Types policy blocks innerHTML), devtools://, view-source://, chrome-extension://,
        // etc. The overlay cannot inject on any of these and the attempt produces
        // noisy errors on every new tab / failed navigation. Allow http(s) and file://
        // (used for local-file scans). Subsequent triggers will reconcile the overlay
        // once the tab navigates to a supported scheme.
        const currentUrl = page.url();
        const isInjectable =
          currentUrl.startsWith('http://') ||
          currentUrl.startsWith('https://') ||
          currentUrl.startsWith('file://');
        if (!isInjectable) return;

        // During an active scan, navigation events (framenavigated/domcontentloaded) can fire
        // due to axe-core injection or page resource loading. In CDP mode, concurrent
        // page.evaluate() calls conflict with the running scan. Skip overlay injection
        // for non-scan triggers while scanning — the overlay will be re-added by the
        // 'scan-click' trigger after the scan completes.
        if (pagesDict[pageId]?.isScanning && trigger !== 'scan-click') return;

        try {
          // `framenavigated` can fire before the new document is ready for DOM inspection/injection.
          // Use a short timeout — in CDP mode, waitForLoadState can hang after script injection.
          await page.waitForLoadState('domcontentloaded', { timeout: 2000 });
        } catch {
          // Best effort only. The page may still be mid-navigation or state tracking confused.
        }

        try {
          // Give fast redirect chains a brief chance to advance before we inject/remove the overlay.
          await page.waitForTimeout(300);
        } catch {
          // Best effort only. The page may already be closing.
        }

        // Re-check staleness after waiting because a newer navigation may have happened meanwhile.
        if (refreshSeq !== overlayRefreshSeq || page.isClosed()) return;

        const overlayScope = getOverlayScope(processPageParams.overlayScope);
        const allowed = isOverlayAllowed(page.url(), processPageParams.entryUrl, overlayScope);

        if (!allowed) {
          // Restrictive overlay scopes intentionally hide the overlay once users
          // leave the configured URL boundary, while the default CLI keeps the
          // historical desktop fallback below.
          if (overlayScope !== 'all') {
            await raceWithTimeout(
              removeOverlayMenu(page),
              OVERLAY_OPERATION_TIMEOUT_MS,
              'removeOverlayMenu',
            ).catch(() => {});
            return;
          }

          // On macOS and Windows the custom flow always runs headful.
          // The URL guard (urlGuard.ts) intercepts non-http/https navigations
          // and calls page.goto(safeUrl). Do NOT remove the overlay here —
          // removing it causes it to stay permanently disabled if the redirect
          // races ahead of the next reconcile cycle.
          // Instead, fall through to the hasOverlay / addOverlayMenu block so
          // the overlay is (re-)injected even on transient non-http/https URLs
          // (e.g. file://, about:blank) and again after the guard's redirect.
          const isDesktopHost = process.platform === 'darwin' || process.platform === 'win32';
          if (!isDesktopHost) {
            // On Linux / Docker: remove overlay for non-http/https URLs and stop.
            await raceWithTimeout(
              removeOverlayMenu(page),
              OVERLAY_OPERATION_TIMEOUT_MS,
              'removeOverlayMenu',
            ).catch(() => {});
            return;
          }
          // Desktop hosts: skip removal and fall through to re-add overlay.
        }

        const hasOverlay = await page.evaluate(() =>
          Boolean(document.querySelector('#oobeeShadowHost')),
        );

        consoleLogger.info(`Overlay state (${trigger}): ${hasOverlay}`);

        if (!hasOverlay) {
          // Recreate the overlay after allowed redirects while preserving current UI state.
          consoleLogger.info(`Adding overlay menu to page (${trigger}): ${page.url()}`);
          await raceWithTimeout(
            addOverlayMenu(page, processPageParams.urlsCrawled, menuPos, {
              inProgress: !!pagesDict[pageId]?.isScanning,
              collapsed: !!pagesDict[pageId]?.collapsed,
              hideStopInput: !!processPageParams.customFlowLabel,
              entryUrl: processPageParams.entryUrl,
              maxPagesToScan: processPageParams.maxPagesToScan,
              extensionOverlayUi: processPageParams.useExtensionOverlayUi,
              sessionOrigin: processPageParams.extensionSessionOrigin,
              bindingNonce,
            }),
            OVERLAY_OPERATION_TIMEOUT_MS,
            'addOverlayMenu',
          );
        }
      })
      .catch(() => {
        consoleLogger.info('Error in adding overlay menu to page');
      });

    await overlayRefreshChain;
  };

  type handleOnScanClickFunction = () => void;

  const isScanLimitReached = () => {
    const maxPagesToScan = processPageParams.maxPagesToScan;
    return (
      typeof maxPagesToScan === 'number' &&
      Number.isFinite(maxPagesToScan) &&
      maxPagesToScan > 0 &&
      processPageParams.urlsCrawled.scanned.length >= maxPagesToScan
    );
  };

  // Window functions exposed in browser
  const handleOnScanClick: handleOnScanClickFunction = async () => {
    consoleLogger.info('Scan: click detected');
    log('Scan: click detected');
    try {
      if (isScanLimitReached()) {
        log('Scan ignored because the page limit has been reached');
        if (!page.isClosed()) {
          await reconcileOverlayMenu('scan-limit');
        }
        return;
      }

      if (pagesDict[pageId]?.isScanning) {
        log('Scan ignored because a scan is already in progress on this page');
        return;
      }
      pagesDict[pageId].isScanning = true;
      await removeOverlayMenu(page);
      await processPage(page, processPageParams);
      log('Scan: success');
      pagesDict[pageId].isScanning = false;

      if (page.isClosed()) return;
      await reconcileOverlayMenu('scan-click');

      // If the overlay still isn't present after the first attempt (can happen in
      // CDP mode where waitForLoadState tracking is unreliable), retry once.
      if (!page.isClosed()) {
        const overlayPresent = await page.evaluate(() =>
          Boolean(document.querySelector('#oobeeShadowHost')),
        ).catch(() => false);
        if (!overlayPresent) {
          log('Overlay missing after scan-click reconcile, retrying...');
          await reconcileOverlayMenu('scan-click');
        }
      }
    } catch (error) {
      log(`Scan failed ${error}`);
      if (pagesDict[pageId]) pagesDict[pageId].isScanning = false;
    }
  };

  const showFinalisingBeforeClose = async () => {
    if (!getUseExtensionOverlayUi(processPageParams.useExtensionOverlayUi)) return;
    await page.evaluate(() => {
      const win = window as Window;
      win.oobeeShowFinalising?.();
    }).catch(() => {});
    await sleep(EXTENSION_FINALISING_DISPLAY_MS);
  };

  // Called first without a decision; if pages were scanned the overlay shows
  // its stop modal and calls again with the user's decision.
  const handleOnStopClick = async (inputValue?: StopDecision): Promise<StopClickResult> => {
    const scannedCount = processPageParams?.urlsCrawled?.scanned?.length ?? 0;
    if (scannedCount === 0) {
      // Skip finalising banner — no report will be generated.
      if (typeof processPageParams.stopAll === 'function') {
        try {
          await processPageParams.stopAll();
        } catch (e) {
          // ignore invalid; continue without label
        }
      }
      return 'stopped';
    }

    if (!inputValue) return 'confirm';

    try {
      if (!inputValue.confirmed) {
        await page.evaluate(() => {
          const endScanBtn = document.getElementById('oobeeBtnEndScan') as HTMLButtonElement | null;
          if (endScanBtn) {
            endScanBtn.disabled = false;
            endScanBtn.textContent = 'Stop';
          }
        });
        return 'cancelled';
      }

      await showFinalisingBeforeClose();

      const label = (inputValue.label || '').trim();
      try {
        const { isValid } = validateCustomFlowLabel(label);
        if (isValid && label) {
          processPageParams.customFlowLabel = label;
        }
      } catch {
        // ignore invalid; continue without label
      }

      if (typeof processPageParams.stopAll === 'function') {
        try {
          await processPageParams.stopAll();
        } catch (e) {
          // any console log will be on user browser, do not need to log
        }
      }
    } catch (e) {
      // any console log will be on user browser, do not need to log
    }
    return 'stopped';
  };

  page.on('domcontentloaded', async () => {
    if (page.isClosed()) return;
    await reconcileOverlayMenu('domcontentloaded');

    if (isCypressTest) {
      try {
        await handleOnScanClick();
        page.close();
      } catch {
        consoleLogger.info(
          `Error in calling handleOnScanClick, isCypressTest: ${isCypressTest}`,
        );
      }
    }
  });

  page.on('framenavigated', async (frame: any) => {
    if (frame !== page.mainFrame() || page.isClosed()) return;
    await reconcileOverlayMenu('framenavigated');
  });

  try {
    if (page.isClosed()) return page;
    // Bindings are reachable from any script on the scanned page; only the
    // overlay closure holds this nonce.
    await page.exposeBinding('handleOnScanClick', async (_source, nonce: unknown) => {
      if (nonce !== bindingNonce) return;
      await handleOnScanClick();
    });
    await page.exposeBinding(
      'handleOnStopClick',
      async (_source, nonce: unknown, decision?: unknown): Promise<StopClickResult> => {
        if (nonce !== bindingNonce) return 'ignored';
        const d = decision as Partial<StopDecision> | undefined;
        return handleOnStopClick(
          d && typeof d === 'object'
            ? { confirmed: d.confirmed === true, label: typeof d.label === 'string' ? d.label : '' }
            : undefined,
        );
      },
    );
    await page.exposeBinding('updateMenuPos', (_source, nonce: unknown, newPos: unknown) => {
      if (nonce !== bindingNonce) return;
      if (newPos === MENU_POSITION.left || newPos === MENU_POSITION.right) {
        menuPos = newPos;
      }
    });
  } catch (e) {
    log(`Error exposing functions on page: ${e}`);
  }

  await reconcileOverlayMenu('init');

  return page;
};
