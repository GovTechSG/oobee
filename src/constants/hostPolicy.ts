// SSRF / egress host policy: which hosts and IP addresses a scan may reach.
// Moved out of common.ts unchanged; common.ts re-exports every name so existing
// imports keep working. This module imports nothing from the rest of oobee.

// Reject hostnames pointing at private, loopback, or link-local address
// space. Used to guard the recursive sitemap fetch against a hostile
// server listing ``http://169.254.169.254/latest/meta-data/...`` (cloud
// metadata) or ``http://127.0.0.1/...`` (loopback) as a child sitemap.
// Both IP literals and DNS names are handled: for names we resolve via
// the OS resolver and check every returned address. Failure to resolve
// is not fatal — the subsequent page.goto() will handle DNS errors —
// but if any resolved address falls in a blocked range we refuse.
//
// The ranges are split in two because they carry very different risk. A
// private-LAN or overlay-network address is a legitimate scan target — teams
// routinely scan staging and intranet sites, and reach them over Tailscale or
// a VPN — whereas loopback, link-local and metadata addresses only ever show
// up here as an SSRF pivot. Operators who need the former set
// OOBEE_ALLOW_INTERNAL_TARGETS=1; the latter stays refused either way, so no
// setting can point the scanner at a cloud metadata endpoint.
const ALWAYS_BLOCKED_ADDR_RANGES: string[] = [
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local + AWS/GCP/Azure metadata (169.254.169.254)
  '192.0.0.0/24', // IETF protocol assignments + Oracle Cloud legacy metadata (192.0.0.192)
  '0.0.0.0/8', // this-network
  // Alibaba Cloud's metadata endpoint sits inside the CGNAT block below, so it
  // needs pinning here to stay unreachable once CGNAT is unblocked.
  '100.100.100.200/32',
  '168.63.129.16/32', // Azure WireServer / platform endpoint (01a25fba-asgard-0003)
];
// Unblockable via OOBEE_ALLOW_INTERNAL_TARGETS. CGNAT is included because
// Tailscale assigns every tailnet node a 100.64.0.0/10 address — scanning a
// site over a tailnet is a normal workflow, not an SSRF attempt.
const PRIVATE_NETWORK_ADDR_RANGES: string[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
];
const allowsInternalTargets = (): boolean =>
  /^(1|true|yes)$/i.test(process.env.OOBEE_ALLOW_INTERNAL_TARGETS ?? '');
export const isIpv4Literal = (s: string): boolean =>
  /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every(o => Number(o) >= 0 && Number(o) <= 255);
const ipv4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
const ipv4InRange = (ip: string, cidr: string): boolean => {
  const [range, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(range) & mask);
};
export const isInternalIpv4 = (ip: string): boolean => {
  if (ALWAYS_BLOCKED_ADDR_RANGES.some(r => ipv4InRange(ip, r))) return true;
  if (allowsInternalTargets()) return false;
  return PRIVATE_NETWORK_ADDR_RANGES.some(r => ipv4InRange(ip, r));
};

// Expand an IPv6 address to its eight 16-bit groups. Matching on string
// prefixes instead is unsafe here: WHATWG URL rewrites ``[::ffff:127.0.0.1]``
// to ``[::ffff:7f00:1]``, so a v4-mapped metadata address would sail past any
// ``startsWith('::ffff:169.254.')`` style check.
const ipv6ToGroups = (addr: string): number[] | null => {
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const seg of part.split(':')) {
      if (seg.includes('.')) {
        if (!isIpv4Literal(seg)) return null;
        const o = seg.split('.').map(Number);
        out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        out.push(parseInt(seg, 16));
      }
    }
    return out;
  };
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
};

