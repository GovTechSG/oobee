# Oobee (CLI)

**English** | [日本語](./README.ja.md)

[Oobee](https://go.gov.sg/oobee-cli) (formerly known as Purple A11y) is a customisable, automated accessibility testing tool that allows software development teams to assess whether their products are user-friendly to persons with disabilities (PWDs).

This is the engine and command-line interface (CLI) for Oobee. The official application can only be downloaded at [https://go.gov.sg/oobee-cli](https://go.gov.sg/oobee-cli). We recommend that you download the software only from the official link, as other sources and/or third party links may pose risks and/or compromise your system.

For the **user-friendly desktop application**, check out [Oobee](https://go.gov.sg/oobee).

[![DPG Badge](https://img.shields.io/badge/Verified-DPG-3333AB?logo=data:image/svg%2bxml;base64,PHN2ZyB3aWR0aD0iMzEiIGhlaWdodD0iMzMiIHZpZXdCb3g9IjAgMCAzMSAzMyIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHBhdGggZD0iTTE0LjIwMDggMjEuMzY3OEwxMC4xNzM2IDE4LjAxMjRMMTEuNTIxOSAxNi40MDAzTDEzLjk5MjggMTguNDU5TDE5LjYyNjkgMTIuMjExMUwyMS4xOTA5IDEzLjYxNkwxNC4yMDA4IDIxLjM2NzhaTTI0LjYyNDEgOS4zNTEyN0wyNC44MDcxIDMuMDcyOTdMMTguODgxIDUuMTg2NjJMMTUuMzMxNCAtMi4zMzA4MmUtMDVMMTEuNzgyMSA1LjE4NjYyTDUuODU2MDEgMy4wNzI5N0w2LjAzOTA2IDkuMzUxMjdMMCAxMS4xMTc3TDMuODQ1MjEgMTYuMDg5NUwwIDIxLjA2MTJMNi4wMzkwNiAyMi44Mjc3TDUuODU2MDEgMjkuMTA2TDExLjc4MjEgMjYuOTkyM0wxNS4zMzE0IDMyLjE3OUwxOC44ODEgMjYuOTkyM0wyNC44MDcxIDI5LjEwNkwyNC42MjQxIDIyLjgyNzdMMzAuNjYzMSAyMS4wNjEyTDI2LjgxNzYgMTYuMDg5NUwzMC42NjMxIDExLjExNzdMMjQuNjI0MSA5LjM1MTI3WiIgZmlsbD0id2hpdGUiLz4KPC9zdmc+Cg==)](https://digitalpublicgoods.net/r/oobee)

## Technology Stack

1. [Crawlee](https://crawlee.dev/)
2. [Axe-core](https://github.com/dequelabs/axe-core)
3. [Node.js](https://Node.js.org/en/)
4. [Playwright](https://playwright.dev/)
5. [Pixelmatch](https://github.com/mapbox/pixelmatch)
6. [Corretto](https://aws.amazon.com/corretto)
7. [VeraPDF](https://github.com/veraPDF/veraPDF-apps)

## How Scanning Works

For a detailed explanation of how Oobee scans websites, what affects result accuracy, recommended hardware specs, and tips for getting the best coverage, see [CRAWL.md](./CRAWL.md). Recommended reading before running large scans.

## Using Oobee as a NodeJS module

If you wish to use Oobee as a NodeJS module that can be integrated with end-to-end testing frameworks, refer to the [integration guide](./INTEGRATION.md) on how you can do so.

## Prerequisites and Installations

### Portable Oobee

Portable Oobee is the recommended way to run Oobee as it reduces the difficulty for installation. Refer to [Installation Guide](./INSTALLATION.md) for step-by-step instructions for portable Oobee.

### Manual Installation

Please ensure the following requirements are met:

#### Node.js

- Node.js 24.22.1 or above. Node.js 24 is the development and CI baseline, matching the Node.js 24 runtime used by Docker and the portable installers.
- To check your version of Node, go into terminal and paste the command bellow

```shell
node -v
```

- If you do not have node, or if there is a need to manage your node versions, you can consider using [Node Version Manager (NVM)](https://github.com/nvm-sh/nvm). After NVM is installed, install the latest Node.js 24 release:

```shell
# Install NodeJS version with NVM
nvm install 24

# For subsequent use, you will need to run the command below each time you open a new terminal
nvm use 24
```

- Install the required NPM packages with `npm install`.
- Build the project with `npm run build` before you try to run it with `npm start`.

#### SQLite runtime verification

Resume uses Node.js's built-in [`node:sqlite` module](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html). No separate SQLite installation, npm SQLite dependency or database server is required for local CLI, desktop wrappers or ECS containers using this Node.js runtime. Docker verifies SQLite during its build.

To verify your local runtime:

```shell
npm run verify:sqlite
```

This creates a temporary database, writes a value, closes the database and reopens it to verify the saved value. It removes the temporary files afterward. The command verifies runtime support; actual scans enable tracking with `--checkpoint-dir`. Container replacement requires a complete retained checkpoint outside the container.

#### Java JRE/JDK

- A JRE/JDK distribution of version 11 or above.
- To check your version of Java, go into terminal and paste the command bellow

```shell
java --version
```

- If you do not have java, you can consider installing [Corretto](https://docs.aws.amazon.com/corretto/latest/corretto-11-ug/what-is-corretto-11.html) distribution of OpenJDK.

#### VeraPDF

- VeraPDF is used for scanning PDF files. Install VeraPDF by following the [install guide](https://docs.verapdf.org/install/). You may wish to use the Automated installation script provided on that page, and changing the XML installation script section `<installpath>/tmp/verapdf-test</installpath>` to a location of your choice.
- Ensure you have VeraPDF set in PATH then verify verapdf is installed correctly:

```shell
# Invoke the VeraPDF installer
# Windows users should use vera-install.bat instead of vera-install
./verapdf-install ./auto-install.xml

# Add VeraPDF to PATH. For subsequent use, you will need to run the command below each time you open a new terminal
export PATH="<location of verapdf>:$PATH"

# Verify verapdf is installed
verapdf --version
```

#### Environment variables (Optional)
| Variable Name | Description | Default |
| ------------- | ----------- | ------- |
| OOBEE_VERBOSE | When set to `true`, log output goes to console | `false` |
| OOBEE_FAST_CRAWLER| When set to `true`, increases scan concurrency at a rapid rate.  Experimental, may cause system stability issues on low-powered devices. | `false`|
| OOBEE_VALIDATE_URL| When set to `true`, validates if URLs are valid and exits. | `false` |
| OOBEE_LOGS_PATH | When set, logs are written to this path. |  |
| WARN_LEVEL | Only used in tests. |  |
| OOBEE_DISABLE_BROWSER_DOWNLOAD | Experimental flag to disable file downloads on Chrome/Chromium/Edge.  Does not affect Local File scan | |
| OOBEE_SLOWMO | Experimental flag to slow down web browser behaviour by specified duration (in miliseconds) | |
| OOBEE_TAGGED_WEBSITE | Tag to identify the website in telemetry. Can also be set via `-z, --websiteTag` CLI flag (CLI flag takes precedence). | |
| OOBEE_SCAN_METADATA | Overrides the `entryUrl` tag sent to telemetry. | |
| OOBEE_LANG | ISO 639-1 language (`en`, `ja`) for the report (HTML, PDF, CSV/JSON), axe-core issue text, and the CLI help and messages. Can also be set via `-n, --lang` CLI flag (CLI flag takes precedence). When unset, the report is English and the CLI help follows the terminal/OS language — see [CLI language](#cli-language). | `en` |
| OOBEE_SCAN_PRODUCT | Adds a `scanProduct` tag to telemetry events. | |
| OOBEE_CONSECUTIVE_MAX_RETRIES | Max consecutive HTTP failures before the circuit breaker aborts the crawl. `0` disables this check. | `0` (disabled) |
| OOBEE_MAX_RATCHET_CYCLES | Max number of concurrency halvings without a full recovery before the crawl aborts. `0` disables this check. | `0` (disabled) |
| OOBEE_MAX_IDLE_MINUTES | Max minutes without a successful page scan before the crawl aborts and generates a partial report from pages already scanned. `0` disables this check. | `0` (disabled) |
| OOBEE_SAVE_DOM | Set to `1` or `true` to save full-page DOM HTML for each scanned page in both desktop and mobile viewports to the results directory. Mobile viewport width is determined from iPhone 11 device profile. Works with all scan types (Website, Sitemap, Intelligent, LocalFile, Custom). | |
| OOBEE_SAVE_PAGE_SCREENSHOT | Set to `1` or `true` to save full-page desktop and mobile viewport screenshots for each scanned page. Mobile viewport width is determined from iPhone 11 device profile. Works with all scan types (Website, Sitemap, Intelligent, LocalFile, Custom). | |
| HTTP_PROXY | URL of the proxy server to be used for HTTP requests (e.g. `http://proxy.example.com:8080`). | |
| HTTPS_PROXY | URL of the proxy server to be used for HTTPS requests (e.g. `https://proxy.example.com:8080`). | |
| ALL_PROXY | URL of the proxy server to be used for all requests, typically used for SOCKS5 proxies (e.g. `socks5://proxy.example.com:1080`. Note: IPv6 direct connections may still continue even though socks5 proxy is specified due to a known issue with Chrome/Chromium. (Recommended workaround is to turn off IPv6 at host-level). | |
| NO_PROXY | Comma-separated list of domains that should bypass the proxy (e.g. `localhost,127.0.0.1,.example.com`). | |
| INCLUDE_PROXY | Comma-separated list of domains that should specifically be routed through the proxy. | |
| CF_WORKER_PROXY | **Experimental.** URL of a Cloudflare Worker (e.g. `https://your-worker.your-subdomain.workers.dev`) that proxies Chromium traffic via a local SOCKS5 tunnel over WebSocket. TLS stays end-to-end (no MITM) and DNS resolves inside the worker. May help unblock some sites. Overrides `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`. See [examples/cf-worker-proxy.example.js](./examples/cf-worker-proxy.example.js) for the reference worker. | |
| CF_WORKER_PROXY_AUTH_TOKEN | Optional. Sent as the `Authorization` header on the WebSocket upgrade to `CF_WORKER_PROXY`. | |
| CF_WORKER_PROXY_PORT | Optional. Local SOCKS5 bind port for the tunnel. | `8877` |
| FAMILY_DNS | Optional. Set to `1`, `true`, or `yes` to resolve DNS queries through a family-filtering DNS over HTTPS (DoH) resolver for safer browsing. A blank value counts as unset. Three providers are tried in order, each failing over to the next only when the one before it is unreachable: [Cloudflare Families](https://blog.cloudflare.com/introducing-1-1-1-1-for-families/) (`family.cloudflare-dns.com`), then [ControlD Family](https://controld.com/free-dns) (`freedns.controld.com/family`), then [AdGuard Family](https://adguard-dns.io/en/public-dns.html) (`family.adguard-dns.com`). A hostname the answering resolver reports as blocked is refused; failover applies only when a provider returns no answer at all, so a later provider can never weaken an earlier one's verdict. Does not work when `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` is used. | |
| CF_FAMILY_DNS | Deprecated alias for `FAMILY_DNS`, kept for backwards compatibility: existing setups using `CF_FAMILY_DNS=1` keep working and get the same three-provider failover. Ignored when `FAMILY_DNS` is set, so `FAMILY_DNS=0` turns the filter off even if `CF_FAMILY_DNS=1` is inherited. Logs a one-time deprecation notice. Prefer `FAMILY_DNS` for new setups. | |
| GOOGLE_SAFE_BROWSING | When set, enables Google Safe Browsing URL protection. Blocks phishing, malware, and unwanted software URLs — blocked pages are classified as "Blocked by Safe Browsing" in reports. Requires Google Chrome (not Chromium or Edge). On macOS and Windows, copies the threat database from your system Chrome profile. On Docker Linux, connects to a pre-warmed Chrome instance. | |
| OOBEE_DISABLE_TELEMETRY | Set to `1`, `true`, or `yes` to opt out of **all** telemetry submissions (Sentry). When set, PII (name, email, entry URL, userId) is never sent off-device. Also relaxes the `-k user:email` requirement so scans can run non-interactively without providing a name/email. | |
| OOBEE_SSRF_PROTECTION | Set to `1`, `true`, or `yes` to restrict the `scanCustomFlow` library API to public `http(s)` targets (refuses `file://`, localhost and private hosts). Off by default so operators can scan local and intranet apps. **Required if your application passes URLs from untrusted users to `scanCustomFlow`**: without it, those users can make the scanner load internal hosts or local files and receive their content in the report. | |
| OOBEE_ALLOW_INSECURE_TLS | Set to `1`, `true`, or `yes` to allow the scanner to accept invalid/self-signed TLS certificates on scanned targets. Only takes effect when no credentials (`Authorization` header / `httpCredentials`) are attached — credentialed scans always require a valid certificate to avoid leaking tokens to a MITM. | |
| SB_PREPOPULATED_SHA256 | Optional pinned SHA-256 hex digest for a pre-populated Safe Browsing DB zip. When set, any pre-populated zip whose contents do not match the digest is rejected, closing the risk of a locally-planted or stale archive silently disabling Safe Browsing. | |

#### Environment variables used internally (Do not set)
Do not set these environment variables or behaviour might change unexpectedly.
| Variable Name | Description |
| ------------- | ----------- |
| CRAWLEE_LOG_LEVEL | https://crawlee.dev/docs/guides/configuration#crawlee_log_level |
| CRAWLEE_STORAGE_DIR | https://crawlee.dev/docs/guides/configuration#crawlee_storage_dir |
| CRAWLEE_HEADLESS | https://crawlee.dev/docs/guides/configuration#crawlee_headless |

#### Facing issues?

Please refer to [Troubleshooting section](#troubleshooting) for more information.

---

## Features

Oobee can perform the following to scan the target URL.

- To **run** Oobee in **terminal**, run `npm start`. Questions will be prompted to assist you in providing the right inputs.
- Results will be compiled in JSON format, followed by generating a HTML report.

> NOTE: For your initial scan, there may be some loading time required before use. Oobee will also ask for your name and email address and collect your app usage data to personalise your experience. Your information fully complies with [GovTech’s Privacy Policy](https://www.tech.gov.sg/privacy/).

#### Delete/Edit Details

> You may delete and edit your cached name and e-mail address by running the following command to delete `userData.txt`:

> - Windows (PowerShell): `rm "$env:APPDATA\Oobee\userData.txt"`
> - MacOS (Terminal): `rm "$HOME/Library/Application Support/Oobee/userData.txt"`

If `userData.txt` does not exists just run `npm start`.

### Scan Selection

You can interact via your arrow keys.

```shell
% npm start
┌────────────────────────────────────────────────────────────┐
│  Oobee (ver      )                                   │
│  We recommend using Chrome browser for the best experience.│
│                                                            │
│ Welcome back User!                                       │
│ (Refer to readme.txt on how to change your profile)        │
└────────────────────────────────────────────────────────────┘
? What would you like to scan? (Use arrow keys)
❯ Sitemap
  Website
  Custom
  Intelligent
  Localfile
```

### Headless Mode

Headless mode would allow you to run the scan in the background. If you would like to observe the scraping process, please enter `n`

```shell
 % npm start
┌────────────────────────────────────────────────────────────┐
│ Oobee (ver      )                                    │
│ We recommend using Chrome browser for the best experience. │
│                                                            │
│ Welcome back User!                                         │
│ (Refer to readme.txt on how to change your profile)        │
└────────────────────────────────────────────────────────────┘
? What would you like to scan? Sitemap
? Do you want oobee to run in the background? (Y/n) No
```

### Sitemap Scan

```shell
% npm start
┌────────────────────────────────────────────────────────────┐
│ Oobee (ver      )                                     │
│ We recommend using Chrome browser for the best experience. │
│                                                            │
│ Welcome back User!                                         │
│ (Refer to readme.txt on how to change your profile)        │
└────────────────────────────────────────────────────────────┘
? What would you like to scan? Sitemap
? Do you want oobee to run in the background? No
? Which screen size would you like to scan? (Use arrow keys) Desktop
? Please enter URL or file path to sitemap, or drag and drop a sitemap file here:  https://www.sitemaps.org/sitemap.xml


 Scanning website...


 Fetching URLs. This might take some time...


Scanning website...

#oobee will then start scraping from the file link provided above.
#Console results

```

If the sitemap URL provided is invalid, an error message will be prompted for you to provide a valid input.

```shell
>> Invalid sitemap format. Please provide a URL with a valid sitemap.
```

### Website Scan

```shell
% npm start
┌────────────────────────────────────────────────────────────┐
│ Oobee (ver      )                                    │
│ We recommend using Chrome browser for the best experience. │
│                                                            │
│ Welcome back User!                                         │
│ (Refer to readme.txt on how to change your profile)        │
└────────────────────────────────────────────────────────────┘
? What would you like to scan? Website
? Do you want oobee to run in the background? Yes
? Which screen size would you like to scan? (Use arrow keys) Desktop
? Please enter URL of website:  https://www.domain.org

```

If the website URL provided is invalid, an error message will be prompted for you to provide a valid input.

```shell
>> Cannot resolve URL. Please provide a valid URL.
```

### Customised Mobile Device Scan

```shell
% npm start
┌────────────────────────────────────────────────────────────┐
│ Oobee (ver      )                                   │
│ We recommend using Chrome browser for the best experience. │
│                                                            │
│ Welcome back User!                                         │
│ (Refer to readme.txt on how to change your profile)        │
└────────────────────────────────────────────────────────────┘
? What would you like to scan? Website
? Do you want oobee to run in the background? No
? Which screen size would you like to scan? (Use arrow keys) (Use arrow keys)
❯ Desktop
  Mobile
  Custom
```

Choose `Mobile` for a default mobile screen size scan and `Custom` to choose a device or specify viewport width options.

### Custom flow

Custom flow allows you to specify a user journey by enabling you to click the scan button on each desired webpage on a browser to initiate scan. This is useful to scan websites that require user and form input.

1. Start by choosing the `Custom flow` in the menu selection.

```shell
% npm start
┌────────────────────────────────────────────────────────────┐
│ Oobee (ver      )                                   │
│ We recommend using Chrome browser for the best experience. │
│                                                            │
│ Welcome back User!                                         │
│ (Refer to readme.txt on how to change your profile)        │
└────────────────────────────────────────────────────────────┘
? What would you like to scan?
  Sitemap
  Website
❯ Custom
  Intelligent
  Localfile
```

1. Specify the URL of the starting page you wish to scan
2. A Chrome window will appear. Navigate through the pages and click on the **Scan this page** button at the top right of the broswer's page to conduct an accessibility scan on the current page.
3. You may drag the top black bar to the bottom of the page in the event it prevents you from viewing / blocking certain page elements.
4. Close the Chrome window to end the scan.

Other options:

- You can specify sites to exclude from accessibility scan (e.g. login page) by adding a pattern of the domain to `exclusions.txt`. An example of `exclusions.txt`:

```txt
\.*login.singpass.gov.sg\.*
```

#### Known Issues

If the custom flow fails to start, you might be running multiple versions of Playwright. Re-install Playwright:

1. On Windows, delete the folder `%USERPROFILE%\AppData\Local\ms-playwright` where `%USERPROFILE%` is typically located at `C:\Users\<username>`.
2. On MacOS, delete the folder `~/Library/Caches/ms-playwright` where `~` refers to `/Users/<username>`.
3. Within PowerShell (Windows) or Terminal (MacOS) app, run the following command to re-install the Playwright version Oobee uses:

```Shell
npx playwright install chromium
```

### CLI Mode

CLI mode is designed to be run in continuous integration (CI) environment.
Run `npm run cli` for a set of command-line parameters available.

The help text and CLI messages are shown in Japanese when your terminal or OS language is Japanese (see [CLI language](#cli-language)); the block below is the English output.

<!-- cli-help:start -->
```shell
Oobee version: <version>
Usage: npm run cli -- -c <crawler> -d <device> -w <viewport> -u <url> OPTIONS
Resume: npm run cli -- -c <crawler> --checkpoint-dir <path> [--scan-id <id>]

Options:
      --help                         Show help                         [boolean]
  -c, --scanner                      Type of scan, 1) sitemap, 2) website crawl,
                                     3) custom flow, 4) intelligent, 5) local
                                     file                             [required]
  -u, --url                          Website URL you want to scan       [string]
  -d, --customDevice                 Device you want to scan            [string]
  -w, --viewportWidth                Viewport width (in pixels) you want to scan
                                                                        [number]
  -o, --zip                          Zip filename to save results       [string]
  -p, --maxpages                     Maximum number of pages to scan (default:
                                     100). Only available in website and sitemap
                                     scans                              [number]
  -f, --safeMode                     Disable dynamically clicking of page
                                     buttons and links to find links, which
                                     resolve issues on some websites. [yes / no]
                                                        [string] [default: "no"]
  -h, --headless                     Run the scan in headless mode. [yes / no]
                                                       [string] [default: "yes"]
  -b, --browserToRun                 Browser to run the scan on: 1) Chromium, 2)
                                     Chrome, 3) Edge. Defaults to Chrome on
                                     Windows and macOS (and on Linux when Chrome
                                     is installed), otherwise the bundled
                                     Chromium.
  -s, --strategy                     Controls crawl and redirect scope. Defaults
                                     to "same-domain" for all scan types.
                                     Sitemap scans keep every listed URL and
                                     child sitemap; only "same-hostname" on a
                                     remote sitemap filters them to the entry
                                     hostname (www/non-www count as the same
                                     host). "ignore" (remote sitemap scans only)
                                     also stops scoping redirects.
    [choices: "same-domain", "same-hostname", "ignore"] [default: "same-domain"]
  -e, --exportDirectory              Preferred directory to store scan results.
                                     Path is relative to your home directory.
                                                                        [string]
  -j, --customFlowLabel              Give Custom Flow Scan a label for easier
                                     reference in the report            [string]
  -k, --nameEmail                    To personalise your experience, we will be
                                     collecting your name, email address and app
                                     usage data. Your information fully complies
                                     with GovTech’s Privacy Policy. Please
                                     provide your name and email address in this
                                     format "John Doe:john@domain.com". Optional
                                     when OOBEE_DISABLE_TELEMETRY=1 is set.
                                                             [string] [required]
  -t, --specifiedMaxConcurrency      Maximum number of pages to scan
                                     concurrently. Use for sites with
                                     throttling. Defaults to 3 × available CPUs
                                     (min 2, max 25).                   [number]
  -i, --fileTypes                    File types to include in the scan. Defaults
                                     to html-only.
       [string] [choices: "all", "pdf-only", "html-only"] [default: "html-only"]
  -x, --blacklistedPatternsFilename  Txt file that has a list of pattern of
                                     domains to exclude from accessibility scan
                                     separated by new line              [string]
  -a, --additional                   Additional features to include in the
                                     report:
                                     screenshots - Include element screenshots
                                     in the generated report
                                     none - Exclude all additional features in
                                     the generated report
              [string] [choices: "screenshots", "none"] [default: "screenshots"]
  -q, --metadata                     Deprecated and ignored. Previously a JSON
                                     string of additional scan metadata for
                                     telemetry. Defaults to "{}"
                                                        [string] [default: "{}"]
  -r, --followRobots                 Crawler adheres to robots.txt rules if it
                                     exists. [yes / no] [string] [default: "no"]
  -m, --header                       The HTTP authentication header keys and
                                     their respective values to enable crawler
                                     access to restricted resources.    [string]
  -y, --ruleset                      Specify scan ruleset for accessibility
                                     checks
               [string] [choices: "default", "disable-oobee", "enable-wcag-aaa",
                           "disable-oobee,enable-wcag-aaa"] [default: "default"]
  -g, --generateJsonFiles            Generate two gzipped and base64-encoded
                                     JSON files containing the results of the
                                     accessibility scan:

                                     1. scanData.json.gz.b64: Provides an
                                     overview of the scan, including:
                                     - WCAG compliance score
                                     - Violated WCAG clauses
                                     - Metadata (e.g., scan start and end
                                     times)
                                     - Pages scanned and skipped
                                     2. scanItems.json.gz.b64: Contains
                                     detailed information about detected
                                     accessibility issues, including:
                                     - Severity levels
                                     - Issue descriptions
                                     - Related WCAG guidelines
                                     - URL of the pages violated the WCAG
                                     clauses
                                     Useful for in-depth analysis or
                                     integration with external reporting
                                     tools.

                                     To obtain the JSON files, you need to
                                     base64-decode the file followed by
                                     gunzip. For example:

                                     (macOS) base64 -D -i scanData.json.gz.b64
                                     | gunzip > scanData.json

                                     (linux) base64 -d scanData.json.gz.b64 |
                                     gunzip > scanData.json

                                                        [string] [default: "no"]
  -l, --scanDuration                 Maximum scan duration in seconds (0 means
                                     unlimited)            [number] [default: 0]
  -n, --lang                         ISO 639-1 language code for the report and
                                     axe-core issue text (e.g. en, ja). Defaults
                                     to OOBEE_LANG env var, or en. Also sets the
                                     language of this help and CLI messages,
                                     which otherwise follow the terminal/OS
                                     language.                          [string]
  -z, --websiteTag                   Tag to identify the website in telemetry.
                                     Overrides OOBEE_TAGGED_WEBSITE env var.
                                                                        [string]
      --scan-id                      Optional scan identity; generated for new
                                     scans or read from the checkpoint on resume
                                                                        [string]
      --checkpoint-dir               Local checkpoint location or scan results
                                     folder; use the original -c scanner with an
                                     existing checkpoint to resume. auto saves
                                     inside a new scan's results folder.
                                     Download cloud checkpoints locally before
                                     resuming                           [string]
      --checkpoint-every-outcomes    New scan checkpoint interval in page
                                     outcomes (default: 20)             [number]

Examples:
  To scan sitemap of website:
    npm run cli -- -c [ 1 | sitemap ] -u <url_link> \
      [ -d <device> | -w <viewport_width> ]
  To scan a website:
    npm run cli -- -c [ 2 | website ] -u <url_link> \
      [ -d <device> | -w <viewport_width> ]
  To start a custom flow scan:
    npm run cli -- -c [ 3 | custom ] -u <url_link> \
      [ -d <device> | -w <viewport_width> ]
```
<!-- cli-help:end -->

#### CLI language

`npm run cli -- --help`, the CLI's validation messages and the interactive prompts of `npm run start` are shown in English or Japanese (for example `npm run start -- --lang ja`). The language is chosen in this order:

1. `-n, --lang` (for example `--lang ja` or `--lang en`).
2. The `OOBEE_LANG` environment variable.
3. The terminal locale: `LC_ALL`, `LC_MESSAGES`, `LANG`, then `LANGUAGE` (macOS and Linux shells, and Git Bash/WSL on Windows). `C` and `POSIX` count as unset.
4. The OS locale. On Windows this is **Settings → Time & language → Language & region → Regional format** (for example "日本語 (日本)"); the Windows display language is not used. On macOS it is the system language/region when `LANG` is not set.

Any other terminal or OS language, or an unsupported `OOBEE_LANG` value, falls back to English. An unsupported `--lang` value (for example `--lang fr`) stops with an error that lists the supported languages. Text that is missing from a translation is shown in English. `-n`/`OOBEE_LANG` also set the language of the report (HTML, PDF, CSV/JSON and axe-core issue text). The report language is **not** detected from the terminal, so existing CI pipelines keep producing English reports unless you pass `--lang ja` or set `OOBEE_LANG=ja`.

| Platform | Japanese help and messages | Japanese report |
| --- | --- | --- |
| macOS / Linux | `export LANG=ja_JP.UTF-8` (or a Japanese system language when `LANG` is unset) | add `--lang ja` or `export OOBEE_LANG=ja` |
| Windows (PowerShell / cmd) | Regional format 日本語 (日本), or `$env:OOBEE_LANG="ja"` | add `--lang ja` or `$env:OOBEE_LANG="ja"` |


### Resume scans: start and retain progress

Checkpoints support HTML-only Website (`-c website` / `2`), remote Sitemap
(`-c sitemap` / `1`), Intelligent (`-c intelligent` / `4`) and local XML/TXT
sitemap (`-c localfile` / `5`) scans. Scans without checkpoint options keep their
existing flow. Custom flows and direct local HTML/PDF files do not support resume.

For a new website scan, supply a fresh local checkpoint directory. `--scan-id` is
optional: Oobee generates a UUID when omitted and saves it in the scan configuration
and checkpoint metadata. Supply an explicit ID if your wrapper already manages one.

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
    checkpoint.snapshots/
      C<outcome-count>-<uuid>/
        checkpoint.json
        scan-config.json
        progress.sqlite
        crawlee-queues.json
        findings/
          <hash>.json
    working/
      progress.sqlite
      crawlee-queues.json
      crawlee/
        request_queues/
          crawlDomain/
            __metadata__.json
            <request-id>.json
      findings/
        <hash>.json
  report.html
  summary.pdf
  report.csv
  scanData.json            # When --generateJsonFiles is enabled
  scanItems.json           # When --generateJsonFiles is enabled
  oobee-scan-results.zip
```

`scan-config.json` records the scan ID, creation time, original scanner and CLI settings, effective browser and page limit, resolved entry URL, initial run token, concrete report directory and checkpoint location/interval. The existing scan and report generation continue normally; reports still use their existing results directory.

`working/progress.sqlite` tracks known URLs as `pending`, `in_progress`, `scanned`, `failed` or `excluded`, including navigation attempt counts, actual HTTP status, reason and findings reference. Domain discovery adds URLs as they become known; it does not know every URL at startup. HTTP failures such as 403, 404, 429 and 500 are recorded as failed; HTTP 410 is excluded. Policy exclusions, such as unsupported content, remain separate from HTTP failures.

`working/findings/<hash>.json` retains one page's axe result payload, including passed results, with its scan ID, URL, resolved URL and scan time. Oobee finishes writing the JSON before SQLite marks the page scanned. SQLite references identify the accepted findings; files without a reference are not accepted page results. Failed pages have no successful findings reference.

For checkpoint-enabled scans, these accepted findings are also the input to
`generateArtifacts()`. New successes and retained results are not copied into
Crawlee's report dataset. Reports read only files referenced by scanned SQLite
rows, including passed findings; missing accepted files stop report generation.
Ordinary scans continue writing and reading their existing Crawlee dataset.
Crawlee may still create empty dataset/metadata folders during setup.

`working/crawlee/` contains Crawlee's native discovery queue, persisted as requests are added and processed. The caller supplies the queue name: Website uses `crawlDomain`, and Sitemap uses `crawlSitemap`. It is separate from the existing report dataset, so normal results-folder cleanup does not remove this queue. Each request retains its URL, unique key, label/user data, retries and handled marker.

`working/crawlee-queues.json` is a readable export refreshed during checkpoint publication: after the starting URL is queued, at periodic crawl boundaries and when the crawl ends. It includes queue counts and request records tagged `pending` or `handled`. These are Crawlee work states: a handled request can have failed its accessibility scan, and a pending request can already have saved findings while discovery is unfinished. Separate retry requests can share a URL, so queue counts can differ from SQLite's unique-URL counts.

Its `schemaVersion: 1` identifies our exported queue format, independently of the SQLite schema version, Crawlee version and Oobee version. During development, the format remains version 1 and requires saved pending-request order. Start fresh scans when the development format changes; backward compatibility is deferred until production release. Unsupported schema versions are rejected.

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
  const state = JSON.parse(readFileSync('./results/20261211_165351_example.com_289/checkpoints/working/crawlee-queues.json', 'utf8'));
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
  const db = new DatabaseSync('./results/20261211_165351_example.com_289/checkpoints/working/progress.sqlite', { readOnly: true });
  console.table(db.prepare('SELECT url, status, attempts, http_status, findings_file FROM pages').all());
  db.close();
"
```

`checkpoint.snapshots/` contains complete, immutable local checkpoints. The first checkpoint retains the seed before crawling starts. After every `--checkpoint-every-outcomes` recorded page outcomes, new crawl work pauses and active requests finish before publication. Successes, failures and exclusions count; discovered pending URLs and discovery-only click passes do not. Internal retries can add outcomes for the same URL. With parallel requests, the checkpoint may cover more than X outcomes because active requests are allowed to finish. A final checkpoint captures remaining progress before report generation.

For checkpoint-enabled scans, the effective maximum concurrency is the smaller
of the requested/default concurrency and the checkpoint interval. For example,
`-t 10 --checkpoint-every-outcomes 2` uses at most two concurrent requests. This
limits work in flight while retaining the pause-and-drain approach; it does not
guarantee snapshots at exact multiples of the interval. Ordinary scans keep their
existing concurrency behavior. With `OOBEE_VERBOSE=true`, the CLI explains any concurrency reduction and logs the requested and effective values.

Each checkpoint contains all three stores together: a SQLite backup, exported Crawlee queue state and every findings JSON referenced by successful rows in that backup. Configuration and `checkpoint.json` are also saved. The latter records the checkpoint ID, creation time, initial/periodic/final reason, cumulative outcome count, page-status counts and findings count. Unreferenced findings are omitted. For example, with five successful pages, concurrency 1 and interval 2, checkpoints cover 0, 2, 4 and 5 outcomes. The `C<outcome-count>-<uuid>` folder name identifies an outcome count, not a URL offset; the UUID prevents name collisions.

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

### Resume sitemap scans

Start a new remote sitemap scan with its own scan ID and checkpoint directory
(replace the example URL with your sitemap):

```shell
npm run cli -- -c sitemap -u https://example.com/sitemap.xml -p 5 -t 1 \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --scan-id sitemap-001 \
  --checkpoint-dir auto \
  --checkpoint-every-outcomes 2
```

After interruption or completion, use the same checkpoint-path flow as Website scans:

```shell
npm run cli -- -c sitemap \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --scan-id sitemap-001 \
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

### Resume verification: interruption demonstration

Run a real five-page CLI scan, deliberately terminate it after three successful pages, and inspect the retained state:

```shell
npm run build && npm run demo:resume-interruption -- \
  --run-dir ./results/interruption-demo-001 \
  --browser chrome \
  --crash-after-pages 3 \
  --checkpoint-every-outcomes 2
```

Use a fresh run directory each time. The runner uses concurrency 1, headless mode and real axe scans against a local fixture. Use `--browser chromium` when Playwright Chromium is installed. The interruption option belongs only to this development runner; ordinary CLI commands and production scan behavior are unchanged.

The fixture has five successful HTTP pages with an intentionally unnamed button to produce real accessibility findings:

```text
Page 1 discovers Pages 2 and 3
Page 2 discovers Page 4
Page 3 discovers Page 5
```

At the third successful SQLite commit, the runner forcefully terminates its scanner process tree, including its browser children. It skips normal shutdown and final report/checkpoint generation. The runner then checks SQLite integrity, retained findings and the published pointer. A successful demonstration exits with code 0 and prints `PASS`, even though its scanner child was intentionally killed.

For the default settings, expect three scanned pages in working SQLite and two in the latest published checkpoint. That checkpoint retains pending requests for Pages 3 and 4; Page 5 has not yet been discovered in the published state. Working files can already contain newer discovery or an interrupted next page. Recovery from the published checkpoint processes Page 3 again and discovers Page 5, as shown below.

```text
results/interruption-demo-001/
  fixture.json          # Fixture URL, port, link graph and demonstration settings
  scan.log              # Scanner stdout/stderr up to termination
  inspection.json       # Working/checkpoint rows, pointer, manifest and exported queue
  scan/
    scan-config.json
    latest.json
    checkpoint.snapshots/...
    working/...
  cli-work/             # Child CLI working directory
  logs/                 # Oobee diagnostic logs
  reports/              # Reports normally are not produced before this interruption
```

`--crash-after-pages` accepts 1–4 successful pages; the checkpoint interval counts page outcomes. To test a crash before the first periodic checkpoint, use a new directory and `--crash-after-pages 1` with interval 2. The initial seed checkpoint should remain usable. Abrupt termination can leave temporary snapshot directories; inspection follows `latest.json` instead of treating those directories as published checkpoints. SQLite may recover a rollback journal when the runner opens working progress for inspection; checkpoint databases are inspected read-only.

For later resume testing, the fixture can be restarted with `npm run demo:resume-fixture -- --port PORT`, replacing `PORT` with the numeric port recorded in `fixture.json`. This serves the same five pages at their original URLs; it does not start or resume a scan. The fixture runner disables inherited proxy, Safe Browsing and validate-only settings for its loopback scan and disables telemetry in the child process.

### Resume scans: restore a local checkpoint

For a real website, use the checkpoint path printed by the original scan
(replace the example generated folder with yours):

```shell
npm run build && OOBEE_VERBOSE=true npm run cli -- -c website \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --checkpoint-dir ./results/20261211_165351_example.com_289/checkpoints
```

When `--scan-id` is omitted on resume, Oobee reads it from the published
`latest.json` and validates the selected snapshot, queue, database and findings
against that identity. An explicitly supplied ID must match. The checkpoint folder
name does not need to match the ID. During development, use fresh scans after
checkpoint-format changes; backward compatibility is deferred until release.

For the interruption demonstration above, first start the test website in another terminal, using the port saved in `results/interruption-demo-001/fixture.json`:

```shell
node scripts/resume-fixture.mjs --port PORT
```

Keep that terminal running, then resume its scan:

```shell
npm run cli -- -c website \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  --scan-id interruption-demo \
  --checkpoint-dir ./results/interruption-demo-001/scan
```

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
2. If the retained successful count has reached the saved page limit, regenerate reports directly from its saved findings without running a crawler, checking website connectivity, changing working state or publishing another checkpoint. The PDF writer still launches its reporting browser. Otherwise prepare a fresh working directory from that checkpoint. Rebuild the native Crawlee queue through its public API, without restoring stale request locks. Only replace `working/` after preparation succeeds. Existing snapshots and the latest pointer stay unchanged during restoration.
3. Load successful page summaries and skip their axe scans; reports read the saved findings directly. Continue pending/interrupted requests and eligible failed URLs. Excluded URLs, including HTTP 410, stay excluded. A successful page with unfinished discovery can be visited to discover links without repeating axe.
4. Enforce the original successful-page limit across retained and new successes. Continue checkpoint outcome counts from the restored checkpoint; discovery-only visits do not add outcomes. New periodic/final checkpoints retain all accepted findings.
5. Generate reports through the existing pipeline, including retained and newly successful pages.

For the default interruption demo, verbose logs show `Resume checkpoint validated`, `Resume queue rebuilt`, `Resume working state restored`, `Checkpointed scan restored` and a `Retained accessibility findings available` summary for two pages. Pages 3, 4 and 5 receive new scans. The final checkpoint contains five successful findings. Page 3's newer working result is deliberately discarded in favor of the published checkpoint, matching cloud recovery.

Use one active worker per scan ID. Restore always starts from the published checkpoint; newer local working files are not reused. Resume can be repeated after interruptions or completion while eligible work and successful-page allowance remain. Retained successes are reused, and the original successful-page limit applies across every attempt. Start a new scan with a fresh checkpoint location to evaluate previously successful pages again. The standalone report command is documented below. Checkpoints retain findings JSON; screenshot and DOM capture assets are not included.

### Recover reports after the page limit is reached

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
does not restore `working/`, retry failed pages, advance `latest.json`, create a
new checkpoint or add active scan time. Report dates come from the saved scan
start and selected checkpoint creation time. Missing or corrupt checkpoint
findings cause an error before reporting starts. Report-generation failures exit
with an error; the checkpoint stays available for another attempt. Partial report
files can remain until that attempt succeeds. Screenshot and DOM assets that were
not retained in the checkpoint cannot be reconstructed.

### Active scan duration across resumes

Checkpointed reports add the active scanning time retained from previous attempts
and the current attempt. For example, 20 minutes of scanning, a 10-minute wait,
and a five-minute resume produces **25 minutes** of total active scan time.
Concurrent page handlers share one attempt timer; their individual durations are
not added together.

SQLite's `scan_metadata` stores `scan_id`, `started_at` (the first measured scan
start) and `active_duration_ms` (accumulated active milliseconds). Each checkpoint
includes that timing in its SQLite backup. The final checkpoint freezes the timer
before report generation; reports expose `activeScanDurationMs` in `scanData.json`,
the embedded HTML data, the HTML About panel and PDF summary. The console's
`Elapsed Time` uses this value for checkpointed scans. `startTime` and `endTime`
retain the actual first-start/latest-finish dates, so subtracting them includes
waiting time and is not the active duration.

The timer covers the crawl attempt, including its queue/browser setup and
periodic checkpoint work, but excludes initial CLI/profile/connectivity setup,
report generation and gaps between attempts. A hard
crash can lose time after the last published checkpoint, just as it can lose
unpublished page outcomes. Earlier development checkpoints without timing start
counting measured time on their next attempt; past durations cannot be reconstructed.
The saved `scanDuration` / `-l` limit still applies per invocation; the cumulative
report metric does not change that runtime limit.

### Resume in cloud workers

Oobee reads and writes local files through `--checkpoint-dir`. The wrapper owns
S3 upload/download and starts replacement ECS tasks. Pass a writable local path
such as `/tmp/oobee-resume/techgov-001`; an S3 URI is not a local checkpoint path.

1. Start a scan with a fresh local checkpoint directory. Use a stable
   `--scan-id techgov-001` if the wrapper already manages scan identities, and
   enable `OOBEE_VERBOSE=true` to receive checkpoint notifications.
2. On each `Checkpoint published:` log, upload that complete immutable snapshot
   under `checkpoint.snapshots/<checkpoint-id>/`. Keep all its relative paths,
   including configuration, SQLite, queue export, manifest and referenced findings.
3. Publish the matching remote `latest.json` only after every referenced file has
   uploaded successfully. A local publication log confirms local durability;
   it does not confirm an S3 upload. Leave the previous remote pointer usable if
   an upload fails. Report ZIPs exclude the active checkpoint store.
4. To resume, download remote `latest.json` and its complete referenced snapshot
   into a local scan directory in the new task. Working files and older snapshots
   are not required. Keep the original relative layout, then run:

   ```shell
   OOBEE_VERBOSE=true npm run cli -- -c website \
     -k "GovTech Accessibility:accessibility@tech.gov.sg" \
     --scan-id techgov-001 \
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

### Resume logging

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

Deferred restore optimization: benchmark restore time and total findings size with 1,000+ pages. Consider validating and copying each findings JSON into staging in a single source-file read to reduce disk I/O. Retain the current checks and ensure every referenced findings file is validated before replacing `working/`.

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

### Resume from a local XML or TXT sitemap

The local sitemap route (`-c localfile`, equivalent to `-c 5`) can use the same
HTML-only progress tracking and checkpoints:

```shell
npm run build && npm run cli -- -c localfile \
  -u /absolute/path/to/sitemap.xml \
  -k "GovTech Accessibility:accessibility@tech.gov.sg" \
  -b chrome -d Desktop -p 10 -t 1 -g yes \
  --scan-id local-sitemap-001 \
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

### Resume an intelligent scan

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

### Resume verification: failure retries and repeated resumes

Run the real CLI and axe against a six-page loopback fixture, starting once and resuming four times:

```shell
npm run build && OOBEE_RESUME_TEST_BROWSER=chrome \
  OOBEE_RESUME_TEST_DIR=./results/retry-demo-001 \
  node --use-system-ca --test tests/resumeRetries.browser.test.mjs
```

Use a fresh directory. Omit `OOBEE_RESUME_TEST_DIR` to create a temporary artifact folder, whose path is printed and retained. Use `OOBEE_RESUME_TEST_BROWSER=chromium` when Playwright Chromium is installed. The test starts and stops its own fixture; the five-page interruption fixture does not need to be running. This browser suite is separate from `npm test`.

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

### Basic Auth

For sites behind HTTP Basic Authentication, you can provide credentials in two ways:

1. **Embed in URL**: `npm run cli -- -u 'https://user:password@example.com' -c 3`
2. **Use `-m` flag**: `npm run cli -- -u 'https://example.com' -c 3 -m "Authorization Basic dXNlcjpwYXNzd29yZA=="`

Both methods work across all scan types (sitemap, website, custom flow). For multiple headers, separate with `, `:
```
-m "Authorization Basic dXNlcjpwYXNz, X-Custom-Header myvalue"
```

> **Note:** Authorization headers are only sent to same-origin requests to avoid CORS preflight failures on cross-origin resources (e.g., CDN fonts, analytics scripts).

### Note on Windows PowerShell:
You need to run the command as `npm run cli -- --` (with the extra set of `--`) as PowerShell interprets arguments differently.

### Device Options

<details>
  <summary>Click here for list of device options supported</summary>

- "Desktop" (defaults to a 1280x720 viewport)
- "Mobile" (defaults to iPhone 11 viewport)
- "Desktop Chrome HiDPI"
- "Desktop Edge HiDPI"
- "Desktop Firefox HiDPI"
- "Desktop Safari"
- "Desktop Chrome"
- "Desktop Edge"
- "Desktop Firefox"
- "Blackberry PlayBook"
- "Blackberry PlayBook landscape"
- "BlackBerry Z30"
- "BlackBerry Z30 landscape"
- "Galaxy Note 3"
- "Galaxy Note 3 landscape"
- "Galaxy Note II"
- "Galaxy Note II landscape"
- "Galaxy S III"
- "Galaxy S III landscape"
- "Galaxy S5"
- "Galaxy S5 landscape"
- "Galaxy S8"
- "Galaxy S8 landscape"
- "Galaxy S9+"
- "Galaxy S9+ landscape"
- "Galaxy Tab S4"
- "Galaxy Tab S4 landscape"
- "iPad (gen 6)"
- "iPad (gen 6) landscape"
- "iPad (gen 7)"
- "iPad (gen 7) landscape"
- "iPad Mini"
- "iPad Mini landscape"
- "iPad Pro 11"
- "iPad Pro 11 landscape"
- "iPhone 6"
- "iPhone 6 landscape"
- "iPhone 6 Plus"
- "iPhone 6 Plus landscape"
- "iPhone 7"
- "iPhone 7 landscape"
- "iPhone 7 Plus"
- "iPhone 7 Plus landscape"
- "iPhone 8"
- "iPhone 8 landscape"
- "iPhone 8 Plus"
- "iPhone 8 Plus landscape"
- "iPhone SE"
- "iPhone SE landscape"
- "iPhone X"
- "iPhone X landscape"
- "iPhone XR"
- "iPhone XR landscape"
- "iPhone 11"
- "iPhone 11 landscape"
- "iPhone 11 Pro"
- "iPhone 11 Pro landscape"
- "iPhone 11 Pro Max"
- "iPhone 11 Pro Max landscape"
- "iPhone 12"
- "iPhone 12 landscape"
- "iPhone 12 Pro"
- "iPhone 12 Pro landscape"
- "iPhone 12 Pro Max"
- "iPhone 12 Pro Max landscape"
- "iPhone 12 Mini"
- "iPhone 12 Mini landscape"
- "iPhone 13"
- "iPhone 13 landscape"
- "iPhone 13 Pro"
- "iPhone 13 Pro landscape"
- "iPhone 13 Pro Max"
- "iPhone 13 Pro Max landscape"
- "iPhone 13 Mini"
- "iPhone 13 Mini landscape"
- "Kindle Fire HDX"
- "Kindle Fire HDX landscape"
- "LG Optimus L70"
- "LG Optimus L70 landscape"
- "Microsoft Lumia 550"
- "Microsoft Lumia 550 landscape"
- "Microsoft Lumia 950"
- "Microsoft Lumia 950 landscape"
- "Nexus 10"
- "Nexus 10 landscape"
- "Nexus 4"
- "Nexus 4 landscape"
- "Nexus 5"
- "Nexus 5 landscape"
- "Nexus 5X"
- "Nexus 5X landscape"
- "Nexus 6"
- "Nexus 6 landscape"
- "Nexus 6P"
- "Nexus 6P landscape"
- "Nexus 7"
- "Nexus 7 landscape"
- "Nokia Lumia 520"
- "Nokia Lumia 520 landscape"
- "Nokia N9"
- "Nokia N9 landscape"
- "Pixel 2"
- "Pixel 2 landscape"
- "Pixel 2 XL"
- "Pixel 2 XL landscape"
- "Pixel 3"
- "Pixel 3 landscape"
- "Pixel 4"
- "Pixel 4 landscape"
- "Pixel 4a (5G)"
- "Pixel 4a (5G) landscape"
- "Pixel 5"
- "Pixel 5 landscape"
- "Moto G4"
- "Moto G4 landscape"

</details>

If the device name contains `(` and `)`, wrap the device name in single quotes when entered into the CLI.
Please note that `-d` and `-w` are mutually exclusive. If none are specified, the default device used for the CLI scan is Desktop.

For example, to conduct a website scan to the URL "http://localhost:8000" and write to "oobee-scan-results.zip" with an 'iPad (gen 7) landscape' screen, run

```shell
npm run cli -- -c 2 -o oobee-scan-results.zip -u http://localhost:8000 -d 'iPad (gen 7) landscape'
```

If the site you want to scan has a query string wrap the link in single quotes when entered into the CLI.

For example, to conduct a website scan to the URL "http://localhost:8000" and write to "oobee-scan-results.zip" with a custom screen width '360', run

```shell
npm run cli -- -c 2 -o oobee-scan-results.zip -u "http://localhost:8000" -w 360
```

## Report

Once a scan of the site is completed.

A report will be downloaded into the current working directory.

## Accessibility Scan Results

Each Issue has its own severity "Must Fix" / "Good to Fix" based on the [WCAG 2.2 Conformance](https://www.w3.org/TR/WCAG22/).

For details on which accessibility scan results triggers a "Must Fix" / "Good to Fix" findings, you may refer to [Scan Issue Details](./DETAILS.md).

## Troubleshooting

Please refer to the information below to assist in debugging. Most errors below are due to the switching between Node.js versions.

### URL Validation Errors
The following URL and file validation error codes are provided to troubleshoot the scan.

| Code | Error Name           | Error Message                                                                 | Troubleshooting Steps |
|------|----------------------|-------------------------------------------------------------------------------|------------------------|
| 0    | success              | (undefined)                                                                     | No action needed. Connection successful. |
| 11   | invalidUrl           | Invalid URL. Please check and try again.                                | • Ensure the URL starts with `http://` or `https://`.<br>• Check for typos in the URL. |
| 12   | cannotBeResolved     | URL cannot be accessed. Please verify whether the website exists.     | • Confirm the domain name is correct.<br>• Check DNS resolution with `ping` or `nslookup`.<br>• Ensure the site is publicly accessible (not behind VPN/firewall). |
| 14   | systemError          | Something went wrong when verifying the URL. Please try again in a few minutes. If this issue persists, please contact the Oobee team.          | • Retry after a few minutes.<br>• Check internet connection.<br>• If persistent, report as a system issue. |
| 15   | notASitemap          | Invalid sitemap URL format. Please enter a valid sitemap URL ending with .XML or .TXT e.g. https://www.example.com/sitemap.xml.                                                | • Ensure the URL points to a valid XML sitemap.<br>• View [Examples of sitemaps sitemaps.org - Protocol](https://www.sitemaps.org/protocol.html)<br>• Test the URL in a browser to confirm it returns XML. |
| 16   | unauthorised         | Login required. Please enter your credentials and try again.                                       | • Check if the site requires username/password.<br>• Provide credentials in Oobee if supported. |
| 17   | browserError         | Incompatible browser. Please ensure you are using Chrome or Edge browser. | • Install the latest version of Chrome or Edge.|
| 18   | sslProtocolError     | SSL certificate  error. Please check the SSL configuration of your website and try again. | • Verify SSL certificate validity (not expired, issued by trusted CA).<br>• Check for mismatched TLS versions or cipher issues.<br>• Use an SSL checker tool (e.g., Qualys SSL Labs). |
| 19   | notALocalFile        | Uploaded file format is incorrect. Please upload a HTML, PDF, XML or TXT file.                  | • Verify the file format.<br>• Ensure you are selecting `.html`, `.pdf`, `.xml`, or `.txt`. |
| 20   | notAPdf              | URL/file format is incorrect. Please upload a PDF file.                                       | • Ensure the file ends with `.pdf`.<br>• Open the file manually to confirm it is a valid PDF. |
| 21   | notASupportedDocument| Uploaded file format is incorrect. Please upload a HTML, PDF, XML or TXT file.                 | • Confirm file format.<br>• Convert to a supported type if necessary. |
| 22   | connectionRefused    | Connection refused. Please try again in a few minutes. If this issue persists, please contact the Oobee team.                                   | • Check if the server is running.<br>• Verify firewall settings.<br>• Retry after a short interval. |
| 23   | timedOut             | Request timed out. Please try again in a few minutes. If this issue persists, please contact the Oobee team.                                    | • Check your internet speed and stability.<br>• Retry when the server load is lower. |


### Incompatible Node.js versions

**Issue**: When your Node.js version is incompatible, you may face the following syntax error.

```shell
const URL_NO_COMMAS_REGEX = RegExp('https?://(www\\.)?[\\p{L}0-9][-\\p{L}0-9@:%._\\+~#=]{0,254}[\\p{L}0-9]\\.[a-z]{2,63}(:\\d{1,5})?(/[-\\p{L}0-9@:%_\\+.~#?&//=\\(\\)]*)?', 'giu'); // eslint-disable-line
                            ^
SyntaxError: Invalid regular expression: /https?://(www\.)?[\p{L}0-9][-\p{L}0-9@:%\._\+~#=]{0,254}[\p{L}0-9]\.[a-z]{2,63}(:\d{1,5})?(/[-\p{L}0-9@:%_\+.~#?&//=\(\)]*)?/: Invalid escape
```

**Solution**: Install Node.js 24.22.1 or above. Run `nvm install 24` and `nvm use 24` if using NVM.

### Compiled against a different Node.js version

**Issue**: When you switch between different versions of Node.js in your environment, you may face the following error.

```shell
<user_path>/oobee/node_modules/bindings/bindings.js:91
        throw e
        ^

Error: The module '<module_file_path>'
was compiled against a different Node.js version using
NODE_MODULE_VERSION 57. This version of Node.js requires
NODE_MODULE_VERSION 88. Please try re-compiling or re-installing
the module (for instance, using `npm rebuild` or `npm install`).
```

**Solution**: As recommended in the error message, run `npm rebuild` or `npm install`

### Oobee Exits Without An Error

**Issue**: Oobee does not start a scan as shown below

```shell
> @govtechsg/oobee@0.11.23 cli
> node --use-system-ca --max-old-space-size=10000 dist/cli.js -c -u https://example.com
```

**Solutions**:

1. Delete existing `node_modules` folder and re-install the npm packages with `npm install`.

2. Set Oobee Verbose mode so more errors are shown during a scan 
#### On MacOS:
```
export OOBEE_VERBOSE=1
```
#### On Windows
```
$env:OOBEE_VERBOSE=1
```

3. Re-run a scan and see if the issue is resolved.

4. Get the error log information. Error log is available at the log file that is written to `<uuid>.txt`
```
{"timestamp":"2025-09-26 11:13:57","level":"info","message":"Logger writing to: /Users/.../Oobee/...txt"}
```

5. Open an [issue](https://github.com/GovTechSG/oobee/issues). Describe the steps to the problem and paste a copy of the error log.


### Element Screenshot Limitation

**Limitation**: Due to animations causing elements to shift out of the viewport after an Axe scan, there's a risk of element screenshots timing out within 5 seconds if the element is not found. This known issue is particularly prevalent in scenarios like carousels with interval-based transitions.

## FAQ

### How do I limit number of pages scanned?

If you find a scan takes too long to complete due to large website, or there are too many pages in a sitemap to scan, you may choose to limit number of pages scanned.

To do this, run CLI mode `npm run cli --` with the needed settings and specify `-p 10` where `10` is the number of pages you wish to scan.

### I am a new developer and I have some knowledge gap.

We recommend looking at our **Technology Stack** to understand the usage of each component. Take your time to understand.

## Additional Information on Data

Oobee uses third-party open-source tools that may be downloaded over the Internet during the installation process of Oobee. Users should be aware of the libraries used by examining `package.json`.

Oobee may send information to the website or URL where the user chooses to initiate a Oobee scan. Limited user information such as e-mail address, name, and basic analytics is collected for the purpose of knowing our usage patterns better.

## Development and Testing Helpers

Useful helpers for Oobee developers

### Shared report writer (resume milestone 9)

`generateArtifacts()` aggregates the scan dataset for ordinary scans, or the
SQLite-referenced findings files for checkpoint-enabled scans. It calls
`writeReportArtifacts()` in `src/mergeAxeResults/reportArtifacts.ts` with prepared
summaries and the disk-backed `ItemsStore` to write HTML, PDF, CSV, JSON and the
sitemap. JSON retention, streamed output and the existing report formats are
preserved. Scan cleanup, telemetry and ZIP packaging remain in `generateArtifacts()`.
The result merger below prepares independent results; `generateReports()` connects
it to this writer in milestone 11.

Verify the extraction with:

```sh
npm run build && node --use-system-ca --test tests/reportArtifacts.test.mjs
```

These tests render real reports and mock only the PDF browser calls. The existing
`tests/resumeRetries.browser.test.mjs` suite verifies the real CLI, axe and PDF output.

### Merge existing result pairs (resume milestone 10)

`mergeScanResults()` accepts an array of parsed `scanData.json` / `scanItems.json`
pairs and returns one JSON-serializable `{ scanData, scanItems }` pair. It does not
change source files, scan pages or generate report files in this milestone.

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

### Generate reports from result pairs (resume milestone 11)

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
documented in milestone 12 below. Parsed input pairs and merge selection
are still held in memory; this milestone verifies a 1,005-page fixture rather than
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

### Generate reports from the command line (resume milestone 12)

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

### Update the CLI help in the READMEs
The CLI help blocks in `README.md` (English) and `README.ja.md` (Japanese) are generated from the built CLI. After changing CLI options or `src/i18n/locales/*/cli.json`, regenerate them:

```
npm run build && node scripts/updateReadmeCliHelp.mjs
```

`node scripts/updateReadmeCliHelp.mjs --check` exits with an error if either block is out of date.

### Run the tests
```
npm run test:unit   # fast unit tests (Node's built-in test runner)
npm run test:e2e    # end-to-end tests (starts real scans, takes several minutes)
npm run lint        # ESLint, must have zero warnings
```
Unit tests are discovered automatically under `tests/` using the `*.test.mjs`
suffix, including subfolders. Browser suites (`*.browser.test.mjs` and
`localSitemapRedirect.test.mjs`) and `e2e.test.mjs` run separately. Adding a unit
test does not require editing `package.json`.

Run `npm run build` before `npm run test:e2e`. Pull requests run the unit and e2e tests (`PR Tests` workflow); lint is not run in CI at the moment.

