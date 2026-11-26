import { X509Certificate, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import {
  gatewaySubdomainSchema,
  parseHttpBase,
  probeTlsResponseSchema,
  type GatewayRoute,
  type GatewayState,
  type ProbeTlsResponse,
  type UpsertGatewayRoute,
} from '@nf-hub/protocol';
import type { Config } from './config';
import { fail } from './errors';

const RESERVED_SUBDOMAINS = new Set([
  'www', 'hub', 'caddy', 'bridge', 'api', 'auth', 'admin', 'mail', 'smtp', 'imap', 'ns1', 'ns2', 'localhost', 'internal',
]);
const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const MAX_ROUTES = 64;

type StoredRoute = GatewayRoute & { tlsCaPem: string | null };
type StoredConfig = { v: 1; baseDomain: string; routes: Record<string, StoredRoute> };

function requireGateway(config: Config) {
  if (!config.gateway) fail(404, 'NOT_FOUND');
  return config.gateway;
}

export function validateSubdomain(raw: string): string {
  if (!gatewaySubdomainSchema.safeParse(raw).success || RESERVED_SUBDOMAINS.has(raw)) fail(400, 'INVALID_INPUT');
  return raw;
}

function isBlockedIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 127) return true; // 0.0.0.0/8, loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b === 30 && c === 248) return true; // internal compose bridge subnets
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('ff')) return true;
  if (host.startsWith('::ffff:')) return isBlockedIpv4(host.slice(7));
  return false;
}

export function validateUpstreamUrl(raw: string, baseDomain: string, allowLoopback = false): {
  href: string;
  protocol: 'http:' | 'https:';
  hostname: string;
  port: number;
  isIp: boolean;
} {
  let url: URL;
  try {
    url = parseHttpBase(raw.trim());
  } catch {
    fail(400, 'INVALID_INPUT');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(400, 'INVALID_INPUT');
  if (url.pathname !== '/') fail(400, 'INVALID_INPUT');
  const host = url.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  const ipKind = isIP(bareHost);
  if (!allowLoopback) {
    if (ipKind === 4 && isBlockedIpv4(bareHost)) fail(400, 'INVALID_INPUT');
    if (ipKind === 6 && isBlockedIpv6(bareHost)) fail(400, 'INVALID_INPUT');
    if (ipKind === 0) {
      if (bareHost === 'localhost' || bareHost.endsWith('.localhost') || bareHost.endsWith('.internal')) fail(400, 'INVALID_INPUT');
      if (bareHost === baseDomain || bareHost.endsWith(`.${baseDomain}`)) fail(400, 'INVALID_INPUT');
    }
  }
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(400, 'INVALID_INPUT');
  return {
    href: url.href.replace(/\/+$/, ''),
    protocol: url.protocol,
    hostname: bareHost,
    port,
    isIp: ipKind !== 0,
  };
}

export function validateUpstreamHostHeader(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const host = raw.trim().toLowerCase();
  if (!host) return null;
  if (host.length > 255 || !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(host) || host.startsWith('.') || host.endsWith('.')) {
    fail(400, 'INVALID_INPUT');
  }
  return host;
}

export function validateCaPem(raw: string): { normalizedPem: string; fingerprintSha256: string; subject: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 65536 || PRIVATE_KEY_RE.test(trimmed)) fail(400, 'INVALID_INPUT');
  const blocks = trimmed.match(CERT_BLOCK_RE);
  if (!blocks || blocks.length < 1 || blocks.length > 5) fail(400, 'INVALID_INPUT');
  let primary: X509Certificate | null = null;
  const normalized: string[] = [];
  for (const block of blocks) {
    try {
      const cert = new X509Certificate(block);
      if (!primary) primary = cert;
      normalized.push(cert.toString().trim());
    } catch {
      fail(400, 'INVALID_INPUT');
    }
  }
  if (!primary) fail(400, 'INVALID_INPUT');
  const fingerprintSha256 = primary.fingerprint256.replace(/:/g, '').toLowerCase();
  const subject = primary.subject.replace(/\s+/g, ' ').trim().slice(0, 512);
  return { normalizedPem: `${normalized.join('\n')}\n`, fingerprintSha256, subject };
}

