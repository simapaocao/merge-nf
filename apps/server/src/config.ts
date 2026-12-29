import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { isLoopbackHostname, normalizeBrowserBaseUrl, parseHttpBase } from '@nf-hub/protocol';
import { fail } from './errors';

type Env = Record<string, string | undefined>;
const loopback = (host: string) => ['127.0.0.1','::1','[::1]'].includes(host);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

export function matchPeerPattern(rawPeer: string | undefined, pattern: string): boolean {
  const ip = (rawPeer || '').replace(/^::ffff:/i, '');
  if (!ip) return false;
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (!trimmed.includes('/')) {
    return ip.toLowerCase() === trimmed.replace(/^::ffff:/i, '').toLowerCase();
  }
  const [netRaw, bitsRaw] = trimmed.split('/');
  if (!netRaw || !bitsRaw || !/^\d+$/.test(bitsRaw)) return false;
  const bits = Number(bitsRaw);
  const netInt = ipv4ToInt(netRaw);
  const ipInt = ipv4ToInt(ip);
  if (netInt === null || ipInt === null || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = (~0 << (32 - bits)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

export function parsePeerAllowlist(raw: string | undefined): string[] {
  if (!raw?.trim()) return ['127.0.0.1', '::1'];
  const items = raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  for (const item of items) {
    if (item.includes('/')) {
      const [net, bits] = item.split('/');
      if (!net || !bits || isIP(net) !== 4 || !/^\d+$/.test(bits) || Number(bits) < 0 || Number(bits) > 32) {
        throw new Error('Invalid MCP_ALLOWED_PEERS CIDR entry');
      }
      if (Number(bits) === 0) throw new Error('MCP_ALLOWED_PEERS refuses /0 wildcard');
    } else if (isIP(item) === 0 || ['0.0.0.0', '::'].includes(item)) {
      throw new Error('Invalid MCP_ALLOWED_PEERS IP entry');
    }
  }
  return items;
}

export function readServiceTokensFile(filePath: string): string[] {
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  const fd = openSync(filePath, flags);
  let raw: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error('MCP_SERVICE_TOKEN_FILE must be a regular file <= 4096 bytes');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('MCP_SERVICE_TOKEN_FILE permissions must be 0600 on Unix');
    }
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  const tokens = raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 2) throw new Error('MCP_SERVICE_TOKEN_FILE must contain 1 or 2 tokens');
  for (const token of tokens) {
    if (token.length < 32 || token.length > 256) throw new Error('MCP service token must be 32..256 characters');
  }
  return tokens;
}

export const DEFAULT_NF_LIVE_CHECK_INTERVAL_MS = 12 * 3600 * 1000;

export function databasePath(env: Env = process.env): string { return resolve(env.DATABASE_PATH || '.data/hub.sqlite'); }
export function readConfig(env: Env = process.env) {
  if (!env.PUBLIC_URL) throw new Error('Set PUBLIC_URL to the canonical HTTPS origin');
  const url = parseHttpBase(env.PUBLIC_URL);
  const bindHost = env.BIND_HOST || '127.0.0.1';
  const port = Number(env.PORT || 17900);
  if (url.pathname !== '/' || !Number.isInteger(port) || port < 1 || port > 65535 || isIP(bindHost) === 0) throw new Error('Invalid public origin or listen address');
  if (env.DEV_HTTP !== undefined && !['0','1'].includes(env.DEV_HTTP)) throw new Error('DEV_HTTP must be 0 or 1');
  const devHttp = env.DEV_HTTP === '1';
  if (devHttp && (env.NODE_ENV === 'production' || url.protocol !== 'http:' || !isLoopbackHostname(url.hostname) || !loopback(bindHost))) throw new Error('DEV_HTTP requires a loopback development origin and bind address');
  if (!devHttp && url.protocol !== 'https:') throw new Error('Production PUBLIC_URL must be HTTPS');
  const certFile = env.TLS_CERT_FILE, keyFile = env.TLS_KEY_FILE, proxyIp = env.TRUSTED_PROXY_IP;
  if (!!certFile !== !!keyFile || (devHttp && (certFile || proxyIp)) || (certFile && proxyIp)) throw new Error('Choose direct TLS, trusted TLS proxy or loopback development');
  if (proxyIp && (!isIP(proxyIp) || ['0.0.0.0','::'].includes(proxyIp))) throw new Error('TRUSTED_PROXY_IP must be one immediate proxy peer address');
  if (!certFile && !devHttp && !loopback(bindHost) && !proxyIp) throw new Error('Non-loopback production listener requires direct TLS or a pinned TLS proxy peer');
  const gatewayPath = env.GATEWAY_CONFIG_PATH?.trim() || '';
  const gatewayDomain = env.GATEWAY_BASE_DOMAIN?.trim().toLowerCase() || '';
  const gatewayProbe = env.GATEWAY_PROBE_URL?.trim() || null;
  if (!!gatewayPath !== !!gatewayDomain) throw new Error('Set both GATEWAY_CONFIG_PATH and GATEWAY_BASE_DOMAIN together');
  if (gatewayDomain && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(gatewayDomain)) throw new Error('Invalid GATEWAY_BASE_DOMAIN');
  if (gatewayProbe) {
    const parsedProbe = parseHttpBase(gatewayProbe);
    if (parsedProbe.protocol !== 'http:') throw new Error('GATEWAY_PROBE_URL must be an internal http URL');
  }
  const gateway = gatewayPath && gatewayDomain
    ? { configPath: resolve(gatewayPath), baseDomain: gatewayDomain, probeUrl: gatewayProbe }
    : null;
  const pluginAssetsDir = resolve(env.PLUGIN_ASSETS_DIR || 'packages/nf-connector/dist');
  const pluginDownloadUrl = env.PLUGIN_DOWNLOAD_URL?.trim() || null;
  const pluginDownloadVersion = env.PLUGIN_DOWNLOAD_VERSION?.trim() || null;
  const dbPath = databasePath(env);
  const sealKeyRaw = env.SEAL_KEY_PATH?.trim();
  const sealKeyPath = sealKeyRaw === ':memory:'
    ? ':memory:'
    : sealKeyRaw
      ? resolve(sealKeyRaw)
      : env.DATABASE_PATH?.trim() === ':memory:'
        ? ':memory:'
        : join(dirname(dbPath), 'seal.key');

  if (env.MCP_ENABLED !== undefined && !['0', '1'].includes(env.MCP_ENABLED)) {
    throw new Error('MCP_ENABLED must be 0 or 1');
  }
  const mcpEnabled = env.MCP_ENABLED === '1';
  const mcpBindHost = env.MCP_BIND_HOST?.trim() || '127.0.0.1';
  const mcpPort = Number(env.MCP_PORT || 17901);
  if (!Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535 || isIP(mcpBindHost) === 0) {
    throw new Error('Invalid MCP listen address or port');
  }
  const mcpAllowedPeers = parsePeerAllowlist(env.MCP_ALLOWED_PEERS);
  let mcpServiceTokens: string[] = [];
  if (mcpEnabled) {
    const tokenFile = env.MCP_SERVICE_TOKEN_FILE?.trim();
    if (!tokenFile) throw new Error('MCP_ENABLED=1 requires MCP_SERVICE_TOKEN_FILE');
    mcpServiceTokens = readServiceTokensFile(resolve(tokenFile));
  }
  const rawInterval = env.NF_LIVE_CHECK_INTERVAL_MS?.trim();
  const healthCheckIntervalMs = rawInterval ? Number(rawInterval) : DEFAULT_NF_LIVE_CHECK_INTERVAL_MS;
  if (!Number.isInteger(healthCheckIntervalMs) || healthCheckIntervalMs < 60_000 || healthCheckIntervalMs > 7 * 24 * 3600 * 1000) {
    throw new Error('Invalid NF_LIVE_CHECK_INTERVAL_MS');
  }

  return {
    publicUrl: url,
    bindHost,
    port,
    devHttp,
    certFile,
    keyFile,
    proxyIp,
    databasePath: dbPath,
    sealKeyPath,
    webDist: resolve(env.WEB_DIST || 'apps/web/dist'),
    pluginAssetsDir,
    pluginDownloadUrl,
    pluginDownloadVersion,
    gateway,
    mcp: {
      enabled: mcpEnabled,
      bindHost: mcpBindHost,
      port: mcpPort,
      serviceTokens: mcpServiceTokens,
      allowedPeers: mcpAllowedPeers,
      healthCheckIntervalMs,
    },
  };
}
export type Config = ReturnType<typeof readConfig>;
export function allowedPeer(config: Config, rawPeer: string | undefined): boolean {
  const ip = rawPeer?.replace(/^::ffff:/i, '') || '';
  if (config.devHttp) return loopback(ip);
  if (config.certFile) return !!ip;
  return config.proxyIp ? ip === config.proxyIp.replace(/^::ffff:/i, '') : loopback(ip);
}
export function allowedMcpPeer(config: Config, rawPeer: string | undefined): boolean {
  return config.mcp.allowedPeers.some(pattern => matchPeerPattern(rawPeer, pattern));
}
export function browserBase(raw: string, config: Config) {
  try {
    const base = normalizeBrowserBaseUrl(raw,config.publicUrl.origin);
    return {base,origin:new URL(base).origin};
  } catch { return fail(400,'INVALID_INPUT'); }
}
