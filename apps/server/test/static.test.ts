import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginPackageInfoSchema, routes } from '@nf-hub/protocol';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import { BASE, cfg, httpFixture, makeActor } from './fixture';

let dist: string;
beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'nf-hub-static-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><script src="/theme-init.js"></script>');
  writeFileSync(join(dist, 'theme-init.js'), 'globalThis.testTheme = true;');
  writeFileSync(join(dist, 'other.js'), 'not public');
  writeFileSync(join(dist, 'assets', 'index-abcdef12.js'), 'export {};');
});
afterEach(() => rmSync(dist, { recursive: true, force: true }));

function request(path: string) {
  const db = openDatabase(':memory:');
  const app = createApp(db, { ...cfg, webDist: dist }, () => BASE);
  const result = app.request(cfg.publicUrl.origin + path, { headers: { host: cfg.publicUrl.host } }, { peerAddress: '127.0.0.1' });
  return Promise.resolve(result).finally(() => db.close());
}

describe('精确的主题启动资源', () => {
  test('未登录也可获取同源 JS，非 hash 脚本必须重新验证缓存', async () => {
    const response = await request('/theme-init.js');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    expect(await response.text()).toBe('globalThis.testTheme = true;');
  });
  test('hash 资源缓存策略保持不变，其余根脚本和变体继续拒绝', async () => {
    expect((await request('/assets/index-abcdef12.js')).headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    for (const path of ['/other.js', '/theme-init.js.map', '/theme-init.json', '/Theme-init.js', '/nested/theme-init.js', '/.env']) {
      expect((await request(path)).status).toBe(404);
    }
    // Hono decodes this spelling to the same exact resource, not another root script.
    const encoded = await request('/theme%2dinit.js');
    expect(encoded.status).toBe(200);
    expect(encoded.headers.get('cache-control')).toBe('no-cache');
    expect(encoded.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await encoded.text()).toBe('globalThis.testTheme = true;');
    // API routes keep their existing authentication boundary rather than falling back to HTML.
    const api = await request('/api/missing');
    expect(api.status).toBe(401);
    expect(api.headers.get('cache-control')).toBe('no-store');
    expect(api.headers.get('content-type')).toContain('application/json');
  });
  test('HTML CSP 保持原有 script-src 和 frame-src 授权语义', async () => {
    const anonymous = await request('/index.html');
    expect(anonymous.headers.get('content-security-policy')).toBe("default-src 'none'; base-uri 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; frame-src 'none'");
    expect(anonymous.headers.get('cache-control')).toBe('no-store');
    expect(anonymous.headers.get('vary')).toBe('Cookie');
    const fixture = await httpFixture();
    try {
      makeActor(fixture.db, 'nf-static', BASE);
      const app = createApp(fixture.db, { ...cfg, webDist: dist }, () => BASE);
      const response = await app.request(cfg.publicUrl.origin + '/', { headers: { host: cfg.publicUrl.host, cookie: fixture.cookie } }, { peerAddress: '127.0.0.1' });
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; base-uri 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; frame-src https://nf-static.example.invalid");
    } finally { fixture.db.close(); }
  });

  test('V2: 自带静态服务、外部代理托管与无包三种场景下的插件清单与严格白名单下载', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'nf-hub-plugin-pkg-'));
    const emptyPluginDir = mkdtempSync(join(tmpdir(), 'nf-hub-plugin-empty-'));
    const fixture = await httpFixture();
    try {
      const filename = 'local.nf-hub.connector-0.1.4.nfplugin';
      const payload = Buffer.from('PK\x03\x04deterministic-nfplugin-archive-bytes');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      writeFileSync(join(pluginDir, filename), payload);
      writeFileSync(join(pluginDir, 'secret.txt'), 'must-not-serve');
      writeFileSync(
        join(pluginDir, 'plugin-manifest.json'),
        JSON.stringify({ version: '0.1.4', filename, sha256, size: payload.byteLength }),
      );

      // 1) Built-in static package mode
      const builtInApp = createApp(fixture.db, { ...cfg, webDist: dist, pluginAssetsDir: pluginDir }, () => BASE);
      const infoRes = await builtInApp.request(
        cfg.publicUrl.origin + routes.pluginPackage,
        { headers: { host: cfg.publicUrl.host, cookie: fixture.cookie } },
        { peerAddress: '127.0.0.1' },
      );
      expect(infoRes.status).toBe(200);
      const info = pluginPackageInfoSchema.parse(await infoRes.json());
      expect(info).toEqual({
        available: true,
        version: '0.1.4',
        filename,
        downloadPath: `/_nf-workbench-assets/${filename}`,
        sha256,
        size: payload.byteLength,
      });

      const dlRes = await builtInApp.request(
        cfg.publicUrl.origin + info.downloadPath!,
        { headers: { host: cfg.publicUrl.host } },
        { peerAddress: '127.0.0.1' },
      );
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get('content-type')).toBe('application/octet-stream');
      expect(dlRes.headers.get('content-disposition')).toBe(`attachment; filename="${filename}"`);
      expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(dlRes.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);

      // Arbitrary, unlisted, or URL-encoded traversal paths under /_nf-workbench-assets/* must be 404
      for (const bad of [
        '/_nf-workbench-assets/connector-0.1.3.nfplugin',
        '/_nf-workbench-assets/plugin-manifest.json',
        '/_nf-workbench-assets/secret.txt',
        '/_nf-workbench-assets/%2e%2e/other.js',
        '/_nf-workbench-assets/..%2fsecret.txt',
        '/_nf-workbench-assets/..%2findex.html',
      ]) {
        const denied = await builtInApp.request(
          cfg.publicUrl.origin + bad,
          { headers: { host: cfg.publicUrl.host } },
          { peerAddress: '127.0.0.1' },
        );
        expect(denied.status).toBe(404);
      }

      // 2) External proxy hosting mode (Hub has no local artifact, external proxy serves HTTPS URL)
      const proxyUrl = 'https://cdn.example.invalid/releases/local.nf-hub.connector-0.1.4.nfplugin';
      const proxyApp = createApp(
        fixture.db,
        { ...cfg, webDist: dist, pluginAssetsDir: emptyPluginDir, pluginDownloadUrl: proxyUrl, pluginDownloadVersion: '0.1.4' },
        () => BASE,
      );
      const proxyInfoRes = await proxyApp.request(
        cfg.publicUrl.origin + routes.pluginPackage,
        { headers: { host: cfg.publicUrl.host, cookie: fixture.cookie } },
        { peerAddress: '127.0.0.1' },
      );
      expect(proxyInfoRes.status).toBe(200);
      expect(pluginPackageInfoSchema.parse(await proxyInfoRes.json())).toEqual({
        available: true,
        version: '0.1.4',
        filename,
        downloadPath: proxyUrl,
        sha256: null,
        size: null,
      });

      // 3) No-package mode
      const emptyApp = createApp(fixture.db, { ...cfg, webDist: dist, pluginAssetsDir: emptyPluginDir }, () => BASE);
      const emptyInfoRes = await emptyApp.request(
        cfg.publicUrl.origin + routes.pluginPackage,
        { headers: { host: cfg.publicUrl.host, cookie: fixture.cookie } },
        { peerAddress: '127.0.0.1' },
      );
      expect(emptyInfoRes.status).toBe(200);
      expect(pluginPackageInfoSchema.parse(await emptyInfoRes.json())).toEqual({
        available: false,
        version: null,
        filename: null,
        downloadPath: null,
        sha256: null,
        size: null,
      });
      const missingAsset = await emptyApp.request(
        cfg.publicUrl.origin + `/_nf-workbench-assets/${filename}`,
        { headers: { host: cfg.publicUrl.host } },
        { peerAddress: '127.0.0.1' },
      );
      expect(missingAsset.status).toBe(404);
    } finally {
      fixture.db.close();
      rmSync(pluginDir, { recursive: true, force: true });
      rmSync(emptyPluginDir, { recursive: true, force: true });
    }
  });
});
