import path from 'node:path';
import { rm, stat } from 'node:fs/promises';
import constants from '../constants/constants.js';
import { getScreenToScan } from '../constants/common.js';
import generateArtifacts, { type PageInfo } from '../mergeAxeResults.js';
import { getStoragePath } from '../utils.js';
import { getLanguage, setLanguage } from '../i18n/index.js';
import { consoleLogger } from '../logs.js';
import { CheckpointProgressTracker } from './checkpointProgressTracker.js';
import type { LocalCheckpoint } from './restoreLocalCheckpoint.js';

/** Rebuild reports from published findings without restoring or running a crawler. */
export async function generateReportsFromCheckpoint(
  checkpoint: LocalCheckpoint,
  outputRoot?: string,
  nameEmail?: string,
): Promise<string> {
  const { configuration, checkpointMetadata, checkpointSnapshotDirectory } = checkpoint;
  const options = configuration.scanOptions;
  const randomToken = configuration.initialRunToken;

  const reportDirectory = outputRoot
    ? path.resolve(outputRoot, randomToken)
    : (configuration.reportDirectory ??
      path.resolve(options.exportDirectory ?? path.join(process.cwd(), 'results'), randomToken));

  const previous = {
    exportDirectory: constants.exportDirectory,
    sitemapFetchedLinks: constants.sitemapFetchedLinks,
    cliZipFileName: constants.cliZipFileName,
  };
  const previousStorageDirectory = process.env.CRAWLEE_STORAGE_DIR;
  const previousWebsiteTag = process.env.OOBEE_TAGGED_WEBSITE;
  const previousLanguage = getLanguage();

  const progress = CheckpointProgressTracker.openReadOnly(
    configuration.scanId,
    checkpointSnapshotDirectory,
  );

  try {
    constants.exportDirectory = reportDirectory;
    constants.cliZipFileName = 'oobee-scan-results.zip';
    constants.sitemapFetchedLinks = checkpoint.discoveryQueueSnapshot.sitemapFetchSummary ?? null;
    process.env.CRAWLEE_STORAGE_DIR = reportDirectory;

    if (options.websiteTag) {
      process.env.OOBEE_TAGGED_WEBSITE = options.websiteTag;
    }

    setLanguage(options.lang);

    const pagesScanned: PageInfo[] = [];
    const pagesNotScanned: PageInfo[] = [];

    for (const page of progress.getPages()) {
      if (page.status === 'scanned') {
        const findings = await progress.readFindings(page);

        pagesScanned.push({
          url: page.url,
          actualUrl: page.actual_url || page.url,
          pageTitle: findings.pageTitle,
        });
      } else if (page.status === 'failed' || page.status === 'excluded') {
        pagesNotScanned.push({
          url: page.url,
          actualUrl: page.actual_url || page.url,
          pageTitle: '',
          httpStatusCode: page.http_status ?? 0,
          metadata: page.reason ?? '',
        });
      }
    }

    consoleLogger.info(
      `Regenerating checkpoint reports: scanId=${configuration.scanId}, checkpointId=${checkpointMetadata.checkpointId}, ` +
        `scanned=${pagesScanned.length}, reportDirectory=${reportDirectory}; no pages will be scanned.`,
    );

    const [name, email] = nameEmail?.split(':') ?? [];

    // The shared PDF writer can log a failure and return. A previous PDF must
    // not make this recovery attempt appear successful.
    const pdfPath = path.join(reportDirectory, 'summary.pdf');

    await rm(pdfPath, { force: true });

    await generateArtifacts(
      randomToken,
      configuration.entryUrl,
      options.scanner,
      getScreenToScan(options.deviceChosen, options.customDevice, options.viewportWidth),
      pagesScanned,
      pagesNotScanned,
      options.customFlowLabel || 'None',
      undefined,
      {
        startTime: progress.getScanStartedAt() ?? new Date(configuration.createdAt),
        endTime: new Date(checkpointMetadata.createdAt),
        deviceChosen: options.deviceChosen,
        isIncludeScreenshots: options.additional !== 'none',
        isAllowSubdomains: options.strategy,
        isEnableCustomChecks: options.ruleset,
        isEnableWcagAaa: options.ruleset,
        isSlowScanMode: options.specifiedMaxConcurrency,
        isAdhereRobots: options.followRobots,
        ...(nameEmail && { nameEmail: { name, email } }),
      },
      options.zip,
      options.generateJsonFiles,
      options.browserToRun,
      progress,
      configuration.checkpoint.directory,
    );

    const pdf = await stat(pdfPath).catch(() => undefined);

    if (!pdf?.isFile() || pdf.size === 0) {
      throw new Error(
        'Checkpoint report recovery failed: summary.pdf was not generated. Check the PDF browser logs.',
      );
    }

    consoleLogger.info(
      `Checkpoint reports generated: scanId=${configuration.scanId}, checkpointId=${checkpointMetadata.checkpointId}, ` +
        `activeScanDurationMs=${progress.getActiveScanDurationMs()}, reportDirectory=${reportDirectory}.`,
    );

    return getStoragePath(randomToken);
  } finally {
    progress.close();
    Object.assign(constants, previous);
    setLanguage(previousLanguage);

    if (previousStorageDirectory === undefined) {
      delete process.env.CRAWLEE_STORAGE_DIR;
    } else {
      process.env.CRAWLEE_STORAGE_DIR = previousStorageDirectory;
    }

    if (previousWebsiteTag === undefined) {
      delete process.env.OOBEE_TAGGED_WEBSITE;
    } else {
      process.env.OOBEE_TAGGED_WEBSITE = previousWebsiteTag;
    }
  }
}
