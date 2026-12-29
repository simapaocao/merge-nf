import type { Database } from 'bun:sqlite';
import type {
  BindLiveCredentialLogin,
  BindLiveCredentialMfa,
  BindLiveCredentialResponse,
  BindLiveCredentialToken,
  ExpiryBasis,
  LiveCredentialPublic,
  LiveCredentialStatus,
  LivePermissionsInput,
  McpAccessMode,
  McpAuditLog,
  McpSettings,
  TestLiveCredentialResponse,
  UpdateMcpSettings,
} from '@nf-hub/protocol';
import { DEFAULT_NF_LIVE_CHECK_INTERVAL_MS, type Config } from './config';
import { audit } from './db';
import { instanceRecord } from './instances';
import {
  NfLiveError,
  loadGatewayRoutesMap,
  nfAuthLogin,
  nfAuthLogout,
  nfAuthMe,
  nfAuthMfaVerify,
  nfRequest,
  resolveUpstreamTarget,
  type NfLiveErrorCode,
  type NfPermissionTier,
  type NfRequestFn,
  type NfUpstreamTarget,
} from './nf-live-client';
import { liveCredentialAad, loadOrCreateSealKey, sealSecret, unsealSecret } from './seal';

/** NarraFork enforces a 30-day absolute hard ceiling on `nfs_` tokens. */
export const ABSOLUTE_SESSION_MAX_MS = 30 * 24 * 3600 * 1000;
/** Per user requirement: NO 5-day early login warning. Only warn when <= 24h remain or on real 401. */
export const IMMINENT_EXPIRY_MS = 24 * 3600 * 1000;

interface CredentialRow {
  instanceId: string;
  authKind: 'nf_session';
  username: string;
  userRole: string | null;
  sealedToken: string;
  boundAt: number;
  issuedAt: number | null;
  hardExpiresAt: number | null;
  expiryBasis: ExpiryBasis;
  status: LiveCredentialStatus;
  lastVerifiedAt: number | null;
  lastCheckAt: number | null;
  lastErrorCode: string | null;
  lastErrorDetail: string | null;
  nfVersion: string | null;
  capabilitiesJson: string | null;
  mcpAccessMode: McpAccessMode;
  allowGitWrite: number;
  allowFileWrite: number;
  allowFileDelete: number;
  allowBrowser: number;
  allowedRootPrefixesJson: string | null;
}

