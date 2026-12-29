import { Dataset, RequestQueue, log, playwrightUtils, CrawlingContext, PlaywrightGotoOptions, Request } from 'crawlee';
import axe, { AxeResults, ImpactValue, NodeResult, Result, resultGroups, TagValue } from 'axe-core';
import { BrowserContext, ElementHandle, Frame, Page } from 'playwright';
import {
  axeScript,
  disallowedListOfPatterns,
  guiInfoStatusTypes,
  RuleFlags,
  STATUS_CODE_METADATA,
  UrlsCrawled,
  saflyIconSelector,
} from '../constants/constants.js';
import { consoleLogger, guiInfoLog, silentLogger } from '../logs.js';
import {
  enrichColorContrastDOMContext,
  resolveNodeTarget,
  takeScreenshotForHTMLElements,
} from '../screenshotFunc/htmlScreenshotFunc.js';
import { isFilePath, isInternalOrLoopbackUrl, waitForMainThreadIdle } from '../constants/common.js';
import { extractAndGradeText } from './custom/extractAndGradeText.js';
import { ItemsInfo } from '../mergeAxeResults.js';
import { evaluateAltText } from './custom/evaluateAltText.js';
import { escapeCssSelector } from './custom/escapeCssSelector.js';
import { waitForMainThreadIdleInPage } from './custom/waitForMainThreadIdleInPage.js';
import { framesCheck } from './custom/framesCheck.js';
import { findElementByCssSelector } from './custom/findElementByCssSelector.js';
import { getAxeConfiguration } from './custom/getAxeConfiguration.js';
import { flagUnlabelledClickableElements } from './custom/flagUnlabelledClickableElements.js';
import xPathToCss from './custom/xPathToCss.js';
import type { Response as PlaywrightResponse, Request as PlaywrightRequest } from 'playwright';
import fs from 'fs';
import { ensureAndInjectSafeBrowsing } from '../safeBrowsingProfile.js';
import path from 'path';
import { getDomain } from 'tldts';
import { getAxeLocale, getOobeeAxeTexts, formatRuntime } from '../i18n/index.js';
import type { CheckpointScanPageProgressTracker } from '../resume/checkpointScanPageProgressTracker.js';

// types
interface AxeResultsWithScreenshot extends AxeResults {
  passes: ResultWithScreenshot[];
  incomplete: ResultWithScreenshot[];
  violations: ResultWithScreenshot[];
}

export interface ResultWithScreenshot extends Result {
  nodes: NodeResultWithScreenshot[];
}

export type ContrastDOMContext = {
  /** Raw computed background-image value on the element itself (empty string if none). */
  backgroundImage: string;
  /** True when the element's own background-image contains a CSS gradient. */
  hasGradient: boolean;
  /** True when the element's own background-image is a url() image (not a gradient). */
  hasBackgroundImage: boolean;
  /** True when any ancestor up to <body> has a gradient background. */
  ancestorHasGradient: boolean;
  /** True when any ancestor up to <body> has a url() image background. */
  ancestorHasBackgroundImage: boolean;
  /** True when the element or any ancestor has computed opacity < 1. */
  hasReducedOpacity: boolean;
  /** Non-null when the element's mix-blend-mode is not 'normal'. */
  mixBlendMode: string | null;
  /** Non-null when a backdrop-filter is applied to the element. */
  backdropFilter: string | null;
  /** Non-null when a CSS filter (e.g. brightness, contrast) is applied to the element. */
  filter: string | null;
};

export interface NodeResultWithScreenshot extends NodeResult {
  screenshotPath?: string;
  contrastDOMContext?: ContrastDOMContext;
  parentHtml?: string;
}

type RuleDetails = {
  description: string;
  axeImpact: ImpactValue;
  helpUrl: string;
  conformance: TagValue[];
  totalItems: number;
  items: ItemsInfo[];
};

type ResultCategory = {
  totalItems: number;
  rules: Record<string, RuleDetails>;
};

type CustomFlowDetails = {
  pageIndex?: any;
  metadata?: any;
  pageImagePath?: any;
};

type ContrastCheckData = {
  fgColor?: string;
  bgColor?: string;
  contrastRatio?: string | number;
  fontSize?: string;
  fontWeight?: string;
  expectedContrastRatio?: string;
};

type ContrastExample = {
  fgColor: string;
  bgColor: string;
  contrastRatio: string;
  fontSize: string;
  fontWeight: string;
  expectedContrastRatio: string;
};

type FilteredResults = {
  url: string;
  pageTitle: string;
  pageIndex?: any;
  metadata?: any;
  pageImagePath?: any;
  totalItems: number;
  mustFix: ResultCategory;
  goodToFix: ResultCategory;
  needsReview: ResultCategory;
  passed: ResultCategory;
  actualUrl?: string;
  axeScanFailed?: boolean;
};

// Playwright surfaces transient teardown as errors we must NOT convert into
// axeScanFailed — rethrowing lets Crawlee's retry (maxRequestRetries) recover
// on a fresh browser/context. Long crawls hit these on browser retirement
// (retireBrowserAfterPageCount) and idle-close boundaries.
const isTransientPageTeardown = (e: unknown): boolean => {
  const msg = (e as Error)?.message ?? '';
  return /Target (page, context or browser has been closed|closed)|Execution context was destroyed|page (has been |was )closed|Browser has been closed|Navigation failed because page (was|has been) closed|Target crashed/i.test(
    msg,
  );
};

const htmlMaxBytes = (() => {
  const v = parseInt(process.env.OOBEE_HTML_MAX_BYTES, 10);
  return Number.isFinite(v) ? v : 1024;
})();

const parentHtmlDepth = (() => {
  const v = parseInt(process.env.OOBEE_PARENT_HTML_DEPTH, 10);
  return Number.isFinite(v) && v > 0 ? v : 0;
})();

const parentHtmlMaxBytes = (() => {
  const v = parseInt(process.env.OOBEE_PARENT_HTML_MAX_BYTES, 10);
  return Number.isFinite(v) ? v : htmlMaxBytes;
})();

// Minimum wait before rechecking hydration-sensitive violations. Covers
// network-driven late updates (fetch → set aria-controls, font swap) that the
// main-thread idle gate can't see. CPU-starved hydration is handled by the
// idle gate below, so this no longer has to be sized for the worst case.
const axeRecheckHydrationMs = (() => {
  const value = parseInt(process.env.OOBEE_AXE_RECHECK_HYDRATION_MS ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : 1000;
})();

// Upper bound on the main-thread idle wait that follows the minimum delay.
// Defaults to 4000ms so worst-case total (1000 + 4000) matches the previous
// fixed 5000ms sleep; healthy pages finish within a few idle callbacks.
const axeRecheckIdleTimeoutMs = (() => {
  const value = parseInt(process.env.OOBEE_AXE_RECHECK_IDLE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : 4000;
})();

const truncateHtml = (html: string, maxBytes = htmlMaxBytes, suffix = '…'): string => {
  if (maxBytes <= 0) return html;
  const encoder = new TextEncoder();
  if (encoder.encode(html).length <= maxBytes) return html;

  let left = 0;
  let right = html.length;
  let result = '';

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const truncated = html.slice(0, mid) + suffix;
    const bytes = encoder.encode(truncated).length;

    if (bytes <= maxBytes) {
      result = truncated;
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }

  return result;
};

const formatContrastFontSize = (fontSize?: string) => {
  if (!fontSize) return 'unknown size';

  const pxMatch = fontSize.match(/\(([\d.]+px)\)/i);
  return pxMatch ? pxMatch[1] : fontSize;
};

/**
 * Parses a CSS color string into an [R, G, B] tuple (values 0–255).
 *
 * axe-core serialises colours via its internal `Color.toHexString()`, which
 * always produces lowercase 6-digit hex (#rrggbb).  The parser also accepts
 * 3-digit hex (#rgb) and functional rgb() notation for robustness.
 *
 * Returns null if the string does not match any supported format.
 */
const parseColor = (color: string): [number, number, number] | null => {
  const hex6 = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex6) return [parseInt(hex6[1], 16), parseInt(hex6[2], 16), parseInt(hex6[3], 16)];

  const hex3 = color.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (hex3)
    return [
      parseInt(hex3[1] + hex3[1], 16),
      parseInt(hex3[2] + hex3[2], 16),
      parseInt(hex3[3] + hex3[3], 16),
    ];

  const rgb = color.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i);
  if (rgb) return [parseInt(rgb[1]), parseInt(rgb[2]), parseInt(rgb[3])];

  return null;
};

/**
 * Computes the WCAG 2.x relative luminance of an sRGB colour.
 *
 * Algorithm (WCAG 2.1 §1.4.3 / IEC 61966-2-1 sRGB standard):
 *   1. Normalise each 8-bit channel to [0, 1] by dividing by 255.
 *   2. Gamma-expand (linearise) each normalised channel:
 *        if sRGB ≤ 0.04045  →  linear = sRGB / 12.92
 *        else               →  linear = ((sRGB + 0.055) / 1.055) ^ 2.4
 *      The threshold 0.04045 and the slope 1/12.92 describe the near-black
 *      linear segment of the sRGB electro-optical transfer function (EOTF).
 *      The power 2.4 (≈ gamma 2.2) and the offset 0.055 handle the rest.
 *   3. Weight the linear channels by the CIE 1931 XYZ D65 Y-row coefficients
 *      projected onto the sRGB primaries:
 *        L = 0.2126 R_lin + 0.7152 G_lin + 0.0722 B_lin
 *      These weights reflect human eye sensitivity: the eye is most sensitive
 *      to green, moderately to red, and least to blue.
 *
 * Returns a value in [0, 1]: 0 = absolute black, 1 = perfect white.
 */
const relativeLuminance = (r: number, g: number, b: number): number => {
  const linearise = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearise(r) + 0.7152 * linearise(g) + 0.0722 * linearise(b);
};

/**
 * Computes the WCAG 2.x contrast ratio between two relative luminances.
 *
 * Formula: (L_lighter + 0.05) / (L_darker + 0.05)
 *
 * The additive offset 0.05 models the luminance of ambient flare (reflected
 * light) assumed in a reference viewing environment.  It prevents the ratio
 * from reaching infinity for pure black and anchors the scale so that
 * white-on-black yields exactly 21:1.  The lighter luminance is always placed
 * in the numerator so the result is always ≥ 1.
 *
 * WCAG thresholds:
 *   AA  normal text  ≥ 4.5:1   |  large text ≥ 3:1
 *   AAA normal text  ≥ 7:1     |  large text ≥ 4.5:1
 */
const wcagContrastRatio = (l1: number, l2: number): number => {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
};

/**
 * Converts an sRGB colour to HSL cylindrical coordinates.
 *   H (hue)        ∈ [0°, 360°)
 *   S (saturation) ∈ [0, 1]
 *   L (lightness)  ∈ [0, 1]
 *
 * We work in HSL because adjusting L alone changes perceived brightness while
 * preserving the hue and saturation of the original brand colour — the
 * smallest perceptible change needed to satisfy the contrast requirement.
 * Achromatic colours (R = G = B) return H = 0, S = 0.
 */
