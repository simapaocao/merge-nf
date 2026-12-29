import { X509Certificate, createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import type { Database } from 'bun:sqlite';
import {
  createInstanceWithGatewaySchema,
  gatewaySubdomainSchema,
  parseHttpBase,
  probeTlsResponseSchema,
  updateInstanceWithGatewaySchema,
  type CreateInstanceWithGateway,
  type GatewayPendingRecovery,
  type GatewayRoute,
  type GatewayRouteSaveInput,
  type GatewayState,
  type Instance,
  type ProbeTlsResponse,
  type UpdateInstanceWithGateway,
  type UpsertGatewayRoute,
} from '@nf-hub/protocol';
import { browserBase, type Config } from './config';
import { audit, changed } from './db';
import { fail, validated } from './errors';
import {
  applyInstanceUpdateInTx,
  computeTargetFingerprint,
  deleteInstance,
  deleteInstanceInTx,
  insertInstanceInTx,
  instanceRecord,
  uniqueOrigin,
  type RouteFingerprintInput,
} from './instances';

const RESERVED_SUBDOMAINS = new Set([
  'www', 'hub', 'caddy', 'bridge', 'api', 'auth', 'admin', 'mail', 'smtp', 'imap', 'ns1', 'ns2', 'localhost', 'internal',
]);
const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const MAX_ROUTES = 64;

type StoredRoute = GatewayRoute & { tlsCaPem: string | null };
type StoredConfig = { v: 1; baseDomain: string; routes: Record<string, StoredRoute> };

type JournalRow = {
  opId: string;
  subdomain: string;
  instanceId: string | null;
  createdAt: number;
  state: 'prepared' | 'needs_recovery';
  beforeExists: number;
  beforeRouteJson: string | null;
  beforeRouteDigest: string;
  afterExists: number;
  afterRouteJson: string | null;
  afterRouteDigest: string;
};

export interface GatewayFaultHooks {
  beforeFileWrite?: () => void;
  afterFileWrite?: () => void;
  beforeDbCommit?: () => void;
  /** If true, simulates abrupt process termination right after file write + prepared journal, skipping rollback. */
  simulateCrashBeforeDb?: boolean;
}

const gatewayLocks = new Map<string, Promise<void>>();

export async function withGatewayLock<T>(configPath: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = gatewayLocks.get(configPath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.then(() => current, () => current);
  gatewayLocks.set(configPath, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (gatewayLocks.get(configPath) === tail) gatewayLocks.delete(configPath);
  }
}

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

function canonicalStoredRoute(route: StoredRoute | undefined): string | null {
  if (!route) return null;
  const ordered: StoredRoute = {
    subdomain: route.subdomain,
    hostname: route.hostname,
    publicUrl: route.publicUrl,
    upstreamUrl: route.upstreamUrl,
    upstreamHostHeader: route.upstreamHostHeader ?? null,
    tlsMode: route.tlsMode,
    tlsCaPem: route.tlsCaPem ?? null,
    tlsFingerprintSha256: route.tlsFingerprintSha256 ?? null,
    tlsSubject: route.tlsSubject ?? null,
    updatedAt: route.updatedAt,
  };
  return JSON.stringify(ordered);
}

function digestRouteState(routeJson: string | null): string {
  return createHash('sha256').update(routeJson === null ? 'ABSENT' : `PRESENT:${routeJson}`).digest('hex');
}

function routeSubstantivelyEqual(a: StoredRoute | undefined, b: StoredRoute): boolean {
  if (!a) return false;
  return (
    a.publicUrl === b.publicUrl &&
    a.upstreamUrl === b.upstreamUrl &&
    (a.upstreamHostHeader ?? null) === (b.upstreamHostHeader ?? null) &&
    a.tlsMode === b.tlsMode &&
    (a.tlsCaPem ?? null) === (b.tlsCaPem ?? null) &&
    (a.tlsFingerprintSha256 ?? null) === (b.tlsFingerprintSha256 ?? null)
  );
}

function subdomainForOrigin(origin: string, baseDomain: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.port) return null;
    const suffix = `.${baseDomain}`;
    if (!u.hostname.endsWith(suffix)) return null;
    const sub = u.hostname.slice(0, -suffix.length);
    return gatewaySubdomainSchema.safeParse(sub).success && !RESERVED_SUBDOMAINS.has(sub) ? sub : null;
  } catch {
    return null;
  }
}

