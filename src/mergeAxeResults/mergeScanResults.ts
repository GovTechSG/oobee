import constants, { ScannerTypes } from '../constants/constants.js';
import itemTypeDescription from '../constants/itemTypeDescription.js';
import {
  flattenAndSortResults,
  formatAboutStartTime,
  getIssuesPercentage,
  getProgressPercentage,
  getWcagPassPercentage,
} from '../mergeAxeResults.js';
import { buildHtmlGroups } from './itemReferences.js';
import populateScanPagesDetail from './scanPages.js';
import type { AllIssues, ItemsInfo, PageInfo, RuleInfo, ScanHistoryDetails } from './types.js';

const categories = ['mustFix', 'goodToFix', 'needsReview', 'passed'] as const;
type CategoryName = (typeof categories)[number];
type JsonObject = Record<string, unknown>;

export type ScanResultPair = {
  scanData: JsonObject;
  scanItems: JsonObject;
  scanHistory?: ScanHistoryDetails;
};

export type MergeMetadata = {
  duplicatePolicy: 'latest-scan-end-time';
  timestampTieBreak: 'later-input';
  sources: { inputIndex: number; startTime: string; endTime: string }[];
  passedDetailsComplete: boolean;
  passedCountsComplete: boolean;
  missingPassedCountUrls: string[];
  missingPassedDetailUrls: string[];
  warnings: string[];
};

export type MergedScanResults = {
  scanHistory?: ScanHistoryDetails;
  scanData: JsonObject & {
    startTime: string;
    endTime: string;
    pagesScanned: PageInfo[];
    pagesNotScanned: PageInfo[];
    totalPagesScanned: number;
    totalPagesNotScanned: number;
    totalItems: number;
    mergeMetadata: MergeMetadata;
  };
  scanItems: AllIssues['items'] & { oobeeAppVersion: string };
};

type Source = {
  inputIndex: number;
  startTime: Date;
  endTime: Date;
  data: JsonObject;
  rules: Record<CategoryName, RuleInfo[]>;
  scanned: Map<string, PageInfo>;
  unscanned: Map<string, PageInfo>;
  passedCountUrls: Set<string>;
  passedDetailUrls: Set<string>;
};

