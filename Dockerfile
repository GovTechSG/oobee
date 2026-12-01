# Use Microsoft Playwright image as base image
# Keep this tag in sync with the `playwright` version in package.json.
# The image installs Node 24 from NodeSource apt; it is upgraded in place below.
FROM mcr.microsoft.com/playwright:v1.61.1-noble


# Installation of packages for oobee
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    unzip \
    zip \
    libnss3-tools \
    && rm -rf /var/lib/apt/lists/*

# Upgrade the image's own nodejs package to the October 2026 security release
# (drops the compromised eMudhra intermediate CA). Uses the image's signed
# NodeSource repo, so /usr/bin/node itself is replaced, not shadowed on PATH.
# Remove once a Playwright image built after 2026-10-21 ships >= this version.
ARG NODEJS_DEB_VERSION=24.22.1-1nodesource1
RUN set -e; \
    apt-get update; \
    apt-get install -y --no-install-recommends --allow-downgrades "nodejs=${NODEJS_DEB_VERSION}"; \
    apt-mark hold nodejs; \
    rm -rf /var/lib/apt/lists/*; \
    EXPECTED="v${NODEJS_DEB_VERSION%%-*}"; \
    for n in $(which -a node); do \
      echo "$n -> $($n -v)"; \
      [ "$($n -v)" = "$EXPECTED" ] || { echo "ERROR: $n is $($n -v), expected $EXPECTED"; exit 1; }; \
    done; \
    echo "Node $(node -v), npm $(npm -v)"

# =============================================================================
# Google Chrome installation for Safe Browsing support
# =============================================================================
# WHY: Chrome downloads local hash-prefix threat databases (UrlSoceng, UrlMalware)
#      at runtime using standard protection mode. These databases enable local URL
#      matching to block phishing/malware pages.
#      This is Chrome-only; Chromium lacks the required proprietary API keys.
#
# SUPPORTED ARCHITECTURES:
#   Chrome .deb packages are available for amd64 (x86_64) and arm64 (aarch64).
#   Other architectures will skip this step and Safe Browsing will not be available.
#
# TO ENABLE: Set env var GOOGLE_SAFE_BROWSING=1 when running the container.
# =============================================================================
# INTEGRITY (asgard-0006, 2026-10-09 scan): Chrome is installed from Google's
# signed apt repository, so apt verifies the package's GPG signature. The
# signing key itself is pinned by fingerprint: the build fails if the key
# served by dl.google.com is not Google's Linux package signing key.
ARG GOOGLE_LINUX_SIGNING_KEY_FPR=EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796
RUN ARCH="$(dpkg --print-architecture)"; \
    if [ "$ARCH" = "amd64" ] || [ "$ARCH" = "arm64" ]; then \
      set -e; \
      apt-get update && apt-get install -y --no-install-recommends gnupg ca-certificates && \
      wget -q -O /tmp/google.pub https://dl.google.com/linux/linux_signing_key.pub && \
      FPR="$(gpg --show-keys --with-colons /tmp/google.pub | awk -F: '$1=="fpr"{print $10; exit}')" && \
      if [ "$FPR" != "$GOOGLE_LINUX_SIGNING_KEY_FPR" ]; then \
        echo "ERROR: unexpected Google signing key fingerprint: $FPR"; exit 1; \
      fi && \
      gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg /tmp/google.pub && \
      echo "deb [arch=${ARCH} signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
        > /etc/apt/sources.list.d/google-chrome.list && \
      apt-get update && apt-get install -y --no-install-recommends google-chrome-stable && \
      rm -f /tmp/google.pub && rm -rf /var/lib/apt/lists/*; \
    else \
      echo "NOTICE: Skipping Chrome install (Safe Browsing unavailable on $ARCH)"; \
    fi

# Refresh the system CA trust store so Node.js (which reads the system bundle)
# also distrusts the compromised emSign roots. Ubuntu Noble's updated
# ca-certificates package (20260816+) removes them.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

# --- App code (changes here don't invalidate Chrome layers above) ---

# Environment variables for node and Playwright
ENV NODE_ENV=production
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="true"

# Add non-privileged user before app copy so ownership can be set during COPY.
# Also pre-create the Safe Browsing profile directory owned by `purple` so the
# warmup step below (which runs Chrome — Chrome refuses to launch as root
# without --no-sandbox) can write to it without a later root switch.
RUN groupadd -r purple && useradd -r -g purple purple && \
  mkdir -p /home/purple /app/oobee /data/chrome-profile && \
  chown purple:purple /home/purple /app /app/oobee /data /data/chrome-profile

WORKDIR /app/oobee

# Run app build steps as non-root to avoid a full recursive chown later.
USER purple

# Install dependencies first (cached unless package.json/package-lock.json change)
COPY --chown=purple:purple package.json package-lock.json ./
RUN npm install --omit=dev

# Install Playwright browsers no longer needed since we are using Google Chrome for Safe Browsing
# RUN npx playwright install chromium

# Copy source and compile TypeScript
COPY --chown=purple:purple . .
RUN npm run verify:sqlite
# Fail the image build if oobee doesn't compile, instead of shipping an image with no dist/cli.js.
RUN npm run build && node dist/cli.js --help > /dev/null

# Distrust the 8 compromised eMudhra intermediate CA certificates in Chrome's
# NSS database. Trust flag "p,p,p" = explicitly prohibited for SSL, email and
# code signing. This is an offline, build-time block — no runtime OCSP/CRL
# checks needed. EnableOnlineRevocationChecks is NOT used because it hangs in
# environments with TLS-intercepting proxies (corporate gateways, Cloudflare
# WARP/Gateway, Zscaler) where OCSP responders are unreachable.
# Certs sourced from https://emudhra.we-have-a-problem.com/proof.zip
# Already present at /app/oobee/certs/emudhra/ via the COPY . . above.
RUN set -eux; \
    NSSDB="$HOME/.local/share/pki/nssdb"; \
    mkdir -p "$NSSDB" "$HOME/.pki"; \
    certutil -d sql:"$NSSDB" -N --empty-password; \
    for pem in certs/emudhra/*.crt.pem; do \
      NICK="$(basename "$pem" .crt.pem)"; \
      certutil -d sql:"$NSSDB" -A -t "p,p,p" -n "$NICK" -i "$pem"; \
      echo "Distrusted: $NICK"; \
    done; \
    rm -rf "$HOME/.pki/nssdb"; \
    ln -s "$NSSDB" "$HOME/.pki/nssdb"; \
    chmod 700 "$HOME/.pki" "$HOME/.local/share/pki" "$NSSDB"; \
    chmod 600 "$NSSDB"/*; \
    echo "--- NSS DB contents ---"; \
    certutil -d sql:"$HOME/.pki/nssdb" -L

# Pre-warm Safe Browsing DB at build time so concurrent scans don't each
# trigger a 10 minutes warmup (or fight over a lock). The DB is baked into the image.
# Runs as `purple` (not root) so Chrome will launch — Chrome refuses to run as
# root without --no-sandbox, which we intentionally dropped from the warmup args.
RUN ARCH="$(dpkg --print-architecture)"; \
    if [ "$ARCH" = "amd64" ] || [ "$ARCH" = "arm64" ]; then \
      GOOGLE_SAFE_BROWSING=1 SB_PROFILE_DIR=/data/chrome-profile node scripts/warmup-safe-browsing.mjs --timeout 1200000; \
    else \
      echo "NOTICE: Skipping Safe Browsing warmup (unsupported architecture: $ARCH)"; \
    fi
