# Oobee (CLI) へのコントリビューション

> この文書は [CONTRIBUTING.md](./CONTRIBUTING.md) の日本語訳です。内容に差異がある場合は英語版が優先されます。

Oobee の改善にご協力いただきありがとうございます。このガイドでは、リポジトリの自分用のコピー（フォーク）から変更を提案する方法と、翻訳に貢献する方法を説明します。

## はじめに

- 大きな変更を行う場合は、方針を相談するため、先に [Issue を作成](https://github.com/GovTechSG/oobee/issues)してください。
- Issue、コミット、プルリクエストに、秘密情報、認証情報、社内 URL、非公開サイトのスキャン結果を含めないでください。
- セキュリティ上の脆弱性は公開の Issue で報告しないでください。[SECURITY.md](./SECURITY.md) の手順に従ってください。

## 1. リポジトリをフォークする

1. GitHub にサインインし、[GovTechSG/oobee](https://github.com/GovTechSG/oobee) を開きます。
2. 右上の **Fork** をクリックし、自分のアカウントにフォークを作成します。`https://github.com/<ユーザー名>/oobee` が作成されます。
3. フォークをクローンし、元のリポジトリを `upstream` として追加します。

   ```shell
   git clone https://github.com/<ユーザー名>/oobee.git
   cd oobee
   git remote add upstream https://github.com/GovTechSG/oobee.git
   git remote -v   # origin = 自分のフォーク、upstream = GovTechSG/oobee
   ```

   [GitHub CLI](https://cli.github.com/) を使う場合は、`gh repo fork GovTechSG/oobee --clone` で上記をまとめて実行できます。

## 2. ブランチを作成する

必ず `upstream` の最新の `master` からブランチを作成します。

```shell
git fetch upstream
git checkout -b fix/short-description upstream/master
```

ブランチ名は `fix/ja-report-wording` や `feat/new-cli-option` のように、短く内容がわかる名前にしてください。

## 3. 変更して確認する

```shell
npm ci
npm run build
npm run lint
npm run test:unit
```

- スキャンの実行方法は [README.ja.md](./README.ja.md) を参照してください。レポート（EJS）の変更をフルスキャンなしで確認する方法は「Generate new HTML」の節にあります。
- 英語のドキュメント（`README.md`、`INTEGRATION.md`）を変更した場合は、同じプルリクエストで日本語版（`README.ja.md`、`INTEGRATION.ja.md`）も更新するか、翻訳が未対応であることをプルリクエストに記載してください。
- CLI オプションや `cli.json` を変更した場合は、両方の README の CLI ヘルプを再生成してください: `npm run build && node scripts/updateReadmeCliHelp.mjs`

## 4. コミットしてフォークにプッシュする

```shell
git add <ファイル>
git commit -m "fix: 変更内容の短い要約"
git push -u origin fix/short-description
```

コミットメッセージは、このリポジトリで使われている `type: 要約` の形式（`fix:`、`feat:`、`docs:`、`chore:` など）に従ってください。

## 5. プルリクエストを作成する

1. GitHub で自分のフォークを開きます。プッシュしたブランチについて **Compare & pull request** のバナーが表示されるので、クリックします。（または **Pull requests → New pull request** を開き、**compare across forks** を選択します。）
2. 送信先を確認します: **base repository** は `GovTechSG/oobee`、**base** は `master`、**head repository** は `<ユーザー名>/oobee`、**compare** は作成したブランチです。
3. わかりやすいタイトルと説明を書きます。何を変更したか、なぜか、どのようにテストしたかを記載し、関連する Issue があればリンクしてください（例: `Fixes #123`）。
4. メンテナーが細かな修正を行えるよう、**Allow edits by maintainers** はオンのままにしてください。
5. **Create pull request** をクリックします。レビューコメントには、同じブランチに追加のコミットをプッシュして対応してください。プルリクエストは自動的に更新されます。

GitHub CLI の場合: `gh pr create --repo GovTechSG/oobee --base master`

### ブランチを最新の状態に保つ

```shell
git fetch upstream
git rebase upstream/master
git push --force-with-lease
```

## 翻訳（i18n）へのコントリビューション

Oobee は英語（`en`）と日本語（`ja`）に対応しています。誤った用語、不自然な表現、表記の揺れ、誤字、英語のまま残っている箇所など、翻訳の修正を歓迎します。ネイティブスピーカーやアクセシビリティの専門家の方のご協力は特に助かります。

### 翻訳ファイルの場所

翻訳ファイルはすべて `src/i18n/locales/<言語>/` にあります。英語（`en`）が原文で、日本語（`ja`）のファイルはその上に重ねて適用されます。`ja` にないキーは英語で表示されます。

| ファイル | 内容 |
| --- | --- |
| `ja/ui.json` | HTML レポートとサマリー PDF の画面テキスト |
| `ja/rules.json` | アクセシビリティルールごとの説明と修正方法ガイド（英語の原文: `src/constants/constants.ts`） |
| `ja/common.json` | WCAG 達成基準の名称と、問題のカテゴリーの説明（英語の原文: `src/constants/constants.ts`、`src/constants/itemTypeDescription.ts`） |
| `ja/axeOobee.json` | Oobee 独自チェックの問題テキスト |
| `ja/cli.json` | コマンドラインのヘルプと CLI のメッセージ（`npm run cli`）、`npm run start` の対話形式の質問（`interactive.*`）、URL の確認エラー（`urlCheck.*`） |
| `README.ja.md`、`INTEGRATION.ja.md` | 日本語のドキュメント（`README.md` / `INTEGRATION.md` と同じ構成を保つ） |

axe-core の標準ルールの問題テキスト（axe が出力する help や失敗メッセージそのもの）は `axe-core` パッケージ（`node_modules/axe-core/locales/ja.json`）から読み込まれるため、このリポジトリでは変更できません。[dequelabs/axe-core](https://github.com/dequelabs/axe-core) に報告してください。

### 翻訳のルール

- 変更するのは**値**だけです。キーは変更しないでください。
- `{{placeholder}}`（例: `{{count}}`、`{{version}}`）は英語と同じ表記のまま残してください。日本語の語順に合わせて文中の位置を移動するのは問題ありません。
- HTML タグ、Markdown、URL、ルール ID、WCAG の番号、CLI フラグ（例: `-u`、`--lang`）は変更しないでください。
- 複数形は `one` / `other` のオブジェクトで表します。日本語では通常、両方に同じテキストを使います。
- 用語はファイル間で統一してください（例: "Must Fix" は「必須修正」、"Good to Fix" は「修正推奨」）。新しい訳語を決める前に、`ja` のファイルで既存の訳語を検索してください。
- `cli.json` のヘルプは短く保ってください。`--help` の行が 80 桁を超えるとテストが失敗します（日本語の文字は 2 桁として数えます）。
- コードに新しいキーを追加する場合は、`en` と `ja` の**両方**に追加してください。
- Oobee Desktop が読み取る CLI の出力は翻訳しないでください（`crawling::…` の行、`Results directory is at`、`Starting scan`、`Connectivity Check HTTP Response Code:`、ログファイル、`process.send` のメッセージなど）。Desktop はこのテキストを解析するため、コード上で英語のまま残し、`tc()` を通さないでください。
- `npm run start` の選択肢は、表示用の `name` だけを翻訳してください。`value` はスキャン処理が読み取るため英語のまま残します。

### 翻訳の確認方法

```shell
npm run build                         # ロケールファイルを dist/ にコピー
npm run cli -- --help --lang ja       # 日本語の CLI ヘルプ
npm run start -- --lang ja            # 日本語の対話形式の質問（OOBEE_LANG=ja npm run start でも可）
npm run cli -- -c 2 -u https://example.com -p 5 --lang ja   # 日本語のレポート
npm run reports:regenerate-html-only -- ./results/japanese-report --output-dir ./results/japanese-preview-001   # 保存済みのレポートの言語で HTML を再生成
node --use-system-ca --test tests/i18n.test.mjs tests/cliLocale.test.mjs tests/cliHelp.test.mjs
```

テストでは、`en` と `ja` のキーとプレースホルダーが一致していること、すべてのルールと WCAG 達成基準が翻訳されていること、英語の出力が変わっていないこと、CLI ヘルプが 80 桁に収まっていることを確認します。

### 翻訳のプルリクエストの書き方

レビュアーが JSON の差分を読まなくても確認できるよう、変更点を表にまとめてください。例:

| ファイル | キー | 現在のテキスト | 修正案 | 理由 |
| --- | --- | --- | --- | --- |
| `ja/ui.json` | `allIssues.filterBySeverity` | 重大度で絞り込む | 重要度で絞り込む | レポート内のほかの箇所の用語に合わせるため |
| `ja/rules.json` | `shortDescription.image-alt` | … | … | より自然な表現にするため |
| `ja/cli.json` | `options.u` | … | … | 誤字の修正 |

あると助かる情報:

- レポートや CLI ヘルプを変更した場合は、変更前と変更後のスクリーンショット。
- 用語を変更した場合は、参考にした資料（例: [JIS X 8341-3](https://waic.jp/) / WAIC による WCAG の日本語訳）。
- ネイティブスピーカーかどうか、また判断に迷った点。
