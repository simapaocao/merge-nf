import { Database } from 'bun:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { McpAccessMode } from '@nf-hub/protocol';
import { audit } from './db';
import {
  NfLiveError,
  loadGatewayRoutesMap,
  nfAuthMe,
  nfRequest,
  resolveUpstreamTarget,
  type NfRequestFn,
} from './nf-live-client';
import { ABSOLUTE_SESSION_MAX_MS, deriveStatusAfterSuccess } from './nf-live-credentials';
import { liveCredentialAad, loadOrCreateSealKey, readSealKeyReadonly, sealSecret, unsealLegacyDotBinding } from './seal';
import type { Config } from './config';

export interface DotBindingImportOptions {
  dotDbPath: string;
  dotSealKeyPath: string;
  targetDb: Database;
  targetSealKeyPath: string;
  config: Config;
  routesPath?: string;
  accessMode?: McpAccessMode;
  dryRun?: boolean;
  probe?: boolean;
  now?: number;
  requestFn?: NfRequestFn;
  allowLoopback?: boolean;
}

export interface DotBindingImportEntry {
  legacyKey: string;
  alias: string;
  username: string;
  outcome: 'migrated' | 'would_migrate' | 'skipped_unmatched' | 'skipped_ambiguous' | 'failed_decrypt';
  matchedBy?: 'gateway_subdomain' | 'origin_label' | 'alias' | 'instance_id';
  instanceId?: string;
  status?: string;
  errorCode?: string | null;
}

export interface DotBindingImportReport {
  dryRun: boolean;
  probed: boolean;
  total: number;
  migrated: number;
  validCount: number;
  expiredOrRevokedCount: number;
  unreachableCount: number;
  skippedCount: number;
  failedDecryptCount: number;
  entries: DotBindingImportEntry[];
}

function readLegacyRoutes(routesPath?: string): Map<string, string> {
  const bySubdomain = new Map<string, string>();
  if (!routesPath || !existsSync(routesPath)) return bySubdomain;
  try {
    const raw = JSON.parse(readFileSync(routesPath, 'utf8')) as {
      v?: number;
      routes?: Record<string, { subdomain?: string; publicUrl?: string }>;
    };
    if (raw?.v === 1 && raw.routes && typeof raw.routes === 'object') {
      for (const r of Object.values(raw.routes)) {
        if (r.subdomain && r.publicUrl) {
          try {
            bySubdomain.set(r.subdomain.toLowerCase(), new URL(r.publicUrl).origin.toLowerCase());
          } catch { /* ignore */ }
        }
      }
    }
  } catch { /* ignore */ }
  return bySubdomain;
}

/**
 * One-off offline re-encryption importer from legacy `dot-mcp.sqlite` + old `seal.key`
 * into Merge NF `hub.sqlite` + independent Merge NF `seal.key`.
 *
 * Security invariants:
 * - Source database & old seal key are opened strictly read-only.
 * - Zero plaintext tokens, sealed blobs, or key bytes ever appear in reports, logs, or audit records.
 * - All high-risk file/git/browser permissions default to OFF (0).
 */
