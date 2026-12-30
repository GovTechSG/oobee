/* eslint-disable no-console */
import fs, { ensureDirSync } from 'fs-extra';
import path from 'path';
import { Dataset, RequestQueue, Configuration } from 'crawlee';
import printMessage from './printMessage.js';
import {
  ScreenshotRootDirectory,
  PageCaptureRootDirectory,
  ReportCheckpointAssetsDirectory,
} from './constants/scanCapturePaths.js';
import constants, {
  ScannerTypes,
  WCAGclauses,
  disabilityBadgesMap,
} from './constants/constants.js';
import { getWcagClauses, getItemTypeDescription, getLanguage, getRuleTexts } from './i18n/index.js';

import {
  type IssueCategory,
  createScreenshotsFolder,
  getStoragePath,
  getVersion,
  formatScanDuration,
  getWcagPassPercentage,
  getProgressPercentage,
  zipResults,
  resolveZipOutputPath,
  getIssuesPercentage,
  getEntryPageTitle,
} from './utils.js';
import { consoleLogger } from './logs.js';
import itemTypeDescription from './constants/itemTypeDescription.js';
import { oobeeAiHtmlETL, oobeeAiRules } from './constants/oobeeAi.js';
import { buildHtmlGroups, convertItemsToReferences } from './mergeAxeResults/itemReferences.js';
import {
  formatInspectPresetScanDate,
  resolveInspectPresetScanEnabled,
  resolveInspectPresetMetadata,
} from './inspectPresetScan.js';
import {
  resolveReportMetadataOverrides,
  sanitizeReportTitle,
} from './reportMetadata/reportMetadata.js';
import { ItemsStore } from './mergeAxeResults/itemsStore.js';
import { compressJsonFileStreaming } from './mergeAxeResults/jsonArtifacts.js';
import { writeHTML, writeReportArtifacts } from './mergeAxeResults/reportArtifacts.js';
import populateScanPagesDetail from './mergeAxeResults/scanPages.js';
import sendWcagBreakdownToSentry from './mergeAxeResults/sentryTelemetry.js';
import type {
  AllIssues,
  PageInfo,
  RuleInfo,
  ScanHistoryDetails,
  ScanHistorySummary,
} from './mergeAxeResults/types.js';
import type { CheckpointScanHistory } from './resume/checkpointScanAttemptHistory.js';
import type { CheckpointScanPageProgressTracker } from './resume/checkpointScanPageProgressTracker.js';
import {
  collectIssueScreenshotPaths,
  copyIssueScreenshots,
  prefixReportScreenshotPaths,
} from './resume/pageCaptureFiles/checkpointIssueScreenshots.js';
import {
  copyPageCaptures,
  getPageCapturePaths,
  prefixReportPageCapturePaths,
} from './resume/pageCaptureFiles/checkpointHtmlPageAndFullScreenshotCaptures.js';
import { writeManifest, type PageCaptureEntry } from './crawlers/pageCapture.js';

export type {
  AllIssues,
  HtmlGroupItem,
  HtmlGroups,
  ItemsInfo,
  PageInfo,
  RuleInfo,
} from './mergeAxeResults/types.js';

const extractFileNames = async (directory: string): Promise<string[]> => {
  ensureDirSync(directory);

  return fs
    .readdir(directory)
    .then(allFiles => allFiles.filter(file => path.extname(file).toLowerCase() === '.json'))
    .catch(readdirError => {
      consoleLogger.info('An error has occurred when retrieving files, please try again.');
      throw readdirError;
    });
};
const parseContentToJson = async (rPath: string) => {
  try {
    const content = await fs.readFile(rPath, 'utf8');
    return JSON.parse(content);
  } catch (parseError: any) {
    // Try to extract JSON.parse byte position from error message: "Unexpected token ... in JSON at position 123"
    let position: number | null = null;
    const msg = String(parseError?.message || '');
    const match = msg.match(/position\s+(\d+)/i);
    if (match) position = Number(match[1]);

    let contextSnippet = '';
    if (position !== null) {
      try {
        const raw = await fs.readFile(rPath, 'utf8');
        const start = Math.max(0, position - 80);
        const end = Math.min(raw.length, position + 80);
        contextSnippet = raw.slice(start, end).replace(/\n/g, '\\n');
      } catch {
        // ignore secondary read failures
      }
    }

    consoleLogger.error(`[parseContentToJson] Failed to parse file: ${rPath}`);
    consoleLogger.error(
      `[parseContentToJson] ${parseError?.name || 'Error'}: ${parseError?.message || parseError}`,
    );
    if (position !== null) {
      consoleLogger.error(`[parseContentToJson] JSON parse position: ${position}`);
    }
    if (contextSnippet) {
      consoleLogger.error(`[parseContentToJson] Context around error: ${contextSnippet}`);
    }

    // Keep current flow: return undefined so pipeline can continue.
    return undefined;
  }
};

// Tracking WCAG occurrences
const wcagOccurrencesMap = new Map<string, number>();

type PageWcagTags = {
  wcagMustFix: string[];
  wcagGoodToFix: string[];
  wcagNeedsReview: string[];
  wcagPassedChecks: string[];
};

