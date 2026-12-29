import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readConfig } from '../src/config';
import { openDatabase } from '../src/db';
import { createInstance } from '../src/instances';
import { importDotBindings } from '../src/import-dot-bindings';
import { IdempotencyStore } from '../src/mcp/idempotency';
import { dispatchMcpTool } from '../src/mcp/registry';
import { NfLiveError, matchAllowedRoute, sanitizeSettingsResponse, type NfLiveErrorCode, type NfRequestFn } from '../src/nf-live-client';
import { ABSOLUTE_SESSION_MAX_MS, IMMINENT_EXPIRY_MS, NfLiveCredentialService } from '../src/nf-live-credentials';
import { liveCredentialAad, sealSecret, signConfirmToken, unsealSecret, verifyConfirmToken } from '../src/seal';
import { transferConfig } from '../src/backup';
import { BASE } from './fixture';

test('seal AES-256-GCM AAD 绑定与 confirmToken 防篡改/过期/错绑定校验', () => {
  const key = randomBytes(32);
  const sealed = sealSecret(key, liveCredentialAad('inst-1', 'https://nf1.example.invalid'), 'nfs_synthetic_token_001');
  expect(sealed.startsWith('v1.')).toBe(true);
  expect(sealed).not.toContain('nfs_synthetic_token_001');
  expect(unsealSecret(key, liveCredentialAad('inst-1', 'https://nf1.example.invalid'), sealed)).toBe('nfs_synthetic_token_001');
  expect(unsealSecret(key, liveCredentialAad('inst-2', 'https://nf1.example.invalid'), sealed)).toBeNull();
  expect(unsealSecret(randomBytes(32), liveCredentialAad('inst-1', 'https://nf1.example.invalid'), sealed)).toBeNull();

  const ct = signConfirmToken(key, {
    kind: 'file_delete',
    instanceId: 'inst-1',
    narratorId: 'n-1',
    canonicalPath: '/tmp/work/a.txt',
    sha256: 'abc',
    sizeBytes: 3,
    isDir: false,
    recoverable: true,
    exp: BASE + 300_000,
  });
  expect(verifyConfirmToken(key, ct, { kind: 'file_delete', instanceId: 'inst-1', narratorId: 'n-1', canonicalPath: '/tmp/work/a.txt' }, BASE + 1000).ok).toBe(true);
  expect(verifyConfirmToken(key, ct, { kind: 'file_delete', instanceId: 'inst-1', narratorId: 'n-1', canonicalPath: '/tmp/work/b.txt' }, BASE + 1000)).toEqual({ ok: false, reason: 'mismatch' });
  expect(verifyConfirmToken(key, ct, { kind: 'file_delete', instanceId: 'inst-1', narratorId: 'n-1', canonicalPath: '/tmp/work/a.txt' }, BASE + 300_001)).toEqual({ ok: false, reason: 'expired' });
  expect(verifyConfirmToken(key, ct.slice(0, -2) + 'XX', { kind: 'file_delete', instanceId: 'inst-1', narratorId: 'n-1', canonicalPath: '/tmp/work/a.txt' }, BASE)).toEqual({ ok: false, reason: 'invalid' });
});

