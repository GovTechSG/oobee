// getProxyInfo.ts
// Cross-platform proxy detector for Playwright/Chromium with PAC + credentials + macOS Keychain support.
//
// Windows: WinINET registry (HKCU → HKLM)
// macOS: env vars first, then `scutil --proxy` (reads per-protocol usernames/passwords;
//         if password is missing, fetch it from Keychain via `/usr/bin/security`)
// Linux/others: env vars only
//
// Output precedence in proxyInfoToArgs():
//   1) pacUrl → ["--proxy-pac-url=<url>", ...bypass]
//   2) manual proxies → ["--proxy-server=...", ...bypass] (embeds creds if provided/available)
//   3) autoDetect → ["--proxy-auto-detect", ...bypass]

import os from 'os';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  startCfProxyWorker,
  isCfProxyWorkerConfigured,
  startFamilyDnsLocalProxy,
  isFamilyDnsLocalProxyConfigured,
  isFamilyDnsEnabled,
  type CfProxyWorker,
} from './cfProxyWorker.js';

export interface ProxyInfo {
  // http/https: host:port OR user:pass@host:port (no scheme)
  // socks: scheme://host:port OR scheme://user:pass@host:port (scheme preserved from ALL_PROXY)
  //        OR bare host:port when sourced from scutil (defaults to socks5:// on use)
  http?: string;
  https?: string;
  socks?: string;
  // PAC + autodetect
  pacUrl?: string;
  autoDetect?: boolean;
  // optional bypass list (semicolon-separated)
  bypassList?: string;
  // optional global credentials to embed (URL-encoded)
  username?: string;
  password?: string;
  // optional include-only list of domain patterns (from INCLUDE_PROXY env)
  includeList?: string[];
  // oobee's own CF_WORKER_PROXY / FAMILY_DNS tunnel (see cfProxyWorker.ts)
  localTunnel?: boolean;
}

export interface ProxySettings {
  server: string;
  username?: string;
  password?: string;
  bypass?: string;
}

// New discriminated union that the launcher can switch on
export type ProxyResolution =
  | { kind: 'manual'; settings: ProxySettings }   // Playwright proxy option
  | { kind: 'pac'; pacUrl: string; bypass?: string } // Use --proxy-pac-url
  | { kind: 'none' };    

/* ============================ helpers ============================ */

function stripScheme(u: string): string {
  return u.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
}
/**
 * Extract userinfo (username/password) from a proxy URL value.
 * Accepts either full URL ("http://user:pass@host:port") or scheme-less ("user:pass@host:port").
 * Returns the value with userinfo removed (scheme preserved if present) plus decoded creds.
 * Playwright's proxy.server option rejects embedded credentials, so they must be split out.
 */
function splitUserinfo(value: string): {
  value: string;
  username?: string;
  password?: string;
} {
  if (!value) return { value };
  const schemeMatch = value.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(.*)$/);
  const scheme = schemeMatch ? schemeMatch[1] : '';
  const rest = schemeMatch ? schemeMatch[2] : value;

  // userinfo ends at the first '@' before any '/'
  const pathStart = rest.indexOf('/');
  const searchEnd = pathStart === -1 ? rest.length : pathStart;
  const atIdx = rest.lastIndexOf('@', searchEnd - 1);
  if (atIdx === -1) return { value };

  const userinfo = rest.slice(0, atIdx);
  const remainder = rest.slice(atIdx + 1);
  const colonIdx = userinfo.indexOf(':');
  const rawUser = colonIdx === -1 ? userinfo : userinfo.slice(0, colonIdx);
  const rawPass = colonIdx === -1 ? '' : userinfo.slice(colonIdx + 1);

  const decode = (s: string) => {
    try { return decodeURIComponent(s); } catch { return s; }
  };
  const username = rawUser ? decode(rawUser) : undefined;
  const password = rawPass ? decode(rawPass) : undefined;

  return { value: `${scheme}${remainder}`, username, password };
}
function semiJoin(arr?: string[]): string | undefined {
  if (!arr) return undefined;
  const cleaned = arr.map(s => s.trim()).filter(Boolean);
  return cleaned.length ? cleaned.join(';') : undefined;
}
function readCredsFromEnv(): { username?: string; password?: string } {
  const username = process.env.PROXY_USERNAME || process.env.HTTP_PROXY_USERNAME || undefined;
  const password = process.env.PROXY_PASSWORD || process.env.HTTP_PROXY_PASSWORD || undefined;
  return { username, password };
}
function hasUserinfo(v: string | undefined): boolean {
  return !!(v && /@/.test(v.split('/')[0]));
}
function pick(map: Record<string, string>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = map[k];
    if (v && String(v).trim().length) return String(v).trim();
  }
  return undefined;
}
function extractHost(valueHostPort: string): string {
  // valueHostPort may be "user:pass@host:port" or "host:port"
  const noUser = valueHostPort.includes('@') ? valueHostPort.split('@', 2)[1] : valueHostPort;
  return noUser.split(':', 2)[0];
}

