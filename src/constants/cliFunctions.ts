import { Options } from 'yargs';
import printMessage from '../printMessage.js';
import { BrowserTypes, RuleFlags, ScannerTypes } from './constants.js';
import { cleanUpAndExit, isTelemetryDisabled } from '../utils.js';
import { SUPPORTED_LANGUAGES, isSupportedLanguage, normalizeLanguage } from '../i18n/index.js';
import { tc } from '../i18n/cliText.js';

export const messageOptions = {
  border: false,
  marginTop: 2,
  marginBottom: 2,
};

export const alertMessageOptions = {
  border: true,
  borderColor: 'red',
};

export const cliOptions: { [key: string]: Options } = {
  c: {
    alias: 'scanner',
    describe:
      'Type of scan, 1) sitemap, 2) website crawl, 3) custom flow, 4) intelligent, 5) local file, 6) resume',
    requiresArg: true,
    coerce: option => {
      const choices = ['sitemap', 'website', 'custom', 'intelligent', 'localfile', 'resume'];
      let resolvedOption = option;

      if (typeof option === 'number') {
        // Will also allow integer choices
        if (
          Number.isInteger(resolvedOption) &&
          resolvedOption > 0 &&
          resolvedOption <= choices.length
        ) {
          resolvedOption = choices[resolvedOption - 1];
        }
      }

      switch (resolvedOption) {
        case 'sitemap':
          return ScannerTypes.SITEMAP;
        case 'website':
          return ScannerTypes.WEBSITE;
        case 'custom':
          return ScannerTypes.CUSTOM;
        case 'localfile':
          return ScannerTypes.LOCALFILE;
        case 'intelligent':
          return ScannerTypes.INTELLIGENT;
        case 'resume':
          // CLI action only. Restore the original scanner type before scan setup.
          return 'resume';
        default:
          printMessage(
            [
              tc('messages.invalidOption', { option: String(resolvedOption) }),
              tc('messages.enterIntegerOrKeyword', { count: choices.length, choices: choices.join(', ') }),
            ],
            messageOptions,
          );
          cleanUpAndExit(1);
          return null;
      }
    },
    demandOption: true,
  },
  u: {
    alias: 'url',
    describe: 'Website URL you want to scan',
    type: 'string',
    demandOption: true,
  },
  d: {
    alias: 'customDevice',
    describe: 'Device you want to scan',
    type: 'string',
    demandOption: false,
  },
  w: {
    alias: 'viewportWidth',
    describe: 'Viewport width (in pixels) you want to scan',
    type: 'number',
    demandOption: false,
  },
  o: {
    alias: 'zip',
    describe: 'Zip filename to save results',
    type: 'string',
    demandOption: false,
  },
  p: {
    alias: 'maxpages',
    describe:
      'Maximum number of pages to scan (default: 100). Only available in website and sitemap scans',
    type: 'number',
    demandOption: false,
  },
  f: {
    alias: 'safeMode',
    describe:
      'Disable dynamically clicking of page buttons and links to find links, which resolve issues on some websites. [yes / no]',
    type: 'string',
    requiresArg: true,
    default: 'no',
    demandOption: false,
    coerce: (value: string) => {
      if (value.toLowerCase() === 'yes') {
        return true;
      }
      if (value.toLowerCase() === 'no') {
        return false;
      }
      throw new Error(tc('messages.invalidYesNo', { value, flag: '-f, --safeMode' }));
    },
  },
  h: {
    alias: 'headless',
    describe: 'Run the scan in headless mode. [yes / no]',
    type: 'string',
    requiresArg: true,
    default: 'yes',
    demandOption: false,
    coerce: (value: string) => {
      if (value.toLowerCase() === 'yes') {
        return true;
      }
      if (value.toLowerCase() === 'no') {
        return false;
      }
      throw new Error(tc('messages.invalidYesNo', { value, flag: '-h, --headless' }));
    },
  },
  b: {
    alias: 'browserToRun',
    describe: 'Browser to run the scan on: 1) Chromium, 2) Chrome, 3) Edge. Defaults to Chrome on Windows and macOS (and on Linux when Chrome is installed), otherwise the bundled Chromium.',
    requiresArg: true,
    coerce: option => {
      const choices = ['chromium', 'chrome', 'edge'];
      let resolvedOption = option;
      if (typeof option === 'number') {
        // Will also allow integer choices
        if (
          Number.isInteger(resolvedOption) &&
          resolvedOption > 0 &&
          resolvedOption <= choices.length
        ) {
          resolvedOption = choices[resolvedOption - 1];
        }
      }

      switch (resolvedOption) {
        case 'chromium':
          return BrowserTypes.CHROMIUM;
        case 'chrome':
          return BrowserTypes.CHROME;
        case 'edge':
          return BrowserTypes.EDGE;
        default:
          printMessage(
            [
              tc('messages.invalidOption', { option: String(resolvedOption) }),
              tc('messages.enterIntegerOrKeyword', { count: choices.length, choices: choices.join(', ') }),
            ],
            messageOptions,
          );
          cleanUpAndExit(1);
          return null;
      }
    },
    demandOption: false,
  },
  s: {
    alias: 'strategy',
    describe:
      'Controls crawl and redirect scope. Defaults to "same-domain" for all scan types. Sitemap scans keep every listed URL and child sitemap; only "same-hostname" on a remote sitemap filters them to the entry hostname (www/non-www count as the same host). "ignore" (remote sitemap scans only) also stops scoping redirects.',
    choices: ['same-domain', 'same-hostname', 'ignore'],
    default: 'same-domain',
    requiresArg: true,
    demandOption: false,
  },
  e: {
    alias: 'exportDirectory',
    describe: 'Preferred directory to store scan results. Path is relative to your home directory.',
    type: 'string',
    requiresArg: true,
    demandOption: false,
  },
  j: {
    alias: 'customFlowLabel',
    describe: 'Give Custom Flow Scan a label for easier reference in the report',
    type: 'string',
    requiresArg: true,
    demandOption: false,
  },
  k: {
    alias: 'nameEmail',
    describe: `To personalise your experience, we will be collecting your name, email address and app usage data. Your information fully complies with GovTech’s Privacy Policy. Please provide your name and email address in this format "John Doe:john@domain.com". Optional when OOBEE_DISABLE_TELEMETRY=1 is set.`,
    type: 'string',
    demandOption: !isTelemetryDisabled(),
  },
  t: {
    alias: 'specifiedMaxConcurrency',
    describe:
      'Maximum number of pages to scan concurrently. Use for sites with throttling. Defaults to 3 × available CPUs (min 2, max 25).',
    type: 'number',
    demandOption: false,
  },

  i: {
    alias: 'fileTypes',
    describe: 'File types to include in the scan. Defaults to html-only.',
    type: 'string',
    choices: ['all', 'pdf-only', 'html-only'],
    demandOption: false,
    requiresArg: true,
    default: 'html-only',
  },
  x: {
    alias: 'blacklistedPatternsFilename',
    describe:
      'Txt file that has a list of pattern of domains to exclude from accessibility scan separated by new line',
    type: 'string',
    demandOption: false,
  },
  a: {
    alias: 'additional',
    describe:
      'Additional features to include in the report: \nscreenshots - Include element screenshots in the generated report \nnone - Exclude all additional features in the generated report',
    type: 'string',
    default: 'screenshots',
    choices: ['screenshots', 'none'],
    requiresArg: true,
    demandOption: false,
  },
  q: {
    alias: 'metadata',
    describe:
      'Deprecated and ignored. Previously a JSON string of additional scan metadata for telemetry. Defaults to "{}"',
    type: 'string',
    default: '{}',
    demandOption: false,
  },
  r: {
    alias: 'followRobots',
    describe: 'Crawler adheres to robots.txt rules if it exists. [yes / no]',
    type: 'string',
    requiresArg: true,
    default: 'no',
    demandOption: false,
    coerce: (value: string) => {
      if (value.toLowerCase() === 'yes') {
        return true;
      }
      if (value.toLowerCase() === 'no') {
        return false;
      }
      throw new Error(tc('messages.invalidYesNo', { value, flag: '-r, --followRobots' }));
    },
  },
  m: {
    alias: 'header',
    describe:
      'The HTTP authentication header keys and their respective values to enable crawler access to restricted resources.',
    type: 'string',
    requiresArg: true,
    demandOption: false,
  },
  y: {
    alias: 'ruleset',
    describe: 'Specify scan ruleset for accessibility checks',
    type: 'string',
    choices: ['default', 'disable-oobee', 'enable-wcag-aaa', 'disable-oobee,enable-wcag-aaa'],
    demandOption: false,
    requiresArg: true,
    default: 'default',
    coerce: option => {
      const validChoices = Object.values(RuleFlags);
      const userChoices: string[] = String(option).split(',');
      const invalidUserChoices = userChoices.filter(
        choice => !validChoices.includes(choice as RuleFlags),
      );
      if (invalidUserChoices.length > 0) {
        printMessage(
          [
            tc('messages.invalidRuleset', {
              values: invalidUserChoices.join(','),
              choices: validChoices.join(', '),
            }),
          ],
          messageOptions,
        );
        cleanUpAndExit(1);
      }
      if (userChoices.length > 1 && userChoices.includes('default')) {
        printMessage(
          [
            tc('messages.rulesetExclusive', {
              others: userChoices.filter(choice => choice !== 'default').join(','),
            }),
          ],
          messageOptions,
        );
        cleanUpAndExit(1);
      }
      return userChoices;
    },
  },
  g: {
    alias: 'generateJsonFiles',
    describe: `Generate two gzipped and base64-encoded JSON files containing the results of the accessibility scan:\n
1. scanData.json.gz.b64: Provides an overview of the scan, including:
   - WCAG compliance score
   - Violated WCAG clauses
   - Metadata (e.g., scan start and end times)
   - Pages scanned and skipped
2. scanItems.json.gz.b64: Contains detailed information about detected accessibility issues, including:
   - Severity levels
   - Issue descriptions
   - Related WCAG guidelines
   - URL of the pages violated the WCAG clauses
Useful for in-depth analysis or integration with external reporting tools.\n
To obtain the JSON files, you need to base64-decode the file followed by gunzip. For example:\n
(macOS) base64 -D -i scanData.json.gz.b64 | gunzip > scanData.json\n
(linux) base64 -d scanData.json.gz.b64 | gunzip > scanData.json\n
`,
    type: 'string',
    requiresArg: true,
    default: 'no',
    demandOption: false,
    coerce: value => {
      const validYes = ['yes', 'y'];
      const validNo = ['no', 'n'];

      if (validYes.includes(value.toLowerCase())) {
        return true;
      }
      if (validNo.includes(value.toLowerCase())) {
        return false;
      }
      throw new Error(tc('messages.invalidYesNoShort', { value, flag: '--generate' }));
    },
  },
  l: {
    alias: 'scanDuration',
    describe: 'Maximum scan duration in seconds (0 means unlimited)',
    type: 'number',
    requiresArg: true,
    default: 0,
    demandOption: false,
    coerce: val => Number(val),
  },
  n: {
    alias: 'lang',
    describe:
      'ISO 639-1 language code for the report and axe-core issue text (e.g. en, ja). Defaults to OOBEE_LANG env var, or en. Also sets the language of this help and CLI messages, which otherwise follow the terminal/OS language.',
    type: 'string',
    requiresArg: true,
    demandOption: false,
    coerce: (val: string) => {
      const code = String(val).trim().toLowerCase();
      if (!isSupportedLanguage(code)) {
        throw new Error(
          tc('messages.unsupportedLanguage', { value: String(val), supported: SUPPORTED_LANGUAGES.join(', ') }),
        );
      }
      return normalizeLanguage(code);
    },
  },
  z: {
    alias: 'websiteTag',
    describe: 'Tag to identify the website in telemetry. Overrides OOBEE_TAGGED_WEBSITE env var.',
    type: 'string',
    requiresArg: true,
    demandOption: false,
  },
  'resume-preview': {
    type: 'boolean',
    describe: 'Print a resume/start request without browser setup or scanning (POC)',
  }, // Note: Temporary only
  'scan-id': {
    type: 'string',
    requiresArg: true,
    describe: 'Optional scan identity; generated for new scans or read from the checkpoint on resume',
  },
  'checkpoint-dir': {
    type: 'string',
    requiresArg: true,
    describe: 'Local checkpoint location; auto saves inside a new scan\'s generated results folder',
  },
  'checkpoint-s3': {
    type: 'string',
    requiresArg: true,
    describe: 'S3 checkpoint URI including bucket and prefix',
  },
  'checkpoint-every-outcomes': {
    type: 'number',
    requiresArg: true,
    describe: 'New scan checkpoint interval in page outcomes (default: 20)',
  },
};

