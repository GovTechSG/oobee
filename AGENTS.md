# Oobee Developer Guide

> **Keep this file up to date.** When you make changes that affect architecture, crawl behavior, environment variables, or testing considerations described here, update the relevant section in the same commit.

Oobee is a web accessibility scanner that crawls websites and runs axe-core + custom checks against each page, producing HTML/PDF/CSV/JSON reports.

## Architecture Overview

```
User Input (CLI / npm API)
    ↓
combine.ts (orchestrator)
    ↓ routes by ScannerTypes
Crawler (crawlDomain / crawlSitemap / crawlIntelligentSitemap / crawlLocalFile / runCustom)
    ↓ uses Crawlee PlaywrightCrawler
Page Handler (axe-core injection + custom checks)
    ↓ ordinary scan: Crawlee dataset; tracked scan: SQLite-referenced findings JSON
generateArtifacts() in mergeAxeResults.ts
    ↓ reads the selected findings source, aggregates, prepares summaries and HTML groups
writeReportArtifacts() in mergeAxeResults/reportArtifacts.ts
    ↓ writes report files using disk-backed items and streamed payloads
Reports (HTML, PDF, CSV, JSON, sitemap.xml)
```

## Entry Points

| Entry | File | Purpose |
|-------|------|---------|
| CLI | `src/cli.ts` | yargs-based CLI, calls `combineRun()` |
| Interactive CLI | `src/index.ts` | Inquirer prompts, calls `combineRun()` |
| npm API | `src/npmIndex.ts` | Programmatic `init()` for external consumers |
| Report command | `src/runGenerateReports.ts` | Generates report files from saved result pairs |
| Orchestrator | `src/combine.ts` | Routes scan type, manages lifecycle, calls `generateArtifacts()` |

### Resume scans

- Master rebase integration: retain the existing localized CLI option builder and strict Docker build alongside resume. The English/Japanese CLI bundles include resume options; URL-required errors use the CLI language while `-c resume` still omits the URL. Save and reapply the report/axe language on resume. The shared report writer supplies master’s template translation helpers, and saved-report generation refreshes reference maps in the saved report language. Keep both README help blocks generated with `scripts/updateReadmeCliHelp.mjs`. Verify build and the combined unit suite, including localized CLI validation and saved Japanese HTML preview coverage.

- Current roadmap/status: milestones 1–12 and agreed scanner coverage (13) are committed. The user verified wrapper-owned S3/ECS recovery and reports (14–15) for Website, Sitemap, local XML/TXT sitemap and Intelligent scans. Preview removal, S3 option removal and resume logging cleanup are committed; shared `FileTypes` usage and final workflow documentation are the current review step. The user owns AWS verification of the latest queue-order, scheduling and logging changes. Pending queue order (16) is committed as 4b5de279 after local unit/browser verification; cloud ordering verification remains user-run. Proceed with cleanup/refactoring in small reviewable steps. Homepage priority, large-findings correctness and restore I/O optimization are deferred by user request. Wrapper changes are separate; do not commit or deploy them without an explicit request.
- Local checkpoint placement: new scans may use --checkpoint-dir auto. buildResumeRequest() represents the unresolved destination as kind: scan-results; initializeScanState() resolves it after normal startup through getStoragePath(randomToken), reserving a fresh checkpoints/ child inside the generated per-attempt results folder. Saved configuration and checkpoint events contain the concrete local directory. This also follows -e custom output roots. Resume requires the actual saved path (auto is rejected); retained state stays in the original folder and resume reuses its saved report directory by default. An explicit -e override keeps the existing new-folder-under-output-root behavior for wrappers. Explicit paths, including wrapper /tmp paths, keep their existing meaning. The ZIP writer excludes only the active tracker's checkpoint directory, preserving checkpoint files on disk. Never relocate old folders automatically or change wrapper ownership. Unit tests cover default/custom roots and duplicate initialization; real queue-order browser coverage uses auto starts, interruption and a relocated explicit-path resume.
- Grouped-placement verification: build, 79 focused placement/restore/report/ZIP checks and the full unit suite passed (413 successes, 7 skips; 420 tests). The real Chrome/axe queue-order fixture passed auto placement in uninterrupted and interrupted scans, then an explicit relocated-checkpoint resume with retained findings and cumulative reports. Report tests keep checkpoint files readable on disk and verify their absence from the ZIP. No wrapper/AWS changes. The user reviewed and committed this extension as ec38df90.
- Cloud ownership boundary: Oobee creates complete local checkpoints and restores supplied local files with `--checkpoint-dir` and an optional `--scan-id`. The user/wrapper (`/Desktop/oobee-verification-scan`) owns S3 upload/download, remote latest-pointer publication and ECS task orchestration. Do not implement checkpoint transfer or require AWS credentials inside Oobee. Only local checkpoint paths are accepted; the removed preview and S3 CLI options are rejected. Keep the selected snapshot's relative layout and every referenced finding, and publish the remote pointer only after the complete snapshot is uploaded. Working files and older snapshots are not required for recovery. A local publication event does not confirm remote upload.