const rgbToHsl = (r: number, g: number, b: number): [number, number, number] => {
  const R = r / 255,
    G = g / 255,
    B = b / 255;
  const max = Math.max(R, G, B),
    min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === R) h = ((G - B) / d + (G < B ? 6 : 0)) / 6;
  else if (max === G) h = ((B - R) / d + 2) / 6;
  else h = ((R - G) / d + 4) / 6;
  return [h * 360, s, l];
};

/**
 * Converts HSL back to sRGB (inverse of rgbToHsl).
 *
 * Uses the standard two-step piecewise-linear hue reconstruction:
 *   q = L < 0.5 ? L(1+S) : L+S−L·S   (upper chroma boundary)
 *   p = 2L − q                         (lower chroma boundary)
 * Each R, G, B channel is obtained by evaluating a piecewise hue function
 * with offsets of +1/3 (120°) and −1/3 (−120°) for R and B respectively.
 */
const hslToRgb = (h: number, s: number, l: number): [number, number, number] => {
  h = h / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (p: number, q: number, t: number): number => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
};

/** Converts an [R, G, B] tuple (0–255) to a lowercase 6-digit hex string. */
const rgbToHex = (r: number, g: number, b: number): string =>
  '#' +
  [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('');

/**
 * Finds the lightness-adjusted version of `adjustRgb` that is as close as
 * possible to the original colour while achieving at least `requiredRatio`
 * contrast against `fixedRgb`.
 *
 * Strategy — binary search on HSL lightness L ∈ [0, 1]:
 *   direction = 'darker':  searches L ∈ [0, original_L] for the MAXIMUM L
 *     (least dark, closest to original) at which contrast ≥ required.
 *   direction = 'lighter': searches L ∈ [original_L, 1] for the MINIMUM L
 *     (least light, closest to original) at which contrast ≥ required.
 *
 * Hue (H) and saturation (S) are held constant so the result stays as close
 * to the original brand/design colour as possible.
 *
 * 30 iterations yield a lightness precision of 1/2^30 ≈ 10⁻⁹, well below
 * the 1/255 ≈ 0.004 resolution of 8-bit channels, so the result is
 * effectively exact at 8-bit depth.
 *
 * Returns null if even the extreme value for this direction (pure black at
 * L = 0 or pure white at L = 1 for the given H and S) cannot achieve the
 * required ratio — an edge case that only arises for very low required ratios
 * or highly chromatic near-neutral colours.
 */
const findCompliantColorByLightness = (
  adjustRgb: [number, number, number],
  fixedRgb: [number, number, number],
  requiredRatio: number,
  direction: 'darker' | 'lighter',
): [number, number, number] | null => {
  const fixedLum = relativeLuminance(...fixedRgb);
  const [h, s, origHslL] = rgbToHsl(...adjustRgb);

  // Verify the extreme value in this direction is sufficient at all.
  const extremeHslL = direction === 'darker' ? 0 : 1;
  const extremeRgb = hslToRgb(h, s, extremeHslL);
  if (wcagContrastRatio(fixedLum, relativeLuminance(...extremeRgb)) < requiredRatio) {
    return null;
  }

  let lo = direction === 'darker' ? 0 : origHslL;
  let hi = direction === 'darker' ? origHslL : 1;
  let best = extremeHslL; // guaranteed-passing extreme

  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    const midRgb = hslToRgb(h, s, mid);
    const passes = wcagContrastRatio(fixedLum, relativeLuminance(...midRgb)) >= requiredRatio;

    if (passes) {
      best = mid; // This midpoint works; try to get even closer to the original.
      if (direction === 'darker') lo = mid; // Can we raise L further (less dark)?
      else hi = mid; // Can we lower L further (less light)?
    } else {
      if (direction === 'darker') hi = mid; // Too light; go darker.
      else lo = mid; // Too dark; go lighter.
    }
  }

  return hslToRgb(h, s, best);
};

/**
 * Builds a human-readable recommendation for a single failing contrast pair.
 *
 * WCAG 1.4.3 "Contrast (Minimum)" defines two situations based on font size
 * and weight (1 pt = 1.333 px at 96 dpi):
 *
 *   Situation A — normal text (< 18 pt non-bold  /  < 14 pt bold,
 *                               i.e. < ~24 px    /  < ~18.5 px):
 *     Required contrast ≥ 4.5:1  (G18)
 *
 *   Situation B — large text  (≥ 18 pt non-bold  /  ≥ 14 pt bold,
 *                               i.e. ≥ ~24 px    /  ≥ ~18.5 px):
 *     Required contrast ≥ 3:1    (G145)
 *
 * axe-core applies this rule upstream using:
 *   ptSize      = Math.ceil(fontSize_px × 72) / 96          // px → pt
 *   isSmallFont = (bold && ptSize < boldTextPt)              // default 14 pt
 *              || (!bold && ptSize < largeTextPt)            // default 18 pt
 *   bold        = fontWeight ≥ 700 || fontWeight === 'bold'  // boldValue = 700
 * and stores the result as `expectedContrastRatio: "4.5:1"` (Situation A) or
 * `"3:1"` (Situation B).  The `required` value used here is derived from that
 * field via `parseFloat("4.5:1") → 4.5` or `parseFloat("3:1") → 3`, so the
 * binary search automatically targets the correct threshold for each
 * combination's font size and weight — no re-classification is needed here.
 *
 * WCAG 1.4.3 exceptions (no contrast requirement — filtered by axe-core
 * before the data ever reaches this function):
 *   • Pure decoration (no informational purpose, rearrangeable/substitutable)
 *   • Inactive / disabled user-interface components
 *   • Logotypes and brand names
 *   • Text inside photographs or images with significant other visual content
 *
 * Algorithm for each failing pair:
 *   1. Parse both colours to [R, G, B] (axe-core supplies #rrggbb hex).
 *   2. Convert each colour to HSL.  Search for the nearest compliant
 *      foreground by binary-searching HSL lightness L in both the 'darker'
 *      and 'lighter' directions while keeping H and S constant (preserves
 *      hue/saturation of the original brand colour).
 *   3. Repeat step 2 for the background (holding the foreground fixed).
 *   4. For each colour role, pick whichever direction (darker/lighter)
 *      requires the smaller change in L — i.e. the least visually
 *      disruptive compliant alternative.
 *   5. Report both the adjusted foreground and the adjusted background
 *      (hex + rgb) so developers can choose whichever fits their design
 *      system.  The target ratio is included so the output is unambiguous
 *      when a page contains a mix of normal-text (4.5:1) and large-text
 *      (3:1) failures.
 *
 * Returns null if the colours cannot be parsed or no compliant alternative
 * can be found (extremely rare; only arises when the colour is already at
 * the luminance extreme for its hue/saturation).
 */
const buildContrastRecommendation = (example: ContrastExample): string | null => {
  const fgRgb = parseColor(example.fgColor);
  const bgRgb = parseColor(example.bgColor);
  if (!fgRgb || !bgRgb) return null;

  // parseFloat handles "4.5:1" → 4.5 because it stops at the non-numeric ':'.
  // The value is either 4.5 (Situation A, normal text) or 3 (Situation B,
  // large text), as determined by axe-core from the element's font metrics.
  const CONTRAST_BUFFER = 1.05;
  const required = parseFloat(example.expectedContrastRatio) * CONTRAST_BUFFER;
  if (isNaN(required)) return null;

  // Find the nearest compliant foreground (try both directions, pick closest).
  const fgDarker = findCompliantColorByLightness(fgRgb, bgRgb, required, 'darker');
  const fgLighter = findCompliantColorByLightness(fgRgb, bgRgb, required, 'lighter');
  const [, , origFgHslL] = rgbToHsl(...fgRgb);
  let recFg: [number, number, number] | null = null;
  if (fgDarker && fgLighter) {
    const [, , dL] = rgbToHsl(...fgDarker);
    const [, , lL] = rgbToHsl(...fgLighter);
    recFg = Math.abs(dL - origFgHslL) <= Math.abs(lL - origFgHslL) ? fgDarker : fgLighter;
  } else {
    recFg = fgDarker ?? fgLighter;
  }

  // Find the nearest compliant background (try both directions, pick closest).
  const bgDarker = findCompliantColorByLightness(bgRgb, fgRgb, required, 'darker');
  const bgLighter = findCompliantColorByLightness(bgRgb, fgRgb, required, 'lighter');
  const [, , origBgHslL] = rgbToHsl(...bgRgb);
  let recBg: [number, number, number] | null = null;
  if (bgDarker && bgLighter) {
    const [, , dL] = rgbToHsl(...bgDarker);
    const [, , lL] = rgbToHsl(...bgLighter);
    recBg = Math.abs(dL - origBgHslL) <= Math.abs(lL - origBgHslL) ? bgDarker : bgLighter;
  } else {
    recBg = bgDarker ?? bgLighter;
  }

  if (!recFg && !recBg) return null;

  const parts: string[] = [];
  if (recFg) {
    const [rr, gg, bb] = recFg;
    parts.push(
      formatRuntime(getOobeeAxeTexts(), 'contrastRecFg', { hex: rgbToHex(rr, gg, bb), rgb: `rgb(${rr}, ${gg}, ${bb})` }),
    );
  }
  if (recBg) {
    const [rr, gg, bb] = recBg;
    parts.push(
      formatRuntime(getOobeeAxeTexts(), 'contrastRecBg', { hex: rgbToHex(rr, gg, bb), rgb: `rgb(${rr}, ${gg}, ${bb})` }),
    );
  }

  // Include the target ratio in the string so the message is unambiguous when
  // a single element has a mix of normal-text (4.5:1) and large-text (3:1)
  // failing combinations with different required thresholds.
  return `${parts.join(formatRuntime(getOobeeAxeTexts(), 'contrastOr'))}`;
};

