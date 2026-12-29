import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import {
  EMPTY_SCOPE,
  LIMITS,
  createInstanceSchema,
  type CreateInstance,
  type EmbedVerificationBasis,
  type GatewayRoute,
  type Instance,
  type UpdateInstance,
  type VersionSource,
} from '@nf-hub/protocol';
import { browserBase, type Config } from './config';
import { audit, changed } from './db';
import { fail, validated } from './errors';

export type InstanceRecord = Pick<
  Instance,
  | 'id'
  | 'alias'
  | 'color'
  | 'browserBaseUrl'
  | 'embedStatus'
  | 'generation'
  | 'lastContactAt'
  | 'lastSuccessAt'
  | 'lastError'
  | 'sessionCount'
  | 'connectorVersion'
  | 'nfVersion'
> & {
  groupName: string;
  sortOrder: number;
  favorite: number;
  browserOrigin: string;
  runSeq: number;
  authState: 'unpaired' | 'active' | 'revoked';
  scopeJson: string | null;
  capabilitiesJson: string | null;
  snapshotHash: string | null;
  verifiedTargetFingerprint: string | null;
  connectorVersionSource: VersionSource | null;
  connectorVersionReportedAt: number | null;
  nfVersionReportedAt: number | null;
};

export type RouteFingerprintInput = Pick<
  GatewayRoute,
  'upstreamUrl' | 'upstreamHostHeader' | 'tlsMode' | 'tlsFingerprintSha256'
>;

export function computeTargetFingerprint(
  normalizedPublicBaseUrl: string,
  route?: RouteFingerprintInput | null,
): string {
  const pub = new URL(normalizedPublicBaseUrl);
  let routePart: Record<string, unknown> | null = null;
  if (route) {
    const up = new URL(route.upstreamUrl);
    const defaultPort = up.protocol === 'https:' ? '443' : '80';
    routePart = {
      protocol: up.protocol,
      hostname: up.hostname.toLowerCase(),
      port: up.port || defaultPort,
      pathname: up.pathname,
      upstreamHostHeader: route.upstreamHostHeader ?? null,
      tlsMode: route.tlsMode,
      tlsFingerprintSha256: route.tlsFingerprintSha256 ?? null,
    };
  }
  return createHash('sha256')
    .update(
      JSON.stringify({
        publicBaseUrl: normalizedPublicBaseUrl,
        publicOrigin: pub.origin,
        publicPathname: pub.pathname,
        route: routePart,
      }),
    )
    .digest('hex');
}

export function resolveEmbedVerificationBasis(
  embedStatus: Instance['embedStatus'],
  verifiedTargetFingerprint: string | null,
  currentTargetFingerprint?: string,
): EmbedVerificationBasis | null {
  if (embedStatus !== 'verified') return null;
  if (!verifiedTargetFingerprint) return 'legacy';
  if (currentTargetFingerprint && verifiedTargetFingerprint !== currentTargetFingerprint) return 'legacy';
  return 'current';
}

export function instanceRecord(db: Database, id: string): InstanceRecord {
  return db.query<InstanceRecord, [string]>('SELECT * FROM instances WHERE id=?').get(id) ?? fail(404, 'NOT_FOUND');
}

