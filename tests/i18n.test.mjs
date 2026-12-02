// Unit tests for report/scan translations (src/i18n/index.ts, locales/*/).
// Every language in SUPPORTED_LANGUAGES is checked against English.
//   npm run build && node --use-system-ca --test tests/i18n.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = p => pathToFileURL(path.join(root, 'dist', p)).href;
const localesDir = path.join(root, 'src/i18n/locales');

const {
  DEFAULT_LANGUAGE,
  SUPPORTED_LANGUAGES,
  getAxeLocale,
  getBundle,
  getItemTypeDescription,
  getOobeeAxeTexts,
  getRuleTexts,
  getWcagClauses,
  isSupportedLanguage,
  normalizeLanguage,
  t,
} = await import(dist('i18n/index.js'));
const constants = await import(dist('constants/constants.js'));
const { default: itemTypeDescription } = await import(dist('constants/itemTypeDescription.js'));

const readLocale = (lang, name) =>
  JSON.parse(fs.readFileSync(path.join(localesDir, lang, `${name}.json`), 'utf8'));
const flattenKeys = (o, prefix = '') =>
  Object.entries(o).flatMap(([k, v]) =>
    v && typeof v === 'object' ? flattenKeys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
const at = (o, key) => key.split('.').reduce((a, p) => a?.[p], o);
const placeholders = s => (String(s).match(/\{\{\w+\}\}/g) || []).sort().join(',');
const enFiles = fs
  .readdirSync(path.join(localesDir, DEFAULT_LANGUAGE))
  .filter(f => f.endsWith('.json'));
const translated = SUPPORTED_LANGUAGES.filter(l => l !== DEFAULT_LANGUAGE);

describe('i18n', () => {
  test('normalizes and validates language codes', () => {
    for (const lang of SUPPORTED_LANGUAGES) {
      assert.equal(normalizeLanguage(lang.toUpperCase()), lang);
      assert.equal(normalizeLanguage(`${lang}-XX`), lang);
      assert.equal(isSupportedLanguage(lang), true);
    }
    assert.equal(normalizeLanguage('xx'), DEFAULT_LANGUAGE);
    assert.equal(normalizeLanguage(undefined), DEFAULT_LANGUAGE);
    assert.equal(isSupportedLanguage('xx'), false);
  });

  test('English keeps the original constants unchanged', () => {
    const en = getRuleTexts('en');
    assert.deepEqual(en.shortDescriptionMap, constants.a11yRuleShortDescriptionMap);
    assert.deepEqual(en.longDescriptionMap, constants.a11yRuleLongDescriptionMap);
    assert.deepEqual(en.stepByStepGuide, constants.a11yRuleStepByStepGuide);
    assert.deepEqual(getItemTypeDescription('en'), itemTypeDescription);
    assert.deepEqual(getWcagClauses('en'), constants.WCAGclauses);
    assert.equal(getAxeLocale('en'), undefined);
  });

  test('t() interpolates and falls back to the key', () => {
    assert.equal(t('ui.header.title', undefined, 'en'), 'Accessibility Report');
    for (const lang of translated)
      assert.equal(t('ui.does.not.exist', undefined, lang), 'ui.does.not.exist');
  });
});

for (const lang of translated) {
  describe(`i18n: ${lang}`, () => {
    test('has every locale file English has', () => {
      for (const file of enFiles)
        assert.ok(fs.existsSync(path.join(localesDir, lang, file)), `${lang}/${file}`);
    });

    test('translates every rule text and WCAG criterion', () => {
      const texts = getRuleTexts(lang);
      for (const id of Object.keys(constants.a11yRuleShortDescriptionMap)) {
        assert.notEqual(
          texts.shortDescriptionMap[id],
          constants.a11yRuleShortDescriptionMap[id],
          `short ${id}`,
        );
        assert.notEqual(
          texts.longDescriptionMap[id],
          constants.a11yRuleLongDescriptionMap[id],
          `long ${id}`,
        );
        for (const f of ['check', 'fix', 'review', 'learn']) {
          assert.ok(texts.stepByStepGuide[id][f], `${id}.${f}`);
          assert.notEqual(
            texts.stepByStepGuide[id][f],
            constants.a11yRuleStepByStepGuide[id][f],
            `${id}.${f}`,
          );
        }
      }
      const clauses = getWcagClauses(lang);
      for (const k of Object.keys(constants.WCAGclauses))
        assert.notEqual(clauses[k], constants.WCAGclauses[k], k);
    });

    test('ui, axeOobee and cli bundles match English keys and placeholders', () => {
      for (const name of ['ui', 'axeOobee', 'cli']) {
        const en = readLocale('en', name);
        const other = readLocale(lang, name);
        for (const key of flattenKeys(en)) {
          assert.notEqual(at(other, key), undefined, `${name}: ${key} missing`);
          assert.equal(placeholders(at(other, key)), placeholders(at(en, key)), `${name}: ${key}`);
        }
        assert.ok(getBundle(lang)[name], name);
      }
    });

    test('Oobee custom axe rules are translated', () => {
      const texts = getOobeeAxeTexts(lang);
      for (const id of [
        'oobee-confusing-alt-text',
        'oobee-accessible-label',
        'oobee-grading-text-contents',
      ]) {
        assert.ok(texts.rules?.[id]?.help, id);
        assert.ok(texts.checks?.[id]?.pass, id);
      }
    });

    test('uses the axe-core locale when axe-core ships one', () => {
      const shipped = fs.existsSync(
        path.join(
          path.dirname(createRequire(import.meta.url).resolve('axe-core')),
          'locales',
          `${lang}.json`,
        ),
      );
      assert.equal(getAxeLocale(lang)?.lang, shipped ? lang : undefined);
    });
  });
}
