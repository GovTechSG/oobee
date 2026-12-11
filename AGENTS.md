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
    ↓ writes per-page JSON to Crawlee dataset
generateArtifacts() in mergeAxeResults.ts
    ↓ reads dataset, aggregates, renders templates
Reports (HTML, PDF, CSV, JSON, sitemap.xml)
```

## Entry Points

| Entry | File | Purpose |
|-------|------|---------|
| CLI | `src/cli.ts` | yargs-based CLI, calls `combineRun()` |
| Interactive CLI | `src/index.ts` | Inquirer prompts, calls `combineRun()` |
| npm API | `src/npmIndex.ts` | Programmatic `init()` for external consumers |
| Orchestrator | `src/combine.ts` | Routes scan type, manages lifecycle, calls `generateArtifacts()` |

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
- `src/constants/hostPolicy.ts` — the SSRF / egress host and address policy (`classifyUrlHost`, `classifyServerAddress`, `isEntryInternal`, `isInternalOrLoopbackUrl`, `isRefusedHostKind`, `pinRedirectTargetVerdict`, the address ranges and IPv4/IPv6 helpers). It imports nothing from the rest of oobee. `constants/common.ts` re-exports every name, so existing `import ... from '../constants/common.js'` lines still work; put new policy code in `hostPolicy.ts`.
- `getEgressLaunchOptions(browser, entryIsInternal)` in `constants/common.ts` — Chromium launch options with the guarded egress proxy in front of the operator proxy. Use it, or `withEgressProxy` directly, for every browser that runs `addUrlGuardScript`; `tests/asgard01a26360.test.mjs` checks this.

- **`src/constants/constants.ts`** — Enums (`ScannerTypes`, `BrowserTypes`, `FileTypes`, `RuleFlags`), browser data dir paths, sitemap path list, WCAG mappings, shared mutable state (`robotsTxtUrls`, `sitemapFetchedLinks`, `userDataDirectory`, `launcher`)
- **`src/constants/common.ts`** — URL validation (`checkUrl`), browser launch options (`getPlaywrightLaunchOptions`), sitemap parsing (`getLinksFromSitemap`, `getSitemapsFromRobotsTxt`), robots.txt handling, browser selection (`getBrowserToRun`), user-agent initialization (`initModifiedUserAgent`)

### Crawlers

All crawlers use Crawlee's `PlaywrightCrawler` with:
- `maxRequestsPerCrawl: Infinity` (Crawlee's internal limit disabled)
- Manual stop when `urlsCrawled.scanned.length >= maxRequestsPerCrawl` (counts only successful scans)
- `retryOnBlocked: true`
- `useFingerprints: false`

### Report Generation

- **`src/mergeAxeResults.ts`** — Main `generateArtifacts()` function, reads Crawlee dataset, builds `allIssues` object, generates all output formats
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
- Proxy support (manual or none) via `getProxyInfo()`
- `scripts/oobee_shell_ps.ps1` must only put absolute directories on `$env:Path` (01a25de4-asgard-0001). A relative `./node_modules/.bin` makes `npm`/`node` resolve in whatever directory the user is in, so an untrusted project could shadow them. `oobee_shell.sh` already uses `$PWD`-anchored paths.
- WebRTC: `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` is always added (01a25ace-asgard-0001). A proxy only carries TCP, so without it a scanned page could send STUN/TURN UDP straight to internal addresses. A caller-supplied `--force-webrtc-ip-handling-policy=` arg wins.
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
- **Sitemap walks are bounded (01a23c4f-asgard-0002, defaults raised by 01a26056-asgard-0001)**: `getLinksFromSitemap` stops descending past depth 5 (`MAX_SITEMAP_DEPTH`), after 1000 fetched sitemaps (`OOBEE_MAX_SITEMAP_FETCHES`, default 1000; it was 50, which cut off a 10,000-page site split into hundreds of child sitemaps), once the discovery cap is reached (10x `maxpages`, at most 200,000 URLs), or after `OOBEE_MAX_SITEMAP_DISCOVERY_MINUTES` (default 30), and logs "Sitemap limit reached". Discovery runs before `crawler.run()`, so `scanDuration` and the idle watchdog do not cover it; the deadline does. The per-child DNS safety check comes after those caps, is limited to twice the fetch cap, and is cached per child hostname, so a hostile index of unique hostnames cannot stall discovery with unbounded lookups. Each child sitemap is still a browser fetch.
- **Credentials never bind to an origin from remote sitemap content (01a262fb-asgard-0001)**: with a local-file sitemap (`crawlLocalFile` passes no `userUrl`), `crawlSitemap` picks the credential origin from the first http(s) page the sitemap lists. `getLinksFromSitemap` now records which URLs were listed only by remotely fetched sitemaps (`remoteListed`) and tags their requests `userData.fromRemoteSitemap`; `credentialEntryUrl` skips those. So the origin comes from the operator's `userUrl`, `sitemapUrl`, or an http(s) page the operator's own local file lists, and if there is none, no credentials are sent. A URL listed by both a local and a remote sitemap counts as local. Tests for this are mostly source-level checks; there is no end-to-end run of a local index with a remote child.
- **robots.txt `Sitemap:` directives are bounded (01a25a5c-asgard-0003)**: `getSitemapsFromRobotsTxt` keeps unique http(s) entries only, up to 50. In an intelligent scan, `crawlIntelligentSitemap` passes one shared `scannedSitemapsFromIntelligent` set through `crawlSitemap` to `getLinksFromSitemap`, so `MAX_SITEMAP_FETCHES` bounds the whole scan rather than each robots entry.
- **Remote sitemap URLs are never read from disk (01a23c4f-asgard-0006)**: when an http(s) sitemap URL fails to fetch or parse, it is treated as failed. It never falls back to `fs.readFileSync`. Only local paths and `file://` sitemaps are read from disk.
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
| `OOBEE_VERBOSE` | Enable verbose console logging |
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
| `OOBEE_CAPTURE_MAX_SCREENSHOT_PIXELS` | Max full-page screenshot area per viewport. The page is measured in a CDP isolated world, not with `page.evaluate`, so page scripts cannot fake the size (01a253d6-asgard-0002); the same applies to the DOM and computed-styles caps. The screenshot is clipped to the measured size. Page capture therefore needs Chromium. Default 500,000,000. |
| `GOOGLE_SAFE_BROWSING` | `1` = enable Google Safe Browsing (requires Chrome, not Chromium) |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | Proxy configuration |
| `NO_PROXY` / `INCLUDE_PROXY` | Proxy bypass/include lists |
| `CF_WORKER_PROXY` | URL of a Cloudflare Worker acting as a SOCKS-over-WebSocket relay. When set, `proxyService.getProxyInfo()` starts a local authenticated tunnel (HTTP front, SOCKS5 behind) that relays through the Worker. |
| `CF_WORKER_PROXY_AUTH_TOKEN` | Bearer token sent to the Worker for authentication and for its `?bypass-ips=1` endpoint (the Worker returns IP ranges that must be direct-forwarded, bypassing the tunnel). |
| `CF_WORKER_PROXY_FORCE_TUNNEL_HOSTS` | Client-side glob allowlist (comma/semicolon separated, `*` wildcards). Matched hostnames skip the bypass-IP / DoH resolution branch and are always sent to the Worker as `{hostname, port}`, preserving the Worker's hostname-based routing (e.g. its `INCLUDE_PROXY_FOR_UPSTREAM` allowlist). |
| `FAMILY_DNS` | `1`/`true` enables Family DoH pre-resolution inside the SOCKS5 layer; a blank value counts as unset. Three providers are tried in order, failing over only on no-answer — `family.cloudflare-dns.com` (1.1.1.3), then `freedns.controld.com/family`, then `family.adguard-dns.com`. Queries use RFC 8484 wireformat (`application/dns-message`), the only protocol all three share; ControlD has no JSON API. AdGuard needs a per-provider block-address list because it answers adult-content blocks with its own block-page IP instead of `0.0.0.0`. Composes with `CF_WORKER_PROXY` (Worker + Family DoH) or runs standalone (local SOCKS5 only). Blocked hostnames return SOCKS reply `0x02`. |
| `CF_FAMILY_DNS` | **Deprecated alias for `FAMILY_DNS`**, kept for backwards compatibility. Enables the same three-provider failover. Ignored when `FAMILY_DNS` is set (so `FAMILY_DNS=0` overrides a legacy `CF_FAMILY_DNS=1`). Logs a one-time deprecation notice. |

