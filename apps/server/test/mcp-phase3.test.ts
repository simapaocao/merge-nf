import { expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readConfig } from '../src/config';
import { openDatabase } from '../src/db';
import { createInstance } from '../src/instances';
import { IdempotencyStore } from '../src/mcp/idempotency';
import { dispatchMcpTool, listAllMcpTools } from '../src/mcp/registry';
import { startMcpServer } from '../src/mcp/server';
import { NfLiveError, type NfRequestFn } from '../src/nf-live-client';
import { NfLiveCredentialService } from '../src/nf-live-credentials';
import { sha256Hex } from '../src/seal';
import { BASE } from './fixture';
import { isBlockedSecretOrGitPath, resolveAndContainPath } from '../src/mcp/path-guard';

test('path-guard 跨平台 (Windows & POSIX) 根边界、prefixes 白名单与敏感路径硬拦截', () => {
  const winOk = resolveAndContainPath('E:\\Code\\proj', 'src/app.ts', ['E:\\Code']);
  expect(winOk.flavor).toBe('win32');
  expect(winOk.canonicalPath).toBe('E:\\Code\\proj\\src\\app.ts');
  expect(() => resolveAndContainPath('E:\\Code\\proj', '..\\other\\secret.txt', ['E:\\Code'])).toThrow('越界');
  expect(() => resolveAndContainPath('D:\\Other\\proj', 'a.txt', ['E:\\Code'])).toThrow('白名单');
  expect(() => resolveAndContainPath('/srv/work/proj', 'E:\\Windows\\win.ini')).toThrow('不一致');
  expect(resolveAndContainPath('/srv/work/proj', '.env.example').name).toBe('.env.example');
  expect(isBlockedSecretOrGitPath('/srv/work/proj/.env.local')).toBe('secret-path');
  expect(isBlockedSecretOrGitPath('/srv/work/proj/.GIT/hooks/pre-commit')).toBe('git-internal');
  expect(isBlockedSecretOrGitPath('/srv/work/proj/sub/id_ed25519')).toBe('secret-path');
  expect(isBlockedSecretOrGitPath('/srv/work/proj/hub.sqlite-wal')).toBe('secret-path');
});

const EXPECTED_15_TOOLS = [
  'nf_list_instances',
  'nf_list_projects',
  'nf_list_sessions',
  'nf_get_session',
  'nf_create_session',
  'nf_send_message',
  'nf_interrupt_session',
  'nf_attention',
  'nf_session_ops',
  'nf_batch',
  'nf_control',
  'nf_env',
  'nf_catalog',
  'nf_git',
  'nf_files',
];

test('工具目录精确包含 7 个兼容原工具 + 8 个领域工具 = 15 个工具', () => {
  const names = listAllMcpTools().map(t => t.name);
  expect(names).toEqual(EXPECTED_15_TOOLS);
  expect(new Set(names).size).toBe(15);
});