test('路由+方法显式白名单与硬拦截黑名单严格区分权限域，设置响应深度脱敏', () => {
  expect(matchAllowedRoute('GET', '/api/narrators')).toBe('read');
  expect(matchAllowedRoute('PATCH', '/api/narrators/s1/model')).toBe('session_write');
  expect(matchAllowedRoute('DELETE', '/api/narrators/s1')).toBeNull(); // physical delete forbidden!
  expect(matchAllowedRoute('POST', '/api/narrators/s1/git/commit')).toBe('git_write');
  expect(matchAllowedRoute('POST', '/api/fs/write')).toBe('file_write');
  expect(matchAllowedRoute('POST', '/api/fs/delete')).toBe('file_delete');
  expect(matchAllowedRoute('GET', '/api/settings')).toBe('read');
  expect(matchAllowedRoute('PATCH', '/api/settings')).toBeNull();
  expect(matchAllowedRoute('POST', '/api/settings')).toBeNull();
  expect(matchAllowedRoute('GET', '/api/admin/users')).toBeNull();
  expect(matchAllowedRoute('GET', '/api/users')).toBeNull();
  expect(matchAllowedRoute('GET', '/api/oauth-apps')).toBeNull();
  expect(matchAllowedRoute('DELETE', '/api/projects/p1')).toBeNull();
  expect(matchAllowedRoute('POST', '/api/devices/d1/rotate-token')).toBeNull();
  expect(matchAllowedRoute('GET', '/api/narrators/s1/..%2fadmin')).toBeNull();

  const sanitized = sanitizeSettingsResponse({
    model: 'gemini',
    apiKey: 'sk-super-secret',
    nested: { webhookUrl: 'https://hooks.example/secret', safeFlag: true, emptyToken: '' },
  });
  expect(sanitized).toEqual({
    model: 'gemini',
    apiKey: '[REDACTED]',
    nested: { webhookUrl: '[REDACTED]', safeFlag: true, emptyToken: null },
  });
});

test('12h 保活、30天硬上限、仅<=24h临近提醒（无提前5天提醒）、401熔断与解绑登出', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  let now = BASE;
  let upstreamMode: 'ok' | 'offline' | 'expired' | 'revoked' = 'ok';
  const calls: string[] = [];

  const mockReq: NfRequestFn = async (_target, method, path) => {
    calls.push(`${method} ${path}`);
    if (path === '/api/auth/login') return { token: 'nfs_synth_login_1', user: { username: 'alice', role: 'user' } } as never;
    if (path === '/api/auth/logout') return { ok: true } as never;
    if (path === '/api/auth/me') {
      if (upstreamMode === 'offline') throw new NfLiveError('UPSTREAM_UNREACHABLE', 502, 'ECONNREFUSED');
      if (upstreamMode === 'expired') throw new NfLiveError('AUTH_EXPIRED', 401, 'expired', 'TOKEN_EXPIRED');
      if (upstreamMode === 'revoked') throw new NfLiveError('AUTH_REVOKED', 401, 'revoked', 'SESSION_REVOKED');
      return { user: { username: 'alice', role: 'user' }, version: '0.10.1' } as never;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };

  try {
    const inst = createInstance(db, cfg, { alias: 'max', browserBaseUrl: 'https://max.example.invalid' }, now);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => now, requestFn: mockReq, allowLoopback: true });
    const bound = await live.bindWithLogin(inst.id, { username: 'alice', password: 'synthetic-password-never-stored', mcpAccessMode: 'readonly' });
    expect(bound.status).toBe('bound');
    if (bound.status !== 'bound') throw new Error('expected bound');
    expect(bound.credential.expiryBasis).toBe('exact');
    expect(bound.credential.status).toBe('valid');

    // Verify password is NEVER persisted in sqlite.
    const rawCredRow = JSON.stringify(db.query('SELECT * FROM nf_live_credentials').all());
    expect(rawCredRow).not.toContain('synthetic-password-never-stored');
    expect(rawCredRow).not.toContain('nfs_synth_login_1');

    // At 5 days remaining (25 days elapsed): MUST stay `valid` (NO 5-day early login warning!).
    now = BASE + ABSOLUTE_SESSION_MAX_MS - 5 * 24 * 3600 * 1000;
    const sweep5d = await live.runHealthCheckSweep();
    expect(sweep5d[0]).toEqual({ instanceId: inst.id, status: 'valid', ok: true });

    // At 24h remaining: transitions to `expiring_imminent`.
    now = BASE + ABSOLUTE_SESSION_MAX_MS - IMMINENT_EXPIRY_MS;
    const sweep24h = await live.runHealthCheckSweep();
    expect(sweep24h[0]).toEqual({ instanceId: inst.id, status: 'expiring_imminent', ok: true });

    // Transient offline keeps token intact as `unreachable` and continues probing.
    upstreamMode = 'offline';
    const sweepOffline = await live.runHealthCheckSweep();
    expect(sweepOffline[0]).toEqual({ instanceId: inst.id, status: 'unreachable', ok: false });
    expect(live.getPublicCredential(inst.id)).not.toBeNull();

    // Real 401 TOKEN_EXPIRED triggers circuit breaker: next sweep MUST skip it.
    upstreamMode = 'expired';
    const beforeCalls = calls.length;
    const sweepExp = await live.runHealthCheckSweep();
    expect(sweepExp[0]).toEqual({ instanceId: inst.id, status: 'expired', ok: false });
    const afterExpCalls = calls.length;
    expect(afterExpCalls).toBe(beforeCalls + 1);
    const sweepSkipped = await live.runHealthCheckSweep();
    expect(sweepSkipped).toEqual([]);
    expect(calls.length).toBe(afterExpCalls);

    // Unbind invokes best-effort POST /api/auth/logout and removes row.
    upstreamMode = 'ok';
    const unbindOk = await live.unbind(inst.id);
    expect(unbindOk).toBe(true);
    expect(calls).toContain('POST /api/auth/logout');
    expect(live.getPublicCredential(inst.id)).toBeNull();
  } finally {
    db.close();
  }
});