export interface LiveServiceOptions {
  sealKey?: Buffer;
  clock?: () => number;
  requestFn?: NfRequestFn;
  allowLoopback?: boolean;
  jitterFn?: () => number;
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function deriveStatusAfterSuccess(hardExpiresAt: number | null, now: number): LiveCredentialStatus {
  if (hardExpiresAt !== null && hardExpiresAt - now <= IMMINENT_EXPIRY_MS) {
    return 'expiring_imminent';
  }
  return 'valid';
}

function toPublicCredential(row: CredentialRow, now: number): LiveCredentialPublic {
  const hoursUntilHardExpiry = row.hardExpiresAt !== null
    ? Math.max(0, Math.round(((row.hardExpiresAt - now) / 3600_000) * 10) / 10)
    : null;
  const effectiveStatus: LiveCredentialStatus =
    row.status === 'valid' && row.hardExpiresAt !== null && row.hardExpiresAt - now <= IMMINENT_EXPIRY_MS
      ? 'expiring_imminent'
      : row.status;
  return {
    instanceId: row.instanceId,
    authKind: row.authKind,
    username: row.username,
    userRole: row.userRole,
    boundAt: row.boundAt,
    issuedAt: row.issuedAt,
    hardExpiresAt: row.hardExpiresAt,
    expiryBasis: row.expiryBasis,
    hoursUntilHardExpiry,
    status: effectiveStatus,
    lastVerifiedAt: row.lastVerifiedAt,
    lastCheckAt: row.lastCheckAt,
    lastErrorCode: row.lastErrorCode,
    lastErrorDetail: row.lastErrorDetail,
    nfVersion: row.nfVersion,
    capabilities: parseJsonStringArray(row.capabilitiesJson),
    mcpAccessMode: row.mcpAccessMode,
    allowGitWrite: row.allowGitWrite === 1,
    allowFileWrite: row.allowFileWrite === 1,
    allowFileDelete: row.allowFileDelete === 1,
    allowBrowser: row.allowBrowser === 1,
    allowedRootPrefixes: parseJsonStringArray(row.allowedRootPrefixesJson),
  };
}

function scrubDetail(raw: string | null | undefined, max = 220): string | null {
  if (!raw) return null;
  const scrubbed = raw
    .replace(/\b(nfs|nfat|nfrt|nfdot|nfdotr|ct1)_[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .trim();
  return scrubbed.length > max ? scrubbed.slice(0, max) : scrubbed;
}

export class NfLiveCredentialService {
  readonly sealKey: Buffer;
  readonly clock: () => number;
  readonly requestFn: NfRequestFn;
  readonly allowLoopback: boolean;
  private readonly jitterFn: () => number;
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    readonly db: Database,
    readonly config: Config,
    opts: LiveServiceOptions = {},
  ) {
    this.sealKey = opts.sealKey ?? loadOrCreateSealKey(config.sealKeyPath);
    this.clock = opts.clock ?? Date.now;
    this.requestFn = opts.requestFn ?? nfRequest;
    this.allowLoopback = opts.allowLoopback ?? config.devHttp;
    this.jitterFn = opts.jitterFn ?? (() => Math.floor(Math.random() * 15 * 60 * 1000));
  }

  private getRow(instanceId: string): CredentialRow | null {
    return this.db.query<CredentialRow, [string]>('SELECT * FROM nf_live_credentials WHERE instanceId=?').get(instanceId) ?? null;
  }

  getTarget(instanceId: string): NfUpstreamTarget {
    const inst = instanceRecord(this.db, instanceId);
    const routesMap = loadGatewayRoutesMap(this.config);
    return resolveUpstreamTarget(this.config, inst, routesMap);
  }

  listInstancesWithTargets(): Array<{
    id: string;
    alias: string;
    groupName: string;
    browserBaseUrl: string;
    browserOrigin: string;
    authState: string;
    lastContactAt: number | null;
    lastSuccessAt: number | null;
    sessionCount: number | null;
    nfVersion: string | null;
    target: NfUpstreamTarget;
    credential: CredentialRow | null;
  }> {
    const routesMap = loadGatewayRoutesMap(this.config);
    const rows = this.db.query<{
      id: string; alias: string; groupName: string; browserBaseUrl: string; browserOrigin: string;
      authState: string; lastContactAt: number | null; lastSuccessAt: number | null; sessionCount: number | null; nfVersion: string | null;
    }, []>(
      'SELECT id, alias, groupName, browserBaseUrl, browserOrigin, authState, lastContactAt, lastSuccessAt, sessionCount, nfVersion FROM instances ORDER BY favorite DESC, sortOrder, alias COLLATE NOCASE, id',
    ).all();
    const creds = new Map<string, CredentialRow>();
    for (const c of this.db.query<CredentialRow, []>('SELECT * FROM nf_live_credentials').all()) {
      creds.set(c.instanceId, c);
    }
    return rows.map(r => ({
      ...r,
      target: resolveUpstreamTarget(this.config, r, routesMap),
      credential: creds.get(r.id) ?? null,
    }));
  }

  listPublicCredentials(now = this.clock()): LiveCredentialPublic[] {
    return this.db
      .query<CredentialRow, []>('SELECT * FROM nf_live_credentials ORDER BY instanceId')
      .all()
      .map(r => toPublicCredential(r, now));
  }

  getPublicCredential(instanceId: string, now = this.clock()): LiveCredentialPublic | null {
    const row = this.getRow(instanceId);
    return row ? toPublicCredential(row, now) : null;
  }

  private saveCredential(params: {
    instanceId: string;
    browserOrigin: string;
    rawToken: string;
    username: string;
    userRole: string | null;
    nfVersion: string | null;
    expiryBasis: ExpiryBasis;
    issuedAt: number | null;
    hardExpiresAt: number | null;
    mcpAccessMode?: McpAccessMode;
    preserveExistingPermissions?: boolean;
  }, now: number): LiveCredentialPublic {
    const existing = this.getRow(params.instanceId);
    const sealedToken = sealSecret(this.sealKey, liveCredentialAad(params.instanceId, params.browserOrigin), params.rawToken);
    const status = deriveStatusAfterSuccess(params.hardExpiresAt, now);
    const mode = params.preserveExistingPermissions && existing
      ? existing.mcpAccessMode
      : (params.mcpAccessMode ?? existing?.mcpAccessMode ?? 'readonly');
    const allowGitWrite = params.preserveExistingPermissions && existing ? existing.allowGitWrite : 0;
    const allowFileWrite = params.preserveExistingPermissions && existing ? existing.allowFileWrite : 0;
    const allowFileDelete = params.preserveExistingPermissions && existing ? existing.allowFileDelete : 0;
    const allowBrowser = params.preserveExistingPermissions && existing ? existing.allowBrowser : 0;
    const allowedRootPrefixesJson = existing?.allowedRootPrefixesJson ?? null;
    const capabilitiesJson = existing?.capabilitiesJson ?? null;

    this.db.query(`
      INSERT OR REPLACE INTO nf_live_credentials(
        instanceId, authKind, username, userRole, sealedToken,
        boundAt, issuedAt, hardExpiresAt, expiryBasis, status,
        lastVerifiedAt, lastCheckAt, lastErrorCode, lastErrorDetail,
        nfVersion, capabilitiesJson,
        mcpAccessMode, allowGitWrite, allowFileWrite, allowFileDelete, allowBrowser, allowedRootPrefixesJson
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      params.instanceId,
      'nf_session',
      params.username,
      params.userRole,
      sealedToken,
      now,
      params.issuedAt,
      params.hardExpiresAt,
      params.expiryBasis,
      status,
      now,
      now,
      null,
      null,
      params.nfVersion,
      capabilitiesJson,
      mode,
      allowGitWrite,
      allowFileWrite,
      allowFileDelete,
      allowBrowser,
      allowedRootPrefixesJson,
    );
    audit(this.db, now, 'live_cred.bind', params.instanceId);
    return toPublicCredential(this.getRow(params.instanceId)!, now);
  }

  async bindWithLogin(instanceId: string, input: BindLiveCredentialLogin): Promise<BindLiveCredentialResponse> {
    const now = this.clock();
    const inst = instanceRecord(this.db, instanceId);
    const target = this.getTarget(instanceId);
    try {
      const loginRes = await nfAuthLogin(target, input.username, input.password, {
        requestFn: this.requestFn,
        allowLoopback: this.allowLoopback,
      });
      if (loginRes.kind === 'mfa_required') {
        return { status: 'mfa_required', mfaToken: loginRes.mfaToken, methods: loginRes.methods };
      }
      // Best-effort check /api/auth/me to fetch canonical username/role/version.
      let username = loginRes.username;
      let userRole = loginRes.role;
      let nfVersion: string | null = inst.nfVersion;
      try {
        const me = await nfAuthMe(target, loginRes.token, { requestFn: this.requestFn, allowLoopback: this.allowLoopback });
        username = me.username || username;
        userRole = me.role ?? userRole;
        nfVersion = me.nfVersion ?? nfVersion;
      } catch { /* keep login response values */ }
      const credential = this.saveCredential({
        instanceId,
        browserOrigin: inst.browserOrigin,
        rawToken: loginRes.token,
        username,
        userRole,
        nfVersion,
        expiryBasis: 'exact',
        issuedAt: now,
        hardExpiresAt: now + ABSOLUTE_SESSION_MAX_MS,
        mcpAccessMode: input.mcpAccessMode ?? 'readonly',
      }, now);
      return { status: 'bound', credential };
    } catch (err) {
      const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, '登录绑定失败');
      return { status: 'failed', errorCode: nfErr.code, errorDetail: scrubDetail(nfErr.message) ?? '登录绑定失败' };
    }
  }

  async bindWithMfa(instanceId: string, input: BindLiveCredentialMfa): Promise<BindLiveCredentialResponse> {
    const now = this.clock();
    const inst = instanceRecord(this.db, instanceId);
    const target = this.getTarget(instanceId);
    try {
      const res = await nfAuthMfaVerify(
        target,
        { mfaToken: input.mfaToken, method: input.method ?? 'totp', code: input.code },
        { requestFn: this.requestFn, allowLoopback: this.allowLoopback },
      );
      const me = await nfAuthMe(target, res.token, { requestFn: this.requestFn, allowLoopback: this.allowLoopback }).catch(() => null);
      const credential = this.saveCredential({
        instanceId,
        browserOrigin: inst.browserOrigin,
        rawToken: res.token,
        username: me?.username ?? res.username ?? 'user',
        userRole: me?.role ?? res.role,
        nfVersion: me?.nfVersion ?? inst.nfVersion,
        expiryBasis: 'exact',
        issuedAt: now,
        hardExpiresAt: now + ABSOLUTE_SESSION_MAX_MS,
        mcpAccessMode: input.mcpAccessMode ?? 'readonly',
      }, now);
      return { status: 'bound', credential };
    } catch (err) {
      const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, 'MFA 验证绑定失败');
      return { status: 'failed', errorCode: nfErr.code, errorDetail: scrubDetail(nfErr.message) ?? 'MFA 验证绑定失败' };
    }
  }

  async bindWithToken(instanceId: string, input: BindLiveCredentialToken): Promise<BindLiveCredentialResponse> {
    const now = this.clock();
    const inst = instanceRecord(this.db, instanceId);
    const target = this.getTarget(instanceId);
    const token = input.token.trim();
    try {
      const me = await nfAuthMe(target, token, { requestFn: this.requestFn, allowLoopback: this.allowLoopback });
      const credential = this.saveCredential({
        instanceId,
        browserOrigin: inst.browserOrigin,
        rawToken: token,
        username: me.username,
        userRole: me.role,
        nfVersion: me.nfVersion ?? inst.nfVersion,
        expiryBasis: 'estimated',
        issuedAt: null,
        hardExpiresAt: now + ABSOLUTE_SESSION_MAX_MS,
        mcpAccessMode: input.mcpAccessMode ?? 'readonly',
      }, now);
      return { status: 'bound', credential };
    } catch (err) {
      const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, '令牌校验失败');
      return { status: 'failed', errorCode: nfErr.code, errorDetail: scrubDetail(nfErr.message) ?? '令牌校验失败' };
    }
  }

  updatePermissions(instanceId: string, input: LivePermissionsInput): LiveCredentialPublic {
    const now = this.clock();
    const row = this.getRow(instanceId);
    if (!row) throw new NfLiveError('UNBOUND', 404, '实例尚未绑定实时凭据');
    const nextMode = input.mcpAccessMode ?? row.mcpAccessMode;
    const nextGit = input.allowGitWrite !== undefined ? Number(input.allowGitWrite) : row.allowGitWrite;
    const nextFileWrite = input.allowFileWrite !== undefined ? Number(input.allowFileWrite) : row.allowFileWrite;
    const nextFileDelete = input.allowFileDelete !== undefined ? Number(input.allowFileDelete) : row.allowFileDelete;
    const nextBrowser = input.allowBrowser !== undefined ? Number(input.allowBrowser) : row.allowBrowser;
    const nextRoots = input.allowedRootPrefixes !== undefined
      ? JSON.stringify(input.allowedRootPrefixes.map(p => p.trim()).filter(Boolean))
      : row.allowedRootPrefixesJson;
    this.db.query(`
      UPDATE nf_live_credentials
      SET mcpAccessMode=?, allowGitWrite=?, allowFileWrite=?, allowFileDelete=?, allowBrowser=?, allowedRootPrefixesJson=?
      WHERE instanceId=?
    `).run(nextMode, nextGit, nextFileWrite, nextFileDelete, nextBrowser, nextRoots, instanceId);
    audit(this.db, now, 'live_cred.permissions', instanceId);
    return toPublicCredential(this.getRow(instanceId)!, now);
  }

  async unbind(instanceId: string): Promise<boolean> {
    const now = this.clock();
    const row = this.getRow(instanceId);
    if (!row) return false;
    await this.bestEffortLogoutForInstanceDelete(instanceId);
    const changes = this.db.query('DELETE FROM nf_live_credentials WHERE instanceId=?').run(instanceId).changes;
    if (changes > 0) audit(this.db, now, 'live_cred.unbind', instanceId);
    return changes > 0;
  }

  async bestEffortLogoutForInstanceDelete(instanceId: string): Promise<void> {
    try {
      const row = this.getRow(instanceId);
      if (!row) return;
      const inst = this.db.query<{ id: string; alias: string; browserBaseUrl: string; browserOrigin: string }, [string]>(
        'SELECT id, alias, browserBaseUrl, browserOrigin FROM instances WHERE id=?',
      ).get(instanceId);
      if (!inst) return;
      const token = unsealSecret(this.sealKey, liveCredentialAad(instanceId, inst.browserOrigin), row.sealedToken);
      if (!token) return;
      const target = resolveUpstreamTarget(this.config, inst, loadGatewayRoutesMap(this.config));
      await nfAuthLogout(target, token, { requestFn: this.requestFn, allowLoopback: this.allowLoopback });
    } catch { /* best-effort only */ }
  }

  recordFailureFromLiveCall(instanceId: string, err: NfLiveError, now = this.clock()): void {
    const row = this.getRow(instanceId);
    if (!row) return;
    const detail = scrubDetail(err.message);
    if (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_INVALID') {
      this.db.query('UPDATE nf_live_credentials SET status=?, lastCheckAt=?, lastErrorCode=?, lastErrorDetail=? WHERE instanceId=?')
        .run('expired', now, err.code, detail, instanceId);
      audit(this.db, now, 'live_cred.expired', instanceId);
    } else if (err.code === 'AUTH_REVOKED') {
      this.db.query('UPDATE nf_live_credentials SET status=?, lastCheckAt=?, lastErrorCode=?, lastErrorDetail=? WHERE instanceId=?')
        .run('revoked', now, err.code, detail, instanceId);
      audit(this.db, now, 'live_cred.revoked', instanceId);
    } else if (err.code === 'FORBIDDEN') {
      this.db.query('UPDATE nf_live_credentials SET status=?, lastCheckAt=?, lastErrorCode=?, lastErrorDetail=? WHERE instanceId=?')
        .run('forbidden', now, err.code, detail, instanceId);
    } else if (err.code === 'TLS_ERROR' || err.code === 'UPSTREAM_UNREACHABLE' || err.code === 'UPSTREAM_TIMEOUT' || err.code === 'UPSTREAM_5XX') {
      // Preserve sealed token — transient network/TLS failure is NOT token expiration!
      this.db.query('UPDATE nf_live_credentials SET status=?, lastCheckAt=?, lastErrorCode=?, lastErrorDetail=? WHERE instanceId=?')
        .run('unreachable', now, err.code, detail, instanceId);
    }
  }

  updateCapabilities(instanceId: string, capability: string, supported: boolean): void {
    const row = this.getRow(instanceId);
    if (!row) return;
    const set = new Set(parseJsonStringArray(row.capabilitiesJson));
    if (supported) set.add(capability);
    else set.delete(capability);
    this.db.query('UPDATE nf_live_credentials SET capabilitiesJson=? WHERE instanceId=?')
      .run(JSON.stringify([...set].sort()), instanceId);
  }

  async testCredential(instanceId: string): Promise<TestLiveCredentialResponse> {
    const now = this.clock();
    const row = this.getRow(instanceId);
    if (!row) throw new NfLiveError('UNBOUND', 404, '实例尚未绑定实时凭据');
    const inst = instanceRecord(this.db, instanceId);
    const token = unsealSecret(this.sealKey, liveCredentialAad(instanceId, inst.browserOrigin), row.sealedToken);
    if (!token) {
      this.db.query('UPDATE nf_live_credentials SET status=?, lastCheckAt=?, lastErrorCode=?, lastErrorDetail=? WHERE instanceId=?')
        .run('error', now, 'INTERNAL', '无法解密已存实时凭据', instanceId);
      const updated = toPublicCredential(this.getRow(instanceId)!, now);
      return { ok: false, status: updated.status, errorCode: 'INTERNAL', errorDetail: updated.lastErrorDetail, credential: updated };
    }
    const target = this.getTarget(instanceId);
    try {
      const me = await nfAuthMe(target, token, { requestFn: this.requestFn, allowLoopback: this.allowLoopback });
      const nextStatus = deriveStatusAfterSuccess(row.hardExpiresAt, now);
      this.db.query(`
        UPDATE nf_live_credentials
        SET username=?, userRole=?, nfVersion=coalesce(?, nfVersion), status=?,
            lastVerifiedAt=?, lastCheckAt=?, lastErrorCode=NULL, lastErrorDetail=NULL
        WHERE instanceId=?
      `).run(me.username || row.username, me.role ?? row.userRole, me.nfVersion, nextStatus, now, now, instanceId);
      const updated = toPublicCredential(this.getRow(instanceId)!, now);
      return { ok: true, status: updated.status, errorCode: null, errorDetail: null, credential: updated };
    } catch (err) {
      const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, '探活失败');
      this.recordFailureFromLiveCall(instanceId, nfErr, now);
      const updated = toPublicCredential(this.getRow(instanceId)!, now);
      return {
        ok: false,
        status: updated.status,
        errorCode: nfErr.code,
        errorDetail: updated.lastErrorDetail,
        credential: updated,
      };
    }
  }

  /**
   * Periodic 12h keep-alive sweep: triggers NarraFork's built-in 7-day sliding renewal
   * via `GET /api/auth/me` up to the 30-day absolute ceiling.
   * Circuit breaker: skips `expired`, `revoked`, `forbidden`, `error` so we stop hitting 401!
   */
  async runHealthCheckSweep(): Promise<Array<{ instanceId: string; status: LiveCredentialStatus; ok: boolean }>> {
    const candidates = this.db.query<{ instanceId: string }, []>(
      "SELECT instanceId FROM nf_live_credentials WHERE status IN ('valid','expiring_imminent','unreachable')",
    ).all();
    const results: Array<{ instanceId: string; status: LiveCredentialStatus; ok: boolean }> = [];
    for (const c of candidates) {
      try {
        const r = await this.testCredential(c.instanceId);
        results.push({ instanceId: c.instanceId, status: r.status, ok: r.ok });
      } catch {
        results.push({ instanceId: c.instanceId, status: 'error', ok: false });
      }
    }
    return results;
  }

  startKeepAliveLoop(): void {
    this.stopKeepAliveLoop();
    this.stopped = false;
    const schedule = () => {
      if (this.stopped) return;
      const base = this.getMcpSettings().healthCheckIntervalMs;
      const delay = base + Math.max(0, this.jitterFn());
      this.keepAliveTimer = setTimeout(() => {
        void this.runHealthCheckSweep().finally(() => schedule());
      }, delay);
      if (typeof this.keepAliveTimer === 'object' && 'unref' in this.keepAliveTimer) {
        this.keepAliveTimer.unref();
      }
    };
    schedule();
  }

  stopKeepAliveLoop(): void {
    this.stopped = true;
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  // --- Global MCP Settings ---
  getMcpSettings(): McpSettings {
    const rows = this.db.query<{ key: string; value: string }, []>('SELECT key, value FROM mcp_settings').all();
    const map = new Map(rows.map(r => [r.key, r.value]));
    const interval = Number(map.get('health_check_interval_ms') ?? DEFAULT_NF_LIVE_CHECK_INTERVAL_MS);
    return {
      writeEnabled: map.get('write_enabled') === '1',
      gitWriteEnabled: map.get('git_write_enabled') === '1',
      fileWriteEnabled: map.get('file_write_enabled') === '1',
      fileDeleteEnabled: map.get('file_delete_enabled') === '1',
      browserEnabled: map.get('browser_enabled') === '1',
      healthCheckIntervalMs: Number.isInteger(interval) && interval >= 60_000 ? interval : DEFAULT_NF_LIVE_CHECK_INTERVAL_MS,
    };
  }

  updateMcpSettings(input: UpdateMcpSettings): McpSettings {
    const now = this.clock();
    const set = this.db.query('INSERT OR REPLACE INTO mcp_settings(key, value) VALUES(?, ?)');
    this.db.transaction(() => {
      if (input.writeEnabled !== undefined) set.run('write_enabled', input.writeEnabled ? '1' : '0');
      if (input.gitWriteEnabled !== undefined) set.run('git_write_enabled', input.gitWriteEnabled ? '1' : '0');
      if (input.fileWriteEnabled !== undefined) set.run('file_write_enabled', input.fileWriteEnabled ? '1' : '0');
      if (input.fileDeleteEnabled !== undefined) set.run('file_delete_enabled', input.fileDeleteEnabled ? '1' : '0');
      if (input.browserEnabled !== undefined) set.run('browser_enabled', input.browserEnabled ? '1' : '0');
      if (input.healthCheckIntervalMs !== undefined) set.run('health_check_interval_ms', String(input.healthCheckIntervalMs));
      audit(this.db, now, 'mcp.settings');
    }).immediate();
    return this.getMcpSettings();
  }

  // --- Instance Resolution & Permission Gate ---
  resolveInstanceSelector(selector: string): ReturnType<NfLiveCredentialService['listInstancesWithTargets']>[number] | null {
    const q = selector.trim().toLowerCase();
    if (!q) return null;
    const all = this.listInstancesWithTargets();
    const subdomain = (origin: string) => {
      try {
        const host = new URL(origin).hostname.toLowerCase();
        return host.split('.')[0] ?? host;
      } catch {
        return origin.toLowerCase();
      }
    };
    return (
      all.find(i => i.id.toLowerCase() === q) ??
      all.find(i => i.alias.toLowerCase() === q) ??
      all.find(i => subdomain(i.browserOrigin) === q) ??
      all.find(i => i.browserOrigin.toLowerCase().includes(q) || i.alias.toLowerCase().includes(q)) ??
      null
    );
  }

  requireAuthorizedInstance(
    selector: string,
    tier: Exclude<NfPermissionTier, 'auth'>,
  ): {
    instanceId: string;
    alias: string;
    target: NfUpstreamTarget;
    token: string;
    row: CredentialRow;
    allowedRootPrefixes: string[];
  } {
    const entry = this.resolveInstanceSelector(selector);
    if (!entry) {
      const avail = this.listInstancesWithTargets().map(i => `${i.alias} (${i.id.slice(0, 8)})`).join(', ') || '无';
      throw new NfLiveError('NOT_FOUND', 404, `未找到 NF 实例 "${selector}"。可用实例：${avail}`);
    }
    const row = entry.credential;
    if (!row) {
      throw new NfLiveError('UNBOUND', 403, `NF 实例 "${entry.alias}" 尚未绑定实时凭据，请前往 Merge NF「连接管理」绑定后再操作（摘要查询仍可用）`);
    }
    if (row.mcpAccessMode === 'disabled') {
      throw new NfLiveError('INSTANCE_MCP_DISABLED', 403, `NF 实例 "${entry.alias}" 已关闭 MCP 实时访问`);
    }
    const settings = this.getMcpSettings();
    const mutatingTierErrorCode: Partial<Record<Exclude<NfPermissionTier, 'auth'>, NfLiveErrorCode>> = {
      session_write: 'WRITE_DISABLED',
      git_write: 'GIT_WRITE_DISABLED',
      file_write: 'FILE_WRITE_DISABLED',
      file_delete: 'FILE_DELETE_DISABLED',
      browser_control: 'BROWSER_DISABLED',
    };
    const mutatingCode = mutatingTierErrorCode[tier];
    if (mutatingCode && row.mcpAccessMode !== 'readwrite') {
      throw new NfLiveError(mutatingCode, 403, `NF 实例 "${entry.alias}" 当前为只读模式 (readonly)，已拦截 ${tier} 操作`);
    }

    if (tier === 'session_write') {
      if (!settings.writeEnabled) throw new NfLiveError('WRITE_DISABLED', 403, 'Merge NF 全局 MCP 写开关已关闭');
    } else if (tier === 'git_write') {
      if (!settings.gitWriteEnabled) throw new NfLiveError('GIT_WRITE_DISABLED', 403, 'Merge NF 全局 Git 写权限已关闭 (git_write_enabled=0)');
      if (row.allowGitWrite !== 1) throw new NfLiveError('GIT_WRITE_DISABLED', 403, `NF 实例 "${entry.alias}" 未开启 git_write 权限`);
    } else if (tier === 'file_write') {
      if (!settings.fileWriteEnabled) throw new NfLiveError('FILE_WRITE_DISABLED', 403, 'Merge NF 全局文件写权限已关闭 (file_write_enabled=0)');
      if (row.allowFileWrite !== 1) throw new NfLiveError('FILE_WRITE_DISABLED', 403, `NF 实例 "${entry.alias}" 未开启 file_write 权限`);
    } else if (tier === 'file_delete') {
      if (!settings.fileDeleteEnabled) throw new NfLiveError('FILE_DELETE_DISABLED', 403, 'Merge NF 全局文件删除权限已关闭 (file_delete_enabled=0，独立于 file_write)');
      if (row.allowFileDelete !== 1) throw new NfLiveError('FILE_DELETE_DISABLED', 403, `NF 实例 "${entry.alias}" 未开启 file_delete 权限（独立于 file_write）`);
    } else if (tier === 'browser_read') {
      if (!settings.browserEnabled) throw new NfLiveError('BROWSER_DISABLED', 403, 'Merge NF 全局浏览器会话权限已关闭');
    } else if (tier === 'browser_control') {
      if (!settings.browserEnabled || row.allowBrowser !== 1) {
        throw new NfLiveError('BROWSER_DISABLED', 403, `NF 实例 "${entry.alias}" 未开启 browser_control 权限`);
      }
    }
    if (row.status === 'expired' || row.status === 'revoked') {
      throw new NfLiveError(
        row.status === 'revoked' ? 'AUTH_REVOKED' : 'AUTH_EXPIRED',
        401,
        `NF 实例 "${entry.alias}" 实时凭据已${row.status === 'revoked' ? '撤销' : '过期'}，请前往 Merge NF「连接管理」重新授权`,
      );
    }
    const token = unsealSecret(this.sealKey, liveCredentialAad(entry.id, entry.browserOrigin), row.sealedToken);
    if (!token) throw new NfLiveError('INTERNAL', 500, `NF 实例 "${entry.alias}" 凭据解密失败`);
    return {
      instanceId: entry.id,
      alias: entry.alias,
      target: entry.target,
      token,
      row,
      allowedRootPrefixes: parseJsonStringArray(row.allowedRootPrefixesJson),
    };
  }

  // --- Structured MCP Audit Logs ---
  recordMcpAudit(entry: {
    actor: string;
    tool: string;
    action?: string | null;
    instanceId?: string | null;
    targetId?: string | null;
    permissionTier?: string | null;
    ok: boolean;
    errorCode?: string | null;
    durationMs?: number | null;
    detail?: string | null;
  }): void {
    const now = this.clock();
    this.db.query(`
      INSERT INTO mcp_audit_logs(at, actor, tool, action, instanceId, targetId, permissionTier, ok, errorCode, durationMs, detail)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      now,
      entry.actor.slice(0, 120),
      entry.tool.slice(0, 64),
      entry.action?.slice(0, 64) ?? null,
      entry.instanceId?.slice(0, 64) ?? null,
      entry.targetId?.slice(0, 120) ?? null,
      entry.permissionTier?.slice(0, 32) ?? null,
      entry.ok ? 1 : 0,
      entry.errorCode?.slice(0, 64) ?? null,
      entry.durationMs !== undefined && entry.durationMs !== null ? Math.max(0, Math.floor(entry.durationMs)) : null,
      scrubDetail(entry.detail),
    );
    this.db.query('DELETE FROM mcp_audit_logs WHERE id <= (SELECT MAX(id) - 2000 FROM mcp_audit_logs)').run();
  }

  listMcpAuditLogs(opts: { limit?: number; instanceId?: string } = {}): McpAuditLog[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rows = opts.instanceId
      ? this.db.query<{
          id: number; at: number; actor: string; tool: string; action: string | null;
          instanceId: string | null; targetId: string | null; permissionTier: string | null;
          ok: number; errorCode: string | null; durationMs: number | null; detail: string | null;
        }, [string, number]>(
          'SELECT * FROM mcp_audit_logs WHERE instanceId=? ORDER BY id DESC LIMIT ?',
        ).all(opts.instanceId, limit)
      : this.db.query<{
          id: number; at: number; actor: string; tool: string; action: string | null;
          instanceId: string | null; targetId: string | null; permissionTier: string | null;
          ok: number; errorCode: string | null; durationMs: number | null; detail: string | null;
        }, [number]>(
          'SELECT * FROM mcp_audit_logs ORDER BY id DESC LIMIT ?',
        ).all(limit);
    return rows.map(r => ({ ...r, ok: r.ok === 1 }));
  }
}