/**
 * Builds the augmented issue description for a single axe-core color-contrast
 * violation node.
 *
 * ─── WCAG rules applied ──────────────────────────────────────────────────────
 *
 * WCAG 1.4.3 "Contrast (Minimum)" distinguishes two situations:
 *
 *   Situation A — normal text (< 18 pt non-bold / < 14 pt bold,
 *                               i.e. < ~24 px   / < ~18.5 px at 96 dpi):
 *     Required contrast ratio ≥ 4.5:1
 *
 *   Situation B — large text  (≥ 18 pt non-bold / ≥ 14 pt bold,
 *                               i.e. ≥ ~24 px   / ≥ ~18.5 px at 96 dpi):
 *     Required contrast ratio ≥ 3:1
 *
 * axe-core classifies each element before this function runs:
 *   ptSize      = Math.ceil(fontSize_px × 72) / 96          // px → pt
 *   isSmallFont = (bold  && ptSize < 14)                     // Situation A bold
 *              || (!bold && ptSize < 18)                     // Situation A normal
 *   bold        = fontWeight ≥ 700 || fontWeight === 'bold'
 * …and stores the result in check.data.expectedContrastRatio as "4.5:1" or "3:1".
 *
 * Exceptions (no contrast requirement — already excluded by axe-core upstream):
 *   • Pure decoration (no informational purpose)
 *   • Inactive / disabled UI components
 *   • Logotypes and brand names
 *   • Text inside photographs with significant other visual content
 *
 * ─── Function flow ───────────────────────────────────────────────────────────
 *
 *  1. Collect checks — flatten node.any, node.all, node.none into one array.
 *     Each entry may carry a ContrastCheckData payload with fgColor, bgColor,
 *     contrastRatio, fontSize, fontWeight, and expectedContrastRatio.
 *
 *  2. Deduplicate — key each combination on
 *     [fgColor, bgColor, fontSize, fontWeight, expectedContrastRatio].
 *     A single DOM node can generate multiple identical checks; the Map ensures
 *     each distinct failing pair is reported once.
 *
 *  3. Build the base message — lists every unique failing combination with its
 *     current contrast ratio and the required ratio, and instructs the developer
 *     to fix all failing text in the component, not just the first element.
 *
 *  4. Build per-combo recommendations (via buildContrastRecommendation) —
 *     for each failing pair, binary-search HSL lightness to find the nearest
 *     compliant foreground (background fixed) and the nearest compliant
 *     background (foreground fixed), both expressed as hex + rgb().  The binary
 *     search targets the combination's own expectedContrastRatio (4.5 or 3),
 *     so large-text recommendations are correctly held to the 3:1 threshold
 *     and normal-text recommendations to 4.5:1.
 *
 *  5. Concatenate — append "Recommendation: …" after the base message so the
 *     existing description is never modified, only extended.
 *
 * Returns null when no check carries usable contrast data (axe-core may omit
 * it for pseudo-element or out-of-viewport cases).
 */
const buildColorContrastMessage = (node: NodeResultWithScreenshot): string | null => {
  const checks = [...(node.any || []), ...(node.all || []), ...(node.none || [])] as Array<{
    data?: ContrastCheckData;
  }>;

  const uniqueCombos = new Map<string, ContrastExample>();

  checks.forEach(check => {
    const data = check.data || {};
    const hasContrastData =
      data.fgColor ||
      data.bgColor ||
      data.contrastRatio !== undefined ||
      data.expectedContrastRatio;

    if (!hasContrastData) return;

    if (!data.fgColor || !data.bgColor) return;

    const fgColor = data.fgColor;
    const bgColor = data.bgColor;
    const contrastRatio = String(data.contrastRatio ?? 'unknown');
    const fontSize = formatContrastFontSize(data.fontSize);
    const fontWeight = data.fontWeight || 'normal';
    const expectedContrastRatio = data.expectedContrastRatio || '4.5:1';

    const key = [fgColor, bgColor, fontSize, fontWeight, expectedContrastRatio].join('|');

    if (!uniqueCombos.has(key)) {
      uniqueCombos.set(key, {
        fgColor,
        bgColor,
        contrastRatio,
        fontSize,
        fontWeight,
        expectedContrastRatio,
      });
    }
  });

  if (!uniqueCombos.size) return null;

  const combos = [...uniqueCombos.values()];

  const texts = getOobeeAxeTexts();
  const examples = combos
    .map(example =>
      formatRuntime(texts, 'contrastExample', {
        fg: example.fgColor,
        bg: example.bgColor,
        fontSize: example.fontSize,
        weight: formatRuntime(texts, example.fontWeight === 'bold' ? 'contrastBold' : 'contrastRegular'),
      }),
    )
    .join(formatRuntime(texts, 'contrastAnd'));

  const targetRatio = combos[0]?.expectedContrastRatio || '4.5:1';
  const currentRatio = combos[0]?.contrastRatio || 'unknown';

  const base = formatRuntime(texts, 'contrastBase', { targetRatio, currentRatio, examples });

  const recommendations = combos
    .map(buildContrastRecommendation)
    .filter((r): r is string => r !== null);

  const recSection =
    recommendations.length > 0
      ? formatRuntime(texts, 'contrastRecommendation', { list: recommendations.join(formatRuntime(texts, 'contrastListSep')) })
      : '';

  const ctx = node.contrastDOMContext;
  if (!ctx) return `${base}${recSection}`;

  const notes: string[] = [];

  if (ctx.hasGradient) {
    notes.push(
      formatRuntime(texts, 'contrastNoteGradient', { value: ctx.backgroundImage }),
    );
  } else if (ctx.ancestorHasGradient) {
    notes.push(
      formatRuntime(texts, 'contrastNoteAncestorGradient'),
    );
  }

  if (ctx.hasBackgroundImage) {
    notes.push(
      formatRuntime(texts, 'contrastNoteBgImage'),
    );
  } else if (ctx.ancestorHasBackgroundImage) {
    notes.push(
      formatRuntime(texts, 'contrastNoteAncestorBgImage'),
    );
  }

  if (ctx.hasReducedOpacity) {
    notes.push(
      formatRuntime(texts, 'contrastNoteOpacity'),
    );
  }

  if (ctx.mixBlendMode) {
    notes.push(
      formatRuntime(texts, 'contrastNoteBlend', { value: ctx.mixBlendMode }),
    );
  }

  if (ctx.backdropFilter) {
    notes.push(formatRuntime(texts, 'contrastNoteBackdrop', { value: ctx.backdropFilter }));
  }

  if (ctx.filter) {
    notes.push(
      formatRuntime(texts, 'contrastNoteFilter', { value: ctx.filter }),
    );
  }

  const ctxSection =
    notes.length > 0
      ? formatRuntime(texts, 'contrastRenderingComplexity', { list: notes.join(formatRuntime(texts, 'contrastListSep')) })
      : '';

  return `${base}${recSection}${ctxSection}`;
};

// Enriches axe violation failureSummaries with additional DOM context gathered via Playwright,
// providing LLMs with the specific details they need to apply correct fixes.
export const enrichViolationMessages = async (results: AxeResults, page: Page): Promise<void> => {
  for (const violation of results.violations) {
    if (violation.id !== 'target-size' && violation.id !== 'valid-lang') continue;

    for (const node of violation.nodes) {
      const resolved = await resolveNodeTarget(page, node.target);
      if (!resolved) continue;
      const { scope, selector: cssSelector } = resolved;

      if (violation.id === 'target-size') {
        // Axe's target-size check records the actual hit-area sub-rect it
        // evaluated (partiallyObscured/largestInnerRect cases can be much
        // smaller than the element's bounding box). Prefer those stored
        // dimensions; re-measuring the element from the DOM reports the full
        // size and misrepresents the violation.
        const axeCheck = (node.any || []).find(c => c.id === 'target-size') as
          | { data?: { width?: number; height?: number } }
          | undefined;
        const axeWidth = axeCheck?.data?.width;
        const axeHeight = axeCheck?.data?.height;

        const ctx = await scope
          .evaluate((sel: string) => {
            try {
              const el = document.querySelector(sel) as HTMLElement | null;
              if (!el) return null;
              const rect = el.getBoundingClientRect();
              const computed = window.getComputedStyle(el);
              return {
                renderedWidth: Math.round(rect.width),
                renderedHeight: Math.round(rect.height),
                boxSizing: computed.boxSizing,
                inlineWidth: el.style.width || null,
                inlineHeight: el.style.height || null,
                tagName: el.tagName.toLowerCase(),
              };
            } catch {
              return null;
            }
          }, cssSelector)
          .catch(() => null);

        const width = axeWidth !== undefined ? axeWidth : ctx?.renderedWidth;
        const height = axeHeight !== undefined ? axeHeight : ctx?.renderedHeight;

        if (width === undefined || height === undefined) continue;

        // Read closestOffset from check data rather than parsing the (possibly
        // localised) failureSummary text.
        const offsetCheck = [...(node.any || []), ...(node.all || []), ...(node.none || [])].find(
          c => c.id === 'target-offset',
        ) as { data?: { closestOffset?: number } } | undefined;
        const spacingMatch = node.failureSummary?.match(/diameter of (\d+)px/);
        const spacing =
          offsetCheck?.data?.closestOffset !== undefined
            ? String(offsetCheck.data.closestOffset)
            : spacingMatch
              ? spacingMatch[1]
              : null;

        const texts = getOobeeAxeTexts();
        const boxSizingLabel = ctx
          ? formatRuntime(texts, 'targetSizeBoxSizing', { value: ctx.boxSizing })
          : '';
        let message = formatRuntime(texts, 'targetSize', {
          width,
          height,
          boxSizing: boxSizingLabel,
        });

        if (spacing) {
          message += formatRuntime(texts, 'targetSizeSpacing', { spacing });
        }

        if (
          ctx &&
          ctx.boxSizing === 'border-box' &&
          (ctx.inlineWidth !== null || ctx.inlineHeight !== null)
        ) {
          message += formatRuntime(texts, 'targetSizeInlineStyle');
        }

        node.failureSummary = message;
      } else if (violation.id === 'valid-lang') {
        const ctx = await scope
          .evaluate((sel: string) => {
            try {
              const el = document.querySelector(sel);
              if (!el) return null;
              return {
                langValue: el.getAttribute('lang') ?? '',
                textSnippet: (el.textContent ?? '').trim().slice(0, 120),
              };
            } catch {
              return null;
            }
          }, cssSelector)
          .catch(() => null);

        if (ctx) {
          const texts = getOobeeAxeTexts();
          let message = formatRuntime(texts, 'validLang', { langValue: ctx.langValue });

          if (ctx.langValue.startsWith('x-')) {
            message += formatRuntime(texts, 'validLangPrivateUse');
          }

          message += formatRuntime(texts, 'validLangHint');

          node.failureSummary = message;
        }
      }
    }
  }
};

// Frame-crossing targets use the same "<frame selector> > html" boundary
// marker as oobee-accessible-label xpaths, so items stay distinct per frame.
const targetToXpath = (target: NodeResult['target']): string | null => {
  if (!Array.isArray(target) || target.length === 0) return null;
  if (!target.every(t => typeof t === 'string')) return null;
  if (target.length === 1) return target[0] as string;
  return target
    .slice(0, -1)
    .map(s => `${s} > html`)
    .concat(target[target.length - 1] as string)
    .join(' ');
};

const AXE_CONFORMANCE_TAG = /^(?:wcag\d+a{0,3}(?:-obsolete)?|best-practice)$/;

const AXE_RULE_ID = /^[a-z0-9-]{1,100}$/i;

