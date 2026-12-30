#!/usr/bin/env node
import printMessage from './printMessage.js';
import inquirer from 'inquirer';
import { EnqueueStrategy } from 'crawlee';
import {
  getVersion,
  getUserDataTxt,
  writeToUserDataTxt,
  listenForCleanUp,
  cleanUpAndExit,
} from './utils.js';
import {
  prepareData,
  messageOptions,
  getPlaywrightDeviceDetailsObject,
  getBrowserToRun,
  getScreenToScan,
  getClonedProfilesWithRandomToken,
  deleteClonedProfiles,
} from './constants/common.js';
import getQuestions from './constants/questions.js';
import combineRun from './combine.js';
import { BrowserTypes, FileTypes, RuleFlags, ScannerTypes } from './constants/constants.js';
import { DeviceDescriptor } from './types/types.js';
import { SUPPORTED_LANGUAGES, getLanguage, isSupportedLanguage, setLanguage } from './i18n/index.js';
import { initCliLanguage, tc } from './i18n/cliText.js';
import { langFromArgv } from './i18n/detectLocale.js';
import type { CheckpointScanPageProgressTracker } from './resume/checkpointScanPageProgressTracker.js';
import type { ScanDiscoveryQueue } from './resume/pageDiscovery/scanDiscoveryQueue.js';
import type { ScanCheckpointCoordinator } from './resume/scanCheckpointCoordinator.js';

export type Answers = {
  headless: boolean;
  deviceChosen: string;
  customDevice: string;
  viewportWidth: number;
  browserToRun: BrowserTypes;
  scanner: ScannerTypes;
  url: string;
  clonedBrowserDataDir: string;
  playwrightDeviceDetailsObject: DeviceDescriptor;
  nameEmail: string;
  fileTypes: FileTypes;
  metadata: string;
  maxpages: number;
  strategy: string;
  isLocalFileScan: boolean;
  finalUrl: string;
  customFlowLabel: string;
  specifiedMaxConcurrency: number;
  blacklistedPatternsFilename: string;
  additional: string;
  followRobots: boolean;
  header: string;
  safeMode: boolean;
  exportDirectory: string;
  zip: string;
  ruleset: RuleFlags[];
  generateJsonFiles: boolean;
  scanDuration?: number;
  websiteTag?: string;
  lang?: string;
};

export type Data = {
  checkpointProgressTracker?: CheckpointScanPageProgressTracker;
  scanDiscovery?: ScanDiscoveryQueue;
  scanCheckpoint?: ScanCheckpointCoordinator;
  type: ScannerTypes;
  url: string;
  entryUrl: string;
  isHeadless: boolean;
  deviceChosen: string;
  customDevice: string;
  viewportWidth: number;
  playwrightDeviceDetailsObject: DeviceDescriptor;
  maxRequestsPerCrawl: number;
  strategy: EnqueueStrategy;
  isLocalFileScan: boolean;
  browser: string;
  nameEmail: string;
  customFlowLabel: string;
  specifiedMaxConcurrency: number;
  randomToken: string;
  fileTypes: FileTypes;
  blacklistedPatternsFilename: string;
  includeScreenshots: boolean;
  metadata: string;
  followRobots: boolean;
  extraHTTPHeaders: Record<string, string>;
  safeMode: boolean;
  userDataDirectory?: string;
  zip?: string;
  ruleset: RuleFlags[];
  generateJsonFiles: boolean;
  scanDuration: number;
};

const userData = getUserDataTxt();

// Same rules as `npm run cli`: prompts follow --lang / OOBEE_LANG, else the
// terminal/OS language; the report follows --lang / OOBEE_LANG only.
const argv = process.argv.slice(2);
const explicitLang = langFromArgv(argv);
initCliLanguage(argv);
if (explicitLang !== undefined && !isSupportedLanguage(explicitLang)) {
  printMessage(
    [tc('messages.unsupportedLanguage', { value: explicitLang, supported: SUPPORTED_LANGUAGES.join(', ') })],
    messageOptions,
  );
  process.exit(1);
}
setLanguage(explicitLang ?? process.env.OOBEE_LANG);

const runScan = async (answers: Answers) => {
  const screenToScan = getScreenToScan(
    answers.deviceChosen,
    answers.customDevice,
    answers.viewportWidth,
  );
  answers.playwrightDeviceDetailsObject = getPlaywrightDeviceDetailsObject(
    answers.deviceChosen,
    answers.customDevice,
    answers.viewportWidth,
  );
    
  if (!answers.nameEmail) {
    answers.nameEmail = `${userData.name}:${userData.email}`;
  }

  answers.fileTypes = FileTypes.All;
  answers.metadata = '{}';
  answers.lang = getLanguage();

  const data: Data = await prepareData(answers);

  // Executes cleanUp script if error encountered
  listenForCleanUp(data.randomToken);

  data.userDataDirectory = getClonedProfilesWithRandomToken(data.browser, data.randomToken);

  printMessage([tc('interactive.scanning')], messageOptions);

  await combineRun(data, screenToScan);

  // Delete dataset and request queues
  cleanUpAndExit(0, data.randomToken);

};

if (userData) {
  printMessage(
    [
      tc('interactive.title', { version: getVersion() }),
      tc('interactive.recommendChrome'),
      '',
      tc('interactive.welcomeBack', { name: userData.name }),
      tc('interactive.changeProfile'),
    ],
    {
      // Note that the color is based on kleur NPM package
      border: true,
      borderColor: 'magenta',
    },
  );

  inquirer.prompt(getQuestions()).then(async answers => {
    await runScan(answers);
  });
} else {
  printMessage(
    [tc('interactive.title', { version: getVersion() }), tc('interactive.recommendChrome')],
    {
      // Note that the color is based on kleur NPM package
      border: true,
      borderColor: 'magenta',
    },
  );

  printMessage(
    [tc('interactive.privacyCollect'), tc('interactive.privacyPolicy')],
    {
      border: false,
    },
  );

  inquirer.prompt(getQuestions()).then(async answers => {
    const { name, email } = answers;
    answers.nameEmail = `${name}:${email}`;
    await writeToUserDataTxt('name', name);
    await writeToUserDataTxt('email', email);

    await runScan(answers);
  });
}
