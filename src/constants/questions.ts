import { Question } from 'inquirer';
import { Answers } from '../index.js';
import { getUserDataTxt, randomThreeDigitNumberString, setHeadlessMode } from '../utils.js';
import {
  checkUrl,
  getBrowserToRun,
  getPlaywrightDeviceDetailsObject,
  getUrlMessage,
  getFileSitemap,
  getUrlCheckMessage,
  sanitizeUrlInput,
  validEmail,
  validName,
  validateCustomFlowLabel,
  parseHeaders,
} from './common.js';
import constants, { BrowserTypes, FileTypes, ScannerTypes } from './constants.js';
import { tc } from '../i18n/cliText.js';

const userData = getUserDataTxt();

const getStartScanQuestions = () => [
  {
    type: 'list',
    name: 'scanner',
    message: tc('interactive.scanner'),
    choices: [
      { name: tc('interactive.scannerChoices.sitemap'), value: ScannerTypes.SITEMAP },
      { name: tc('interactive.scannerChoices.website'), value: ScannerTypes.WEBSITE },
      { name: tc('interactive.scannerChoices.custom'), value: ScannerTypes.CUSTOM },
      { name: tc('interactive.scannerChoices.intelligent'), value: ScannerTypes.INTELLIGENT },
      { name: tc('interactive.scannerChoices.localfile'), value: ScannerTypes.LOCALFILE },
    ],
  },
  {
    type: 'confirm',
    name: 'headless',
    message: tc('interactive.headless'),
  },
  {
    type: 'list',
    name: 'deviceChosen',
    message: tc('interactive.device'),
    choices: [
      { name: tc('interactive.deviceChoices.desktop'), value: 'Desktop' },
      { name: tc('interactive.deviceChoices.mobile'), value: 'Mobile' },
      { name: tc('interactive.deviceChoices.custom'), value: 'Custom' },
    ],
  },
  {
    type: 'list',
    name: 'customDevice',
    message: tc('interactive.customDevice'),
    when: (answers: Answers) => answers.deviceChosen === 'Custom',
    choices: [
      'iPhone 11',
      'Samsung Galaxy S9+',
      { name: tc('interactive.specifyViewport'), value: 'Specify viewport' },
    ],
  },
  {
    type: 'number',
    name: 'viewportWidth',
    message: tc('interactive.viewportWidth'),
    when: (answers: Answers) => answers.customDevice === 'Specify viewport',
    filter: (input) => {
    if (input === '' || input === undefined) {
      return undefined; // return nothing instead of NaN
    }
    const n = Number(input);
    return Number.isInteger(n) ? n : undefined;
    },
    validate: (viewport: number) => {
      if (!Number.isInteger(viewport)) {
        return tc('interactive.viewportInteger');
      }
      if (viewport < 320 || viewport > 1080) {
        return tc('messages.invalidViewportRange');
      }
      return true;
    },
  },
  {
    type: 'input',
    name: 'url',
    message: (answers: Answers) => getUrlMessage(answers.scanner),
    // eslint-disable-next-line func-names
    // eslint-disable-next-line object-shorthand
    validate: async function (url: string, answers: Answers) {
      if (url.toLowerCase() === 'exit') {
        process.exit(1);
      }

      // construct filename for scan results
      const [date, time] = new Date().toLocaleString('sv').replaceAll(/-|:/g, '').split(' ');
      let domain = '';
      try {
        domain = new URL(url).hostname;
      } catch (error) {
        // If the input is a local filepath, try to resolve it
        const finalFilePath = getFileSitemap(url);
        if (finalFilePath) {
          answers.isLocalFileScan = true;
          answers.finalUrl = finalFilePath;
          return true;
        }
        return tc('interactive.invalidUrl');
      }
      
      let resultFilename: string;
      const randomThreeDigitNumber = randomThreeDigitNumberString();
      resultFilename = `${date}_${time}_${domain}_${randomThreeDigitNumber}`;
  
      const statuses = constants.urlCheckStatuses;
      const { browserToRun, clonedBrowserDataDir } = getBrowserToRun(resultFilename, BrowserTypes.CHROME, false);

      setHeadlessMode(browserToRun, answers.headless);

      const playwrightDeviceDetailsObject = getPlaywrightDeviceDetailsObject(
        answers.deviceChosen,
        answers.customDevice,
        answers.viewportWidth,
      );

      const res = await checkUrl(
        answers.scanner,
        url,
        browserToRun,
        clonedBrowserDataDir,
        playwrightDeviceDetailsObject,
        parseHeaders(answers.header),
        FileTypes.All,
      );
      
      if (res.status === statuses.success.code) {
        answers.finalUrl = res.url;
        return true;
      }
      return getUrlCheckMessage(res.status, res.httpStatus);
    },
    filter: (input: string) => sanitizeUrlInput(input.trim()).url,
  },
  {
    type: 'input',
    name: 'customFlowLabel',
    message: tc('interactive.customFlowLabel'),
    when: (answers: Answers) => answers.scanner === ScannerTypes.CUSTOM,
    validate: (label: string) => {
      const { isValid, errorMessage } = validateCustomFlowLabel(label);
      if (!isValid) {
        return errorMessage;
      }
      return true;
    },
  },
];

const getNewUserQuestions = (): Question[] => [
  {
    type: 'input',
    name: 'name',
    message: tc('interactive.name'),
    validate: (name: string): string | boolean => {
      if (!validName(name)) {
        return tc('interactive.invalidName');
      }
      return true;
    },
  },
  {
    type: 'input',
    name: 'email',
    message: tc('interactive.email'),
    validate: (email: string): string | boolean => {
      if (!validEmail(email)) {
        return tc('messages.invalidEmail');
      }
      return true;
    },
  },
];

/** Built on demand so the text follows the CLI language set at startup. */
const getQuestions = (): Question[] =>
  userData ? getStartScanQuestions() : [...getNewUserQuestions(), ...getStartScanQuestions()];

export default getQuestions;