test('nf_env 脱敏只读、nf_catalog 远程技能 dry-run diff、nf_git 独立权限与真实 stash/list 路由', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  const recorded: Array<{ method: string; path: string }> = [];

  const mockReq: NfRequestFn = async (_target, method, path) => {
    recorded.push({ method, path });
    if (path === '/api/auth/me') return { user: { username: 'dev', role: 'user' }, version: '0.10.1' } as never;
    if (path === '/api/settings') return { model: 'gemini', apiKey: 'sk-LEAK-NO', smtpPassword: 'pw' } as never;
    if (path.startsWith('/api/notifications?limit=')) return { items: [] } as never;
    if (path === '/api/provider-balances') return { balances: [{ provider: 'google', usd: 10 }] } as never;
    if (path === '/api/skills/global/demo-skill' && method === 'GET') {
      return { name: 'demo-skill', content: 'line1\nold-line\nline3' } as never;
    }
    if (path === '/api/narrators/s1/git/stash/list') return { stashes: ['stash@{0}'] } as never;
    if (path === '/api/narrators/s1/git/push') return { pushed: true } as never;
    if (path === '/api/narrators/s1/git/commit') return { sha: 'abc123' } as never;
    return { ok: true, method, path } as never;
  };

  try {
    const inst = createInstance(db, cfg, { alias: 'alpha', browserBaseUrl: 'https://alpha.example.invalid' }, BASE);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => BASE, requestFn: mockReq, allowLoopback: true });
    await live.bindWithToken(inst.id, { token: 'nfs_env_tok', mcpAccessMode: 'readwrite' });
    live.updateMcpSettings({ writeEnabled: true }); // NOTE: git_write stays OFF!
    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test' };

    // Redacted settings
    const sRes = await dispatchMcpTool('nf_env', { action: 'settings', instance: 'alpha' }, ctx);
    expect(sRes.isError).toBeFalsy();
    expect(sRes.text).not.toContain('sk-LEAK-NO');
    expect(sRes.text).toContain('[REDACTED]');

    // Notifications clamp <= 50
    await dispatchMcpTool('nf_env', { action: 'notifications', instance: 'alpha', limit: 999 }, ctx);
    expect(recorded.some(r => r.path === '/api/notifications?limit=50')).toBe(true);

    // Usage balances
    const bal = await dispatchMcpTool('nf_env', { action: 'usage', instance: 'alpha', subAction: 'balances' }, ctx);
    expect(bal.isError).toBeFalsy();

    // Skill update dry-run returns unified diff without mutating upstream
    const diffRes = await dispatchMcpTool('nf_catalog', {
      action: 'skill_update', instance: 'alpha', name: 'demo-skill', dryRun: true,
      body: { content: 'line1\nnew-line\nline3' },
    }, ctx);
    expect(diffRes.isError).toBeFalsy();
    expect(diffRes.text).toContain('-old-line');
    expect(diffRes.text).toContain('+new-line');
    expect(recorded.some(r => r.method === 'PUT' && r.path.includes('demo-skill'))).toBe(false);

    // Skill delete requires confirmDelete: true
    const delBlocked = await dispatchMcpTool('nf_catalog', { action: 'skill_delete', instance: 'alpha', name: 'demo-skill' }, ctx);
    expect(delBlocked.isError).toBe(true);

    // Git stash_list hits REAL `/git/stash/list` route
    const stash = await dispatchMcpTool('nf_git', { action: 'stash_list', instance: 'alpha', sessionId: 's1' }, ctx);
    expect(stash.isError).toBeFalsy();
    expect(recorded.some(r => r.path === '/api/narrators/s1/git/stash/list')).toBe(true);

    // Independent git_write permission blocks commit even when session_write=1
    const gitBlocked = await dispatchMcpTool('nf_git', { action: 'commit', instance: 'alpha', sessionId: 's1', body: { message: 'x' } }, ctx);
    expect(gitBlocked.isError).toBe(true);
    expect(gitBlocked.errorCode).toBe('GIT_WRITE_DISABLED');

    live.updateMcpSettings({ gitWriteEnabled: true });
    live.updatePermissions(inst.id, { allowGitWrite: true });
    expect((await dispatchMcpTool('nf_git', { action: 'commit', instance: 'alpha', sessionId: 's1', body: { message: 'ok' } }, ctx)).isError).toBeFalsy();

    // Destructive push requires confirmDestructive: true
    const pushBlocked = await dispatchMcpTool('nf_git', { action: 'push', instance: 'alpha', sessionId: 's1' }, ctx);
    expect(pushBlocked.isError).toBe(true);
    expect(pushBlocked.errorCode).toBe('POLICY_BLOCKED');
    expect((await dispatchMcpTool('nf_git', { action: 'push', instance: 'alpha', sessionId: 's1', confirmDestructive: true }, ctx)).isError).toBeFalsy();
  } finally {
    db.close();
  }
});