function summarizeScanHistory(
  history: CheckpointScanHistory,
  byUrl: Map<string, PageWcagTags>,
): ScanHistorySummary {
  const summary: ScanHistorySummary = { attempts: [] };
  const violations = new Set<string>();
  const categories = [
    ['wcagMustFix', 'newWcagMustFix', new Map<string, number>()],
    ['wcagGoodToFix', 'newWcagGoodToFix', new Map<string, number>()],
    ['wcagNeedsReview', 'newWcagNeedsReview', new Map<string, number>()],
    ['wcagPassedChecks', 'newWcagPassedChecks', new Map<string, number>()],
  ] as const;

  for (const { pageOutcomes, ...attempt } of history.attempts) {
    for (const page of pageOutcomes) {
      if (page.status !== 'scanned') {
        continue;
      }

      const tags = byUrl.get(page.url);
      if (!tags) {
        throw new Error(`Missing accepted findings for scanned URL ${page.url}`);
      }

      for (const [field, newField, firstAttempt] of categories) {
        page[field] = tags[field];
        // All pages in the first attempt to report this tag in this category get credit.
        page[newField] = tags[field].filter(tag => {
          if (!firstAttempt.has(tag)) {
            firstAttempt.set(tag, attempt.attemptNumber);
          }

          return firstAttempt.get(tag) === attempt.attemptNumber;
        });
      }

      for (const tag of tags.wcagMustFix) {
        violations.add(tag);
      }

      for (const tag of tags.wcagGoodToFix) {
        violations.add(tag);
      }
    }
    const { totalWcagChecksAA, totalWcagViolationsAA } = getWcagPassPercentage(
      [...violations],
      false,
    );

    const entry: ScanHistorySummary['attempts'][number] = {
      ...attempt,
      wcagScore: attempt.pages.scanned
        ? { passed: totalWcagChecksAA - totalWcagViolationsAA, total: totalWcagChecksAA }
        : null,
      newWcagMustFix: [],
      newWcagGoodToFix: [],
      newWcagNeedsReview: [],
      newWcagPassedChecks: [],
    };

    for (const [, newField, firstAttempt] of categories) {
      entry[newField] = [...firstAttempt.keys()]
        .filter(tag => firstAttempt.get(tag) === attempt.attemptNumber)
        .sort();
    }

    summary.attempts.push(entry);
  }

  return summary;
}

const pushResults = async (
  pageResults,
  allIssues,
  isCustomFlow,
  itemsStore: ItemsStore,
  pageTags?: Record<IssueCategory, Set<string>>,
) => {
  const { url, pageTitle, filePath } = pageResults;

  const totalIssuesInPage = new Set();
  Object.keys(pageResults.mustFix?.rules ?? {}).forEach(k => totalIssuesInPage.add(k));
  Object.keys(pageResults.goodToFix?.rules ?? {}).forEach(k => totalIssuesInPage.add(k));
  Object.keys(pageResults.needsReview?.rules ?? {}).forEach(k => totalIssuesInPage.add(k));

  allIssues.topFiveMostIssues.push({
    url,
    pageTitle,
    totalIssues: totalIssuesInPage.size,
    totalOccurrences: 0,
  });

  for (const category of ['mustFix', 'goodToFix', 'needsReview', 'passed'] as const) {
    if (!pageResults[category]) continue;

    const { totalItems, rules } = pageResults[category];
    const currCategoryFromAllIssues = allIssues.items[category];

    currCategoryFromAllIssues.totalItems += totalItems;

    for (const rule of Object.keys(rules)) {
      const {
        description,
        axeImpact,
        helpUrl,
        conformance,
        totalItems: count,
        items,
      } = rules[rule];
      if (!Object.prototype.hasOwnProperty.call(currCategoryFromAllIssues.rules, rule)) {
        currCategoryFromAllIssues.rules[rule] = {
          description,
          axeImpact,
          helpUrl,
          conformance,
          totalItems: 0,
          pagesAffected: {},
        };
      }

      if (pageTags) {
        for (const tag of conformance ?? []) {
          if (/^wcag[0-9]{3,4}$/.test(tag)) {
            pageTags[category].add(tag);
          }
        }
      }

      if (category !== 'passed' && category !== 'needsReview') {
        conformance
          .filter(c => /wcag[0-9]{3,4}/.test(c))
          .forEach(c => {
            if (!allIssues.wcagViolations.includes(c)) {
              allIssues.wcagViolations.push(c);
            }

            const currentCount = wcagOccurrencesMap.get(c) || 0;
            wcagOccurrencesMap.set(c, currentCount + count);
          });
      }

      const currRuleFromAllIssues = currCategoryFromAllIssues.rules[rule];

      currRuleFromAllIssues.totalItems += count;

      if (isCustomFlow) {
        const { pageIndex, pageImagePath, metadata } = pageResults;
        currRuleFromAllIssues.pagesAffected[pageIndex] = {
          url,
          pageTitle,
          pageImagePath,
          metadata,
          itemsCount: items.length,
        };
        // Disk space: skip storing passed items in itemsStore.
        // To revert, remove the `if` guard and use the original call directly:
        // await itemsStore.appendPageItems(category, rule, {
        //   url, pageTitle, items, pageIndex, pageImagePath, metadata,
        // });
        if (category !== 'passed') {
          await itemsStore.appendPageItems(category, rule, {
            url,
            pageTitle,
            items,
            pageIndex,
            pageImagePath,
            metadata,
          });
        }
      } else if (!(url in currRuleFromAllIssues.pagesAffected)) {
        currRuleFromAllIssues.pagesAffected[url] = {
          pageTitle,
          itemsCount: items.length,
          ...(filePath && { filePath }),
        };
        // Disk space: skip storing passed items in itemsStore.
        // To revert, remove the `if` guard and use the original call directly:
        // await itemsStore.appendPageItems(category, rule, {
        //   url, pageTitle, items, ...(filePath && { filePath }),
        // });
        if (category !== 'passed') {
          await itemsStore.appendPageItems(category, rule, {
            url,
            pageTitle,
            items,
            ...(filePath && { filePath }),
          });
        }
      }
    }
  }
};