- Runtime baseline: Node.js 24, minimum 24.22.1 (matching the existing Docker/portable runtime pin). Use built-in `node:sqlite`; do not add a SQLite npm dependency or system SQLite installation. `npm run verify:sqlite` creates, writes, closes and reopens a temporary file-backed database, verifies persistence and removes it. Run this for runtime changes; CI and Docker builds run it too. This check does not implement scan tracking or resume execution.
- CLI integration: checkpointed scans use the existing `src/cli.ts` parser and localized `cliOptions` definitions, followed by the normal browser/profile setup and `combineRun()`. There is no preview execution path or separate resume CLI entry point. Ordinary scans retain their required arguments and startup path.
- `src/resume/request.ts` validates already-parsed CLI values for opted-in scans. It contains no separate argument parser or entry point. `FileTypes` from `src/constants/constants.ts` supplies the CLI choices/default and resume file-type validation; keep the existing enum values and CLI behavior. Resume loads saved configuration before normal setup, preserves the original scanner type and passes restored stores into the existing crawler.
- New HTML-only Website, remote Sitemap, Intelligent and local XML/TXT sitemap scans opt in with `--checkpoint-dir`; `--scan-id` is optional. After connectivity validation, `src/resume/scanState.ts` reserves a fresh directory, writes `scan-config.json` and creates `working/`, then scanning continues through the existing `combineRun()`. The saved configuration includes effective browser, page limit, original CLI scan options, resolved entry URL, checkpoint interval and initial run token. Contact details and derived browser-profile state are excluded. Existing directories are refused. Custom flow and direct local HTML/PDF checkpoint execution are unsupported. Run `node --test tests/resumeScanState.test.mjs tests/resumeProgress.test.mjs` after building.
- `src/resume/progress.ts` owns `working/progress.sqlite` and `working/findings/<content-hash>.json`. It is dynamically loaded only for opted-in CLI scans; an optional typed tracker passes through `Data` and `combineRun()` into `crawlDomain` and `crawlSitemap`. Known enqueued URLs start pending; pre-navigation attempts increment a counter. Failed attempts retain real HTTP status and reason; HTTP 410 and policy exclusions are excluded. Findings contain the complete existing per-page axe payload, including passed items. Write/flush/rename JSON before marking SQLite success; retain successful rows against later failures or rediscovery. Save asynchronously before `claimSlot()`, then commit SQLite and update scanned sets synchronously after the slot is claimed, preserving the successful-page budget. SQLite references determine accepted findings; unreferenced files must not be merged or checkpointed as successes. Persistence failures stop tracking/crawling rather than claim success. The CLI closes the tracker after report generation. Local checkpoint publication uses the saved outcome interval; local restore uses the published checkpoint as described below. Tests must cover reopen persistence, missing findings writes, successful-result retention and concurrent page handlers.
- `src/resume/discovery.ts` owns the opted-in Website/Sitemap queue: native `RequestQueue.open(queueName)` with a caller-supplied name (`crawlDomain` for Website, `crawlSitemap` for Sitemap) and a dedicated `MemoryStorage` under `working/crawlee/`, explicit disk persistence and a separate `Configuration`. Pass its existing queue through the optional third argument to `createCrawleeSubFolders()`; datasets and ordinary scans retain their existing storage. Native queue records retain URL, uniqueKey, userData/labels, retry data and handledAt. `working/crawlee-queues.json` is an atomic readable export refreshed at coordinated checkpoint boundaries (seed, periodic and final), not after every queue change. Snapshot reads use public `getRequest()` calls for native request-file IDs and verify the total count. Snapshot `schemaVersion` versions our exported JSON structure independently of SQLite/Crawlee/Oobee. Per user decision, keep version 1 during development with required pendingRequestIds and no legacy-format fallback; start fresh scans after format changes and defer backward compatibility until production release (see the README resume section). Unsupported schema versions are rejected. Other checkpoint metadata and SQLite also retain version 1. A native pending request may already have saved axe findings. Additionally, `request.userData.oobeeDiscoveryComplete` stays false until `enqueueProcess()` completes; Oobee can swallow a discovery error and let Crawlee mark the request handled, so resume selection also checks this flag alongside SQLite outcomes. Native handled status does not mean successful axe evaluation, and queue counts include separate retry requests. The CLI flushes this storage on close without deleting it. After building, run `node --test tests/resumeDiscovery.test.mjs` for native cross-process reopen and unfinished-discovery coverage. Queue restore rebuilds native records from published JSON through public APIs, retaining handled successes and reopening unfinished work without old locks.
- `src/resume/checkpoint.ts` publishes local checkpoints for opted-in Website and Sitemap scans. `ScanCheckpointCoordinator` receives saved configuration, progress and discovery through `Data`/`combineRun()`. Publish an initial seed checkpoint, trigger periodic publication after X recorded outcomes and always publish final state before reports. Handler callbacks schedule publication without awaiting it: `AutoscaledPool.pause()` must be allowed to drain the caller and all other active tasks, including Crawlee queue acknowledgements, before capture. Wait for active tasks after an abort too; do not resume an aborting/shutdown crawl. Count terminal page-attempt outcomes, deduplicate handler/final-failure notifications for the same request retry count, and exclude discovery-only click passes. Concurrency may take the checkpoint beyond X outcomes. Capture `progress.sqlite` with built-in `node:sqlite.backup()` and read accepted findings references from that backup. Copy only those findings, plus queue JSON, configuration and `checkpoint.json`, into a fresh staging directory; flush files and rename the directory before atomically replacing `latest.json`. Snapshots are cumulative and immutable under `checkpoint.snapshots/C<outcomes>-<uuid>/`; no existing checkpoint is overwritten. Publication errors preserve the old latest pointer and stop the tracked scan; an unreferenced complete snapshot can remain if pointer publication fails. The CLI awaits background publication before closing stores. Local restore continues outcome counts from its checkpoint and does not publish another initial checkpoint. The user has verified wrapper-owned crawlDomain cloud recovery in AWS; the standalone runner is described in milestone 12. After building, run `node --test tests/resumeCheckpoint.test.mjs` for cumulative snapshots, backup integrity, draining/concurrent outcomes, final publication and failure atomicity.
- Checkpoint scheduling: successful handlers notify `recordCheckpointOutcome()` immediately after accepting findings and committing SQLite, before finishing link discovery; final/failure notifications remain deduplicated by request and retry count. The coordinator schedules pause/drain/publication without awaiting from handlers. Checkpoint-enabled Website/Sitemap paths (including Intelligent and local sitemaps) cap the rate controller's maximum concurrency to `min(requested/default concurrency, checkpoint interval)` through `limitConcurrencyToCheckpointInterval()`. Active requests finish, so counts can still exceed the interval; this is not strict batch admission. Ordinary scans retain their existing concurrency. Tests in `resumeCheckpoint.test.mjs` and `localSitemapRedirect.test.mjs` cover the cap and prompt publication while discovery is unfinished.
- Milestone 6 development runners: `scripts/resume-fixture.mjs` serves five loopback pages with real axe violations and links 1→2/3, 2→4, 3→5. `npm run demo:resume-interruption -- --run-dir <fresh-directory> --browser chrome` launches the existing CLI at concurrency 1, interval 2, and polls committed SQLite successes. At 3 successes (configurable 1–4), it forcefully kills only its scanner process tree and browser descendants, then verifies the working DB, latest checkpoint, referenced findings and pending discovery. This is a development-only external failure trigger: no production CLI flag, crawler hook or environment variable is added. Keep artifacts (`fixture.json`, `scan.log`, `inspection.json`, nested `scan/`) for review. The expected default is 3 working successes vs 2 published successes, with Pages 3/4 pending and Page 5 not yet discovered in the checkpoint. Working DB inspection permits SQLite rollback-journal recovery; snapshot inspection is read-only. The runner exits 0 when expected interruption and invariants are verified. It needs a browser, loopback HTTP access and permission to inspect/terminate its own descendants (`ps` on POSIX, `taskkill` on Windows); it is not in the default unit suite. Restart the fixture on the saved port with `npm run demo:resume-fixture -- --port PORT` before testing local resume. Use a fresh directory and crash-after-pages 1 to verify the initial checkpoint before periodic publication. Tests/verification must preserve existing ordinary CLI behavior.
- Milestone 7 local restore: `src/resume/restore.ts` reads only `latest.json` and its published snapshot, verifies schema/scan identity, safe checkpoint references, SQLite integrity and version, manifest/queue counts and findings content hashes before changing working state. Restore into a staging folder, rebuild a fresh native queue through `ScanDiscoveryQueue.restore()` and replace `working/` only after preparation succeeds. Newer working successes are deliberately discarded to match future cloud recovery. Pending/interrupted and failed URLs reopen; excluded URLs remain handled; successful pages reopen only for unfinished discovery. Reset active request/retry metadata for new attempts, retaining request identity and user data. The CLI loads saved options before its existing browser/profile/connectivity path, supplies fresh contact details and allows a report directory override with `-e`. `crawlDomain` reloads accepted successful page summaries into its scanned sets, subtracts retained successes from the original successful-page budget and excludes retained discovery-only visits from checkpoint outcomes. Reports use `generateArtifacts()` and the shared writer described in milestone 9 below. One active worker per scan ID is assumed. Build and run `node --test tests/resumeRestore.test.mjs tests/resumeScanState.test.mjs tests/resumeCheckpoint.test.mjs`, then verify the real five-page interruption/resume flow with Chrome. Repeated-resume/failure coverage is described in milestone 8 below. Ancillary screenshot/DOM capture assets are not checkpointed in this POC.
- Record pending URLs only after queue acceptance. Crawlee applies scope filters after `transformRequestFunction`, so do not write progress inside that callback. With tracking enabled, wait for all enqueue batches, then use accepted request IDs to read their actual URLs from the queue; skip already-present requests. Browser regressions in `tests/localSitemapRedirect.test.mjs` cover same-domain/same-hostname scope, excluded and duplicate links, and more than 1000 discovered links with a two-page scan limit. After building, run `OOBEE_REDIRECT_TEST_BROWSER=chrome node --use-system-ca --test --test-name-pattern='website progress' tests/localSitemapRedirect.test.mjs` on a machine with Chrome, or omit the browser variable when Playwright Chromium is installed.
- `-c 6` / `-c resume` selects the resume CLI action. It requires a concrete local `--checkpoint-dir`; `auto` is for new scans only. `--scan-id` is optional. URL, successful-page budget and checkpoint interval come from saved configuration and must be omitted on resume. Website, remote Sitemap, Intelligent and local XML/TXT sitemap checkpoints use the same action. Do not add Resume to `ScannerTypes` or pass the action into `prepareData()` / `combineRun()` as a crawler type. Existing values 1–5 keep their meanings.
- The CLI uses the shared `cliOptions.k` requirement: `-k` / `--nameEmail` is required unless telemetry is disabled. Supply fresh contact details on resume. Example commands use `-k "GovTech Accessibility:accessibility@tech.gov.sg"`; this is an example value, not an automatic default.
- Browser pool profile cleanup: `getPostPageCloseHook()` waits for `browserClosed` before scheduling deletion of a pool profile. Zero active pages can occur during a checkpoint pause while Chrome still owns the profile; never delete it at that boundary. Register cleanup once per controller and retain the platform-specific release grace period. `tests/browserProfileCleanup.test.mjs` verifies an idle browser retains its profile, closure triggers cleanup and the pristine base profile is preserved.
- Milestone 8 retries and repeated resumes: restore clears both `rateLimitRetried` and `serverErrorRetried` along with native retry metadata, so a new invocation can use the existing retry paths. Restored original/retry records can share a URL and finish concurrently: after the asynchronous findings write, tracked Website handlers recheck `scannedUrlSet` before the synchronous slot/SQLite/scanned-list commit. Only one successful result per URL is accepted; unreferenced findings remain excluded from checkpoints. Tracked Website navigations must have an HTTP response before axe: capture the main-document Playwright response before navigation and use it if goto returns no response. Remove capture listeners at the post-navigation boundary or page close. If neither response source exists, set noRetry and fail the attempt with unknown HTTP status 0 and no findings; the URL remains eligible for a later resume. This avoids accepting an error-page DOM as a successful scan and avoids an immediate native reclaim for this case. Chrome regressions in `tests/localSitemapRedirect.test.mjs` cover an observed HTTP 529 with a null goto response and a wholly unavailable response. Ordinary scans without progress tracking retain their existing behavior. `tests/resumeRetries.test.mjs` belongs to `npm test` and verifies 403/404/429/500/529, pending/interrupted work, 410/policy exclusions, recovery on the third resume and unchanged successes on the fourth. Manual browser verification: `OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test tests/resumeRetries.browser.test.mjs`; optionally set `OOBEE_RESUME_TEST_DIR` to a fresh directory to retain predictable artifact paths. The test owns a six-page loopback fixture, launches the real CLI/axe once plus four resumes, alternates `-c 6` and `-c resume`, checks report/SQLite success agreement and the cumulative four-success budget, and retains attempt logs, request counts, checkpoints, reports and `inspection.json`. It disables telemetry, inherited proxies/Safe Browsing, circuit breakers and S3 report upload in its child processes; browser/loopback/owned-process inspection permissions are required. The manual suite is excluded from `npm test`. Also run the `website resume accepts` Chrome regression in `tests/localSitemapRedirect.test.mjs` for concurrent duplicate acceptance.
- Late milestone note — restore I/O optimization: after the functional milestones, benchmark restore time and total findings size with 1,000+ pages. Current restore reads each accepted findings JSON for validation/hash checking, copies it into staging and later reads it for page summaries and report generation. Consider combining validation and staging copy into one source-file read, hashing/parsing the same bytes that are written. Preserve validation of every referenced findings file before replacing `working/`; measure before adding concurrency or caching. Keep the current checks for the POC.
- Milestone 9 shared report writing: `src/mergeAxeResults/reportArtifacts.ts` exports `writeReportArtifacts({ allIssues, storagePath, itemsStore, randomToken, generateJsonFiles, preferredBrowser })` for already-prepared results. It writes CSV, sitemap, JSON/base64 files, summary HTML/PDF and the interactive HTML report, preserving disk-backed item reads, streamed compression/embedding, omission of passed item details from `scanItems.json`, JSON retention and existing PDF browser/fallback behaviour. Aggregation, page summaries, scores, HTML groups, screenshot movement, Crawlee/ItemsStore cleanup, telemetry, ZIP packaging and the existing return value remain in `generateArtifacts()`, which delegates file writing. `writeHTML` remains re-exported from `mergeAxeResults.ts` for existing consumers. The independent merger and report entry point are described in milestones 10–11 below; the common runner is described in milestone 12. After building, run `node --use-system-ca --test tests/reportArtifacts.test.mjs` (also in `npm test`): real templates/JSON/CSV/compression/ZIP, mocked PDF browser calls, Website/Custom findings and JSON retention/cleanup. Use the existing manual resume browser suite to verify real PDF output.
- Milestone 10 independent result merging: `src/mergeAxeResults/mergeScanResults.ts` exports async `mergeScanResults(pairs)` for parsed full `scanData` / `scanItems` JSON pairs. It returns one serializable pair without file, scan or report-writing operations. Exact requested URL is the identity; latest `scanData.endTime` wins, including newer failure over older success; timestamp ties use the later input. Within one pair, success wins over failed attempts. Replace a winning page's findings completely, retain URLs absent from newer pairs, and rebuild totals, rule/page counts, HTML groups, top issues, WCAG tags, page summaries and scores through the existing helpers. Input objects are not mutated. Require valid date ranges, matching devices/viewports/check settings and full non-passed findings; support array/keyed rule/page structures, reject Custom-flow reports until step identity is designed. Passed details may be omitted: recover per-rule counts from `scanData.scanPagesDetail`, retain explicit missing-count/detail URLs and warnings in `scanData.mergeMetadata`, and preserve those limitations on repeated merges. Missing passed counts make `totalItems` a known-occurrences total, not a complete total. Display metadata comes from the latest input, the time range spans all inputs and `storagePath` is cleared. This independent latest-outcome policy does not alter resume execution or ordinary scan behaviour. Report generation and large-result verification are described in milestone 11 below; the standalone runner is described in milestone 12. Build and run `node --use-system-ca --test tests/mergeScanResults.test.mjs tests/reportArtifacts.test.mjs`; both belong to `npm test`, including a real export round trip.
- Milestone 11 report generation: `src/mergeAxeResults/generateReports.ts` exports `generateReports({ results, outputDirectory, preferredBrowser, generateJsonFiles })` for one or more parsed result pairs. Merge through the milestone 10 policy, restore Date/function fields and current template maps, then stage full non-passed items in a fresh output-local `ItemsStore` and delegate to the existing shared writer. Keep counts/HTML groups in memory and retrieve item payloads from disk for output; this is not streaming JSON input. JSON retention defaults true. Refuse existing output folders and incomplete passed counts before writing reports; omitted passed item details with recoverable counts are supported. Verify a non-empty PDF before returning file paths/merge metadata, and always clean up temporary items. Partial report files may remain after a failure. This entry point does not touch source reports, the global export directory, Crawlee storage, telemetry or ZIP packaging. Ordinary/resumed scans continue through `generateArtifacts()` and the same writer, preserving complete retained findings and their existing lifecycle; do not route resume through independent latest-outcome merging. The common runner is described in milestone 12; the unused legacy HTML helper was removed in cleanup step 2. `tests/generateReports.test.mjs` (in `npm test`) covers normal output, a 1,005-page/multi-chunk fixture, JSON retention, source/active-state preservation, incomplete-count rejection and PDF failure cleanup. `tests/reportArtifacts.test.mjs` additionally regenerates a real exported pair. Manual real Chrome/PDF verification: `OOBEE_REPORT_TEST_BROWSER=chrome OOBEE_REPORT_TEST_DIR=<fresh-directory> node --use-system-ca --test tests/generateReports.browser.test.mjs`; synthetic findings, actual PDF text checks and interactive HTML decoding, retained reports/inspection JSON, excluded from `npm test`. The existing real CLI/axe repeated-resume browser fixture remains separate.
- Milestone 12 common report command: `src/runGenerateReports.ts` / `npm run reports:generate -- <inputs...> --output-dir <fresh-directory> [--browser chrome|chromium|msedge] [--no-json] [--html-only]` replaces both `dev/runGenerateJustHtmlReport.ts` and `src/runGenerateJustHtmlReport.ts`. Inputs can be exported report directories or JSON files containing one result pair or a non-empty array of pairs. Read inputs, delegate to `generateReports()`, then emit one `reports.generated` event with paths/merge metadata. Help and argument/input errors avoid loading the report pipeline; failures set exit code 1. The unused `src/generateHtmlReport.ts` helper was removed in cleanup step 2 after confirming no repository callers; the common report command remains the supported path. The `reports:regenerate-html-only` npm script supplies `--html-only` automatically for template previews. `--html-only` renders exactly one saved pair through `generateHtmlPreview()` in the common report module, supporting compact count/HTML-group exports and full findings without merging or browser launch. Preserve snapshot totals/groups and recover omitted passed counts from available page summaries; refresh runtime template maps through the same presentation helper. Use a fresh output directory and remove preview intermediates. Full-generation validation stays strict; do not reconstruct CSV occurrences from grouped representatives. The HTML writer's unused fifth parameter is optional so preview needs only its scan-data payload. Compact-preview command regressions forbid browser launch, verify counts/current maps/source preservation and reject multiple inputs. Do not change scan/resume CLI parsing, native storage, checkpoint ownership or shutdown handling here. `tests/runGenerateReports.test.mjs` belongs to `npm test` and verifies real child-process invocation, single/multiple inputs, JSON input forms/cleanup, errors and input preservation with mocked PDF browser calls. The manual `tests/generateReports.browser.test.mjs` now invokes this command with a 1,005-page JSON fixture before checking real Chrome PDF text and interactive HTML decoding.
- Cleanup/refactoring, step 1 (committed as ec38df90): checkpoint-enabled Website/Sitemap/Intelligent/local-sitemap handlers save accepted findings only in the existing progress store; do not replay or copy them into Crawlee datasets. combine.ts passes its optional tracker to generateArtifacts(), which reads only scanned SQLite rows and their findings, restores requested/resolved URL fields and uses the same aggregation/writer/ZIP pipeline. Ordinary and Custom scans retain their existing dataset input. Missing accepted findings stop tracked report generation and clean temporary ItemsStore files; unreferenced findings and pending/failed/excluded rows are not report inputs. Native queue storage and empty Crawlee metadata folders remain separate responsibilities. Keep checkpoint layout, SQLite schema, report formats and cloud-wrapper ownership unchanged. Tests: reportArtifacts.test.mjs covers both input sources, JSON retention, passed counts, reopened progress, orphan exclusion, retained files and missing accepted findings; resumeQueueOrder.browser.test.mjs checks no per-page dataset files at interruption. The unused HTML helper was removed in cleanup step 2. General pre-existing signal-handler consolidation is outside the agreed resume cleanup scope.
- Cleanup/refactoring, step 2 (complete): removed unused src/generateHtmlReport.ts and its stale generated dist/generateHtmlReport.js. Repository code, tests and scripts have no callers. Preserve src/runGenerateReports.ts, generateReports(), generateHtmlPreview(), shared report writers and existing exports. HTML/EJS/CSS previews continue through npm run reports:regenerate-html-only; full reports use reports:generate. Update README and guide references. Verified build plus all 17 tests in tests/runGenerateReports.test.mjs, tests/generateReports.test.mjs and tests/reportArtifacts.test.mjs. No deletion-only tests or scan/shutdown behavior changes. The user reviewed and committed the removal. General pre-existing signal-handler consolidation is outside the agreed resume cleanup scope.
- Cleanup step 1 verification: build and full unit suite passed (411 successes, 7 skips; 418 tests). Real Chrome/axe/PDF fixtures passed for Intelligent (six attempts), local-sitemap uninterrupted/C2 interruption/fresh-worker restore (three attempts, no duplicate per-page dataset files) and Website failures/repeated resumes (initial scan plus four resumes). Tests use owned local fixtures; no AWS launches or wrapper changes. Cleanup step 1 was committed as ec38df90; keep later cleanup steps separate.
- Post-milestone TODO — large-data correctness (explicitly deferred until all end-to-end resume milestones are complete): audit actual resume/report aggregation and independent result merging for `Invalid string length` and heap exhaustion. The report command currently reads/parses whole JSON files and loads inputs together; merging clones selected findings before staging them in ItemsStore. Review streamed input parsing and disk-backed winner selection/staging, remaining whole-page/rule/HTML-group and discovery-snapshot serialization, and browser reassembly/decompression/JSON parsing. Preserve existing incremental JSON output and streamed compression/Base64 embedding; Base64/chunking and a larger heap do not remove per-string limits. Add byte-size stress tests near the historical failure case, covering a single huge page/rule and many large inputs, with memory measurements. The 1,005-page/multi-chunk fixture establishes functional coverage only, not arbitrary-size safety. Treat this as correctness work in addition to the separate restore I/O optimization; do not implement it before the agreed milestones are finished.
- Resume report folder: `initializeScanState()` saves the concrete reportDirectory. After prepareData(), local resume without an explicit -e selects that original path in constants.exportDirectory, retaining a fresh randomToken for browser resources. Older checkpoints fall back to their initial token and saved output root. Reports regenerate cumulative files in place; they do not append raw HTML/CSV. Explicit -e retains wrapper output behavior.
- Resume timing: ScanProgressTracker uses a monotonic clock per invocation and persists accumulated active_duration_ms plus the first started_at in scan_metadata. Start once in combineRun(), snapshot the live total during saveSnapshot(), and stop before final publication; report generation and gaps between invocations are excluded. Repeated stops must not double count, and both Intelligent phases share one timer. New nullable start/default-zero duration columns are added to older development metadata tables on open, without changing schema version 1; older missing history cannot be reconstructed. Restore validates recorded timing when present. Reports retain first-start/current-end dates and expose activeScanDurationMs separately in JSON, HTML/PDF and console elapsed time. Runtime scanDuration limits remain per invocation. Unit tests cover 20m + 5m = 25m despite a 10m gap, snapshot retention, repeated stops and report output; the queue-order browser fixture verifies cumulative timing across a fresh-worker restore.
- Resume diagnostics: reuse `consoleLogger` for initialization, concrete storage paths, validated checkpoint counts, restored working state, rebuilt queue counts, retained-success summaries and final outcome/page-budget totals. Errors remain visible on stderr and in the log file even without verbose mode; info and GUI progress require an enabled `OOBEE_VERBOSE` or `RUNNING_FROM_PH_GUI` flag. Unset, empty, `false` and `0` are disabled. Keep direct CLI error calls; do not reintroduce the removed error-formatting helper or POC console messages. `tests/cliHelp.test.mjs` checks quiet/verbose errors, `tests/resumeRestore.test.mjs` checks restore summaries without header secrets, and `tests/resumeQueueOrder.browser.test.mjs` checks the real CLI logging flow. Preserve the checkpoint publication message below for the wrapper.
- Checkpoint publication logging: `src/resume/checkpoint.ts` uses the existing consoleLogger.info after atomically publishing local latest.json, with message `Checkpoint published: <id>; scanId=<id>, outcomes=<count>, scanned=<count>, findings=<count>, reason=<initial|periodic|final>`. Existing Oobee JSON logging adds timestamp/level/message; verbosity follows the existing logger (OOBEE_VERBOSE or RUNNING_FROM_PH_GUI). The verification wrapper enables verbose logs, assembles complete stdout lines, parses the JSON message and triggers serialized S3 uploads from that marker. Keep producer/consumer formats aligned. The initial-checkpoint engine regression verifies that latest.json already exists and matches the ID when the notification is emitted. No wrapper test files or mock S3 client are added.
- Milestone 13a Sitemap resume (committed; user verified in the AWS wrapper): the existing CLI/orchestrator routes opted-in remote HTML-only Sitemap scans through crawlSitemap with the same optional progress/discovery/checkpoint stores. Ordinary scans retain their RequestList path. Tracked scans load all sitemap/index sources into the retained crawlSitemap queue and SQLite before the seed checkpoint; resume uses that queue and does not refetch child sitemaps. Initial loading before a published checkpoint is not resumable. An optional sitemapFetchSummary in the queue export retains original report diagnostics; load validates it and the CLI supplies it to the reopened queue owner. Retained successful page summaries populate scanned sets and reduce the cumulative budget; reports read their accepted findings directly. Track attempts, failures/exclusions, save findings before synchronous slot acceptance, deduplicate concurrent retry records, require an observed HTTP response before axe and publish periodic/final cumulative checkpoints. No ordinary page-link discovery is added to standalone Sitemap. Intelligent and local XML/TXT sitemap coverage is also implemented; direct local HTML/PDF resume is excluded. Build and run the resume unit suites; manual real-browser verification uses OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test tests/resumeSitemap.browser.test.mjs (optionally OOBEE_RESUME_TEST_DIR=<fresh-directory>). It tests a five-page sitemap index, forced interruption after 3 working successes versus 2 published, handoff without working files, changed child sitemaps, 403/529 recovery, 410 exclusion, repeated resumes, original fetch counts and cumulative report files. Production guards refuse loopback sitemap sources, so the fixture uses test-only browser routing/DNS substitution; never weaken those guards for a test. Additional tracked sitemap response/duplicate regressions are in tests/localSitemapRedirect.test.mjs. No tests are added to the verification wrapper.
- Milestone 13a verification: initial build and npm test passed with 388 successes and 7 skips (395 tests); the real CLI sitemap interruption/resume fixture passed across its initial interrupted attempt and three resumes. Cleanup review restored ordinary navigation guards outside the scan try/catch, records early tracked exclusions explicitly, and restricts the exhausted-budget skip to tracked scans. After cleanup, build, 37 resume tests and eight focused Chrome regressions passed, including unsupported-document and metadata-target exclusions. Preserve user staging and formatting during review. Milestone 16 subsequently added pending queue order preservation. It does not guarantee identical completion order or a fixed first-N URL subset under concurrency/failures.
- Roadmap status: milestones 1–12 are committed; the user verified wrapper-owned S3/ECS interruption, resume and cumulative reports (14–15) for crawlDomain, and has also verified Sitemap in AWS. Local XML/TXT sitemap resume is implemented and the user has verified its monthly wrapper flow in dev AWS. Intelligent coverage is committed (5a978467) and the user has verified stopped-task resume and reports in AWS; direct local HTML/PDF resume is excluded from this POC by user decision. Scanner coverage and milestone 16 pending queue order are committed (4b5de279). Proceed with cleanup/refactoring in reviewable steps. Per user request, skip homepage priority, large-findings correctness and restore I/O optimization for this work; they remain deferred, not completed.
- Optional CLI scan identity (implemented): `buildResumeRequest()` generates a UUID for a new checkpointed scan when `--scan-id` is omitted; ordinary scans remain unchanged. Resume may omit the ID; `loadLocalCheckpoint()` reads it from published `latest.json`, validates its format, then checks all retained metadata, SQLite and findings against it. An explicit ID must match. Wrapper-supplied stable IDs remain supported. Unit coverage includes generated-ID persistence, validation, inference across supported scanners, cross-store mismatch rejection and malformed pointers. The real local-sitemap fixture starts without an ID, resumes without one, then supplies the saved ID explicitly on a later attempt.
- Milestone 16 pending queue order: version-1 queue exports require `pendingRequestIds`, listing every native pending request ID once in scheduling order. `src/resume/queueOrder.ts` combines Crawlee's prefetched head with the public storage head at drained crawl boundaries; its small protected-API adapter must be verified when upgrading Crawlee. It does not fetch/consume requests or mark them handled. The dedicated `ResumeMemoryStorage` reuses native clients from the public requestQueuesHandled registry so the same client owns forefront priority and metadata writes; ordinary scans retain their existing storage. Restore validates pending IDs before replacing working state, then adds saved pending requests in reverse through native forefront insertion so priority survives the staging-directory close and fresh CLI reopen. Eligible handled failures/unfinished handled discovery follow pending work within their own queue; Intelligent retains sitemap-before-discovery priority. The user will start fresh scans: keep schema version 1 during development and require pending order, with no legacy restoration fallback; backward compatibility is deferred until production release. This does not change initial intelligent sitemap sorting, homepage matching, successful-page slots or concurrent completion order. Direct local HTML/PDF resume is excluded by user decision; XML/TXT sitemap resume remains supported. Tests: tests/resumeQueueOrder.test.mjs belongs to npm test (1,005 URLs, prefetch, fresh-process reopen, native forefront/reclaims, repeated restores and independent intelligent queues); restore tests reject missing/malformed order and unsupported schema versions before working state changes. After removing compatibility, build and 36 focused discovery/restore/order/checkpoint/retry tests passed. Manual real CLI/Chrome/axe comparison: OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test tests/resumeQueueOrder.browser.test.mjs. Existing Sitemap/Intelligent/retry browser suites must continue to pass. Committed as 4b5de279 after user review; keep subsequent cleanup separate.
- Milestone 16 local verification: build passed; full unit suite passed with 409 successes and 7 skips (416 tests), followed by 42 focused queue/restore/discovery/request tests after final naming and validation edits. The real 40-URL local-sitemap comparison passed: uninterrupted and C2-restored workers both reported exactly Pages 1–5 at concurrency 1, with Pages 1–2 retained byte-for-byte and no extra axe attempts. Existing remote/local Sitemap (two tests), Intelligent (six attempts), and Website retries/repeated resumes (five attempts) browser suites passed. New resume modules have no strict TypeScript diagnostics; unrelated project-wide strict errors remain. That local verification did not modify wrappers or launch AWS tasks; queue order was subsequently committed. The initial intelligent homepage comparison/trailing-slash issue remains a separate follow-up, not part of preserving an existing queue order.
- Keep each milestone separate and unstaged, then stop for review. Create commits only when explicitly requested.