test('nf_files 完整安全矩阵（临时目录实测写/删/恢复 + symlink/越界/.git/TOCTOU/分权/404版本降级 + 附件 ImageContent）', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'nf-files-synth-work-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'nf-files-synth-out-'));
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  let now = BASE;
  let simulateOldVersion404 = false;
  let simulatedSymlinkName = 'escape-link.txt';
  const uploadedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const uploadCapture: { bytes: Buffer | null } = { bytes: null };

  mkdirSync(join(workDir, 'nonempty'), { recursive: true });
  writeFileSync(join(workDir, 'nonempty', 'child.txt'), 'keep');
  mkdirSync(join(workDir, 'empty-dir'), { recursive: true });
  writeFileSync(join(workDir, 'hello.txt'), 'hello world\nline two', 'utf8');
  writeFileSync(join(outsideDir, 'outside.txt'), 'do not touch', 'utf8');
  // Create a synthetic > 1 MiB file to test unrecoverable refusal
  writeFileSync(join(workDir, 'big.bin'), Buffer.alloc(1024 * 1024 + 64, 0x41));

  // Mock NarraFork HTTP API operating strictly on our isolated `workDir` temp directory.
  const mockNf: NfRequestFn = async (_target, method, apiPath, opts) => {
    const url = new URL(`http://mock${apiPath}`);
    const p = url.pathname;

    if (p === '/api/auth/me') return { user: { username: 'u', role: 'user' }, version: simulateOldVersion404 ? '0.9.14' : '0.10.1' } as never;
    if (p === '/api/narrators/s1') return { narrator: { id: 's1', cwd: workDir, status: 'idle' } } as never;
    if (p === '/api/narrators/s1/git/status') return { files: [{ path: 'hello.txt' }] } as never;
    if (p === '/api/narrators/s1/git/log') return { commits: [{ sha: 'deadbeef001' }] } as never;

    if (p === '/api/fs/browse') {
      const dir = url.searchParams.get('path') ?? workDir;
      const items = readdirSync(dir).map(name => {
        const full = join(dir, name);
        const st = lstatSync(full);
        return {
          name,
          path: full,
          isDir: st.isDirectory(),
          isSymlink: st.isSymbolicLink() || name === simulatedSymlinkName,
          size: st.isFile() ? st.size : null,
        };
      });
      if (resolve(dir) === resolve(workDir)) {
        // Inject synthetic symlink entry even on Windows without admin symlink privilege.
        items.push({ name: simulatedSymlinkName, path: join(workDir, simulatedSymlinkName), isDir: false, isSymlink: true, size: 10 });
      }
      return { entries: items } as never;
    }
    if (p === '/api/fs/edit-source') {
      const file = url.searchParams.get('path') ?? '';
      if (!existsSync(file)) throw new NfLiveError('NOT_FOUND', 404, 'missing');
      const st = statSync(file);
      if (st.size > 1024 * 1024) throw new NfLiveError('VALIDATION_ERROR', 413, 'too large');
      const content = readFileSync(file, 'utf8');
      return { content, encoding: 'utf-8', hash: sha256Hex(content), size: st.size } as never;
    }
    if (p === '/api/fs/write') {
      const body = opts?.body as { path: string; content: string; baseHash?: string };
      if (existsSync(body.path) && body.baseHash) {
        const curHash = sha256Hex(readFileSync(body.path, 'utf8'));
        if (curHash !== body.baseHash) throw new NfLiveError('CONFLICT', 409, 'stale write');
      }
      mkdirSync(dirname(body.path), { recursive: true });
      writeFileSync(body.path, body.content, 'utf8');
      return { ok: true, hash: sha256Hex(body.content) } as never;
    }
    if (p === '/api/fs/mkdir') {
      const body = opts?.body as { parent: string; name: string };
      mkdirSync(join(body.parent, body.name), { recursive: true });
      return { ok: true } as never;
    }
    if (p === '/api/fs/delete') {
      if (simulateOldVersion404) throw new NfLiveError('NOT_FOUND', 404, 'Not found');
      const body = opts?.body as { path: string };
      if (!existsSync(body.path)) throw new NfLiveError('NOT_FOUND', 404, 'missing');
      const st = statSync(body.path);
      if (st.isDirectory()) rmSync(body.path);
      else unlinkSync(body.path);
      return { ok: true } as never;
    }
    if (p === '/api/narrator-attachments/s1' && method === 'POST') {
      uploadCapture.bytes = opts?.rawBody ? Buffer.from(opts.rawBody) : null;
      return { uploadId: 'up-1', size: uploadCapture.bytes?.length ?? 0 } as never;
    }
    if (p === '/api/uploads/s1/img-1' && method === 'GET') {
      return { contentType: 'image/png', data: uploadedPng } as never;
    }
    throw new NfLiveError('NOT_FOUND', 404, `unmocked ${method} ${p}`);
  };

  try {
    const inst = createInstance(db, cfg, { alias: 'lab', browserBaseUrl: 'https://lab.example.invalid' }, now);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => now, requestFn: mockNf, allowLoopback: true });
    await live.bindWithToken(inst.id, { token: 'nfs_lab_tok', mcpAccessMode: 'readwrite' });
    live.updateMcpSettings({ writeEnabled: true });
    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test' };

    // 1. Independent permissions: write blocked before file_write enabled
    const writeOff = await dispatchMcpTool('nf_files', { action: 'write', instance: 'lab', sessionId: 's1', path: 'new.txt', content: 'hi' }, ctx);
    expect(writeOff.isError).toBe(true);
    expect(writeOff.errorCode).toBe('FILE_WRITE_DISABLED');

    // Enable ONLY file_write (file_delete remains OFF!)
    live.updateMcpSettings({ fileWriteEnabled: true });
    live.updatePermissions(inst.id, { allowFileWrite: true });

    const wrote = await dispatchMcpTool('nf_files', { action: 'write', instance: 'lab', sessionId: 's1', path: 'new.txt', content: 'alpha\nbeta' }, ctx);
    expect(wrote.isError).toBeFalsy();
    expect(readFileSync(join(workDir, 'new.txt'), 'utf8')).toBe('alpha\nbeta');

    const edited = await dispatchMcpTool('nf_files', { action: 'edit', instance: 'lab', sessionId: 's1', path: 'new.txt', oldString: 'beta', newString: 'gamma' }, ctx);
    expect(edited.isError).toBeFalsy();
    expect(readFileSync(join(workDir, 'new.txt'), 'utf8')).toBe('alpha\ngamma');

    // file_delete MUST still fail even though file_write=1 and session_write=1!
    const delBlocked = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'hello.txt' }, ctx);
    expect(delBlocked.isError).toBe(true);
    expect(delBlocked.errorCode).toBe('FILE_DELETE_DISABLED');

    // 2. Enable independent file_delete
    live.updateMcpSettings({ fileDeleteEnabled: true });
    live.updatePermissions(inst.id, { allowFileDelete: true });

    // Path containment & secret & .git & symlink refusals
    for (const badPath of ['../outside.txt', join(outsideDir, 'outside.txt'), workDir, '.git/config', '.env', 'seal.key', 'bad\0name']) {
      const r = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: badPath }, ctx);
      expect(r.isError).toBe(true);
      expect(r.errorCode).toBe('PATH_REFUSED');
    }
    const symRef = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: simulatedSymlinkName }, ctx);
    expect(symRef.isError).toBe(true);
    expect(symRef.errorCode).toBe('SYMLINK_REFUSED');

    // Non-empty directory & default directory refusal
    expect((await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'nonempty' }, ctx)).errorCode).toBe('PATH_REFUSED');
    expect((await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'nonempty', allowEmptyDir: true }, ctx)).errorCode).toBe('PATH_REFUSED');
    expect((await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'empty-dir' }, ctx)).errorCode).toBe('PATH_REFUSED');

    // Unrecoverable >1 MiB file refuses delete without confirmUnrecoverable: true
    const bigPreview = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'big.bin', dryRun: true }, ctx);
    const bigData = JSON.parse(bigPreview.text) as { recoverable: boolean; confirmToken: string };
    expect(bigData.recoverable).toBe(false);
    const bigRefused = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'big.bin', dryRun: false, confirmToken: bigData.confirmToken }, ctx);
    expect(bigRefused.isError).toBe(true);
    expect(existsSync(join(workDir, 'big.bin'))).toBe(true);

    // 3. TOCTOU defense: preview -> file modified -> delete aborted!
    const pre1 = JSON.parse((await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'hello.txt', dryRun: true }, ctx)).text) as { confirmToken: string };
    writeFileSync(join(workDir, 'hello.txt'), 'MODIFIED BY AGENT!', 'utf8');
    const toctou = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'hello.txt', dryRun: false, confirmToken: pre1.confirmToken }, ctx);
    expect(toctou.isError).toBe(true);
    expect(toctou.errorCode).toBe('TOCTOU_CONFLICT');
    expect(existsSync(join(workDir, 'hello.txt'))).toBe(true);

    // 4. Full two-phase delete -> encrypted DB snapshot -> restore_deleted byte-for-byte!
    const pre2 = JSON.parse((await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'hello.txt', dryRun: true }, ctx)).text) as {
      confirmToken: string; recoverable: boolean; gitTracked: boolean; gitHeadSha: string;
    };
    expect(pre2.recoverable).toBe(true);
    expect(pre2.gitTracked).toBe(true);
    expect(pre2.gitHeadSha).toBe('deadbeef001');

    const delOk = JSON.parse((await dispatchMcpTool('nf_files', {
      action: 'delete', instance: 'lab', sessionId: 's1', path: 'hello.txt', dryRun: false, confirmToken: pre2.confirmToken, reason: 'unit-test cleanup',
    }, ctx)).text) as { ok: boolean; recoveryId: string };
    expect(delOk.ok).toBe(true);
    expect(existsSync(join(workDir, 'hello.txt'))).toBe(false);
    // Verify snapshot content is ENCRYPTED at rest (never plaintext in SQLite).
    const rawSnap = JSON.stringify(db.query('SELECT * FROM mcp_file_recovery').all());
    expect(rawSnap).not.toContain('MODIFIED BY AGENT!');

    const restored = await dispatchMcpTool('nf_files', { action: 'restore_deleted', instance: 'lab', recoveryId: delOk.recoveryId }, ctx);
    expect(restored.isError).toBeFalsy();
    expect(readFileSync(join(workDir, 'hello.txt'), 'utf8')).toBe('MODIFIED BY AGENT!');

    // 5. Old NarraFork (< 0.9.16) returns 404 -> UNSUPPORTED_NF_VERSION, snapshot rolled back, NO shell fallback!
    simulateOldVersion404 = true;
    const pre3 = JSON.parse((await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'new.txt', dryRun: true }, ctx)).text) as { confirmToken: string };
    const snapCountBefore = (db.query<{ n: number }, []>('SELECT count(*) AS n FROM mcp_file_recovery').get()!).n;
    const oldErr = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'lab', sessionId: 's1', path: 'new.txt', dryRun: false, confirmToken: pre3.confirmToken }, ctx);
    expect(oldErr.isError).toBe(true);
    expect(oldErr.errorCode).toBe('UNSUPPORTED_NF_VERSION');
    expect((db.query<{ n: number }, []>('SELECT count(*) AS n FROM mcp_file_recovery').get()!).n).toBe(snapCountBefore);
    expect(existsSync(join(workDir, 'new.txt'))).toBe(true);

    // 6. Native attachment upload & ImageContent read
    const up = await dispatchMcpTool('nf_files', {
      action: 'attachment_upload', instance: 'lab', sessionId: 's1', filename: 'pixel.png', mediaType: 'image/png', base64Content: uploadedPng.toString('base64'),
    }, ctx);
    expect(up.isError).toBeFalsy();
    expect(uploadCapture.bytes?.equals(uploadedPng)).toBe(true);

    const imgRes = await dispatchMcpTool('nf_files', { action: 'attachment_read', instance: 'lab', sessionId: 's1', imageId: 'img-1' }, ctx);
    expect(imgRes.isError).toBeFalsy();
    expect(imgRes.content?.[0]).toEqual({ type: 'image', data: uploadedPng.toString('base64'), mimeType: 'image/png' });

    // 7. Outside directory untouched!
    expect(readFileSync(join(outsideDir, 'outside.txt'), 'utf8')).toBe('do not touch');
    expect(basename(workDir)).toStartWith('nf-files-synth-work-');
  } finally {
    db.close();
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('本地回环真实 HTTP Streamable MCP 端到端冒烟（15 工具、无生产接触）', async () => {
  const db = openDatabase(':memory:');
  const token = 'x'.repeat(40);
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  const live = new NfLiveCredentialService(db, cfg, { clock: () => BASE, allowLoopback: true });
  const mcpServer = startMcpServer({
    db,
    config: { ...cfg, mcp: { ...cfg.mcp, enabled: true, bindHost: '127.0.0.1', port: 0, serviceTokens: [token], allowedPeers: ['127.0.0.1', '::1'] } },
    live,
    serviceTokens: [token],
    checkPeer: () => true,
  });
  try {
    const baseUrl = `http://127.0.0.1:${mcpServer.port}`;
    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(200);
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    const body = await listRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map(t => t.name)).toEqual(EXPECTED_15_TOOLS);
  } finally {
    await mcpServer.stop(true);
    db.close();
  }
});

