import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { digest, initializeAdmin, secret } from '../src/auth';
import { readConfig, type Config } from '../src/config';
import { openDatabase } from '../src/db';
import {
  createInstanceWithGateway,
  deleteInstanceWithGateway,
  readGatewayState,
  reconcileGatewayJournal,
  updateInstanceWithGateway,
  validateCaPem,
  validateSubdomain,
  validateUpstreamUrl,
} from '../src/gateway';
import { instanceRecord } from '../src/instances';
import { claim, issueCode } from '../src/pairing';
import { BASE, all, publish, summary } from './fixture';
import { ephemeralPki } from '../../../packages/nf-connector/test/ephemeral-pki';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nf-hub-gw-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function makeFixture(envOverrides: Record<string, string> = {}) {
  const db = openDatabase(':memory:');
  const password = secret(32);
  const clock = { now: BASE };
  await initializeAdmin(db, 'owner', password, clock.now);
  const config: Config = readConfig({
    PUBLIC_URL: 'https://www.smpc.asia',
    ...envOverrides,
  });
  const app = createApp(db, config, () => clock.now);
  const req = (path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = {
      host: config.publicUrl.host,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extra,
    };
    return app.request(
      config.publicUrl.origin + path,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
      { peerAddress: '127.0.0.1' },
    );
  };
  const auth = await req('/api/auth/login', 'POST', { username: 'owner', password }, { origin: config.publicUrl.origin });
  const cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
  const { csrfToken } = await auth.json() as { csrfToken: string };
  return { db, config, req, cookie, writeHeaders: { cookie, origin: config.publicUrl.origin, 'x-csrf-token': csrfToken } };
}