- Milestone 13c, first increment — local sitemap resume: `-c localfile` / `-c 5` can opt into checkpoints for local XML/TXT sitemaps containing HTTP(S) website URLs. Pass the optional stores through `combineRun()` and `crawlLocalFile()` into the existing `crawlSitemap()` implementation; use the native queue name `crawlLocalFile`. A validated local-sitemap checkpoint must include its retained fetch summary/work list. CLI restore skips source-file connectivity validation only for that validated checkpoint, and the crawler reuses the retained queue, so a replacement task does not need the original XML/TXT. New scans still validate/read the source before publishing a seed checkpoint. Direct local HTML/PDF resume is outside the POC and rejected for opted-in execution; ordinary scans retain their existing flow. Test coverage: the resume unit suites plus `OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test --test-name-pattern='local sitemap resume' tests/resumeSitemap.browser.test.mjs`. The manual fixture deletes its source XML after the C2 handoff, then verifies failures, 410 exclusion, repeated resumes and cumulative reports through real CLI/Chrome/axe. No production fixture flag is added.
- Milestone 13c local verification: both repositories build; the full engine unit suite passed with 391 successes and 7 skips (398 tests). The real Chrome local-sitemap interruption plus three resumes passed, including handoff after deleting the source XML, retained findings, retry recovery and HTML/PDF/CSV/JSON reports. Four existing ordinary local XML/TXT sibling-host redirect regressions passed. The wrapper was compiled and its argument/path/identity mapping checked without launching AWS tasks or adding wrapper tests. The user has subsequently verified the monthly local-sitemap flow in dev ECS.
- Milestone 13c verification wrapper: leave `/Desktop/oobee-scan` unchanged as the read-only integration reference. The new `crawlLocalFile` mode in `/Desktop/oobee-verification-scan` reuses the existing runner/S3 transfer code with business context from `localFileScanContext.ts`: `<optional S3_PREFIX>/<YYYYMM>/<rsid>/<Desktop|Mobile>/`, with `checkpoints/` beside report files. The default opaque scan ID is derived from period/RSID/viewport; pin the resolved period into ECS overrides and require the original period on resume. No version/timestamp segments are added to this layout. Keep the original inspectplus mode and Domain/Sitemap layouts intact. No wrapper tests or AWS launches are added; compile locally and let the user verify in dev ECS after review/build/push. Only the existing baked/provided sitemap is used; this increment does not implement SearchSG fetching or sitemap generation. Preserve pre-existing staged/unstaged changes in both repositories.

- Milestone 13c, oobee-scan preview only: the user explicitly reduced `/Desktop/oobee-scan` to a discussion preview. Only `app/oobeeScan/helpers/oobee.ts` differs from HEAD: derive a readable scan ID and local checkpoint path from the existing report period, RSID and device; append checkpoint CLI arguments to the normal start command; include a commented `-c resume` example; read complete JSON log lines for `Checkpoint published:` and log the intended S3 destination with TODO comments for snapshot-first/latest-last upload. There is no implemented S3 checkpoint transfer or resume execution in this repository. The full checkpoint helper files were removed; index.ts and helpers/s3.ts are restored to HEAD. Do not reintroduce orchestration, new environment options, transfer helpers or deployment changes unless requested. Keep the full working transfer implementation in oobee-verification-scan for dev verification. Actual deployment still needs a resume-enabled Oobee build and Node >=24.22.1. Preview builds/type-checks should pass; no AWS tasks or git staging/commits are authorized by this preview change.

- Milestone 13b intelligent resume (committed; user verified in AWS): opted-in HTML-only Intelligent scans pass optional stores through combine.ts into crawlIntelligentSitemap. Only tracked Intelligent scans use two native queues: `crawlIntelligent-sitemap` for original sitemap URLs and `crawlIntelligent-discovery` for additional page links. Both live under working/crawlee/request_queues/ and export together in the v1 crawlee-queues.json `queues` array with roles `sitemap` and `discovery`; standalone Website/Sitemap/local-sitemap exports remain one queue with their existing shape. Retain optional intelligentCrawl metadata (`phase: sitemap|domain`, original sitemapUrls). Restore validates two distinct names/roles for Intelligent and opens both; standalone scanner exports retain one queue; all queue exports require version 1 and saved pending order during development. The earlier uncommitted single-queue Intelligent prototype is not supported: create fresh Intelligent test artifacts. Plan all sitemap sources and accepted URLs/SQLite before the initial checkpoint; resume retains the list/fetch counts without refetching changed sitemaps (normal robots-policy checks may still run). No-sitemap fallback seeds the discovery queue. Sitemap handlers buffer discovered links in the secondary queue; domain workers start only after primary queue work drains and budget/time allow. Every resume checks primary pending work first, including reopened eligible sitemap failures even if the saved phase was domain. Native retry exhaustion handles that URL for this invocation, allowing discovery to proceed; later resumes can retry it. Keep known sitemap URLs out of discovery in both phases, including click/intercept paths. Crawlee's context transform wrapper coalesces null back to the original request: return false for this Intelligent membership filter. Ordinary/untracked crawler routing and filtering remain unchanged. One coordinator initializes once, captures both queues with the shared database/findings, and publishes final state after phase handlers drain (guard absent pools when budget is exhausted). Reuse the shared progress tracker and accepted findings without duplicating retained results in a dataset. Unfinished discovery replays saved successes without axe; both phases retain one successful-page budget/outcome count. Queue separation guarantees sitemap priority, not completion order or a fixed first-N subset under concurrency/interruption. Manual test: OOBEE_RESUME_TEST_BROWSER=chrome node --use-system-ca --test tests/resumeIntelligent.browser.test.mjs. The real CLI/Chrome/axe fixture uses two sitemap sources, interrupts both phases, hands off published bundles into fresh directories, changes source lists, retries 403/529, checks source-before-discovery priority, rejects duplicate queue membership, verifies cumulative reports and tests budget exhaustion with pending sitemap/discovered URLs. Test-only DNS/browser routing; no production failure flag. Unit coverage checks both queue exports, restore roles, primary failure priority, no-sitemap state and idempotent coordinator initialization. The verification wrapper only adds crawlIntelligent mode routing through existing transfer helpers; business layouts/inspectplus remain unchanged, with no wrapper tests or AWS launches. Committed as 5a978467; the user has verified intelligent interruption/resume and report generation through the AWS verification wrapper. Keep wrapper changes separate.