export async function importDotBindings(opts: DotBindingImportOptions): Promise<DotBindingImportReport> {
  const now = opts.now ?? Date.now();
  const accessMode: McpAccessMode = opts.accessMode ?? 'readonly';
  const dryRun = opts.dryRun === true;
  const probe = opts.probe === true;
  const send = opts.requestFn ?? nfRequest;

  const oldKey = readSealKeyReadonly(resolve(opts.dotSealKeyPath));
  const targetSealKey = dryRun && !existsSync(opts.targetSealKeyPath)
    ? Buffer.alloc(32, 1) // never create a seal.key during dry-run
    : loadOrCreateSealKey(opts.targetSealKeyPath);

  const dotDb = new Database(resolve(opts.dotDbPath), { readonly: true, strict: true });
  let legacyRows: Array<{ instanceKey: string; alias: string; username: string; sealedToken: string; updatedAt: number }>;
  try {
    dotDb.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000;');
    legacyRows = dotDb.query<{
      instanceKey: string; alias: string; username: string; sealedToken: string; updatedAt: number;
    }, []>('SELECT instanceKey, alias, username, sealedToken, updatedAt FROM nf_bindings ORDER BY instanceKey').all();
  } finally {
    dotDb.close();
  }

  const instances = opts.targetDb.query<{
    id: string; alias: string; browserBaseUrl: string; browserOrigin: string; nfVersion: string | null;
  }, []>('SELECT id, alias, browserBaseUrl, browserOrigin, nfVersion FROM instances').all();
  const routesMap = loadGatewayRoutesMap(opts.config);
  const legacyRouteOrigins = readLegacyRoutes(opts.routesPath ?? opts.config.gateway?.configPath);

  const entries: DotBindingImportEntry[] = [];
  let migrated = 0;
  let validCount = 0;
  let expiredOrRevokedCount = 0;
  let unreachableCount = 0;
  let skippedCount = 0;
  let failedDecryptCount = 0;

  for (const row of legacyRows) {
    const keyLower = row.instanceKey.trim().toLowerCase();
    const aliasLower = row.alias.trim().toLowerCase();

    let matches: typeof instances = [];
    let matchedBy: DotBindingImportEntry['matchedBy'];

    const mappedOrigin = legacyRouteOrigins.get(keyLower);
    if (mappedOrigin) {
      matches = instances.filter(i => i.browserOrigin.toLowerCase() === mappedOrigin);
      if (matches.length) matchedBy = 'gateway_subdomain';
    }
    if (!matches.length) {
      matches = instances.filter(i => {
        try {
          const host = new URL(i.browserOrigin).hostname.toLowerCase();
          return host.split('.')[0] === keyLower;
        } catch {
          return false;
        }
      });
      if (matches.length) matchedBy = 'origin_label';
    }
    if (!matches.length) {
      matches = instances.filter(i => i.id.toLowerCase() === keyLower);
      if (matches.length) matchedBy = 'instance_id';
    }
    if (!matches.length) {
      matches = instances.filter(i => i.alias.trim().toLowerCase() === aliasLower || i.alias.trim().toLowerCase() === keyLower);
      if (matches.length) matchedBy = 'alias';
    }

    if (matches.length === 0) {
      skippedCount += 1;
      entries.push({ legacyKey: row.instanceKey, alias: row.alias, username: row.username, outcome: 'skipped_unmatched' });
      continue;
    }
    if (matches.length > 1) {
      skippedCount += 1;
      entries.push({ legacyKey: row.instanceKey, alias: row.alias, username: row.username, outcome: 'skipped_ambiguous' });
      continue;
    }

    const inst = matches[0]!;
    const rawToken = unsealLegacyDotBinding(oldKey, row.instanceKey, row.sealedToken);
    if (!rawToken) {
      failedDecryptCount += 1;
      entries.push({
        legacyKey: row.instanceKey,
        alias: row.alias,
        username: row.username,
        instanceId: inst.id,
        matchedBy,
        outcome: 'failed_decrypt',
        errorCode: 'DECRYPT_FAILED',
      });
      continue;
    }

    const boundAt = Number.isFinite(row.updatedAt) && row.updatedAt > 0 ? Math.floor(row.updatedAt) : now;
    const hardExpiresAt = boundAt + ABSOLUTE_SESSION_MAX_MS;
    let status = deriveStatusAfterSuccess(hardExpiresAt, now);
    let verifiedUsername = row.username;
    let userRole: string | null = null;
    let nfVersion = inst.nfVersion;
    let lastVerifiedAt: number | null = null;
    let lastCheckAt: number | null = null;
    let lastErrorCode: string | null = null;
    let lastErrorDetail: string | null = null;

    if (probe) {
      const target = resolveUpstreamTarget(opts.config, inst, routesMap);
      lastCheckAt = now;
      try {
        const me = await nfAuthMe(target, rawToken, {
          requestFn: send,
          allowLoopback: opts.allowLoopback ?? opts.config.devHttp,
        });
        verifiedUsername = me.username || verifiedUsername;
        userRole = me.role;
        nfVersion = me.nfVersion ?? nfVersion;
        lastVerifiedAt = now;
        status = deriveStatusAfterSuccess(hardExpiresAt, now);
        validCount += 1;
      } catch (err) {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, '探活失败');
        lastErrorCode = nfErr.code;
        lastErrorDetail = nfErr.code === 'AUTH_EXPIRED'
          ? '迁入令牌已过期，请重新授权'
          : nfErr.code === 'AUTH_REVOKED'
            ? '迁入令牌已被撤销，请重新授权'
            : nfErr.code === 'AUTH_INVALID'
              ? '迁入令牌无效，请重新授权'
              : nfErr.code === 'FORBIDDEN'
                ? '迁入令牌权限不足'
                : '迁入时目标实例不可达，已保留密文待后续探活';
        if (nfErr.code === 'AUTH_EXPIRED' || nfErr.code === 'AUTH_INVALID') {
          status = 'expired';
          expiredOrRevokedCount += 1;
        } else if (nfErr.code === 'AUTH_REVOKED') {
          status = 'revoked';
          expiredOrRevokedCount += 1;
        } else if (nfErr.code === 'FORBIDDEN') {
          status = 'forbidden';
        } else {
          status = 'unreachable';
          unreachableCount += 1;
        }
      }
    }

    if (!dryRun) {
      const reEncrypted = sealSecret(targetSealKey, liveCredentialAad(inst.id, inst.browserOrigin), rawToken);
      opts.targetDb.query(`
        INSERT OR REPLACE INTO nf_live_credentials(
          instanceId, authKind, username, userRole, sealedToken,
          boundAt, issuedAt, hardExpiresAt, expiryBasis, status,
          lastVerifiedAt, lastCheckAt, lastErrorCode, lastErrorDetail,
          nfVersion, capabilitiesJson,
          mcpAccessMode, allowGitWrite, allowFileWrite, allowFileDelete, allowBrowser, allowedRootPrefixesJson
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        inst.id,
        'nf_session',
        verifiedUsername,
        userRole,
        reEncrypted,
        boundAt,
        null,
        hardExpiresAt,
        'estimated',
        status,
        lastVerifiedAt,
        lastCheckAt,
        lastErrorCode,
        lastErrorDetail,
        nfVersion,
        null,
        accessMode,
        0,
        0,
        0,
        0,
        null,
      );
      audit(opts.targetDb, now, 'live_cred.import', inst.id);
      migrated += 1;
    }

    entries.push({
      legacyKey: row.instanceKey,
      alias: row.alias,
      username: verifiedUsername,
      instanceId: inst.id,
      matchedBy,
      outcome: dryRun ? 'would_migrate' : 'migrated',
      status,
      errorCode: lastErrorCode,
    });
  }

  return {
    dryRun,
    probed: probe,
    total: legacyRows.length,
    migrated,
    validCount,
    expiredOrRevokedCount,
    unreachableCount,
    skippedCount,
    failedDecryptCount,
    entries,
  };
}
