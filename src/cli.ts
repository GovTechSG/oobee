#!/usr/bin/env node
import { createRequire } from 'module';
import type _yargsType from 'yargs';
import { hideBin } from 'yargs/helpers';
import printMessage from './printMessage.js';
import { devices } from 'playwright';
import { fileURLToPath } from 'url';
import path from 'path';
import {
  setHeadlessMode,
  getVersion,
  getStoragePath,
  listenForCleanUp,
  cleanUpAndExit,
} from './utils.js';
import {
  checkUrl,
  prepareData,
  getFileSitemap,
  validEmail,
  validName,
  getScreenToScan,
  validateDirPath,
  validateFilePath,
  validateCustomFlowLabel,
  isRefusedRedirectTarget,
  pinRedirectTargetVerdict,
  getUrlCheckMessage,
} from './constants/common.js';
import constants, { ResumeScanRequestMode, ScannerTypes } from './constants/constants.js';
import { cliOptions, messageOptions } from './constants/cliFunctions.js';
import combineRun from './combine.js';
import {
  getOperatorHeaderScope,
  hasCredentialHeaders,
  makeHeaderScopeMatcher,
  splitAuthHeaders,
} from './crawlers/commonCrawlerFunc.js';
import { Answers } from './index.js';
import { consoleLogger } from './logs.js';
import { buildResumeRequest, validateResumeScanOptions, type ResumeCliArgs, type ResumeRequest } from './resume/configuration/resumeScanRequest.js';
import { initializeScanState } from './resume/configuration/savedScanConfiguration.js';
import type { LocalCheckpoint } from './resume/restoreLocalCheckpoint.js';

import { getLanguage, setLanguage } from './i18n/index.js';
import {
  initCliLanguage,
  tc,
  getLocalizedCliOptions,
  getCliUsage,
  getCliExamplesEpilogue,
  getYargsLocale,
} from './i18n/cli.js';

type ParsedCliOptions = Answers & {
  'regenerate-reports'?: boolean;
};

const appVersion = getVersion();
const rawArgv = hideBin(process.argv);
// CLI text (help, validation messages) follows --lang / OOBEE_LANG, else the
// terminal/OS language. Decided before yargs builds the help text.
initCliLanguage(rawArgv);
// Use yargs' CommonJS build: its platform shim measures text with
// string-width, so Japanese (double-width) help wraps to the terminal width
// and English lines wrap at word boundaries. The ESM shim counts code points,
// which overflows Japanese lines and splits English words mid-token.
const _yargs = createRequire(import.meta.url)('yargs') as typeof _yargsType;
const yargs = _yargs(rawArgv);
let resumeRequest: ResumeRequest | undefined;
const localizedCliOptions = getLocalizedCliOptions();

