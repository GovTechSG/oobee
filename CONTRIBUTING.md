# Contributing to Oobee (CLI)

Thank you for helping to improve Oobee. This guide explains how to propose a change from your own copy (fork) of the repository, and how to contribute translations.

## Before you start

- For larger changes, please [open an issue](https://github.com/GovTechSG/oobee/issues) first so we can agree on the approach.
- Do not include secrets, credentials, internal URLs or scan results from non-public sites in issues, commits or pull requests.
- Security vulnerabilities should not be reported in public issues. Follow [SECURITY.md](./SECURITY.md).

## 1. Fork the repository

1. Sign in to GitHub and open [GovTechSG/oobee](https://github.com/GovTechSG/oobee).
2. Click **Fork** (top right) and create the fork under your own account. You now have `https://github.com/<your-username>/oobee`.
3. Clone your fork and add the original repository as `upstream`:

   ```shell
   git clone https://github.com/<your-username>/oobee.git
   cd oobee
   git remote add upstream https://github.com/GovTechSG/oobee.git
   git remote -v   # origin = your fork, upstream = GovTechSG/oobee
   ```

   With the [GitHub CLI](https://cli.github.com/), `gh repo fork GovTechSG/oobee --clone` does all of the above in one step.

## 2. Create a branch

Always branch from the latest `master` of `upstream`:

```shell
git fetch upstream
git checkout -b fix/short-description upstream/master
```

Use a short, descriptive branch name, for example `fix/ja-report-wording` or `feat/new-cli-option`.

## 3. Make and check your change

```shell
npm ci
npm run build
npm run lint
npm run test:unit
```

- See [README.md](./README.md) for how to run a scan, and [Generate reports from the command line](./README.md#generate-reports-from-the-command-line-resume-milestone-12) for previewing report (EJS) changes without a full scan.
- If you change the English docs (`README.md`, `INTEGRATION.md`), update the Japanese docs (`README.ja.md`, `INTEGRATION.ja.md`) in the same pull request, or say in the pull request that a translation is still needed.
- If you change CLI options or `cli.json`, regenerate the CLI help in both READMEs: `npm run build && node scripts/updateReadmeCliHelp.mjs`.

## 4. Commit and push to your fork

```shell
git add <files>
git commit -m "fix: short summary of the change"
git push -u origin fix/short-description
```

Commit messages follow the `type: summary` style used in this repository (`fix:`, `feat:`, `docs:`, `chore:`, …).

## 5. Open a pull request

1. Open your fork on GitHub. A **Compare & pull request** banner appears for the branch you just pushed; click it. (Or go to **Pull requests → New pull request** and choose **compare across forks**.)
2. Check the target: **base repository** `GovTechSG/oobee`, **base** `master`; **head repository** `<your-username>/oobee`, **compare** your branch.
3. Write a clear title and description: what changed, why, and how you tested it. Link related issues (for example `Fixes #123`).
4. Leave **Allow edits by maintainers** ticked so we can make small fixes for you.
5. Click **Create pull request**. Respond to review comments by pushing more commits to the same branch; the pull request updates automatically.

With the GitHub CLI: `gh pr create --repo GovTechSG/oobee --base master`.

### Keeping your branch up to date

```shell
git fetch upstream
git rebase upstream/master
git push --force-with-lease
```

## Translation (i18n) contributions

Oobee is available in English (`en`) and Japanese (`ja`). Native speakers and accessibility practitioners are very welcome to correct translations: wrong terms, unnatural phrasing, inconsistent wording, typos, or text that is still in English.

### Where the translations are

All translation files are in `src/i18n/locales/<language>/`. English (`en`) is the source of truth; the Japanese files (`ja`) overlay it, so any key missing from `ja` falls back to English.

| File | What it is |
| --- | --- |
| `ja/ui.json` | HTML report and summary PDF interface text |
| `ja/rules.json` | Description and "how to fix" guide for each accessibility rule (English source: `src/constants/constants.ts`) |
| `ja/common.json` | WCAG success criterion names and issue category descriptions (English source: `src/constants/constants.ts`, `src/constants/itemTypeDescription.ts`) |
| `ja/axeOobee.json` | Issue text for Oobee's own custom checks |
| `ja/cli.json` | Command-line help and CLI messages (`npm run cli`), the interactive prompts of `npm run start` (`interactive.*`) and URL check errors (`urlCheck.*`) |
| `README.ja.md`, `INTEGRATION.ja.md` | Japanese documentation (keep the same structure as `README.md` / `INTEGRATION.md`) |

Issue text for the standard axe-core rules (the raw "help" and failure messages from axe) comes from the `axe-core` package (`node_modules/axe-core/locales/ja.json`) and cannot be changed here. Please report those to [dequelabs/axe-core](https://github.com/dequelabs/axe-core).

### Translation rules

- Change only the **values**, never the keys.
- Keep every `{{placeholder}}` exactly as in English (for example `{{count}}`, `{{version}}`). You may move a placeholder within the sentence to fit Japanese word order.
- Keep HTML tags, Markdown, URLs, rule IDs, WCAG numbers and CLI flags (e.g. `-u`, `--lang`) unchanged.
- Plurals use `one` / `other` objects. Japanese normally uses the same text for both.
- Keep terms consistent across files (for example 必須修正 for "Must Fix", 修正推奨 for "Good to Fix"). Search the `ja` files for a term before choosing a new one.
- Keep `cli.json` help lines short: the tests fail if any `--help` line is wider than 80 columns (Japanese characters count as 2 columns).
- If you add a new key in code, add it to **both** `en` and `ja`.
- Never translate CLI output that Oobee Desktop reads, such as `crawling::…` lines, `Results directory is at`, `Starting scan`, `Connectivity Check HTTP Response Code:`, the log file and the `process.send` messages. Desktop parses this text, so it must stay in English in code and must not go through `tc()`.
- For `npm run start` choices, translate only the displayed `name`. Keep the `value` in English because the scan code reads it.

### Checking a translation

```shell
npm run build                         # copies the locale files into dist/
npm run cli -- --help --lang ja       # Japanese CLI help
npm run start -- --lang ja            # Japanese interactive prompts (or OOBEE_LANG=ja npm run start)
npm run cli -- -c 2 -u https://example.com -p 5 --lang ja   # Japanese report
npm run reports:regenerate-html-only -- ./results/japanese-report --output-dir ./results/japanese-preview-001   # refresh templates using the saved report language
node --use-system-ca --test tests/i18n.test.mjs tests/cliLocale.test.mjs tests/cliHelp.test.mjs
```

The tests check that `en` and `ja` have the same keys and placeholders, that every rule and WCAG criterion is translated, that English output is unchanged, and that the CLI help fits 80 columns.

### Describing a translation pull request

Please list each change in a table so reviewers can check it quickly without reading the JSON diff. For example:

| File | Key | Current text | Proposed text | Reason |
| --- | --- | --- | --- | --- |
| `ja/ui.json` | `allIssues.filterBySeverity` | 重大度で絞り込む | 重要度で絞り込む | Matches the term used elsewhere in the report |
| `ja/rules.json` | `shortDescription.image-alt` | … | … | More natural phrasing |
| `ja/cli.json` | `options.u` | … | … | Typo |

Also helpful:

- Screenshots (before / after) for report or CLI help changes.
- For terminology changes, the reference you used, for example the [JIS X 8341-3](https://waic.jp/) / WAIC Japanese translation of WCAG.
- Whether you are a native speaker, and anything you were unsure about.

## Japanese version

A Japanese translation of this guide is available in [CONTRIBUTING.ja.md](./CONTRIBUTING.ja.md) (日本語版).