function ownerForSubdomain(db: Database, baseDomain: string, subdomain: string): { id: string; alias: string } | null {
  const origin = `https://${subdomain}.${baseDomain}`;
  return db.query<{ id: string; alias: string }, [string]>('SELECT id, alias FROM instances WHERE browserOrigin=?').get(origin) ?? null;
}

export function createRouteLookup(config: Config): ((browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null) | undefined {
  if (!config.gateway) return undefined;
  const gw = config.gateway;
  let cached: StoredConfig | null = null;
  return (_base, origin) => {
    const sub = subdomainForOrigin(origin, gw.baseDomain);
    if (!sub) return null;
    if (!cached) cached = loadStore(gw.configPath, gw.baseDomain);
    return cached.routes[sub] ?? null;
  };
}

function toPublicRoute(route: StoredRoute, boundInstanceId?: string | null): GatewayRoute {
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
    ...(boundInstanceId !== undefined ? { boundInstanceId } : {}),
  };
}

function listPendingRecoveries(db: Database): GatewayPendingRecovery[] {
  return db
    .query<GatewayPendingRecovery, []>(
      "SELECT opId, subdomain, instanceId, createdAt FROM gateway_route_journal WHERE state='needs_recovery' ORDER BY createdAt DESC, opId",
    )
    .all();
}

export function readGatewayState(config: Config, db?: Database): GatewayState {
  if (!config.gateway) return { enabled: false, baseDomain: null, routes: [] };
  const store = loadStore(config.gateway.configPath, config.gateway.baseDomain);
  const ownersByOrigin = new Map<string, string>();
  if (db) {
    for (const row of db.query<{ id: string; browserOrigin: string }, []>('SELECT id, browserOrigin FROM instances').all()) {
      ownersByOrigin.set(row.browserOrigin, row.id);
    }
  }
  const routes = Object.values(store.routes)
    .map(r => toPublicRoute(r, db ? (ownersByOrigin.get(r.publicUrl) ?? null) : undefined))
    .sort((a, b) => (a.subdomain < b.subdomain ? -1 : a.subdomain > b.subdomain ? 1 : 0));
  const pending = db ? listPendingRecoveries(db) : [];
  return {
    enabled: true,
    baseDomain: config.gateway.baseDomain,
    routes,
    ...(pending.length > 0 ? { pendingRecoveries: pending } : {}),
  };
}

/**
 * Reconciles incomplete two-phase gateway route operations after an unexpected process exit.
 * Restores `beforeRoute` only when the on-disk route still equals the uncommitted `afterRoute`;
 * if a third party edited `routes.json` in the meantime, preserves the file and marks `needs_recovery`.
 */
export function reconcileGatewayJournal(db: Database, config: Config, now = Date.now()): void {
  if (!config.gateway) return;
  const gw = config.gateway;
  const prepared = db
    .query<JournalRow, []>("SELECT * FROM gateway_route_journal WHERE state='prepared' ORDER BY createdAt ASC")
    .all();
  if (!prepared.length) return;

  for (const row of prepared) {
    const store = loadStore(gw.configPath, gw.baseDomain);
    const currentJson = canonicalStoredRoute(store.routes[row.subdomain]);
    const currentDigest = digestRouteState(currentJson);

    if (currentDigest === row.beforeRouteDigest) {
      db.query('DELETE FROM gateway_route_journal WHERE opId=?').run(row.opId);
      continue;
    }
    if (currentDigest === row.afterRouteDigest) {
      if (row.beforeExists && row.beforeRouteJson) {
        store.routes[row.subdomain] = JSON.parse(row.beforeRouteJson) as StoredRoute;
      } else {
        delete store.routes[row.subdomain];
      }
      saveStoreAtomic(gw.configPath, store);
      db.query('DELETE FROM gateway_route_journal WHERE opId=?').run(row.opId);
      audit(db, now, 'gateway.journal.rolled_back', row.instanceId ?? undefined);
      continue;
    }
    db.transaction(() => {
      db.query("UPDATE gateway_route_journal SET state='needs_recovery' WHERE opId=?").run(row.opId);
      changed(db);
      audit(db, now, 'gateway.journal.needs_recovery', row.instanceId ?? undefined);
    }).immediate();
  }
}