const getTopTenIssues = allIssues => {
  const categories = ['mustFix', 'goodToFix'];
  const rulesWithCounts = [];

  // This is no longer required and shall not be maintained in future
  /*
  const conformanceLevels = {
    wcag2a: 'A',
    wcag2aa: 'AA',
    wcag21aa: 'AA',
    wcag22aa: 'AA',
    wcag2aaa: 'AAA',
  };
  */

  categories.forEach(category => {
    const rules = allIssues.items[category]?.rules || [];

    rules.forEach(rule => {
      // This is not needed anymore since we want to have the clause number too
      /*
      const wcagLevel = rule.conformance[0];
      const aLevel = conformanceLevels[wcagLevel] || wcagLevel;
      */

      rulesWithCounts.push({
        category,
        ruleId: rule.rule,
        // Replace description with new Oobee short description if available
        description: getRuleTexts().shortDescriptionMap[rule.rule] || rule.description,
        axeImpact: rule.axeImpact,
        conformance: rule.conformance,
        totalItems: rule.totalItems,
      });
    });
  });

  rulesWithCounts.sort((a, b) => b.totalItems - a.totalItems);

  return rulesWithCounts.slice(0, 10);
};

const flattenAndSortResults = (allIssues: AllIssues, isCustomFlow: boolean) => {
  // Create a map that will sum items only from mustFix, goodToFix, and needsReview.
  const urlOccurrencesMap = new Map<string, number>();

  // Iterate over all categories; update the map only if the category is not "passed"
  ['mustFix', 'goodToFix', 'needsReview', 'passed'].forEach(category => {
    // Accumulate totalItems regardless of category.
    allIssues.totalItems += allIssues.items[category].totalItems;

    allIssues.items[category].rules = Object.entries(allIssues.items[category].rules)
      .map(ruleEntry => {
        const [rule, ruleInfo] = ruleEntry as [string, RuleInfo];
        ruleInfo.pagesAffected = Object.entries(ruleInfo.pagesAffected)
          .map(pageEntry => {
            if (isCustomFlow) {
              const [pageIndex, pageInfo] = pageEntry as unknown as [number, PageInfo];
              if (category !== 'passed') {
                urlOccurrencesMap.set(
                  pageInfo.url!,
                  (urlOccurrencesMap.get(pageInfo.url!) || 0) + (pageInfo.itemsCount || 0),
                );
              }
              return { pageIndex, ...pageInfo };
            }
            const [url, pageInfo] = pageEntry as unknown as [string, PageInfo];
            if (category !== 'passed') {
              urlOccurrencesMap.set(
                url,
                (urlOccurrencesMap.get(url) || 0) + (pageInfo.itemsCount || 0),
              );
            }
            return { url, ...pageInfo };
          })
          .sort((page1, page2) => (page2.itemsCount || 0) - (page1.itemsCount || 0));
        return { rule, ...ruleInfo };
      })
      .sort((rule1, rule2) => rule2.totalItems - rule1.totalItems);
  });

  // Sort top pages (assumes topFiveMostIssues is already populated)
  allIssues.topFiveMostIssues.sort((p1, p2) => p2.totalIssues - p1.totalIssues);
  allIssues.topTenPagesWithMostIssues = allIssues.topFiveMostIssues.slice(0, 10);
  allIssues.topFiveMostIssues = allIssues.topFiveMostIssues.slice(0, 5);

  // Update each issue in topTenPagesWithMostIssues with the computed occurrences,
  // excluding passed items.
  updateIssuesWithOccurrences(allIssues.topTenPagesWithMostIssues, urlOccurrencesMap);

  // Get and assign the topTenIssues (using your existing helper)
  const topTenIssues = getTopTenIssues(allIssues);
  allIssues.topTenIssues = topTenIssues;
};

// Helper: Update totalOccurrences for each issue using our urlOccurrencesMap.
// For pages that have only passed items, the map will return undefined, so default to 0.
function updateIssuesWithOccurrences(issuesList: any[], urlOccurrencesMap: Map<string, number>) {
  issuesList.forEach(issue => {
    issue.totalOccurrences = urlOccurrencesMap.get(issue.url) || 0;
  });
}

