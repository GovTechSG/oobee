import * as Sentry from '@sentry/node';
import {
  SCAN_COMPLETED_SENTRY_MESSAGE,
  sentryConfig,
  setSentryUser,
} from '../constants/constants.js';
import {
  categorizeWcagCriteria,
  getUserDataTxt,
  getWcagCriteriaMap,
  isTelemetryDisabled,
} from '../utils.js';
import { consoleLogger } from '../logs.js';
import type { AllIssues } from './types.js';

// Reduce a scanned URL down to a coarse, credential- and query-string-free
// host so that sensitive path segments or query tokens (API keys, session
// tokens, etc.) are never shipped to the third-party telemetry endpoint.
const sanitizeEntryUrlForTelemetry = (entryUrl: string): string => {
  try {
    // file: URLs have an empty host, which Sentry rejects and shows as <invalid>.
    return new URL(entryUrl).host || 'file://redacted';
  } catch {
    return 'unknown';
  }
};

// Snippets come from scanned pages, so only tag and attribute names leave the
// machine; values are kept only for a few attributes with fixed vocabularies.
const SAFE_SNIPPET_ATTR_VALUES: Record<string, RegExp> = {
  type: /^[a-z-]{1,20}$/i,
  role: /^[a-z]{1,30}( [a-z]{1,30}){0,3}$/i,
  tabindex: /^-?\d{1,3}$/,
  scope: /^(row|col|rowgroup|colgroup)$/i,
  lang: /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i,
};