export function instanceDto(
  r: InstanceRecord,
  now: number,
  routeLookup?: (browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null,
): Instance {
  const route = routeLookup ? routeLookup(r.browserBaseUrl, r.browserOrigin) : undefined;
  const currentFp = route !== undefined ? computeTargetFingerprint(r.browserBaseUrl, route) : undefined;
  return {
    id: r.id,
    alias: r.alias,
    group: r.groupName,
    color: r.color,
    order: r.sortOrder,
    favorite: !!r.favorite,
    browserBaseUrl: r.browserBaseUrl,
    embedStatus: r.embedStatus,
    embedVerificationBasis: resolveEmbedVerificationBasis(r.embedStatus, r.verifiedTargetFingerprint, currentFp),
    generation: r.generation,
    scope: r.scopeJson ? JSON.parse(r.scopeJson) : EMPTY_SCOPE,
    connection:
      r.authState === 'active'
        ? r.lastContactAt !== null && now - r.lastContactAt <= LIMITS.lostMs
          ? 'connected'
          : 'lost'
        : r.authState,
    freshness:
      r.lastSuccessAt === null ? 'never' : now - r.lastSuccessAt <= LIMITS.freshMs ? 'fresh' : 'stale',
    lastContactAt: r.lastContactAt,
    lastSuccessAt: r.lastSuccessAt,
    lastError: r.lastError,
    sessionCount: r.sessionCount,
    connectorVersion: r.connectorVersion,
    connectorVersionSource: r.connectorVersion ? r.connectorVersionSource ?? 'pairing' : null,
    connectorVersionReportedAt: r.connectorVersionReportedAt ?? null,
    nfVersion: r.nfVersion,
    nfVersionReportedAt: r.nfVersionReportedAt ?? null,
    capabilities: r.capabilitiesJson ? JSON.parse(r.capabilitiesJson) : null,
  };
}

export function listInstances(
  db: Database,
  now: number,
  routeLookup?: (browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null,
) {
  return {
    items: db
      .query<InstanceRecord, []>(
        'SELECT * FROM instances ORDER BY favorite DESC,sortOrder,alias COLLATE NOCASE,id',
      )
      .all()
      .map(r => instanceDto(r, now, routeLookup)),
  };
}

export function uniqueOrigin(db: Database, origin: string, id: string) {
  if (db.query('SELECT 1 FROM instances WHERE browserOrigin=? AND id<>?').get(origin, id)) fail(409, 'CONFLICT');
  // Bound the authenticated document's frame-src header below typical proxy header limits.
  const { bytes } = db
    .query<{ bytes: number }, [string]>(
      'SELECT coalesce(sum(length(browserOrigin)+1),0) AS bytes FROM instances WHERE id<>?',
    )
    .get(id)!;
  if (bytes + origin.length + 1 > 6000) fail(409, 'CONFLICT');
}

export function insertInstanceInTx(
  db: Database,
  cfg: Config,
  raw: CreateInstance,
  now: number,
  options: {
    id?: string;
    route?: RouteFingerprintInput | null;
    routeLookup?: (browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null;
  } = {},
): Instance {
  const data = validated(createInstanceSchema, raw);
  const { base, origin } = browserBase(data.browserBaseUrl, cfg);
  const id = options.id ?? crypto.randomUUID();
  uniqueOrigin(db, origin, id);
  const targetFp = computeTargetFingerprint(base, options.route ?? null);
  const verifiedFp = data.embedStatus === 'verified' ? targetFp : null;
  db.query(
    'INSERT INTO instances(id,alias,groupName,color,sortOrder,favorite,browserBaseUrl,browserOrigin,embedStatus,verifiedTargetFingerprint) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(id, data.alias, data.group, data.color, data.order, Number(data.favorite), base, origin, data.embedStatus, verifiedFp);
  changed(db);
  audit(db, now, 'instance.create', id);
  return instanceDto(instanceRecord(db, id), now, options.routeLookup);
}

export function createInstance(
  db: Database,
  cfg: Config,
  raw: CreateInstance,
  now: number,
  routeLookup?: (browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null,
) {
  const data = validated(createInstanceSchema, raw);
  const { base, origin } = browserBase(data.browserBaseUrl, cfg);
  const existingRoute = routeLookup ? routeLookup(base, origin) : null;
  return db.transaction(() => insertInstanceInTx(db, cfg, raw, now, { route: existingRoute, routeLookup })).immediate();
}

export function applyInstanceUpdateInTx(
  db: Database,
  cfg: Config,
  id: string,
  data: UpdateInstance,
  now: number,
  options: {
    oldRoute?: RouteFingerprintInput | null;
    newRoute?: RouteFingerprintInput | null;
    forceResetEmbed?: boolean;
    routeLookup?: (browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null;
  } = {},
): Instance {
  const old = instanceRecord(db, id);
  const { base, origin } = browserBase(data.browserBaseUrl ?? old.browserBaseUrl, cfg);
  // Connector authorization is bound to tokenHash, generation and authState; the browser entry point is
  // only metadata. Editing it must not revoke credentials or pending codes, so no credential row, pairing
  // row or generation is touched here and a revoked instance stays revoked.
  uniqueOrigin(db, origin, id);
  const oldFp = computeTargetFingerprint(old.browserBaseUrl, options.oldRoute ?? null);
  const newFp = computeTargetFingerprint(base, options.newRoute ?? null);
  const targetChanged = options.forceResetEmbed === true || base !== old.browserBaseUrl || oldFp !== newFp;

  let nextEmbedStatus: Instance['embedStatus'];
  let nextVerifiedFp: string | null;
  if (targetChanged) {
    nextEmbedStatus = 'unverified';
    nextVerifiedFp = null;
  } else {
    nextEmbedStatus = data.embedStatus ?? old.embedStatus;
    if (nextEmbedStatus !== 'verified') {
      nextVerifiedFp = null;
    } else if (data.embedStatus === 'verified') {
      nextVerifiedFp = newFp;
    } else {
      nextVerifiedFp = old.verifiedTargetFingerprint;
    }
  }

  db.query(
    'UPDATE instances SET alias=?,groupName=?,color=?,sortOrder=?,favorite=?,browserBaseUrl=?,browserOrigin=?,embedStatus=?,verifiedTargetFingerprint=? WHERE id=?',
  ).run(
    data.alias ?? old.alias,
    data.group ?? old.groupName,
    data.color ?? old.color,
    data.order ?? old.sortOrder,
    Number(data.favorite ?? !!old.favorite),
    base,
    origin,
    nextEmbedStatus,
    nextVerifiedFp,
    id,
  );
  changed(db);
  audit(db, now, 'instance.update', id);
  return instanceDto(instanceRecord(db, id), now, options.routeLookup);
}

export function updateInstance(
  db: Database,
  cfg: Config,
  id: string,
  data: UpdateInstance,
  now: number,
  routeLookup?: (browserBaseUrl: string, browserOrigin: string) => RouteFingerprintInput | null,
) {
  return db
    .transaction(() => {
      const old = instanceRecord(db, id);
      const { base, origin } = browserBase(data.browserBaseUrl ?? old.browserBaseUrl, cfg);
      const oldRoute = routeLookup ? routeLookup(old.browserBaseUrl, old.browserOrigin) : null;
      const newRoute = routeLookup ? routeLookup(base, origin) : null;
      return applyInstanceUpdateInTx(db, cfg, id, data, now, { oldRoute, newRoute, routeLookup });
    })
    .immediate();
}

export function deleteInstanceInTx(db: Database, id: string, now: number): InstanceRecord {
  const existing = instanceRecord(db, id);
  if (!db.query('DELETE FROM instances WHERE id=?').run(id).changes) fail(404, 'NOT_FOUND');
  changed(db);
  audit(db, now, 'instance.delete', id);
  return existing;
}

export function deleteInstance(db: Database, id: string, now: number) {
  db.transaction(() => {
    deleteInstanceInTx(db, id, now);
  }).immediate();
}
