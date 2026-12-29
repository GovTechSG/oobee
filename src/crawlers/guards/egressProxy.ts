import { randomBytes, timingSafeEqual } from 'crypto';
import dns from 'dns';
import net from 'net';
import type { LaunchOptions } from 'playwright';
import { RequestError, Server } from 'proxy-chain';
import { isLocalTunnelProxy, type ProxySettings } from '../../proxyService.js';
import { createPdfEgressGuards, isRefusedPdfEgressAddress } from '../pdfScanFunc.js';
import { EGRESS_ERROR_HEADER, tagProxyErrorResponses } from './proxyErrorResponses.js';

export { EGRESS_ERROR_HEADER, egressProxyNetError } from './proxyErrorResponses.js';

const refuse = (hostname: string) =>
  new RequestError(`Refused egress to ${hostname}`, 403, {
    [EGRESS_ERROR_HEADER]: 'ERR_BLOCKED_BY_CLIENT',
  });

const globToRegExp = (glob: string) =>
  new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');

// Chromium --proxy-bypass-list semantics (host globs, optional scheme/port,
// IP literals, CIDR ranges, <local>), so routing matches what Chromium did
// when it talked to the operator proxy directly.
export const createBypassMatcher = (bypass: string | undefined) => {
  const rules: ((host: string, port: number) => boolean)[] = [];
  for (const raw of (bypass ?? '').split(/[,;\s]+/)) {
    let entry = raw.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    if (!entry || entry === '<-loopback>') continue;
    if (entry === '<local>') {
      rules.push(host => !host.includes('.') && !net.isIP(host));
      continue;
    }
    const cidr = entry.match(/^\[?([0-9a-f.:]+)\]?\/(\d+)$/);
    if (cidr && net.isIP(cidr[1])) {
      const family = net.isIPv6(cidr[1]) ? 'ipv6' : 'ipv4';
      const list = new net.BlockList();
      list.addSubnet(cidr[1], Number(cidr[2]), family);
      rules.push(host => net.isIP(host) !== 0 && list.check(host, net.isIPv6(host) ? 'ipv6' : 'ipv4'));
      continue;
    }
    let port = 0;
    const withPort = entry.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    if (withPort) {
      [, entry] = withPort;
      port = Number(withPort[2]);
    }
    entry = entry.replace(/^\[|\]$/g, '');
    if (entry.startsWith('.')) entry = `*${entry}`;
    const pattern = globToRegExp(entry);
    rules.push((host, p) => (!port || port === p) && pattern.test(host));
  }
  return (host: string, port: number) => rules.some(rule => rule(host.toLowerCase(), port));
};

const toUpstreamProxyUrl = ({ server, username, password }: ProxySettings) => {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `http://${server}`);
  if (username) {
    url.username = encodeURIComponent(username);
    url.password = encodeURIComponent(password ?? '');
  }
  return url.href.replace(/\/$/, '');
};

const unresolved = (hostname: string) =>
  new RequestError(`Could not resolve ${hostname}`, 404, {
    [EGRESS_ERROR_HEADER]: 'ERR_NAME_NOT_RESOLVED',
  });

const allowUnresolvedUpstreamNames = () =>
  /^(1|true|yes)$/i.test(process.env.OOBEE_ALLOW_UNRESOLVED_UPSTREAM_NAMES ?? '');

type UpstreamTarget = { address: string } | { refused: true } | { unresolved: true };

const TARGET_TTL_MS = 30_000;
const MAX_TARGETS = 1000;

// Names bound for the operator proxy are resolved here and the proxy is sent
// the checked address, so it cannot resolve them again to somewhere else.
// There is no lookup timeout: failing open on a slow answer would let a slow
// authoritative server skip the check.
const createUpstreamResolver = (entryIsInternal: boolean) => {
  const targets = new Map<string, { at: number; target: Promise<UpstreamTarget> }>();
  return (hostname: string): Promise<UpstreamTarget> => {
    const now = Date.now();
    const cached = targets.get(hostname);
    if (cached && now - cached.at < TARGET_TTL_MS) return cached.target;
    if (targets.size >= MAX_TARGETS) targets.clear();
    const target = dns.promises.lookup(hostname, { all: true }).then(
      (answers): UpstreamTarget => {
        if (answers.length === 0) return { unresolved: true };
        if (answers.some(a => isRefusedPdfEgressAddress(a.address, entryIsInternal))) return { refused: true };
        return { address: answers[0].address };
      },
      (): UpstreamTarget => ({ unresolved: true }),
    );
    targets.set(hostname, { at: now, target });
    return target;
  };
};