function loadStore(configPath: string, baseDomain: string): StoredConfig {
  if (!existsSync(configPath)) return { v: 1, baseDomain, routes: {} };
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<StoredConfig>;
    if (parsed && parsed.v === 1 && parsed.routes && typeof parsed.routes === 'object') {
      return { v: 1, baseDomain, routes: { ...parsed.routes } };
    }
  } catch { /* fall through */ }
  fail(500, 'INTERNAL');
}

function saveStoreAtomic(configPath: string, data: StoredConfig): void {
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const tmpPath = join(dir, `.routes.${randomBytes(6).toString('hex')}.tmp`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const fd = openSync(tmpPath, 'wx', 0o640);
  try {
    writeSync(fd, payload, undefined, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmpPath, 0o640);
    renameSync(tmpPath, configPath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
}

function toPublicRoute(route: StoredRoute): GatewayRoute {
  return {
    subdomain: route.subdomain,
    hostname: route.hostname,
    publicUrl: route.publicUrl,
    upstreamUrl: route.upstreamUrl,
    upstreamHostHeader: route.upstreamHostHeader ?? null,
    tlsMode: route.tlsMode,
    tlsFingerprintSha256: route.tlsFingerprintSha256 ?? null,
    tlsSubject: route.tlsSubject ?? null,
    updatedAt: route.updatedAt,
  };
}

export function readGatewayState(config: Config): GatewayState {
  if (!config.gateway) return { enabled: false, baseDomain: null, routes: [] };
  const store = loadStore(config.gateway.configPath, config.gateway.baseDomain);
  const routes = Object.values(store.routes)
    .map(toPublicRoute)
    .sort((a, b) => (a.subdomain < b.subdomain ? -1 : a.subdomain > b.subdomain ? 1 : 0));
  return { enabled: true, baseDomain: config.gateway.baseDomain, routes };
}

export function upsertGatewayRoute(config: Config, rawSubdomain: string, input: UpsertGatewayRoute, now: number): GatewayRoute {
  const gw = requireGateway(config);
  const subdomain = validateSubdomain(rawSubdomain);
  const upstream = validateUpstreamUrl(input.upstreamUrl, gw.baseDomain, config.devHttp);
  const store = loadStore(gw.configPath, gw.baseDomain);
  const existing = store.routes[subdomain];
  if (!existing && Object.keys(store.routes).length >= MAX_ROUTES) fail(409, 'CONFLICT');

  let upstreamHostHeader = validateUpstreamHostHeader(input.upstreamHostHeader);
  if (upstreamHostHeader === null && input.upstreamHostHeader === undefined && !upstream.isIp) {
    // Public domain upstreams behind reverse proxies expect their own hostname as Host.
    upstreamHostHeader = upstream.hostname;
  }

  let tlsMode: GatewayRoute['tlsMode'] = 'none';
  let tlsCaPem: string | null = null;
  let tlsFingerprintSha256: string | null = null;
  let tlsSubject: string | null = null;

  if (upstream.protocol === 'https:') {
    const rawPem = input.tlsCaPem?.trim() || '';
    if (rawPem) {
      const checked = validateCaPem(rawPem);
      tlsMode = 'pinned';
      tlsCaPem = checked.normalizedPem;
      tlsFingerprintSha256 = checked.fingerprintSha256;
      tlsSubject = checked.subject;
    } else if (input.keepExistingCa && existing?.tlsMode === 'pinned' && existing.tlsCaPem) {
      tlsMode = 'pinned';
      tlsCaPem = existing.tlsCaPem;
      tlsFingerprintSha256 = existing.tlsFingerprintSha256;
      tlsSubject = existing.tlsSubject;
    } else {
      tlsMode = 'system';
    }
  }

  const hostname = `${subdomain}.${gw.baseDomain}`;
  const stored: StoredRoute = {
    subdomain,
    hostname,
    publicUrl: `https://${hostname}`,
    upstreamUrl: upstream.href,
    upstreamHostHeader,
    tlsMode,
    tlsCaPem,
    tlsFingerprintSha256,
    tlsSubject,
    updatedAt: now,
  };
  store.routes[subdomain] = stored;
  saveStoreAtomic(gw.configPath, store);
  return toPublicRoute(stored);
}

export function deleteGatewayRoute(config: Config, rawSubdomain: string): void {
  const gw = requireGateway(config);
  const subdomain = validateSubdomain(rawSubdomain);
  const store = loadStore(gw.configPath, gw.baseDomain);
  if (!store.routes[subdomain]) fail(404, 'NOT_FOUND');
  delete store.routes[subdomain];
  saveStoreAtomic(gw.configPath, store);
}

function derToPem(raw: Buffer): string {
  const b64 = raw.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

function directProbeTls(hostname: string, port: number): Promise<ProbeTlsResponse> {
  return new Promise((resolve, reject) => {
    const servername = isIP(hostname) ? undefined : hostname;
    const socket = tls.connect({
      host: hostname,
      port,
      servername,
      rejectUnauthorized: false,
      timeout: 7000,
    });
    const finishError = () => {
      socket.destroy();
      reject(new Error('TLS_PROBE_FAILED'));
    };
    socket.on('timeout', finishError);
    socket.on('error', finishError);
    socket.once('secureConnect', () => {
      try {
        const trustedBySystem = socket.authorized === true;
        const leaf = socket.getPeerCertificate(true);
        if (!leaf || !leaf.raw || !Buffer.isBuffer(leaf.raw)) { finishError(); return; }
        const pems: string[] = [];
        const seen = new Set<string>();
        let cur: tls.DetailedPeerCertificate | undefined = leaf;
        let rootCert = leaf;
        while (cur && cur.raw && Buffer.isBuffer(cur.raw) && pems.length < 6) {
          const pem = derToPem(cur.raw);
          const x509 = new X509Certificate(pem);
          const fp = x509.fingerprint256;
          if (seen.has(fp)) break;
          seen.add(fp);
          pems.push(x509.toString().trim());
          rootCert = cur;
          cur = cur.issuerCertificate && cur.issuerCertificate !== cur ? cur.issuerCertificate : undefined;
        }
        const pinCert = new X509Certificate(derToPem(rootCert.raw));
        const leafCert = new X509Certificate(derToPem(leaf.raw));
        socket.end();
        resolve({
          trustedBySystem,
          subject: leafCert.subject.replace(/\s+/g, ' ').trim().slice(0, 512),
          issuer: pinCert.subject.replace(/\s+/g, ' ').trim().slice(0, 512),
          validTo: leafCert.validTo.slice(0, 128),
          fingerprintSha256: pinCert.fingerprint256.replace(/:/g, '').toLowerCase(),
          pem: `${pems.join('\n')}\n`,
          chainCount: pems.length,
        });
      } catch {
        finishError();
      }
    });
  });
}

export async function probeUpstreamTls(config: Config, rawUpstreamUrl: string): Promise<ProbeTlsResponse> {
  const gw = requireGateway(config);
  const upstream = validateUpstreamUrl(rawUpstreamUrl, gw.baseDomain, config.devHttp);
  if (upstream.protocol !== 'https:') fail(400, 'INVALID_INPUT');
  if (gw.probeUrl) {
    try {
      const res = await fetch(gw.probeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostname: upstream.hostname, port: upstream.port }),
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) fail(400, 'INVALID_INPUT');
      const parsed = probeTlsResponseSchema.safeParse(await res.json());
      if (!parsed.success) fail(500, 'INTERNAL');
      return parsed.data;
    } catch (error) {
      if (error instanceof Error && 'status' in error) throw error;
      fail(400, 'INVALID_INPUT');
    }
  }
  try {
    return await directProbeTls(upstream.hostname, upstream.port);
  } catch {
    fail(400, 'INVALID_INPUT');
  }
}