**SOCKS-to-Worker backpressure (01a23c4f-asgard-0005)**: `handleSocks5` in `src/cfProxyWorker.ts` limits buffering in both directions. Client to Worker: `sendToWorker()` counts bytes not yet flushed by `ws.send` callbacks, pauses the client socket above 4 MB (`WS_UNSENT_HIGH_BYTES`) and resumes it at 1 MB (`WS_UNSENT_LOW_BYTES`). Worker to client: when `clientSocket.write()` returns false, `ws.pause()` is called and a single `drain` listener resumes it. When the client closes while the WebSocket is paused, it is `terminate()`d, because `close()` would wait for a close frame the paused socket never reads.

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
- On Windows, `/data/...` and `/opt/...` resolve to `C:\data` and `C:\opt`, which any local user can create and whose owner/mode cannot be verified, so `findPrePopulatedSource()` skips those two zip candidates there (01a25a5c-asgard-0006). `SB_PREPOPULATED_ZIP` and `~/.oobee` still work.
- `readVerifiedPrePopulatedZip()` (exported for tests) opens with `O_NOFOLLOW` (a symlink is refused), rejects `nlink > 1` (a hard link could substitute another trusted-owner file), and calls `hasTrustedAncestors(realpath)` like directory sources, so a zip in a group/world-writable directory is refused (01a26056-asgard-0004). Setting `SB_PREPOPULATED_SHA256` is still recommended for `/data` and `/opt`; it was not made mandatory.
- Directory sources (`SB_PREPOPULATED_DIR`, local Chrome profiles, `/data/chrome-profile/Safe Browsing`) are snapshotted by `snapshotTrustedDirectory()` (01a23ead-asgard-0010). Every ancestor must be owned by the current user or root and not group/world-writable unless sticky. Each file is opened once with `O_NOFOLLOW` and checked with `fstat`, and the directory's dev/ino must not change. Only the private staging copy is used afterwards. A group-writable mount (e.g. a k8s `fsGroup` volume) is rejected and warmup falls back to Chrome.
- The zip is opened with `O_NONBLOCK` (01a25036-asgard-0005), so a FIFO planted at the path cannot block startup; `fstat` then rejects anything that is not a regular file. Symlinks are still followed (for example, a k8s-mounted zip).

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

**GHCR publishing (01a23c4f-asgard-0001)**: the publish job in `.github/workflows/docker-push-ghcr.yml` runs in the `ghcr-publish` environment, so repository admins must configure required reviewers on that environment. For manual runs, `release_tag` is validated (passed via `env`, never interpolated into the shell) and the job checks out `refs/tags/<release_tag>`, so the image is built from the tagged commit, not from the branch that dispatched the run. `test_push` runs still build the chosen branch, also behind the environment.

**macOS image signing (01a24e77-asgard-0001)**: in `.github/workflows/image.yml`, `mac-build-oobee` runs the npm install with no environment or secrets and uploads the workspace as an artifact. `mac-sign-oobee` (the `macos` environment) unpacks it on a fresh runner and only signs, zips and releases. Never add npm/node steps or third-party actions that execute repository code to the signing job.

**Windows release (01a25036-asgard-0001)**: the workflow token defaults to `contents: read`. `windows-install-oobee` builds with read-only permissions and uploads `oobee-portable-windows`; `windows-release-oobee` (tags only, `contents: write`) downloads that artifact and only publishes it. No job may both run npm/node and hold `contents: write`.

**Version bump (01a25ed7-asgard-0001)**: in `.github/workflows/bump-package-version.yml`, `build-bump` runs `npm ci` (third-party lifecycle scripts) and uploads the bumped files, so the artifact and the `new_version` output are untrusted in `bump-version`, the job that holds `contents: write`. That job checks out with `persist-credentials: false`, downloads the artifact to `$RUNNER_TEMP/bumped` (never into the checkout, where it could add `.git/config` with `core.fsmonitor`), and the "Copy only expected files" step refuses anything but the four expected regular files (no directories, no symlinks), refuses a `new_version` that is not a semver, and requires `package.json` and `package-lock.json` to equal the checkout's apart from the version fields. The token is given only to "Push branch" (a one-command `http.extraheader`, masked) and "Create pull request" (`GH_TOKEN`); there is no `gh auth login` step. `tests/asgard01a25ed7.test.mjs` extracts that step from the YAML and runs it against fixtures. If a bump ever needs another changed file, add it to the expected list and the comparison on purpose.