/* ============================ env (macOS + Linux) ============================ */

function parseEnvProxyCommon(): ProxyInfo | null {
  const http = process.env.HTTP_PROXY || process.env.http_proxy || '';
  const https = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const socks = process.env.ALL_PROXY || process.env.all_proxy || '';
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';

  const info: ProxyInfo = {};
  // Collect creds embedded in URL userinfo; env vars still win over them below.
  let urlUser: string | undefined;
  let urlPass: string | undefined;
  const captureCreds = (u?: string, p?: string) => {
    if (u && !urlUser) urlUser = u;
    if (p && !urlPass) urlPass = p;
  };

  if (http) {
    const parsed = splitUserinfo(http);
    captureCreds(parsed.username, parsed.password);
    info.http = stripScheme(parsed.value);
  }
  if (https) {
    const parsed = splitUserinfo(https);
    captureCreds(parsed.username, parsed.password);
    info.https = stripScheme(parsed.value);
  }
  if (socks) {
    const parsed = splitUserinfo(socks);
    captureCreds(parsed.username, parsed.password);
    info.socks = parsed.value; // keep original scheme so proxyInfoToResolution can use the right protocol
  }
  if (noProxy) info.bypassList = semiJoin(noProxy.split(/[,;]/));

  const { username, password } = readCredsFromEnv();
  const finalUser = username || urlUser;
  const finalPass = password || urlPass;
  if (finalUser) info.username = finalUser;
  if (finalPass) info.password = finalPass;

  return (info.http || info.https || info.socks || info.bypassList) ? info : null;
}

/* ============================ macOS Keychain ============================ */
/**
 * Try to read an Internet Password from macOS Keychain for a given host/account.
 * We intentionally avoid passing any user-controlled strings; host/account come from scutil.
 * Returns the password (raw) or undefined.
 */