export const filterAxeResults = (
  results: AxeResultsWithScreenshot,
  pageTitle: string,
  customFlowDetails?: CustomFlowDetails,
): FilteredResults => {
  const { violations, passes, incomplete, url } = results;

  let totalItems = 0;
  const mustFix: ResultCategory = { totalItems: 0, rules: {} };
  const goodToFix: ResultCategory = { totalItems: 0, rules: {} };
  const passed: ResultCategory = { totalItems: 0, rules: {} };
  const needsReview: ResultCategory = { totalItems: 0, rules: {} };

  const process = (item: ResultWithScreenshot, displayNeedsReview: boolean) => {
    const { id: rule, help: description, helpUrl, tags, nodes } = item;

    if (rule === 'frame-tested') return;

    // Rule ids come back from the page realm and end up in report markup, so drop any odd shapes.
    if (typeof rule !== 'string' || !AXE_RULE_ID.test(rule)) return;

    // Tags come back from the page realm, so only real axe tag shapes are kept.
    const conformance = tags.filter(tag => AXE_CONFORMANCE_TAG.test(tag));

    // handle rare cases where conformance level is not the first element
    const wcagRegex = /^wcag\d+a+$/;

    if (conformance[0] !== 'best-practice' && !wcagRegex.test(conformance[0])) {
      conformance.sort((a, b) => {
        if (wcagRegex.test(a) && !wcagRegex.test(b)) {
          return -1;
        }
        if (!wcagRegex.test(a) && wcagRegex.test(b)) {
          return 1;
        }
        return 0;
      });
    }

    const addTo = (category: ResultCategory, node: NodeResultWithScreenshot) => {
      const { html, failureSummary, target, impact: axeImpact, parentHtml } = node;
      // The axe result comes from the scanned page's realm, so screenshotPath may
      // be page-controlled. Accept only the generated element-screenshot name
      // (01a25ace-asgard-0004).
      const screenshotPath =
        typeof node.screenshotPath === 'string' &&
        /^elemScreenshots\/html\/[a-f0-9]{64}\.jpeg$/.test(node.screenshotPath)
          ? node.screenshotPath
          : undefined;
      if (!Object.prototype.hasOwnProperty.call(category.rules, rule)) {
        category.rules[rule] = {
          description,
          axeImpact,
          helpUrl,
          conformance,
          totalItems: 0,
          items: [],
        };
      }
      const defaultMessage = displayNeedsReview
        ? failureSummary.slice(failureSummary.indexOf('\n') + 1).trim()
        : failureSummary;
      const message =
        rule === 'color-contrast' || rule === 'color-contrast-enhanced'
          ? buildColorContrastMessage(node) || defaultMessage
          : defaultMessage;

      let finalHtml = html;
      if (html.includes('</script>')) {
        finalHtml = html.replaceAll('</script>', '&lt;/script>');
      }
      finalHtml = truncateHtml(finalHtml);

      let finalParentHtml: string | undefined;
      if (typeof parentHtml === 'string' && parentHtml.length > 0) {
        const sanitised = parentHtml.includes('</script>')
          ? parentHtml.replaceAll('</script>', '&lt;/script>')
          : parentHtml;
        finalParentHtml = truncateHtml(sanitised, parentHtmlMaxBytes);
      }

      const xpath = targetToXpath(target);

      // add in screenshot path
      category.rules[rule].items.push({
        html: finalHtml,
        message,
        screenshotPath,
        xpath: xpath || undefined,
        displayNeedsReview: displayNeedsReview || undefined,
        ...(finalParentHtml ? { parentHtml: finalParentHtml } : {}),
      });
      category.rules[rule].totalItems += 1;
      category.totalItems += 1;
      totalItems += 1;
    };

    nodes.forEach(node => {
      const hasWcagA = conformance.some(tag => /^wcag\d*a$/.test(tag));
      const hasWcagAA = conformance.some(tag => /^wcag\d*aa$/.test(tag));
      // const hasWcagAAA = conformance.some(tag => /^wcag\d*aaa$/.test(tag));

      if (displayNeedsReview) {
        addTo(needsReview, node);
      } else if (hasWcagA || hasWcagAA) {
        addTo(mustFix, node);
      } else {
        addTo(goodToFix, node);
      }
    });
  };

  violations.forEach(item => process(item, false));
  incomplete.forEach(item => process(item, true));

  passes.forEach((item: Result) => {
    const { id: rule, help: description, impact: axeImpact, helpUrl, tags, nodes } = item;

    if (rule === 'frame-tested') return;
    if (typeof rule !== 'string' || !AXE_RULE_ID.test(rule)) return;

    // Tags come back from the page realm, so only real axe tag shapes are kept.
    const conformance = tags.filter(tag => AXE_CONFORMANCE_TAG.test(tag));

    nodes.forEach(node => {
      const { html, target } = node;
      if (!Object.prototype.hasOwnProperty.call(passed.rules, rule)) {
        passed.rules[rule] = {
          description,
          axeImpact,
          helpUrl,
          conformance,
          totalItems: 0,
          items: [],
        };
      }

      const finalHtml = truncateHtml(html);
      const xpath = targetToXpath(target);
      passed.rules[rule].items.push({ html: finalHtml, screenshotPath: '', message: '', xpath: xpath || '' });

      passed.totalItems += 1;
      passed.rules[rule].totalItems += 1;
      totalItems += 1;
    });
  });

  return {
    url,
    pageTitle: customFlowDetails ? `${customFlowDetails.pageIndex}: ${pageTitle}` : pageTitle,
    pageIndex: customFlowDetails ? customFlowDetails.pageIndex : undefined,
    metadata: customFlowDetails?.metadata
      ? `${customFlowDetails.pageIndex}: ${customFlowDetails.metadata}`
      : undefined,
    pageImagePath: customFlowDetails ? customFlowDetails.pageImagePath : undefined,
    totalItems,
    mustFix,
    goodToFix,
    needsReview,
    passed,
  };
};

// Some pages replace native constructors (Set, Map, WeakMap, ...) with
// incomplete polyfills. axe-core and even Playwright's own return-value
// serialization use these natives internally and blow up with unhelpful
// errors like `r.has is not a function` or `i.forEach is not a function`.
// Restore pristine constructors by stealing them from a fresh same-origin
// iframe (whose Realm the page hasn't touched) before doing any evaluation.
const restoreNativeRealm = () => {
  // Probe first — only pay the iframe cost when the page has actually
  // clobbered a native collection constructor. On clean pages this is a
  // no-op that saves ~10ms per scan.
  try {
    const s = new Set();
    const m = new Map();
    const ws = new WeakSet();
    const wm = new WeakMap();
    if (
      typeof s.has === 'function' &&
      typeof s.add === 'function' &&
      typeof m.has === 'function' &&
      typeof m.get === 'function' &&
      typeof ws.has === 'function' &&
      typeof wm.has === 'function'
    ) {
      return;
    }
  } catch {
    // fall through to restore
  }
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('data-oobee-realm-restore', '1');
  document.documentElement.appendChild(iframe);
  const w = iframe.contentWindow as unknown as Record<string, unknown>;
  if (!w) return;
  for (const name of [
    'Set', 'Map', 'WeakSet', 'WeakMap',
    'Array', 'Object', 'Promise', 'Symbol',
    'Number', 'String', 'Boolean', 'RegExp', 'Date',
    'JSON', 'Math',
  ]) {
    try {
      (window as unknown as Record<string, unknown>)[name] = w[name];
    } catch {}
  }
  // Intentionally leave the iframe in the DOM — removing it invalidates
  // its Realm and the constructors we just copied become dead references.
};

const FRAME_PREP_TIMEOUT_MS = 5000;
// How long axe waits for a scanned child frame to return results (axe's own
// default is 60s). On timeout the scan falls back to the top document only.
const AXE_FRAME_WAIT_MS = 15000;

let axeSourceCache: string | null = null;
const getAxeSource = (): string => {
  if (axeSourceCache === null) axeSourceCache = fs.readFileSync(axeScript, 'utf8');
  return axeSourceCache;
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise.finally(() => clearTimeout(timer)), timeout]);
};

const isHttpOrigin = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
};

// axe.run in the top frame only collects results from child frames that have
// axe loaded, so inject and configure it in every frame that shares the top
// page's origin (axe's default allowedOrigins ignores the rest anyway).
// Returns the deepest frame nesting level that was prepared, 0 if none.
const prepareSameOriginFrames = async (
  page: Page,
  { enableWcagAaa, disableOobee }: { enableWcagAaa: boolean; disableOobee: boolean },
): Promise<number> => {
  const topOrigin = isHttpOrigin(page.url());
  if (!topOrigin) return 0;

  const mainFrame = page.mainFrame();
  const targets: { frame: Frame; depth: number }[] = [];
  for (const frame of page.frames()) {
    if (frame === mainFrame || frame.isDetached()) continue;
    let depth = 0;
    let sameOriginChain = true;
    for (let f: Frame | null = frame; f && f !== mainFrame; f = f.parentFrame()) {
      depth += 1;
      if (isHttpOrigin(f.url()) !== topOrigin) {
        sameOriginChain = false;
        break;
      }
    }
    if (sameOriginChain) targets.push({ frame, depth });
  }
  if (targets.length === 0) return 0;

  const axeSource = getAxeSource();
  const depths = await Promise.all(
    targets.map(async ({ frame, depth }) => {
      try {
        await withTimeout(
          (async () => {
            await frame.evaluate(restoreNativeRealm).catch(() => {});
            await frame.evaluate(axeSource);
            await frame.evaluate(
              ({ evaluateAltTextFunctionString, getAxeConfigurationFunctionString, aaa, noOobee }) => {
                eval(evaluateAltTextFunctionString);
                eval(getAxeConfigurationFunctionString);
                // oobee-accessible-label is computed once from the top
                // document (it already walks same-origin frames), so frames
                // must not report it a second time.
                const config = getAxeConfiguration({
                  enableWcagAaa: aaa,
                  gradingReadabilityFlag: '',
                  disableOobee: noOobee,
                });
                config.checks = config.checks.filter(c => c.id !== 'oobee-accessible-label');
                config.rules = config.rules.filter(r => r.id !== 'oobee-accessible-label');
                axe.configure(config);
              },
              {
                evaluateAltTextFunctionString: evaluateAltText.toString(),
                getAxeConfigurationFunctionString: getAxeConfiguration.toString(),
                aaa: enableWcagAaa,
                noOobee: disableOobee,
              },
            );
          })(),
          FRAME_PREP_TIMEOUT_MS,
        );
        return depth;
      } catch (e) {
        silentLogger.info(
          `runAxeScript: skipping frame ${frame.url()}: ${(e as Error)?.message ?? e}`,
        );
        return 0;
      }
    }),
  );
  return Math.max(0, ...depths);
};

