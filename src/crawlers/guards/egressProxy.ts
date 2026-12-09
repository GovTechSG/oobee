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

const VERDICT_TTL_MS = 30_000;
const MAX_VERDICTS = 1000;

// Names the operator proxy will resolve are checked against local DNS. There is
// no lookup timeout: failing open on a slow answer would let a slow
// authoritative server skip the check. Verdicts are cached briefly so a host
// whose DNS only answers behind the proxy pays the resolver timeout once.
const createUpstreamNameCheck = (entryIsInternal: boolean) => {
  const verdicts = new Map<string, { at: number; refused: Promise<boolean> }>();
  return (hostname: string): Promise<boolean> => {
    const now = Date.now();
    const cached = verdicts.get(hostname);
    if (cached && now - cached.at < VERDICT_TTL_MS) return cached.refused;
    if (verdicts.size >= MAX_VERDICTS) verdicts.clear();
    const refused = dns.promises
      .lookup(hostname, { all: true })
      .then(answers => answers.some(a => isRefusedPdfEgressAddress(a.address, entryIsInternal)))
      .catch(() => false);
    verdicts.set(hostname, { at: now, refused });
    return refused;
  };
};

const startServer = (entryIsInternal: boolean, upstream?: ProxySettings): Promise<string> => {
  const { dnsLookup } = createPdfEgressGuards(entryIsInternal);
  const direct = { dnsLookup: dnsLookup as unknown as typeof dns.lookup };
  const bypassed = createBypassMatcher(upstream?.bypass);
  const upstreamProxyUrl = upstream && toUpstreamProxyUrl(upstream);
  const refusedName = createUpstreamNameCheck(entryIsInternal);
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    prepareRequestFunction: async ({ hostname, port }) => {
      const bare = hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(bare) && isRefusedPdfEgressAddress(bare, entryIsInternal)) throw refuse(hostname);
      if (!upstreamProxyUrl || bypassed(bare, port)) return direct;
      // A name this host cannot resolve is left to the operator proxy (e.g.
      // DNS that only answers behind it).
      if (!net.isIP(bare) && (await refusedName(bare.toLowerCase()))) throw refuse(hostname);
      return { upstreamProxyUrl };
    },
  });
  tagProxyErrorResponses(server.server);
  return server.listen().then(() => {
    server.server.unref();
    return `http://127.0.0.1:${server.port}`;
  });
};

const servers = new Map<string, Promise<string>>();

// Every browser connection (redirect hops, workers and out-of-process frames
// included) goes through a local proxy-chain server that applies the egress
// policy to IP-literal targets and to every DNS answer.
export const getEgressProxyUrl = (
  entryIsInternal: boolean,
  upstream?: ProxySettings,
): Promise<string> => {
  const key = JSON.stringify([
    entryIsInternal,
    upstream?.server,
    upstream?.username,
    upstream?.password,
    upstream?.bypass,
  ]);
  let url = servers.get(key);
  if (!url) {
    url = startServer(entryIsInternal, upstream);
    servers.set(key, url);
  }
  return url;
};

// A manual operator proxy is chained behind the egress proxy, which applies its
// bypass list. oobee's own tunnel already refuses internal targets, and PAC is
// evaluated inside Chromium, so both are left alone.
export const withEgressProxy = async (
  launchOptions: LaunchOptions,
  entryIsInternal: boolean,
): Promise<LaunchOptions> => {
  if (launchOptions.args?.some(a => a.startsWith('--proxy-pac-url='))) return launchOptions;
  const upstream = launchOptions.proxy;
  if (upstream && isLocalTunnelProxy(upstream)) return launchOptions;
  return { ...launchOptions, proxy: { server: await getEgressProxyUrl(entryIsInternal, upstream) } };
};