- Milestone 13b two-queue verification: build passed; full unit suite passed with 404 successes and 7 skips (411 tests); 30 focused queue/checkpoint/restore tests passed. Eleven existing Chrome cases for ordinary local XML/TXT routing, Website resume and Sitemap outcomes passed, plus the existing local-sitemap interruption and three-resume fixture. The intelligent browser fixture passed six attempts: interrupt sitemap, interrupt discovery, recover eligible sitemap work before discovery, repeat at the full budget, start with a sitemap-only two-success budget, and resume that exhausted budget without visiting buffered discovery links. A native pending count can include a scanned page whose discovery was interrupted by the budget stop; assert SQLite outcomes separately. The new resume modules and intelligent crawler have no strict TypeScript diagnostics; unrelated pre-existing strict errors elsewhere remain outside this milestone. The user subsequently verified the intelligent stopped-task/resume flow in AWS; wrapper changes remain separate.

## Scanner Types

| Type | File | Behavior |
|------|------|----------|
| `Website` | `src/crawlers/crawlDomain.ts` | Domain crawl, discovers links from pages |
| `Sitemap` | `src/crawlers/crawlSitemap.ts` | Fetches URLs from sitemap XML |
| `Intelligent` | `src/crawlers/crawlIntelligentSitemap.ts` | Discovers sitemap via robots.txt, crawls it, then supplements with domain crawl |
| `LocalFile` | `src/crawlers/crawlLocalFile.ts` | Scans local HTML/PDF files via file:// |
| `Custom` | `src/crawlers/runCustom.ts` | User-driven flow (manual navigation in browser) |

## Key Files

### Constants & Configuration

- **`src/constants/constants.ts`** — Enums (`ScannerTypes`, `BrowserTypes`, `FileTypes`, `RuleFlags`), browser data dir paths, sitemap path list, WCAG mappings, shared mutable state (`robotsTxtUrls`, `sitemapFetchedLinks`, `userDataDirectory`, `launcher`)
- **`src/constants/common.ts`** — URL validation (`checkUrl`), browser launch options (`getPlaywrightLaunchOptions`), sitemap parsing (`getLinksFromSitemap`, `getSitemapsFromRobotsTxt`), robots.txt handling, browser selection (`getBrowserToRun`), user-agent initialization (`initModifiedUserAgent`)

### Crawlers

