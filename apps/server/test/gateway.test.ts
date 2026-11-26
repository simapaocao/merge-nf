import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { initializeAdmin, secret } from '../src/auth';
import { readConfig, type Config } from '../src/config';
import { openDatabase } from '../src/db';
import { validateCaPem, validateSubdomain, validateUpstreamUrl } from '../src/gateway';
import { BASE } from './fixture';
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
});