test('回归：nf_files 读操作省略 sessionId 时强制执行 validateReadOnlyPath（敏感路径/.git/相对路径/前缀白名单）', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  let upstreamCalled = false;
  const mockReq: NfRequestFn = async (_target, _m, path) => {
    if (path === '/api/auth/me') return { user: { username: 'u', role: 'user' }, version: '0.10.1' } as never;
    upstreamCalled = true;
    return { ok: true, entries: [] } as never;
  };
  try {
    const inst = createInstance(db, cfg, { alias: 'roguard', browserBaseUrl: 'https://roguard.example.invalid' }, BASE);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => BASE, requestFn: mockReq, allowLoopback: true });
    await live.bindWithToken(inst.id, { token: 'nfs_roguard_tok', mcpAccessMode: 'readonly' });
    live.updatePermissions(inst.id, { allowedRootPrefixes: ['/srv/allowed'] });
    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test' };

    const badPaths = [
      '/srv/allowed/app/.env',
      '/srv/allowed/app/.git/config',
      '/srv/allowed/app/seal.key',
      'relative/file.txt',
      '/srv/other/secret.txt',
    ];
    for (const action of ['browse', 'preview', 'edit_source', 'download_ticket'] as const) {
      for (const badPath of badPaths) {
        const res = await dispatchMcpTool('nf_files', { action, instance: 'roguard', path: badPath }, ctx);
        expect(res.isError).toBe(true);
        expect(res.errorCode).toBe('PATH_REFUSED');
      }
    }
    expect(upstreamCalled).toBe(false);

    // Allowed absolute path under prefix succeeds (with ancestor symlink walk)
    const okRes = await dispatchMcpTool('nf_files', { action: 'browse', instance: 'roguard', path: '/srv/allowed/app' }, ctx);
    expect(okRes.isError).toBeFalsy();
    expect(upstreamCalled).toBe(true);

    // Empty allowedRootPrefixes without sessionId MUST refuse unrestricted absolute read
    live.updatePermissions(inst.id, { allowedRootPrefixes: [] });
    upstreamCalled = false;
    for (const action of ['browse', 'preview', 'edit_source', 'download_ticket'] as const) {
      const refused = await dispatchMcpTool('nf_files', { action, instance: 'roguard', path: '/srv/allowed/app' }, ctx);
      expect(refused.isError).toBe(true);
      expect(refused.errorCode).toBe('PATH_REFUSED');
    }
    expect(upstreamCalled).toBe(false);
  } finally {
    db.close();
  }
});