export const runAxeScript = async ({
  includeScreenshots,
  page,
  randomToken,
  customFlowDetails = null,
  selectors = [],
  ruleset = [],
}: {
  includeScreenshots: boolean;
  page: Page;
  randomToken: string;
  customFlowDetails?: CustomFlowDetails;
  selectors?: string[];
  ruleset?: RuleFlags[];
}) => {
  const browserContext: BrowserContext = page.context();
  const requestUrl = page.url();

  try {
    await page.evaluate(restoreNativeRealm);
  } catch {
    // Page may not be ready or the eval itself may fail on hostile pages;
    // best effort — continue with axe injection regardless.
  }

  let pageTitle: string | null = null;
  try {
    pageTitle = await page.evaluate(() => document.title);
  } catch {
    // Page may already be in a bad state; title will remain null
  }

  // The 1000ms DOM-quiet window below is wall-clock based, so on a starved
  // renderer (CPU contention) it can elapse while hydration JS is still queued.
  // Gate on main-thread idle first. Crawler paths already did this in
  // waitForPageLoaded, so it resolves within a few idle callbacks there; the
  // custom-flow path (runAxeScan) has no prior gate and relies on this one.
  // Bounded separately so perpetually busy pages don't pay the full idle
  // budget a second time.
  const preScanIdle = await waitForMainThreadIdle(
    page,
    Math.min(Number(process.env.OOBEE_IDLE_TIMEOUT_MS) || 10000, 5000),
  );
  if (!preScanIdle.reason.startsWith('main thread idle')) {
    silentLogger.info(
      `runAxeScript: main thread not idle before scan (${preScanIdle.reason}, ${preScanIdle.waitedMs}ms)`,
    );
  }

  try {
    // Checking for DOM mutations before proceeding to scan
    await page.evaluate(() => {
      return new Promise(resolve => {
        let timeout: NodeJS.Timeout;
        let mutationCount = 0;
        const MAX_MUTATIONS = 500;
        const MAX_SAME_MUTATION_LIMIT = 10;
        const mutationHash: Record<string, number> = {};

        const observer = new MutationObserver(mutationsList => {
          clearTimeout(timeout);

          mutationCount += 1;

          if (mutationCount > MAX_MUTATIONS) {
            observer.disconnect();
            resolve('Too many mutations detected');
          }

          // To handle scenario where DOM elements are constantly changing and unable to exit
          mutationsList.forEach(mutation => {
            let mutationKey: string;

            if (mutation.target instanceof Element) {
              Array.from(mutation.target.attributes).forEach(attr => {
                mutationKey = `${mutation.target.nodeName}-${attr.name}`;

                if (mutationKey) {
                  if (!mutationHash[mutationKey]) {
                    mutationHash[mutationKey] = 1;
                  } else {
                    mutationHash[mutationKey] += 1;
                  }

                  if (mutationHash[mutationKey] >= MAX_SAME_MUTATION_LIMIT) {
                    observer.disconnect();
                    resolve(`Repeated mutation detected for ${mutationKey}`);
                  }
                }
              });
            }
          });

          timeout = setTimeout(() => {
            observer.disconnect();
            resolve('DOM stabilized after mutations.');
          }, 1000);
        });

        timeout = setTimeout(() => {
          observer.disconnect();
          resolve('No mutations detected, exit from idle state');
        }, 1000);

        observer.observe(document, { childList: true, subtree: true, attributes: true });
      });
    });
  } catch (e) {
    // do nothing, just continue
  }

  // Omit logging of browser console errors to reduce unnecessary verbosity
  /*
  page.on('console', msg => {
    const type = msg.type();
    if (type === 'error') {
      consoleLogger.error(msg.text());
    } else {
      consoleLogger.info(msg.text());
    }
  });
  */

  const disableOobee = ruleset.includes(RuleFlags.DISABLE_OOBEE);
  const enableWcagAaa = ruleset.includes(RuleFlags.ENABLE_WCAG_AAA);

  const gradingReadabilityFlag = await extractAndGradeText(page); // Ensure flag is obtained before proceeding

  try {
    await playwrightUtils.injectFile(page, axeScript);
  } catch (e) {
    if (isTransientPageTeardown(e)) {
      consoleLogger.info(
        `axe injection aborted (page/browser closed) for ${requestUrl}; letting Crawlee retry: ${(e as Error)?.message ?? e}`,
      );
      throw e;
    }
    consoleLogger.error(`axe injection failed for ${requestUrl}: ${(e as Error)?.message ?? e}`);
    return {
      url: requestUrl,
      pageTitle: pageTitle ?? requestUrl,
      totalItems: 0,
      mustFix: { totalItems: 0, rules: {} },
      goodToFix: { totalItems: 0, rules: {} },
      needsReview: { totalItems: 0, rules: {} },
      passed: { totalItems: 0, rules: {} },
      axeScanFailed: true,
    };
  }

  // axe applies string include selectors inside every frame, which would widen
  // a scoped scan beyond the elements the caller asked for.
  const preparedFrameDepth =
    selectors.length > 0 ? 0 : await prepareSameOriginFrames(page, { enableWcagAaa, disableOobee });

  let results;
  try {
    results = await page.evaluate(
    async ({
      selectors,
      saflyIconSelector,
      disableOobee,
      enableWcagAaa,
      gradingReadabilityFlag,
      axeRecheckHydrationMs,
      axeRecheckIdleTimeoutMs,
      parentHtmlDepth,
      preparedFrameDepth,
      axeFrameWaitMs,
      waitForMainThreadIdleInPageFunctionString,
      evaluateAltTextFunctionString,
      escapeCssSelectorFunctionString,
      framesCheckFunctionString,
      findElementByCssSelectorFunctionString,
      getAxeConfigurationFunctionString,
      flagUnlabelledClickableElementsFunctionString,
      xPathToCssFunctionString,
      axeLocale,
      oobeeTexts,
    }) => {
      try {
        // Load functions into the browser context
        eval(evaluateAltTextFunctionString);
        eval(escapeCssSelectorFunctionString);
        eval(framesCheckFunctionString);
        eval(findElementByCssSelectorFunctionString);
        eval(flagUnlabelledClickableElementsFunctionString);
        eval(xPathToCssFunctionString);
        eval(getAxeConfigurationFunctionString);
        eval(waitForMainThreadIdleInPageFunctionString);
        // remove so that axe does not scan
        document.querySelector(saflyIconSelector)?.remove();

        // Walk up N ancestors from `selector`'s element and return that
        // ancestor's outerHTML for LLM sibling-context. Returns undefined when
        // the feature is disabled (depth <= 0), when the selector doesn't
        // resolve, or when the walk lands on <html> / past root.
        const computeParentHtml = (selector: string, depth: number): string | undefined => {
          if (!selector || !Number.isFinite(depth) || depth <= 0) return undefined;
          let el: Element | null;
          try { el = document.querySelector(selector); } catch { return undefined; }
          if (!el) return undefined;
          let ancestor: Element = el;
          for (let i = 0; i < depth; i++) {
            const p = ancestor.parentElement;
            if (!p || p.tagName === 'HTML') return undefined;
            ancestor = p;
          }
          return ancestor.outerHTML;
        };

        const oobeeAccessibleLabelFlaggedXpaths = disableOobee
          ? []
          : (await flagUnlabelledClickableElements()).map(item => item.xpath);
        const oobeeAccessibleLabelFlaggedCssSelectors = oobeeAccessibleLabelFlaggedXpaths
          .map(xpath => {
            try {
              const cssSelector = xPathToCss(xpath);
              return cssSelector;
            } catch (e) {
              console.error('Error converting XPath to CSS: ', xpath, e);
              return '';
            }
          })
          .filter(item => item !== '');

        const axeConfig = getAxeConfiguration({
          enableWcagAaa,
          gradingReadabilityFlag,
          disableOobee,
          locale: axeLocale,
          oobeeTexts,
        });

        axe.configure(axeConfig);

        // removed needsReview condition
        const defaultResultTypes: resultGroups[] = ['violations', 'passes', 'incomplete'];

        // Exclude the realm-restore iframe (see runAxeScript preamble) so it
        // doesn't inflate the "passed" tally with rules like aria-hidden-focus.
        const axeContext: any = { exclude: [['[data-oobee-realm-restore]']] };
        // Child frames prepared with axe get their own realm-restore iframe.
        for (let depth = 1; depth <= preparedFrameDepth; depth++) {
          axeContext.exclude.push([
            ...Array(depth).fill('iframe, frame'),
            '[data-oobee-realm-restore]',
          ]);
        }
        if (Array.isArray(selectors) && selectors.length > 0) {
          axeContext.include = selectors;
        }

        const runOptions: axe.RunOptions = { resultTypes: defaultResultTypes };
        if (preparedFrameDepth > 0) runOptions.frameWaitTime = axeFrameWaitMs;
        return Promise.resolve()
          .then(() => axe.run(axeContext, runOptions))
          .catch(e => {
            // A hostile or broken child frame (e.g. overridden postMessage)
            // can make frame messaging throw; still scan the top document.
            if (!document.querySelector('iframe, frame')) throw e;
            console.error('axe.run failed with frames, retrying without frames', e);
            return axe.run(axeContext, { ...runOptions, iframes: false });
          })
          .then(async results => {
            // ==== Re-verify select violations against the live DOM ====
            //
            // Some rules produce false positives when axe evaluates an
            // element whose state hasn't finished settling (mid-hydration
            // reflow, late aria-attribute injection, CSS-variable theme
            // swap). For those rules we wait once, then re-check only the
            // flagged rules and drop findings whose failure condition no
            // longer holds. All logic below runs in the browser context.

            // ---- Shared helpers -----------------------------------------

            // Extract axe's per-node selector (first entry of node.target).
            // Nodes inside child frames (multi-part targets) resolve to
            // nothing here, so they are kept as-is rather than re-verified.
            const getSelector = (n: NodeResult): string | null => {
              if (!n.target || n.target.length !== 1) return null;
              const s = n.target[0];
              return typeof s === 'string' ? s : null;
            };

            // Extract check data (e.g. { minSize, messageKey }) for a given
            // check id from an axe node result.
            const getCheckData = <T>(n: NodeResult, checkId: string): T | null => {
              const c = (n.any || []).find(x => x.id === checkId) as
                | { data?: T }
                | undefined;
              return c && c.data != null ? c.data : null;
            };

            // Filter a violation's nodes with a keep predicate. If nodes
            // empty out, remove the violation entirely.
            const pruneViolation = (
              ruleId: string,
              keep: (n: NodeResult) => boolean,
            ): void => {
              const v = results.violations.find(x => x.id === ruleId);
              if (!v) return;
              v.nodes = v.nodes.filter(keep);
              if (v.nodes.length === 0) {
                results.violations = results.violations.filter(
                  x => x.id !== ruleId,
                );
              }
            };

            // Resolve a selector to an Element, suppressing invalid-selector
            // exceptions (axe can emit selectors the browser refuses).
            const resolveElement = (sel: string): Element | null => {
              try {
                return document.querySelector(sel);
              } catch {
                return null;
              }
            };

            const collectLiveNodeElements = (nodes: NodeResult[]) => {
              const nodeElements = new Map<NodeResult, Element>();
              const disappearedNodes = new Set<NodeResult>();

              for (const node of nodes) {
                const sel = getSelector(node);
                if (!sel) continue;

                const el = resolveElement(sel);
                if (el && el.isConnected) {
                  nodeElements.set(node, el);
                } else {
                  disappearedNodes.add(node);
                }
              }

              return { nodeElements, disappearedNodes };
            };

            const rerunAxeRuleOnElements = async (
              ruleId: string,
              elements: Element[],
            ): Promise<WeakSet<Element>> => {
              const stillFailing = new WeakSet<Element>();
              if (elements.length === 0) return stillFailing;

              const reRun = await axe.run(elements, {
                runOnly: [ruleId],
                resultTypes: ['violations'],
                iframes: false,
              });

              for (const v of reRun.violations || []) {
                if (v.id !== ruleId) continue;

                for (const n of v.nodes) {
                  const s = getSelector(n as NodeResult);
                  if (!s) continue;

                  const el = resolveElement(s);
                  if (el) stillFailing.add(el);
                }
              }

              return stillFailing;
            };

            const recheckAxeRuleViolation = async (
              ruleId: string,
              removeDisappearedNodes = false,
            ): Promise<void> => {
              const violation = results.violations.find(v => v.id === ruleId);
              if (!violation || violation.nodes.length === 0) return;

              try {
                const { nodeElements, disappearedNodes } = collectLiveNodeElements(
                  violation.nodes,
                );
                if (nodeElements.size === 0 && disappearedNodes.size === 0) return;

                const uniqueElements = Array.from(new Set(nodeElements.values()));
                const stillFailing = await rerunAxeRuleOnElements(ruleId, uniqueElements);

                violation.nodes = violation.nodes.filter(node => {
                  if (removeDisappearedNodes && disappearedNodes.has(node)) return false;

                  const el = nodeElements.get(node);
                  return el ? stillFailing.has(el) : true;
                });

                if (violation.nodes.length === 0) {
                  results.violations = results.violations.filter(v => v.id !== ruleId);
                }
              } catch {
                // Re-run failed; keep original findings to be safe.
              }
            };

            const RECHECKABLE_RULE_IDS = new Set([
              'aria-valid-attr-value',
              'target-size',
              'aria-hidden-focus',
              'color-contrast',
              'color-contrast-enhanced',
            ]);
            const hasRecheckableViolation = results.violations.some(
              v => RECHECKABLE_RULE_IDS.has(v.id) && v.nodes.some(n => getSelector(n) !== null),
            );

            if (hasRecheckableViolation) {
              // Short fixed delay for network-driven late updates, then wait
              // for the main thread to go idle so CPU-starved hydration has
              // actually run before we re-verify (a fixed sleep alone can
              // elapse on a starved renderer with the hydration still queued).
              if (axeRecheckHydrationMs > 0) {
                await new Promise(resolve => setTimeout(resolve, axeRecheckHydrationMs));
              }
              if (axeRecheckIdleTimeoutMs > 0) {
                await waitForMainThreadIdleInPage({
                  requiredIdle: 3,
                  timeoutMs: axeRecheckIdleTimeoutMs,
                });
              }

              // ---- aria-valid-attr-value --------------------------------
              // Some sites hydrate ARIA IDREFs after the initial DOM is parsed.
              // Example: a tab may briefly have aria-controls="panelJump" before
              // client JS replaces it with a generated panel id.
              await recheckAxeRuleViolation('aria-valid-attr-value', true);

              // ---- target-size ------------------------------------------
              // Drop size-driven findings if the element now meets minSize.
              const DEFAULT_TARGET_MIN_SIZE = 24;
              const TARGET_SIZE_RECHECK_KEYS = new Set([
                'contentOverflow',
                'notCloseEnoughToEdge',
                'tooManyRects',
              ]);
              pruneViolation('target-size', node => {
                const sel = getSelector(node);
                if (!sel) return true;
                const data = getCheckData<{ minSize?: number; messageKey?: string }>(
                  node,
                  'target-size',
                );
                if (!data) return true;
                if (data.messageKey && !TARGET_SIZE_RECHECK_KEYS.has(data.messageKey)) {
                  return true;
                }
                const minSize =
                  typeof data.minSize === 'number' ? data.minSize : DEFAULT_TARGET_MIN_SIZE;
                const el = resolveElement(sel);
                if (!el) return true;
                const rect = el.getBoundingClientRect();
                return !(rect.width >= minSize && rect.height >= minSize);
              });

              // ---- aria-hidden-focus ------------------------------------
              // Handle JS that removes focusable descendants from tab order
              // after aria-hidden is applied.
              const FOCUSABLE_SELECTOR =
                'a[href], area[href], button:not([disabled]), ' +
                'input:not([disabled]):not([type="hidden"]), ' +
                'select:not([disabled]), textarea:not([disabled]), [tabindex]';
              pruneViolation('aria-hidden-focus', node => {
                const sel = getSelector(node);
                if (!sel) return true;
                const el = resolveElement(sel);
                if (!el) return true;
                const focusables = el.querySelectorAll(FOCUSABLE_SELECTOR);
                if (focusables.length === 0) return false;
                return Array.from(focusables).some(child => {
                  const tabindex = child.getAttribute('tabindex');
                  if (tabindex === null) return true;
                  const parsed = parseInt(tabindex, 10);
                  return Number.isNaN(parsed) || parsed >= 0;
                });
              });

              // ---- contrast rules ---------------------------------------
              // Use axe's own logic for contrast composition after CSS/font
              // settling, scoped to the elements axe originally flagged.
              await recheckAxeRuleViolation('color-contrast');
              await recheckAxeRuleViolation('color-contrast-enhanced');
            }

            // Attach parentHtml to axe's violations + incomplete nodes when
            // parentHtmlDepth > 0 (opt-in via env / init param). Skipped
            // entirely when disabled — no DOM queries in the default path.
            if (parentHtmlDepth > 0) {
              const attachParentHtml = (rules: any[]) => {
                for (const rule of rules || []) {
                  for (const node of rule.nodes || []) {
                    if (!node.target || node.target.length !== 1) continue;
                    const sel = node.target[0];
                    if (typeof sel !== 'string') continue;
                    const ph = computeParentHtml(sel, parentHtmlDepth);
                    if (ph) (node as any).parentHtml = ph;
                  }
                }
              };
              attachParentHtml(results.violations);
              attachParentHtml(results.incomplete);
            }

            if (disableOobee) {
              return results;
            }
            // handle css id selectors that start with a digit
            const escapedCssSelectors =
              oobeeAccessibleLabelFlaggedCssSelectors.map(escapeCssSelector);

            // Add oobee violations to Axe's report
            const oobeeAccessibleLabelViolations = {
              id: 'oobee-accessible-label',
              impact: 'serious' as ImpactValue,
              tags: ['wcag2a', 'wcag211', 'wcag412'],
              description: oobeeTexts.runtime.accessibleLabelDescription,
              help: oobeeTexts.runtime.accessibleLabelHelpViolation,
              helpUrl: 'https://www.deque.com/blog/accessible-aria-buttons',
              nodes: escapedCssSelectors
                .map((cssSelector: string): NodeResult => {
                  const node: NodeResult = {
                    html: findElementByCssSelector(cssSelector),
                    target: [cssSelector],
                    impact: 'serious' as ImpactValue,
                    failureSummary: oobeeTexts.runtime.accessibleLabelFailure,
                    any: [
                      {
                        id: 'oobee-accessible-label',
                        data: null,
                        relatedNodes: [],
                        impact: 'serious',
                        message: oobeeTexts.runtime.accessibleLabelMessage,
                      },
                    ],
                    all: [],
                    none: [],
                  };
                  if (parentHtmlDepth > 0) {
                    const ph = computeParentHtml(cssSelector, parentHtmlDepth);
                    if (ph) (node as any).parentHtml = ph;
                  }
                  return node;
                })
                .filter(item => item.html),
            };

            results.violations = [...results.violations, oobeeAccessibleLabelViolations];
            return results;
          })
          .catch(e => {
            console.error('Error at axe.run', e);
            throw e;
          });
      } catch (e) {
        console.error(e);
        throw e;
      }
    },
    {
      selectors,
      saflyIconSelector,
      disableOobee,
      enableWcagAaa,
      gradingReadabilityFlag,
      axeRecheckHydrationMs,
      axeRecheckIdleTimeoutMs,
      parentHtmlDepth: parentHtmlDepth,
      preparedFrameDepth,
      axeFrameWaitMs: AXE_FRAME_WAIT_MS,
      waitForMainThreadIdleInPageFunctionString: waitForMainThreadIdleInPage.toString(),
      evaluateAltTextFunctionString: evaluateAltText.toString(),
      escapeCssSelectorFunctionString: escapeCssSelector.toString(),
      framesCheckFunctionString: framesCheck.toString(),
      findElementByCssSelectorFunctionString: findElementByCssSelector.toString(),
      getAxeConfigurationFunctionString: getAxeConfiguration.toString(),
      flagUnlabelledClickableElementsFunctionString: flagUnlabelledClickableElements.toString(),
      xPathToCssFunctionString: xPathToCss.toString(),
      axeLocale: getAxeLocale(),
      oobeeTexts: getOobeeAxeTexts(),
    },
  );
  } catch (e) {
    if (isTransientPageTeardown(e)) {
      consoleLogger.info(
        `axe.run aborted (page/browser closed) for ${requestUrl}; letting Crawlee retry: ${(e as Error)?.message ?? e}`,
      );
      throw e;
    }
    consoleLogger.error(`axe.run failed for ${requestUrl}: ${(e as Error)?.message ?? e}`);
    return {
      url: requestUrl,
      pageTitle: pageTitle ?? requestUrl,
      totalItems: 0,
      mustFix: { totalItems: 0, rules: {} },
      goodToFix: { totalItems: 0, rules: {} },
      needsReview: { totalItems: 0, rules: {} },
      passed: { totalItems: 0, rules: {} },
      axeScanFailed: true,
    };
  }

  await enrichViolationMessages(results, page);
  await enrichColorContrastDOMContext(results.violations, page);

  if (includeScreenshots) {
    results.violations = await takeScreenshotForHTMLElements(results.violations, page, randomToken);
    results.incomplete = await takeScreenshotForHTMLElements(results.incomplete, page, randomToken);
  }

  return filterAxeResults(results, pageTitle, customFlowDetails);
};