const extractRuleAiData = (
  ruleId: string,
  totalItems: number,
  items: any[],
  callback?: () => void,
) => {
  let snippets = [];

  if (oobeeAiRules.includes(ruleId)) {
    const snippetsSet = new Set();
    if (items) {
      items.forEach(item => {
        snippetsSet.add(oobeeAiHtmlETL(item.html));
      });
    }
    snippets = [...snippetsSet];
    if (callback) callback();
  }
  return {
    snippets,
    occurrences: totalItems,
  };
};

// This is for telemetry purposes called within mergeAxeResults.ts
export const createRuleIdJson = async (allIssues, itemsStore?: ItemsStore) => {
  const compiledRuleJson = {};

  for (const category of ['mustFix', 'goodToFix', 'needsReview'] as const) {
    compiledRuleJson[category] = {};

    for (const rule of allIssues.items[category].rules) {
      let allItems: any[] = [];

      if (itemsStore) {
        for await (const entry of itemsStore.readRuleItems(category, rule.rule)) {
          allItems.push(...entry.items);
        }
      } else {
        allItems = rule.pagesAffected.flatMap(page => page.items || []);
      }

      compiledRuleJson[category][rule.rule] = extractRuleAiData(
        rule.rule,
        rule.totalItems,
        allItems,
      );
    }
  }

  return compiledRuleJson;
};

// This is for telemetry purposes called from npmIndex (scanPage and scanHTML) where report is not generated
export const createBasicFormHTMLSnippet = filteredResults => {
  const compiledRuleJson = {};

  ['mustFix', 'goodToFix', 'needsReview'].forEach(category => {
    compiledRuleJson[category] = {};

    if (filteredResults[category] && filteredResults[category].rules) {
      Object.entries(filteredResults[category].rules).forEach(
        ([ruleId, ruleVal]: [string, any]) => {
          compiledRuleJson[category][ruleId] = extractRuleAiData(
            ruleId,
            ruleVal.totalItems,
            ruleVal.items,
          );
        },
      );
    }
  });

  return compiledRuleJson;
};

const moveElemScreenshots = (randomToken: string, storagePath: string) => {
  const currentScreenshotsPath = path.join(randomToken, ScreenshotRootDirectory);
  const resultsScreenshotsPath = path.join(storagePath, ScreenshotRootDirectory);
  if (!fs.existsSync(currentScreenshotsPath)) return;
  if (path.resolve(currentScreenshotsPath) === path.resolve(resultsScreenshotsPath)) return;
  // PDF screenshots are written straight into the results dir, so with -i all the
  // destination already exists; merge into it instead of moving over it.
  if (!fs.existsSync(resultsScreenshotsPath)) {
    fs.moveSync(currentScreenshotsPath, resultsScreenshotsPath);
    return;
  }
  fs.copySync(currentScreenshotsPath, resultsScreenshotsPath, { overwrite: false });
  fs.removeSync(currentScreenshotsPath);
};

const formatAboutStartTime = (dateString: string) => {
  const utcStartTimeDate = new Date(dateString);
  const formattedStartTime = utcStartTimeDate.toLocaleTimeString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour12: false,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortGeneric',
  });

  const timezoneAbbreviation = new Intl.DateTimeFormat('en', {
    timeZoneName: 'shortOffset',
  })
    .formatToParts(utcStartTimeDate)
    .find(part => part.type === 'timeZoneName').value;

  // adding a breakline between the time and timezone so it looks neater on report
  const timeColonIndex = formattedStartTime.lastIndexOf(':');
  const timePart = formattedStartTime.slice(0, timeColonIndex + 3);
  const timeZonePart = formattedStartTime.slice(timeColonIndex + 4);
  const htmlFormattedStartTime = `${timePart}<br>${timeZonePart} ${timezoneAbbreviation}`;

  return htmlFormattedStartTime;
};

