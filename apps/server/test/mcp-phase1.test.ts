import { expect, test } from 'bun:test';
import { readConfig, matchPeerPattern } from '../src/config';
import { openDatabase } from '../src/db';
import { createInstance } from '../src/instances';
import { createMcpHandler } from '../src/mcp/server';
import { NfLiveError, type NfRequestFn } from '../src/nf-live-client';
import { NfLiveCredentialService } from '../src/nf-live-credentials';
import { BASE, httpFixture, makeActor, publish, summary } from './fixture';

const TOK1 = 'a'.repeat(40);
const TOK2 = 'b'.repeat(40);

test('MCP_ALLOWED_PEERS IPv4 CIDR 与精确 IP 校验', () => {
  expect(matchPeerPattern('172.30.0.5', '172.30.0.0/16')).toBe(true);
  expect(matchPeerPattern('::ffff:172.30.0.5', '172.30.0.0/16')).toBe(true);
  expect(matchPeerPattern('172.31.0.5', '172.30.0.0/16')).toBe(false);
  expect(matchPeerPattern('127.0.0.1', '127.0.0.1')).toBe(true);
  expect(matchPeerPattern('10.0.0.2', '127.0.0.1')).toBe(false);
});

test('内部 MCP 服务鉴权、双令牌轮换、对端限制、协议协商及 7 个原工具全兼容', async () => {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  let now = BASE;
  let createCalls = 0;
  let messageCalls = 0;
  let interruptCalls = 0;

  const mockReq: NfRequestFn = async (target, method, path, opts) => {
    if (path === '/api/auth/status') return { ok: true } as never;
    if (path === '/api/auth/me') return { user: { username: 'tester', role: 'user' }, version: '0.10.1' } as never;
    if (method === 'GET' && path.startsWith('/api/projects')) {
      return { projects: [{ id: 'p1', name: 'Demo', status: 'active', gitPath: '/work/demo' }] } as never;
    }
    if (method === 'GET' && path.startsWith('/api/narrators?')) {
      return { items: [{ id: 'n-live', title: 'Live Task', status: 'working', cwd: '/work/demo' }] } as never;
    }
    if (method === 'GET' && path === '/api/narrators/n-live') {
      return { narrator: { id: 'n-live', title: 'Live Task', status: 'working', cwd: '/work/demo', messageCount: 2 } } as never;
    }
    if (method === 'GET' && path.startsWith('/api/narrators/n-live/questions')) return { items: [] } as never;
    if (method === 'GET' && path === '/api/narrators/n-live/permissions') return [] as never;
    if (method === 'GET' && path.startsWith('/api/narrators/n-live/pretext-document')) {
      return {
        minSeq: 1, maxSeq: 2, hasPrev: false, hasNext: false,
        messages: [
          { seq: 1, id: 'm1', role: 'user', contentText: 'Hello NF' },
          { seq: 2, id: 'm2', role: 'assistant', contentText: `Reply from ${target.alias}` },
        ],
        blocks: [],
      } as never;
    }
    if (method === 'POST' && path === '/api/narrators') {
      createCalls += 1;
      return { narrator: { id: `created-${createCalls}`, title: (opts?.body as { title?: string })?.title ?? 'New' } } as never;
    }
    if (method === 'POST' && path.endsWith('/messages')) {
      messageCalls += 1;
      return { accepted: true, n: messageCalls } as never;
    }
    if (method === 'POST' && path.startsWith('/api/narrators/n-live/interrupt')) {
      interruptCalls += 1;
      return { interrupted: true } as never;
    }
    throw new NfLiveError('NOT_FOUND', 404, `unmocked ${method} ${path}`);
  };

  try {
    // Summary-connected instance WITHOUT live credential (unbound)
    const unbound = makeActor(db, 'unbound1', now, undefined, true);
    await publish(db, unbound, [summary('s-sum-1', { title: 'Summary Only Session', status: 'idle', updatedAt: now })], now);

    // Bound instance
    const bound = createInstance(db, cfg, { alias: 'alpha', browserBaseUrl: 'https://alpha.example.invalid' }, now);
    const live = new NfLiveCredentialService(db, cfg, { clock: () => now, requestFn: mockReq, allowLoopback: true });
    await live.bindWithToken(bound.id, { token: 'nfs_alpha_synth_1', mcpAccessMode: 'readonly' });

    const handler = createMcpHandler({
      db,
      config: cfg,
      live,
      serviceTokens: [TOK1, TOK2],
      checkPeer: peer => peer === '127.0.0.1' || peer === '172.30.0.2',
    });

    const rpc = (body: unknown, token = TOK1, peer = '172.30.0.2', extraHeaders: Record<string, string> = {}) =>
      handler(new Request('http://internal:17901/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      }), peer);

    // Peer & Bearer enforcement
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, TOK1, '10.9.9.9')).status).toBe(403);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, '')).status).toBe(401);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'wrong-token')).status).toBe(401);
    // Secondary rotation token works
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, TOK2)).status).toBe(200);
    // Healthz
    expect((await handler(new Request('http://internal:17901/healthz'), '127.0.0.1')).status).toBe(200);

    // Initialize + session id
    const initRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get('Mcp-Session-Id');
    expect(sid).toBeTruthy();
    const initJson = await initRes.json() as { result: { protocolVersion: string } };
    expect(initJson.result.protocolVersion).toBe('2025-06-18');

    // Notification returns 202
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, TOK1, '127.0.0.1', { 'Mcp-Session-Id': sid! })).status).toBe(202);

    // Tool list contains all 7 legacy tools verbatim
    const listJson = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json() as { result: { tools: Array<{ name: string }> } };
    const names = listJson.result.tools.map(t => t.name);
    for (const legacy of ['nf_list_instances', 'nf_list_projects', 'nf_list_sessions', 'nf_get_session', 'nf_create_session', 'nf_send_message', 'nf_interrupt_session']) {
      expect(names).toContain(legacy);
    }

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const r = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } });
      const j = await r.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return { isError: Boolean(j.result.isError), data: JSON.parse(j.result.content[0]!.text) as Record<string, unknown> };
    };

    // Unbound instance works in summary mode, returns structured UNBOUND in live mode
    const sumList = await callTool('nf_list_sessions', { instance: 'unbound1' });
    expect(sumList.isError).toBe(false);
    expect(sumList.data.source).toBe('hub_summaries');
    expect(sumList.data.count).toBe(1);

    const unboundLive = await callTool('nf_get_session', { instance: 'unbound1', sessionId: 's-sum-1' });
    expect(unboundLive.isError).toBe(true);
    expect(unboundLive.data.errorCode).toBe('UNBOUND');

    // Read operations on bound instance
    const instList = await callTool('nf_list_instances', { probeLive: true });
    expect(instList.data.count).toBe(2);
    const projs = await callTool('nf_list_projects', { instance: 'alpha' });
    expect(projs.isError).toBe(false);
    const liveList = await callTool('nf_list_sessions', { instance: 'alpha', live: true });
    expect(liveList.data.source).toBe('live');
    const detail = await callTool('nf_get_session', { instance: 'alpha', sessionId: 'n-live' });
    expect(detail.isError).toBe(false);
    expect((detail.data.recentMessages as unknown[]).length).toBe(2);

    // Write gates: global off AND instance readonly both block writes
    const blocked1 = await callTool('nf_create_session', { instance: 'alpha', title: 'T1' });
    expect(blocked1.isError).toBe(true);
    expect(blocked1.data.errorCode).toBe('WRITE_DISABLED');
    live.updateMcpSettings({ writeEnabled: true });
    const blocked2 = await callTool('nf_create_session', { instance: 'alpha', title: 'T1' });
    expect(blocked2.isError).toBe(true);
    expect(blocked2.data.errorCode).toBe('WRITE_DISABLED');

    // Enable instance readwrite
    live.updatePermissions(bound.id, { mcpAccessMode: 'readwrite' });
    const created1 = await callTool('nf_create_session', { instance: 'alpha', title: 'T1', idempotencyKey: 'idem-create-1' });
    const created2 = await callTool('nf_create_session', { instance: 'alpha', title: 'T1', idempotencyKey: 'idem-create-1' });
    expect(created1.isError).toBe(false);
    expect(created2.data.deduplicated).toBe(true);
    expect(createCalls).toBe(1);

    // Implicit 15s fingerprint blocks accidental duplicate send
    const sent1 = await callTool('nf_send_message', { instance: 'alpha', sessionId: 'n-live', message: 'ping-dup' });
    const sent2 = await callTool('nf_send_message', { instance: 'alpha', sessionId: 'n-live', message: 'ping-dup' });
    expect(sent1.isError).toBe(false);
    expect(sent2.data.deduplicated).toBe(true);
    expect(messageCalls).toBe(1);

    // After 15s implicit window expires, sending again proceeds
    now += 16_000;
    const sent3 = await callTool('nf_send_message', { instance: 'alpha', sessionId: 'n-live', message: 'ping-dup' });
    expect(sent3.data.deduplicated).toBeUndefined();
    expect(messageCalls).toBe(2);

    // Interrupt succeeds
    const intr = await callTool('nf_interrupt_session', { instance: 'alpha', sessionId: 'n-live' });
    expect(intr.isError).toBe(false);
    expect(interruptCalls).toBe(1);

    // DELETE cleans up session
    expect((await handler(new Request('http://internal:17901/mcp', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOK1}`, 'Mcp-Session-Id': sid! },
    }), '127.0.0.1')).status).toBe(204);

    // Audit log recorded calls with zero leaked tokens
    const auditLogs = live.listMcpAuditLogs({ limit: 50 });
    expect(auditLogs.length).toBeGreaterThan(5);
    expect(JSON.stringify(auditLogs)).not.toContain('nfs_alpha_synth_1');
  } finally {
    db.close();
  }
});

test('Web API 实时凭据与 MCP 设置接口强制要求 Cookie 与 CSRF', async () => {
  const f = await httpFixture();
  try {
    expect((await f.req('/api/live-credentials')).status).toBe(401);
    expect((await f.req('/api/mcp/settings')).status).toBe(401);
    expect((await f.req('/api/mcp/audit-logs')).status).toBe(401);
    expect((await f.req('/api/mcp/settings', 'PATCH', { writeEnabled: true }, { cookie: f.cookie, origin: 'https://hub.example.invalid' })).status).toBe(403); // missing CSRF

    const s0 = await (await f.req('/api/mcp/settings', 'GET', undefined, { cookie: f.cookie })).json() as { writeEnabled: boolean; fileDeleteEnabled: boolean };
    expect(s0.writeEnabled).toBe(false);
    expect(s0.fileDeleteEnabled).toBe(false);

    const s1 = await (await f.req('/api/mcp/settings', 'PATCH', { writeEnabled: true }, f.writeHeaders)).json() as { writeEnabled: boolean; fileWriteEnabled: boolean; fileDeleteEnabled: boolean };
    expect(s1.writeEnabled).toBe(true);
    expect(s1.fileWriteEnabled).toBe(false);
    expect(s1.fileDeleteEnabled).toBe(false);
  } finally {
    f.db.close();
  }
});