// @crawlee/memory-storage@3.18 rejects absolute paths as storage names, so callers
// must pass relative names. The actual storage location is conveyed via the
// CRAWLEE_STORAGE_DIR env var (set to getStoragePath(randomToken) at scan entry).
export const createCrawleeSubFolders = async (
  _randomToken: string,
  requestQueueName: string = 'crawlee_rq',
  existingRequestQueue?: RequestQueue,
): Promise<{ dataset: Dataset; requestQueue: RequestQueue }> => {
  const dataset = await Dataset.open('crawlee');
  const requestQueue = existingRequestQueue ?? await RequestQueue.open(requestQueueName);
  return { dataset, requestQueue };
};

export const preNavigationHooks = (extraHTTPHeaders: Record<string, string>) => {
  // Crawlee applies request.headers with page.setExtraHTTPHeaders, i.e. to
  // every request the page makes: third-party sub-resources and redirect hops
  // included. Authorization therefore never goes through here; callers attach
  // it per request with addAuthRouteHandler (exact entry origin).
  const pageHeaders = Object.fromEntries(
    Object.entries(extraHTTPHeaders || {}).filter(([k]) => k.toLowerCase() !== 'authorization'),
  );
  return [
    async (crawlingContext: CrawlingContext, gotoOptions: PlaywrightGotoOptions) => {
      if (Object.keys(pageHeaders).length > 0) {
        crawlingContext.request.headers = pageHeaders;
      }
      // Use domcontentloaded — fires as soon as the DOM is parsed, before
      // images/stylesheets/network requests settle. This avoids indefinite
      // hangs on sites with WebSockets, analytics polling, or infinite-scroll
      // beacons that never reach networkidle. Further page stability is
      // handled by waitForPageLoaded() in each crawler's requestHandler and
      // by the DOM mutation observer in postNavigationHooks.
      if (gotoOptions) {
        gotoOptions.waitUntil = 'domcontentloaded';
        gotoOptions.timeout = 30000;
      }
    },
  ];
};