export function keychainFindInternetPassword(host: string, account?: string): string | undefined {
  console.log("Attempting to find internet proxy password in macOS keychain...");

  // Only attempt on macOS, in an interactive session, or when explicitly allowed.
  if (process.platform !== 'darwin') return undefined;
  const allow = process.stdin.isTTY || process.env.ENABLE_KEYCHAIN_LOOKUP === '1';
  if (!allow) return undefined;

  const SECURITY_BIN = '/usr/bin/security';
  const OUTPUT_LIMIT = 64 * 1024; // 64 KiB

  // Verify absolute binary and realpath
  try {
    if (!fs.existsSync(SECURITY_BIN)) return undefined;
    const real = fs.realpathSync(SECURITY_BIN);
    if (real !== SECURITY_BIN) return undefined;
  } catch {
    return undefined;
  }

  // Minimal sanitized env (avoid proxy/env influence)
  const env = {
    PATH: '/usr/bin:/bin',
    http_proxy: '', https_proxy: '', all_proxy: '', no_proxy: '',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '',
    NODE_OPTIONS: '', NODE_PATH: '', DYLD_LIBRARY_PATH: '', LD_LIBRARY_PATH: '',
  } as NodeJS.ProcessEnv;

  const baseArgs = ['find-internet-password', '-s', host, '-w'];
  const args = account ? [...baseArgs, '-a', account] : baseArgs;

  // No timeout: allow user to respond to Keychain prompt
  const res = spawnSync(SECURITY_BIN, args, {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!res.error && res.status === 0 && res.stdout) {
    const out = res.stdout.slice(0, OUTPUT_LIMIT).replace(/\r?\n$/, '');
    return out || undefined;
  }

  // Retry without account if first try used one
  if (account) {
    const retry = spawnSync(SECURITY_BIN, baseArgs, {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!retry.error && retry.status === 0 && retry.stdout) {
      const out = retry.stdout.slice(0, OUTPUT_LIMIT).replace(/\r?\n$/, '');
      return out || undefined;
    }
  }

  // Common Keychain errors you may see in retry.stderr:
  // - "User interaction is not allowed." (Keychain locked / non-interactive / no UI permission)
  // - "The specified item could not be found in the keychain."
  return undefined;
}

/* ============================ macOS fallback (scutil) ============================ */

function parseMacScutil(): ProxyInfo | null {
  const out = spawnSync('/usr/sbin/scutil', ['--proxy'], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });
  if (out.error || !out.stdout) return null;

  const map: Record<string, string> = {};
  for (const line of out.stdout.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9]+)\s*:\s*(.+?)\s*$/);
    if (m) map[m[1]] = m[2];
  }

  const info: ProxyInfo = {};

  // PAC + autodetect
  if (map['ProxyAutoConfigEnable'] === '1' && map['ProxyAutoConfigURLString']) {
    info.pacUrl = map['ProxyAutoConfigURLString'].trim();
  }
  if (map['ProxyAutoDiscoveryEnable'] === '1') info.autoDetect = true;

  // Collect per-protocol creds (Apple keys vary by macOS version)
  const httpUser = pick(map, ['HTTPProxyUsername', 'HTTPUser', 'HTTPUsername']);
  let   httpPass = pick(map, ['HTTPProxyPassword', 'HTTPPassword']);
  const httpsUser = pick(map, ['HTTPSProxyUsername', 'HTTPSUser', 'HTTPSUsername']);
  let   httpsPass = pick(map, ['HTTPSProxyPassword', 'HTTPSPassword']);
  const socksUser = pick(map, ['SOCKSProxyUsername', 'SOCKSUser', 'SOCKSUsername']);
  let   socksPass = pick(map, ['SOCKSProxyPassword', 'SOCKSPassword']);

  // Manual proxies (always set host:port only; never include creds)
  if (map['HTTPEnable'] === '1' && map['HTTPProxy'] && map['HTTPPort']) {
    const hostPort = `${map['HTTPProxy']}:${map['HTTPPort']}`;
    info.http = hostPort;
    // If macOS has username but no password, try Keychain for this host/account
    if (httpUser && !httpPass) httpPass = keychainFindInternetPassword(extractHost(hostPort), httpUser);
  }

  if (map['HTTPSEnable'] === '1' && map['HTTPSProxy'] && map['HTTPSPort']) {
    const hostPort = `${map['HTTPSProxy']}:${map['HTTPSPort']}`;
    info.https = hostPort;
    if (httpsUser && !httpsPass) httpsPass = keychainFindInternetPassword(extractHost(hostPort), httpsUser);
  }

  if (map['SOCKSEnable'] === '1' && map['SOCKSProxy'] && map['SOCKSPort']) {
    const hostPort = `${map['SOCKSProxy']}:${map['SOCKSPort']}`;
    info.socks = hostPort;
    if (socksUser && !socksPass) socksPass = keychainFindInternetPassword(extractHost(hostPort), socksUser);
  }

  // Choose one set of creds to expose globally: prefer HTTP, else HTTPS, else SOCKS
  // (Do not overwrite if env already provided username/password.)
  if (!info.username && !info.password) {
    if (httpUser && httpPass) {
      info.username = httpUser;
      info.password = httpPass;
    } else if (httpsUser && httpsPass) {
      info.username = httpsUser;
      info.password = httpsPass;
    } else if (socksUser && socksPass) {
      info.username = socksUser;
      info.password = socksPass;
    }
  }

  // Bypass list
  let exceptions: string[] = [];
  if (map['ExceptionsList']) {
    const quoted = [...map['ExceptionsList'].matchAll(/"([^"]+)"/g)].map(m => m[1]);
    exceptions = quoted.length
      ? quoted
      : map['ExceptionsList'].replace(/[<>{}()]/g, ' ')
          .split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
  }
  if (map['ExcludeSimpleHostnames'] === '1' && !exceptions.includes('<local>')) exceptions.unshift('<local>');
  const bypassList = semiJoin(exceptions);
  if (bypassList) info.bypassList = bypassList;

  // If scutil did not provide creds anywhere, still allow env creds as global fallback
  if ((!info.username || !info.password)) {
    const envCreds = readCredsFromEnv();
    if (envCreds.username && envCreds.password) {
      info.username = info.username || envCreds.username;
      info.password = info.password || envCreds.password;
    }
  }

  return (info.pacUrl || info.http || info.https || info.socks || info.autoDetect || info.bypassList) ? info : null;
}