**Sentry SDK SRI (01a25fba-asgard-0002)**: `generateOobeeClientScanner.ts` no longer hashes whatever the CDN serves into the pin (that pinned a tampered bundle). The pin comes from `OOBEE_SENTRY_SDK_SRI` (the operator's own value, used as-is) or the reviewed `KNOWN_SENTRY_SDK_SRI` table keyed by `@sentry/node` version; the CDN is only a cross-check, and a mismatch or a version with no pin fails the build with nothing written. The npm `@sentry/browser` package ships no `bundle.min.js`, so there is no local file to hash. **When `@sentry/node` is upgraded, add a table entry** and take the hash from a bundle you verified another way; the current `10.58.0` entry was taken from the CDN on 2026-12-10 and not checked against a second source.

## Common Pitfalls

1. **Bot-blocking in headless mode** — Any new browser context that fetches remote content in headless mode must pass `userAgent: process.env.OOBEE_USER_AGENT`. Without this, sites with WAFs block the request.

2. **`maxRequestsPerCrawl` semantics** — This counts *successfully scanned* pages, not total requests. The sitemap enqueues all discovered URLs; the crawler stops when enough succeed. Errored pages do not consume the budget.
   - **PDFs reserve a budget slot (01a23c4f-asgard-0004)**: the PDF branches of `crawlDomain` and `crawlSitemap` call `rateController.claimSlot()` before `handlePdfDownload()` and skip the PDF when no slot is left. `handlePdfDownload(..., budget)` calls `budget.onScanned()` after a PDF is pushed to `scanned` (the crawler aborts if `isLimitReached()`), and otherwise calls `budget.onNotScanned()`, which runs `rateController.releaseSlot()`. Refused, errored and non-PDF responses therefore give their slot back.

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
    - `splitAuthHeaders()` matches `Authorization` case-insensitively. With an https entry URL, `site` scope (`makeHeaderScopeMatcher`) never matches `http:` requests, so operator headers are not sent in cleartext. `checkUrlConnectivityWithBrowser()` and the sitemap `getDataUsingPlaywright()` also keep non-`Accept` operator headers off the context and attach them with `addScopedHeaderRoute()` unless `OOBEE_UNSCOPED_OPERATOR_HEADERS` is set.
    - Basic `httpCredentials` are only created when the entry is an http(s) URL, and are bound to its origin (01a25036-asgard-0002). A local sitemap file binds them to the first http(s) URL among the user URL, sitemap URL and listed pages. With no http(s) URL at all, no credentials are attached.
    - `hasCredentialHeaders()` treats every `-m` header as a credential except `Accept`, `Accept-Language`, `Accept-Encoding` and `User-Agent` (01a25036-asgard-0006/0007). Vendor keys such as `Ocp-Apim-Subscription-Key` therefore keep TLS validation on and block cross-site entry redirects.
    - When credentials (Authorization, cookies, API-key-like headers) are configured and the entry URL redirects to a different site (or origin with `OOBEE_SCOPE_HEADERS_TO_ORIGIN`), `cli.ts` refuses the scan with `systemError`. Same-site redirects (apex→www, http→https) still work.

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

15. **The custom-flow overlay runs in a CDP isolated world** — `createOverlayWorld()` (`src/crawlers/custom/overlayWorld.ts`) opens a CDP session per tab, adds one raw binding scoped to the `oobee-overlay` world (`Runtime.addBinding` with `executionContextName`), and runs `addOverlayMenu()` and `oobeeShowFinalising` through `Runtime.evaluate` in that world. `handleOnScanClick`, `handleOnStopClick` and `updateMenuPos` exist only on the isolated world's `window` as bridge functions. Page scripts share the DOM but cannot see or call them, and main-world hooks such as `String`, `JSON.stringify` or `Element.prototype.attachShadow` never see overlay data. The overlay's shadow root is `closed` and created in that world (01a25427-asgard-0010), so `#oobeeShadowHost.shadowRoot` is `null` to page scripts and they cannot read the scanned-page list. Overlay code reaches the root through its own closure only, and Playwright locators cannot pierce it; use CDP `DOM.getDocument({ pierce: true })` in tests. Do not move overlay code back to `page.evaluate` or `page.exposeBinding`. Overlay listeners still act only on `event.isTrusted`. The stop modal is in the overlay closure: the overlay calls `handleOnStopClick()`; Node returns `'confirm'` when pages were scanned, and the overlay then shows the modal and calls `handleOnStopClick({confirmed, label})`. The isolated context dies on every navigation and is re-created on the next evaluate. Only light-DOM reads such as the `#oobeeShadowHost` presence check can stay in the main world. Never pass `urlsCrawled` or other scan data to `page.evaluate`: a page script can capture the arguments of a main-world evaluate. Without CDP (WebKit) no overlay is shown. Trusted Types pages still block the overlay's `innerHTML`, in either world. Tests must use real Playwright input (`locator.click()`, `keyboard.press`), not `element.click()` inside `page.evaluate`; see `tests/asgard01a23bae.test.mjs`.

16. **Page-initiated navigations go through the egress policy too** — `addUrlGuardScript(..., { refuseNavigation })` aborts http(s) navigation requests the callback refuses (`route.abort('blockedbyclient')`). crawlDomain passes it, and crawlSitemap installs an equivalent context route in a preNavigation hook. Both re-check `page.url()` before `capturePageData` and again after the post-scan wait (`refuseMovedPage`). These post-load checks and redirect-hop checks must use a fresh `classifyUrlHost()` lookup, not the per-request `makeHostKindCache`, or a DNS rebind after the first lookup goes unnoticed. Installing a context route disables Playwright's HTTP cache for that context. Sub-resource requests go through `createSubresourceGuard()` (per-origin verdict, cached for 1s), both in `addUrlGuardScript` and in crawlSitemap's context route (01a23ead-asgard-0008).

18. **Browsers connect through the guarded egress proxy (01a23ead-asgard-0004/0005)** — crawlDomain, crawlSitemap and the Playwright robots.txt/sitemap fetches in `common.ts` launch with `withEgressProxy(getPlaywrightLaunchOptions(browser), entryIsInternal)` (`src/crawlers/guards/egressProxy.ts`). That is a loopback proxy-chain server that refuses IP-literal targets by policy and resolves hostnames through the same guarded `dnsLookup` the PDF fetch uses, so redirect hops, workers and out-of-process frames are pinned to checked addresses. The robots.txt/sitemap fetches and the `findSitemap()` probe in `crawlIntelligentSitemap.ts` (01a24e77-asgard-0004) also run with `javaScriptEnabled: false`; the probe also uses the egress proxy and `addUrlGuardScript`.
    - **The route guard is a pre-filter, not the DNS-rebinding defence (01a26360-asgard-0001).** `addUrlGuardScript` resolves a name in Node, and Chromium resolves it again when it connects. What stops rebinding is the egress proxy, which resolves once through the guarded `dnsLookup` and connects with that lookup. That only holds if every browser that runs the guard is launched through `withEgressProxy`. `tests/asgard01a26360.test.mjs` fails if a file calls `addUrlGuardScript` without `withEgressProxy`, or if a plain `getPlaywrightLaunchOptions` launch runs the guard. The two documented exceptions are oobee's own CF/Family tunnel (`isLocalTunnelProxy`, which refuses internal targets itself) and launches that never run the guard (the UA bootstrap and the report-to-PDF render). Those source-level checks are not a runtime proof.
    - **Connectivity check and custom flow (01a25036-asgard-0003/0004).** `checkUrlConnectivityWithBrowser()` and `runCustom` also launch through `withEgressProxy`. The connectivity check also installs `addUrlGuardScript` (after the credential routes, before the hop-abort route). `addUrlGuardScript` also guards WebSockets via `context.routeWebSocket`, using the sub-resource policy.
    - **Manual operator proxies are chained behind it (01a2555f-asgard-0001).** A manual proxy from `launchOptions.proxy` (including `HTTP_PROXY`) becomes the egress proxy's `upstreamProxyUrl`, and Chromium only sees the loopback egress proxy. Before forwarding, the egress proxy refuses IP-literal targets by policy and resolves hostnames locally with `createUpstreamResolver()`. A hostname is refused if any answer is refused. Otherwise `pinTarget()` rewrites `request.url` so the upstream CONNECT/GET goes to the checked IP, while the Host header and TLS SNI keep the name (01a25a10-asgard-0002). Do not forward the name instead: the operator proxy would resolve it again, which allows rebinding and split-horizon answers. Answers are cached for 30s. A name that does not resolve locally gets 404 `ERR_NAME_NOT_RESOLVED`, unless `OOBEE_ALLOW_UNRESOLVED_UPSTREAM_NAMES=1` forwards it by name; that proxy must then refuse internal targets itself. Operator proxies that filter by domain or refuse raw-IP CONNECT will reject pinned targets. Do not add a lookup timeout that fails open: a slow authoritative DNS server could then skip the check. Hosts on the proxy's bypass list connect directly through the guarded `dnsLookup`. `createBypassMatcher()` follows Chromium's `--proxy-bypass-list` syntax. Credentials go to the upstream as proactive Basic auth, so NTLM/Kerberos operator proxies are not supported here. One case is left unchanged: oobee's own tunnel (`isLocalTunnelProxy()`, which already refuses internal targets per host). `INCLUDE_PROXY` is applied here too: `proxyInfoToResolution()` puts the list on `ProxySettings.include`, and the egress proxy sends every host that does not match it direct, through the guarded `dnsLookup`, instead of through the operator proxy. System proxy auto-config and auto-detect settings are not read; only `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and the manual system settings are.
    - **Local-file scans confine file:// sub-resources (01a26056-asgard-0003).** With a `file://` entry, a `file:` sub-resource (script, image, stylesheet, media) is allowed only inside the entry file's own directory tree, and a path with an encoded separator or dot (`%2e`, `%2f`, `%5c`) is refused. Without a `file://` entry no `file:` sub-resource is allowed. Sibling directories and the parent are blocked, so a local page that loads assets from outside its folder will lose them.
    - **Every crawler must use `addUrlGuardScript`, not its own `ctx.route` (01a25b21-asgard-0002).** `crawlSitemap` had a hand-rolled route that only saw the first URL of a request and lacked the shared policy. Use the shared guard so every crawler gets the same navigation, sub-resource, WebSocket and `file://` rules.
    - **Credentialed operator proxies get per-process credentials (01a25a10-asgard-0003).** When the upstream has a username, the egress server gets random Basic credentials. `withEgressProxy()` returns them in `proxy` (`{ server, username, password }`) for Playwright to answer the 407. Without them, another local user or process could borrow the operator credentials chained behind the listener. Do not challenge every egress server. Chromium never answers a proxy 407 for an image, so on a page whose document came from `route.fetch` (operator-header scans), images that load before any other browser request would fail. Against a credentialed operator proxy this was already true before it was chained. Code that talks to the egress proxy directly (tests included) must use `getEgressProxy()` and send `Proxy-Authorization` when it returns credentials.
    - **Proxy error pages are network errors.** For a plain `http://` target, proxy-chain answers a failed connection with its own HTTP response (404 for ENOTFOUND, 594 for ECONNREFUSED, ...) instead of Chrome raising a `net::` error. The egress proxy tags those responses with `x-oobee-egress-error: ERR_...`. Any caller that classifies the entry response must check `egressProxyNetError(response)` and treat a hit as that `net::` error. Otherwise a dead host reads as "server responded 594", and the headed custom flow stays open on a "Connection Refused" page.

19. **Operator Authorization is attached per request, entry origin only (01a23ead-asgard-0001/0002)** — never put it on `request.headers` in a preNavigationHook: Crawlee applies those with `page.setExtraHTTPHeaders`, which sends it to every sub-resource. crawlDomain and crawlSitemap install `addAuthRouteHandler` per context.
    - **Credential routes fetch and fulfill (01a24e77-asgard-0002).** Chromium re-sends `route.fallback({ headers })` overrides on every redirect hop, so `addAuthRouteHandler` and `addScopedHeaderRoute` share one route per context. That route calls `route.fetch({ maxRedirects: 0 })` and then `route.fulfill()`, and the browser follows any 3xx without the headers. Never attach credentials with `route.fallback/continue({ headers })`.
    - **Register credential routes before the URL guard.** A fulfilled request skips the other route handlers, and Playwright runs the newest route first, so `addUrlGuardScript` (or any egress route) must be registered after the credential routes.
    - **A failed credentialed fetch is aborted, not resent.** Resending it without credentials could repeat a POST.
    - **Fulfilled documents need the Local Network Access grant.** Chromium treats a fulfilled document as public address space, so the route grants `local-network-access` to fulfilled document origins that resolve internal. Without the grant, intranet pages could not load assets from other intranet hosts.
    - **Only requests in-scope documents start get credentials (01a2555f-asgard-0003).** `requestInitiators()` lists the documents that could have started a request. For a sub-resource, that is the frame's document. For a sub-frame navigation, it is the frame and its embedder. The `Origin` header is added when present. A contributor applies only if every initiator is in its scope. srcdoc and about:blank frames count as their nearest http(s) ancestor. Requests from workers (`request.frame()` throws) and requests with `Origin: null` get no credentials. Top-level navigations are the crawler's own and are scoped by the target URL only. Top-level navigations are attributed too (01a25de4-asgard-0003): a main-frame navigation from an already loaded http(s) page is attributed to that page, so `location =`, `form.submit()` and `<meta refresh>` from an off-site page get no credentials. Only a navigation from a blank page (the crawler's own `page.goto` on a fresh page) is treated as crawler-initiated. A popup's first request throws in `request.frame()`, which already yields the never-in-scope initiator, so popups get none. Do not `goto` from a page that is still on an off-site landing page and expect credentials: open a fresh page per request, as Crawlee does. Routes cannot use `Sec-Fetch-*` (not present on the route request) or `Referer` (page-controlled) to tell the two apart. A top-level navigation is credited to every document of the page that may have started it (01a25fba-asgard-0005): all its frames, so a `target=_top` link inside a cross-origin iframe is out of scope, plus the `Origin` header when present. A popup is credited to every frame of its opener, and a popup whose own opener has an opener is never in scope. A blank top-level page with no live opener is credited as the crawler's own only if it is not a recorded popup and the request has no `Origin` header (01a263a3-asgard-0001): `Page.opener()` is also null when script closed the opener, so `trackPopups()` records every page that emitted `popup`, and every `context.on('page')` page whose `opener()` is set at creation. A popup of a popup whose middle page is closed therefore gets no credentials.
    - **Entry redirects (01a24e77-asgard-0003).** When Authorization is configured, `scanInit` refuses an entry redirect to any other origin, including a same-site one.

20. **The client scanner never touches the host page's `window.Sentry` (01a23ead-asgard-0006)** — `_oobeeLoadSentry` in `generateOobeeClientScanner.ts` loads the SRI-pinned SDK into a hidden same-origin iframe (`data-oobee-telemetry`), which has its own global and `__SENTRY__` carrier. The init, `setUser` and event payload are unchanged; keep them that way. The committed `oobee-client-scanner.js` and `.sha384` are generated artifacts: after changing the generator, regenerate them with `node dist/generateOobeeClientScanner.js` (01a25427-asgard-0006). `tests/asgard01a25427.test.mjs` checks that the shipped loader is the isolated one and that the SRI file matches.

17. **Node Sentry sends only the scan-completed event** — `sentryConfig` sets `defaultIntegrations: false` (only `nodeContextIntegration`), `tracesSampleRate: 0`, `serverName: 'oobee'`, drops all breadcrumbs, and `beforeSend` keeps only events whose message is `SCAN_COMPLETED_SENTRY_MESSAGE`. Any new Sentry event must use that message or it is dropped. The custom tags, `user`, `extra` and contexts built in `sentryTelemetry.ts` are unchanged. Re-check them against a local DSN server whenever this config changes.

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
- `zipResults` writes to an `O_EXCL|O_NOFOLLOW` temp file (`.<name>.zip.<hex>.tmp`) in the target directory and renames it into place, re-checking the target first. A leftover `.tmp` file means a zip failed mid-write.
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
- **Operator exclusions apply to every sitemap URL (01a25de4-asgard-0004)**: `crawlSitemap` uses `isExcludedByOperator()` (same matching as `crawlDomain`'s `isBlacklisted`: the pattern is tested against the hostname and the full URL) on the sitemap list before the `RequestList` is built, on the loaded and requested URL in the handler, and in the intelligent-scan `enqueueLinks` transform. It used to apply only to redirected pages. Excluded URLs are recorded with `recordUserExcluded(..., 0)`.
- In custom flow, the entry URL should remain the user-provided URL, not the final redirected URL.

- **Connectivity-check redirects must not pivot inward (asgard-0001)**: `checkUrlConnectivityWithBrowser()` follows server/JS/meta redirects and its `res.url` becomes the crawl seed in `cli.ts`. Both places call `isRefusedRedirectTarget(entryUrl, finalUrl)` (and the connectivity check also calls `isRefusedServerAddrForEntry()` on `response.serverAddr()`), so a public entry URL that redirects to loopback/private/metadata addresses is refused. Without this, an internal seed would flip `crawlDomain`'s `entryIsInternal` flag and turn off its egress guards. Internal entry URLs the operator chose deliberately still work.

- **Refused client-side hops are aborted before they are sent (01a23c4f-asgard-0003)**: `checkUrlConnectivityWithBrowser()` installs a context route that aborts (`blockedbyclient`) any http(s) navigation request other than the entry URL for which `isRefusedRedirectTarget(url, target)` is true, then returns `systemError` ("Connectivity check refused"). Without this, a meta refresh or `location` change would already have sent the internal GET by the time the post-settle checks ran. Server 3xx hops are not routed and are still caught by the post-settle checks.

- **Server-side PDF downloads use the same egress policy (asgard-0004)**: `handlePdfDownload()` fetches PDFs from Node, not the browser, so browser guards don't apply. `createPdfEgressGuards(entryIsInternal)` in `pdfScanFunc.ts` checks the URL (IP literals), every DNS answer (`dnsLookup`), every redirect hop (`followRedirect`), and the connected peer (`response.ip`). Metadata/link-local is always refused. Loopback/private addresses are refused unless the operator's entry URL is internal. Both crawlers must pass `entryIsInternal` to `handlePdfDownload()`. Refused PDFs are recorded in `userExcluded` as "Page Excluded".
  - `followRedirect` checks the Location both as Node's latin1 string and as got re-decodes it (`Buffer.from(location, 'binary').toString()`), because got follows the UTF-8 decoding: raw bytes for `²130706433` become `127.0.0.1` there (01a253d6-asgard-0001).
  - IPv6 addresses that carry an IPv4 address (v4-mapped, SIIT, v4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) are classified by that IPv4 address (`embeddedIpv4()` in `common.ts`). The local-use NAT64 prefix `64:ff9b:1::/48` is treated like ULA (01a253d6-asgard-0003).
- **The PDF ALPN probe uses the same lookup (01a23ead-asgard-0009)**: got-scraping opens its own `tls.connect()` to pick HTTP/1.1 vs h2 before each https request, bypassing `dnsLookup`. `createPdfEgressGuards()` returns `hooks` whose `init` hook sets `options.resolveProtocol` to a guarded probe; pass `hooks: egress.hooks` to `httpClient.stream()`. Do not pass `resolveProtocol` as a top-level option: got rejects it ("Unexpected option") and every PDF download fails.
  - **Redirect hops use it too (01a25a5c-asgard-0002)**: got rebuilds its options on each redirect without re-running `init` hooks, so `createPdfEgressGuards()` also installs `resolveProtocol` in a `beforeRedirect` hook. That hook runs before the beforeRequest hooks of the hop, which include the got-scraping ALPN probe.
  - **The static `Cookie` header is dropped on an https to http hop (01a25de4-asgard-0002)**: got only clears `cookie` when the hostname or port changes, not the scheme, so the same-host downgrade would send Secure cookies in cleartext. The `beforeRedirect` hook deletes the header on that hop (any header-name case) and the download continues, rather than refusing the PDF.

- **The scan duration bounds the PDF stage (01a2555f-asgard-0002)**: with `scanDuration > 0`, both crawlers pass `crawlStartTime + scanDuration * 1000` to `waitForPdfDownloads()` and `runPdfScan()`. When the deadline passes, downloads still in flight are aborted through a shared `AbortController` (`signal` on `httpClient.stream`), and their partial files are removed. veraPDF runs with a `spawnSync` timeout and `SIGKILL`. If the deadline has already passed, veraPDF is not started. A killed or skipped run writes an empty result, which `mapPdfScanResults` treats as "no PDF results". A deadline of `0` means unbounded. On Windows the `.bat` launcher may leave Java running after the kill.
- **One screenshot per PDF violation (01a25427-asgard-0005)**: `getPdfScreenshots()` keeps one screenshot per item, from the last page that produces one. It tries pages from the end and stops at the first PNG, after at most `MAX_PAGE_ATTEMPTS_PER_VIOLATION` (3) pages. It does not render every page the location spans. `item.page` stays the last page. PNG names come from an in-memory per-prefix counter, written with `flag: 'wx'` so earlier files are skipped, not overwritten.
- **The PDF structure tree is parsed once per file (01a25ace-asgard-0002)**: `transformRule` gets the tree from `loadStructureTree()`, which `pdfScanFunc` calls lazily once per PDF, and passes it to `getPageFromContext(context, path, tree)`. Do not call `getDocument` per check. Every `getDocument` loading task, including the one in `getPdfScreenshots`, is destroyed in a `finally`/after use, because pdf.js keeps parsed documents alive in the in-process worker until then.

### robots.txt Handling
- **Operator headers go only to the robots.txt request itself (01a23bf5-asgard-0007)**: `getRobotsTxtViaPlaywright` does not set context-wide `extraHTTPHeaders`. When scoped headers apply, a context route fetches the exact robots URL with `route.fetch({ headers, maxRedirects: 0 })` and fulfils it; the browser follows any 3xx itself without the headers. Do not switch to `route.continue({ headers })`: Playwright carries those overrides onto redirect hops. If `route.fetch` throws the request continues without the headers.
- **Computed-style capture serialises only the element (01a262bd-asgard-0002)**: `captureComputedStyles` builds `outerHtmlPrefix` from `el.cloneNode(false).outerHTML`, not `el.outerHTML`. The full `outerHTML` re-serialises every descendant for every ancestor, which is quadratic in nesting depth and cannot be interrupted by the `scanDuration` timer (it only sets a flag). The capture evaluate still has no time budget of its own; only `OOBEE_SAVE_COMPUTED_STYLES` scans run it.
- **PAC files and proxy auto-detect are not supported.** Chromium evaluates a PAC itself, so oobee cannot apply its egress policy to the connections the PAC chooses. `proxyService.ts` warns and ignores a detected PAC or auto-detect setting; only `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and the manual system proxy settings are read. `INCLUDE_PROXY` is applied by the egress proxy (`ProxySettings.include`): matching hosts go through the operator proxy, all others go direct through the guarded `dnsLookup`. Do not reintroduce `--proxy-pac-url`; it would need the pinned hop fetch, worker shim and service-worker block that were removed with it.
- **Rules are compiled once and bounded (01a25a10-asgard-0001)**: robots.txt is attacker-controlled, so `getUrlsFromRobotsTxt` stores `Minimatch` objects compiled with `nobrace`, `noext`, `nocomment` and `nonegate`. `isDisallowedInRobotsTxt` calls `rule.match(url)`. Do not go back to `minimatch(url, pattern)` per check: brace groups expand exponentially on every call. Brace and extglob syntax is therefore literal. Each origin keeps at most 2000 compiled patterns per list, and rules over 2048 characters are ignored with a warning.
- Bare paths like `/subscription/unsubscribe` must emit both the exact-path pattern AND a children glob (`/subscription/unsubscribe/**`). Query-string `?` must be escaped (minimatch treats `?` as a single-char wildcard).
- URLs found via popups, frame navigations, or interactive clicks go through `enqueueUniqueRequest` which bypasses `transformRequestFunction`. These must also be checked against robots.txt via `isDisallowedInRobotsTxt` before enqueue.

### Local File Sitemaps
- Browser regression coverage for sitemap scope and proxy redirects is in `tests/localSitemapRedirect.test.mjs`. It covers local XML/TXT sitemaps, remote sitemaps and sitemap indexes, website `same-domain` defaults, explicit `same-domain`/`same-hostname`/`all` choices, and www/non-www equivalence. All fixture responses are intercepted, and each case uses an isolated profile and output directory. Website coverage must verify that the original proxy URL survives the post-axe redirect check. The suite needs a browser, so it is not part of `npm run test:unit`. After building, run `node --use-system-ca --test tests/localSitemapRedirect.test.mjs` with Playwright Chromium installed, or set `OOBEE_REDIRECT_TEST_BROWSER=chrome` to use installed Chrome. Fixture redirects must use `location.replace()`, because Chromium does not follow a 3xx fulfilled by `route.fulfill()`. Optional live coverage runs when `OOBEE_REDIRECT_TEST_URLS` contains a JSON array of public proxy URLs that redirect to sibling hostnames in the same registrable domain.
- **Local paths need a local lister (01a23bf5-asgard-0006)**: `getLinksFromSitemap` tracks, per sitemap, whether it was fetched over http(s). A remote sitemap may not list `file://` or local-path pages or child sitemaps, even when it is itself a child of a local sitemap index. Only local sitemap files may list local paths. `isFilePath()` treats any `file:` spelling as local (`file:/x`, `file:x`, `FILE:`), and a remote sitemap's page entries must be http(s), otherwise `addToUrlList` drops them (01a25427-asgard-0009).
- When a local file path is used as `userUrl`, `isFollowStrategy` tries `new URL('/app/sitemaps/...')` which throws. Strategy checks must be skipped when `userUrl` is a file path. The `rule === 'all'` early-return should come before any URL parsing.
- **Local file scans use the egress policy (01a23c4f-asgard-0003)**: `crawlLocalFile` installs `addUrlGuardScript` with `fallbackUrl` set to the `file://` entry, `allowChromeErrors: true` and `refuseNavigation` set to `isRefusedRedirectTarget(entryFileUrl, target)`. A `file://` entry is not internal, so loopback, private and metadata targets are all refused. `allowChromeErrors` is required: an aborted meta refresh commits a `chrome-error://` page, and restoring the file entry would re-run the refresh in a loop. After `goto` and again after `runAxeScript`, a refused target (seen by the route or by `isRefusedNavigation`) records the entry in `userExcluded` (status 1) and discards the results. In `urlGuard.ts` the route lets the exact `file://` entry through, so the guard never blocks the page it protects.

### Page Lifecycle
- `document.title` must be captured at the START of `runAxeScript()`, before axe scanning or screenshot capture. Pages can close during these operations (timeout, navigation, crash). Never create a new page just to re-navigate for the title — this leaks pages.
- The URL guard script in custom flow must be defensive against pages that close unexpectedly. All page event handlers should handle closed contexts gracefully.

### URL Guard & Overlay Management in Custom Flow

`src/crawlers/guards/urlGuard.ts` — attached via `addUrlGuardScript()` in `runCustom.ts`:

- **`restoreToSafeUrl` must validate the safe URL before calling `page.goto()`**. If the entry URL is `file://` (e.g. `-u '/path/to/report.html'`), `fallbackUrl` is also `file://`. Redirecting to it fires another `framenavigated` for `file://`, which re-triggers `restoreToSafeUrl` → infinite reload loop. Always check `ALLOWED_PROTOCOLS.has(safeObj.protocol)` before navigating; if the fallback is not http/https, return without redirecting.

- **`about:` protocol must be skipped in `framenavigated`**. Chromium fires `framenavigated` for `about:blank` as a transient intermediate state during every `page.goto()` call. Intercepting it and calling `restoreToSafeUrl` → `page.goto(safeUrl)` → `about:blank` → `restoreToSafeUrl` → … creates a second infinite loop. Always `return` early when `urlObj.protocol === 'about:'`.

- **`reconcileOverlayMenu` must not remove the overlay on macOS/Windows**. On `darwin`/`win32` the custom flow runs headful. When `isOverlayAllowed` returns `false` (e.g. transient `file://` or `about:blank` URL), do **not** call `removeOverlayMenu` — the URL guard will redirect back to the safe URL momentarily. Instead, fall through to the `hasOverlay` / `addOverlayMenu` block so the overlay is (re-)injected regardless of the current URL protocol. On Linux/Docker (headless) the removal behaviour is unchanged.

- **Loaded frames are re-checked (01a23bf5-asgard-0003)**: the route handler only sees the first request of a navigation, not redirect hops, so `framenavigated` also calls `refuseNavigation(url)` on every http(s) frame URL (errors count as refused). A refused main frame is restored to the last allowed URL; if that restore lands on a refused host again, it goes to `about:blank` instead, so a self-redirecting entry cannot loop. A refused subframe has its `<iframe>` src set to `about:blank`.
- **Custom flow passes `refuseNavigation` (01a23bf5-asgard-0005)**: `runCustom.ts` refuses navigations by `isRefusedHostKind(classifyUrlHost(target), entryIsInternal)`. `entryIsInternal` is true for internal/loopback, `file://` and drive-path entries, and is always false with `OOBEE_SSRF_PROTECTION=1`. Metadata/link-local is always refused.
- **Sub-resources go through the egress policy too (01a23cb2-asgard-0001)**: the route handler also calls `refuseNavigation(url, { subresource: true })` for non-navigation http(s) requests (fetch, XHR, images, scripts, CSS) and aborts refused ones with `blockedbyclient`. Verdicts are shared per origin until 1 s after the lookup settles, so a page with many assets costs about one lookup per host; keep this window short, because a longer one lets a host rebind inward unnoticed. Callers that act on a refusal must ignore `subresource` calls: `crawlLocalFile` only marks the page excluded for navigations, because a blocked asset does not move the page. WebSockets are not routed by Playwright and are not covered, and the lookup still runs separately from Chromium's own DNS (see the 01a23bae-asgard-0003 residual risk).
- **Screenshot reopen (01a23bf5-asgard-0002)**: `npmIndex.ts` installs the URL guard on the cloned-profile context checks the page both after `goto` (before replaying clicks, so clicks never run on a refused page) and after the clicks, skipping screenshots if the page left the entry site or landed on a refused host (`isRefusedNavigation`).

### scanCustomFlow Entry URL Validation (asgard-0002)
- `assertSafeCustomFlowUrl()` in `src/crawlers/scanCustomFlow.ts` always enforces a scheme allowlist of `http:`, `https:` and `file:`. `data:`, `javascript:`, `blob:`, `ftp:`, `chrome:`, `view-source:` and similar schemes are refused regardless of env vars.
- `file:` URLs must be local (empty host or `localhost`). `file://otherhost/share` is a UNC/SMB path on Windows and is always refused.
- Link-local and cloud-metadata addresses are always refused.
- Internal hosts, localhost and local `file://` remain allowed by default for operator workflows. **Library consumers that forward untrusted URLs to `scanCustomFlow` must set `OOBEE_SSRF_PROTECTION=1`**, which restricts targets to public `http(s)` only.
- **The entry is internal only when EVERY address is (01a25fba-asgard-0001)**: `isEntryInternal()` decides `entryIsInternal` for all crawlers, the connectivity check, the robots fetch and `npmIndex`. `isInternalOrLoopbackUrl()` answers "any internal record means internal", the right bias for refusing a target but the wrong one for unlocking egress, because the site owner controls the entry's DNS and could add a private record to a public site. `isEntryInternal` needs all records internal, treats IP literals and `localhost` as the operator's own statement, and pins the verdict per hostname for the process. Keep `isInternalOrLoopbackUrl` for targets, never for the entry. A split-horizon intranet name that returns a public record next to its private ones is now treated as public; set `OOBEE_ALLOW_INTERNAL_TARGETS=1` for that case. A redirect-adopted seed inherits the OPERATOR entry's verdict (01a26056-asgard-0002): `cli.ts` calls `pinRedirectTargetVerdict(entryUrl, res.url)` before `data.entryUrl = res.url`, so the redirect target's hostname is pinned to the original verdict and a fresh DNS answer cannot flip a public scan to internal. Any new place that adopts a redirect target as the seed must do the same. `pinRedirectTargetVerdict` never escalates (01a26089-asgard-0002): a public entry pins its target public, but an internal entry's verdict is NOT copied onto the target; the target is classified on its own DNS answer (every address must be internal). Copying `internal` onto a public host reached from an internal entry would unlock loopback/RFC1918 egress for that site.
- **Azure WireServer `168.63.129.16` is a metadata address (01a25fba-asgard-0003)**: it is in `ALWAYS_BLOCKED_ADDR_RANGES` and `METADATA_ADDR_RANGES`, so no setting unlocks it.
- **A failed session closes its browser (01a23cb2-asgard-0002)**: when anything after launch throws (for example `page.goto` hits a network error or a URL-guard abort), `runCustom` awaits `context.close()` before rethrowing or calling `cleanUpAndExit`. `scanCustomFlow` releases `customFlowSessionActive` and removes the results directory only after that, so no orphaned headed window keeps writing to a deleted session. `onReady` (and the `stop` handle) is still only called after a successful `goto`.

### Proxy & Network
- Proxy detection must handle `ALL_PROXY` on Windows. The proxy resolution logic should be tested on all platforms.

#### Cloudflare Worker SOCKS tunnel (`src/cfProxyWorker.ts`)
When `CF_WORKER_PROXY` is set, `proxyService.getProxyInfo()` starts a local SOCKS5 listener that tunnels traffic through the Worker over WebSocket. Key behaviours:

- **Payload shape**: the SOCKS5 CONNECT is forwarded as JSON `{hostname, port}`. The example Worker (`examples/cf-worker-proxy.example.js`) closes the socket unless `isValidTargetHostname()` accepts the hostname (DNS-name characters or an IPv6 literal), because the upstream-proxy path writes it into a raw `CONNECT` line (01a25427-asgard-0007). The Worker performs its own resolution (and may route via an upstream proxy based on its server-side allowlist). Do not substitute the resolved IP for the hostname — the Worker's hostname-based routing depends on receiving the original name.
- **Bypass IP list**: the Worker exposes `?bypass-ips=1` which returns IP CIDR ranges that must be direct-forwarded (i.e. not sent through the Worker). `handleSocks5()` resolves the target hostname, checks the result against the bypass ranges, and if matched calls `directForward()` instead of opening a Worker WebSocket. This is the fast path for hosts the Worker itself would just proxy back to the origin.
- `cfProxyWorker.ts` `isInternalIp` (exported for tests) refuses `64:ff9b:1::/48` (RFC 8215 local-use NAT64, where the embedded IPv4 position is deployment-specific, so the whole prefix is refused) and `fec0::/10` (deprecated site-local) in `INTERNAL_IP_RANGES` (01a25e62-asgard-0001). `constants/common.ts` already handled the local-use prefix through `isLocalNat64`; keep the two lists in step when adding a special-purpose range.
- **Force-tunnel allowlist (`CF_WORKER_PROXY_FORCE_TUNNEL_HOSTS`)**: some target hostnames are also present in the Worker's server-side "route via upstream proxy" list. For those, the client must skip the bypass-IP check and send the connection through the Worker unconditionally, so the Worker can apply its upstream-proxy routing. The env var is a comma/semicolon-separated glob list (`*` wildcards). `shouldForceTunnel(hostname)` gates the bypass check in `handleSocks5()`. Log line for a match: `[cfProxyWorker] Force-tunnel match for <host> — sending to Worker`.
- **Family DoH (`FAMILY_DNS`)**: enables Family DoH pre-resolution inside the SOCKS5 layer. This runs regardless of Chromium's own DoH state (Chromium disables its DoH client whenever a proxy is configured, so filtering must live in the SOCKS layer). Composes with the Worker path (Worker tunnel + pre-resolution) or runs standalone (`startFamilyDnsLocalProxy()` — local SOCKS5, no Worker, no WebSocket). Blocked hostnames (Family DoH answers `0.0.0.0`/`::`) get SOCKS reply `0x02`.
  - **Provider failover**: `FAMILY_DOH_PROVIDERS` is tried in order — Cloudflare Families, then ControlD Family, then AdGuard Family. Failover triggers *only* when a provider does not answer (unreachable, timeout, non-2xx, empty/oversized/malformed body), which `queryDoh()` reports as `{ answered: false }`. Anything the resolver actually answered stops the walk: a blocked sentinel is a *successful* filtered answer (so a later provider's differing blocklist can never weaken an earlier verdict), and NXDOMAIN / no-address is authoritative (another provider cannot make a nonexistent name exist), so it fails closed. Each query has a 5s timeout — without one an unresponsive resolver would hang instead of failing over. A dead endpoint skips its own AAAA query, bounding a full three-provider blackout to ~15s rather than ~30s.
  - **Per-provider block addresses**: most providers null-route to `0.0.0.0`/`::`, but AdGuard answers *adult-content* blocks with the IP of its own block page (`94.140.14.35`) and only uses `0.0.0.0` for ad/tracker blocks. `FamilyDohProvider.blockedAddresses` lists those, and `resolveViaFamilyDoH()` normalises a match back to `FAMILY_BLOCKED_V4` so every caller keeps comparing against the two canonical sentinels. Without this the filter fails *open* — the scan would load AdGuard's block page as if it were the real site.
  - **Negative caching**: `dohCache` holds answers for 60s, but a hostname where *no* provider answered is cached for only 5s (`DOH_UNREACHABLE_CACHE_TTL_MS`) so a transient blip does not pin it to failure for a full minute, while still absorbing the connection burst Chromium opens for one page.
  - **Wireformat, not JSON**: queries are RFC 8484 (`application/dns-message`) because ControlD serves no JSON API. `encodeDnsQuery()` validates the hostname before encoding (it arrives from an untrusted SOCKS5 request) and `decodeDnsAnswer()` bounds-checks every read. `formatIpv6()` applies RFC 5952 zero-run compression so an all-zero blocked answer canonicalises to `::` rather than `0:0:0:0:0:0:0:0` — the sentinel comparison is string-based.
- **Local listener binding (`listenLocalProxy()`)**: both `startCfProxyWorker()` and `startFamilyDnsLocalProxy()` return a handle whose `server`/`port` are getters reflecting the port that actually bound (`ready` resolves once bound). `getProxyInfo()` reads `http` lazily so `getPlaywrightLaunchOptions()` picks up an EADDRINUSE fallback port. If the pre-bind address was already read and the bind then moved, or no port binds, the process exits rather than leaving Chromium pointed at another process's port. Do not copy `server` into a plain object at module load.
- **Tunnel authentication (01a25427-asgard-0004)**: Chromium cannot do SOCKS5 username/password, so `startLocalTunnel()` puts a proxy-chain HTTP proxy on the advertised port (`server` is `http://127.0.0.1:<port>`) that demands per-process random Basic credentials (`username`/`password` on the handle; anything else gets 407). Playwright supplies them via `launchOptions.proxy`. Authenticated requests are chained as `socks5h://` to the SOCKS5 handler on a random loopback port (`socks` on the handle), which demands its own RFC 1929 credentials and answers NO-AUTH-only greetings with `0x05 0xFF`. `proxyInfoToResolution()` always returns the tunnel as a manual proxy (ProxyInfo `localTunnel`), even with `INCLUDE_PROXY`; both SOCKS handlers already apply `INCLUDE_PROXY` and Family DoH per host. Plain-HTTP failures come back as proxy-chain status pages tagged with `x-oobee-egress-error` (`src/crawlers/guards/proxyErrorResponses.ts`), so entry checks still see a net error. Tests that talk raw SOCKS must authenticate against `proxy.socks`.
- **Linux owner check**: as defence in depth, both listeners call `isForeignUserLoopbackClient(socket)` on Linux, which looks up the socket's uid in `/proc/net/tcp` using the real client and server addresses (`findLoopbackClientUid()`, `procNetTcpIpv4Hex()`; any `127.x` client, not just `127.0.0.1`). It fails closed: missing address info, no matching row, a non-IPv4 peer or a read error all count as foreign and the socket is destroyed. macOS/Windows rely on the credentials alone.
- **Shared helpers**: `readSocks5Request()` parses the SOCKS5 greeting, RFC 1929 auth and CONNECT; `directForward()` is the reusable direct-TCP forwarder used by both the bypass-IP path and the standalone Family DoH local proxy.

### Strategy & Filtering in Sitemap Crawls
- The `-s` (strategy) flag must be passed through to `crawlSitemap` and `getLinksFromSitemap`. All CLI scan types default to `'same-domain'`. Remote sitemap scans may use `-s ignore`, which maps to `EnqueueStrategy.All`.
- **Sitemap discovery scope**: `getLinksFromSitemap` keeps every listed URL and descends into every child sitemap, whatever the strategy. There are two exceptions. First, a remote sitemap with `-s same-hostname` filters the entry sitemap, child sitemaps and listed URLs against the entry URL; `isSameHostname` treats www and non-www as the same host. Second, intelligent scans always filter, because their sitemaps are auto-discovered from the target site. All of these go through the `isInSitemapScope` helper. Never compare a candidate against a local file path `userUrl`: `isFollowStrategy` returns false for file paths, so every child of a local sitemap index gets dropped. The strategy still governs where each listed URL may redirect, and the internal/loopback and file:// guards apply regardless of strategy.
- `scanDuration=0` means unlimited. Code that calculates `remainingDuration` must treat 0 as "no limit", not as "0 seconds remaining".
- **scanDuration is enforced by a timer in crawlDomain (01a25a5c-asgard-0004)**: the per-request check in `requestHandler` only runs after a successful navigation, so hanging or failing URLs could outlive `scanDuration` / `OOBEE_MAX_SCAN_MINUTES`. `crawlDomain` now sets a `deadlineTimer` around `crawler.run()` that aborts the autoscaled pool, and `failedRequestHandler` also checks the elapsed time. Clear the timer in the `finally` block. The click-discovery passes run `crawler.run()` again after that timer is cleared, so each pass starts its own `clickPassDeadlineTimer`, `__clickpass__` requests check the duration before `enqueueProcess` (they return before the main check), and the pass loop breaks when `durationExceeded` is set (01a25b21-asgard-0003).
- **`oobeeAiHtmlETL` attribute regex must stay linear (01a25a5c-asgard-0005)**: `htmlAttributeRegex` in `oobeeAi.ts` starts a match only after whitespace (`(?<=\s)`). Without it, a long `[a-z-]` run with no `=` backtracks in O(n²) on page HTML.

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
- **`screenshotPath` from axe results is allowlisted (01a25ace-asgard-0004)**: axe runs in the page realm, so `filterAxeResults` keeps `screenshotPath` only when it matches `elemScreenshots/html/<64 hex>.jpeg`, the name `getScreenshotPath()` generates. Anything else becomes `undefined`. PDF screenshot paths are set later by `getPdfScreenshots()` in Node and are unaffected.
- **Sentry snippets are rebuilt from allowlists (01a23bf5-asgard-0008)**: `redactSnippetForTelemetry` keeps only tag names in axe's `htmlElms` plus common SVG names, and attribute names in axe's `ariaAttrs` plus a fixed HTML list. Unknown tags (including custom elements) become `<redacted>`, unknown attributes are dropped, `data-*` names become `data-*`, text is dropped and values become `...` unless they match `SAFE_SNIPPET_ATTR_VALUES` (`type`, `role`, `tabindex`, `scope`, `lang`). The snippet ETL splits tags at any `>`, so page text can appear where a name is expected; do not loosen the allowlists to a name regex. Other Sentry fields are unchanged.
- When axe reports color-contrast violations but cannot determine the actual colors, skip augmenting the message with contrast context (avoids crashes on null/undefined color values).
- Violation messages are enriched with live DOM context (element text, computed styles, dimensions) via `page.evaluate()` during scan. Handle cases where elements are no longer in DOM at evaluation time.
- **Hydration stability under CPU contention**: wall-clock "no mutations for N ms" windows can elapse while a starved renderer is still compiling the bundle. `waitForPageLoaded` and `runAxeScript` therefore also gate on `waitForMainThreadIdle()`, which waits for N consecutive `requestIdleCallback` idle periods with no `longtask` (in-page probe: `crawlers/custom/waitForMainThreadIdleInPage.ts`, which must stay self-contained because it is stringified and eval'd). If the page is closed (e.g. Crawlee closing in-flight pages on `autoscaledPool.abort()`), the probe returns `page closed` and `waitForPageLoaded` returns silently. Don't report that case as "main thread still busy". Match closed pages with `PAGE_GONE_ERROR_RE`, not `/closed/`: `/closed/` also matches `net::ERR_CONNECTION_CLOSED`, which happens on a live page. Clear every `Promise.race` deadline timer after the race.
- Selected hydration-sensitive violations are re-verified against the live DOM after axe completes. When `aria-valid-attr-value`, `target-size`, `aria-hidden-focus`, `color-contrast`, or `color-contrast-enhanced` appears, `runAxeScript()` waits once — a fixed `OOBEE_AXE_RECHECK_HYDRATION_MS` delay (default 1000ms, for network-driven late updates) followed by a main-thread idle gate bounded by `OOBEE_AXE_RECHECK_IDLE_TIMEOUT_MS` (default 4000ms, so CPU-starved hydration has actually run) — then rechecks only the rules that appeared. If none of these violations appear, no extra wait is added.

### HTML Report EJS Templates
- **The Gen AI context sanitizer fails closed on `url()` in any attribute (01a25ace-asgard-0005)**: besides `style`, `sanitizeElementForContext` in `ruleModal/utilities.ejs` removes any other attribute (SVG `mask`, `filter`, `clip-path`, `fill`, `stroke`, `marker-*`, `cursor`) whose decoded value has `image-set()`/`cross-fade()` or a `url()` that is not a `#fragment`. It was checked with JSDOM only, not in a real browser. `isExternalUrlValue` also treats any absolute scheme other than `data:` and `about:` as external (01a25e43-asgard-0002): `file://host/share` is a UNC/SMB fetch on Windows and leaks the reviewer's NetNTLM credentials when a report is opened from disk. Relative values keep the same-host check, so do not switch it to "everything but `#fragment`/`data:`", which would drop harmless relative URLs. `isExternalUrlValue` strips every C0 control, space and DEL (and converts backslashes) before classifying (01a25e62-asgard-0002), because the URL parser drops leading controls and removes tab/CR/LF anywhere, so `\u0001//host/x` resolves to a network-path URL that a `\s`-based regex misses. A report opened from disk resolves `//host/share` to `file://host/share`, so a `file:` result with a non-empty host (or any scheme other than http(s), `data:`, `about:`) counts as external; a `file:` URL with no host is a local path and is kept. Tests must give the sanitizer a `file://` base document, because the bypass only exists there. A `style` attribute with a custom property declaration (`--x:`) or a `var(` reference is removed whole (01a25f23-asgard-0003), because `var()` substitutes a plain string into `image-set()`/`url()` at style resolution, after the regex checks have run. The check also decodes CSS escapes first.
- Changes under `src/static/ejs/` are **not** covered by `tsc` or the Jest suite. Render the full `report.ejs` and compile all inline scripts in one shared scope before pushing — see Common Pitfalls 13 and 14 for the failure mode and the verification recipe.
- The report's JS is split across ~28 partials that share one global scope. Reading only the partial you changed will not reveal cross-partial name collisions, which fail silently as blank or `N/A` sections.
- `report.ejs` expects a full scan payload. To render without a real scan, stub the locals — note `include()` copies the locals object (so Proxy traps are dropped in partials) and several partials do `const x = <%- JSON.stringify(local) %>;`, so stubs must serialise to a valid JS literal or you will get misleading `Unexpected token ';'` errors that are artifacts of the stub rather than real defects.

## Security Review Notes (for automated and human reviewers)

This section lists behaviour that was **decided on purpose** or is a **known, accepted gap**, each with its reason and the finding IDs where it came up. Before reporting something here as new, check whether it is already listed. It is not a blanket suppression: a bypass that goes beyond what is described, or a case the stated reason does not cover, is still a finding.

### Decided on purpose
- **The entry is internal only when every address is** (01a25fba-asgard-0001), and a redirect target never inherits an internal verdict (01a26089-asgard-0002). A split-horizon name with one public record is treated as public; `OOBEE_ALLOW_INTERNAL_TARGETS=1` is the operator's override.
- **A cloned profile with cookies keeps TLS validation on (01a263a3-asgard-0002):** `clonedProfileHasCookies(dir)` in `constants/common.ts` is true when the cloned Chrome/Edge profile holds a copied `Cookies` database (`<profile>/Cookies` on mac, `<profile>/Network/Cookies` on Windows). `checkUrlConnectivityWithBrowser`, `crawlDomain`, `crawlSitemap` and `runCustom` count it as a credential, so `OOBEE_ALLOW_INSECURE_TLS` is ignored for it. An empty profile (Chromium, or Chrome with nothing to clone) is not a credential, so the opt-in still works there. Do not test `Boolean(userDataDirectory)`: Chromium always has a directory, and that would disable the opt-in for every scan.
- **Operator-chosen switches are not attacks:** `OOBEE_ALLOW_INTERNAL_TARGETS`, `OOBEE_ALLOW_INSECURE_TLS`, `OOBEE_SSRF_PROTECTION`, and an internal or `file://` entry URL in a custom flow. Internal targets and local `file://` are allowed by default for operator workflows (see "scanCustomFlow Entry URL Validation").
- **`examples/cf-worker-proxy.example.js` is a template.** Its header says an empty `AUTH_TOKEN` means open access and tells the operator to set it. It is not shipped as a default deployment.
- **Sitemap discovery limits** (1000 fetched sitemaps, 30 minutes, depth 5) were sized so a 10,000-page site is not cut off (01a26056-asgard-0001). A hostile index can cost up to those limits before the crawler starts; the per-child DNS check comes after the caps and is cached per host.
- **Top-level navigations from a blank page are treated as the crawler's own** and get operator credentials; navigations from a loaded page are credited to every frame of that page (01a25de4-asgard-0003, 01a25fba-asgard-0005).

### Known and accepted gaps
- **Sentry SDK SRI** (01a25fba-asgard-0002): the `10.58.0` table hash was copied from the CDN response on 2026-12-10 and has no second source (the npm `@sentry/browser` package has no `bundle.min.js`). It protects against a later change, not against a bundle that was already bad that day. An `OOBEE_SENTRY_SDK_SRI` override is trusted as given.
- **`SB_PREPOPULATED_SHA256` is optional** for the `/data` and `/opt` Safe Browsing zips (01a26056-asgard-0004). Symlinks, hard links and writable ancestors are refused; the digest is recommended, not required.
- **The Gen AI sanitizer** (`ruleModal/utilities.ejs`) is still a classifier of URL strings that imports scanned markup into the live document, and it was tested in JSDOM, not a real browser.

### Not a security boundary
- `npmIndex.ts` termination checks and `scanCustomFlow` cleanup were reported as info-level and were not changed in this branch.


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