const options = yargs
  .version(false)
  .locale(getYargsLocale())
  .detectLocale(false)
  .usage(getCliUsage(appVersion))
  .strictOptions(true)
  .options({
    ...localizedCliOptions,
    // The scanner is always required; resume can load the saved URL.
    u: { ...localizedCliOptions.u, demandOption: false },
  })
  .check(argvs => {
    resumeRequest = buildResumeRequest(argvs as unknown as ResumeCliArgs);

    const hasReportRegenerationOutsideResume =
      argvs['regenerate-reports'] && resumeRequest?.mode !== ResumeScanRequestMode.ResumeScan;

    if (hasReportRegenerationOutsideResume) {
      throw new Error(tc('messages.regenerateReportsResumeOnly'));
    }

    const cliOptionsAllowedToBeOmittedForResume = new Set(
      resumeRequest?.mode === ResumeScanRequestMode.ResumeScan ? ['u'] : [],
    );

    const missingRequiredCliOptions = Object.entries(cliOptions)
      .filter(
        ([optionName, optionDefinition]) =>
          optionDefinition.demandOption &&
          !cliOptionsAllowedToBeOmittedForResume.has(optionName) &&
          argvs[optionName] === undefined,
      )
      .map(([optionName]) => optionName);

    if (missingRequiredCliOptions.length) {
      throw new Error(
        tc(
          missingRequiredCliOptions.length > 1
            ? 'messages.missingRequiredArguments'
            : 'messages.missingRequiredArgument',
          { arguments: missingRequiredCliOptions.join(', ') },
        ),
      );
    }

    return true;
  })
  .epilogue(getCliExamplesEpilogue())
  .coerce('d', option => {
    const device = devices[option];
    if (!device && option !== 'Desktop' && option !== 'Mobile') {
      printMessage([tc('messages.invalidDevice')], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('w', option => {
    if (!option || Number.isNaN(option)) {
      printMessage([tc('messages.invalidViewportNumber')], messageOptions);
      cleanUpAndExit(1);
    } else if (option < 320 || option > 1080) {
      printMessage([tc('messages.invalidViewportRange')], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('p', option => {
    if (!Number.isInteger(option) || Number(option) <= 0) {
      printMessage([tc('messages.invalidMaxPages')], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('t', option => {
    if (!Number.isInteger(option) || Number(option) <= 0) {
      printMessage([tc('messages.invalidConcurrency')], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('k', nameEmail => {
    if (nameEmail.indexOf(':') === -1) {
      printMessage([tc('messages.nameEmailFormat')], messageOptions);
      cleanUpAndExit(1);
    }
    const [name, email] = nameEmail.split(':');
    if (name === '' || name === undefined || name === null) {
      printMessage([tc('messages.nameRequired')], messageOptions);
      cleanUpAndExit(1);
    }
    if (!validName(name)) {
      printMessage([tc('messages.invalidName')], messageOptions);
      cleanUpAndExit(1);
    }
    if (!validEmail(email)) {
      printMessage([tc('messages.invalidEmail')], messageOptions);
      cleanUpAndExit(1);
    }
    return nameEmail;
  })
  .coerce('e', option => {
    const validationErrors = validateDirPath(option);
    if (validationErrors) {
      printMessage([tc('messages.invalidExportDir', { errors: validationErrors })], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('x', option => {
    const filename = fileURLToPath(import.meta.url);
    const dirname = `${path.dirname(filename)}/../`; // check in the parent of dist directory

    try {
      return validateFilePath(option, dirname);
    } catch (err) {
      printMessage([tc('messages.invalidBlacklist', { error: String(err) })], messageOptions);
      cleanUpAndExit(1);
    }
  })
  .coerce('i', option => {
    const { choices = [] } = cliOptions.i;
    if (!choices.includes(option)) {
      printMessage([tc('messages.invalidFileTypes', { choices: choices.join(', ') })], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('j', option => {
    const { isValid, errorMessage } = validateCustomFlowLabel(option);
    if (!isValid) {
      printMessage([errorMessage ?? 'Invalid custom flow label.'], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('a', option => {
    const { choices = [] } = cliOptions.a;
    if (!choices.includes(option)) {
      printMessage([tc('messages.invalidAdditional', { choices: choices.join(', ') })], messageOptions);
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('q', option => {
    try {
      JSON.parse(option);
    } catch {
      // default to empty object
      return '{}';
    }
    return option;
  })
  .coerce('m', option => {
    return option;
  })
  .check(argvs => {
    if (argvs.scanner === ScannerTypes.CUSTOM && argvs.maxpages) {
      throw new Error(tc('messages.maxPagesNotCustom'));
    }
    return true;
  })
  .check(argvs => {
    if (resumeRequest?.mode === ResumeScanRequestMode.ResumeScan) return true;
    const scanner = String(argvs.scanner ?? '');

    if (argvs.strategy && scanner !== ScannerTypes.WEBSITE && scanner !== ScannerTypes.CUSTOM && scanner !== ScannerTypes.INTELLIGENT && scanner !== ScannerTypes.SITEMAP && scanner !== ScannerTypes.LOCALFILE) {
      throw new Error(tc('messages.strategyScanTypes'));
    }
    if (argvs.strategy === 'ignore' && scanner !== ScannerTypes.SITEMAP) {
      throw new Error(tc('messages.strategyIgnoreSitemapOnly'));
    }
    return true;
  })
  .coerce('l', option => {
    const duration = Number(option);
    if (isNaN(duration) || duration < 0) {
      printMessage([tc('messages.invalidScanDuration')], messageOptions);
      cleanUpAndExit(1);
    }
    return duration;
  })
  .check(argvs => {
    if (resumeRequest?.mode === ResumeScanRequestMode.ResumeScan) return true;
    if (argvs.scanner !== ScannerTypes.WEBSITE && argvs.scanner !== ScannerTypes.CUSTOM && argvs.scanner !== ScannerTypes.INTELLIGENT && argvs.scanner !== ScannerTypes.SITEMAP && argvs.scanner !== ScannerTypes.LOCALFILE && argvs.strategy) {
      throw new Error(tc('messages.strategyScanTypes'));
    }
    if (argvs.strategy === 'ignore' && argvs.scanner !== ScannerTypes.SITEMAP) {
      throw new Error(tc('messages.strategyIgnoreSitemapOnly'));
    }
    return true;
  })
  .conflicts('d', 'w')
  .parse() as unknown as ParsedCliOptions;

setLanguage((options as any).lang ?? process.env.OOBEE_LANG);

if (options.websiteTag) {
  process.env.OOBEE_TAGGED_WEBSITE = options.websiteTag;
}

const scanInit = async (argvs: Answers, restoredCheckpoint?: LocalCheckpoint): Promise<string | undefined> => {
  const updatedArgvs = { ...argvs };
  // Resume restores the original report/axe language with the saved scan settings.
  setLanguage(updatedArgvs.lang ?? process.env.OOBEE_LANG);

  // Cannot use data.browser and data.isHeadless as the connectivity check comes first before prepareData
  setHeadlessMode(updatedArgvs.browserToRun, updatedArgvs.headless);
  const statuses = constants.urlCheckStatuses;

  let data;
  try {
    data = await prepareData(updatedArgvs);

    const shouldReuseSavedReportDirectory = restoredCheckpoint !== undefined && !options.exportDirectory;

    if (shouldReuseSavedReportDirectory) {
      constants.exportDirectory = restoredCheckpoint.configuration.reportDirectory;
    }
  } catch (e) {
    const errorDetails = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
    consoleLogger.error(`Error preparing data: ${errorDetails}`);
    await cleanUpAndExit(1);
    return;
  }

  // Executes cleanUp script if error encountered
  listenForCleanUp(data.randomToken);

  // A validated local-sitemap checkpoint already contains its complete URL list.
  // Replacement tasks need not recreate the previous attempt's source XML/TXT.
  const canReuseSavedLocalSitemap =
    restoredCheckpoint?.configuration.scanOptions.scanner === ScannerTypes.LOCALFILE &&
    Boolean(restoredCheckpoint.discoveryQueueSnapshot.sitemapFetchSummary);

  const res = canReuseSavedLocalSitemap ?
    {
      status: statuses.success.code,
      url: data.entryUrl,
      httpStatus: undefined
    } : await checkUrl(
      data.type,
      data.entryUrl,
      data.browser,
      data.userDataDirectory ?? '',
      data.playwrightDeviceDetailsObject,
      data.extraHTTPHeaders,
      data.fileTypes,
    );

  if (res.httpStatus)
    consoleLogger.info(`Connectivity Check HTTP Response Code: ${res.httpStatus}`);

  if (res.status === statuses.success.code) {
    // Keep browser-resolved URL as entryUrl for downstream scan metadata/events
    // on non-custom scans.
    if (data.type !== ScannerTypes.CUSTOM) {
      // asgard-0001: defence in depth — never adopt a redirect-resolved seed
      // that pivots a public entry URL onto an internal/metadata address.
      if (res.url !== data.entryUrl && (await isRefusedRedirectTarget(data.entryUrl, res.url))) {
        const msg = 'Refusing to scan: entry URL redirected to an internal/metadata address.';
        printMessage([msg], messageOptions);
        consoleLogger.info(msg);
        cleanUpAndExit(statuses.systemError.code);
        return;
      }
      // Crawlers bind credentials to data.url, so adopting a redirect target
      // outside the entry's header scope (another site, or https -> http)
      // would hand the operator's credentials to that host.
      const headerScope = getOperatorHeaderScope();
      const inCredentialScope = makeHeaderScopeMatcher(
        data.entryUrl,
        headerScope === 'origin' ? 'origin' : 'site',
      );
      // Authorization is bound to the exact entry origin, so a redirect to
      // another origin (even same-site) must not inherit it.
      const hasAuthorization = Boolean(splitAuthHeaders(data.extraHTTPHeaders).authHeader);
      const sameOrigin = (() => {
        try {
          return new URL(res.url).origin === new URL(data.entryUrl).origin;
        } catch {
          return false;
        }
      })();
      if (
        res.url !== data.entryUrl &&
        hasCredentialHeaders(data.extraHTTPHeaders) &&
        (!inCredentialScope(res.url) || (hasAuthorization && !sameOrigin))
      ) {
        const msg =
          'Refusing to scan: entry URL redirected to a different site or origin while credentials are configured. Scan the final URL directly instead.';
        printMessage([msg], messageOptions);
        consoleLogger.info(`${msg} (${res.url})`);
        cleanUpAndExit(statuses.systemError.code);
        return;
      }
      await pinRedirectTargetVerdict(data.entryUrl, res.url);
      data.entryUrl = res.url;
      data.url = res.url;
    }
    if (process.env.OOBEE_VALIDATE_URL) {
      consoleLogger.info('Url is valid');
      cleanUpAndExit(0, data.randomToken);
      return;
    }
    // fall through (continue normal flow after success)
  } else {
    printMessage([getUrlCheckMessage(res.status, res.httpStatus)], messageOptions);
    consoleLogger.info(getUrlCheckMessage(res.status, res.httpStatus, 'en'));
    cleanUpAndExit(res.status);
    return;
  }

  if (process.env.OOBEE_VERBOSE) {
    const randomTokenMessage = {
      type: 'randomToken',
      payload: `${data.randomToken}`,
    };
    if (process.send) {
      process.send(JSON.stringify(randomTokenMessage));
    }
  }

  const screenToScan = getScreenToScan(data.deviceChosen, data.customDevice, data.viewportWidth);

  if (resumeRequest) {
    try {
      let state: Awaited<ReturnType<typeof initializeScanState>>;

      if (restoredCheckpoint) {
        const { restoreLocalCheckpoint } = await import('./resume/restoreLocalCheckpoint.js');

        await restoreLocalCheckpoint(restoredCheckpoint);

        state = {
          configuration: restoredCheckpoint.configuration,
          temporaryScanStateDirectory: restoredCheckpoint.temporaryScanStateDirectory,
        };
      } else if (resumeRequest.mode === ResumeScanRequestMode.StartNewScan) {
        state = await initializeScanState(resumeRequest, argvs, data, appVersion);
      } else {
        throw new Error('No local checkpoint loaded for resume.');
      }

      const {
        configuration,
        temporaryScanStateDirectory,
      } = state;

      // A fresh process must capture new pages using the original scan's settings.
      process.env.OOBEE_SAVE_DOM = configuration.pageCaptureOptions.saveDom ? '1' : '0';
      process.env.OOBEE_SAVE_PAGE_SCREENSHOT = configuration.pageCaptureOptions.savePageScreenshot ? '1' : '0';
      process.env.OOBEE_SAVE_COMPUTED_STYLES = configuration.pageCaptureOptions.saveComputedStyles ? '1' : '0';

      const { CheckpointScanPageProgressTracker } = await import('./resume/checkpointScanPageProgressTracker.js');

      data.checkpointProgressTracker = await CheckpointScanPageProgressTracker.open(
        configuration.scanId,
        temporaryScanStateDirectory,
        configuration.checkpoint.directory,
      );

      const { ScanDiscoveryQueue } = await import('./resume/pageDiscovery/scanDiscoveryQueue.js');

      data.scanDiscovery = await ScanDiscoveryQueue.open(
        configuration.scanId,
        temporaryScanStateDirectory,
        restoredCheckpoint?.discoveryQueueSnapshot.queues[0].name ??
          (configuration.scanOptions.scanner === ScannerTypes.INTELLIGENT
            ? 'crawlIntelligent-sitemap'
            : configuration.scanOptions.scanner === ScannerTypes.LOCALFILE
              ? 'crawlLocalFile'
              : configuration.scanOptions.scanner === ScannerTypes.SITEMAP
                ? 'crawlSitemap'
                : 'crawlDomain'),
        configuration.scanOptions.scanner === ScannerTypes.INTELLIGENT
          ? restoredCheckpoint?.discoveryQueueSnapshot.queues[1]?.name ?? 'crawlIntelligent-discovery'
          : undefined,
      );

      data.scanDiscovery.sitemapFetchSummary =
        restoredCheckpoint?.discoveryQueueSnapshot.sitemapFetchSummary;
      data.scanDiscovery.intelligentCrawl =
        restoredCheckpoint?.discoveryQueueSnapshot.intelligentCrawl;

      const { ScanCheckpointCoordinator } = await import('./resume/scanCheckpointCoordinator.js');

      data.scanCheckpoint = new ScanCheckpointCoordinator(
        configuration,
        data.checkpointProgressTracker,
        data.scanDiscovery,
        restoredCheckpoint?.checkpointMetadata.outcomeCount,
        restoredCheckpoint?.referencedAssetFiles,
        restoredCheckpoint?.checkpointMetadata.checkpointId,
      );

      consoleLogger.info(
        `Checkpointed scan ${restoredCheckpoint ? 'restored' : 'initialized'}: scanId=${configuration.scanId}, ` +
        `scanner=${configuration.scanOptions.scanner}, maxPages=${configuration.scanOptions.maxpages}, ` +
        `checkpointEveryOutcomes=${configuration.checkpointEveryOutcomes}, checkpointDirectory=${configuration.checkpoint.directory}.`,
      );

      consoleLogger.info(
        `Checkpoint storage ready: scanId=${configuration.scanId}, ` +
        `sharedAssetsDirectory=${data.checkpointProgressTracker.sharedAssetsDirectory}, ` +
        `temporaryScanStateDirectory=${temporaryScanStateDirectory}, progressDatabasePath=${path.join(temporaryScanStateDirectory, 'progress.sqlite')}, ` +
        `discoveryStorageDirectory=${data.scanDiscovery.storageDirectory}, discoveryStatePath=${data.scanDiscovery.statePath}.`,
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      consoleLogger.error(`Error initializing scan state: ${errorMessage}`);

      await data.scanDiscovery?.close();
      data.checkpointProgressTracker?.close();
      await cleanUpAndExit(1, data.randomToken);
      return;
    }
  }

  printMessage([`Oobee version: ${appVersion}`, 'Starting scan...'], messageOptions);
  consoleLogger.info(`Oobee version: ${appVersion}`);

  try {
    await combineRun(data, screenToScan);
    if (data.checkpointProgressTracker && resumeRequest) {
      const counts = { pending: 0, in_progress: 0, scanned: 0, failed: 0, excluded: 0 };
      for (const page of data.checkpointProgressTracker.getPages()) counts[page.status]++;
      const scanId = resumeRequest.mode === ResumeScanRequestMode.StartNewScan ? resumeRequest.scanId : restoredCheckpoint?.configuration.scanId;
      consoleLogger.info(
        `Checkpointed scan finished: scanId=${scanId}, ` +
        `scanned=${counts.scanned}, failed=${counts.failed}, pending=${counts.pending}, interrupted=${counts.in_progress}, ` +
        `excluded=${counts.excluded}, remainingPageAllowance=${Math.max(0, data.maxRequestsPerCrawl - counts.scanned)}, ` +
        `activeScanDurationMs=${data.checkpointProgressTracker.getActiveScanDurationMs()}, ` +
        `reportDirectory=${getStoragePath(data.randomToken)}.`,
      );
    }
  } finally {
    try {
      await data.scanCheckpoint?.waitForPublication();
    } finally {
      try {
        await data.scanDiscovery?.close();
      } finally {
        data.checkpointProgressTracker?.close();
      }
    }
  }

  return getStoragePath(data.randomToken);
};

const optionsAnswer: Answers = {
  scanner: options.scanner,
  header: options.header,
  browserToRun: options.browserToRun,
  zip: options.zip,
  url: options.url,
  finalUrl: options.finalUrl,
  headless: options.headless,
  maxpages: options.maxpages,
  metadata: options.metadata,
  safeMode: options.safeMode,
  strategy: options.strategy,
  fileTypes: options.fileTypes,
  nameEmail: options.nameEmail,
  additional: options.additional,
  customDevice: options.customDevice,
  deviceChosen: options.deviceChosen,
  followRobots: options.followRobots,
  customFlowLabel: options.customFlowLabel,
  viewportWidth: options.viewportWidth,
  isLocalFileScan: options.isLocalFileScan,
  exportDirectory: options.exportDirectory,
  clonedBrowserDataDir: options.clonedBrowserDataDir,
  specifiedMaxConcurrency: options.specifiedMaxConcurrency,
  blacklistedPatternsFilename: options.blacklistedPatternsFilename,
  playwrightDeviceDetailsObject: options.playwrightDeviceDetailsObject,
  ruleset: options.ruleset,
  generateJsonFiles: options.generateJsonFiles,
  scanDuration: options.scanDuration,
  lang: getLanguage(),
  websiteTag: options.websiteTag,
};

if (resumeRequest?.mode === ResumeScanRequestMode.ResumeScan) {
  try {
    const { loadLocalCheckpoint } = await import('./resume/restoreLocalCheckpoint.js');

    const restoredCheckpoint = await loadLocalCheckpoint(resumeRequest.checkpoint.directory);

    validateResumeScanOptions(
      options as ResumeCliArgs,
      restoredCheckpoint.configuration,
    );

    const savedSuccessfulPages = restoredCheckpoint.checkpointMetadata.pages.scanned;
    const successfulPageLimit = restoredCheckpoint.configuration.scanOptions.maxpages;
    const hasReachedSuccessfulPageLimit = savedSuccessfulPages >= successfulPageLimit;
    const shouldRegenerateReports = options['regenerate-reports'] === true;

    if (shouldRegenerateReports && !hasReachedSuccessfulPageLimit) {
      throw new Error(tc('messages.regenerateReportsCompletedOnly'));
    }

    if (hasReachedSuccessfulPageLimit) {
      printMessage(
        [
          tc('messages.resumePageLimitReached', {
            scanId: restoredCheckpoint.configuration.scanId,
            scanned: savedSuccessfulPages,
            limit: successfulPageLimit,
          }),
          tc(shouldRegenerateReports
            ? 'messages.resumeReportsRegenerating'
            : 'messages.resumeReportsRegenerationHint'),
        ],
        messageOptions,
      );

      if (shouldRegenerateReports) {
        const { generateReportsFromCheckpoint } = await import('./resume/generateReportsFromCheckpoint.js');

        await generateReportsFromCheckpoint(
          restoredCheckpoint,
          options.exportDirectory,
          options.nameEmail,
        );
      }

      await cleanUpAndExit(0);
    } else {
      const requiresFreshRequestHeaders =
        restoredCheckpoint.configuration.hasHeader && !options.header?.trim();

      if (requiresFreshRequestHeaders) {
        throw new Error(tc('messages.resumeHeadersRequired'));
      }

      const scanAnswers = {
        ...restoredCheckpoint.configuration.scanOptions,
        url: restoredCheckpoint.configuration.entryUrl,
        nameEmail: options.nameEmail,
        header: options.header,
        exportDirectory:
          options.exportDirectory ?? restoredCheckpoint.configuration.scanOptions.exportDirectory,
      } as Answers;

      if (scanAnswers.websiteTag) {
        process.env.OOBEE_TAGGED_WEBSITE = scanAnswers.websiteTag;
      }

      await scanInit(scanAnswers, restoredCheckpoint);
      cleanUpAndExit(0);
    }
  } catch (error) {
    consoleLogger.error(error instanceof Error ? error.message : String(error));

    await cleanUpAndExit(1);
  }
} else {
  await scanInit(optionsAnswer);
  cleanUpAndExit(0);
}

export default options;