/* ============================ Windows (Registry only) ============================ */

// asgard-0004 (2026-10-10 re-scan): regExeCandidates() used to keep any
// candidate for which fs.existsSync(p) was true — existence only, not
// identity. An actor who can influence process.env.SystemRoot AND place a
// file at the resulting path could get spawnSync to execute an attacker
// binary (CWE-426/427). Harden the same way keychainFindInternetPassword
// already does on macOS: resolve the real path with fs.realpathSync and
// require it to land inside a hardcoded, attacker-uninfluenced trusted root
// (the real C:\Windows, discovered independently via GetWindowsDirectory-
// equivalent env candidates and known-fixed fallback), not just under
// whatever SystemRoot happens to say right now.
//
// asgard-0001 (2026-10-12 re-scan): the previous version of this guard
// pushed fs.realpathSync(process.env.SystemRoot) into candidateRoots, which
// made the "trusted root" set itself derived from the attacker-controlled
// env var — defeating the whole point. If SystemRoot pointed at an
// attacker-writable directory, realpathSync would resolve it to that same
// directory, the containment check would trivially pass, and a planted
// System32\reg.exe would be accepted. Do NOT widen the trusted-root set with
// SystemRoot at all; only ever trust the hardcoded, literal Windows system
// directories below. This still finds the real reg.exe on every standard
// Windows install (the system drive is always C: in practice for this
// check), and correctly refuses a SystemRoot pointed anywhere else.
const TRUSTED_WINDOWS_ROOTS = ['C:\\Windows', 'C:\\WINDOWS', 'c:\\windows'];

function isUnderTrustedWindowsRoot(realPath: string): boolean {
  const lower = realPath.toLowerCase();
  return TRUSTED_WINDOWS_ROOTS.some(root => lower.startsWith(`${root.toLowerCase()}\\`));
}

function regExeCandidates(): string[] {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const sys32 = path.join(root, 'System32', 'reg.exe');
  const syswow64 = path.join(root, 'SysWOW64', 'reg.exe');
  const sysnative = path.join(root, 'Sysnative', 'reg.exe'); // for 32-bit node on 64-bit OS
  const set = new Set([sysnative, sys32, syswow64]);
  return [...set].filter(p => {
    if (!p || !fs.existsSync(p)) return false;
    try {
      const real = fs.realpathSync(p);
      // Must resolve to a file literally named reg.exe (case-insensitive) —
      // guards against a symlink/junction swapping the binary — and must
      // live under a trusted, hardcoded Windows system directory (never
      // widened by SystemRoot — see asgard-0001 note above).
      return path.basename(real).toLowerCase() === 'reg.exe' && isUnderTrustedWindowsRoot(real);
    } catch {
      return false;
    }
  });
}
function execReg(args: string[]): string | null {
  for (const exe of regExeCandidates()) {
    const out = spawnSync(exe, args, {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      // asgard-0004: minimal sanitized env, same rationale as the macOS
      // keychain spawn — don't let proxy/env vars influence reg.exe's own
      // behavior (e.g. via *_proxy affecting some reg.exe plugin/shim).
      env: {
        PATH: 'C:\\Windows\\System32;C:\\Windows',
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      } as NodeJS.ProcessEnv,
    });
    if (!out.error && out.stdout) return out.stdout;
  }
  return null;
}