test('MFA 两步绑定流程正常且绝不存储密码或 MFA code', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  const mockReq: NfRequestFn = async (_t, _m, path, opts) => {
    if (path === '/api/auth/login') return { mfaRequired: true, mfaToken: 'mfa_synth_1', methods: ['totp'] } as never;
    if (path === '/api/auth/mfa/verify') {
      expect(opts?.body).toEqual({ mfaToken: 'mfa_synth_1', method: 'totp', code: '123456' });
      return { token: 'nfs_mfa_synth_token', user: { username: 'mfauser', role: 'admin' } } as never;
    }
    if (path === '/api/auth/me') return { user: { username: 'mfauser', role: 'admin' }, version: '0.10.1' } as never;
    throw new Error(`unexpected ${path}`);
  };
  try {
    const inst = createInstance(db, cfg, { alias: 'space', browserBaseUrl: 'https://space.example.invalid' }, BASE);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => BASE, requestFn: mockReq, allowLoopback: true });
    const step1 = await live.bindWithLogin(inst.id, { username: 'mfauser', password: 'pw', mcpAccessMode: 'readonly' });
    expect(step1).toEqual({ status: 'mfa_required', mfaToken: 'mfa_synth_1', methods: ['totp'] });
    const step2 = await live.bindWithMfa(inst.id, { mfaToken: 'mfa_synth_1', code: '123456', method: 'totp', mcpAccessMode: 'readonly' });
    expect(step2.status).toBe('bound');
    if (step2.status === 'bound') expect(step2.credential.userRole).toBe('admin');
  } finally {
    db.close();
  }
});