export const redactSnippetForTelemetry = (snippet: string): string =>
  String(snippet).replace(
    /(\s)([^\s"'<>/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g,
    (_m, ws: string, name: string, eq: string, quoted: string) => {
      const value = /^["']/.test(quoted) ? quoted.slice(1, -1) : quoted;
      const safe = SAFE_SNIPPET_ATTR_VALUES[name.toLowerCase()];
      return safe && safe.test(value) ? `${ws}${name}${eq}"${value}"` : `${ws}${name}${eq}"..."`;
    },
  );

const redactRuleIdJsonForTelemetry = (ruleIdJson: any): any => {
  if (!ruleIdJson || typeof ruleIdJson !== 'object') return ruleIdJson;
  const out: Record<string, any> = {};
  for (const [category, rules] of Object.entries(ruleIdJson)) {
    out[category] = {};
    for (const [ruleId, data] of Object.entries((rules as Record<string, any>) || {})) {
      out[category][ruleId] = {
        ...data,
        snippets: Array.isArray(data?.snippets) ? data.snippets.map(redactSnippetForTelemetry) : [],
      };
    }
  }
  return out;
};

// Format WCAG tag in requested format: wcag111a_Occurrences
const formatWcagTag = async (wcagId: string): Promise<string | null> => {
  // Get dynamic WCAG criteria map
  const wcagCriteriaMap = await getWcagCriteriaMap();

  if (wcagCriteriaMap[wcagId]) {
    const { level } = wcagCriteriaMap[wcagId];
    return `${wcagId}${level}_Occurrences`;
  }
  return null;
};

// Send WCAG criteria breakdown to Sentry
const sendWcagBreakdownToSentry = async (
  appVersion: string,
  wcagBreakdown: Map<string, number>,
  ruleIdJson: any,
  scanInfo: {
    entryUrl: string;
    scanType: string;
    browser: string;
    email?: string;
    name?: string;
    scanSource?: string;
  },
  allIssues?: AllIssues,
  pagesScannedCount: number = 0,
) => {
  // Opt-out: OOBEE_DISABLE_TELEMETRY=1 skips Sentry telemetry entirely so
  // PII (email, name, entry URL, userId) is never sent off-device
  // (asgard-0007 / asgard-0008).
  if (isTelemetryDisabled()) {
    consoleLogger.info('Skipping Sentry telemetry submission: OOBEE_DISABLE_TELEMETRY is set');
    return;
  }
  try {
    // Initialize Sentry
    Sentry.init(sentryConfig);
    // Set user ID for Sentry tracking
    const userData = getUserDataTxt();
    if (userData && userData.userId) {
      setSentryUser(userData.userId);
    }

    // Prepare tags for the event
    const tags: Record<string, string> = {};
    const wcagCriteriaBreakdown: Record<string, any> = {};

    // Tag app version
    tags.version = appVersion;
    const scanProduct = scanInfo.scanSource?.trim() || process.env.OOBEE_SCAN_PRODUCT;

    // Get dynamic WCAG criteria map once
    const wcagCriteriaMap = await getWcagCriteriaMap();

    // Categorize all WCAG criteria for reporting
    const wcagIds = Array.from(
      new Set([...Object.keys(wcagCriteriaMap), ...Array.from(wcagBreakdown.keys())]),
    );
    const categorizedWcag = await categorizeWcagCriteria(wcagIds);

    // First ensure all WCAG criteria are included in the tags with a value of 0
    // This ensures criteria with no violations are still reported
    for (const [wcagId, info] of Object.entries(wcagCriteriaMap)) {
      const formattedTag = await formatWcagTag(wcagId);
      if (formattedTag) {
        // Initialize with zero
        tags[formattedTag] = '0';

        // Store in breakdown object with category information
        wcagCriteriaBreakdown[formattedTag] = {
          count: 0,
          category: categorizedWcag[wcagId] || 'mustFix', // Default to mustFix if not found
        };
      }
    }

    // Now override with actual counts from the scan
    for (const [wcagId, count] of wcagBreakdown.entries()) {
      const formattedTag = await formatWcagTag(wcagId);
      if (formattedTag) {
        // Add as a tag with the count as value
        tags[formattedTag] = String(count);

        // Update count in breakdown object
        if (wcagCriteriaBreakdown[formattedTag]) {
          wcagCriteriaBreakdown[formattedTag].count = count;
        } else {
          // If somehow this wasn't in our initial map
          wcagCriteriaBreakdown[formattedTag] = {
            count,
            category: categorizedWcag[wcagId] || 'mustFix',
          };
        }
      }
    }

    // Calculate category counts based on actual issue counts from the report
    // rather than occurrence counts from wcagBreakdown
    const categoryCounts = {
      mustFix: 0,
      goodToFix: 0,
      needsReview: 0,
    };

    if (allIssues) {
      // Use the actual report data for the counts
      categoryCounts.mustFix = allIssues.items.mustFix.rules.length;
      categoryCounts.goodToFix = allIssues.items.goodToFix.rules.length;
      categoryCounts.needsReview = allIssues.items.needsReview.rules.length;
    } else {
      // Fallback to the old way if allIssues not provided
      Object.values(wcagCriteriaBreakdown).forEach(item => {
        if (item.count > 0 && categoryCounts[item.category] !== undefined) {
          categoryCounts[item.category] += 1; // Count rules, not occurrences
        }
      });
    }

    // Add category counts as tags
    tags['WCAG-MustFix-Count'] = String(categoryCounts.mustFix);
    tags['WCAG-GoodToFix-Count'] = String(categoryCounts.goodToFix);
    tags['WCAG-NeedsReview-Count'] = String(categoryCounts.needsReview);

    // Also add occurrence counts for reference
    if (allIssues) {
      tags['WCAG-MustFix-Occurrences'] = String(allIssues.items.mustFix.totalItems);
      tags['WCAG-GoodToFix-Occurrences'] = String(allIssues.items.goodToFix.totalItems);
      tags['WCAG-NeedsReview-Occurrences'] = String(allIssues.items.needsReview.totalItems);

      // Add number of pages scanned tag
      tags['Pages-Scanned-Count'] = String(allIssues.totalPagesScanned);
    } else if (pagesScannedCount > 0) {
      // Still add the pages scanned count even if we don't have allIssues
      tags['Pages-Scanned-Count'] = String(pagesScannedCount);
    }

    // Send the event to Sentry
    await Sentry.captureEvent({
      message: SCAN_COMPLETED_SENTRY_MESSAGE,
      level: 'info',
      tags: {
        ...tags,
        event_type: 'accessibility_scan',
        scanType: scanInfo.scanType,
        browser: scanInfo.browser,
        entryUrl: sanitizeEntryUrlForTelemetry(
          process.env.OOBEE_SCAN_METADATA ?? scanInfo.entryUrl,
        ),
        ...(scanProduct && {
          scanProduct,
        }),
        ...(process.env.OOBEE_TAGGED_WEBSITE && {
          websiteTag: process.env.OOBEE_TAGGED_WEBSITE,
        }),
      },
      user: {
        ...(scanInfo.email && scanInfo.name
          ? {
              email: scanInfo.email,
              username: scanInfo.name,
            }
          : {}),
        ...(userData && userData.userId ? { id: userData.userId } : {}),
      },
      extra: {
        additionalScanMetadata:
          ruleIdJson != null ? JSON.stringify(redactRuleIdJsonForTelemetry(ruleIdJson)) : '{}',
        wcagBreakdown: wcagCriteriaBreakdown,
        reportCounts: allIssues
          ? {
              mustFix: {
                issues: allIssues.items.mustFix.rules?.length ?? 0,
                occurrences: allIssues.items.mustFix.totalItems ?? 0,
              },
              goodToFix: {
                issues: allIssues.items.goodToFix.rules?.length ?? 0,
                occurrences: allIssues.items.goodToFix.totalItems ?? 0,
              },
              needsReview: {
                issues: allIssues.items.needsReview.rules?.length ?? 0,
                occurrences: allIssues.items.needsReview.totalItems ?? 0,
              },
            }
          : undefined,
      },
    });

    // Wait for events to be sent
    await Sentry.flush(2000);
  } catch (error) {
    console.error('Error sending WCAG breakdown to Sentry:', error);
  }
};

export default sendWcagBreakdownToSentry;