// proxy-chain builds the upstream CONNECT line and the forwarded request line
// from request.url; the Host header (and TLS SNI inside a tunnel) keep the name.
const pinTarget = (request: { url?: string }, address: string, port: number, isHttp: boolean) => {
  const host = net.isIPv6(address) ? `[${address}]` : address;
  if (isHttp) {
    const url = new URL(request.url ?? '');
    url.hostname = host;
    request.url = url.href;
  } else {
    request.url = `${host}:${port}`;
  }
};

type EgressProxyEndpoint = { server: string; username?: string; password?: string };

const sameSecret = (given: string | undefined, expected: string): boolean => {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

// When the operator proxy has credentials, the listener demands per-process
// ones (Playwright supplies them) so another local process cannot borrow them.
// Only then: Chromium never answers a 407 for an image, so images loaded
// before any other request would fail, as they did against such a proxy directly.
const startServer = (entryIsInternal: boolean, upstream?: ProxySettings): Promise<EgressProxyEndpoint> => {
  const local = upstream?.username
    ? { username: randomBytes(12).toString('base64url'), password: randomBytes(24).toString('base64url') }
    : undefined;
  const { dnsLookup } = createPdfEgressGuards(entryIsInternal);
  const direct = { dnsLookup: dnsLookup as unknown as typeof dns.lookup };
  const bypassed = createBypassMatcher(upstream?.bypass);
  // INCLUDE_PROXY: only matching hosts use the operator proxy, the rest go direct.
  const includePatterns = (upstream?.include ?? []).map(g => globToRegExp(g.toLowerCase()));
  const notIncluded = (host: string) =>
    includePatterns.length > 0 && !includePatterns.some(p => p.test(host.toLowerCase()));
  const upstreamProxyUrl = upstream && toUpstreamProxyUrl(upstream);
  const resolveUpstream = createUpstreamResolver(entryIsInternal);
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    prepareRequestFunction: async ({ request, hostname, port, isHttp, username, password }) => {
      if (local && (!sameSecret(username, local.username) || !sameSecret(password, local.password))) {
        return { requestAuthentication: true, failMsg: 'Proxy credentials required' };
      }
      const bare = hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(bare) && isRefusedPdfEgressAddress(bare, entryIsInternal)) throw refuse(hostname);
      if (!upstreamProxyUrl || bypassed(bare, port) || notIncluded(bare)) return direct;
      if (!net.isIP(bare)) {
        const target = await resolveUpstream(bare.toLowerCase());
        if ('refused' in target) throw refuse(hostname);
        if ('address' in target) pinTarget(request, target.address, port, isHttp);
        // Opt-in for names only the operator proxy can resolve; that proxy
        // must then refuse internal targets itself.
        else if (!allowUnresolvedUpstreamNames()) throw unresolved(hostname);
      }
      return { upstreamProxyUrl };
    },
  });
  tagProxyErrorResponses(server.server);
  return server.listen().then(() => {
    server.server.unref();
    return { server: `http://127.0.0.1:${server.port}`, ...local };
  });
};

const servers = new Map<string, Promise<EgressProxyEndpoint>>();

// Every browser connection (redirect hops, workers and out-of-process frames
// included) goes through a local proxy-chain server that applies the egress
// policy to IP-literal targets and to every DNS answer.
export const getEgressProxy = (
  entryIsInternal: boolean,
  upstream?: ProxySettings,
): Promise<EgressProxyEndpoint> => {
  const key = JSON.stringify([
    entryIsInternal,
    upstream?.server,
    upstream?.username,
    upstream?.password,
    upstream?.bypass,
    upstream?.include,
  ]);
  let endpoint = servers.get(key);
  if (!endpoint) {
    endpoint = startServer(entryIsInternal, upstream);
    servers.set(key, endpoint);
  }
  return endpoint;
};

// A manual operator proxy is chained behind the egress proxy, which applies its
// bypass list and INCLUDE_PROXY list. oobee's own tunnel already refuses
// internal targets, so it is left alone.
export const withEgressProxy = async (
  launchOptions: LaunchOptions,
  entryIsInternal: boolean,
): Promise<LaunchOptions> => {
  const upstream = launchOptions.proxy;
  if (upstream && isLocalTunnelProxy(upstream)) return launchOptions;
  return { ...launchOptions, proxy: await getEgressProxy(entryIsInternal, upstream) };
};