/**
 * Splits extraHTTPHeaders into auth and non-auth parts.
 * Auth headers (Authorization) must only be sent to same-origin requests to avoid CORS preflight failures.
 * Non-auth headers are safe to set globally on the browser context.
 *
 * Basic credentials are bound to the http(s) `entryUrl`'s origin via
 * Playwright's httpCredentials.origin option so the browser will refuse to
 * auto-attach them on redirects to a different origin; without one they are null.
 */
export const splitAuthHeaders = (
  extraHTTPHeaders?: Record<string, string>,
  entryUrl?: string,
) => {
  // Header names are case-insensitive; `-m "authorization Bearer x"` must not
  // fall into nonAuthHeaders and get sent site-wide.
  let Authorization: string | undefined;
  const nonAuthHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(extraHTTPHeaders || {})) {
    if (k.toLowerCase() === 'authorization') {
      if (Authorization === undefined || k === 'Authorization') Authorization = v;
    } else {
      nonAuthHeaders[k] = v;
    }
  }
  // Basic credentials without an http(s) origin (no entry URL, a local file
  // path, file:) would be answered to any host's 401 challenge, so drop them.
  const credentialOrigin = entryUrl ? isHttpOrigin(entryUrl) : null;
  return {
    authHeader: Authorization || null,
    nonAuthHeaders: Object.keys(nonAuthHeaders).length > 0 ? nonAuthHeaders : null,
    httpCredentials: (() => {
      if (!Authorization?.startsWith('Basic ')) return null;
      const decoded = Buffer.from(Authorization.slice(6), 'base64').toString();
      const colonIdx = decoded.indexOf(':');
      if (colonIdx <= 0 || !credentialOrigin) return null;
      return {
        username: decoded.slice(0, colonIdx),
        password: decoded.slice(colonIdx + 1),
        origin: credentialOrigin,
      };
    })(),
  };
};

// asgard-0007/0008 (2026-10-09 scan): operator headers other than
// Authorization (Cookie, X-Api-Key, WAF tokens, ...) used to be set as
// context-wide extraHTTPHeaders, so every cross-origin subresource and
// redirect target received them. They are now attached per request, only
// when the request is inside the entry URL's scope:
//  - default 'site': same registrable domain (keeps static./cdn./api. working);
//  - OOBEE_SCOPE_HEADERS_TO_ORIGIN=1: exact origin only;
//  - OOBEE_UNSCOPED_OPERATOR_HEADERS=1: legacy send-everywhere behaviour.
// Same policy crawlSitemap already applies.
export type OperatorHeaderScope = 'all' | 'origin' | 'site';

export const getOperatorHeaderScope = (): OperatorHeaderScope => {
  const on = (v?: string) => /^(1|true|yes)$/i.test(v ?? '');
  if (on(process.env.OOBEE_UNSCOPED_OPERATOR_HEADERS)) return 'all';
  if (on(process.env.OOBEE_SCOPE_HEADERS_TO_ORIGIN)) return 'origin';
  return 'site';
};

export const makeHeaderScopeMatcher = (
  entryUrl: string,
  scope: OperatorHeaderScope = getOperatorHeaderScope(),
): ((target: string) => boolean) => {
  if (scope === 'all') return () => true;
  let entry: { origin: string; protocol: string; site: string } | null = null;
  try {
    const u = new URL(entryUrl);
    entry = {
      origin: u.origin,
      protocol: u.protocol,
      site: getDomain(u.hostname, { allowPrivateDomains: true }) || u.hostname,
    };
  } catch {
    entry = null;
  }
  return (target: string) => {
    if (!entry) return false;
    try {
      const u = new URL(target);
      if (scope === 'origin') return u.origin === entry.origin;
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      // An https scan must never send operator headers over cleartext http.
      if (entry.protocol === 'https:' && u.protocol !== 'https:') return false;
      return (getDomain(u.hostname, { allowPrivateDomains: true }) || u.hostname) === entry.site;
    } catch {
      return false;
    }
  };
};

// -m headers are documented as authentication headers, so any name outside this
// small set of content-negotiation headers counts as a credential: it keeps TLS
// validation on and blocks adopting a cross-site redirect target.
const NON_CREDENTIAL_HEADER_RE = /^(accept|accept-language|accept-encoding|user-agent)$/i;
export const hasCredentialHeaders = (headers?: Record<string, string> | null): boolean =>
  Object.keys(headers || {}).some(k => !NON_CREDENTIAL_HEADER_RE.test(k.trim()));

// Chromium re-sends route.fallback({ headers }) overrides on every redirect
// hop, so credentialed requests are fetched with maxRedirects: 0 and fulfilled;
// the browser then follows any 3xx as a fresh, uncredentialed request.
// A fulfilled request skips the remaining handlers, so all credential
// contributors share one route per context, registered before the URL guard.
type HeaderContributor = (url: string) => Record<string, string> | null;
const headerContributors = new WeakMap<BrowserContext, HeaderContributor[]>();
const CREDENTIAL_FETCH_TIMEOUT_MS = 60_000;

// Pages opened by page script (window.open, target=_blank). Playwright's
// Page.opener() returns null once the opener is closed, so a popup is recorded
// when its opener emits 'popup' rather than inferred from opener() later.
const popupPages = new WeakSet<Page>();
const trackPopups = (context: BrowserContext): void => {
  const track = (page: Page) => {
    page.on('popup', popup => popupPages.add(popup));
  };
  for (const page of context.pages()) track(page);
  context.on('page', page => {
    track(page);
    // opener() is set at creation; read it now, before script can close the opener.
    page
      .opener()
      .then(opener => {
        if (opener) popupPages.add(page);
      })
      .catch(() => {});
  });
};

const mergeHeaders = (base: Record<string, string>, extra: Record<string, string>) => {
  const merged: Record<string, string> = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === k.toLowerCase()) delete merged[existing];
    }
    merged[k] = v;
  }
  return merged;
};

const documentUrl = (start: Frame | null): string => {
  // about:blank / srcdoc frames run with the origin of the frame that made them.
  let frame = start;
  while (frame && !/^https?:/i.test(frame.url())) frame = frame.parentFrame();
  return frame?.url() ?? '';
};

// Documents that could have started the request; credentials are added only
// when every one is in the contributor's scope. null only for a top-level
// navigation of a blank page (the crawler's own page.goto). A top-level
// navigation started from an already loaded document is attributed to that
// document (01a25de4-asgard-0003), so page script cannot make the scanner
// attach operator credentials. '' (never in scope) when the initiator is
// unknown or opaque: a worker's request, a popup, or Origin: null.
const requestInitiators = async (request: PlaywrightRequest): Promise<string[] | null> => {
  let frame: Frame;
  try {
    frame = request.frame();
  } catch {
    return [''];
  }
  const parent = frame.parentFrame();
  const navigation = request.isNavigationRequest();
  if (navigation && !parent) {
    // Any frame of the page (or of the opener, for a popup) may have started a
    // top-level navigation (target=_top, window.open), and Playwright does not
    // say which. Credit it to every document in that page, so a cross-origin
    // iframe cannot borrow the main document's scope (01a25fba-asgard-0005).
    const pageDocuments = (page: Page): string[] => page.frames().map(f => documentUrl(f));
    const withOrigin = (urls: string[]): string[] => {
      const { origin } = request.headers();
      if (origin !== undefined) urls.push(origin === 'null' ? '' : origin);
      return urls;
    };
    const current = frame.url();
    if (/^https?:/i.test(current)) {
      return withOrigin([...new Set([current, ...pageDocuments(frame.page())])]);
    }
    if (current !== '' && current !== 'about:blank') return [''];
    // A blank top-level frame is either the crawler's fresh page or a popup
    // whose opener's script may have started the navigation.
    let opener: Page | null;
    try {
      opener = (await frame.page()?.opener()) ?? null;
    } catch {
      return [''];
    }
    if (!opener) {
      // No live opener: either the crawler's own page, or a popup whose opener
      // was closed by script. Only the former may be credited as the crawler's
      // (01a263a3-asgard-0001). Page.opener() is null for both cases.
      const { origin } = request.headers();
      if (origin !== undefined) return [''];
      return popupPages.has(frame.page()) ? [''] : null;
    }
    // A popup's opening frame is unknown, and so is its own opener chain.
    if (await opener.opener().catch(() => null)) return [''];
    return withOrigin([...new Set(pageDocuments(opener))]);
  }
  const initiators = [documentUrl(frame)];
  // A sub-frame navigation is started by the frame itself or by its embedder.
  if (navigation) initiators.push(documentUrl(parent));
  const { origin } = request.headers();
  if (origin !== undefined) initiators.push(origin === 'null' ? '' : origin);
  return initiators;
};

const addCredentialHeaderContributor = async (
  context: BrowserContext,
  contributor: HeaderContributor,
): Promise<void> => {
  const existing = headerContributors.get(context);
  if (existing) {
    existing.push(contributor);
    return;
  }
  const contributors: HeaderContributor[] = [contributor];
  headerContributors.set(context, contributors);
  trackPopups(context);
  const lnaChecked = new Set<string>();
  await context.route('**/*', async (route, request) => {
    let headers: Record<string, string> = request.headers();
    let attached = false;
    try {
      const initiators = await requestInitiators(request);
      for (const contribute of contributors) {
        if (initiators && !initiators.every(u => u && contribute(u))) continue;
        const extra = contribute(request.url());
        if (extra && Object.keys(extra).length > 0) {
          headers = mergeHeaders(headers, extra);
          attached = true;
        }
      }
    } catch {
      attached = false;
    }
    if (!attached) {
      await route.fallback();
      return;
    }
    try {
      const response = await route.fetch({
        headers,
        maxRedirects: 0,
        timeout: CREDENTIAL_FETCH_TIMEOUT_MS,
      });
      // Chromium gives a fulfilled document the public address space, so its
      // requests to other intranet hosts would hit Local Network Access
      // blocks. Grant the permission an internal origin would have natively.
      if (request.resourceType() === 'document') {
        const { origin } = new URL(request.url());
        if (!lnaChecked.has(origin)) {
          lnaChecked.add(origin);
          if (await isInternalOrLoopbackUrl(origin)) {
            await context.grantPermissions(['local-network-access'], { origin }).catch(() => {});
          }
        }
      }
      await route.fulfill({ response });
    } catch {
      // Abort rather than resend without credentials (a retried POST could
      // repeat a side effect).
      try { await route.abort('failed'); } catch { /* context closed */ }
    }
  });
};

// Attaches `headers` only to requests inside the entry URL's scope.
export const addScopedHeaderRoute = async (
  context: BrowserContext,
  entryUrl: string,
  headers: Record<string, string> | null | undefined,
  scope: OperatorHeaderScope = getOperatorHeaderScope(),
): Promise<void> => {
  if (!headers || Object.keys(headers).length === 0) return;
  const inScope = makeHeaderScopeMatcher(entryUrl, scope);
  await addCredentialHeaderContributor(context, url => (inScope(url) ? headers : null));
};

/**
 * Sends the Authorization header (and extraHeaders) only to same-origin
 * requests, preventing CORS preflight failures on cross-origin CDN resources.
 */