describe('可选同域子域名网关管理 API', () => {
  test('默认未配置环境变量时网关功能关闭，读写返回安全状态', async () => {
    const f = await makeFixture();
    try {
      const state = await f.req('/api/gateway', 'GET', undefined, { cookie: f.cookie });
      expect(state.status).toBe(200);
      expect(await state.json()).toEqual({ enabled: false, baseDomain: null, routes: [] });
      expect((await f.req('/api/gateway/routes/nf4', 'PUT', { upstreamUrl: 'http://10.8.0.20:7778' }, f.writeHeaders)).status).toBe(404);
      expect((await f.req('/api/gateway/probe-tls', 'POST', { upstreamUrl: 'https://10.8.0.20:7778' }, f.writeHeaders)).status).toBe(404);
    } finally { f.db.close(); }
  });

  test('SSRF 与保留子域名校验严格拦截回环、内网网段、元数据地址和自身循环', () => {
    for (const badSub of ['www', 'hub', 'caddy', 'NF4', '-bad', 'bad-', 'a.b', '']) {
      expect(() => validateSubdomain(badSub)).toThrow();
    }
    expect(validateSubdomain('nf4')).toBe('nf4');

    const blockedUrls = [
      'http://127.0.0.1:7778',
      'http://localhost:7778',
      'https://[::1]:7778',
      'http://169.254.169.254',
      'http://172.30.248.2:17900',
      'https://nf-hub.internal',
      'https://www.smpc.asia',
      'https://nf1.smpc.asia',
      'https://user:pass@10.8.0.12:7778',
      'https://10.8.0.12:7778/subpath',
      'ftp://10.8.0.12:7778',
    ];
    for (const url of blockedUrls) {
      expect(() => validateUpstreamUrl(url, 'smpc.asia')).toThrow();
    }
    expect(validateUpstreamUrl('http://10.8.0.20:7778', 'smpc.asia')).toMatchObject({ protocol: 'http:', hostname: '10.8.0.20', port: 7778, isIp: true });
    expect(validateUpstreamUrl('https://nf-cloud.example.com', 'smpc.asia')).toMatchObject({ protocol: 'https:', hostname: 'nf-cloud.example.com', port: 443, isIp: false });
  });

  test('CA PEM 校验接受有效 X.509 证书并拒绝私钥或损坏内容', () => {
    const pki = ephemeralPki();
    const leaf = pki.leaf([10, 8, 0, 20]);
    const checked = validateCaPem(pki.trust.centerCaPem);
    expect(checked.fingerprintSha256).toBe(pki.trust.centerCaSha256);
    expect(checked.normalizedPem).toContain('BEGIN CERTIFICATE');
    expect(() => validateCaPem(leaf.key)).toThrow();
    expect(() => validateCaPem(`${pki.trust.centerCaPem}\n${leaf.key}`)).toThrow();
    expect(() => validateCaPem('not a cert')).toThrow();
  });

  test('支持 HTTP / 公信 HTTPS / 固定 CA HTTPS 路由增删改，且强制 Cookie 与 CSRF 保护', async () => {
    const configPath = join(dir, 'routes.json');
    const f = await makeFixture({ GATEWAY_CONFIG_PATH: configPath, GATEWAY_BASE_DOMAIN: 'smpc.asia' });
    const pki = ephemeralPki();
    try {
      // Anonymous and Bearer without cookie rejected
      expect((await f.req('/api/gateway')).status).toBe(401);
      expect((await f.req('/api/gateway/routes/nf4', 'PUT', { upstreamUrl: 'http://10.8.0.20:7778' }, { cookie: f.cookie, origin: f.config.publicUrl.origin })).status).toBe(403);

      // 1. HTTP VPN upstream
      const r1 = await f.req('/api/gateway/routes/nf12', 'PUT', { upstreamUrl: 'http://10.8.0.12:7778' }, f.writeHeaders);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({ subdomain: 'nf12', publicUrl: 'https://nf12.smpc.asia', upstreamUrl: 'http://10.8.0.12:7778', upstreamHostHeader: null, tlsMode: 'none' });

      // 2. Public HTTPS domain upstream auto-populates upstreamHostHeader
      const r2 = await f.req('/api/gateway/routes/cloud', 'PUT', { upstreamUrl: 'https://nf.example.org' }, f.writeHeaders);
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ subdomain: 'cloud', publicUrl: 'https://cloud.smpc.asia', upstreamHostHeader: 'nf.example.org', tlsMode: 'system', tlsFingerprintSha256: null });

      // 3. Self-signed HTTPS with pinned CA + keepExistingCa update
      const r3 = await f.req('/api/gateway/routes/nf4', 'PUT', { upstreamUrl: 'https://10.8.0.25:7778', tlsCaPem: pki.trust.centerCaPem }, f.writeHeaders);
      expect(r3.status).toBe(200);
      const body3 = await r3.json() as { tlsMode: string; tlsFingerprintSha256: string };
      expect(body3.tlsMode).toBe('pinned');
      expect(body3.tlsFingerprintSha256).toBe(pki.trust.centerCaSha256);

      const r3Keep = await f.req('/api/gateway/routes/nf4', 'PUT', { upstreamUrl: 'https://10.8.0.26:7778', keepExistingCa: true }, f.writeHeaders);
      expect(r3Keep.status).toBe(200);
      expect(await r3Keep.json()).toMatchObject({ upstreamUrl: 'https://10.8.0.26:7778', tlsMode: 'pinned', tlsFingerprintSha256: body3.tlsFingerprintSha256 });

      // Persisted JSON holds PEM, while GET /api/gateway does not expose PEM
      const rawDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(rawDisk.routes.nf4.tlsCaPem).toContain('BEGIN CERTIFICATE');

      const list = await f.req('/api/gateway', 'GET', undefined, { cookie: f.cookie });
      expect(list.status).toBe(200);
      const listJson = await list.json() as { enabled: boolean; baseDomain: string; routes: Array<Record<string, unknown>> };
      expect(listJson.enabled).toBe(true);
      expect(listJson.baseDomain).toBe('smpc.asia');
      expect(listJson.routes.map(r => r.subdomain)).toEqual(['cloud', 'nf12', 'nf4']);
      expect('tlsCaPem' in listJson.routes[2]!).toBe(false);

      // Delete route
      expect((await f.req('/api/gateway/routes/cloud', 'DELETE', undefined, f.writeHeaders)).status).toBe(204);
      expect((await f.req('/api/gateway/routes/cloud', 'DELETE', undefined, f.writeHeaders)).status).toBe(404);
    } finally { f.db.close(); }
  });

  test('TLS 证书探测支持通过内部 probeUrl 或直连获取自签证书指纹', async () => {
    const pki = ephemeralPki();
    const leaf = pki.leaf([127, 0, 0, 1]);
    const tlsServer = https.createServer({ key: leaf.key, cert: `${leaf.cert}${pki.trust.centerCaPem}` }, (_req, res) => res.end('ok'));
    await new Promise<void>(resolve => tlsServer.listen(0, '127.0.0.1', resolve));
    const addr = tlsServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const configPath = join(dir, 'routes.json');
    const db = openDatabase(':memory:');
    const password = secret(32);
    await initializeAdmin(db, 'owner', password, BASE);
    const devCfg = readConfig({
      PUBLIC_URL: 'http://127.0.0.1:17900',
      DEV_HTTP: '1',
      GATEWAY_CONFIG_PATH: configPath,
      GATEWAY_BASE_DOMAIN: 'smpc.asia',
    });
    const app = createApp(db, devCfg, () => BASE);
    try {
      const loginRes = await app.request('http://127.0.0.1:17900/api/auth/login', {
        method: 'POST',
        headers: { host: '127.0.0.1:17900', origin: 'http://127.0.0.1:17900', 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password }),
      }, { peerAddress: '127.0.0.1' });
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const { csrfToken } = await loginRes.json() as { csrfToken: string };
      const probeRes = await app.request('http://127.0.0.1:17900/api/gateway/probe-tls', {
        method: 'POST',
        headers: { host: '127.0.0.1:17900', origin: 'http://127.0.0.1:17900', cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
        body: JSON.stringify({ upstreamUrl: `https://127.0.0.1:${port}` }),
      }, { peerAddress: '127.0.0.1' });
      expect(probeRes.status).toBe(200);
      const probed = await probeRes.json() as { trustedBySystem: boolean; fingerprintSha256: string; pem: string };
      expect(probed.trustedBySystem).toBe(false);
      expect(probed.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(probed.pem).toContain('BEGIN CERTIFICATE');
    } finally {
      tlsServer.close();
      db.close();
    }
  });

  test('R1：B 占用 A 已绑定子域名、未绑定路由未显式复用、并发保存与旧路由 PUT/DELETE 绕过均返回 409 且不改 A 路由', async () => {
    const configPath = join(dir, 'routes.json');
    const f = await makeFixture({ GATEWAY_CONFIG_PATH: configPath, GATEWAY_BASE_DOMAIN: 'smpc.asia' });
    const pkiA = ephemeralPki();
    const pkiB = ephemeralPki();
    try {
      // 1. 创建实例 A 并绑定 nf5 + pkiA
      const createA = await f.req('/api/instances/with-gateway', 'POST', {
        instance: { alias: 'A', browserBaseUrl: 'https://nf5.smpc.asia' },
        gatewayRoute: { subdomain: 'nf5', upstreamUrl: 'https://10.8.0.10:7778', tlsCaPem: pkiA.trust.centerCaPem },
      }, f.writeHeaders);
      expect(createA.status).toBe(201);
      const instA = await createA.json() as { id: string };

      // 2. B 尝试使用 nf5 -> 409，A 的上游与 CA 指纹完全不变，且无孤立实例 B
      const createB = await f.req('/api/instances/with-gateway', 'POST', {
        instance: { alias: 'B', browserBaseUrl: 'https://nf5.smpc.asia' },
        gatewayRoute: { subdomain: 'nf5', upstreamUrl: 'https://10.8.0.99:7778', tlsCaPem: pkiB.trust.centerCaPem },
      }, f.writeHeaders);
      expect(createB.status).toBe(409);
      const gwAfterB = readGatewayState(f.config, f.db);
      const nf5 = gwAfterB.routes.find(r => r.subdomain === 'nf5')!;
      expect(nf5).toMatchObject({
        upstreamUrl: 'https://10.8.0.10:7778',
        tlsFingerprintSha256: pkiA.trust.centerCaSha256,
        boundInstanceId: instA.id,
      });
      expect(f.db.query('SELECT count(*) AS n FROM instances').get()).toEqual({ n: 1 });

      // 3. 旧的 PUT / DELETE 路由入口不能绕过归属保护覆盖或删除已绑定的 nf5
      expect((await f.req('/api/gateway/routes/nf5', 'PUT', { upstreamUrl: 'http://10.8.0.99:7778' }, f.writeHeaders)).status).toBe(409);
      expect((await f.req('/api/gateway/routes/nf5', 'PUT', { upstreamUrl: 'http://10.8.0.99:7778', instanceId: crypto.randomUUID() }, f.writeHeaders)).status).toBe(409);
      expect((await f.req('/api/gateway/routes/nf5', 'DELETE', undefined, f.writeHeaders)).status).toBe(409);

      // 4. 已有但未绑定的路由默认不覆盖（409），显式 reuseUnbound 才允许绑定
      expect((await f.req('/api/gateway/routes/orphan', 'PUT', { upstreamUrl: 'http://10.8.0.30:7778' }, f.writeHeaders)).status).toBe(200);
      expect((await f.req('/api/instances/with-gateway', 'POST', {
        instance: { alias: 'C', browserBaseUrl: 'https://orphan.smpc.asia' },
        gatewayRoute: { subdomain: 'orphan', upstreamUrl: 'http://10.8.0.31:7778' },
      }, f.writeHeaders)).status).toBe(409);
      expect((await f.req('/api/instances/with-gateway', 'POST', {
        instance: { alias: 'C', browserBaseUrl: 'https://orphan.smpc.asia' },
        gatewayRoute: { subdomain: 'orphan', upstreamUrl: 'http://10.8.0.31:7778', reuseUnbound: true },
      }, f.writeHeaders)).status).toBe(201);

      // 5. 两个窗口并发保存同一空闲子域名 race -> 仅一个成功，胜者路由与实例严格一致
      const [w1, w2] = await Promise.all([
        f.req('/api/instances/with-gateway', 'POST', {
          instance: { alias: 'Race1', browserBaseUrl: 'https://race.smpc.asia' },
          gatewayRoute: { subdomain: 'race', upstreamUrl: 'http://10.8.0.41:7778' },
        }, f.writeHeaders),
        f.req('/api/instances/with-gateway', 'POST', {
          instance: { alias: 'Race2', browserBaseUrl: 'https://race.smpc.asia' },
          gatewayRoute: { subdomain: 'race', upstreamUrl: 'http://10.8.0.42:7778' },
        }, f.writeHeaders),
      ]);
      expect([w1.status, w2.status].sort()).toEqual([201, 409]);
      const winner = w1.status === 201 ? await w1.json() as { id: string; alias: string } : await w2.json() as { id: string; alias: string };
      const expectedUpstream = winner.alias === 'Race1' ? 'http://10.8.0.41:7778' : 'http://10.8.0.42:7778';
      const raceRoute = readGatewayState(f.config, f.db).routes.find(r => r.subdomain === 'race')!;
      expect(raceRoute).toMatchObject({ upstreamUrl: expectedUpstream, boundInstanceId: winner.id });
    } finally { f.db.close(); }
  });

  test('R2：路由写入失败、数据库提交失败、进程中途退出及第三方并发改文件时的一致性恢复与待恢复标记', async () => {
    const configPath = join(dir, 'routes.json');
    const f = await makeFixture({ GATEWAY_CONFIG_PATH: configPath, GATEWAY_BASE_DOMAIN: 'smpc.asia' });
    try {
      const baseInst = await createInstanceWithGateway(f.db, f.config, {
        instance: { alias: 'Base', browserBaseUrl: 'https://nf8.smpc.asia', group: '', color: '#396B78', order: 0, favorite: false, embedStatus: 'verified' },
        gatewayRoute: { subdomain: 'nf8', upstreamUrl: 'http://10.8.0.80:7778' },
      }, BASE);

      // 1. 文件写入失败 -> DB 不变、原路由不变、无残留 prepared
      await expect(updateInstanceWithGateway(f.db, f.config, baseInst.id, {
        instance: { alias: 'FailFile' },
        gatewayRoute: { subdomain: 'nf8', upstreamUrl: 'http://10.8.0.81:7778' },
      }, BASE + 1, {
        beforeFileWrite: () => { throw new Error('DISK_FULL'); },
      })).rejects.toThrow('DISK_FULL');
      expect(instanceRecord(f.db, baseInst.id).alias).toBe('Base');
      expect(readGatewayState(f.config, f.db).routes.find(r => r.subdomain === 'nf8')?.upstreamUrl).toBe('http://10.8.0.80:7778');

      // 2. 文件已写入但数据库提交失败（无第三方修改）-> 自动回滚旧路由
      await expect(updateInstanceWithGateway(f.db, f.config, baseInst.id, {
        instance: { alias: 'FailDb' },
        gatewayRoute: { subdomain: 'nf8', upstreamUrl: 'http://10.8.0.82:7778' },
      }, BASE + 2, {
        beforeDbCommit: () => { throw new Error('SQLITE_BUSY_SIM'); },
      })).rejects.toThrow('SQLITE_BUSY_SIM');
      expect(instanceRecord(f.db, baseInst.id).alias).toBe('Base');
      expect(readGatewayState(f.config, f.db).routes.find(r => r.subdomain === 'nf8')?.upstreamUrl).toBe('http://10.8.0.80:7778');
      expect(readGatewayState(f.config, f.db).pendingRecoveries).toBeUndefined();

      // 3. 进程写入文件后在 DB 提交前退出 -> 重启对账自动恢复旧路由
      await expect(updateInstanceWithGateway(f.db, f.config, baseInst.id, {
        instance: { alias: 'CrashMid' },
        gatewayRoute: { subdomain: 'nf8', upstreamUrl: 'http://10.8.0.83:7778' },
      }, BASE + 3, {
        simulateCrashBeforeDb: true,
      })).rejects.toThrow('SIMULATED_PROCESS_EXIT_BEFORE_DB_COMMIT');
      expect(readGatewayState(f.config, f.db).routes.find(r => r.subdomain === 'nf8')?.upstreamUrl).toBe('http://10.8.0.83:7778');
      reconcileGatewayJournal(f.db, f.config, BASE + 4);
      expect(readGatewayState(f.config, f.db).routes.find(r => r.subdomain === 'nf8')?.upstreamUrl).toBe('http://10.8.0.80:7778');

      // 4. DB 提交失败时发现第三方修改了该路由 -> 停止覆盖第三方结果，并标记 pendingRecoveries
      await expect(updateInstanceWithGateway(f.db, f.config, baseInst.id, {
        instance: { alias: 'ThirdPartyRace' },
        gatewayRoute: { subdomain: 'nf8', upstreamUrl: 'http://10.8.0.84:7778' },
      }, BASE + 5, {
        beforeDbCommit: () => {
          const disk = JSON.parse(readFileSync(configPath, 'utf8'));
          disk.routes.nf8.upstreamUrl = 'http://10.8.0.99:7778';
          disk.routes.nf8.updatedAt = BASE + 999;
          writeFileSync(configPath, JSON.stringify(disk, null, 2));
          throw new Error('DB_FAIL_AFTER_EXTERNAL_EDIT');
        },
      })).rejects.toThrow('DB_FAIL_AFTER_EXTERNAL_EDIT');
      const stateAfterRace = readGatewayState(f.config, f.db);
      expect(stateAfterRace.routes.find(r => r.subdomain === 'nf8')?.upstreamUrl).toBe('http://10.8.0.99:7778');
      expect(stateAfterRace.pendingRecoveries).toHaveLength(1);
      expect(stateAfterRace.pendingRecoveries?.[0]).toMatchObject({ subdomain: 'nf8', instanceId: baseInst.id });

      // 5. 删除实例并勾选移除路由时若文件移除失败，实例不被误删，可重试成功
      await expect(deleteInstanceWithGateway(f.db, f.config, baseInst.id, true, BASE + 10, {
        beforeFileWrite: () => { throw new Error('REMOVE_ROUTE_IO_ERR'); },
      })).rejects.toThrow('REMOVE_ROUTE_IO_ERR');
      expect(instanceRecord(f.db, baseInst.id).id).toBe(baseInst.id);
      await deleteInstanceWithGateway(f.db, f.config, baseInst.id, true, BASE + 11);
      expect(readGatewayState(f.config, f.db).routes.find(r => r.subdomain === 'nf8')).toBeUndefined();
    } finally { f.db.close(); }
  });

  test('R3：同子域名修改上游重置嵌入验证，仅改别名保留验证且配对/范围/快照不变，历史缺指纹记录标为 legacy', async () => {
    const configPath = join(dir, 'routes.json');
    const f = await makeFixture({ GATEWAY_CONFIG_PATH: configPath, GATEWAY_BASE_DOMAIN: 'smpc.asia' });
    try {
      const created = await createInstanceWithGateway(f.db, f.config, {
        instance: { alias: 'Office', browserBaseUrl: 'https://nf9.smpc.asia', group: '', color: '#396B78', order: 0, favorite: false, embedStatus: 'verified' },
        gatewayRoute: { subdomain: 'nf9', upstreamUrl: 'http://10.8.0.90:7778' },
      }, BASE);
      expect(created.embedStatus).toBe('verified');
      expect(created.embedVerificationBasis).toBe('current');

      // 完成配对并上报一轮会话快照
      const p = issueCode(f.db, created.id, BASE + 1);
      const bound = claim(f.db, { protocolVersion: 1, code: p.code, scope: all, confirmed: true, connectorVersion: '0.1.4', capabilities: ['summary.v1'] }, BASE + 2);
      const actor = { id: created.id, hash: digest(bound.token), ...bound, request: { protocolVersion: 1 as const, code: p.code, scope: all, confirmed: true as const, connectorVersion: '0.1.4', capabilities: ['summary.v1' as const] }, issued: p };
      await publish(f.db, actor, [summary('s1')], BASE + 3);

      // 1) 仅修改别名/收藏：保留 embedStatus='verified' 与 basis='current'，代次与会话保持不变
      const renamed = await updateInstanceWithGateway(f.db, f.config, created.id, {
        instance: { alias: 'Office-Renamed', favorite: true },
        gatewayRoute: { subdomain: 'nf9', upstreamUrl: 'http://10.8.0.90:7778' },
      }, BASE + 4);
      expect(renamed).toMatchObject({ alias: 'Office-Renamed', favorite: true, embedStatus: 'verified', embedVerificationBasis: 'current', generation: bound.generation, sessionCount: 1 });

      // 2) 同一子域名修改上游端口/地址：自动重置 embedStatus='unverified'，即使请求附带 verified 也不能绕过；配对代次与会话快照保持有效
      const changedUpstream = await updateInstanceWithGateway(f.db, f.config, created.id, {
        instance: { embedStatus: 'verified' },
        gatewayRoute: { subdomain: 'nf9', upstreamUrl: 'http://10.8.0.90:7779' },
      }, BASE + 5);
      expect(changedUpstream).toMatchObject({ embedStatus: 'unverified', embedVerificationBasis: null, generation: bound.generation, sessionCount: 1, connection: 'connected' });
      // 旧令牌仍可正常上报新一轮
      expect((await publish(f.db, actor, [summary('s1'), summary('s2')], BASE + 6)).duplicate).toBe(false);

      // 3) 模拟缺少指纹的历史 verified 记录 -> 显示 legacy，下次人工确认后写入当前指纹变为 current
      f.db.query("UPDATE instances SET embedStatus='verified', verifiedTargetFingerprint=NULL WHERE id=?").run(created.id);
      const legacyCheck = await (await f.req(`/api/instances/${created.id}`, 'GET', undefined, { cookie: f.cookie })).json() as { embedStatus: string; embedVerificationBasis: string };
      expect(legacyCheck).toMatchObject({ embedStatus: 'verified', embedVerificationBasis: 'legacy' });

      const reconfirmed = await updateInstanceWithGateway(f.db, f.config, created.id, {
        instance: { embedStatus: 'verified' },
        gatewayRoute: { subdomain: 'nf9', upstreamUrl: 'http://10.8.0.90:7779' },
      }, BASE + 7);
      expect(reconfirmed).toMatchObject({ embedStatus: 'verified', embedVerificationBasis: 'current' });
    } finally { f.db.close(); }
  });
});