function buildStoredRoute(
  config: Config,
  subdomain: string,
  existing: StoredRoute | undefined,
  input: UpsertGatewayRoute | GatewayRouteSaveInput,
  now: number,
): StoredRoute {
  const gw = requireGateway(config);
  const upstream = validateUpstreamUrl(input.upstreamUrl, gw.baseDomain, config.devHttp);
  if (!existing && Object.keys(loadStore(gw.configPath, gw.baseDomain).routes).length >= MAX_ROUTES) {
    fail(409, 'CONFLICT');
  }

  let upstreamHostHeader = validateUpstreamHostHeader(input.upstreamHostHeader);
  if (upstreamHostHeader === null && input.upstreamHostHeader === undefined && !upstream.isIp) {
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
  const candidate: StoredRoute = {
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
  if (routeSubstantivelyEqual(existing, candidate)) {
    return existing!;
  }
  return candidate;
}

function executeJournaledRouteAndDb<T>(
  db: Database,
  config: Config,
  params: {
    subdomain: string;
    instanceId: string | null;
    now: number;
    store: StoredConfig;
    nextRoute: StoredRoute | null; // null means delete subdomain
    hooks?: GatewayFaultHooks;
    dbCommit: () => T;
  },
): T {
  const gw = requireGateway(config);
  const { subdomain, instanceId, now, store, nextRoute, hooks, dbCommit } = params;
  const beforeRoute = store.routes[subdomain];
  const beforeJson = canonicalStoredRoute(beforeRoute);
  const beforeDigest = digestRouteState(beforeJson);
  const afterJson = canonicalStoredRoute(nextRoute ?? undefined);
  const afterDigest = digestRouteState(afterJson);

  // If the route file does not actually need to change, run only the DB transaction.
  if (beforeDigest === afterDigest) {
    return db.transaction(() => {
      hooks?.beforeDbCommit?.();
      return dbCommit();
    }).immediate();
  }

  const opId = randomUUID();
  db.transaction(() => {
    db.query(
      'INSERT INTO gateway_route_journal(opId,subdomain,instanceId,createdAt,state,beforeExists,beforeRouteJson,beforeRouteDigest,afterExists,afterRouteJson,afterRouteDigest) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      opId,
      subdomain,
      instanceId,
      now,
      'prepared',
      beforeRoute ? 1 : 0,
      beforeJson,
      beforeDigest,
      nextRoute ? 1 : 0,
      afterJson,
      afterDigest,
    );
  }).immediate();

  try {
    hooks?.beforeFileWrite?.();
    const nextRoutes = { ...store.routes };
    if (nextRoute) nextRoutes[subdomain] = nextRoute;
    else delete nextRoutes[subdomain];
    saveStoreAtomic(gw.configPath, { ...store, routes: nextRoutes });
    hooks?.afterFileWrite?.();
  } catch (fileErr) {
    db.query('DELETE FROM gateway_route_journal WHERE opId=?').run(opId);
    throw fileErr;
  }

  if (hooks?.simulateCrashBeforeDb) {
    throw new Error('SIMULATED_PROCESS_EXIT_BEFORE_DB_COMMIT');
  }

  try {
    return db
      .transaction(() => {
        hooks?.beforeDbCommit?.();
        const result = dbCommit();
        db.query('DELETE FROM gateway_route_journal WHERE opId=?').run(opId);
        return result;
      })
      .immediate();
  } catch (dbErr) {
    // Attempt safe rollback of routes.json ONLY if no concurrent/external modification happened.
    try {
      const latestStore = loadStore(gw.configPath, gw.baseDomain);
      const currentJson = canonicalStoredRoute(latestStore.routes[subdomain]);
      const currentDigest = digestRouteState(currentJson);
      if (currentDigest === afterDigest) {
        const restoredRoutes = { ...latestStore.routes };
        if (beforeRoute) restoredRoutes[subdomain] = beforeRoute;
        else delete restoredRoutes[subdomain];
        saveStoreAtomic(gw.configPath, { ...latestStore, routes: restoredRoutes });
        db.query('DELETE FROM gateway_route_journal WHERE opId=?').run(opId);
      } else {
        db.transaction(() => {
          db.query("UPDATE gateway_route_journal SET state='needs_recovery' WHERE opId=?").run(opId);
          changed(db);
          audit(db, now, 'gateway.journal.needs_recovery', instanceId ?? undefined);
        }).immediate();
      }
    } catch {
      db.transaction(() => {
        db.query("UPDATE gateway_route_journal SET state='needs_recovery' WHERE opId=?").run(opId);
        changed(db);
      }).immediate();
    }
    throw dbErr;
  }
}

export async function upsertGatewayRoute(
  config: Config,
  rawSubdomain: string,
  input: UpsertGatewayRoute,
  now: number,
  db?: Database,
  hooks?: GatewayFaultHooks,
): Promise<GatewayRoute> {
  const gw = requireGateway(config);
  const subdomain = validateSubdomain(rawSubdomain);
  return withGatewayLock(gw.configPath, () => {
    const store = loadStore(gw.configPath, gw.baseDomain);
    const existing = store.routes[subdomain];
    if (!existing && Object.keys(store.routes).length >= MAX_ROUTES) fail(409, 'CONFLICT');
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== null && existing?.updatedAt !== input.expectedUpdatedAt) {
      fail(409, 'CONFLICT');
    }

    const owner = db ? ownerForSubdomain(db, gw.baseDomain, subdomain) : null;
    if (owner) {
      // Bound routes cannot be overwritten unless the caller explicitly identifies the owning instance.
      if (!input.instanceId || input.instanceId !== owner.id) fail(409, 'CONFLICT');
    } else if (existing && input.instanceId && input.reuseUnbound !== true) {
      // Existing unbound route requires explicit opt-in before binding to an instance.
      fail(409, 'CONFLICT');
    }

    const stored = buildStoredRoute(config, subdomain, existing, input, now);
    if (!db || !owner) {
      hooks?.beforeFileWrite?.();
      store.routes[subdomain] = stored;
      saveStoreAtomic(gw.configPath, store);
      hooks?.afterFileWrite?.();
      return toPublicRoute(stored, owner?.id ?? (db ? null : undefined));
    }

    // Bound instance exists: coordinate route write + embed verification reset if target fingerprint changed.
    const oldFp = computeTargetFingerprint(stored.publicUrl, existing ?? null);
    const newFp = computeTargetFingerprint(stored.publicUrl, stored);
    const targetChanged = oldFp !== newFp;
    return executeJournaledRouteAndDb(db, config, {
      subdomain,
      instanceId: owner.id,
      now,
      store,
      nextRoute: stored,
      hooks,
      dbCommit: () => {
        if (targetChanged) {
          db.query("UPDATE instances SET embedStatus='unverified',verifiedTargetFingerprint=NULL WHERE id=?").run(owner.id);
          changed(db);
          audit(db, now, 'instance.embed_reset', owner.id);
        }
        return toPublicRoute(stored, owner.id);
      },
    });
  });
}

export async function deleteGatewayRoute(
  config: Config,
  rawSubdomain: string,
  db?: Database,
  allowedOwnerInstanceId?: string,
): Promise<void> {
  const gw = requireGateway(config);
  const subdomain = validateSubdomain(rawSubdomain);
  return withGatewayLock(gw.configPath, () => {
    const store = loadStore(gw.configPath, gw.baseDomain);
    if (!store.routes[subdomain]) fail(404, 'NOT_FOUND');
    if (db) {
      const owner = ownerForSubdomain(db, gw.baseDomain, subdomain);
      if (owner && owner.id !== allowedOwnerInstanceId) fail(409, 'CONFLICT');
    }
    delete store.routes[subdomain];
    saveStoreAtomic(gw.configPath, store);
  });
}

export async function createInstanceWithGateway(
  db: Database,
  config: Config,
  raw: CreateInstanceWithGateway,
  now: number,
  hooks?: GatewayFaultHooks,
): Promise<Instance> {
  const parsed = validated(createInstanceWithGatewaySchema, raw);
  const routeInput = parsed.gatewayRoute ?? null;
  if (!routeInput) {
    if (!config.gateway) return insertDirectCreate(db, config, parsed.instance, now);
    return withGatewayLock(config.gateway.configPath, () => {
      const gw = config.gateway!;
      const { base, origin } = browserBase(parsed.instance.browserBaseUrl, config);
      const sub = subdomainForOrigin(origin, gw.baseDomain);
      const store = loadStore(gw.configPath, gw.baseDomain);
      if (sub && store.routes[sub]) {
        // An existing unbound gateway route cannot be silently claimed via direct mode either.
        fail(409, 'CONFLICT');
      }
      const lookup = (_b: string, o: string) => {
        const s = subdomainForOrigin(o, gw.baseDomain);
        return s ? (store.routes[s] ?? null) : null;
      };
      return db.transaction(() => insertInstanceInTx(db, config, { ...parsed.instance, browserBaseUrl: base }, now, { routeLookup: lookup })).immediate();
    });
  }

  const gw = requireGateway(config);
  const subdomain = validateSubdomain(routeInput.subdomain);
  const expectedPublicUrl = `https://${subdomain}.${gw.baseDomain}`;
  const { base, origin } = browserBase(parsed.instance.browserBaseUrl, config);
  if (origin !== expectedPublicUrl || base !== expectedPublicUrl) fail(400, 'INVALID_INPUT');

  return withGatewayLock(gw.configPath, () => {
    const id = randomUUID();
    const store = loadStore(gw.configPath, gw.baseDomain);
    const existing = store.routes[subdomain];
    if (!existing && Object.keys(store.routes).length >= MAX_ROUTES) fail(409, 'CONFLICT');
    if (routeInput.expectedUpdatedAt !== undefined && routeInput.expectedUpdatedAt !== null && existing?.updatedAt !== routeInput.expectedUpdatedAt) {
      fail(409, 'CONFLICT');
    }
    // Check ownership & uniqueness BEFORE touching disk!
    uniqueOrigin(db, origin, id);
    const owner = ownerForSubdomain(db, gw.baseDomain, subdomain);
    if (owner) fail(409, 'CONFLICT');
    if (existing && routeInput.reuseUnbound !== true) fail(409, 'CONFLICT');

    const nextRoute = buildStoredRoute(config, subdomain, existing, routeInput, now);
    const lookup = (_b: string, o: string) => (o === origin ? nextRoute : (subdomainForOrigin(o, gw.baseDomain) ? store.routes[subdomainForOrigin(o, gw.baseDomain)!] ?? null : null));

    return executeJournaledRouteAndDb(db, config, {
      subdomain,
      instanceId: id,
      now,
      store,
      nextRoute,
      hooks,
      dbCommit: () => insertInstanceInTx(db, config, parsed.instance, now, { id, route: nextRoute, routeLookup: lookup }),
    });
  });
}

function insertDirectCreate(db: Database, config: Config, instance: CreateInstanceWithGateway['instance'], now: number): Instance {
  return db.transaction(() => insertInstanceInTx(db, config, instance, now)).immediate();
}

export async function updateInstanceWithGateway(
  db: Database,
  config: Config,
  id: string,
  raw: UpdateInstanceWithGateway,
  now: number,
  hooks?: GatewayFaultHooks,
): Promise<Instance> {
  const parsed = validated(updateInstanceWithGatewaySchema, raw);
  const routeInput = parsed.gatewayRoute ?? null;

  if (!routeInput) {
    if (!config.gateway) {
      return db.transaction(() => applyInstanceUpdateInTx(db, config, id, parsed.instance, now)).immediate();
    }
    return withGatewayLock(config.gateway.configPath, () => {
      const gw = config.gateway!;
      const store = loadStore(gw.configPath, gw.baseDomain);
      const old = instanceRecord(db, id);
      const { base, origin } = browserBase(parsed.instance.browserBaseUrl ?? old.browserBaseUrl, config);
      const oldSub = subdomainForOrigin(old.browserOrigin, gw.baseDomain);
      const newSub = subdomainForOrigin(origin, gw.baseDomain);
      if (newSub && newSub !== oldSub && store.routes[newSub]) {
        fail(409, 'CONFLICT');
      }
      const oldRoute = oldSub ? (store.routes[oldSub] ?? null) : null;
      const newRoute = newSub ? (store.routes[newSub] ?? null) : null;
      const lookup = (_b: string, o: string) => {
        const s = subdomainForOrigin(o, gw.baseDomain);
        return s ? (store.routes[s] ?? null) : null;
      };
      return db.transaction(() => applyInstanceUpdateInTx(db, config, id, parsed.instance, now, { oldRoute, newRoute, routeLookup: lookup })).immediate();
    });
  }

  const gw = requireGateway(config);
  const subdomain = validateSubdomain(routeInput.subdomain);
  const expectedPublicUrl = `https://${subdomain}.${gw.baseDomain}`;

  return withGatewayLock(gw.configPath, () => {
    const old = instanceRecord(db, id);
    const { base, origin } = browserBase(parsed.instance.browserBaseUrl ?? expectedPublicUrl, config);
    if (origin !== expectedPublicUrl || base !== expectedPublicUrl) fail(400, 'INVALID_INPUT');

    const store = loadStore(gw.configPath, gw.baseDomain);
    const existing = store.routes[subdomain];
    if (!existing && Object.keys(store.routes).length >= MAX_ROUTES) fail(409, 'CONFLICT');
    if (routeInput.expectedUpdatedAt !== undefined && routeInput.expectedUpdatedAt !== null && existing?.updatedAt !== routeInput.expectedUpdatedAt) {
      fail(409, 'CONFLICT');
    }

    uniqueOrigin(db, origin, id);
    const owner = ownerForSubdomain(db, gw.baseDomain, subdomain);
    if (owner && owner.id !== id) fail(409, 'CONFLICT');
    if (existing && !owner && routeInput.reuseUnbound !== true) fail(409, 'CONFLICT');

    const oldSub = subdomainForOrigin(old.browserOrigin, gw.baseDomain);
    const oldRoute = oldSub ? (store.routes[oldSub] ?? null) : null;
    const nextRoute = buildStoredRoute(config, subdomain, existing, routeInput, now);
    const lookup = (_b: string, o: string) => {
      if (o === origin) return nextRoute;
      const s = subdomainForOrigin(o, gw.baseDomain);
      return s ? (store.routes[s] ?? null) : null;
    };

    return executeJournaledRouteAndDb(db, config, {
      subdomain,
      instanceId: id,
      now,
      store,
      nextRoute,
      hooks,
      dbCommit: () =>
        applyInstanceUpdateInTx(db, config, id, { ...parsed.instance, browserBaseUrl: expectedPublicUrl }, now, {
          oldRoute,
          newRoute: nextRoute,
          routeLookup: lookup,
        }),
    });
  });
}

export async function deleteInstanceWithGateway(
  db: Database,
  config: Config,
  id: string,
  removeGatewayRoute: boolean,
  now: number,
  hooks?: GatewayFaultHooks,
): Promise<void> {
  if (!removeGatewayRoute || !config.gateway) {
    deleteInstance(db, id, now);
    return;
  }
  const gw = config.gateway;
  return withGatewayLock(gw.configPath, () => {
    const old = instanceRecord(db, id);
    const sub = subdomainForOrigin(old.browserOrigin, gw.baseDomain);
    const store = loadStore(gw.configPath, gw.baseDomain);
    if (!sub || !store.routes[sub]) {
      deleteInstance(db, id, now);
      return;
    }
    const owner = ownerForSubdomain(db, gw.baseDomain, subdomainForOrigin(old.browserOrigin, gw.baseDomain)!);
    if (owner && owner.id !== id) fail(409, 'CONFLICT');

    executeJournaledRouteAndDb(db, config, {
      subdomain: sub,
      instanceId: id,
      now,
      store,
      nextRoute: null,
      hooks,
      dbCommit: () => {
        deleteInstanceInTx(db, id, now);
      },
    });
  });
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
