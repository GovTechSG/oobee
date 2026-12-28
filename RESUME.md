# Resume scans

Oobee saves progress in checkpoints so an interrupted scan can continue while
reusing saved accessibility evaluations. The same checkpoint format is used by
local CLI scans and cloud wrappers.

For a quick example, see [README.md](./README.md#resume-scans).

## Contents

- [Start a scan and retain progress](#start-a-scan-and-retain-progress)
- [Restore a local checkpoint](#restore-a-local-checkpoint)
- [Checkpoint files](#checkpoint-files)
- [Screenshots and page captures](#screenshots-and-page-captures)
- [Active scan duration across resumes](#active-scan-duration-across-resumes)
- [Scan attempt history](#scan-attempt-history)
- [Resume in cloud workers](#resume-in-cloud-workers)
- [Resume logging](#resume-logging)
- [Report generation tools](#report-generation-tools)
- [Testing](#testing)

## Start a scan and retain progress

Checkpoints support these HTML-only scan types:

| Scanner | CLI value | Starting input |
| --- | --- | --- |
| Website | `-c website` / `2` | Website URL |
| Sitemap | `-c sitemap` / `1` | Remote sitemap URL |
| Intelligent | `-c intelligent` / `4` | Website URL |
| Local sitemap | `-c localfile` / `5` | Local XML/TXT sitemap path |

> [!NOTE]
> Scans without checkpoint options keep their existing flow. Custom flows and
> direct local HTML/PDF files do not support resume.

Build once, then start a Website scan with a limit of five successful pages and
an interval of two page outcomes:

```shell
npm run build
OOBEE_VERBOSE=true npm run cli -- -c 2 \
  -u https://www.tech.gov.sg \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  -p 5 -t 1 -g yes -a screenshots \
  --checkpoint-dir auto \
  --checkpoint-every-outcomes 2
```

For other scan types, replace the scanner and starting input:

```shell
# Remote sitemap
-c 1 -u https://www.tech.gov.sg/sitemap.xml

# Intelligent: sitemap work first, followed by additional discovered pages
-c 4 -u https://www.tech.gov.sg

# Local XML/TXT sitemap
-c 5 -u /absolute/path/to/sitemap.xml
```

Oobee generates an internal scan ID and saves the original settings in each
published snapshot's `scan-config.json`. Use a fresh destination for each new scan.

| Checkpoint option for a new scan | Checkpoints | Reports |
| --- | --- | --- |
| `--checkpoint-dir auto` | Inside the generated results folder's `checkpoints/` child | Generated results folder |
| `--checkpoint-dir ./results/my-scan` without `-e` | `./results/my-scan/checkpoints/` | `./results/my-scan/` |
| Explicit checkpoint path with `-e <output-root>` | Exactly the supplied checkpoint path | A generated folder under the output root |

Verbose logs print the resolved paths. `auto` is for new scans; use the saved
results or checkpoint path to resume.

### How checkpoints are published

1. Save each successful page's findings and referenced captures, then mark it
   scanned in SQLite. Record failed attempts and exclusions separately.
2. Publish an initial checkpoint after the starting work is queued.
3. After the configured number of recorded outcomes, pause new crawl tasks and
   wait for active handlers and queue updates to finish.
4. Save the database, configuration and queue snapshot; validate their referenced
   files; publish the snapshot and update `latest.json` last.
5. Continue crawling and publish a final checkpoint before generating reports.

If an Intelligent crawl phase throws, Oobee keeps the last published checkpoint
and skips final publication because handlers may still be active. A paused crawl
that reaches its stopping condition is aborted after draining so it can finish.

Successes, failures and exclusions count towards the interval. Pending URLs and
retained successes revisited only for discovery do not. Retries can add outcomes
for the same URL, so `C140` can coexist with a limit of 100 successful pages.

Tracked concurrency is capped at the checkpoint interval. Active work can still
finish after a checkpoint is requested, so its count may exceed the interval.
For example, interval 2 can publish at 3 outcomes. The count is not a URL offset.

A recoverable periodic checkpoint failure keeps the previous checkpoint selected
and resumes crawling when allowed. Oobee retries after the next interval of new
outcomes or during finalization. Three consecutive periodic failures stop the
scan; a successful publication resets the count. Missing accepted files, invalid
checkpoint state and database failures remain fatal. Initial and final checkpoint
failures are reported immediately.

`OOBEE_CHECKPOINT_DRAIN_TIMEOUT_MS` controls how long to wait for active work
before capture (default: `120000`, or two minutes). A periodic drain timeout skips
that capture and follows the retry policy; it never captures active handlers.
A periodic drain timeout during shutdown or finalization stops the scan rather
than publishing active work.

## Restore a local checkpoint

Keep the original scanner and supply the saved results folder or its
`checkpoints/` child:

```shell
OOBEE_VERBOSE=true npm run cli -- -c 2 \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir "./results/<generated-scan-folder>"
```

Use `-c 1`, `4` or `5` when resuming Sitemap, Intelligent or local sitemap scans.
The URL, page limit and checkpoint interval can be omitted or repeated with
matching values. Saved concurrency, device, browser, rules, capture settings and
report language are reused. Conflicting scanner, URL, page-limit or interval
values are rejected. Supply contact details again unless telemetry is disabled.

Request header values supplied with `-m` / `--header` are not checkpointed. If the
original scan used headers, supply them again when resuming crawling, for example
`-m "Authorization Bearer <current-token>"`. Only header names and a presence flag
are saved. Headers are not required for completed-scan report regeneration.
Native queue files under `temporary-scan-state/` may contain live credentials;
upload only the published files named in checkpoint events.

Oobee validates the selected checkpoint before rebuilding temporary state. It
checks identity, supported schemas, database integrity, queue order, page counts
and referenced findings/screenshots/captures. An invalid direct `latest.json`
is rejected rather than replaced by a nested checkpoint.

On resume:

- Retain successful evaluations and retry pending/interrupted work and eligible
  failures, including HTTP 403, 404, 429, 5xx and unknown navigation failures.
  HTTP 410 and policy exclusions remain excluded.
- A page whose findings or captures cannot be saved is recorded as failed, not
  successful. Other pages can continue, and the URL remains eligible for retry.
  Database write failures and detected shared checkpoint corruption still stop
  the scan.
- Apply the original successful-page limit across all attempts. A limit of 1,000
  with 200 saved successes leaves room for 800 more successes.
- Revisit saved successes only when needed to finish link discovery, without
  repeating axe. Discovery reads the website's current links; links never
  discovered and since removed cannot be reconstructed.
- Restore the saved pending request order. Concurrent completion and retries can
  still change which pages fill the successful-page limit.
- Restore Sitemap/local-sitemap work lists without rebuilding them from changed
  source files. A complete local-sitemap checkpoint no longer needs the original
  XML/TXT file. Normal startup connectivity checks still apply where relevant.
- For Intelligent scans, process pending or reopened sitemap work before the
  separate discovered-link queue, within the remaining page and time allowance.
  If the sitemap phase stops at a failure threshold or idle timeout, continue
  domain discovery while allowance remains. Keep unfinished sitemap requests
  for the next resume. Page/time limits, shutdown and checkpoint failures stop
  this fallback.

Resume always uses the latest complete published checkpoint. Newer temporary
files are discarded. If Pages 1–20 were checkpointed and the scan stopped during
Page 22, Page 21 may run again. Interruption before the first checkpoint requires
a fresh start. Unsupported checkpoint formats are rejected; older development
formats are not migrated.

Use only one worker per scan. Browser profiles and login sessions are not
checkpointed; authentication must be available again. To evaluate previously
successful pages again, start a new scan in a fresh location.

### Reports after resume

When resumed crawling finishes, reports are regenerated in the saved directory,
replacing existing output files. Use `-e <output-root>` to write to a generated
folder under another root.

If the checkpoint already contains the maximum successful pages, resume prints
that the limit is reached and exits successfully. Existing reports are left unchanged.

To rebuild reports, for example after a failed cloud upload or interrupted report
write, add `--regenerate-reports` to the same resume command:

```shell
OOBEE_VERBOSE=true npm run cli -- -c 2 \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir "./results/<generated-scan-folder>" \
  --regenerate-reports
```

This flag is only available when resuming a checkpoint at its successful-page
limit. It rebuilds reports from saved findings without crawling or changing page
outcomes, timing, snapshots or `latest.json`. A browser is required for PDF
generation. Failed report generation can be retried with the same flag and checkpoint.
ZIP failures exit with an error and remove incomplete archives. The published
checkpoint remains available for retry.

## Checkpoint files

```text
results/<scan-folder>/
  report.html, summary.pdf, report.csv, ...
  oobee-scan-results.zip
  checkpoints/
    latest.json
    findings/<hash>.json
    elemScreenshots/html/<hash>.jpeg
    pageDOMs/<capture-type>/<hash>.<html|png|json>
    pageDOMs/domManifest.json
    checkpoint.snapshots/C<outcomes>-<uuid>/
      checkpoint.json
      scan-config.json
      progress.sqlite
      crawlee-queues.json
    temporary-scan-state/
      progress.sqlite
      crawlee-queues.json
      crawlee/request_queues/<queue-name>/...
      pageDOMs/...
```

| File or folder | Purpose |
| --- | --- |
| Snapshot `scan-config.json` | Original scanner, settings, internal scan ID and storage locations; no separate parent copy |
| `latest.json` | Pointer to the latest complete checkpoint |
| `checkpoint.snapshots/` | Immutable, cumulative database/configuration/queue snapshots |
| `checkpoint.json` | Checkpoint identity, reason, outcome count and page-status totals |
| `progress.sqlite` | Page statuses, attempts, HTTP outcomes, accepted findings references and accumulated scan time |
| `crawlee-queues.json` | Portable queue export with handled/pending requests and saved scheduling order |
| `findings/<hash>.json` | Full accepted page evaluation, including passed findings and capture references |
| `elemScreenshots/` and `pageDOMs/` | Shared files referenced by accepted findings; the DOM manifest is rebuilt for reports |
| `temporary-scan-state/` | Local state for the current attempt, rebuilt during restore |

SQLite identifies accepted findings. Their JSON identifies referenced screenshots
and optional captures. A handled Crawlee request does not necessarily mean its
accessibility evaluation succeeded; SQLite records that outcome separately.
`oobeeDiscoveryComplete` records whether link discovery finished.

Findings and capture files are stored once under `checkpoints/`, outside the
individual snapshots. `checkpoint.json` contains no asset list. Restoring a
checkpoint requires its metadata and all referenced shared files, not older
snapshot folders. Do not delete shared files while a retained checkpoint uses them.

The report ZIP includes accepted screenshots and captures under `checkpoints/`,
but excludes findings, database, queue and checkpoint metadata. It is a viewing
artifact, not a resume backup. Retain the checkpoint files separately for recovery.

## Screenshots and page captures

`-a screenshots` retains accessibility issue screenshots; use `-a none` to disable
them. Optional page captures are enabled when starting the scan:

| Environment variable | Capture |
| --- | --- |
| `OOBEE_SAVE_PAGE_SCREENSHOT=1` | Desktop/mobile full-page screenshots |
| `OOBEE_SAVE_DOM=1` | Desktop/mobile DOM HTML |
| `OOBEE_SAVE_COMPUTED_STYLES=1` | Computed-style JSON |

These settings are saved and reapplied during resume. Existing capture limits
and best-effort behaviour still apply. Captures not originally taken are not
added by revisiting retained successes. Reports combine accepted captures across attempts
and rebuild `pageDOMs/domManifest.json`. Keep the report's `checkpoints/` media
folder beside `report.html` when opening downloaded reports, or extract the ZIP.

## Active scan duration across resumes

Active time adds the checkpointed duration from earlier attempts to the current
attempt. For example, 20 minutes scanning, a 10-minute wait and a five-minute
resume produces **25 minutes**. Concurrent handler times are not added separately.

The timer includes crawl setup and checkpoint work, but excludes initial CLI/
profile/connectivity setup, report generation and gaps between attempts. After a
hard crash, only the earlier duration saved in the restored checkpoint is retained.
The `-l` duration limit still applies separately to each invocation.

The CLI displays human-readable total active scan time. `activeScanDurationMs`
is also available in `scanData.json` and embedded HTML data; the HTML About panel
and PDF summary do not display it. Subtracting `startTime` from `endTime` includes
gaps and is not the active duration.

## Scan attempt history

Checkpoint-enabled scans record each crawl invocation in SQLite's
`checkpoint_scan_runs` and `checkpoint_page_outcome_history` tables. Their shared
`scan_run_number` links each page outcome to its scan run. Scans without
checkpoints omit this history.

Use `-g yes` when starting a scan to retain all three JSON files and their compressed
`.gz.b64` copies. Join the arrays by `attemptNumber`. Attempt 1 is the initial
scan and attempt 2 is the first resume.

- `scanData.json` → `resumeScanHistory.attempts[]` contains timing, state, page
  counts and a cumulative A/AA `wcagScore` with `passed` and `total`. The score is
  `null` until at least one page succeeds. The four `newWcag*` arrays list each
  criterion first seen during that attempt once per category.
- `scanHistory.json` → `attempts[].pageOutcomes[]` contains the full per-URL
  outcomes, including unsuccessful and unfinished pages. This diagnostic file
  is available in JSON exports only.
- `scanWcagDiscoveriesByAttempt.json` → `attempts[]` groups each category's newly detected
  criteria by tag. Each tag maps to zero-based indexes in the same report's
  `scanData.pagesScanned` array. Only successful pages that introduced a criterion
  are referenced. Empty categories are omitted. An attempt without discoveries
  contains only `attemptNumber`.

The offline HTML report embeds the summaries and compressed `scanWcagDiscoveriesByAttemptRaw`
even with `-g no`. In the browser console, `window.loadScanHistory()` decodes and
caches the discoveries on first use. For example, find all URLs that first
revealed WCAG 1.1.1 under Must Fix during the first resume:

```javascript
const discoveries = await window.loadScanHistory();
const firstResume = discoveries.attempts.find(a => a.attemptNumber === 2);
const indexes = firstResume?.newWcagMustFix?.wcag111 ?? [];
indexes.map(index => scanData.pagesScanned[index].url);
```

To inspect all new Must Fix criteria on each contributing URL in the full
export, run this in the report directory:

```shell
jq '.attempts[] | select(.attemptNumber == 2) | .pageOutcomes[]
    | select(.newWcagMustFix | length > 0) | {url, newWcagMustFix}' scanHistory.json
```

A page's `previousStatus` is its status in the
restored checkpoint; `null` means it was first discovered during this attempt.
For example, `previousStatus: "failed"` and `status: "scanned"` identifies a page
recovered during that resume. Retained successes contribute to the cumulative
scanned count without another page outcome row. Retries within the same invocation
remain part of that attempt.

Each `scanned` entry in `scanHistory.json` includes
sorted, distinct WCAG criterion tags for four categories. Arrays can be empty.
Other statuses omit these fields.

| Findings | All tags on this page | Tags first seen in this category during this attempt |
| --- | --- | --- |
| Must Fix | `wcagMustFix` | `newWcagMustFix` |
| Good to Fix | `wcagGoodToFix` | `newWcagGoodToFix` |
| Manual review | `wcagNeedsReview` | `newWcagNeedsReview` |
| Passed checks | `wcagPassedChecks` | `newWcagPassedChecks` |

Each category has an independent history across all URLs in the scan. A passed
check and a violation can share a criterion, even on the same page. An earlier
pass or manual review never hides a new violation. A passed check alone does
not establish full conformance.

For example, if pages B and D first report `wcag111` under Must Fix during the
same resume, both list it in `newWcagMustFix` regardless of which page finishes
first. The score counts the criterion once. A URL with the same Must Fix finding
in a later attempt lists it only in `wcagMustFix`. During the initial attempt,
each pair of arrays matches on every scanned URL. Independent scans start with
a fresh baseline.

The report-wide `scanData.wcagViolations` still combines distinct criteria from
Must Fix and Good to Fix. The standard A/AA score excludes known AAA criteria
such as `wcag146`. Manual review and passed checks do not affect the score.

Counts distinguish `failed` and `excluded` from `pending` and `in_progress`.
The latter are unfinished work, not failed pages in the existing report summary.
All four statuses represent known URLs without successful evaluations at that
point. A finished attempt may still contain unfinished or excluded URLs.

After a hard crash, history after the restored checkpoint is lost. The earlier
attempt is marked `interrupted` on resume; its `capturedAt` is the last published
capture time and its `finishedAt` remains `null`. Regenerating reports does not
create another attempt. This change adds metadata; the production report layout
does not yet display attempt history.

## Resume in cloud workers

Oobee reads and writes local files. The wrapper owns S3 transfers, remote pointer
publication and replacement ECS tasks. `--checkpoint-dir` must be a writable
local path, not an S3 URI.

1. Start Oobee with a fresh local checkpoint path, an explicit `-e` report root
   and `OOBEE_VERBOSE=true`.
2. Read complete stdout lines. Buffer each `checkpoint.assets` event by checkpoint
   ID, then upload its named `assets` and `checkpointSnapshotFiles` after the matching
   `Checkpoint published:` message. Serialize uploads and verify the
   `previousCheckpointId` chain so missing instructions cannot be skipped.
3. Retain the cumulative uploaded shared-file paths in wrapper-owned
   `checkpoint-file-inventory.json`. Upload the files and inventory before publishing remote
   `latest.json` from the event's `latestCheckpoint`. A failed transfer must leave
   the previous remote pointer available.
4. For a replacement task, download the selected snapshot and listed shared files,
   preserving their relative paths, then write the local pointer and run Oobee
   with the same scanner and downloaded checkpoint directory.
5. Continue checkpoint transfers and upload the generated reports when the attempt
   finishes. For report recovery after the page limit is reached, the wrapper must
   pass `--regenerate-reports`; without it, Oobee logs the limit and exits.

Upload instructions contain exact local paths; the wrapper does not need to read
SQLite, findings or a potentially newer local `latest.json` to select upload files.
Instructions are emitted even when `assets` is empty, including initial/final
checkpoints. On resume, retained assets are not listed again. Remote publication must therefore
complete in order; a local checkpoint message alone does not confirm S3 durability.

## Resume logging

Set `OOBEE_VERBOSE=true` to see resolved paths, restored checkpoint and queue
summaries, concurrency reductions, pause/drain events and final outcome totals.
Errors remain visible in quiet mode.

Each published checkpoint emits one JSON log with `event: "checkpoint.assets"`,
followed by its matching `Checkpoint published: <id>; ...` message.

| Event field | Purpose |
| --- | --- |
| `scanId`, `checkpointId` | Identify the scan and checkpoint |
| `previousCheckpointId` | Previous checkpoint ID, or `null` for a new scan |
| `latestCheckpoint` | Exact pointer object to publish remotely last |
| `checkpointSnapshotFiles` | `checkpoint.json`, `scan-config.json`, `progress.sqlite` and `crawlee-queues.json` |
| `assets` | Newly referenced findings, issue screenshots and optional page captures |

File entries contain checkpoint-relative `relativePath` and absolute local
`filePath`. Event fields are at the top level beside `timestamp`, `level` and
`message`, so the wrapper parses each complete log line once.

## Report generation tools

Saved report generation is separate from checkpoint resume. Inputs are report
folders containing `scanData.json` and full `scanItems.json`, or JSON files with
one `{ "scanData": ..., "scanItems": ... }` pair or a non-empty array of pairs.
Checkpoint directories and raw Crawlee storage are not report-pair inputs.

```shell
# Regenerate all report formats from an exported result pair.
npm run reports:generate -- ./results/first-report \
  --output-dir ./results/regenerated-001 --browser chrome

# Merge independent reports and generate combined outputs.
npm run reports:generate -- ./results/first-report ./results/second-report \
  --output-dir ./results/merged-001 --browser chrome

# Preview HTML/EJS/CSS changes without rescanning or launching a PDF browser.
npm run reports:regenerate-html-only -- ./results/first-report \
  --output-dir ./results/css-preview-001
```

Single-report generation and HTML previews rebuild page indexes for WCAG discoveries from
`scanHistory.json` when present alongside the result pair. For a JSON input
object, supply the optional `scanHistory` property. Merging multiple independent
scans omits summaries, details and discoveries because each source has its own
attempt history.

The output folder must be new. If generation fails, the command removes the
folder it created so you can retry with the same output path. Existing folders
and source reports are preserved. Full generation requires a browser, full
non-passed findings and recoverable passed counts; compact count/HTML-group
exports support only single-report HTML preview. JSON output is enabled by
default; `--no-json` removes it after embedding. Inputs are preserved. Screenshot/
DOM files are not copied, and this separate command does not create a ZIP.

Independent merging selects the outcome with the latest scan `endTime` for each
exact requested URL, including a newer failure replacing an older success.
Timestamp ties use the later input. Devices, viewports and enabled checks must
match; Custom-flow reports are unsupported. This policy does not change resume's
retention of successful evaluations.

Programmatic entry points are `mergeScanResults()` and `generateReports()` under
`src/mergeAxeResults/`. Scan/resume reporting uses `generateArtifacts()` and the
same `writeReportArtifacts()` writer. Run `npm run reports:generate -- --help`
for command options.

## Testing

After building, run `npm run test:unit` for automated coverage. Real CLI/axe/PDF
fixtures require a browser and permissions for local servers and child processes:

```shell
OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test \
  tests/resumeQueueOrder.browser.test.mjs \
  tests/resumeSitemap.browser.test.mjs \
  tests/resumeIntelligent.browser.test.mjs \
  tests/resumeRetries.browser.test.mjs
```

Enable `OOBEE_RESUME_TEST_SCREENSHOTS=1` and
`OOBEE_RESUME_TEST_PAGE_CAPTURES=1` for capture coverage in the queue-order fixture.
These browser suites run separately from the default unit suite. Their artifacts
include logs and reports for inspection.
The PR Tests workflow runs all four suites with Chromium, including capture
coverage in the queue-order fixture. Failed jobs retain logs and reports as
GitHub Actions artifacts for seven days.

Large JSON inputs and discovery snapshots still have in-memory limits. Streamed
report output and page-count fixtures do not establish arbitrary-size input safety.