const groupsToIpv4 = (hi: number, lo: number): string =>
  `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

// IPv6 forms that reach (or are translated to) an embedded IPv4 address, so
// the v4 ranges and the escape hatch decide them: v4-mapped ::ffff:0:0/96,
// SIIT ::ffff:0:0:0/96, v4-compatible ::/96 (:: and ::1 excluded), NAT64
// 64:ff9b::/96 and 6to4 2002::/16.
const embeddedIpv4 = (g: number[]): string | null => {
  const zeroUpTo = (n: number) => g.slice(0, n).every(x => x === 0);
  if (zeroUpTo(5) && g[5] === 0xffff) return groupsToIpv4(g[6], g[7]);
  if (zeroUpTo(4) && g[4] === 0xffff && g[5] === 0) return groupsToIpv4(g[6], g[7]);
  if (zeroUpTo(6) && (g[6] !== 0 || g[7] > 1)) return groupsToIpv4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) {
    return groupsToIpv4(g[6], g[7]);
  }
  if (g[0] === 0x2002) return groupsToIpv4(g[1], g[2]);
  return null;
};

// 64:ff9b:1::/48 (RFC 8215) is a local-use NAT64 prefix, and where the IPv4
// address sits depends on the prefix length the operator chose.
const isLocalNat64 = (g: number[]): boolean => g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1;

export const isInternalIpv6 = (addr: string): boolean => {
  // Metadata (fd00:ec2::254 sits inside the ULA block below) stays refused
  // whatever OOBEE_ALLOW_INTERNAL_TARGETS says, as ALWAYS_BLOCKED does for v4.
  if (isMetadataIpv6(addr)) return true;
  const g = ipv6ToGroups(addr.toLowerCase());
  if (!g) return false;
  const v4 = embeddedIpv4(g);
  if (v4) return isInternalIpv4(v4);
  if (g.slice(0, 7).every(x => x === 0) && g[7] <= 1) return true; // :: and ::1
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  // fc00::/7 ULA, which is where Tailscale's fd7a:115c:a1e0::/48 tailnet
  // addresses live — so it follows the same opt-in as private IPv4 space.
  if ((g[0] & 0xfe00) === 0xfc00 || isLocalNat64(g)) return !allowsInternalTargets();
  return false;
};

// Narrower than isInternalOrLoopbackUrl: only link-local / cloud-metadata /
// this-network space. Operator-chosen entry URLs (custom flow) legitimately
// target localhost dev servers and intranet hosts, but nothing a user wants
// an accessibility report for lives in these ranges, so they are refused on
// every path regardless of OOBEE_ALLOW_INTERNAL_TARGETS / OOBEE_SSRF_PROTECTION.
const METADATA_ADDR_RANGES: string[] = [
  '169.254.0.0/16',
  '192.0.0.0/24',
  '0.0.0.0/8',
  '100.100.100.200/32',
  '168.63.129.16/32', // Azure WireServer / platform endpoint (01a25fba-asgard-0003)
];
const isMetadataIpv4 = (ip: string): boolean => METADATA_ADDR_RANGES.some(r => ipv4InRange(ip, r));
const isMetadataIpv6 = (addr: string): boolean => {
  const g = ipv6ToGroups(addr.toLowerCase());
  if (!g) return false;
  const v4 = embeddedIpv4(g);
  if (v4) return isMetadataIpv4(v4);
  // A /96 local-use prefix carries the address in the low 32 bits.
  if (isLocalNat64(g) && isMetadataIpv4(groupsToIpv4(g[6], g[7]))) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  // AWS IMDS IPv6 endpoint fd00:ec2::254
  return g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every(x => x === 0) && g[7] === 0x254;
};

// Classifies the IP the browser actually connected to (response.serverAddr()),
// for DNS-rebinding checks where only an address — not a URL — is available.
export const classifyServerAddress = (remoteIp: string): 'metadata' | 'internal' | 'public' => {
  const bare = remoteIp.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = isIpv4Literal(bare);
  if (v4 ? isMetadataIpv4(bare) : isMetadataIpv6(bare)) return 'metadata';
  if (v4 ? isInternalIpv4(bare) : isInternalIpv6(bare)) return 'internal';
  return 'public';
};

export async function isLinkLocalOrMetadataUrl(candidate: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const bare = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) return isMetadataIpv4(bare);
  if (bare.includes(':')) return isMetadataIpv6(bare);
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    return records.some(r =>
      r.family === 4 ? isMetadataIpv4(r.address) : isMetadataIpv6(r.address),
    );
  } catch {
    return false;
  }
}

// Classifies a URL's host with ONE DNS lookup (isLinkLocalOrMetadataUrl +
// isInternalOrLoopbackUrl did two). Same rules as those two:
//  - non-http(s) URLs: 'skip' (not network egress);
//  - localhost names: 'internal';
//  - IP literals: classified directly, no DNS;
//  - otherwise: any metadata answer -> 'metadata', any internal -> 'internal';
//  - DNS failure: 'public' (page.goto surfaces the error), as before.
export type UrlHostKind = 'skip' | 'metadata' | 'internal' | 'public';

export async function classifyUrlHost(candidate: string): Promise<UrlHostKind> {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return 'skip';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'skip';
  const lower = parsed.hostname.toLowerCase();
  if (!lower) return 'skip';
  if (lower === 'localhost' || lower.endsWith('.localhost')) return 'internal';
  const bare = lower.replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) {
    if (isMetadataIpv4(bare)) return 'metadata';
    return isInternalIpv4(bare) ? 'internal' : 'public';
  }
  if (bare.includes(':')) {
    if (isMetadataIpv6(bare)) return 'metadata';
    return isInternalIpv6(bare) ? 'internal' : 'public';
  }
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    let internal = false;
    for (const r of records) {
      const v4 = r.family === 4;
      if (v4 ? isMetadataIpv4(r.address) : isMetadataIpv6(r.address)) return 'metadata';
      if (v4 ? isInternalIpv4(r.address) : isInternalIpv6(r.address)) internal = true;
    }
    return internal ? 'internal' : 'public';
  } catch {
    return 'public';
  }
}

// Per-page memo of classifyUrlHost, keyed by hostname. One page's
// before-load check, redirect hops and final URL share a single lookup per
// host. Create one per page/navigation only: reusing it across pages would
// let a site rebind its DNS to an internal address after its first page.
export const makeHostKindCache = () => {
  const byHost = new Map<string, Promise<UrlHostKind>>();
  return (target: string): Promise<UrlHostKind> => {
    let key: string;
    try {
      const u = new URL(target);
      key = `${u.protocol}//${u.hostname.toLowerCase()}`;
    } catch {
      return Promise.resolve('skip');
    }
    let p = byHost.get(key);
    if (!p) {
      p = classifyUrlHost(target);
      byHost.set(key, p);
    }
    return p;
  };
};