const generateArtifacts = async (
  randomToken: string,
  urlScanned: string,
  scanType: ScannerTypes,
  viewport: string,
  pagesScanned: PageInfo[],
  pagesNotScanned: PageInfo[],
  customFlowLabel: string,
  cypressScanAboutMetadata: {
    browser?: string;
    viewport: { width: number; height: number };
  },
  scanDetails: {
    startTime: Date;
    endTime: Date;
    deviceChosen: string;
    isIncludeScreenshots: boolean;
    isAllowSubdomains: string;
    isEnableCustomChecks: string[];
    isEnableWcagAaa: string[];
    isSlowScanMode: number;
    isAdhereRobots: boolean;
    nameEmail?: { name: string; email: string };
    scanSource?: string;
  },
  zip: string = undefined, // optional
  generateJsonFiles = false,
  preferredBrowser?: string,
  checkpointProgressTracker?: CheckpointScanPageProgressTracker,
  checkpointDirectory = checkpointProgressTracker
    ? path.dirname(checkpointProgressTracker.temporaryScanStateDirectory)
    : undefined,
) => {
  consoleLogger.info('Generating report artifacts');

  const storagePath = getStoragePath(randomToken);
  const intermediateDatasetsPath = `${storagePath}/datasets/crawlee`;
  const oobeeAppVersion = getVersion();
  const isCustomFlow = scanType === ScannerTypes.CUSTOM;
  const isInspectPresetScan = resolveInspectPresetScanEnabled();
  let scanHistory: ScanHistoryDetails | undefined;
  const lang = getLanguage();
  const ruleTexts = getRuleTexts(lang);
  const localisedItemTypeDescription = getItemTypeDescription(lang);
  const inspectPresetMetadata = resolveInspectPresetMetadata();
  const reportMetadataOverrides = resolveReportMetadataOverrides();
  const resolvedUrlScanned =
    reportMetadataOverrides.pageUrl || inspectPresetMetadata?.siteUrl || urlScanned;
  const resolvedSiteName =
    reportMetadataOverrides.pageTitle ||
    (() => {
      const raw = getEntryPageTitle(pagesScanned, urlScanned)
        .replace(/^\d+\s*:\s*/, '')
        .trim();
      return sanitizeReportTitle(raw);
    })();

  const allIssues: AllIssues = {
    storagePath,
    oobeeAi: {
      htmlETL: oobeeAiHtmlETL,
      rules: oobeeAiRules,
    },
    // siteName is the <title> of the entry page and reaches the report
    // renderer as-is. The client-side sink is now textContent (ScanDetails.ejs),
    // but we also drop control characters and cap the length here so a
    // pathological title cannot bloat the JSON payload or render as
    // interactive content in any future consumer of allIssues.
    siteName: resolvedSiteName,
    startTime: scanDetails.startTime ? scanDetails.startTime : new Date(),
    endTime: scanDetails.endTime ? scanDetails.endTime : new Date(),
    ...(checkpointProgressTracker && {
      activeScanDurationMs: checkpointProgressTracker.getActiveScanDurationMs(),
    }),
    urlScanned: resolvedUrlScanned,
    scanType,
    totalLinksFetchedFromSitemaps:
      constants.sitemapFetchedLinks?.totalLinksFetchedFromSitemaps ?? 0,
    fetchedSitemaps: constants.sitemapFetchedLinks?.fetchedSitemaps ?? [],
    deviceChosen: scanDetails.deviceChosen || 'Desktop',
    formatAboutStartTime,
    isCustomFlow,
    viewport,
    pagesScanned,
    pagesNotScanned,
    totalPagesScanned: pagesScanned.length,
    totalPagesNotScanned: pagesNotScanned.length,
    totalItems: 0,
    topFiveMostIssues: [],
    topTenPagesWithMostIssues: [],
    topTenIssues: [],
    wcagViolations: [],
    customFlowLabel,
    isInspectPresetScan,
    inspectPresetScanDate: formatInspectPresetScanDate(scanDetails.endTime),
    oobeeAppVersion,
    items: {
      mustFix: {
        description: localisedItemTypeDescription.mustFix,
        totalItems: 0,
        totalRuleIssues: 0,
        rules: [],
      },
      goodToFix: {
        description: localisedItemTypeDescription.goodToFix,
        totalItems: 0,
        totalRuleIssues: 0,
        rules: [],
      },
      needsReview: {
        description: localisedItemTypeDescription.needsReview,
        totalItems: 0,
        totalRuleIssues: 0,
        rules: [],
      },
      passed: {
        description: localisedItemTypeDescription.passed,
        totalItems: 0,
        totalRuleIssues: 0,
        rules: [],
      },
    },
    cypressScanAboutMetadata,
    wcagLinks: constants.wcagLinks,
    wcagClauses: getWcagClauses(lang),
    lang,
    a11yRuleShortDescriptionMap: ruleTexts.shortDescriptionMap,
    disabilityBadgesMap,
    a11yRuleLongDescriptionMap: ruleTexts.longDescriptionMap,
    a11yRuleStepByStepGuide: ruleTexts.stepByStepGuide,
    wcagCriteriaLabels: constants.wcagCriteriaLabels,
    scanPagesDetail: {
      pagesAffected: [],
      pagesNotAffected: [],
      scannedPagesCount: 0,
      pagesNotScanned: [],
      pagesNotScannedCount: 0,
    },
    // Populate boolean values for id="advancedScanOptionsSummary"
    advancedScanOptionsSummaryItems: {
      showIncludeScreenshots: [true].includes(scanDetails.isIncludeScreenshots),
      showAllowSubdomains: ['same-domain'].includes(scanDetails.isAllowSubdomains),
      showEnableCustomChecks: ['default', 'enable-wcag-aaa'].includes(
        scanDetails.isEnableCustomChecks?.[0],
      ),
      showEnableWcagAaa: (scanDetails.isEnableWcagAaa || []).includes('enable-wcag-aaa'),
      showSlowScanMode: [1].includes(scanDetails.isSlowScanMode),
      showAdhereRobots: [true].includes(scanDetails.isAdhereRobots),
    },
  };

  const itemsStore = new ItemsStore(storagePath);
  const retainedReportAssetFiles = new Set<string>();

  if (checkpointProgressTracker) {
    // Accepted checkpoint findings are also the report input; avoid a second
    // per-page copy in Crawlee's dataset. Never include unreferenced findings.
    try {
      const checkpointPages = checkpointProgressTracker.getPages();
      const tagsByUrl = new Map<string, PageWcagTags>();
      // Share tag strings across separately parsed findings and retain only sorted arrays.
      const sharedTags = new Map<string, string>();
      const sortedTags = (tags: Set<string>) =>
        Array.from(tags, tag => {
          if (!sharedTags.has(tag)) sharedTags.set(tag, tag);
          return sharedTags.get(tag);
        }).sort();
      const pagesNotScannedByUrl = new Map(pagesNotScanned.map(page => [page.url, page]));

      // Keep saved failures/exclusions from earlier attempts, while removing
      // failures that have since succeeded. Preserve current-only exclusions too.
      for (const page of checkpointPages) {
        if (page.status === 'scanned') {
          pagesNotScannedByUrl.delete(page.url);
        } else if (page.status === 'failed' || page.status === 'excluded') {
          pagesNotScannedByUrl.set(page.url, {
            url: page.url,
            actualUrl: page.actual_url || page.url,
            pageTitle: pagesNotScannedByUrl.get(page.url)?.pageTitle ?? '',
            httpStatusCode: page.http_status ?? 0,
            metadata: page.reason ?? '',
          });
        }
      }

      allIssues.pagesNotScanned = [...pagesNotScannedByUrl.values()];
      allIssues.totalPagesNotScanned = allIssues.pagesNotScanned.length;

      const issueScreenshotPaths = new Set<string>();
      const pageCaptures: PageCaptureEntry[] = [];

      for (const page of checkpointPages.filter(page => page.status === 'scanned')) {
        const { findings, pageCapture } = await checkpointProgressTracker.readSavedPageResult(page);
        if (pageCapture) pageCaptures.push(pageCapture);
        if (pageCapture)
          getPageCapturePaths(pageCapture).forEach(file => retainedReportAssetFiles.add(file));
        for (const screenshotPath of collectIssueScreenshotPaths(findings)) {
          issueScreenshotPaths.add(screenshotPath);
          retainedReportAssetFiles.add(screenshotPath);
        }
        prefixReportScreenshotPaths(findings, ReportCheckpointAssetsDirectory);

        const mustFix = new Set<string>();
        const goodToFix = new Set<string>();
        const needsReview = new Set<string>();
        const passed = new Set<string>();
        await pushResults(
          {
            ...findings,
            url: page.url,
            actualUrl: page.actual_url || page.url,
          },
          allIssues,
          isCustomFlow,
          itemsStore,
          { mustFix, goodToFix, needsReview, passed },
        );
        tagsByUrl.set(page.url, {
          wcagMustFix: sortedTags(mustFix),
          wcagGoodToFix: sortedTags(goodToFix),
          wcagNeedsReview: sortedTags(needsReview),
          wcagPassedChecks: sortedTags(passed),
        });
      }
      const history = checkpointProgressTracker.getScanAttemptHistory();
      if (history) {
        allIssues.resumeScanHistory = summarizeScanHistory(history, tagsByUrl);
        scanHistory = {
          attempts: history.attempts.map(({ attemptNumber, pageOutcomes }) => ({
            attemptNumber,
            pageOutcomes,
          })),
        };
      }

      const reportCaptureDirectory = path.join(storagePath, ReportCheckpointAssetsDirectory);
      await copyIssueScreenshots(
        checkpointProgressTracker.sharedAssetsDirectory,
        reportCaptureDirectory,
        issueScreenshotPaths,
      );
      await copyPageCaptures(
        checkpointProgressTracker.sharedAssetsDirectory,
        reportCaptureDirectory,
        pageCaptures,
      );
      await writeManifest(
        randomToken,
        pageCaptures.map(entry =>
          prefixReportPageCapturePaths(entry, ReportCheckpointAssetsDirectory),
        ),
        reportCaptureDirectory,
      );
      if (pageCaptures.length)
        retainedReportAssetFiles.add(`${PageCaptureRootDirectory}/domManifest.json`);
    } catch (error) {
      await itemsStore.cleanup();
      throw error;
    }
  } else {
    const allFiles = await extractFileNames(intermediateDatasetsPath);
    for (const file of allFiles) {
      try {
        const pageResults = await parseContentToJson(`${intermediateDatasetsPath}/${file}`);
        if (pageResults) {
          await pushResults(pageResults, allIssues, isCustomFlow, itemsStore);
        }
      } catch (flattenIssuesError: any) {
        consoleLogger.error(
          `[generateArtifacts] Error processing ${file}: ${flattenIssuesError?.stack || flattenIssuesError}`,
        );
      }
    }
  }

  flattenAndSortResults(allIssues, isCustomFlow);

  const labelKey = scanType.toLowerCase() === 'custom' ? 'CustomFlowLabel' : 'Label';
  const labelValue = allIssues.customFlowLabel || 'N/A';

  const checkpointScanActiveDurationMs = allIssues.activeScanDurationMs;
  const hasCheckpointScanActiveDuration = checkpointScanActiveDurationMs !== undefined;

  const scanWithoutResumeElapsedDurationMs =
    new Date(allIssues.endTime).getTime() - new Date(allIssues.startTime).getTime();

  const elapsedSeconds =
    (hasCheckpointScanActiveDuration
      ? checkpointScanActiveDurationMs
      : scanWithoutResumeElapsedDurationMs) / 1000;

  const scanDurationMessage = hasCheckpointScanActiveDuration
    ? `Total active scan time: ${formatScanDuration(checkpointScanActiveDurationMs)}`
    : `Elapsed Time: ${elapsedSeconds}s`;

  printMessage([
    'Scan Summary',
    `Oobee App Version: ${allIssues.oobeeAppVersion}`,
    '',
    `Site Name: ${allIssues.siteName}`,
    `URL: ${allIssues.urlScanned}`,
    `Pages Scanned: ${allIssues.totalPagesScanned}`,
    `Start Time: ${allIssues.startTime}`,
    `End Time: ${allIssues.endTime}`,
    scanDurationMessage,
    `Device: ${allIssues.deviceChosen}`,
    `Viewport: ${allIssues.viewport}`,
    `Scan Type: ${allIssues.scanType}`,
    `${labelKey}: ${labelValue}`,
    '',
    `Must Fix: ${allIssues.items.mustFix.rules.length} ${Object.keys(allIssues.items.mustFix.rules).length === 1 ? 'issue' : 'issues'} / ${allIssues.items.mustFix.totalItems} ${allIssues.items.mustFix.totalItems === 1 ? 'occurrence' : 'occurrences'}`,
    `Good to Fix: ${allIssues.items.goodToFix.rules.length} ${Object.keys(allIssues.items.goodToFix.rules).length === 1 ? 'issue' : 'issues'} / ${allIssues.items.goodToFix.totalItems} ${allIssues.items.goodToFix.totalItems === 1 ? 'occurrence' : 'occurrences'}`,
    `Manual Review Required: ${allIssues.items.needsReview.rules.length} ${Object.keys(allIssues.items.needsReview.rules).length === 1 ? 'issue' : 'issues'} / ${allIssues.items.needsReview.totalItems} ${allIssues.items.needsReview.totalItems === 1 ? 'occurrence' : 'occurrences'}`,
    `Passed: ${allIssues.items.passed.totalItems} ${allIssues.items.passed.totalItems === 1 ? 'occurrence' : 'occurrences'}`,
  ]);

  // move screenshots folder to report folders
  if (!checkpointProgressTracker) {
    moveElemScreenshots(randomToken, storagePath);
  }
  if (isCustomFlow) {
    createScreenshotsFolder(randomToken);
  }

  populateScanPagesDetail(allIssues);

  // Build htmlGroups in a second pass from disk-backed items
  // Disk space: 'passed' removed from this loop (no items stored in itemsStore for passed).
  // To revert, restore: ['mustFix', 'goodToFix', 'needsReview', 'passed']
  for (const category of ['mustFix', 'goodToFix', 'needsReview'] as const) {
    for (const rule of allIssues.items[category].rules) {
      for await (const entry of itemsStore.readRuleItems(category, rule.rule)) {
        buildHtmlGroups(rule, entry.items, entry.url);
      }
    }
  }

  allIssues.wcagPassPercentage = getWcagPassPercentage(
    allIssues.wcagViolations,
    allIssues.advancedScanOptionsSummaryItems.showEnableWcagAaa,
  );
  allIssues.progressPercentage = getProgressPercentage(
    allIssues.scanPagesDetail,
    allIssues.advancedScanOptionsSummaryItems.showEnableWcagAaa,
  );

  allIssues.issuesPercentage = await getIssuesPercentage(
    allIssues.scanPagesDetail,
    allIssues.advancedScanOptionsSummaryItems.showEnableWcagAaa,
    allIssues.advancedScanOptionsSummaryItems.disableOobee,
  );

  consoleLogger.info(`Site Name: ${allIssues.siteName}`);
  consoleLogger.info(`URL: ${allIssues.urlScanned}`);
  consoleLogger.info(`Pages Scanned: ${allIssues.totalPagesScanned}`);
  consoleLogger.info(`Start Time: ${allIssues.startTime}`);
  consoleLogger.info(`End Time: ${allIssues.endTime}`);
  consoleLogger.info(scanDurationMessage);
  consoleLogger.info(`Device: ${allIssues.deviceChosen}`);
  consoleLogger.info(`Viewport: ${allIssues.viewport}`);
  consoleLogger.info(`Scan Type: ${allIssues.scanType}`);
  consoleLogger.info(`Label: ${allIssues.customFlowLabel || 'N/A'}`);

  const getAxeImpactCount = (allIssues: AllIssues) => {
    const impactCount = {
      critical: 0,
      serious: 0,
      moderate: 0,
      minor: 0,
    };
    Object.values(allIssues.items).forEach(category => {
      if (category.totalItems > 0) {
        Object.values(category.rules).forEach(rule => {
          if (rule.axeImpact === 'critical') {
            impactCount.critical += rule.totalItems;
          } else if (rule.axeImpact === 'serious') {
            impactCount.serious += rule.totalItems;
          } else if (rule.axeImpact === 'moderate') {
            impactCount.moderate += rule.totalItems;
          } else if (rule.axeImpact === 'minor') {
            impactCount.minor += rule.totalItems;
          }
        });
      }
    });

    return impactCount;
  };

  if (process.env.OOBEE_VERBOSE) {
    const axeImpactCount = getAxeImpactCount(allIssues);
    const { items, startTime, endTime, ...rest } = allIssues;

    rest.critical = axeImpactCount.critical;
    rest.serious = axeImpactCount.serious;
    rest.moderate = axeImpactCount.moderate;
    rest.minor = axeImpactCount.minor;
  }

  await writeReportArtifacts({
    allIssues,
    scanHistory,
    storagePath,
    itemsStore,
    randomToken,
    generateJsonFiles,
    preferredBrowser,
  });

  // Flush pending background storage operations (metadata writes, lock-file ops)
  const storageClient = Configuration.getStorageClient();
  if (storageClient.teardown) {
    await storageClient.teardown();
  }

  // Gracefully drop the Dataset — releases handles cleanly. Per-phase request
  // queues (crawlee_rq_sitemap_*, crawlee_rq_domain) can't be enumerated here
  // by name; the rm below wipes their parent directory.
  try {
    const dataset = await Dataset.open('crawlee');
    await dataset.drop();
  } catch (error) {
    consoleLogger.info(`Dataset drop: ${error.message}`);
  }

  // Fallback rm — memory-storage@3.18 owns the layout:
  //   <storagePath>/{datasets,request_queues,key_value_stores}/
  for (const dir of ['datasets', 'request_queues', 'key_value_stores']) {
    try {
      await fs.promises.rm(path.join(storagePath, dir), { recursive: true, force: true });
    } catch {
      // Best-effort; already dropped via API or never created
    }
  }

  try {
    await fs.promises.rm(path.join(storagePath, 'pdfs'), { recursive: true, force: true });
  } catch (error) {
    consoleLogger.warn(`Unable to force remove pdfs folder: ${error.message}`);
  }

  // Generate scrubbed HTML Code Snippets
  const ruleIdJson = await createRuleIdJson(allIssues, itemsStore);

  // Clean up intermediate items files before zipping
  await itemsStore.cleanup();

  try {
    await sendWcagBreakdownToSentry(
      oobeeAppVersion,
      wcagOccurrencesMap,
      ruleIdJson,
      {
        entryUrl: urlScanned,
        scanType,
        browser: scanDetails.deviceChosen,
        email: scanDetails.nameEmail?.email,
        name: scanDetails.nameEmail?.name,
        scanSource: scanDetails.scanSource,
      },
      allIssues,
      pagesScanned.length,
    );
  } catch (error) {
    console.error('Error sending WCAG data to Sentry:', error);
  }

  // Take option if set
  if (typeof zip === 'string') {
    constants.cliZipFileName = zip;

    if (!zip.endsWith('.zip')) {
      constants.cliZipFileName += '.zip';
    }
  }

  // asgard-0001: confine relative names to storagePath (path.join would let
  // `../..` climb out); absolute paths are checked again inside zipResults.
  constants.cliZipFileName = resolveZipOutputPath(constants.cliZipFileName, storagePath);

  try {
    await fs.ensureDir(storagePath);

    await zipResults(
      constants.cliZipFileName,
      storagePath,
      checkpointDirectory,
      checkpointProgressTracker
        ? {
            reportAssetFiles: retainedReportAssetFiles,
          }
        : undefined,
    );

    const messageToDisplay = [
      `Report of this run is at ${constants.cliZipFileName}`,
      `Results directory is at ${storagePath}`,
    ];

    if (process.send && process.env.OOBEE_VERBOSE) {
      const zipFileNameMessage = {
        type: 'zipFileName',
        payload: `${constants.cliZipFileName}`,
      };
      const storagePathMessage = {
        type: 'storagePath',
        payload: `${storagePath}`,
      };

      process.send(JSON.stringify(storagePathMessage));

      process.send(JSON.stringify(zipFileNameMessage));
    }

    printMessage(messageToDisplay);
  } catch (error) {
    printMessage([`Error in zipping results: ${error}`]);
    if (checkpointProgressTracker) {
      throw error;
    }
  }

  if (process.env.RUNNING_FROM_PH_GUI || process.env.OOBEE_VERBOSE)
    console.log('Report generated successfully');

  return ruleIdJson;
};

export {
  writeHTML,
  compressJsonFileStreaming,
  convertItemsToReferences,
  flattenAndSortResults,
  populateScanPagesDetail,
  sendWcagBreakdownToSentry,
  getWcagPassPercentage,
  getProgressPercentage,
  getIssuesPercentage,
  itemTypeDescription,
  oobeeAiHtmlETL,
  oobeeAiRules,
  formatAboutStartTime,
};

export default generateArtifacts;
