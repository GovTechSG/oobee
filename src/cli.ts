#!/usr/bin/env node
import _yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import printMessage from 'print-message';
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
} from './constants/common.js';
import constants, { ScannerTypes } from './constants/constants.js';
import { cliOptions, messageOptions } from './constants/cliFunctions.js';
import combineRun from './combine.js';
import { Answers } from './index.js';
import { consoleLogger } from './logs.js';
import { buildResumeRequest, type ResumeCliArgs, type ResumeRequest } from './resume/request.js';
import { initializeScanState } from './resume/scanState.js';

type ParsedCliOptions = Answers & Pick<ResumeCliArgs, 'resume-preview'>;

const appVersion = getVersion();
const yargs = _yargs(hideBin(process.argv));
let resumeRequest: ResumeRequest | undefined;

const options = yargs
  .version(false)
  .usage(
    `Oobee version: ${appVersion}
Usage: npm run cli -- -c <crawler> -d <device> -w <viewport> -u <url> OPTIONS
Resume preview: npm run cli -- -c 6 --resume-preview -k "GovTech Accessibility:accessibility@tech.gov.sg" --scan-id <id> (--checkpoint-dir <path> | --checkpoint-s3 <uri>)`,
  )
  .strictOptions(true)
  .options({
    ...cliOptions,
    // Resume loads the saved URL; the check below requires it for new scans.
    u: { ...cliOptions.u, demandOption: false },
  })
  .check(argvs => {
    resumeRequest = buildResumeRequest(argvs as unknown as ResumeCliArgs);
    const cliOptionsAllowedToBeOmittedForResume = new Set(resumeRequest?.mode === 'resume' ? ['u'] : []);
    const missingRequiredCliOptions = Object.entries(cliOptions)
      .filter(([optionName, optionDefinition]) =>
        optionDefinition.demandOption &&
        !cliOptionsAllowedToBeOmittedForResume.has(optionName) &&
        argvs[optionName] === undefined)
      .map(([optionName]) => optionName);
    if (missingRequiredCliOptions.length) {
      throw new Error(`Missing required argument${missingRequiredCliOptions.length > 1 ? 's' : ''}: ${missingRequiredCliOptions.join(', ')}`);
    }
    return true;
  })
  .example([
    [
      `To scan sitemap of website:', 'npm run cli -- -c [ 1 | sitemap ] -u <url_link> [ -d <device> | -w <viewport_width> ]`,
    ],
    [
      `To scan a website', 'npm run cli -- -c [ 2 | website ] -u <url_link> [ -d <device> | -w <viewport_width> ]`,
    ],
    [
      `To start a custom flow scan', 'npm run cli -- -c [ 3 | custom ] -u <url_link> [ -d <device> | -w <viewport_width> ]`,
    ],
  ])
  .coerce('d', option => {
    const device = devices[option];
    if (!device && option !== 'Desktop' && option !== 'Mobile') {
      printMessage(
        [`Invalid device. Please provide an existing device to start the scan.`],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('w', option => {
    if (!option || Number.isNaN(option)) {
      printMessage([`Invalid viewport width. Please provide a number. `], messageOptions);
      cleanUpAndExit(1);
    } else if (option < 320 || option > 1080) {
      printMessage(
        ['Invalid viewport width! Please provide a viewport width between 320-1080 pixels.'],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('p', option => {
    if (!Number.isInteger(option) || Number(option) <= 0) {
      printMessage(
        [`Invalid maximum number of pages. Please provide a positive integer.`],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('t', option => {
    if (!Number.isInteger(option) || Number(option) <= 0) {
      printMessage(
        [`Invalid number for max concurrency. Please provide a positive integer.`],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    return option;
  })
  .coerce('k', nameEmail => {
    if (nameEmail.indexOf(':') === -1) {
      printMessage(
        [`Invalid format. Please provide your name and email address separated by ":"`],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    const [name, email] = nameEmail.split(':');
    if (name === '' || name === undefined || name === null) {
      printMessage([`Please provide your name.`], messageOptions);
      cleanUpAndExit(1);
    }
    if (!validName(name)) {
      printMessage([`Invalid name. Please provide a valid name.`], messageOptions);
      cleanUpAndExit(1);
    }
    if (!validEmail(email)) {
      printMessage(
        [`Invalid email address. Please provide a valid email address.`],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    return nameEmail;
  })
  .coerce('e', option => {
    const validationErrors = validateDirPath(option);
    if (validationErrors) {
      printMessage([`Invalid exportDirectory directory path. ${validationErrors}`], messageOptions);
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
      printMessage([`Invalid blacklistedPatternsFilename file path. ${err}`], messageOptions);
      cleanUpAndExit(1);
    }
  })
  .coerce('i', option => {
    const { choices = [] } = cliOptions.i;
    if (!choices.includes(option)) {
      printMessage(
        [`Invalid value for fileTypes. Please provide valid keywords: ${choices.join(', ')}.`],
        messageOptions,
      );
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
      printMessage(
        [`Invalid value for additional. Please provide valid keywords: ${choices.join(', ')}.`],
        messageOptions,
      );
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
      throw new Error(
        '-p or --maxpages is only available in website, sitemap and local file scans.',
      );
    }
    return true;
  })
  .check(argvs => {
    if (resumeRequest?.mode === 'resume') return true;
    const scanner = String(argvs.scanner ?? '');

    if (argvs.strategy && scanner !== ScannerTypes.WEBSITE && scanner !== ScannerTypes.CUSTOM && scanner !== ScannerTypes.INTELLIGENT && scanner !== ScannerTypes.SITEMAP && scanner !== ScannerTypes.LOCALFILE) {
      throw new Error('-s or --strategy is only available in website, custom flow, intelligent, sitemap, and local file scans.');
    }
    if (argvs.strategy === 'ignore' && scanner !== ScannerTypes.SITEMAP) {
      throw new Error('-s ignore is only available for sitemap scans.');
    }
    return true;
  })
  .coerce('l', option => {
    const duration = Number(option);
    if (isNaN(duration) || duration < 0) {
      printMessage(
        ['Invalid scan duration. Please provide a positive number of seconds.'],
        messageOptions,
      );
      cleanUpAndExit(1);
    }
    return duration;
  })
  .check(argvs => {
    if (resumeRequest?.mode === 'resume') return true;
    if (argvs.scanner !== ScannerTypes.WEBSITE && argvs.scanner !== ScannerTypes.CUSTOM && argvs.scanner !== ScannerTypes.INTELLIGENT && argvs.scanner !== ScannerTypes.SITEMAP && argvs.scanner !== ScannerTypes.LOCALFILE && argvs.strategy) {
      throw new Error('-s or --strategy is only available in website, custom flow, intelligent, sitemap, and local file scans.');
    }
    if (argvs.strategy === 'ignore' && argvs.scanner !== ScannerTypes.SITEMAP) {
      throw new Error('-s ignore is only available for sitemap scans.');
    }
    return true;
  })
  .conflicts('d', 'w')
  .parse() as unknown as ParsedCliOptions;

if (options.websiteTag) {
  process.env.OOBEE_TAGGED_WEBSITE = options.websiteTag;
}

const scanInit = async (argvs: Answers): Promise<string | undefined> => {
  const updatedArgvs = { ...argvs };

  // Cannot use data.browser and data.isHeadless as the connectivity check comes first before prepareData
  setHeadlessMode(updatedArgvs.browserToRun, updatedArgvs.headless);
  const statuses = constants.urlCheckStatuses;

  let data;
  try {
    data = await prepareData(updatedArgvs);
  } catch (e) {
    const errorDetails = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
    consoleLogger.error(`Error preparing data: ${errorDetails}`);
    await cleanUpAndExit(1);
    return;
  }

  // Executes cleanUp script if error encountered
  listenForCleanUp(data.randomToken);

  const res = await checkUrl(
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
    const match = Object.values(statuses).find((s: any) => s.code === res.status);
    let msg = match && 'message' in match ? match.message : 'Unknown error';
    if (res.status === statuses.errorStatusReceived.code && res.httpStatus) {
      msg = `${msg}${res.httpStatus}.`;
    }
    printMessage([msg], messageOptions);
    consoleLogger.info(msg);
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

  if (resumeRequest?.mode === 'start') {
    try {
      const { configuration, configurationPath, workingDirectory } = await initializeScanState(
        resumeRequest, argvs, data, appVersion,
      );
      const { ScanProgressTracker } = await import('./resume/progress.js');
      data.scanProgress = await ScanProgressTracker.open(configuration.scanId, workingDirectory);
      const { ScanDiscoveryQueue } = await import('./resume/discovery.js');
      data.scanDiscovery = await ScanDiscoveryQueue.open(configuration.scanId, workingDirectory, 'crawlDomain');
      console.log(JSON.stringify({
        event: 'resume.scan.initialized',
        scanId: configuration.scanId,
        scanner: configuration.scanOptions.scanner,
        maxPages: configuration.scanOptions.maxpages,
        checkpoint: configuration.checkpoint,
        configurationPath,
        workingDirectory,
        progressDatabasePath: path.join(workingDirectory, 'progress.sqlite'),
        discoveryStorageDirectory: data.scanDiscovery.storageDirectory,
        discoveryStatePath: data.scanDiscovery.statePath,
      }, null, 2));
      console.log('[resume-poc] Local page tracking enabled. Checkpoint publication and resume execution are not implemented yet.');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      consoleLogger.error(`Error initializing scan state: ${errorMessage}`);
      await cleanUpAndExit(1, data.randomToken);
      return;
    }
  }

  printMessage([`Oobee version: ${appVersion}`, 'Starting scan...'], messageOptions);
  consoleLogger.info(`Oobee version: ${appVersion}`);

  try {
    await combineRun(data, screenToScan);
  } finally {
    try {
      await data.scanDiscovery?.close();
    } finally {
      data.scanProgress?.close();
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
  websiteTag: options.websiteTag,
};

if (options['resume-preview']) {
  console.log('[resume-poc] Hello world — CLI preview only.');
  console.log('[resume-poc] Checkpoint reads/writes and resume execution are not implemented in this milestone.');
  console.log(JSON.stringify({ event: 'resume.preview', milestone: 1, request: resumeRequest }, null, 2));
} else {
  await scanInit(optionsAnswer);
  cleanUpAndExit(0);
}

export default options;
