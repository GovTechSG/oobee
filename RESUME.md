# Resume scans

Oobee retains scan progress and accessibility findings in checkpoints so an
interrupted scan can continue without repeating saved successful evaluations.
This guide covers local CLI scans, wrapper-managed cloud recovery and the shared
reporting tools.

For the short start/resume example, see [the main README](./README.md#resume-scans).

## Contents

- [Start a scan and retain progress](#start-a-scan-and-retain-progress)
- [Sitemap scans](#sitemap-scans)
- [Restore a local checkpoint](#restore-a-local-checkpoint)
- [Recover reports after the page limit is reached](#recover-reports-after-the-page-limit-is-reached)
- [Active scan duration across resumes](#active-scan-duration-across-resumes)
- [Resume in cloud workers](#resume-in-cloud-workers)
- [Resume logging](#resume-logging)
- [Resume from a local XML or TXT sitemap](#resume-from-a-local-xml-or-txt-sitemap)
- [Resume an intelligent scan](#resume-an-intelligent-scan)
- [Failure retries and repeated resumes](#failure-retries-and-repeated-resumes)
- [Report generation tools](#report-generation-tools)

## Start a scan and retain progress

Checkpoints support these HTML-only scan types:

- Website (`-c website` / `2`)
- Remote Sitemap (`-c sitemap` / `1`)
- Intelligent (`-c intelligent` / `4`)
- Local XML/TXT sitemap (`-c localfile` / `5`)

> [!NOTE]
> Scans without checkpoint options keep their existing flow. Custom flows and
> direct local HTML/PDF files do not support resume.

For a new website scan, supply a fresh local checkpoint directory. Oobee generates
an internal scan ID and saves it in the configuration and checkpoint metadata.
You select a scan to resume using its checkpoint directory.

Use `--checkpoint-dir auto` on a new scan to group its checkpoints inside the
generated results folder: `results/<timestamped-scan-folder>/checkpoints/`.
With `OOBEE_VERBOSE=true`, the initialization log prints the resolved path. Resume uses that
actual path, rather than `auto`. By default, resume regenerates the cumulative
reports in the original results folder, replacing the existing HTML, PDF, CSV,
JSON and ZIP outputs. An explicit `-e` override still selects a new generated
report folder under the supplied output root, as used by cloud wrappers.

For a new scan without `-e`, an explicit path such as
`--checkpoint-dir ./results/mom-local-test-001` selects that exact results folder.
Reports are written there and retained state is saved in its `checkpoints/` child.
No additional timestamped report folder is created. Reuse the same path to resume;
both the results folder and its `checkpoints/` child are accepted.

When `-e` is supplied, the explicit checkpoint path keeps its existing meaning as
the checkpoint store itself, and reports go beneath the selected output root.
This preserves the wrapper's separate temporary checkpoint/report paths. Report
ZIPs exclude the retained checkpoint store. Existing scans keep their saved report
location; old checkpoint folders and reports are not moved automatically. Use a
fresh directory to test the new explicit-folder placement.

```shell
npm run build && OOBEE_VERBOSE=true npm run cli -- -c 2 -u https://example.com -p 5 -t 1 \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir auto \
  --checkpoint-every-outcomes 2
```

After URL validation succeeds, Oobee creates this layout (the timestamped folder
name is generated for your scan; report files appear when generation finishes):

```text
results/20261211_165351_example.com_289/
  checkpoints/
    scan-config.json
    latest.json
    findings/<content-hash>.json  # Shared page findings, stored once
    elemScreenshots/html/<image-hash>.jpeg
    pageDOMs/
      domManifest.json             # Combined report manifest
      <capture-type>/<content-hash>.<html|png|json>
    checkpoint.snapshots/
      C<outcome-count>-<uuid>/
        checkpoint.json            # Identity, counts and publication details
        scan-config.json
        progress.sqlite
        crawlee-queues.json
    temporary-scan-state/
      progress.sqlite
      crawlee-queues.json
      crawlee/request_queues/crawlDomain/
        __metadata__.json
        <request-id>.json
      pageDOMs/...                 # Temporary capture files before retention
  report.html
  summary.pdf
  report.csv
  scanData.json                  # When --generateJsonFiles is enabled
  scanItems.json                 # When --generateJsonFiles is enabled
  oobee-scan-results.zip
```

`scan-config.json` records the scan ID, creation time, original scanner and CLI settings, effective browser and page limit, resolved entry URL, initial run token, concrete report directory and checkpoint location/interval. The existing scan and report generation continue normally; reports still use their existing results directory.

`temporary-scan-state/` holds the local files used during the current scan attempt.
At each checkpoint, Oobee saves a complete database, configuration and queue
snapshot. Findings, issue screenshots and page captures are shared directly under
`checkpoints/`, beside `checkpoint.snapshots/`. Each content-named file is stored
once; later checkpoints reference the same file instead of copying it.
The checkpoint SQLite backup identifies accepted findings; those findings contain
all referenced screenshot and optional capture paths. `checkpoint.json` keeps
identity, publication details and counts, without an asset list.

Oobee names new assets, snapshot files and the published pointer in a structured
checkpoint log. Wrappers copy those paths after the matching publication marker
and keep their own cumulative transfer inventory for fresh-task downloads. They upload only new assets
and reuse previously uploaded files. They do not upload `temporary-scan-state/`;
resume rebuilds that temporary folder. Temporary raw page captures are removed
after successful publication. Start fresh scans after this development-layout
change; older layouts are not migrated.

`temporary-scan-state/progress.sqlite` tracks known URLs as `pending`, `in_progress`, `scanned`, `failed` or `excluded`, including navigation attempt counts, actual HTTP status, reason and findings reference. Domain discovery adds URLs as they become known; it does not know every URL at startup. HTTP failures such as 403, 404, 429 and 500 are recorded as failed; HTTP 410 is excluded. Policy exclusions, such as unsupported content, remain separate from HTTP failures.

`checkpoints/findings/<hash>.json` retains one page's axe result payload, including passed results, with its scan ID, URL, resolved URL and scan time. SQLite stores the checkpoint-relative reference `findings/<hash>.json`. Oobee finishes writing the JSON before SQLite marks the page scanned. SQLite references identify the accepted findings; files without a reference are not accepted page results. Failed pages have no successful findings reference.

With `-a screenshots` (the default), issue screenshots referenced by accepted
findings are also retained under `checkpoints/elemScreenshots/html/`. Image files are saved
before the page is marked successful. Checkpoints reference these shared files
instead of copying them into each snapshot. Resume validates the referenced files;
report generation uses `checkpoints/elemScreenshots/html/...` paths and copies images into an overridden report directory when needed
and includes accepted images in the ZIP without rescanning successful pages. The cloud wrapper must
transfer these image files together with the snapshot's other files.

Earlier screenshot-enabled checkpoints that did not retain image files cannot
recover missing images; start a new scan to capture them.

Full-page screenshots and DOM captures use the existing environment flags:

- `OOBEE_SAVE_PAGE_SCREENSHOT=1`: desktop and mobile full-page PNGs.
- `OOBEE_SAVE_DOM=1`: desktop and mobile DOM HTML.
- `OOBEE_SAVE_COMPUTED_STYLES=1`: computed-style JSON, when needed.

Enable the required flags when starting a new checkpoint-enabled scan. Their
values are saved in `scan-config.json` and reused for newly scanned pages after
resume; you do not need to repeat them. Existing capture size limits and best-effort
capture behaviour remain unchanged. Capture errors are retained in the manifest.

Successful page findings contain their capture references in a `pageCapture`
object; the files are shared under `checkpoints/pageDOMs/`, using
content-based names to avoid overwrites across attempts. Report generation combines earlier and new captures, rebuilds
`checkpoints/pageDOMs/domManifest.json` with report-relative URL-to-file mappings, and includes the files in the
report folder and ZIP. This also works when regenerating a completed scan's reports
with the capture flags unset. The wrapper must transfer these files with the other
checkpoint assets. Earlier pages without saved captures are not revisited to add them.

For checkpoint-enabled scans, these accepted findings are also the input to
`generateArtifacts()`. New successes and retained results are not copied into
Crawlee's report dataset. Reports read only files referenced by scanned SQLite
rows, including passed findings; missing accepted files stop report generation.
Ordinary scans continue writing and reading their existing Crawlee dataset.
Crawlee may still create empty dataset/metadata folders during setup.

`temporary-scan-state/crawlee/` contains Crawlee's native discovery queue, persisted as requests are added and processed. The caller supplies the queue name: Website uses `crawlDomain`, and Sitemap uses `crawlSitemap`. It is separate from the existing report dataset, so normal results-folder cleanup does not remove this queue. Each request retains its URL, unique key, label/user data, retries and handled marker.

`temporary-scan-state/crawlee-queues.json` is a readable export refreshed during checkpoint publication: after the starting URL is queued, at periodic crawl boundaries and when the crawl ends. It includes queue counts and request records tagged `pending` or `handled`. These are Crawlee work states: a handled request can have failed its accessibility scan, and a pending request can already have saved findings while discovery is unfinished. Separate retry requests can share a URL, so queue counts can differ from SQLite's unique-URL counts.

The resume JSON files share `schemaVersion: 1`, independently of the SQLite schema version, Crawlee version and Oobee version. During development, the format remains version 1 and requires saved pending-request order. Start fresh scans when the development format changes; backward compatibility is deferred until production release. Unsupported schema versions are rejected.

Each queue must include `pendingRequestIds`. This array lists native
request IDs in scheduling order, including Crawlee's prefetched buffer. Resume
validates that it contains every pending request exactly once, then restores that
priority through Crawlee's native forefront option so it survives disk reopening.
Eligible handled failures and unfinished handled discovery reopen after the saved
pending work in their queue. Intelligent scans still finish sitemap work before
starting their separate discovery queue. Missing or invalid pending order is
rejected before working state changes.

This preserves the existing queue priority, not XML order or a new homepage-first
policy. Concurrent completion, changed page outcomes and retries can still change
which pages fill a successful-page limit.

To compare uninterrupted and resumed page-limited scans with real CLI/axe results:

```shell
OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test \
  tests/resumeQueueOrder.browser.test.mjs
```

The fixture retains logs and reports, scans the first five of 40 sitemap URLs at
concurrency 1, interrupts after three working successes with two checkpointed,
then hands the published checkpoint to a fresh worker. Both finished reports must
contain the same first five URLs and retain the earlier findings.

`request.userData.oobeeDiscoveryComplete` records whether the request finished its discovery phase. A false value retains unfinished discovery even if Oobee catches the discovery error and Crawlee subsequently marks the request handled. Resume selection combines this information with SQLite outcomes to retain successful findings while continuing discovery.

To inspect the exported queue after a scan:

```shell
node --input-type=module -e "
  import { readFileSync } from 'node:fs';
  const state = JSON.parse(readFileSync('./results/20261211_165351_example.com_289/checkpoints/temporary-scan-state/crawlee-queues.json', 'utf8'));
  console.table(state.queues.flatMap(queue => queue.requests.map(item => ({
    url: item.request.url,
    queueState: item.state,
    discoveryComplete: item.request.userData?.oobeeDiscoveryComplete ?? false
  }))));
"
```

To inspect progress after a scan (no separate SQLite CLI installation needed):

```shell
node --input-type=module -e "
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync('./results/20261211_165351_example.com_289/checkpoints/temporary-scan-state/progress.sqlite', { readOnly: true });
  console.table(db.prepare('SELECT url, status, attempts, http_status, findings_file FROM pages').all());
  db.close();
"
```

`checkpoint.snapshots/` contains immutable metadata snapshots. Each checkpoint is restored together with its referenced shared asset files. The first checkpoint retains the seed before crawling starts. After every `--checkpoint-every-outcomes` recorded page outcomes, new crawl work pauses and active requests finish before publication. Successes, failures and exclusions count; discovered pending URLs and discovery-only click passes do not. Internal retries can add outcomes for the same URL. With parallel requests, the checkpoint may cover more than X outcomes because active requests are allowed to finish. A final checkpoint captures remaining progress before report generation.

For checkpoint-enabled scans, the effective maximum concurrency is the smaller
of the requested/default concurrency and the checkpoint interval. For example,
`-t 10 --checkpoint-every-outcomes 2` uses at most two concurrent requests. This
limits work in flight while retaining the pause-and-drain approach; it does not
guarantee snapshots at exact multiples of the interval. Ordinary scans keep their
existing concurrency behavior. With `OOBEE_VERBOSE=true`, the CLI explains any concurrency reduction and logs the requested and effective values.

Each snapshot contains a complete SQLite backup, exported Crawlee queue,
configuration and `checkpoint.json`. Findings and captures stay in shared folders
beside `checkpoint.snapshots/`. For example, C2 lists the accepted files for Pages
1–2; C4 lists the files for Pages 1–4, reusing Pages 1–2 without another copy.
There is no findings-location map or dependency on older snapshot folders.

Required assets are derived from scanned SQLite rows and their findings JSON.
Unreferenced findings are ignored. Do not delete shared files while any
retained checkpoint references them. Older snapshot metadata is not needed to
restore the latest checkpoint. Report ZIPs include accepted images/captures under
`checkpoints/`, but exclude findings, database, queue and checkpoint metadata.
For five successful pages, concurrency 1 and interval 2, checkpoints cover 0, 2,
4 and 5 outcomes. The `C<outcome-count>-<uuid>` name identifies an outcome count,
not a URL offset.

`latest.json` points to the last completely published snapshot:

```json
{
  "schemaVersion": 1,
  "scanId": "d377eef2-3ea4-459a-8ae3-bc6622b329b0",
  "checkpointId": "C4-<uuid>",
  "checkpointDirectory": "checkpoint.snapshots/C4-<uuid>",
  "publishedAt": "2026-12-02T05:00:00.000Z",
  "outcomeCount": 4
}
```

Publication writes into a temporary directory, flushes its files and renames it to its final snapshot name. Only then is a temporary latest pointer written and renamed to `latest.json`. A failed publication leaves the previous complete pointer available and stops the tracked scan. A complete snapshot whose pointer update failed may remain unreferenced; it does not replace the previous checkpoint. Earlier snapshots remain available. Working files and checkpoints require retained disk storage. For cloud use, the wrapper owns uploading/downloading complete checkpoints; Oobee restores the downloaded local files.

Reusing an existing checkpoint directory for a new scan is refused. Cloud wrappers transfer the local checkpoint bundle themselves. Reports read retained and new accepted findings directly from the files referenced by SQLite. The shared report writer, independent result-pair merger and `generateReports()` entry point are described under Development and Testing Helpers.

## Sitemap scans

Start a new remote sitemap scan with a fresh checkpoint directory
(replace the example URL with your sitemap):

```shell
npm run cli -- -c sitemap -u https://example.com/sitemap.xml -p 5 -t 1 \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir auto \
  --checkpoint-every-outcomes 2
```

After interruption or completion, use the same checkpoint-path flow as Website scans:

```shell
npm run cli -- -c sitemap \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir ./results/20261211_165351_example.com_289/checkpoints
```

The first scan reads the sitemap/index through the existing parser, places all
accepted initial requests in the retained `crawlSitemap` queue and records their
URLs as pending in SQLite. The initial checkpoint captures this complete work
list before page scanning starts. An interruption during the initial sitemap
loading, before any checkpoint is published, requires a fresh start.

Resume restores that work list instead of fetching child sitemaps again or adding
URLs from a changed sitemap. The existing startup connectivity check still runs
against the entry URL. The optional `sitemapFetchSummary` in `crawlee-queues.json`
retains original source counts for the report. Standalone Sitemap scans process their retained URLs and
retries; they do not discover ordinary page links as Website scans do.

Findings persistence, cumulative page limits, eligible failure retries, HTTP 410
exclusion, checkpoint publication and report generation follow the Website
resume rules. Ordinary scans without checkpoint options keep their existing
RequestList/queue behaviour. Intelligent and local XML/TXT sitemap support are
described below; the cloud wrapper's existing `crawlDomain` mode is unchanged.

Manual verification with real CLI, Chrome and axe:

```shell
npm run build && OOBEE_RESUME_TEST_BROWSER=chrome \
  node --use-system-ca --test tests/resumeSitemap.browser.test.mjs
```

Optionally set `OOBEE_RESUME_TEST_DIR` to a fresh directory to retain predictable
artifact paths. The five-page fixture tests a sitemap index, forced interruption
with newer working findings, a published-checkpoint-only handoff to a fresh
directory, repeated resumes, 403/529 recovery, 410 exclusion, unchanged source
counts after sitemap changes and cumulative HTML/PDF/CSV/JSON reports. Fixture
browser routing and DNS substitution are test-only; production network guards
are unchanged. The test needs local browser, loopback-server and owned-process
inspection/termination permissions and is excluded from `npm test`.

## Restore a local checkpoint

For a real website, use the checkpoint path printed by the original scan
(replace the example generated folder with yours):

```shell
npm run build && OOBEE_VERBOSE=true npm run cli -- -c website \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir ./results/20261211_165351_example.com_289/checkpoints
```

On resume, Oobee reads the internal scan ID from the published `latest.json` and
validates the selected snapshot, queue, database and findings against that identity.
The checkpoint folder name does not need to match the ID. During development, use fresh scans after
checkpoint-format changes; backward compatibility is deferred until release.

Keep the original scanner on every invocation: `-c website` / `2`, `-c sitemap` / `1`, `-c intelligent` / `4`, or `-c localfile` / `5`. A concrete checkpoint path selects resume; `auto` or a fresh destination with a URL starts a checkpointed scan. The former `-c 6` / `-c resume` action is removed. Existing directories without a complete checkpoint are never overwritten. Saved settings remain authoritative. The URL, page limit and checkpoint interval may be omitted on resume or repeated with matching values; conflicting values and a different scanner are rejected before browser setup. Contact details are supplied again unless telemetry is disabled. Optionally use `-e /path/to/reports` to choose the report destination. Resume uses the original saved report directory by default, regenerating cumulative reports instead of appending HTML/CSV file contents. Supplying `-e` keeps the existing custom-output-root behavior. Resumes with remaining page allowance keep normal browser/profile setup and connectivity validation. Browser profiles and login sessions are not included in checkpoints; access needed for authenticated pages must be available again.

For example, repeat the original Website command and replace `auto` with the
saved checkpoint path:

```shell
OOBEE_VERBOSE=true npm run cli -- -c 2 \
  -u https://www.tech.gov.sg -p 15 -t 5 -g y \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir ./results/your-scan-folder/checkpoints \
  --checkpoint-every-outcomes 2
```

For checkpoints created inside a generated results folder, either directory is
accepted on resume:

```shell
--checkpoint-dir ./results/your-scan-folder
--checkpoint-dir ./results/your-scan-folder/checkpoints
```

Oobee checks for `latest.json` directly in the supplied directory first. If none
exists there, it checks `checkpoints/latest.json` and uses that child directory.
Both inputs resume the same retained scan and regenerate reports in the same
saved report folder. An existing direct pointer takes precedence, including when
it is invalid; Oobee does not silently fall back to a different nested scan.
`auto` and fresh explicit destinations still select new scans. Without `-e`,
a fresh explicit destination groups reports and a `checkpoints/` child together.

The flow is:

1. Read `latest.json` and validate the referenced checkpoint's identity, supported schema versions, SQLite integrity, queue/count consistency and each referenced findings file's content hash.
2. If the retained successful count has reached the saved page limit, regenerate reports directly from its saved findings without running a crawler, checking website connectivity, changing working state or publishing another checkpoint. The PDF writer still launches its reporting browser. Otherwise prepare a fresh working directory from that checkpoint. Rebuild the native Crawlee queue through its public API, without restoring stale request locks. Only replace `temporary-scan-state/` after preparation succeeds. Existing snapshots and the latest pointer stay unchanged during restoration.
3. Load successful page summaries and skip their axe scans; reports read the saved findings directly. Continue pending/interrupted requests and eligible failed URLs. Excluded URLs, including HTTP 410, stay excluded. A successful page with unfinished discovery can be visited to discover links without repeating axe.
4. Enforce the original successful-page limit across retained and new successes. Continue checkpoint outcome counts from the restored checkpoint; discovery-only visits do not add outcomes. New periodic/final checkpoints retain all accepted findings.
5. Generate reports through the existing pipeline, including retained and newly successful pages.

Verbose resume logs show `Resume checkpoint validated`, `Resume queue rebuilt`, `Resume working state restored`, `Checkpointed scan restored` and a `Retained accessibility findings available` summary. These identify the restored checkpoint, rebuilt queue and successful evaluations available for reuse.

Use one active worker per scan ID. Restore always starts from the published checkpoint; newer local working files are not reused. Resume can be repeated after interruptions or completion while eligible work and successful-page allowance remain. Retained successes are reused, and the original successful-page limit applies across every attempt. Start a new scan with a fresh checkpoint location to evaluate previously successful pages again. The standalone report command is documented below. Checkpoints retain findings JSON, referenced accessibility issue screenshots, and enabled page capture files.

## Recover reports after the page limit is reached

If a process stops after saving its complete checkpoint but before finishing or
uploading reports, repeat the same resume command. When the checkpoint already
contains the maximum successful pages, Oobee rebuilds HTML, PDF, CSV and the
configured JSON outputs from its accepted findings. It also rebuilds the report
ZIP. This happens on every completed resume, even when reports already exist.

Reports replace the files in the saved report directory. An explicit `-e` output
root creates a report folder beneath that root, allowing a fresh cloud task to
upload the regenerated reports normally. The website and original XML/TXT sitemap
are not needed. A browser remains required to render the PDF.

This reporting path reads the published SQLite database without modifying it. It
does not restore `temporary-scan-state/`, retry failed pages, advance `latest.json`, create a
new checkpoint or add active scan time. Report dates come from the saved scan
start and selected checkpoint creation time. Missing or corrupt checkpoint
findings cause an error before reporting starts. Report-generation failures exit
with an error; the checkpoint stays available for another attempt. Partial report
files can remain until that attempt succeeds. Screenshot and DOM assets that were
not retained in the checkpoint cannot be reconstructed.

## Active scan duration across resumes

Checkpointed reports add the active scanning time retained from previous attempts
and the current attempt. For example, 20 minutes of scanning, a 10-minute wait,
and a five-minute resume produces **25 minutes** of total active scan time.
Concurrent page handlers share one attempt timer; their individual durations are
not added together.

SQLite's `scan_metadata` stores `scan_id`, `started_at` (the first measured scan
start) and `active_duration_ms` (accumulated active milliseconds). Each checkpoint
includes that timing in its SQLite backup. The final checkpoint freezes the timer
before report generation. The CLI scan summary displays
`Total active scan time: 25 minutes` for a 25-minute scan, including retained
time from previous attempts. Longer durations use hours, minutes and seconds;
for example, 11789.5 seconds displays as `3 hours 16 minutes 29.5 seconds`.
The same message is written to info logs when
`OOBEE_VERBOSE=true` (including cloud-wrapper runs). It also appears when a
completed resume regenerates reports without scanning pages. The HTML About
panel and PDF summary do not display this metric. `activeScanDurationMs` remains
available in `scanData.json` and the embedded HTML data. `startTime` and `endTime`
retain the actual first-start/latest-finish dates, so subtracting them includes
waiting time and is not the active duration.

The timer covers the crawl attempt, including its queue/browser setup and
periodic checkpoint work, but excludes initial CLI/profile/connectivity setup,
report generation and gaps between attempts. A hard
crash can lose time after the last published checkpoint, just as it can lose
unpublished page outcomes. Resume requires the current database schema, including
its timing columns; older development databases are not migrated.
The saved `scanDuration` / `-l` limit still applies per invocation; the cumulative
report metric does not change that runtime limit.

## Resume in cloud workers

Oobee reads and writes local files through `--checkpoint-dir`. The wrapper owns
S3 upload/download and starts replacement ECS tasks. Pass a writable local path
such as `/tmp/oobee-resume/techgov-001`; an S3 URI is not a local checkpoint path.

1. Start a scan with a fresh local checkpoint directory and enable
   `OOBEE_VERBOSE=true` to receive checkpoint notifications. Oobee generates its
   internal scan ID; wrappers read it from the published checkpoint.
2. Buffer each structured `checkpoint.assets` event by its checkpoint ID. When
   the matching `Checkpoint published:` marker arrives, upload the exact files
   named in its `assets` and `snapshotFiles` arrays. Uploads are serialized; no
   local `latest.json`, SQLite or findings JSON is read to discover files. Initial
   and final checkpoints also provide instructions when `assets` is empty.
3. The wrapper retains shared paths from earlier successful uploads, adds the
   event's new paths and saves that cumulative list in its S3 `transfer.json`.
   After all files and this inventory are uploaded, publish remote `latest.json`
   using the event's `latestCheckpoint` object. Reuse existing assets. A failed
   upload keeps the previous remote pointer available. The `previousCheckpointId`
   chain detects missing checkpoint instructions and prevents advancing past a gap.
4. To resume, read remote `latest.json` and its wrapper-owned `transfer.json`.
   Download the selected metadata and listed shared assets, preserving their
   relative paths, then start Oobee. The wrapper does not interpret scan data;
   Oobee validates SQLite, findings and captures before restoring. Older snapshot
   folders and working files are not required. For example:

   ```shell
   OOBEE_VERBOSE=true npm run cli -- -c website \
     -k "GovTech Accessibility:accessibility@tech.gov.sg" \
     --checkpoint-dir /tmp/oobee-resume/techgov-001
   ```

5. Continue uploading new checkpoints and upload the generated reports when the
   attempt finishes. Wrappers must pass the original scanner instead of the removed
   resume action. A completed resume also generates reports, so a replacement task
   can recover outputs lost after the last checkpoint. Only one worker may write this scan's checkpoint location at
   a time. Each later resume follows the same procedure and retains the cumulative
   results in the latest complete uploaded checkpoint.

For example, if S3 retains Pages 1–20 and the task stops during Page 22, a fresh
task retains those 20 findings and repeats any work after that checkpoint.

## Resume logging

Set `OOBEE_VERBOSE=true` for scan identity, concrete storage paths, restore
validation and queue summaries, retained-success counts, checkpoint pause/drain
messages and final outcome totals. Quiet mode still prints errors to stderr and
writes them to the log file. Unset, empty, `false` and `0` disable verbose logging
unless `RUNNING_FROM_PH_GUI` enables it.

Cloud wrappers should assemble complete stdout lines, parse Oobee's JSON log
entries and use the existing `message` prefix to trigger serialized uploads:

```json
{"timestamp":"2026-12-14 08:58:03","level":"info","message":"Checkpoint published: C2-721362e1-dfd9-4c98-bb02-43e1a8952660; scanId=techgov-001, outcomes=2, scanned=2, findings=2, reason=periodic"}
```

The checkpoint interval counts outcomes, including failed attempts and retries;
`C140` can therefore coexist with a 100-successful-page limit. Use `checkpoint.json`
or SQLite to distinguish successful pages, failures, pending work and exclusions.

After every complete local publication, Oobee emits one structured
`checkpoint.assets` info log before the matching `Checkpoint published:` marker.
The normal timestamp/level/message fields are preserved, and event fields appear
at the top level, so a consumer needs only one `JSON.parse(line)`.
The event includes:

- `scanId` and `checkpointId`: identify the transfer.
- `previousCheckpointId`: the preceding published checkpoint, or `null` for a new scan.
- `latestCheckpoint`: the exact pointer object the wrapper publishes remotely last.
- `snapshotFiles`: the four immutable metadata files, each with a checkpoint-relative
  `relativePath` and absolute local `filePath`.
- `assets`: only newly referenced findings, issue screenshots and optional captures,
  with the same path fields. Previously retained files are not listed again.

A shortened example follows; three of the four snapshot-file entries are omitted:

```json
{
  "timestamp": "2026-12-18 10:00:00",
  "level": "info",
  "message": "Checkpoint files available",
  "event": "checkpoint.assets",
  "scanId": "example-scan",
  "checkpointId": "C2-<uuid>",
  "previousCheckpointId": "C0-<uuid>",
  "latestCheckpoint": {
    "schemaVersion": 1,
    "scanId": "example-scan",
    "checkpointId": "C2-<uuid>",
    "checkpointDirectory": "checkpoint.snapshots/C2-<uuid>",
    "publishedAt": "2026-12-18T02:00:00.000Z",
    "outcomeCount": 2
  },
  "snapshotFiles": [
    {
      "relativePath": "checkpoint.snapshots/C2-<uuid>/progress.sqlite",
      "filePath": "/tmp/example/checkpoints/checkpoint.snapshots/C2-<uuid>/progress.sqlite"
    }
  ],
  "assets": [
    {
      "relativePath": "findings/<hash>.json",
      "filePath": "/tmp/example/checkpoints/findings/<hash>.json"
    }
  ]
}
```

The four snapshot files are `checkpoint.json`, `scan-config.json`, `progress.sqlite`
and `crawlee-queues.json`. Empty `assets` arrays still accompany initial/final
checkpoint instructions so their metadata can be uploaded. Wrappers must pair the
instruction with the matching marker rather than reading a potentially newer
local pointer. A file being new to Oobee does not prove whether it already exists
in S3; wrappers may skip previously uploaded objects or check their presence.

`checkpoint.json` stays free of asset lists. The wrapper's remote `transfer.json`
is transport metadata listing paths it has uploaded, used to restore a new task
without parsing accessibility results. Oobee remains cloud-agnostic.

Deferred restore optimization: benchmark restore time and total findings size with 1,000+ pages. Consider validating and copying each findings JSON into staging in a single source-file read to reduce disk I/O. Retain the current checks and ensure every referenced findings file is validated before replacing `temporary-scan-state/`.

Deferred correctness work: revisit large-data handling for both resumed reports
and independent result merging.
Preserve the existing streamed output while reviewing:

- Whole-file JSON reads/parsing and loading multiple inputs together.
- In-memory merging/cloning before disk-backed item storage; consider streamed
  parsing and disk-backed selection/staging.
- Large individual pages, rules, HTML groups and discovery snapshot serialization.
- Browser reassembly, decompression and parsing of the embedded report payload.
- Byte-size stress tests near the previous `Invalid string length` failure, with
  memory measurements and both single-large-item and multiple-large-input cases.

The 1,005-page fixture does not establish arbitrary-size safety. Base64/chunking
and a larger Node heap do not remove per-string limits. This TODO is deferred
by user decision and is separate from restore I/O tuning.

## Resume from a local XML or TXT sitemap

The local sitemap route (`-c localfile`, equivalent to `-c 5`) can use the same
HTML-only progress tracking and checkpoints:

```shell
npm run build && npm run cli -- -c localfile \
  -u /absolute/path/to/sitemap.xml \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  -b chrome -d Desktop -p 10 -t 1 -g yes \
  --checkpoint-dir auto \
  --checkpoint-every-outcomes 2
```

Resume with `-c localfile` / `5`, the saved checkpoint directory, and fresh
contact details. Omit the source path and scan settings. The complete checkpoint
retains the HTTP(S) URL list, fetch diagnostics, outcomes and accepted findings;
a restored attempt does not reread or require the original XML/TXT file. A new
scan still requires its source file before the first checkpoint is published.
Direct local HTML/PDF resume is not supported. Oobee consumes
local checkpoints; cloud upload/download and business-specific S3 paths belong to
the caller or wrapper.

Manual verification with real Chrome, CLI and axe (includes removing the original
XML before restoring into a fresh directory):

```shell
OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test \
  --test-name-pattern='local sitemap resume' tests/resumeSitemap.browser.test.mjs
```

## Resume an intelligent scan

Intelligent scans keep the same sitemap-first and supplementary domain-crawl
workflow. Enable checkpoints through the existing CLI:

```shell
npm run build && npm run cli -- -c intelligent \
  -u https://www.tech.gov.sg \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  -b chrome -d Desktop -p 5 -t 1 -g yes \
  --checkpoint-dir auto \
  --checkpoint-every-outcomes 2
```

Resume using the same local checkpoint location (or a complete bundle downloaded
there by your wrapper):

```shell
npm run cli -- -c intelligent \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir ./results/20261211_165351_example.com_289/checkpoints
```

On the first attempt, Oobee discovers sitemaps from robots.txt or its existing path
probes and queues their accepted URLs before the seed checkpoint. If no sitemap
is found, it starts domain crawling. Initial sitemap discovery/loading before that
first checkpoint is not resumable.

Checkpoint-enabled intelligent scans use two native queues: `crawlIntelligent-sitemap`
for the original sitemap URLs, and `crawlIntelligent-discovery` for additional links.
Sitemap handlers save newly discovered URLs in the second queue without scanning
them yet. Discovery workers start only after the sitemap queue finishes its work
for that invocation, and only if the successful-page budget allows more scans.

The existing v1 queue export captures both queues and the crawl phase together
(request records and counts are omitted here):

```json
{
  "intelligentCrawl": {
    "phase": "domain",
    "sitemapUrls": ["https://www.example.com/sitemap.xml"]
  },
  "queues": [
    { "name": "crawlIntelligent-sitemap", "role": "sitemap" },
    { "name": "crawlIntelligent-discovery", "role": "discovery" }
  ]
}
```

A restored attempt rebuilds both published queues rather than fetching changed
sitemap lists. Eligible sitemap failures return to the sitemap queue and receive
priority over discovery work, even if the previous attempt reached the domain
phase. A failed URL can be retried by the existing retry policy; it does not block
the discovery phase indefinitely once its queue work is handled for this attempt.
Known sitemap URLs stay in the sitemap queue when rediscovered as links.

For example, if the sitemap lists 100 URLs and the limit is 50 successful pages,
50 successful sitemap evaluations fill the budget; discovered URLs remain queued.
Concurrency can change completion order within a queue. This separation does not
guarantee identical first-N URL selection across interruptions.

Both phases share SQLite, retained findings, checkpoint outcome counts and the
original successful-page budget. Accepted child URLs are recorded before the
parent finishes; unfinished discovery can reopen with saved findings, skipping
axe. The orchestrator writes one final checkpoint after its phase crawlers have
drained. Standalone Sitemap, Website and local-file scans retain their existing
single-queue behavior, as do intelligent scans without checkpoint options. S3
transfer remains the wrapper's responsibility.

Manual verification uses a real five-page CLI/Chrome/axe fixture, two sitemap
sources, interruptions in both phases, fresh-directory handoffs, failure recovery,
changed sitemap lists, sitemap priority on resume, buffered discovered links and
repeated report generation after the budget is reached:

```shell
OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test \
  tests/resumeIntelligent.browser.test.mjs
```

## Failure retries and repeated resumes

Run the real CLI and axe against a six-page loopback fixture, starting once and resuming four times:

```shell
npm run build && OOBEE_RESUME_TEST_BROWSER=chrome \
  OOBEE_RESUME_TEST_DIR=./results/retry-demo-001 \
  node --use-system-ca --test tests/resumeRetries.browser.test.mjs
```

Use a fresh directory. Omit `OOBEE_RESUME_TEST_DIR` to create a temporary artifact folder, whose path is printed and retained. Use `OOBEE_RESUME_TEST_BROWSER=chromium` when Playwright Chromium is installed. The test starts and stops its own fixture. This browser suite is separate from `npm test`.

Page 1 links to Pages 2–6. The fixture changes its responses between invocations:

| Invocation | Page 2 | Page 3 | Page 4 | Page 5 | Page 6 | Expected successful pages |
|---|---|---|---|---|---|---|
| Initial scan | 403 | 429 | 410 | 500 | 529 | 1 |
| First resume | 404 | 500 | 200 | 529 | 529 | 1 |
| Second resume | 200 | 529 | 200 | 200 | 529 | 3 |
| Third resume | 200 | 200 | 200 | 200 | 200 | 4 |
| Fourth resume | 200 | 200 | 200 | 200 | 200 | 4 |

Page 1 always returns 200. Page 4 remains excluded after its initial 410 and must not be requested again, even though the fixture would now return 200. Previously successful pages retain their findings and attempt counts. The entry URL still receives the existing CLI connectivity check on each invocation.

A retained success may receive a discovery-only visit if its saved queue record is pending or discovery is unfinished; its axe findings and attempt count must remain unchanged. Browser pool profiles are retained during checkpoint pauses and cleaned up after the browser closes.

The original successful-page limit is four, with concurrency two. On the third resume, only one of the remaining Pages 3 and 6 can become an accepted success. The other remains unfinished/failed. The fourth resume prints that the cumulative limit has been reached and regenerates reports from saved findings without rescanning pages or changing the checkpoint. Checkpoint outcome counts can exceed successful-page counts because failures and internal retries also count.

The artifact folder contains `attempt-1.log` through `attempt-5.log`, `requests.json`, `inspection.json`, the scan state under `scan/`, and generated reports under `reports-1/` through `reports-5/`; the fifth attempt regenerates reports from the completed checkpoint without scanning more pages. Successful URLs must appear only once in each report and agree with SQLite. Each accepted fixture result must have HTTP 200. If navigation returns no response, Oobee uses the observed main-document response. If neither source is available, the URL remains failed with unknown HTTP status 0 and no successful findings, eligible for a later resume. The fixture contains real axe violations; only its HTTP response schedule is controlled. Child processes disable telemetry and S3 report upload for this local test.

Fast state-only coverage runs with `npm test`. To verify the concurrent original/retry-request case separately:

```shell
OOBEE_REDIRECT_TEST_BROWSER=chrome node --use-system-ca --test \
  --test-name-pattern='website resume accepts' tests/localSitemapRedirect.test.mjs
```

## Report generation tools

### Shared report writer

`generateArtifacts()` aggregates the scan dataset for ordinary scans, or the
SQLite-referenced findings files for checkpoint-enabled scans. It calls
`writeReportArtifacts()` in `src/mergeAxeResults/reportArtifacts.ts` with prepared
summaries and the disk-backed `ItemsStore` to write HTML, PDF, CSV, JSON and the
sitemap. JSON retention, streamed output and the existing report formats are
preserved. Scan cleanup, telemetry and ZIP packaging remain in `generateArtifacts()`.
The result merger below prepares independent results; `generateReports()` connects
it to this writer.

Verify the extraction with:

```sh
npm run build && node --use-system-ca --test tests/reportArtifacts.test.mjs
```

These tests render real reports and mock only the PDF browser calls. The existing
`tests/resumeRetries.browser.test.mjs` suite verifies the real CLI, axe and PDF output.

### Merge existing result pairs

`mergeScanResults()` accepts an array of parsed `scanData.json` / `scanItems.json`
pairs and returns one JSON-serializable `{ scanData, scanItems }` pair. It does not
change source files, scan pages or generate report files.

```js
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mergeScanResults } from './dist/mergeAxeResults/mergeScanResults.js';

const reportDirectories = ['./reports/first-report', './reports/second-report'];
const pairs = await Promise.all(reportDirectories.map(async directory => ({
  scanData: JSON.parse(await readFile(path.join(directory, 'scanData.json'), 'utf8')),
  scanItems: JSON.parse(await readFile(path.join(directory, 'scanItems.json'), 'utf8')),
})));
const merged = await mergeScanResults(pairs);
await writeFile('./merged-results.json', JSON.stringify(merged, null, 2));
console.log(merged.scanData.mergeMetadata);
```

- Each pair requires valid `startTime` and `endTime`. For the same exact requested
  URL, the outcome from the latest scan `endTime` wins, regardless of array order.
  Equal timestamps use the later array entry. Within a single pair, a successful
  result takes precedence over failed attempts for that URL.
- A newer success replaces that page's older findings completely, including issues
  that have been resolved. A newer failure removes the older successful findings
  from the combined report data. URLs absent from newer results retain their
  earlier outcomes. This independent-merger policy does not change resume's
  retention of saved successes.
- Counts, affected-page lists, top issues, HTML groups, page breakdowns and scores
  are rebuilt from the selected results using the installed Oobee scoring code.
  Report-level display metadata comes from the latest input; the time range spans
  all inputs. `storagePath` is cleared for a future report caller to supply.
- Devices, viewport labels/dimensions and enabled-check settings must match. The
  merger uses URL identity and rejects Custom-flow reports, whose separate steps can
  share a URL. Query strings and redirect aliases retain their distinct identities.
- Use full `scanItems.json` files, rather than summaries or the HTML's light payload.
  Current exports omit passed items. The merger recovers per-page/per-rule passed
  counts from `scanData.scanPagesDetail` when available; it cannot recreate omitted
  item details. `scanData.mergeMetadata` records source dates, missing-count/detail
  URLs and warnings. If passed counts are unavailable, `totalItems` contains only
  known occurrences and `passedCountsComplete` is false. These limitations survive
  merging an already-merged pair again.
- Input JSON is parsed in memory. Screenshot/DOM assets are not copied. The report command below generates files from these result pairs.

Verify the merger and its compatibility with real exported report data:

```sh
npm run build && node --use-system-ca --test tests/mergeScanResults.test.mjs tests/reportArtifacts.test.mjs
```

### Generate reports from result pairs

`generateReports()` accepts one or more parsed result pairs, calls the merger,
restores runtime template references and writes the combined HTML, PDF, CSV and
JSON reports. It uses the same `writeReportArtifacts()` as normal and resumed scans.

```js
import { generateReports } from './dist/mergeAxeResults/generateReports.js';

// `pairs` is the array loaded in the preceding example.
const reports = await generateReports({
  results: pairs,
  outputDirectory: './reports/merged-001',
  preferredBrowser: 'chrome',
  generateJsonFiles: true,
});
console.log(reports.htmlPath, reports.pdfPath, reports.csvPath);
console.log(reports.scanDataPath, reports.scanItemsPath);
```

The output directory must be new; existing directories are refused. Parent folders
are created as needed. JSON output defaults to enabled. With `generateJsonFiles:
false`, JSON/base64 intermediates are removed after the HTML has embedded their
data, and the returned JSON paths are absent.

The generated folder contains `report.html`, `summary.pdf`, `report.csv`,
`scanDetails.csv`, `sitemap.txt` and, when enabled, the existing JSON/base64 artifacts.
Full non-passed items are written into a temporary disk-backed `ItemsStore` and read
by the existing writers; temporary items are removed on completion or failure.
Input objects, source files and active Crawlee storage are preserved. This entry
point does not package a ZIP or submit telemetry. Source screenshot/DOM assets are
not copied.

Passed counts must be complete to generate reports. Omitted passed item details
are supported when counts can be recovered from the source page summaries; if
counts are unavailable, generation fails before creating the output folder. The
entry point also fails if PDF rendering does not produce a non-empty PDF. A failure
can leave partial report files in the newly created folder for inspection.

Normal/resumed scans retain their existing orchestration:

```text
Normal / resumed scan → generateArtifacts() → writeReportArtifacts()
Exported result pairs → generateReports() → mergeScanResults() → writeReportArtifacts()
```

The CLI scan/resume commands retain their existing flow. The report command is
documented under "Generate reports from the command line" below. Parsed input pairs and merge selection
are still held in memory; the tests verify a 1,005-page fixture rather than
claiming streaming JSON input or a fixed memory bound.

Automated verification uses real templates, JSON, CSV and compression with mocked
PDF browser calls. The large fixture exercises multiple embedded HTML chunks:

```sh
npm run build && node --use-system-ca --test tests/generateReports.test.mjs tests/reportArtifacts.test.mjs
```

For a real PDF and interactive HTML verification with synthetic 1,005-page findings
(no accessibility crawl), use Chrome/Chromium and a fresh artifact directory:

```sh
OOBEE_REPORT_TEST_BROWSER=chrome \
  OOBEE_REPORT_TEST_DIR=./results/report-generation-001 \
  node --use-system-ca --test tests/generateReports.browser.test.mjs
```

The manual test retains the generated reports and `inspection.json`, checks the
PDF text and opens the HTML in the browser to verify decoded totals. It is excluded
from `npm test`. The real CLI/axe/resume fixture remains
`tests/resumeRetries.browser.test.mjs`.

### Generate reports from the command line

Build once, then use the common report command instead of the former HTML-only
runners. By default it generates HTML, PDF, CSV and JSON through `generateReports()`;
`--html-only` supports template previews from a single saved snapshot:

```sh
npm run build

# Regenerate one exported report into a fresh folder.
npm run reports:generate -- ./results/first-report \
  --output-dir ./results/regenerated-001 --browser chrome

# Merge multiple exported reports and generate all report formats.
npm run reports:generate -- ./results/first-report ./results/second-report \
  --output-dir ./results/merged-001 --browser chrome

# Use the combined JSON pair written by mergeScanResults(), or a JSON array of pairs.
npm run reports:generate -- ./merged-results.json \
  --output-dir ./results/regenerated-002 --browser chrome

npm run reports:generate -- --help
```

Each input directory must contain `scanData.json` and full `scanItems.json`.
Alternatively, supply a JSON file containing `{ "scanData": ..., "scanItems": ... }`
or a non-empty array of those pairs. Directory and JSON-file inputs can be mixed.
Raw Crawlee storage folders and checkpoint directories are not exported result pairs.

For CSS, HTML or EJS template previews, older exports may contain only
`itemsCount` and `htmlGroups`, rather than full per-page findings. Use HTML-only
mode to render one saved report without rescanning or launching a PDF browser:

```sh
npm run build && npm run reports:regenerate-html-only -- ./results/first-report \
  --output-dir ./results/css-preview-001
```

The `reports:regenerate-html-only` script supplies `--html-only` automatically.
This mode preserves the saved counts and HTML groups and refreshes template
reference maps from the current code. It writes only `report.html`. It accepts
exactly one result pair and does not merge inputs or generate CSV/PDF/JSON.
Full report generation still requires complete non-passed findings; grouped
representatives cannot safely reconstruct every original occurrence or message.

`--output-dir` / `-o` is required and must identify a new folder. `--browser` / `-b`
accepts `chrome`, `chromium` or `msedge`; PDF generation requires an available browser.
JSON output is enabled by default; add `--no-json` to remove JSON/base64 files after
embedding their data in the HTML. Inputs are preserved. Merge policies and passed
count requirements are the same as the modules documented above.

A successful command prints a `reports.generated` JSON event with the input paths,
output paths and merge metadata. Argument, input, merge or generation errors exit
with code 1. The command generates report files; it does not perform a crawl.

The previous HTML-only runners and unused `generateHtmlReport()` helper have
been removed. Use the common commands above for full report generation or
HTML-only template previews. No `tsx` installation is needed for the compiled runner.

After building, run `node --use-system-ca --test tests/runGenerateReports.test.mjs`
for command tests. They run real child processes and writers with a mocked PDF
browser. The manual `tests/generateReports.browser.test.mjs` suite now uses the
command with a JSON array input, real Chrome PDF generation and HTML verification.