test('回归：nf_files delete 遇 edit-source 返回超 1 MiB 文本时保留非空 sha256 并触发 TOCTOU_CONFLICT', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  const workDir = '/srv/bigtext';
  const targetFile = `${workDir}/huge.txt`;
  const bigHolder = { text: 'A'.repeat(1024 * 1024 + 128) };
  let deleteCalled = false;

  const mockReq: NfRequestFn = async (_target, _m, apiPath) => {
    const u = new URL(`http://mock${apiPath}`);
    if (u.pathname === '/api/auth/me') return { user: { username: 'u', role: 'user' }, version: '0.10.1' } as never;
    if (u.pathname === '/api/narrators/s1') return { narrator: { id: 's1', cwd: workDir, status: 'idle' } } as never;
    if (u.pathname === '/api/narrators/s1/git/status') return { files: [] } as never;
    if (u.pathname === '/api/narrators/s1/git/log') return { commits: [] } as never;
    if (u.pathname === '/api/fs/browse') {
      return { entries: [{ name: 'huge.txt', path: targetFile, isDir: false, isSymlink: false, size: bigHolder.text.length }] } as never;
    }
    if (u.pathname === '/api/fs/edit-source') {
      return { content: bigHolder.text, encoding: 'utf-8', hash: sha256Hex(bigHolder.text), size: bigHolder.text.length } as never;
    }
    if (u.pathname === '/api/fs/delete') {
      deleteCalled = true;
      return { ok: true } as never;
    }
    throw new NfLiveError('NOT_FOUND', 404, `unmocked ${u.pathname}`);
  };

  try {
    const inst = createInstance(db, cfg, { alias: 'biglab', browserBaseUrl: 'https://biglab.example.invalid' }, BASE);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => BASE, requestFn: mockReq, allowLoopback: true });
    await live.bindWithToken(inst.id, { token: 'nfs_biglab_tok', mcpAccessMode: 'readwrite' });
    live.updateMcpSettings({ writeEnabled: true, fileDeleteEnabled: true });
    live.updatePermissions(inst.id, { allowFileDelete: true });
    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test' };

    const preview = await dispatchMcpTool('nf_files', { action: 'delete', instance: 'biglab', sessionId: 's1', path: 'huge.txt', dryRun: true }, ctx);
    expect(preview.isError).toBeFalsy();
    const pData = JSON.parse(preview.text) as { recoverable: boolean; sha256: string; sizeBytes: number; confirmToken: string };
    expect(pData.recoverable).toBe(false);
    expect(pData.sha256).toBe(sha256Hex(bigHolder.text));
    expect(pData.sizeBytes).toBe(bigHolder.text.length);

    // Mutate >1 MiB text content after preview -> must abort with TOCTOU_CONFLICT
    bigHolder.text = 'B'.repeat(1024 * 1024 + 128);
    const delRes = await dispatchMcpTool('nf_files', {
      action: 'delete', instance: 'biglab', sessionId: 's1', path: 'huge.txt',
      dryRun: false, confirmToken: pData.confirmToken, confirmUnrecoverable: true,
    }, ctx);
    expect(delRes.isError).toBe(true);
    expect(delRes.errorCode).toBe('TOCTOU_CONFLICT');
    expect(deleteCalled).toBe(false);
  } finally {
    db.close();
  }
});