// Egress decision from a host kind, pinned to whether the entry is internal.
export const isRefusedHostKind = (kind: UrlHostKind, entryIsInternal: boolean): boolean =>
  kind === 'metadata' || (kind === 'internal' && !entryIsInternal);

// asgard-0001: egress policy pinned to the operator-supplied entry URL.
// Returns true when navigating from `entryUrl` to `target` (e.g. via a
// redirect) would pivot into an address the operator did not choose:
//  - link-local / cloud-metadata: always refused.
//  - loopback / private ranges: refused unless the entry URL itself was
//    internal (OOBEE_ALLOW_INTERNAL_TARGETS=1 still lifts the private part).
// Non-http(s) targets (file:, about:, chrome-error:) are not network egress.
export async function isRefusedRedirectTarget(entryUrl: string, target: string): Promise<boolean> {
  let protocol: string;
  try {
    protocol = new URL(target).protocol;
  } catch {
    return false;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  const kind = await classifyUrlHost(target);
  if (kind === 'metadata') return true;
  if (kind !== 'internal') return false;
  return !(await isEntryInternal(entryUrl));
}

// Returns the IP the browser connected to, or null when it can't be trusted.
// Behind a proxy (Crawlee's local proxy-chain, the FAMILY_DNS / CF Worker
// SOCKS5 listener, HTTP_PROXY) Chromium reports the PROXY's address, e.g.
// 127.0.0.1:8877, which made every public page look internal. A direct
// connection reports the site's own port, so only trust the address when its
// port matches the response URL's port; otherwise rely on the hop checks.
export const getDirectServerAddr = async (
  response: { serverAddr: () => Promise<{ ipAddress: string; port: number } | null>; url: () => string } | null | undefined,
): Promise<string | null> => {
  if (!response) return null;
  const addr = await response.serverAddr().catch(() => null);
  if (!addr?.ipAddress) return null;
  let expectedPort: number;
  try {
    const u = new URL(response.url());
    expectedPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    return null;
  }
  return addr.port === expectedPort ? addr.ipAddress : null;
};

// Every URL a navigation touched: each redirect hop plus the final page URL.
export const getResponseHopUrls = (
  response: { request: () => { url: () => string; redirectedFrom: () => any } } | null | undefined,
  finalUrl?: string,
): string[] => {
  const hops = new Set<string>();
  let hop = response?.request();
  while (hop) {
    hops.add(hop.url());
    hop = hop.redirectedFrom();
  }
  if (finalUrl) hops.add(finalUrl);
  return [...hops];
};

// Proxy-safe replacement for "check the connected address": refuse if any
// redirect hop or the final URL is refused for this entry (fresh DNS lookup
// per hop, so a host rebound to an internal IP is caught), and also check the
// connected address when the connection was direct.
export async function isRefusedNavigation(
  entryUrl: string,
  response: any,
  finalUrl?: string,
): Promise<string | null> {
  // One lookup per distinct host across all hops, and the entry is
  // classified once (only needed if some hop is internal).
  const kindOf = makeHostKindCache();
  let entryInternal: boolean | undefined;
  for (const hopUrl of getResponseHopUrls(response, finalUrl)) {
    const kind = await kindOf(hopUrl);
    if (kind === 'metadata') return hopUrl;
    if (kind === 'internal') {
      if (entryInternal === undefined) entryInternal = await isEntryInternal(entryUrl);
      if (!entryInternal) return hopUrl;
    }
  }
  const ip = await getDirectServerAddr(response);
  if (ip && (await isRefusedServerAddrForEntry(entryUrl, ip))) return ip;
  return null;
}

// Same policy as isRefusedRedirectTarget, but for the IP actually connected
// to (response.serverAddr()) — the DNS-rebinding backstop.
export async function isRefusedServerAddrForEntry(
  entryUrl: string,
  remoteIp: string,
): Promise<boolean> {
  const kind = classifyServerAddress(remoteIp);
  if (kind === 'metadata') return true;
  if (kind === 'public') return false;
  return !(await isEntryInternal(entryUrl));
}

export async function isInternalOrLoopbackUrl(candidate: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const lower = host.toLowerCase();
  // RFC 6761 special names — cover before DNS.
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  // Strip IPv6 brackets so ``[::1]`` / ``[fe80::…]`` are recognised.
  const bare = lower.replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) return isInternalIpv4(bare);
  if (bare.includes(':')) return isInternalIpv6(bare);
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    for (const r of records) {
      if (r.family === 4 && isInternalIpv4(r.address)) return true;
      if (r.family === 6 && isInternalIpv6(r.address)) return true;
    }
  } catch {
    // DNS failure — let page.goto() surface the network error naturally.
    return false;
  }
  return false;
}