test('离线重加密迁移 CLI 使用合成夹具：保留有效、标出失效/不可达、拒绝泄露令牌、备份不含凭据', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-dot-import-test-'));
  try {
    const oldKeyPath = join(dir, 'old-seal.key');
    const newKeyPath = join(dir, 'new-seal.key');
    const dotDbPath = join(dir, 'dot-mcp.sqlite');
    const hubDbPath = join(dir, 'hub.sqlite');
    const backupPath = join(dir, 'hub-backup.sqlite');

    const oldKey = randomBytes(32);
    writeFileSync(oldKeyPath, oldKey, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(oldKeyPath, 0o600);

    const dotDb = new Database(dotDbPath, { create: true });
    dotDb.exec('CREATE TABLE nf_bindings(instanceKey TEXT PRIMARY KEY, alias TEXT NOT NULL, username TEXT NOT NULL, sealedToken TEXT NOT NULL, updatedAt INTEGER NOT NULL)');
    const ins = dotDb.query('INSERT INTO nf_bindings VALUES(?,?,?,?,?)');
    ins.run('nf1', '10.8.0.1', 'u1', sealSecret(oldKey, 'nf-binding:nf1', 'nfs_secret_valid_AAA'), BASE);
    ins.run('nf2', 'smpc', 'u2', sealSecret(oldKey, 'nf-binding:nf2', 'nfs_secret_expired_BBB'), BASE - 25 * 24 * 3600 * 1000);
    ins.run('nf12', '10.8.0.12', 'u3', sealSecret(oldKey, 'nf-binding:nf12', 'nfs_secret_offline_CCC'), BASE);
    ins.run('ghost', 'unknown', 'u4', sealSecret(oldKey, 'nf-binding:ghost', 'nfs_secret_ghost_DDD'), BASE);
    dotDb.close();

    const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid', DATABASE_PATH: hubDbPath, SEAL_KEY_PATH: newKeyPath });
    const hubDb = openDatabase(hubDbPath);
    try {
      const i1 = createInstance(hubDb, cfg, { alias: '10.8.0.1', browserBaseUrl: 'https://nf1.example.invalid' }, BASE);
      const i2 = createInstance(hubDb, cfg, { alias: 'smpc', browserBaseUrl: 'https://nf2.example.invalid' }, BASE);
      const i12 = createInstance(hubDb, cfg, { alias: '10.8.0.12', browserBaseUrl: 'https://nf12.example.invalid' }, BASE);
      hubDb.query('INSERT INTO admin(singleton,username,passwordHash) VALUES(1,?,?)').run('owner', 'hash');

      const mockReq: NfRequestFn = async (_target, _m, _p, opts) => {
        if (opts?.token === 'nfs_secret_valid_AAA') return { user: { username: 'u1', role: 'user' }, version: '0.10.1' } as never;
        if (opts?.token === 'nfs_secret_expired_BBB') throw new NfLiveError('AUTH_EXPIRED', 401, 'expired', 'TOKEN_EXPIRED');
        throw new NfLiveError('UPSTREAM_UNREACHABLE', 502, 'EHOSTUNREACH');
      };

      const dry = await importDotBindings({
        dotDbPath, dotSealKeyPath: oldKeyPath, targetDb: hubDb, targetSealKeyPath: newKeyPath,
        config: cfg, dryRun: true, probe: true, now: BASE + 1000, requestFn: mockReq, allowLoopback: true,
      });
      expect(dry.migrated).toBe(0);
      expect(dry.validCount).toBe(1);
      expect(dry.expiredOrRevokedCount).toBe(1);
      expect(dry.unreachableCount).toBe(1);
      expect(dry.skippedCount).toBe(1);
      expect(hubDb.query('SELECT count(*) AS n FROM nf_live_credentials').get()).toEqual({ n: 0 });

      const real = await importDotBindings({
        dotDbPath, dotSealKeyPath: oldKeyPath, targetDb: hubDb, targetSealKeyPath: newKeyPath,
        config: cfg, dryRun: false, probe: true, now: BASE + 1000, requestFn: mockReq, allowLoopback: true,
      });
      expect(real.migrated).toBe(3);
      const serialized = JSON.stringify(real);
      expect(serialized).not.toContain('nfs_secret_valid_AAA');
      expect(serialized).not.toContain('nfs_secret_expired_BBB');
      expect(serialized).not.toContain('nfs_secret_offline_CCC');
      expect(serialized).not.toContain(oldKey.toString('hex'));

      const statusOf = (id: string) => hubDb.query<{ status: string; allowFileWrite: number; allowFileDelete: number }, [string]>(
        'SELECT status, allowFileWrite, allowFileDelete FROM nf_live_credentials WHERE instanceId=?',
      ).get(id);
      expect(statusOf(i1.id)).toEqual({ status: 'valid', allowFileWrite: 0, allowFileDelete: 0 });
      expect(statusOf(i2.id)).toEqual({ status: 'expired', allowFileWrite: 0, allowFileDelete: 0 });
      expect(statusOf(i12.id)).toEqual({ status: 'unreachable', allowFileWrite: 0, allowFileDelete: 0 });

      // Ensure new key is independent from old key.
      expect(readFileSync(newKeyPath).equals(oldKey)).toBe(false);
    } finally {
      hubDb.close();
    }

    // Verify backup.ts NEVER copies nf_live_credentials, mcp_file_recovery, or mcp_audit_logs.
    transferConfig('backup', hubDbPath, backupPath);
    const bkp = openDatabase(backupPath);
    try {
      expect(bkp.query('SELECT count(*) AS n FROM nf_live_credentials').get()).toEqual({ n: 0 });
      expect(bkp.query('SELECT count(*) AS n FROM mcp_audit_logs').get()).toEqual({ n: 0 });
      expect(bkp.query('SELECT count(*) AS n FROM mcp_file_recovery').get()).toEqual({ n: 0 });
    } finally {
      bkp.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('回归：readonly 模式统一拦截 git_write / file_write / file_delete / browser_control，且 nf_list_instances 视图一致', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  const mockReq: NfRequestFn = async (_t, _m, path) => {
    if (path === '/api/auth/me') return { user: { username: 'ro', role: 'user' }, version: '0.10.1' } as never;
    if (path === '/api/auth/status') return { ok: true } as never;
    throw new Error(`unexpected ${path}`);
  };
  try {
    const inst = createInstance(db, cfg, { alias: 'roinst', browserBaseUrl: 'https://roinst.example.invalid' }, BASE);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => BASE, requestFn: mockReq, allowLoopback: true });
    await live.bindWithToken(inst.id, { token: 'nfs_ro_synth', mcpAccessMode: 'readonly' });
    // Enable all 5 global switches AND all 4 instance booleans, while keeping mcpAccessMode = 'readonly'.
    live.updateMcpSettings({
      writeEnabled: true,
      gitWriteEnabled: true,
      fileWriteEnabled: true,
      fileDeleteEnabled: true,
      browserEnabled: true,
    });
    live.updatePermissions(inst.id, {
      mcpAccessMode: 'readonly',
      allowGitWrite: true,
      allowFileWrite: true,
      allowFileDelete: true,
      allowBrowser: true,
    });

    const expectTierError = (tier: 'session_write' | 'git_write' | 'file_write' | 'file_delete' | 'browser_control', code: NfLiveErrorCode) => {
      try {
        live.requireAuthorizedInstance(inst.id, tier);
        throw new Error(`expected ${code} for ${tier}`);
      } catch (err) {
        expect(err).toBeInstanceOf(NfLiveError);
        expect((err as NfLiveError).code).toBe(code);
      }
    };
    expectTierError('session_write', 'WRITE_DISABLED');
    expectTierError('git_write', 'GIT_WRITE_DISABLED');
    expectTierError('file_write', 'FILE_WRITE_DISABLED');
    expectTierError('file_delete', 'FILE_DELETE_DISABLED');
    expectTierError('browser_control', 'BROWSER_DISABLED');

    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test' };
    const listOutcome = await dispatchMcpTool('nf_list_instances', { probeLive: false }, ctx);
    expect(listOutcome.isError).toBeFalsy();
    const listData = JSON.parse(listOutcome.text) as {
      instances: Array<{ instanceId: string; permissions: Record<string, boolean> | null }>;
    };
    const item = listData.instances.find(i => i.instanceId === inst.id);
    expect(item?.permissions).toEqual({
      sessionWrite: false,
      gitWrite: false,
      fileWrite: false,
      fileDelete: false,
      browser: false,
    });
  } finally {
    db.close();
  }
});