All crawlers use Crawlee's `PlaywrightCrawler` with:
- `maxRequestsPerCrawl: Infinity` (Crawlee's internal limit disabled)
- Manual stop when `urlsCrawled.scanned.length >= maxRequestsPerCrawl` (counts only successful scans)
- `retryOnBlocked: true`
- `useFingerprints: false`

### Report Generation

- **`src/mergeAxeResults.ts`** — Main `generateArtifacts()` function, reads the ordinary Crawlee dataset or tracked SQLite-referenced findings, builds `allIssues` and disk-backed items, prepares summaries, delegates report writing, then cleans up, sends telemetry and packages the ZIP
- **`src/mergeAxeResults/reportArtifacts.ts`** — Shared `writeReportArtifacts()` writes report files from prepared `allIssues` and an `ItemsStore`; also owns `writeHTML()` and the summary/PDF rendering helpers
- **`src/mergeAxeResults/mergeScanResults.ts`** — Independent parsed-result merger, selects outcomes by scan end time and rebuilds summaries
- **`src/mergeAxeResults/generateReports.ts`** — Generates report files from one or more exported result pairs, with fresh output-local item storage and the shared writer
- **`src/mergeAxeResults/`** — Sub-modules: `jsonArtifacts.ts` (JSON+base64), `writeCsv.ts`, `writeSitemap.ts`, `scanPages.ts`, `itemsStore.ts`, `types.ts`
- **`src/static/ejs/`** — EJS templates for HTML report and PDF summary

## Browser Handling

### Selection Priority

`getBrowserToRun()` in `common.ts` resolves the browser:
- If no preference specified: defaults to Chrome on Windows/macOS, Chromium on Linux
- Fallback chains:
  - **macOS**: Chrome → webkit
  - **Windows**: Chrome → Edge → error
  - **Linux**: Chrome → Chromium (bundled by Playwright)
- When `chromium` is specified: uses Playwright's bundled Chromium with no channel

### Launch Options

`getPlaywrightLaunchOptions()` builds Playwright launch config:
- Headless mode from `process.env.CRAWLEE_HEADLESS`
- Container detection (`isRunningInContainer()` in `constants.ts`): adds `--disable-gpu`, `--disable-dev-shm-usage`, `--no-zygote`
- Proxy support (manual, PAC, or none) via `getProxyInfo()`
- Channel set from browser name (undefined for chromium = bundled)
- `--mute-audio` is added by default in both headless and headful modes, but must be disabled for `customFlow` by calling `getPlaywrightLaunchOptions(browser, { includeMuteAudio: false })`

### User-Agent

`initModifiedUserAgent()` detects the default UA, replaces `HeadlessChrome` with `Chrome`, stores in `process.env.OOBEE_USER_AGENT`. This must be called before any browser context that talks to remote servers in headless mode, or bot-blocking WAFs will reject requests.

**Caller-provided override**: if `OOBEE_USER_AGENT` is already set at entry, `initModifiedUserAgent()` respects it and skips the browser bootstrap. Callers can use this to customise the UA string to match a target site's requirements. Note that Client Hints (`Sec-CH-UA-Platform`, etc.) are still set by the browser from the actual OS and are not covered by this override.

Contexts that need `userAgent: process.env.OOBEE_USER_AGENT`:
- `getRobotsTxtViaPlaywright()` — robots.txt fetching
- `findSitemap()` in `crawlIntelligentSitemap.ts` — sitemap path probing
- `getDataUsingPlaywright()` in `getLinksFromSitemap()` — sitemap XML content fetching
- `checkUrl()` — main URL validation context (already handled)
- Crawlee crawler contexts in `crawlDomain`/`crawlSitemap` — UA set via `preLaunchHooks` in `getPreLaunchHook()`

### Headless vs Headful

- Docker/Linux: always headless (`CRAWLEE_HEADLESS=1`)
- macOS CLI: typically headful (`CRAWLEE_HEADLESS=0`) unless user opts in
- Headful mode uses ephemeral contexts (no `userDataDir`) to avoid "Browser window not found" errors
- Headless mode uses `launchPersistentContext` with cloned user data directories

## Sitemap Discovery & Fetching

The intelligent crawl flow:
1. `getSitemapsFromRobotsTxt()` — fetches robots.txt, extracts `Sitemap:` directives
2. `findSitemap()` — probes hardcoded paths (`/sitemap.xml`, `/sitemap-index.xml`, etc.)
3. `getLinksFromSitemap()` — fetches and parses sitemap XML content, returns `Request[]`

Important behaviors:
- All URLs from the sitemap are discovered and stored as strings in a `Set<string>`
- All discovered URLs are converted to `Request` objects (no truncation at this stage)
- The crawler itself enforces `maxRequestsPerCrawl` by counting only successfully scanned pages
- `constants.sitemapFetchedLinks` stores the total discovered count for `scanData.json` reporting
- For sitemap indexes, child sitemaps are processed recursively
- Some sitemap XMLs include `<?xml-stylesheet ...?>` (XSL). In `getDataUsingPlaywright()`:
  - Use `waitUntil: 'domcontentloaded'` (not `networkidle`) to avoid 60s timeouts caused by stylesheet/resource loading
  - Prefer `response.text()` to capture raw XML before browser XSL transformation (preserves `<sitemapindex>` / `<urlset>` structure)
  - Only fall back to DOM extraction when raw response text is unavailable

## Shared Mutable State

The `constants` default export object holds runtime state:
- `constants.launcher` — Playwright browser type (chromium/webkit)
- `constants.robotsTxtUrls` — Parsed robots.txt disallow/allow rules
- `constants.sitemapFetchedLinks` — Sitemap fetch diagnostics (reset per scan)
- `constants.userDataDirectory` — Current browser profile directory
- `constants.randomToken` — Current scan token
- `constants.resources` — Active Crawlee crawlers, browser contexts, browsers (for cleanup)

## Environment Variables

### User-Facing
| Variable | Purpose |
|----------|---------|
| `CRAWLEE_HEADLESS` | `1` = headless, `0` = headful (set by `setHeadlessMode()`) |
| `OOBEE_USER_AGENT` | Modified UA. Normally set by `initModifiedUserAgent()`; if pre-set by the caller, `initModifiedUserAgent()` respects it and skips the browser bootstrap. |
| `OOBEE_VERBOSE` | Enable info logging and crawl progress; unset, empty, `false` and `0` keep error-only logging unless GUI logging is enabled. Errors are written to stderr and the log file. |
| `OOBEE_LOGS_PATH` | Custom log directory |
| `OOBEE_SLOWMO` | Browser slowmo in ms |
| `OOBEE_FAST_CRAWLER` | Experimental high-concurrency mode |
| `OOBEE_DISABLE_BROWSER_DOWNLOAD` | Block browser file downloads |
| `OOBEE_TAGGED_WEBSITE` | Tag to identify the website in Sentry telemetry (overridden by `--websiteTag` CLI flag) |
| `OOBEE_SCAN_METADATA` | Overrides `entryUrl` tag in Sentry events |
| `OOBEE_SCAN_PRODUCT` | Adds the `scanProduct` tag to Sentry events. A per-scan npm `scanSource` takes precedence over this environment variable. Callers supply the product label, including `Inspect Preset` for preset scans; `OOBEE_INSPECT_PRESET_SCAN` controls report behavior independently. Product labels: `Dev Suite`, `Tenant API`, `Inspect Preset`, `WebAssist Prelogin`, `WebAssist Postlogin`. |
| `OOBEE_LANG` | ISO 639-1 language (`en`, `ja`) for the HTML report, summary PDF, JSON/CSV and axe-core issue text, and for the CLI help/messages. The `-n, --lang` CLI flag and the library `lang` option take precedence. Default `en` for the report; when unset, the CLI help follows the terminal/OS language. See "Report Localisation (i18n)". |
| `OOBEE_INSPECT_PRESET_SCAN` | `1`/`true`/`yes`/`on` = render the WOGAA Inspect preset rescan report design, including the combined Oobee/Inspect logo, rescan subtitle, viewport summary, and inspect-data text in the WCAG score card. |
| `OOBEE_REPORT_PAGE_TITLE` / `OOBEE_REPORT_PAGE_URL` | Optional display overrides for report-level `siteName` and `urlScanned` metadata in generated report artifacts. Per-page crawled URLs/titles remain unchanged. |
| `OOBEE_CONSECUTIVE_MAX_RETRIES` | Max consecutive HTTP failures before circuit breaker aborts crawl. `0` disables this check (default `0`) |
| `OOBEE_MAX_RATCHET_CYCLES` | Max number of concurrency halvings without a full recovery before the crawl aborts. `0` disables this check (default `0`) |
| `OOBEE_MAX_IDLE_MINUTES` | Max minutes without a successful page scan before the crawl aborts and generates a partial report. `0` disables this check (default `0`) |
| `OOBEE_SSRF_PROTECTION` | `1`/`true`/`yes` = restrict `scanCustomFlow` to public `http(s)` targets (refuses `file://`, localhost and private hosts). **Required** for library consumers that forward untrusted URLs. Default off. |
| `OOBEE_VALIDATE_URL` | If set, exit after URL validation without scanning |
| `OOBEE_AXE_RECHECK_HYDRATION_MS` | Fixed post-axe delay before rechecking selected hydration-sensitive violations (`aria-valid-attr-value`, `target-size`, `aria-hidden-focus`, `color-contrast`, `color-contrast-enhanced`). Covers network-driven late updates. Default 1000ms; `0` skips the fixed delay. The wait only runs when one of those violations appears. |
| `OOBEE_AXE_RECHECK_IDLE_TIMEOUT_MS` | Upper bound on the main-thread idle wait that follows `OOBEE_AXE_RECHECK_HYDRATION_MS` before the recheck. Resolves early once the page's main thread is idle. Default 4000ms; `0` disables the idle gate. |
| `OOBEE_IDLE_TIMEOUT_MS` | Upper bound on each main-thread idle wait in `waitForPageLoaded` (before and after the DOM-quiet window). Default 10000ms. |
| `OOBEE_PAGE_LOAD_BUDGET_MS` | Overall ceiling across all `waitForPageLoaded` phases; each phase is clipped to what remains. Keep it below the crawlers' 90s `requestHandlerTimeoutSecs`. Default 60000ms. |
| `OOBEE_CLICK_DISCOVERY_MAX_MS` | Wall-clock bound on crawlDomain's click-discovery loop per page; the loop also exits as soon as the page is closed or crashed. Default 30000ms. |
| `OOBEE_IN_CONTAINER` | `1` = force container mode, for runtimes `isRunningInContainer()` can't detect (e.g. Azure Container Instances). Set automatically when a container is detected. |
| `OOBEE_IDLE_CALLBACKS` | Consecutive `requestIdleCallback` idle periods (with no long tasks) required to treat the main thread as idle. Default 3. |
| `OOBEE_SAVE_DOM` | `1` or `true` = save full-page DOM HTML for desktop and mobile viewports to `pageDOMs/desktopPageDOMs/` and `pageDOMs/mobilePageDOMs/` in results directory. Mobile viewport uses iPhone 11 width programmatically. Supported scan types: Website, Sitemap, Intelligent, LocalFile, Custom |
| `OOBEE_SAVE_PAGE_SCREENSHOT` | `1` or `true` = save full-page desktop + mobile viewport screenshots to `pageDOMs/desktopPageScreenshots/` and `pageDOMs/mobilePageScreenshots/`. Mobile viewport uses iPhone 11 width programmatically. Supported scan types: Website, Sitemap, Intelligent, LocalFile, Custom |
| `OOBEE_CAPTURE_MAX_ELEMENTS` | Max computed-style records per viewport when `OOBEE_SAVE_COMPUTED_STYLES` is on. Default 100000. Output gets `truncated: true` and `truncatedReason` when hit. |
| `OOBEE_CAPTURE_MAX_STYLES_BYTES` | Approximate size cap for those computed-style records per viewport. Default 100 MB. |
| `OOBEE_CAPTURE_MAX_DOM_BYTES` | Max saved DOM HTML per viewport when `OOBEE_SAVE_DOM` is on. Larger DOMs are skipped and recorded in `domManifest.json` errors. Default 100 MB. |
| `GOOGLE_SAFE_BROWSING` | `1` = enable Google Safe Browsing (requires Chrome, not Chromium) |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | Proxy configuration |
| `NO_PROXY` / `INCLUDE_PROXY` | Proxy bypass/include lists |
| `CF_WORKER_PROXY` | URL of a Cloudflare Worker acting as a SOCKS-over-WebSocket relay. When set, `proxyService.getProxyInfo()` starts a local SOCKS5 listener that tunnels through the Worker. |
| `CF_WORKER_PROXY_AUTH_TOKEN` | Bearer token sent to the Worker for authentication and for its `?bypass-ips=1` endpoint (the Worker returns IP ranges that must be direct-forwarded, bypassing the tunnel). |
| `CF_WORKER_PROXY_FORCE_TUNNEL_HOSTS` | Client-side glob allowlist (comma/semicolon separated, `*` wildcards). Matched hostnames skip the bypass-IP / DoH resolution branch and are always sent to the Worker as `{hostname, port}`, preserving the Worker's hostname-based routing (e.g. its `INCLUDE_PROXY_FOR_UPSTREAM` allowlist). |
| `FAMILY_DNS` | `1`/`true` enables Family DoH pre-resolution inside the SOCKS5 layer; a blank value counts as unset. Three providers are tried in order, failing over only on no-answer — `family.cloudflare-dns.com` (1.1.1.3), then `freedns.controld.com/family`, then `family.adguard-dns.com`. Queries use RFC 8484 wireformat (`application/dns-message`), the only protocol all three share; ControlD has no JSON API. AdGuard needs a per-provider block-address list because it answers adult-content blocks with its own block-page IP instead of `0.0.0.0`. Composes with `CF_WORKER_PROXY` (Worker + Family DoH) or runs standalone (local SOCKS5 only). Blocked hostnames return SOCKS reply `0x02`. |
| `CF_FAMILY_DNS` | **Deprecated alias for `FAMILY_DNS`**, kept for backwards compatibility. Enables the same three-provider failover. Ignored when `FAMILY_DNS` is set (so `FAMILY_DNS=0` overrides a legacy `CF_FAMILY_DNS=1`). Logs a one-time deprecation notice. |


### Internal (set by code)
| Variable | Purpose |
|----------|---------|
| `CRAWLEE_STORAGE_DIR` | Crawlee dataset directory (= randomToken) |
| `CRAWLEE_LOG_LEVEL` | Set to `ERROR` |
| `CRAWLEE_SYSTEM_INFO_V2` | `1` (Windows wmic workaround) |
| `NODE_TLS_REJECT_UNAUTHORIZED` | Set to `0` for self-signed certs |

## Platform Differences

### Docker/Linux
- `isRunningInContainer()` (`constants.ts`) detects Docker (`/.dockerenv`), Podman (`/run/.containerenv`), Kubernetes, ECS/Fargate, Azure Container Apps / App Service, Cloud Run, GAE, or an explicit `OOBEE_IN_CONTAINER=1`. Fargate has no `/.dockerenv`, so never check that file directly; use this helper. When it detects a container, it adds `--disable-gpu`, `--disable-dev-shm-usage` and `--no-zygote`, and sets `OOBEE_IN_CONTAINER=1` and `CRAWLEE_CONTAINERIZED=1` (`??=`, so explicit values win). The second one makes Crawlee's autoscaler read the cgroup CPU/memory quota instead of host-wide stats.
- Default max concurrency is `3 × os.availableParallelism()`, clamped to [2, 25]. A 2 vCPU task gets 6. Both crawlers use `minConcurrency: 1` and `desiredConcurrency: min(max, 10)`. Don't reintroduce a `minConcurrency` floor: a floor of 10 kept 20+ renderers alive on 2 vCPUs when 2 scans shared a task, starving hydration.
- No system Chrome/Edge — always falls back to Playwright's bundled Chromium
- `getDefaultChromeDataDir()` returns null (no Chrome profile to clone)
- `getDefaultChromiumDataDir()` creates `./Chromium Support` or falls back to `/tmp`
- Always headless in Docker
- Default UA contains `HeadlessChrome` — must be patched via `initModifiedUserAgent()`

### macOS
- Defaults to system Chrome if available, falls back to webkit (not Chromium)
- Browser profiles at `~/Library/Application Support/Google/Chrome`
- Typically headful (non-headless)
- Logs at `~/Library/Application Support/Oobee/`

### Windows
- Defaults to system Chrome, falls back to Edge
- Browser profiles at `%APPDATA%/Local/Google/Chrome/User Data`
- File locks require longer cleanup delays (5s vs 3s)
- Path separator differences in cookie profile regex
- `CRAWLEE_SYSTEM_INFO_V2=1` needed (wmic deprecation)

## Safe Browsing

### Overview

Google Safe Browsing protects users by blocking navigation to phishing/malware URLs. It works by downloading local hash-prefix threat databases (`UrlSoceng.store.*`, `UrlMalware.store.*`, `UrlMalBin.store.*`, `UrlBilling.store.*`) via Chrome's standard protection mode. Blocked pages are classified as "Blocked by Safe Browsing" in scan results.

### Requirements

1. **Google Chrome** (not Chromium) — Safe Browsing requires Google's proprietary API keys.
2. **`GOOGLE_SAFE_BROWSING`** environment variable set to any value.
3. **macOS or Linux only** — Windows is not yet supported (prints a warning and skips).

### How It Works

#### DB Warmup (all platforms)

1. `warmupSafeBrowsingBaseProfile()` first checks for existing Safe Browsing DB files in the system Chrome profile and copies them if found.
2. If no system DB exists, spawns Chrome with `safebrowsing: { enabled: true, enhanced: false }` (standard protection, NOT enhanced — enhanced uses OHTTP real-time checks only and does NOT download local databases). Chrome navigates to `google.com/generate_204` and polls for DB download (configurable via `SB_DB_TIMEOUT_MS`, default 180s).
3. `injectSafeBrowsingDb()` copies the warmed DB + OHTTP key into each scan's browser profile directory and writes `safebrowsing: { enabled: true, enhanced: false }` into Preferences.

#### Browser Launch

1. `getPlaywrightLaunchOptions()` removes Playwright default flags that suppress Safe Browsing via `getSafeBrowsingIgnoredArgs()`: `--safebrowsing-disable-auto-update`, `--disable-client-side-phishing-detection`, `--disable-background-networking`, `--disable-component-update`.
2. `launchPersistentSafeContext()` calls `ensureAndInjectSafeBrowsing()` before launching the persistent context. All scan types use this as the single entry point.
3. `getPreLaunchHook()` in `commonCrawlerFunc.ts` injects Safe Browsing preferences (including OHTTP key) into each browser pool instance on rotation.
4. All browsers run headless in Docker. `runCustom` runs headed (user sees interstitials directly).

#### Detection of blocked pages

- **requestHandler**: Pages that navigate to `chrome-error://` are classified as "Blocked by Safe Browsing" (`STATUS_CODE_METADATA[3]`).
- **failedRequestHandler**: Navigation errors containing `ERR_BLOCKED_BY_CLIENT` or `ERR_BLOCKED_BY_RESPONSE` are classified as "Blocked by Safe Browsing".
- **errorHandler**: Skips retries for `ERR_BLOCKED_BY_CLIENT` / `ERR_BLOCKED_BY_RESPONSE` (no point retrying a blocked URL).
- **runCustom**: `urlGuard.ts` with `allowChromeErrors: true` lets the interstitial page stay visible to the user.

### Docker / Architecture Constraints

- **amd64 (x86_64)**: Google Chrome .deb is installed in Dockerfile. Safe Browsing works fully.
- **arm64 (aarch64)**: Chrome is NOT available for ARM64 Linux. Safe Browsing is unavailable.
- Build the image with `docker build --platform linux/amd64` to ensure Chrome is available.

### Environment Variables

| Variable | Purpose |
|----------|---------|
| `GOOGLE_SAFE_BROWSING` | Enable Safe Browsing (any value; requires Chrome) |
| `SB_DB_TIMEOUT_MS` | Override DB download timeout (default 180000ms) |

### Key Files

- `src/safeBrowsingProfile.ts` — DB warmup via headless Chrome spawn, injection into scan profiles, `getSafeBrowsingIgnoredArgs()`
- `src/constants/common.ts` — `launchPersistentSafeContext()`, `getPlaywrightLaunchOptions()` (ignoreDefaultArgs), `cloneChromeProfileCookieFiles()` (copies Preferences alongside Cookies)
- `src/crawlers/commonCrawlerFunc.ts` — `getPreLaunchHook()` injects SB preferences into pool instances
- `src/crawlers/guards/urlGuard.ts` — `allowChromeErrors` for interstitial pages in runCustom
- `src/crawlers/crawlDomain.ts` — `chrome-error:` and `ERR_BLOCKED_BY_CLIENT` detection
- `src/crawlers/crawlSitemap.ts` — same blocked-page detection
- `src/crawlers/runCustom.ts` — uses `launchPersistentSafeContext()`

### Prepopulated DB zip (asgard-0003)

`findPrePopulatedSource()` can seed the DB from `SB_PREPOPULATED_ZIP`, `/data/safe-browsing-db.zip`, `/opt/oobee-safe-browsing/safe-browsing-db.zip` or `~/.oobee/safe-browsing-db.zip`:
- The zip is opened **once**. `readVerifiedPrePopulatedZip()` checks owner/mode via `fstat` on that descriptor, size-limits it, and hashes the same buffer against `SB_PREPOPULATED_SHA256` if set. The same buffer is then extracted, so the file can't be swapped between check and extraction.
- Extraction uses `extractZipBufferSafely()` (JSZip, in-process), never `unzip`. The whole archive is validated before any write. Symlink/special entries, absolute paths, drive letters, backslashes and `..` segments are refused, plus entry-count and size limits. Files are written with `wx` into a fresh `mkdtemp` staging dir, which is deleted after the DB files are copied.
- `copyDirectory()` copies regular files only (`lstat`) and removes a symlink at the destination instead of writing through it.
- Set `SB_PREPOPULATED_SHA256` whenever the zip lives on a shared mount.

### What Does NOT Work

- Chromium (Playwright's bundled browser) — lacks Safe Browsing entirely
- Windows — not yet supported (prints warning)

## Testing

```bash
npm test                    # same as npm run test:unit
npm run test:unit           # unit tests (Node's built-in test runner, `node --test`)
npm run test:e2e            # end-to-end CLI scans (needs a built dist/ and Chromium)
npx tsc --noEmit            # Type-check without emitting
npm run build               # Compile TypeScript
```

- Tests are plain Node test files in `tests/` (`*.test.mjs`), not Jest. `npm run test:unit` lists the unit test files; add a new unit test file to that list in `package.json`, or it will not run.
- `tests/e2e.test.mjs` starts real scans against local servers (IPv4, localhost, IPv6, robots, headers, PDFs). Run `npm run build` first. The PDF test needs the veraPDF and JRE that ship with Oobee Desktop (or on `PATH`). Live-site tests only run with `E2E_LIVE=1`. Telemetry is always off in tests.
- CI: the `PR Tests` workflow (`.github/workflows/pr-tests.yml`) runs `test:unit` and `test:e2e` as two parallel jobs on every pull request. The `lint` job was removed from it because `npm run lint` currently crashes on an eslint/minimatch version mismatch, so lint is not checked in CI.
- A failing check is never ignored. Re-run failed jobs once only for an infrastructure problem (runner lost, download timeout, hang); otherwise fix the cause. Do not add retries or skip a test to make a check pass.

## Build & Run

```bash
npm install                 # Install dependencies
npm run build               # Compile TS → dist/
node dist/cli.js            # Run CLI
```

Docker:
```bash
docker build -t oobee .
docker run oobee node dist/cli.js ...
```

## Common Pitfalls

1. **Bot-blocking in headless mode** — Any new browser context that fetches remote content in headless mode must pass `userAgent: process.env.OOBEE_USER_AGENT`. Without this, sites with WAFs block the request.

2. **`maxRequestsPerCrawl` semantics** — This counts *successfully scanned* pages, not total requests. The sitemap enqueues all discovered URLs; the crawler stops when enough succeed. Errored pages do not consume the budget.

3. **Browser profile isolation** — Each scan clones browser profiles with a `randomToken` suffix. Profiles must be cleaned up after scan (`deleteClonedProfiles()`).

    - If Chrome/Edge profile cloning fails (for example `EBUSY` while copying locked cookie/state files on Windows), Oobee now falls back to an empty cloned profile directory for that scan. This keeps browser launch stable, but authenticated session cookies may not be available.
    - Crawlee's browser pool retires and re-launches browser instances after ~4 minutes. On Windows, reusing the same `--user-data-dir` causes Chrome exit code 21 (stale lock contention). `getPreLaunchHook()` in `commonCrawlerFunc.ts` assigns unique `_pool{N}` directories for each re-launch and performs a best-effort async clone of the base profile. Cleanup must glob `_pool*` directories alongside the base `oobee-{token}` dir.
    - On Windows, Chrome writes files asynchronously during its shutdown sequence (`first_party_sets.db`, `optimization_guide_model_store/`, `segmentation_platform/`, `Local State`, `Profile N/`). Pool directory cleanup uses a 5s initial delay (vs 2s on other platforms) and retries up to 3 times in `getPostPageCloseHook()`. The final sweep in `cleanUp()` also retries after a 3s delay on Windows.

4. **`constants.launcher` mutation** — When webkit is the fallback, `constants.launcher` is reassigned globally. This affects all subsequent browser launches in the same process.

5. **Headful vs headless context creation** — Headful mode must NOT use `launchPersistentContext` with custom `userDataDir` (causes "Browser window not found" crash). Use `launch()` + `newContext()` instead.

6. **Sitemap fetch state** — `constants.sitemapFetchedLinks` accumulates across multiple `getLinksFromSitemap` calls. Must be reset to `null` at scan start.

7. **PDF generation** — `writeSummaryPdf()` always runs headless regardless of scan mode. It loads a local `file://` URL so UA/network issues don't apply, but it needs a working browser binary.

    - On Windows, summary PDF generation now retries with Edge (`msedge`) if the initial Chrome launch fails at runtime.

8. **Crawlee dataset** — Results are stored as numbered JSON files in `{randomToken}/datasets/default/`. Each file is one page's axe results. `generateArtifacts()` reads all of them.

9. **Auth headers and CORS** — Never set `Authorization` in `extraHTTPHeaders` globally on a browser context. Playwright sends `extraHTTPHeaders` to ALL requests (including cross-origin CDNs), which triggers CORS preflight failures. Instead use `splitAuthHeaders()` from `commonCrawlerFunc.ts` to separate auth from non-auth headers:
    - Non-auth headers → safe to set globally via `extraHTTPHeaders` on context/launch options
    - Basic auth → set `httpCredentials` on context (Playwright auto-responds to 401 challenges, origin-aware)
    - Any Authorization header → send only to same-origin requests via `addAuthRouteHandler()` (route interception) or Crawlee's `preNavigationHooks` (navigation-only)
    - Credentials come from URL-embedded `user:pass@host` or `-m "Authorization Basic ..."` — both produce the same `extraHTTPHeaders.Authorization` value in `prepareData()`

10. **Intermediate JSONL write safety + corruption tolerance** — `ItemsStore.appendPageItems()` requires strict serialization of writes per rule file to prevent interleaved corruption. It also enforces a strict text sanitization regex to filter out literal `\n` and `\r` control characters from website HTML inputs immediately after `JSON.stringify()`. This ensures no single JSON issue accidentally injects illegal implicit newline boundaries when writing to JSONL format. Maintain backward-compatible `fs.appendFile` queues over buffered WriteStreams to guarantee pipeline sync visibility. `ItemsStore.readRuleItems()` tolerates historical malformed lines via fallback skip logic.

11. **`preNavigationHooks` and the Playwright header-rewrite warning** — `preNavigationHooks()` in `commonCrawlerFunc.ts` is always included in the crawler `preNavigationHooks` array (for both `crawlDomain` and `crawlSitemap`). The hook does two things:
    - **Header rewriting**: only sets `crawlingContext.request.headers = extraHTTPHeaders` when `extraHTTPHeaders` is non-empty. Setting request headers causes Crawlee/Playwright to intercept every network request to rewrite them, which triggers `WARN Playwright Utils: Using other request methods than GET, rewriting headers and adding payloads has a high impact on performance`. This warning is expected for authenticated scans; it is suppressed for unauthenticated scans because `extraHTTPHeaders` stays empty (see pitfall 12 below).
    - **Navigation wait**: always sets `gotoOptions.waitUntil = 'domcontentloaded'` and `gotoOptions.timeout = 30000` via **in-place object mutation**. Do NOT reassign the `gotoOptions` parameter (`gotoOptions = {...}`) — that only rebinds the local variable and does not propagate to Crawlee. `domcontentloaded` is used (not `networkidle`) to avoid indefinite hangs on sites with WebSockets, analytics polling, lazy-load beacons, or health-check pings that never quiet their network activity. Further page stability is handled by `waitForPageLoaded()` in each requestHandler and the DOM mutation observer in `postNavigationHooks`.

12. **`extraHTTPHeaders` must not be mutated before being passed to crawlers** — `checkUrlConnectivityWithBrowser()` in `common.ts` needs an `Accept` header for its own connectivity check but must NOT add it to the shared `extraHTTPHeaders` object. Mutating the shared object causes crawlers to see a non-empty `extraHTTPHeaders` (at minimum `{ Accept: '...' }`), which silently triggers header rewriting and the Playwright performance warning for every unauthenticated scan. Always use a local copy: `const localHeaders = { ...extraHTTPHeaders }; localHeaders.Accept ||= '...';`.

13. **EJS report partials share one global JS scope — never review one in isolation** — `report.ejs` inlines ~28 `<script>` partials into a single document. Classic script blocks share one global lexical scope, so a top-level `const`/`let`/`class` in one partial collides with the same name in *any other* partial. The second declaration throws `Uncaught SyntaxError: Identifier 'X' has already been declared`, and **that entire block never executes** — so whatever it was responsible for silently renders as empty or `N/A` while the rest of the report looks fine. Each file is valid on its own, so neither `tsc` nor file-scoped review can catch this (see pitfall 14 for how to verify). Prefer partial-specific names (`SAFE_SCANNED_HREF_SCHEMES`, not `SAFE_HREF_SCHEMES`) and treat any generic-sounding top-level name as a collision risk.

14. **Verify EJS/report changes by rendering the whole document, not the partial you edited** — `tsc` does not typecheck `.ejs`, and the templates are only assembled at scan time, so template bugs reach users unless you render the full tree. After changing anything under `src/static/ejs/`:
    - Render `report.ejs` end to end (it pulls in every partial) and confirm it produces the expected ~20k-line document, then extract every inline `<script>` and compile them **concatenated into one scope** — that reproduces the browser's cross-partial redeclaration check from pitfall 13. Compiling each block separately is not sufficient and will pass on genuinely broken reports.
    - Open the rendered file in a browser and check the devtools console is clean. A single `SyntaxError` silently blanks a whole section rather than failing loudly.
    - Grep every `.ejs` for duplicate top-level declarations before pushing.
    - Prove your check works by reverting the fix and confirming the check fails (negative control) — a verification that cannot fail proves nothing.
    - Remember `npm run copyfiles` is what moves `src/static/ejs/` into `dist/static/`. A stale `dist/` will keep reproducing a bug you already fixed in `src/`, and Oobee Desktop ships its own separately-versioned copy under `~/Library/Application Support/Oobee/Oobee Backend/oobee/dist/`.

## Testing Considerations

When making changes, validate these areas which have well-established edge cases:

### Memory & Large Scan Handling
- Large scans (1000+ pages) can produce multi-GB JSON payloads. The report pipeline streams per-page results sequentially and writes violation items to per-rule JSONL files on disk. Only rule-level summaries (not full `pagesAffected` arrays) are embedded in report.html. Any change to report generation must be tested with 1000+ page scans.
- When writing chunked base64 data to the HTML output stream, await drain events. Silent data truncation occurs on large payloads (57MB+) without backpressure handling.
- The browser-embedded payload in report.html must remain minimal — only rule summaries with `pagesAffectedCount`, not full item arrays. Browser `JSON.parse()` cannot handle 700MB+ strings.

### Crawlee Lifecycle & Cleanup
- `guiInfoLog` progress records use six fields: `crawling::numScanned::status::statusCode::message::url`. Pass `response.statusText()` as `message` when an HTTP response is available, or the actual error message for navigation/scan failures. Missing HTTP responses use `0`; empty messages fall back to the standard HTTP reason (e.g. `200` → `OK`, `403` → `Forbidden`) when known, otherwise an empty field. Pass real response status codes rather than report classification codes. URLs escape `::`, messages escape every `:` (as `%3A`), and both strip control characters and Unicode line terminators (NEL, U+2028, U+2029) to preserve one record per line. COMPLETED output retains its existing format. Consumers must read the URL from the sixth field.
- When a crawl returns zero scanned pages, `combine.ts` logs `No pages scanned: diagnostic details` before cleanup, including the scan token/type and the `userExcluded`, `invalid`, `error`, `forbidden`, and `notScannedRedirects` records. Inspect recorded metadata, status codes, and redirect destinations to diagnose skips before changing crawl policy. This diagnostic does not change scan behavior.
- Crawlee's async lock-file operations (`.json.lock` mkdir) can fire after the crawl finishes. On Windows, this triggers uncaughtException EPERM during report generation. A scoped exception handler suppresses these. The cleanup delay is 5s on Windows, 3s on others.
- The crawlee dataset folder and `tmp-items` (intermediate JSONL store) must be deleted BEFORE zipping results. `zipResults` must be the last step in `generateArtifacts()` — any cleanup or processing that removes temp files from `storagePath` must happen earlier. The dataset deletion uses an awaited delay (not fire-and-forget setTimeout) to let lingering Crawlee I/O flush.
- Errors must only be recorded in `failedRequestHandler` (after all retries exhausted), not in the `requestHandler` catch block. Crawlee retries up to 3 times, so recording in the catch block creates duplicates and false positives for URLs that succeed on retry.
- **"Download is starting" navigation errors**: URLs that trigger file downloads (e.g. Salesforce `/download/` endpoints without `.pdf` extension) cause `page.goto()` to throw. Crawlee retries 3 times (all fail the same way). In `failedRequestHandler`, detect via `request.errorMessages.includes('Download is starting')`. If `isScanPdfs`: re-enqueue with `skipNavigation: true` and unique key `download_${url}` so the requestHandler's PDF download path handles it via `sendRequest`. If not scanning PDFs: classify as `STATUS_CODE_METADATA[1]` ("Not A Supported Document").
- **403/429 handling (in `requestHandler`, not `failedRequestHandler`)**: Both crawlers set `sessionPoolOptions.blockedStatusCodes: []`. Crawlee's default `[401,403,429]` throws before the handler runs and retires the session and browser, so each blocked URL cost about 8 navigations and 8 Chrome relaunches. The setting is separate from `retryOnBlocked: false`, so you need both. The handler flow for a 403/429:
  1. Call `rateController.onFailure()`. If the circuit breaker trips, abort.
  2. On the first pass, re-enqueue once with `userData.rateLimitRetried = true` and unique key `ratelimit_${url}`.
  3. If the retry also returns 403/429, call `onFailure` with `skipConcurrencyReduction: true`, so the same URL can't halve concurrency twice. Then record the URL in `userExcluded` with its real status.
  4. The postNav DOM-quiet wait and `waitForPageLoaded` are skipped for 403/429 responses. Only the wait is skipped. In crawlDomain, the postNav redirect-enqueue and `skipNavigation` tail must still run.
- **Non-HTML document classification ("Unsupported Documents")**: URLs serving non-HTML content (images, PDFs, media, binary files) must be classified as `STATUS_CODE_METADATA[1]` ("Not A Supported Document") with `httpStatusCode: 1` in both crawlers. This applies whether the content-type is detected pre-navigation (via file extension in `preNavigationHooks`) or post-navigation (via response `content-type` header). The report UI identifies unsupported documents by `httpStatusCode === 1` — any other status code (even 0) with incorrect metadata may land in "Pages Not Scanned" instead. Both crawlDomain and crawlSitemap now report these consistently — crawlDomain no longer silently drops them.
  - **`blackListedFileExtensions` (shared constant in `constants.ts`)**: Single source of truth for non-scannable file extensions. Used in both crawlers' `preNavigationHooks` to skip navigation, and in crawlDomain's post-navigation `isBlacklistedFileExtensions()` check. When adding new non-scannable types, update this one list. Does NOT include `.pdf` — PDFs are handled by the separate PDF scan path.
  - **Both crawlers' preNavigationHooks**: Check URL pathname extension against `blackListedFileExtensions`. If matched, set `skipNavigation=true` (crawlDomain) or `skipNavigation=true` + `isNotSupportedDocument=true` (crawlSitemap). This avoids wasting browser resources on non-HTML URLs.
  - **crawlSitemap else block**: when navigation succeeds but `content-type` is non-HTML (e.g. `image/png`, `application/pdf` after a 302 redirect), classifies as unsupported instead of using the HTTP status code. The check: `contentType && !contentType.startsWith('text/html') && !contentType.includes('html')`. Empty content-type falls through to existing logic (preserves behavior for pages that don't send content-type headers).
  - **crawlDomain**: `shouldSkipDueToUnsupportedContent()` and `isBlacklistedFileExtensions()` now push to `urlsCrawled.userExcluded` with `httpStatusCode: 1`. Previously these silently returned with no classification. The preNavigationHook catches blacklisted extensions before navigation; for URLs without obvious extensions (e.g. redirects to non-HTML), the post-navigation content-type check is the safety net.
  - **No impact to runAxeScript**: HTML pages never trigger these paths — `shouldSkipDueToUnsupportedContent` returns false for `text/html`, `blackListedFileExtensions` doesn't match `.html`/no-extension URLs, and `isWhitelistedContentType` passes for `text/html`. The full page lifecycle (waitForPageLoaded → DOM mutation observer → runAxeScript) is unchanged for scannable pages.

### URL & Redirect Handling
- `https://example.com` and `https://example.com/` must be treated as the same page. Use `normUrl()` (wrapping `@apify/utilities normalizeUrl`) for all dedup sets.
- `www.example.com` and `example.com` must be treated as the same host. Never compare hostnames with `===` directly — use `isSameHostname()` from `src/utils.ts`, which strips the `www.` prefix. This applies to follow-strategy checks, click-discovery gating, and any other hostname comparison. Sitemaps commonly list child URLs without the `www.` prefix; browsers redirect between www/non-www variants freely.
- Redirect scope is checked both before and after axe runs. All CLI scan types, `prepareData()`, and direct crawler calls default to `same-domain`. Redirects to sibling hostnames in the same registrable domain are allowed by default; redirects to unrelated domains are excluded. `combine.ts` passes the selected strategy through `crawlLocalFile` into `crawlSitemap`. There, `redirectStrategy` defaults to that strategy unless a programmatic caller overrides it. Explicit `-s same-hostname` restricts redirects to the same hostname (www and non-www still count as the same host). `-s ignore` is only for remote sitemap scans and disables redirect scoping. Existing egress, credential/header, robots.txt, and exclusion checks still apply.
- In custom flow, the entry URL should remain the user-provided URL, not the final redirected URL.

- **Connectivity-check redirects must not pivot inward (asgard-0001)**: `checkUrlConnectivityWithBrowser()` follows server/JS/meta redirects and its `res.url` becomes the crawl seed in `cli.ts`. Both places call `isRefusedRedirectTarget(entryUrl, finalUrl)` (and the connectivity check also calls `isRefusedServerAddrForEntry()` on `response.serverAddr()`), so a public entry URL that redirects to loopback/private/metadata addresses is refused. Without this, an internal seed would flip `crawlDomain`'s `entryIsInternal` flag and turn off its egress guards. Internal entry URLs the operator chose deliberately still work.

- **Server-side PDF downloads use the same egress policy (asgard-0004)**: `handlePdfDownload()` fetches PDFs from Node, not the browser, so browser guards don't apply. `createPdfEgressGuards(entryIsInternal)` in `pdfScanFunc.ts` checks the URL (IP literals), every DNS answer (`dnsLookup`), every redirect hop (`followRedirect`), and the connected peer (`response.ip`). Metadata/link-local is always refused. Loopback/private addresses are refused unless the operator's entry URL is internal. Both crawlers must pass `entryIsInternal` to `handlePdfDownload()`. Refused PDFs are recorded in `userExcluded` as "Page Excluded".

### robots.txt Handling
- Bare paths like `/subscription/unsubscribe` must emit both the exact-path pattern AND a children glob (`/subscription/unsubscribe/**`). Query-string `?` must be escaped (minimatch treats `?` as a single-char wildcard).
- URLs found via popups, frame navigations, or interactive clicks go through `enqueueUniqueRequest` which bypasses `transformRequestFunction`. These must also be checked against robots.txt via `isDisallowedInRobotsTxt` before enqueue.

### Local File Sitemaps
- Browser regression coverage for sitemap scope and proxy redirects is in `tests/localSitemapRedirect.test.mjs`. It covers local XML/TXT sitemaps, remote sitemaps and sitemap indexes, website `same-domain` defaults, explicit `same-domain`/`same-hostname`/`all` choices, and www/non-www equivalence. All fixture responses are intercepted, and each case uses an isolated profile and output directory. Website coverage must verify that the original proxy URL survives the post-axe redirect check. The suite needs a browser, so it is not part of `npm run test:unit`. After building, run `node --use-system-ca --test tests/localSitemapRedirect.test.mjs` with Playwright Chromium installed, or set `OOBEE_REDIRECT_TEST_BROWSER=chrome` to use installed Chrome. Fixture redirects must use `location.replace()`, because Chromium does not follow a 3xx fulfilled by `route.fulfill()`. Optional live coverage runs when `OOBEE_REDIRECT_TEST_URLS` contains a JSON array of public proxy URLs that redirect to sibling hostnames in the same registrable domain.
- When a local file path is used as `userUrl`, `isFollowStrategy` tries `new URL('/app/sitemaps/...')` which throws. Strategy checks must be skipped when `userUrl` is a file path. The `rule === 'all'` early-return should come before any URL parsing.

### Page Lifecycle
- `document.title` must be captured at the START of `runAxeScript()`, before axe scanning or screenshot capture. Pages can close during these operations (timeout, navigation, crash). Never create a new page just to re-navigate for the title — this leaks pages.
- The URL guard script in custom flow must be defensive against pages that close unexpectedly. All page event handlers should handle closed contexts gracefully.

### URL Guard & Overlay Management in Custom Flow

`src/crawlers/guards/urlGuard.ts` — attached via `addUrlGuardScript()` in `runCustom.ts`:

- **`restoreToSafeUrl` must validate the safe URL before calling `page.goto()`**. If the entry URL is `file://` (e.g. `-u '/path/to/report.html'`), `fallbackUrl` is also `file://`. Redirecting to it fires another `framenavigated` for `file://`, which re-triggers `restoreToSafeUrl` → infinite reload loop. Always check `ALLOWED_PROTOCOLS.has(safeObj.protocol)` before navigating; if the fallback is not http/https, return without redirecting.

- **`about:` protocol must be skipped in `framenavigated`**. Chromium fires `framenavigated` for `about:blank` as a transient intermediate state during every `page.goto()` call. Intercepting it and calling `restoreToSafeUrl` → `page.goto(safeUrl)` → `about:blank` → `restoreToSafeUrl` → … creates a second infinite loop. Always `return` early when `urlObj.protocol === 'about:'`.

- **`reconcileOverlayMenu` must not remove the overlay on macOS/Windows**. On `darwin`/`win32` the custom flow runs headful. When `isOverlayAllowed` returns `false` (e.g. transient `file://` or `about:blank` URL), do **not** call `removeOverlayMenu` — the URL guard will redirect back to the safe URL momentarily. Instead, fall through to the `hasOverlay` / `addOverlayMenu` block so the overlay is (re-)injected regardless of the current URL protocol. On Linux/Docker (headless) the removal behaviour is unchanged.

### scanCustomFlow Entry URL Validation (asgard-0002)
- `assertSafeCustomFlowUrl()` in `src/crawlers/scanCustomFlow.ts` always enforces a scheme allowlist of `http:`, `https:` and `file:`. `data:`, `javascript:`, `blob:`, `ftp:`, `chrome:`, `view-source:` and similar schemes are refused regardless of env vars.
- `file:` URLs must be local (empty host or `localhost`). `file://otherhost/share` is a UNC/SMB path on Windows and is always refused.
- Link-local and cloud-metadata addresses are always refused.
- Internal hosts, localhost and local `file://` remain allowed by default for operator workflows. **Library consumers that forward untrusted URLs to `scanCustomFlow` must set `OOBEE_SSRF_PROTECTION=1`**, which restricts targets to public `http(s)` only.

### Proxy & Network
- Proxy detection must handle `ALL_PROXY` on Windows. The proxy resolution logic should be tested on all platforms.

#### Cloudflare Worker SOCKS tunnel (`src/cfProxyWorker.ts`)
When `CF_WORKER_PROXY` is set, `proxyService.getProxyInfo()` starts a local SOCKS5 listener that tunnels traffic through the Worker over WebSocket. Key behaviours:

- **Payload shape**: the SOCKS5 CONNECT is forwarded as JSON `{hostname, port}`. The Worker performs its own resolution (and may route via an upstream proxy based on its server-side allowlist). Do not substitute the resolved IP for the hostname — the Worker's hostname-based routing depends on receiving the original name.
- **Bypass IP list**: the Worker exposes `?bypass-ips=1` which returns IP CIDR ranges that must be direct-forwarded (i.e. not sent through the Worker). `handleSocks5()` resolves the target hostname, checks the result against the bypass ranges, and if matched calls `directForward()` instead of opening a Worker WebSocket. This is the fast path for hosts the Worker itself would just proxy back to the origin.
- **Force-tunnel allowlist (`CF_WORKER_PROXY_FORCE_TUNNEL_HOSTS`)**: some target hostnames are also present in the Worker's server-side "route via upstream proxy" list. For those, the client must skip the bypass-IP check and send the connection through the Worker unconditionally, so the Worker can apply its upstream-proxy routing. The env var is a comma/semicolon-separated glob list (`*` wildcards). `shouldForceTunnel(hostname)` gates the bypass check in `handleSocks5()`. Log line for a match: `[cfProxyWorker] Force-tunnel match for <host> — sending to Worker`.
- **Family DoH (`FAMILY_DNS`)**: enables Family DoH pre-resolution inside the SOCKS5 layer. This runs regardless of Chromium's own DoH state (Chromium disables its DoH client whenever a proxy is configured, so filtering must live in the SOCKS layer). Composes with the Worker path (Worker tunnel + pre-resolution) or runs standalone (`startFamilyDnsLocalProxy()` — local SOCKS5, no Worker, no WebSocket). Blocked hostnames (Family DoH answers `0.0.0.0`/`::`) get SOCKS reply `0x02`.
  - **Provider failover**: `FAMILY_DOH_PROVIDERS` is tried in order — Cloudflare Families, then ControlD Family, then AdGuard Family. Failover triggers *only* when a provider does not answer (unreachable, timeout, non-2xx, empty/oversized/malformed body), which `queryDoh()` reports as `{ answered: false }`. Anything the resolver actually answered stops the walk: a blocked sentinel is a *successful* filtered answer (so a later provider's differing blocklist can never weaken an earlier verdict), and NXDOMAIN / no-address is authoritative (another provider cannot make a nonexistent name exist), so it fails closed. Each query has a 5s timeout — without one an unresponsive resolver would hang instead of failing over. A dead endpoint skips its own AAAA query, bounding a full three-provider blackout to ~15s rather than ~30s.
  - **Per-provider block addresses**: most providers null-route to `0.0.0.0`/`::`, but AdGuard answers *adult-content* blocks with the IP of its own block page (`94.140.14.35`) and only uses `0.0.0.0` for ad/tracker blocks. `FamilyDohProvider.blockedAddresses` lists those, and `resolveViaFamilyDoH()` normalises a match back to `FAMILY_BLOCKED_V4` so every caller keeps comparing against the two canonical sentinels. Without this the filter fails *open* — the scan would load AdGuard's block page as if it were the real site.
  - **Negative caching**: `dohCache` holds answers for 60s, but a hostname where *no* provider answered is cached for only 5s (`DOH_UNREACHABLE_CACHE_TTL_MS`) so a transient blip does not pin it to failure for a full minute, while still absorbing the connection burst Chromium opens for one page.
  - **Wireformat, not JSON**: queries are RFC 8484 (`application/dns-message`) because ControlD serves no JSON API. `encodeDnsQuery()` validates the hostname before encoding (it arrives from an untrusted SOCKS5 request) and `decodeDnsAnswer()` bounds-checks every read. `formatIpv6()` applies RFC 5952 zero-run compression so an all-zero blocked answer canonicalises to `::` rather than `0:0:0:0:0:0:0:0` — the sentinel comparison is string-based.
- **Shared helpers**: `readSocks5Request()` is a pure SOCKS5 greeting/CONNECT parser; `directForward()` is the reusable direct-TCP forwarder used by both the bypass-IP path and the standalone Family DoH local proxy.

### Strategy & Filtering in Sitemap Crawls
- The `-s` (strategy) flag must be passed through to `crawlSitemap` and `getLinksFromSitemap`. All CLI scan types default to `'same-domain'`. Remote sitemap scans may use `-s ignore`, which maps to `EnqueueStrategy.All`.
- **Sitemap discovery scope**: `getLinksFromSitemap` keeps every listed URL and descends into every child sitemap, whatever the strategy. There are two exceptions. First, a remote sitemap with `-s same-hostname` filters the entry sitemap, child sitemaps and listed URLs against the entry URL; `isSameHostname` treats www and non-www as the same host. Second, intelligent scans always filter, because their sitemaps are auto-discovered from the target site. All of these go through the `isInSitemapScope` helper. Never compare a candidate against a local file path `userUrl`: `isFollowStrategy` returns false for file paths, so every child of a local sitemap index gets dropped. The strategy still governs where each listed URL may redirect, and the internal/loopback and file:// guards apply regardless of strategy.
- `scanDuration=0` means unlimited. Code that calculates `remainingDuration` must treat 0 as "no limit", not as "0 seconds remaining".

### Rate Limiting, Adaptive Concurrency & CrawlRateController
- Sites with WAFs (Cloudflare, Akamai, etc.) will start returning 403/503 after a certain number of concurrent requests — typically 200-300 pages in rapid succession.
- Both crawlers use a shared `CrawlRateController` class (`src/crawlers/crawlRateController.ts`) that provides:
  1. **Strict maxPages**: `claimSlot()` is called at the moment of success (synchronously right before `urlsCrawled.scanned.push()`), not at the top of the request handler. `abort()` is called only after claiming the last slot (`isLimitReached()` becomes true post-claim). Never abort from the top of the handler — doing so kills in-flight pages that other handlers are scanning, causing undershoot.
  2. **Circuit breaker**: After 100 consecutive HTTP 4xx/5xx failures (configurable via `OOBEE_CONSECUTIVE_MAX_RETRIES`, default `0` = disabled), the crawl aborts gracefully.
  3. **Adaptive concurrency**: On each 4xx/5xx failure, concurrency is halved (floor 1), and `desiredConcurrency` is clamped to match. AutoscaledPool gates new tasks on `desiredConcurrency`, so setting `maxConcurrency` alone does nothing. Recovery is tracked by `successesSinceReduction` — after 10 successes since the last reduction, concurrency increases by +2 toward the original value. Non-4xx failures (timeouts, network errors) do NOT reset this counter, so recovery remains reachable on mixed-content sites where PDF/download errors are common. This automatically finds the site's rate limit threshold without manual tuning.
- **Critical placement of `claimSlot()` and `abort()`**: `claimSlot()` must be synchronously right before `push()` — never at the top of the handler. `abort()` must be called only after the last slot is claimed — never from an early-exit check. Pages can be discarded mid-handler (redirect, dedup, robots.txt block), and aborting prematurely kills in-flight handlers that would have succeeded.
- Only HTTP 4xx/5xx responses trigger rate adaptation and count toward the circuit breaker — timeouts and network errors do not.
- In intelligent crawl, each phase (sitemap then domain) creates its own `CrawlRateController` instance — transitioning from sitemap to domain crawl starts fresh.
- Without the circuit breaker, a rate-limited crawl with thousands of enqueued URLs would run indefinitely, never hit the success threshold, and never generate a report.
- When enqueuing all sitemap URLs (which we do for accurate `totalLinksFetchedFromSitemaps` reporting), always ensure either a scan duration (`-d`) or the circuit breaker is in place as a safety net.
- **WAF behavior differs by source IP**: Datacenter/cloud IPs (Linux servers) are often rate-limited more aggressively by WAFs than residential/ISP IPs (Windows desktops). This means the circuit breaker (100 consecutive failures) fires on Linux but NOT on Windows for the same site — Windows successfully recovers concurrency between rate-limit bursts, keeping the consecutive failure counter below 100. This difference affects whether `isAbortingScanNow` is set, which gates the second-pass click-discovery loop.

### Click-Discovery Second Pass in crawlDomain
- After `crawler.run()` completes, `crawlDomain` has a second-pass loop that re-visits all scanned same-hostname pages for `customEnqueueLinksByClickingElements` — a sequential loop that clicks every interactive element with 1s delay between clicks.
- **This loop is skipped when `fromCrawlIntelligentSitemap` is true** — the domain phase of intelligent crawl is only meant to discover new pages via `<a>` link extraction, not exhaustively click 3000+ already-scanned pages.
- **This loop is skipped when `isAbortingScanNow` is true** — if the circuit breaker fired or the rate controller hit its page limit, the second pass is skipped. This is why Linux scans (where the circuit breaker fires due to stricter WAF) don't get stuck, but Windows scans (where recovery succeeds) enter the loop.
- Without `scanDuration` or the `fromCrawlIntelligentSitemap` guard, the second pass on a 3000+ page site can take 10+ hours (each page × 90s `requestHandlerTimeoutSecs` at concurrency 1).
- The second pass produces no log output — `__clickpass__` handlers call `enqueueProcess` and return without `guiInfoLog` or rate controller interaction, making it appear as if the scan is hung.

### Intelligent Sitemap Link Discovery Optimization
- In intelligent crawl mode, `crawlSitemap` now performs `enqueueLinks` on each successfully scanned page (gated by `fromCrawlIntelligentSitemap`). This discovers `<a>` links from sitemap pages without any additional page loads — just a DOM query on the already-loaded page.
- Discovered URLs go into a `RequestQueue`. Crawlee processes `RequestList` (sitemap URLs) first, then `RequestQueue` items after. So discovered links are scanned after all sitemap URLs complete, within the same crawlSitemap phase.
- This eliminates most of the work the subsequent `crawlDomain` supplement phase would otherwise do. The domain phase still runs (to discover pages reachable only from the entry URL), but finds almost everything already in `scannedUrlSet` and finishes quickly.
- **No behavior change for standalone scans**: The `enqueueLinks` block is gated by `fromCrawlIntelligentSitemap` — standalone sitemap scans (`-s sitemap`) and standalone website scans (`-s website`) are unaffected.
- The `transformRequestFunction` in sitemap `enqueueLinks` filters robots.txt-disallowed URLs and marks PDFs for `skipNavigation`, matching `crawlDomain`'s behavior.
- `crawlSitemap` always creates a `RequestQueue` (even in standalone mode) to enable download re-enqueue and 403 retry handling. An empty queue has zero impact on crawl behavior.

### Scan Consistency Between crawlDomain and crawlSitemap
- Both crawlers must produce equivalent axe scan results for the same page. Any difference in how the page is observed/stabilized before `runAxeScript()` will cause inconsistent accessibility findings between scan types.
- **postNavigationHook DOM observer must be identical**: Both crawlers use a MutationObserver in `postNavigationHooks` to wait for DOM stabilization before proceeding to the request handler. The observer must call `observer.observe(root, { childList: true, subtree: true })` — without this call, the hook degrades to a fixed 5-second timeout (the `OBSERVER_TIMEOUT` fallback) and the DOM may be in a different state when scanning begins.
- **`runAxeScript()` has its own secondary DOM observer** (in `commonCrawlerFunc.ts`) that additionally watches `attributes: true`. This is a second stabilization gate shared by all crawlers — it ensures attribute animations settle before axe runs.
- **`waitForPageLoaded(page, 10000)` in the requestHandler** is the third stabilization check (waits for `load` event or 10s timeout). All crawlers call this at the top of their request handler.
- **Parameters passed to `runAxeScript()` must match**: both must pass `ruleset` (controls `DISABLE_OOBEE` / `ENABLE_WCAG_AAA`). Any new parameter added to `runAxeScript()` must be propagated to all crawlers via `combine.ts`.
- **Error handling in postNavigationHook**: wrap `page.evaluate()` in try/catch to handle pages destroyed during the DOM observer (navigation, timeout, crash). Without this, the error propagates and may affect Crawlee's retry logic differently between crawlers.

### Axe & Custom Checks
- When axe reports color-contrast violations but cannot determine the actual colors, skip augmenting the message with contrast context (avoids crashes on null/undefined color values).
- Violation messages are enriched with live DOM context (element text, computed styles, dimensions) via `page.evaluate()` during scan. Handle cases where elements are no longer in DOM at evaluation time.
- **Hydration stability under CPU contention**: wall-clock "no mutations for N ms" windows can elapse while a starved renderer is still compiling the bundle. `waitForPageLoaded` and `runAxeScript` therefore also gate on `waitForMainThreadIdle()`, which waits for N consecutive `requestIdleCallback` idle periods with no `longtask` (in-page probe: `crawlers/custom/waitForMainThreadIdleInPage.ts`, which must stay self-contained because it is stringified and eval'd). If the page is closed (e.g. Crawlee closing in-flight pages on `autoscaledPool.abort()`), the probe returns `page closed` and `waitForPageLoaded` returns silently. Don't report that case as "main thread still busy". Match closed pages with `PAGE_GONE_ERROR_RE`, not `/closed/`: `/closed/` also matches `net::ERR_CONNECTION_CLOSED`, which happens on a live page. Clear every `Promise.race` deadline timer after the race.
- Selected hydration-sensitive violations are re-verified against the live DOM after axe completes. When `aria-valid-attr-value`, `target-size`, `aria-hidden-focus`, `color-contrast`, or `color-contrast-enhanced` appears, `runAxeScript()` waits once — a fixed `OOBEE_AXE_RECHECK_HYDRATION_MS` delay (default 1000ms, for network-driven late updates) followed by a main-thread idle gate bounded by `OOBEE_AXE_RECHECK_IDLE_TIMEOUT_MS` (default 4000ms, so CPU-starved hydration has actually run) — then rechecks only the rules that appeared. If none of these violations appear, no extra wait is added.

### HTML Report EJS Templates
- Changes under `src/static/ejs/` are **not** covered by `tsc` or the Jest suite. Render the full `report.ejs` and compile all inline scripts in one shared scope before pushing — see Common Pitfalls 13 and 14 for the failure mode and the verification recipe.
- The report's JS is split across ~28 partials that share one global scope. Reading only the partial you changed will not reveal cross-partial name collisions, which fail silently as blank or `N/A` sections.
- `report.ejs` expects a full scan payload. To render without a real scan, stub the locals — note `include()` copies the locals object (so Proxy traps are dropped in partials) and several partials do `const x = <%- JSON.stringify(local) %>;`, so stubs must serialise to a valid JS literal or you will get misleading `Unexpected token ';'` errors that are artifacts of the stub rather than real defects.

## Report Localisation (i18n)

- `src/i18n/index.ts` holds the current language (`setLanguage()`, set from `-n/--lang`, `OOBEE_LANG`, or the library `lang` option) and the per-language bundles in `src/i18n/locales/<lang>/`. English stays the source of truth in `constants.ts` / `itemTypeDescription.ts`; other languages overlay it, so `getRuleTexts('en')` must equal the original constants.
- axe-core's own locale (`axe-core/locales/ja.json`) is applied to scan results. Oobee custom rules/checks and runtime-built how-to-fix text use `src/i18n/locales/<lang>/axeOobee.json`.
- `npm run copyfiles` copies `src/i18n/locales` to `dist/i18n/locales`. A stale `dist/` serves old translations.
- Report EJS partials read translated strings; the same cross-partial scope rules apply (Common Pitfalls 13 and 14). Render a `-n ja` report and an English report and compile their inline scripts in one shared scope.
- Tests: `tests/i18n.test.mjs` (part of `npm run test:unit`, runs against `dist/`) checks key and `{{placeholder}}` parity between `en` and `ja` bundles, that every rule/WCAG text is translated, and that English output is unchanged. Add every new key to all locales.

### CLI help and messages

- The CLI's own text (yargs help, option descriptions, usage, examples, yargs built-in strings such as "Missing required argument", and the validation messages in `cli.ts` / `cliFunctions.ts`) is localised from `src/i18n/locales/<lang>/cli.json` via `tc()` in `src/i18n/cliText.ts`. `src/i18n/cli.ts` builds the localised yargs option table.
- **The CLI language is auto-detected; the report language is not.** `initCliLanguage()` (called at the top of `cli.ts`, before yargs builds the help) uses, in order: `-n/--lang` (pre-scanned from argv), `OOBEE_LANG`, then `LC_ALL` / `LC_MESSAGES` / `LANG` / `LANGUAGE` (`C`/`POSIX` count as unset), then the OS locale from `Intl` (on Windows this is the *Regional format*, not the display language). See `src/i18n/detectLocale.ts`. The report language still comes only from `--lang` / `OOBEE_LANG` / the library `lang` option, so CI pipelines on Japanese machines keep producing English reports. Do not make `src/i18n/index.ts` read the terminal locale.
- yargs is told the locale explicitly (`.locale(getYargsLocale()).detectLocale(false)`), so Windows (where `LANG` is normally unset) behaves like macOS/Linux.
- `cli.ts` loads yargs' **CommonJS** build through `createRequire`. The ESM build's platform shim measures strings by code points, so Japanese (double-width) lines overflow the terminal and English lines split mid-word. `tests/cliHelp.test.mjs` fails if any help line is wider than 80 columns. Do not switch back to `import yargs from 'yargs'`.
- English option descriptions must stay identical to `cliOptions[*].describe` in `cliFunctions.ts` (tested). When you change an option, update `cliFunctions.ts`, `en/cli.json` and `ja/cli.json` together.
- Examples are rendered through `.epilogue()`, not `.example()`, so the commands stay on whole lines and can be copied.
- The help blocks in `README.md` and `README.ja.md` (between `<!-- cli-help:start -->` / `<!-- cli-help:end -->`) are generated: run `npm run build && node scripts/updateReadmeCliHelp.mjs` after changing CLI text. `--check` exits non-zero if they are stale.
- Tests: `tests/cliLocale.test.mjs` (detection priority, Windows/POSIX/`C` cases, argv pre-scan, report language not auto-detected) and `tests/cliHelp.test.mjs` (en/ja `cli.json` parity, English unchanged, rendered `--help` in both languages within 80 columns, localised yargs errors). Both are part of `npm run test:unit`.
- The interactive `npm start` prompts (`src/constants/questions.ts`) are not localised yet.

### Japanese docs

- `README.ja.md` and `INTEGRATION.ja.md` translate `README.md` and `INTEGRATION.md`. Keep them structurally identical (same headings, code blocks, device list, env-var rows, error-code rows). When you change the English docs, update the Japanese files in the same commit. Each Japanese file states that the English version takes precedence.

## Report Output Structure

```
{randomToken}/
├── datasets/default/       # Crawlee per-page JSON results
├── report.html             # Interactive HTML report
├── summary.html → summary.pdf  # PDF summary (HTML deleted after conversion)
├── report.csv              # Issue-level CSV
├── scanData.json           # Scan metadata (site, dates, type, sitemap info)
├── scanItems.json          # All issues grouped by severity
├── scanItemsSummary.json   # Summary counts
├── scanIssuesSummary.json  # Issues without page details
├── scanPagesDetail.json    # Per-page breakdown
├── scanPagesSummary.json   # Page-level summary
├── sitemap.xml             # Discovered URLs
├── screenshots/            # Violation screenshots (if enabled)
└── pageDOMs/              # Page capture (if OOBEE_SAVE_DOM or OOBEE_SAVE_PAGE_SCREENSHOT)
    ├── domManifest.json                     # Maps URLs → hash, file paths, errors
    ├── desktopPageDOMs/                    # Desktop viewport DOM HTML (OOBEE_SAVE_DOM)
    │   └── {hash}-{truncated_path}.html
    ├── mobilePageDOMs/                     # Mobile viewport DOM HTML (OOBEE_SAVE_DOM)
    │   └── {hash}-{truncated_path}.html
    ├── desktopPageScreenshots/             # Desktop viewport PNGs (OOBEE_SAVE_PAGE_SCREENSHOT)
    │   └── {hash}-{truncated_path}.png
    └── mobilePageScreenshots/              # Mobile viewport PNGs (OOBEE_SAVE_PAGE_SCREENSHOT)
        └── {hash}-{truncated_path}.png
```

- `{hash}` is a 7-character SHA-256 of the page URL (consistent per URL, like git short hashes)
- `{truncated_path}` is the URL path with `/` replaced by `_`, max 80 characters
- If filename collisions occur, a `-2`, `-3` etc. suffix is added before the extension
- `domManifest.json` is written when either env var is enabled, containing URL-to-file mappings