// Hostname -> verdict, so one scan's entry classification cannot be flipped
// mid-scan by a DNS answer that changes between lookups (rebinding).
const entryInternalVerdicts = new Map<string, boolean>();

// 01a25fba-asgard-0001: decides whether the operator's ENTRY URL is an intranet
// target, which unlocks internal egress for the whole scan. isInternalOrLoopbackUrl
// answers "any internal record means internal", the right bias for refusing a
// target but the wrong one here: the entry's DNS is controlled by the site
// owner, so a public site could unlock internal egress by adding a private
// record. A hostname counts as internal here only when EVERY resolved address
// is internal, and the verdict is pinned per hostname for the process. IP
// literals and localhost are the operator's own statement and need no DNS.
export async function isEntryInternal(candidate: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  const bare = lower.replace(/^\[|\]$/g, '');
  if (isIpv4Literal(bare)) return isInternalIpv4(bare);
  if (bare.includes(':')) return isInternalIpv6(bare);
  const pinned = entryInternalVerdicts.get(bare);
  if (pinned !== undefined) return pinned;
  try {
    const { lookup } = await import('dns/promises');
    const records = await lookup(bare, { all: true });
    const verdict =
      records.length > 0 &&
      records.every(r =>
        r.family === 4 ? isInternalIpv4(r.address) : r.family === 6 ? isInternalIpv6(r.address) : false,
      );
    entryInternalVerdicts.set(bare, verdict);
    return verdict;
  } catch {
    // DNS failure: let page.goto() surface the network error naturally.
    return false;
  }
}

// Carries the operator's entry verdict onto a redirect-adopted seed, so a later
// fresh DNS lookup (rebinding) cannot flip the scan to internal mode
// (01a26056-asgard-0002). It never escalates (01a26089-asgard-0002): a public
// verdict is pinned freely, but an internal entry's verdict is NOT copied onto
// the target. The target is classified on its own DNS answer (every address
// must be internal), so a public host reached from an internal entry cannot
// unlock loopback/RFC1918 egress.
// IP literals and localhost are classified without DNS and need no pin.
export async function pinRedirectTargetVerdict(entryUrl: string, target: string): Promise<void> {
  let host: string;
  try {
    host = new URL(target).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return;
  }
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return;
  if (isIpv4Literal(host) || host.includes(':')) return;
  if (!(await isEntryInternal(entryUrl))) {
    entryInternalVerdicts.set(host, false);
    return;
  }
  // isEntryInternal pins the target's own DNS-derived verdict.
  await isEntryInternal(target);
}