type WinVals = {
  ProxyEnable?: string;
  ProxyServer?: string;
  ProxyOverride?: string;
  AutoConfigURL?: string;
  AutoDetect?: string;
};

function readRegVals(hiveKey: string): WinVals | null {
  const stdout = execReg(['query', hiveKey]);
  if (!stdout) return null;

  const take = (name: string) => {
    const m = stdout.match(new RegExp(`\\s${name}\\s+REG_\\w+\\s+(.+)$`, 'mi'));
    return m ? m[1].trim() : '';
  };

  return {
    ProxyEnable:   take('ProxyEnable'),
    ProxyServer:   take('ProxyServer'),
    ProxyOverride: take('ProxyOverride'),
    AutoConfigURL: take('AutoConfigURL'),
    AutoDetect:    take('AutoDetect'),
  };
}

function parseWindowsRegistry(): ProxyInfo | null {
  const HKCU = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const HKLM = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

  const cu = readRegVals(HKCU);
  const lm = readRegVals(HKLM);
  const v = cu || lm;
  if (!v) return null;

  const info: ProxyInfo = {};
  const enabledManual = !!v.ProxyEnable && v.ProxyEnable !== '0' && v.ProxyEnable.toLowerCase() !== '0x0';
  const enabledAuto   = !!v.AutoDetect && v.AutoDetect !== '0' && v.AutoDetect.toLowerCase() !== '0x0';
  const anyEnabled    = enabledManual || enabledAuto || !!v.AutoConfigURL;

  // PAC + autodetect (only when something is actually enabled)
  if (v.AutoConfigURL) info.pacUrl = v.AutoConfigURL.trim(); // PAC stands on its own
  if (enabledAuto) info.autoDetect = true;                    // autodetect still gated

  // Manual proxies
  if (enabledManual && v.ProxyServer) {
    const s = v.ProxyServer.trim();
    if (s.includes('=')) {
      for (const part of s.split(/[,;]/)) {
        const [proto, addr] = part.split('=');
        if (!proto || !addr) continue;
        const p = proto.trim().toLowerCase();
        const a = stripScheme(addr.trim());
        if (p === 'http') info.http = a;
        else if (p === 'https') info.https = a;
        else if (p === 'socks' || p === 'socks5') info.socks = a;
      }
    } else {
      const a = stripScheme(s);
      info.http = a;
      info.https = a;
    }
  }

  // Bypass list
  if (anyEnabled && v.ProxyOverride) info.bypassList = semiJoin(v.ProxyOverride.split(/[,;]/));

  // Env creds as global fallback (Windows does not store proxy creds in ProxyServer)
  const { username, password } = readCredsFromEnv();
  if (username && password) { info.username = username; info.password = password; }

  return (info.pacUrl || info.http || info.https || info.socks || info.autoDetect || info.bypassList) ? info : null;
}

/* ============================ Public API ============================ */

const localTunnelSettings = new WeakSet<ProxySettings>();

// oobee's own tunnel refuses internal targets itself (see cfProxyWorker.ts).
export const isLocalTunnelProxy = (settings: ProxySettings): boolean =>
  localTunnelSettings.has(settings);