function object(value: unknown, location: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Expected an object at ${location}.`);
  }

  return value as JsonObject;
}

function date(value: unknown, location: string): Date {
  const result = typeof value === 'string' || value instanceof Date ? new Date(value) : undefined;

  if (!result || !Number.isFinite(result.getTime())) {
    throw new Error(`Invalid date at ${location}.`);
  }

  return result;
}

function page(value: unknown, location: string): PageInfo {
  const entry = object(value, location);

  if (typeof entry.url !== 'string' || !entry.url.trim()) {
    throw new Error(`Missing URL at ${location}.`);
  }

  return {
    ...entry,
    url: entry.url,
    actualUrl: typeof entry.actualUrl === 'string' ? entry.actualUrl : entry.url,
    pageTitle: typeof entry.pageTitle === 'string' ? entry.pageTitle : entry.url,
  };
}

function pages(value: unknown, location: string): Map<string, PageInfo> {
  if (!Array.isArray(value)) {
    throw new Error(`Expected a page array at ${location}.`);
  }

  return new Map(
    value.map((entry, index) => {
      const normalized = page(entry, `${location}[${index}]`);
      return [normalized.url, normalized];
    }),
  );
}

function entries(value: unknown, location: string): [string, JsonObject][] {
  return Object.entries(
    object(
      Array.isArray(value) ? { ...value } : value,
      location,
    ),
  ).map(
    ([key, entry]) => [key, object(entry, `${location}.${key}`)],
  );
}

function rules(value: unknown, category: CategoryName, location: string): RuleInfo[] {
  const raw = object(value, location);
  const seenRules = new Set<string>();

  return entries(
    raw.rules,
    `${location}.rules`,
  ).map(([key, entry]) => {
    const ruleId = typeof entry.rule === 'string' && entry.rule ? entry.rule : key;

    if (Array.isArray(raw.rules) && !entry.rule) {
      throw new Error(`Missing rule ID at ${location}.rules.${key}.`);
    }

    if (seenRules.has(ruleId)) {
      throw new Error(`Duplicate rule ID ${ruleId} at ${location}.`);
    }

    seenRules.add(ruleId);

    if (
      !Array.isArray(entry.conformance) ||
      !entry.conformance.every(tag => typeof tag === 'string')
    ) {
      throw new Error(`Invalid conformance for ${ruleId} at ${location}.`);
    }

    const affected = entries(entry.pagesAffected, `${location}.${ruleId}.pagesAffected`).map(
      ([url, affectedPage]) => {
        const normalized = page(
          Array.isArray(entry.pagesAffected) ? affectedPage : { url, ...affectedPage },
          location,
        );

        if (affectedPage.items !== undefined && !Array.isArray(affectedPage.items)) {
          throw new Error(`Invalid items for ${ruleId} on ${normalized.url}.`);
        }

        const items = affectedPage.items as ItemsInfo[] | undefined;

        if (category !== 'passed' && !items) {
          throw new Error(
            `Full scanItems findings are required for ${ruleId} on ${normalized.url}; summary/light payloads cannot be merged.`,
          );
        }

        items?.forEach((item, index) => object(item, `${location}.${ruleId}.items[${index}]`));
        const count = items?.length ?? affectedPage.itemsCount;

        if (!Number.isSafeInteger(count) || Number(count) < 0) {
          throw new Error(`Missing or invalid item count for ${ruleId} on ${normalized.url}.`);
        }

        return {
          ...normalized,
          itemsCount: Number(count),
        };
      },
    );
    return {
      rule: ruleId,
      description: typeof entry.description === 'string' ? entry.description : ruleId,
      axeImpact: typeof entry.axeImpact === 'string' ? entry.axeImpact : '',
      helpUrl: typeof entry.helpUrl === 'string' ? entry.helpUrl : '',
      conformance: [...entry.conformance] as string[],
      totalItems: 0,
      pagesAffectedCount: 0,
      pagesAffected: [
        ...new Map(affected.map(item => [item.url, item])).values(),
      ],
    };
  });
}

/** Current exports omit passed items but retain per-page/per-rule counts here. */
function restorePassedCounts(source: Source): void {
  const detail = source.data.scanPagesDetail as
    | { pagesAffected?: unknown[]; pagesNotAffected?: unknown[] }
    | undefined;
  const summaries = [...(detail?.pagesAffected ?? []), ...(detail?.pagesNotAffected ?? [])];
  const byRule = new Map<string, RuleInfo>();

  for (const raw of summaries) {
    const summary = object(raw, 'scanData.scanPagesDetail');

    if (typeof summary.url !== 'string' || !source.scanned.has(summary.url)) {
      continue;
    }

    if (!Array.isArray(summary.typesOfIssues)) {
      continue;
    }

    const passed = summary.typesOfIssues.map(value =>
      object(value, 'scanPagesDetail.typesOfIssues'),
    );
    const valid = passed.every(
      value =>
        typeof value.ruleId === 'string' &&
        Number.isSafeInteger(value.occurrencesPassed) &&
        Number(value.occurrencesPassed) >= 0 &&
        Array.isArray(value.wcagConformance) &&
        value.wcagConformance.every(tag => typeof tag === 'string'),
    );
    const total = passed.reduce((sum, value) => sum + Number(value.occurrencesPassed), 0);

    if (!valid || total !== summary.totalOccurrencesPassed) {
      continue;
    }

    // A duplicate summary for the same URL is not another set of findings.
    if (source.passedCountUrls.has(summary.url)) {
      continue;
    }

    source.passedCountUrls.add(summary.url);
    for (const value of passed) {
      const count = Number(value.occurrencesPassed);
      if (!count) {
        continue;
      }

      const ruleId = value.ruleId as string;
      const rule = byRule.get(ruleId) ?? {
        rule: ruleId,
        description: ruleId,
        axeImpact: '',
        helpUrl: '',
        conformance: [...(value.wcagConformance as string[])],
        totalItems: 0,
        pagesAffectedCount: 0,
        pagesAffected: [],
      };
      rule.pagesAffected.push({ ...source.scanned.get(summary.url)!, itemsCount: count });
      byRule.set(ruleId, rule);
    }
  }

  source.rules.passed = [...byRule.values()];
}

function normalize(pair: ScanResultPair, inputIndex: number): Source {
  const data = object(pair?.scanData, `results[${inputIndex}].scanData`);
  const items = object(pair?.scanItems, `results[${inputIndex}].scanItems`);

  if (data.isCustomFlow || data.scanType === ScannerTypes.CUSTOM) {
    throw new Error(
      'Custom-flow result merging requires step identity and is not supported by this URL-based merger.',
    );
  }

  const source: Source = {
    inputIndex,
    data,
    startTime: date(data.startTime, `results[${inputIndex}].scanData.startTime`),
    endTime: date(data.endTime, `results[${inputIndex}].scanData.endTime`),
    scanned: pages(data.pagesScanned, 'scanData.pagesScanned'),
    unscanned: pages(data.pagesNotScanned, 'scanData.pagesNotScanned'),
    rules: Object.fromEntries(
      categories.map(category => [
        category,
        category === 'passed' && items[category] === undefined
          ? []
          : rules(items[category], category, `scanItems.${category}`),
      ]),
    ) as Source['rules'],
    passedCountUrls: new Set(),
    passedDetailUrls: new Set(),
  };

  if (source.endTime < source.startTime) {
    throw new Error(`Scan end precedes start in results[${inputIndex}].`);
  }

  for (const category of categories) {
    for (const rule of source.rules[category]) {
      for (const affected of rule.pagesAffected) {
        if (!source.scanned.has(affected.url)) {
          throw new Error(`Findings reference an unscanned URL: ${affected.url}.`);
        }
      }
    }
  }

  if (items.passed === undefined) {
    restorePassedCounts(source);
  } else {
    const previousMerge = data.mergeMetadata as MergeMetadata | undefined;
    for (const url of source.scanned.keys()) {
      if (previousMerge?.missingPassedCountUrls?.includes(url)) {
        continue;
      }

      source.passedCountUrls.add(url);

      if (
        !previousMerge?.missingPassedDetailUrls?.includes(url) &&
        source.rules.passed.every(rule =>
          rule.pagesAffected.every(
            affected => affected.url !== url || Array.isArray(affected.items),
          ),
        )
      ) {
        source.passedDetailUrls.add(url);
      }
    }
  }
  return source;
}

function gradingSettings(data: JsonObject): string {
  const options = (data.advancedScanOptionsSummaryItems ?? {}) as Record<string, unknown>;
  const viewport = (
    data.cypressScanAboutMetadata as AllIssues['cypressScanAboutMetadata'] | undefined
  )?.viewport;

  return JSON.stringify([
    data.deviceChosen ?? 'Desktop',
    data.viewport ?? data.deviceChosen ?? 'Desktop',
    viewport?.width,
    viewport?.height,
    !!options.showEnableCustomChecks,
    !!options.showEnableWcagAaa,
    !!options.disableOobee,
  ]);
}

/** Merge full report pairs by exact requested URL, without reading or writing files. */
export async function mergeScanResults(
  results: readonly ScanResultPair[],
): Promise<MergedScanResults> {
  if (!Array.isArray(results) || !results.length) {
    throw new Error('At least one scanData / scanItems pair is required.');
  }

  const sources = results
    .map(normalize)
    .sort((a, b) => a.endTime.getTime() - b.endTime.getTime() || a.inputIndex - b.inputIndex);
  const latest = sources[sources.length - 1];

  if (sources.some(source => gradingSettings(source.data) !== gradingSettings(latest.data))) {
    throw new Error(
      'Cannot merge results with different devices, viewports or enabled check settings.',
    );
  }

  const selected = new Map<string, { source: Source; page: PageInfo; scanned: boolean }>();

  for (const source of sources) {
    for (const [url, saved] of source.unscanned)
      selected.set(url, { source, page: saved, scanned: false });
    // Within one report, an accepted success wins over failed attempts for that URL.
    for (const [url, saved] of source.scanned)
      selected.set(url, { source, page: saved, scanned: true });
  }

  const pagesScanned = [...selected.values()]
    .filter(value => value.scanned)
    .map(value => structuredClone(value.page));
  const pagesNotScanned = [...selected.values()]
    .filter(value => !value.scanned)
    .map(value => structuredClone(value.page));
  const createEmptyCategory = (category: CategoryName): AllIssues['items'][CategoryName] => ({
    description: itemTypeDescription[category],
    totalItems: 0,
    totalRuleIssues: 0,
    rules: [],
  });
  const items: AllIssues['items'] = {
    mustFix: createEmptyCategory('mustFix'),
    goodToFix: createEmptyCategory('goodToFix'),
    needsReview: createEmptyCategory('needsReview'),
    passed: createEmptyCategory('passed'),
  };
  const issuesByUrl = new Map(pagesScanned.map(saved => [saved.url, new Set<string>()]));

  for (const category of categories) {
    const byRule = new Map<string, RuleInfo>();

    for (const source of sources) {
      for (const incoming of source.rules[category]) {
        const accepted = incoming.pagesAffected.filter(
          saved => {
            const selection = selected.get(saved.url);
            return selection?.source === source && selection.scanned;
          },
        );
        if (!accepted.length) continue;
        const existing = byRule.get(incoming.rule);
        const affected = [...(existing?.pagesAffected ?? []), ...structuredClone(accepted)];
        const rule = {
          ...incoming,
          pagesAffected: affected,
          conformance: [...new Set([...(existing?.conformance ?? []), ...incoming.conformance])],
          totalItems: affected.reduce((sum, saved) => sum + saved.itemsCount!, 0),
          pagesAffectedCount: affected.length,
        };
        for (const saved of accepted) {
          if (category !== 'passed') {
            issuesByUrl.get(saved.url)!.add(rule.rule);
          }
        }
        byRule.set(rule.rule, rule);
      }
    }
    items[category].rules = [...byRule.values()];
    if (category !== 'passed') {
      for (const rule of items[category].rules) {
        for (const saved of rule.pagesAffected) buildHtmlGroups(rule, saved.items!, saved.url);
      }
    }
    items[category].totalItems = items[category].rules.reduce(
      (sum, rule) => sum + rule.totalItems,
      0,
    );
    items[category].totalRuleIssues = items[category].rules.length;
  }
  const metadata = structuredClone(latest.data) as Partial<AllIssues>;
  // Independent scans have separate attempt sequences and WCAG baselines.
  if (sources.length > 1) delete metadata.resumeScanHistory;
  const allIssues: AllIssues = {
    ...metadata,
    storagePath: '',
    oobeeAi: metadata.oobeeAi ?? { htmlETL: null, rules: [] },
    siteName: metadata.siteName ?? '',
    urlScanned: metadata.urlScanned ?? '',
    scanType: metadata.scanType ?? ScannerTypes.WEBSITE,
    deviceChosen: metadata.deviceChosen ?? 'Desktop',
    viewport: metadata.viewport ?? metadata.deviceChosen ?? 'Desktop',
    formatAboutStartTime,
    isCustomFlow: false,
    customFlowLabel: metadata.customFlowLabel ?? '',
    isInspectPresetScan: metadata.isInspectPresetScan ?? false,
    inspectPresetScanDate: metadata.inspectPresetScanDate ?? '',
    oobeeAppVersion: metadata.oobeeAppVersion ?? '',
    cypressScanAboutMetadata: metadata.cypressScanAboutMetadata ?? {},
    wcagClauses: metadata.wcagClauses ?? {},
    startTime: new Date(Math.min(...sources.map(source => source.startTime.getTime()))),
    endTime: latest.endTime,
    pagesScanned,
    pagesNotScanned,
    totalPagesScanned: pagesScanned.length,
    totalPagesNotScanned: pagesNotScanned.length,
    items,
    totalItems: 0,
    topFiveMostIssues: pagesScanned.map(saved => ({
      url: saved.url,
      pageTitle: saved.pageTitle,
      totalIssues: issuesByUrl.get(saved.url)!.size,
      totalOccurrences: 0,
    })),
    topTenPagesWithMostIssues: [],
    topTenIssues: [],
    scanPagesDetail: {
      pagesAffected: [],
      pagesNotAffected: [],
      scannedPagesCount: 0,
      pagesNotScanned: [],
      pagesNotScannedCount: 0,
    },
    wcagLinks: constants.wcagLinks,
    wcagViolations: [
      ...new Set(
        [...items.mustFix.rules, ...items.goodToFix.rules].flatMap(rule =>
          rule.conformance.filter(tag => /wcag[0-9]{3,4}/.test(tag)),
        ),
      ),
    ],
    advancedScanOptionsSummaryItems: { ...metadata.advancedScanOptionsSummaryItems },
  };
  flattenAndSortResults(allIssues, false);
  populateScanPagesDetail(allIssues);
  const aaa = !!allIssues.advancedScanOptionsSummaryItems.showEnableWcagAaa;
  allIssues.wcagPassPercentage = getWcagPassPercentage(allIssues.wcagViolations, aaa);
  allIssues.progressPercentage = getProgressPercentage(allIssues.scanPagesDetail, aaa);
  allIssues.issuesPercentage = await getIssuesPercentage(
    allIssues.scanPagesDetail,
    aaa,
    !!allIssues.advancedScanOptionsSummaryItems.disableOobee,
  );
  const successes = [...selected.values()].filter(value => value.scanned);
  const missingPassedCountUrls = successes
    .filter(value => !value.source.passedCountUrls.has(value.page.url))
    .map(value => value.page.url);
  const missingPassedDetailUrls = successes
    .filter(value => !value.source.passedDetailUrls.has(value.page.url))
    .map(value => value.page.url);
  const passedDetailsComplete = !missingPassedDetailUrls.length;
  const mergeMetadata: MergeMetadata = {
    duplicatePolicy: 'latest-scan-end-time',
    timestampTieBreak: 'later-input',
    sources: sources.map(source => ({
      inputIndex: source.inputIndex,
      startTime: source.startTime.toISOString(),
      endTime: source.endTime.toISOString(),
    })),
    passedDetailsComplete,
    passedCountsComplete: !missingPassedCountUrls.length,
    missingPassedCountUrls,
    missingPassedDetailUrls,
    warnings: [
      ...(!passedDetailsComplete
        ? [
            'Some passed item details were omitted by the source exports; retained counts do not reconstruct those items.',
          ]
        : []),
      ...(missingPassedCountUrls.length
        ? [
            'Passed counts are unavailable for some retained pages; totalItems includes only known occurrences.',
          ]
        : []),
    ],
  };

  const {
    items: mergedItems,
    formatAboutStartTime: _format,
    ...scanData
  } = allIssues;

  return {
    ...(sources.length === 1 && metadata.resumeScanHistory && results[0].scanHistory
      ? { scanHistory: results[0].scanHistory }
      : {}),
    scanData: {
      ...scanData,
      startTime: allIssues.startTime.toISOString(),
      endTime: allIssues.endTime.toISOString(),
      mergeMetadata,
    },
    scanItems: { ...mergedItems, oobeeAppVersion: String(latest.data.oobeeAppVersion ?? '') },
  };
}