export const addAuthRouteHandler = async (
  context: BrowserContext,
  entryUrl: string,
  authHeader: string | null,
  extraHeaders?: Record<string, string> | null,
) => {
  if (!authHeader && !extraHeaders) return;

  // A local file entry has no origin to bind Authorization to.
  const entryOrigin = isHttpOrigin(entryUrl);
  if (!entryOrigin) return;
  await addCredentialHeaderContributor(context, url => {
    if (new URL(url).origin !== entryOrigin) return null;
    return {
      ...(extraHeaders || {}),
      ...(authHeader && { Authorization: authHeader }),
    };
  });
};

export const postNavigationHooks = [
  async (_crawlingContext: CrawlingContext) => {
    guiInfoLog(guiInfoStatusTypes.COMPLETED, {});
  },
];

export const getPreLaunchHook = (userDataDirectory: string) => {
  let launchCount = 0;
  let previousPoolDir: string | null = null;

  return async (_pageId: string, launchContext: any) => {
    const fsp = await import('fs/promises').then(m => m.default);
    launchCount += 1;

    // Clean up the previous pool directory. When preLaunchHooks fires, the
    // previous browser has been retired and is finishing its last pages.
    // Schedule cleanup with enough delay for Chrome to fully exit —
    // closeInactiveBrowserAfterSecs (30s) + Windows file-lock grace.
    if (previousPoolDir) {
      const dirToClean = previousPoolDir;
      const isWin = process.platform === 'win32';
      const delay = isWin ? 40000 : 35000;
      setTimeout(async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await fsp.rm(dirToClean, { recursive: true, force: true });
            return;
          } catch {
            await new Promise(r => setTimeout(r, 5000));
          }
        }
      }, delay);
    }

    // Every browser gets its own directory. The base userDataDirectory is
    // treated as a read-only cookie source (the pristine clone of the user's
    // profile) and is never used directly by a running browser.
    const effectiveDir = `${userDataDirectory}_pool${launchCount}`;

    await fsp.mkdir(effectiveDir, { recursive: true });

    // Copy auth-relevant files from the pristine base directory so
    // authenticated sessions are preserved across pool rotations.
    try {
      const localStateSrc = path.join(userDataDirectory, 'Local State');
      if (await fsp.stat(localStateSrc).catch(() => null)) {
        await fsp.copyFile(localStateSrc, path.join(effectiveDir, 'Local State')).catch(() => {});
      }

      const entries = await fsp.readdir(userDataDirectory, { withFileTypes: true }).catch(() => []);
      const profileDirs = (entries as any[]).filter(
        (e: any) => e.isDirectory() && /^(Default|Profile \d+)$/i.test(e.name),
      );

      for (const profile of profileDirs) {
        const srcProfile = path.join(userDataDirectory, profile.name);
        const destProfile = path.join(effectiveDir, profile.name);
        await fsp.mkdir(destProfile, { recursive: true }).catch(() => {});

        // Copy Preferences so the Safe Browsing OHTTP key (hash_real_time_ohttp_key)
        // is inherited from the base profile. injectSafeBrowsingDb() will merge
        // enabled/enhanced on top, preserving the warmed-up key.
        const prefsSrc = path.join(srcProfile, 'Preferences');
        const prefsDest = path.join(destProfile, 'Preferences');
        if (await fsp.stat(prefsSrc).catch(() => null)) {
          await fsp.copyFile(prefsSrc, prefsDest).catch(() => {});
          // Mark clean exit so Chrome doesn't show "Restore pages?" prompt.
          try {
            const raw = await fsp.readFile(prefsDest, 'utf8');
            const prefs: any = JSON.parse(raw);
            prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
            await fsp.writeFile(prefsDest, JSON.stringify(prefs));
          } catch {
            // Best effort — a corrupt Preferences file just means the prompt may show.
          }
        }

        // Cookies (macOS layout: <Profile>/Cookies)
        const cookiesSrc = path.join(srcProfile, 'Cookies');
        if (await fsp.stat(cookiesSrc).catch(() => null)) {
          await fsp.copyFile(cookiesSrc, path.join(destProfile, 'Cookies')).catch(() => {});
        }

        // Cookies (Windows layout: <Profile>/Network/Cookies)
        const networkCookiesSrc = path.join(srcProfile, 'Network', 'Cookies');
        if (await fsp.stat(networkCookiesSrc).catch(() => null)) {
          const destNetwork = path.join(destProfile, 'Network');
          await fsp.mkdir(destNetwork, { recursive: true }).catch(() => {});
          await fsp.copyFile(networkCookiesSrc, path.join(destNetwork, 'Cookies')).catch(() => {});
        }

        // Local Storage (auth tokens, session data)
        const localStorageSrc = path.join(srcProfile, 'Local Storage');
        const localStorageStat = await fsp.stat(localStorageSrc).catch(() => null);
        if (localStorageStat && localStorageStat.isDirectory()) {
          const destLocalStorage = path.join(destProfile, 'Local Storage');
          await fsp.mkdir(destLocalStorage, { recursive: true }).catch(() => {});
          const lsFiles = await fsp.readdir(localStorageSrc).catch(() => []);
          await Promise.all(
            lsFiles.map(f =>
              fsp.copyFile(
                path.join(localStorageSrc, f),
                path.join(destLocalStorage, f),
              ).catch(() => {}),
            ),
          );
        }
      }
    } catch {
      // Silent fallback: use empty profile if clone fails
    }

    // Ensure Safe Browsing DB is warmed up (first call downloads it, subsequent
    // calls are no-ops) then inject preferences into this pool browser's profile.
    await ensureAndInjectSafeBrowsing(effectiveDir);

    // Clean any stale lock files that may block browser launches on Windows
    const lockFiles = [
      path.join(effectiveDir, 'SingletonLock'),
      path.join(effectiveDir, 'SingletonSocket'),
      path.join(effectiveDir, 'SingletonCookie'),
      path.join(effectiveDir, 'lockfile'),
      path.join(effectiveDir, 'Default', 'LOCK'),
      path.join(effectiveDir, 'Default', 'Network', 'LOCK'),
    ];
    await Promise.all(lockFiles.map(f => fsp.rm(f, { force: true }).catch(() => {})));

    previousPoolDir = effectiveDir;
    // eslint-disable-next-line no-param-reassign
    launchContext.userDataDir = effectiveDir;
  };
};

export const getPostPageCloseHook = (userDataDirectory: string) => {
  const cleanupRegistered = new WeakSet<object>();

  return async (_pageId: string, browserController: any) => {
    if (browserController.activePages === 0) {
      const dir = browserController.launchContext?.userDataDir;
      if (dir && dir !== userDataDirectory && dir.includes('_pool')) {
        if (cleanupRegistered.has(browserController)) {
          return;
        }

        cleanupRegistered.add(browserController);
        // Chrome on Windows writes optimization/segmentation data during shutdown;
        // wait longer (5s) for the process to fully release file handles.
        const isWin = process.platform === 'win32';
        const initialDelay = isWin ? 5000 : 2000;
        const scheduleCleanup = () => setTimeout(async () => {
          const fsp = await import('fs/promises').then(m => m.default);
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await fsp.rm(dir, { recursive: true, force: true });
              return;
            } catch {
              // Retry after a short back-off (Windows file locks)
              await new Promise(r => setTimeout(r, 2000));
            }
          }
        }, initialDelay);
        // Zero active pages can be a checkpoint pause; the browser still owns
        // its profile until BrowserController has closed it.
        if (browserController.isActive === false) {
          scheduleCleanup();
        } else {
          browserController.once('browserClosed', scheduleCleanup);
        }
      }
    }
  };
};


export const failedRequestHandler = async ({ request }: { request: Request }) => {
  guiInfoLog(guiInfoStatusTypes.ERROR, {
    numScanned: 0,
    urlScanned: request.url,
    message: request.errorMessages?.join('; '),
  });
  log.error(`Failed Request - ${request.url}: ${request.errorMessages}`);
};

export const isUrlPdf = (url: string) => {
  if (isFilePath(url)) {
    return /\.pdf$/i.test(url);
  }
  const parsedUrl = new URL(url);
  return /\.pdf($|\?|#)/i.test(parsedUrl.pathname) || /\.pdf($|\?|#)/i.test(parsedUrl.href);
};

export async function shouldSkipClickDueToDisallowedHref(
  page: Page,
  element: ElementHandle
): Promise<boolean> {
  return await page.evaluate(
    ({ el, disallowedPrefixes }) => {
      function isDisallowedHref(href: string | null): boolean {
        if (!href) return false;
        href = href.toLowerCase();
        return disallowedPrefixes.some((prefix: string) => href.startsWith(prefix));
      }

      const castEl = el as HTMLElement;

      // Check descendant <a href="">
      const descendants = castEl.querySelectorAll('a[href]');
      for (const a of descendants) {
        const href = a.getAttribute('href');
        if (isDisallowedHref(href)) {
          return true;
        }
      }

      // Check self and ancestors for disallowed <a>
      let current: HTMLElement | null = castEl;
      while (current) {
        if (
          current.tagName === 'A' &&
          isDisallowedHref(current.getAttribute('href'))
        ) {
          return true;
        }
        current = current.parentElement;
      }

      return false;
    },
    {
      el: element,
      disallowedPrefixes: disallowedListOfPatterns,
    }
  );
}

/**
 * Check if response should be skipped based on content headers.
 * @param response - Playwright Response object
 * @param requestUrl - Optional: request URL for logging
 * @returns true if the content should be skipped
 */
export const shouldSkipDueToUnsupportedContent = (
  response: PlaywrightResponse,
  requestUrl: string = ''
): boolean => {
  if (!response) return false;

  const headers = response.headers();
  const contentDisposition = headers['content-disposition'] || '';
  const contentType = headers['content-type'] || '';

  if (contentDisposition.includes('attachment')) {
    // consoleLogger.info(`Skipping attachment (content-disposition) at ${requestUrl}`);
    return true;
  }

  if (
    contentType.startsWith('application/') ||
    contentType.includes('octet-stream') ||
    (!contentType.startsWith('text/') && !contentType.includes('html'))
  ) {
    // consoleLogger.info(`Skipping non-processible content-type "${contentType}" at ${requestUrl}`);
    return true;
  }

  return false;
};

// Record deliberate exclusions in memory and, when enabled, in checkpoint progress.
export const recordUserExcluded = (
  urlsCrawled: UrlsCrawled,
  url: string,
  statusCode: number,
  actualUrl: string = url,
  checkpointProgressTracker?: CheckpointScanPageProgressTracker,
): void => {
  // Oobee's reason codes (0–4) are not HTTP responses.
  const checkpointHttpStatusCode = statusCode >= 100 ? statusCode : 0;
  checkpointProgressTracker?.recordExclusion(
    url,
    checkpointHttpStatusCode,
    STATUS_CODE_METADATA[statusCode] ?? 'Page excluded',
    actualUrl,
  );
  if (urlsCrawled.userExcluded.some(item => item.url === url)) return;
  urlsCrawled.userExcluded.push({
    url,
    pageTitle: url,
    actualUrl,
    metadata: STATUS_CODE_METADATA[statusCode],
    httpStatusCode: statusCode === 4 ? 0 : statusCode,
  });
};