// Read the local tunnel address lazily: the listener may still be binding when
// getProxyInfo runs at module load, and can land on a fallback port.
const localTunnelInfo = (proxy: CfProxyWorker): ProxyInfo => ({
  get http() {
    return proxy.server.replace(/^http:\/\//, '');
  },
  username: proxy.username,
  password: proxy.password,
  localTunnel: true,
});

export function getProxyInfo(): ProxyInfo | null {
  // Cloudflare Worker proxy takes precedence over all other proxy detection.
  // Starts a local authenticated tunnel and points Chromium at it; the tunnel
  // itself handles bypass IPs by connecting directly (see cfProxyWorker.ts).
  //
  // If FAMILY_DNS is set without CF_WORKER_PROXY, start a local
  // proxy that enforces Family DoH filtering and forwards directly. When both
  // are set, the worker path already applies Family DoH pre-resolution.
  let info: ProxyInfo | null;
  if (isCfProxyWorkerConfigured()) {
    const cf = startCfProxyWorker();
    info = cf ? localTunnelInfo(cf) : null;
  } else if (isFamilyDnsLocalProxyConfigured()) {
    const fam = startFamilyDnsLocalProxy();
    info = fam ? localTunnelInfo(fam) : null;
  } else {
    const plat = os.platform();
    if (plat === 'win32') info = parseEnvProxyCommon() || parseWindowsRegistry();
    else if (plat === 'darwin') info = parseEnvProxyCommon() || parseMacScutil();
    else info = parseEnvProxyCommon(); // Linux/others
  }

  // Apply INCLUDE_PROXY env: semicolon-separated domain globs that SHOULD use the proxy
  const includeProxy = process.env.INCLUDE_PROXY;
  if (includeProxy && info) {
    const patterns = includeProxy
      .split(/[,;]/)
      .map(s => s.trim())
      .filter(Boolean);
    if (patterns.length > 0) {
      // INCLUDE_PROXY and NO_PROXY are mutually exclusive; INCLUDE_PROXY takes precedence
      const noProxy = process.env.NO_PROXY || process.env.no_proxy;
      if (noProxy || info.bypassList) {
        console.warn(
          'INCLUDE_PROXY is set — ignoring NO_PROXY / bypass list. ' +
          'These two settings cannot be mixed; INCLUDE_PROXY takes precedence.',
        );
        info.bypassList = undefined;
      }
      info.includeList = patterns;
    }
  }

  return info;
}

/**
 * Convert a glob-style domain pattern (e.g. *.example.com) to a regex source string.
 */
function domainPatternToRegex(pattern: string): string {
  // Escape dots, replace * with [^.]* or .* depending on position
  // *.example.com → match any subdomain of example.com
  let escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape regex specials except *
    .replace(/\*/g, '.*'); // convert glob * to regex .*
  return `^${escaped}$`;
}

/**
 * Build a PAC script that routes only includeList domains through the given proxy,
 * and returns DIRECT for everything else.
 */
function buildIncludeOnlyPac(proxyServer: string, includeList: string[]): string {
  // proxyServer is like "http://host:port" or "socks5://host:port"
  let pacProxy: string;
  if (proxyServer.startsWith('socks5://')) {
    pacProxy = `SOCKS5 ${proxyServer.replace('socks5://', '')}`;
  } else if (proxyServer.startsWith('socks://') || proxyServer.startsWith('socks4://')) {
    pacProxy = `SOCKS ${proxyServer.replace(/^socks[4]?:\/\//, '')}`;
  } else {
    // http:// or https:// → PROXY host:port
    pacProxy = `PROXY ${proxyServer.replace(/^https?:\/\//, '')}`;
  }

  // Build JS conditions using shExpMatch (built-in PAC function that supports glob patterns)
  const conditions = includeList
    .map(pattern => `shExpMatch(host, ${JSON.stringify(pattern)})`)
    .join(' || ');

  const pac = [
    'function FindProxyForURL(url, host) {',
    `  if (${conditions}) {`,
    `    return ${JSON.stringify(pacProxy)};`,
    '  }',
    '  return "DIRECT";',
    '}',
  ].join('\n');

  return pac;
}

/**
 * Convert an info.socks value to a full proxy server URL.
 * When the value already carries a scheme (e.g. ALL_PROXY=http://..., socks4://...),
 * it is used as-is. Bare host:port values (from scutil) default to socks5://.
 */
function toSocksServer(socks: string): string {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(socks) ? socks : `socks5://${socks}`;
}

export function proxyInfoToResolution(info: ProxyInfo | null): ProxyResolution {
  if (!info) return { kind: 'none' };

  // oobee's own tunnel applies INCLUDE_PROXY and Family DoH itself and needs
  // credentials, which a PAC script cannot carry, so it always goes manual.
  if (info.localTunnel && info.http) {
    const settings: ProxySettings = {
      server: `http://${info.http}`,
      username: info.username,
      password: info.password,
    };
    localTunnelSettings.add(settings);
    return { kind: 'manual', settings };
  }

  // If INCLUDE_PROXY is set, generate a PAC that only proxies the listed domains.
  //
  // Exception: when FAMILY_DNS is enabled, the local SOCKS5 proxy must see
  // every hostname so Family DoH filtering applies universally. An include-only
  // PAC would return DIRECT for non-listed hosts and defeat the filter. In that
  // case we send all traffic through the local SOCKS5, and INCLUDE_PROXY is
  // applied inside the SOCKS5 handler to decide worker-tunnel vs. direct-forward.
  if (info.includeList && info.includeList.length > 0) {
    if (isFamilyDnsEnabled() && info.socks) {
      return { kind: 'manual', settings: {
        server: toSocksServer(info.socks),
        username: info.username,
        password: info.password,
      }};
    }

    // Determine the proxy server string
    let proxyServer: string | undefined;
    if (info.http) proxyServer = `http://${info.http}`;
    else if (info.https) proxyServer = `http://${info.https}`;
    else if (info.socks) proxyServer = toSocksServer(info.socks);

    if (proxyServer) {
      // If credentials exist, embed them for the manual proxy auth
      // PAC scripts themselves don't carry auth, but Playwright's proxy option can
      // We use PAC for routing, and if creds are needed, Playwright will prompt or
      // we set them via the proxy option. Unfortunately Playwright doesn't allow
      // proxy.username with a PAC, so we embed in the launch arg and rely on
      // Chromium's built-in auth handler for proxy auth challenges.
      const pac = buildIncludeOnlyPac(proxyServer, info.includeList);
      const pacDataUrl = `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac).toString('base64')}`;
      return { kind: 'pac', pacUrl: pacDataUrl, bypass: info.bypassList };
    }

    // No direct proxy server was found — the configured proxy is PAC-based or auto-detect only.
    // INCLUDE_PROXY needs a concrete server address to build a routing PAC script, so it cannot
    // be applied here. Warn and fall through to use the existing PAC/autodetect as-is.
    console.warn(
      'INCLUDE_PROXY is set but no direct proxy server address was found. ' +
      'INCLUDE_PROXY requires HTTP_PROXY, HTTPS_PROXY, or ALL_PROXY to be set with a direct ' +
      'server address; it cannot be applied to a PAC URL or auto-detect proxy. ' +
      'INCLUDE_PROXY will be ignored.',
    );
  }

  // Prefer manual proxies first (these work with Playwright's proxy option)
  if (info.http) {
    return { kind: 'manual', settings: {
      server: `http://${info.http}`,
      username: info.username,
      password: info.password,
      bypass: info.bypassList,
    }};
  }
  if (info.https) {
    return { kind: 'manual', settings: {
      server: `http://${info.https}`,
      username: info.username,
      password: info.password,
      bypass: info.bypassList,
    }};
  }
  if (info.socks) {
    return { kind: 'manual', settings: {
      server: toSocksServer(info.socks),
      username: info.username,
      password: info.password,
      bypass: info.bypassList,
    }};
  }

  // PAC → handle via Chromium args; do NOT try proxy.server = 'pac+...'
  if (info.pacUrl) {
    // Minor hardening: prefer 127.0.0.1 over localhost for loopback PAC
    const pacUrl = info.pacUrl.replace('://localhost', '://127.0.0.1');
    return { kind: 'pac', pacUrl, bypass: info.bypassList };
  }

  // Auto-detect not supported directly
  return { kind: 'none' };
}
