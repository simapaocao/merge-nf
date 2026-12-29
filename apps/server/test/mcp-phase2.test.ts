import { expect, test } from 'bun:test';
import { readConfig } from '../src/config';
import { openDatabase } from '../src/db';
import { createInstance } from '../src/instances';
import { IdempotencyStore } from '../src/mcp/idempotency';
import { dispatchMcpTool, listAllMcpTools } from '../src/mcp/registry';
import { NfLiveError, type NfRequestFn } from '../src/nf-live-client';
import { NfLiveCredentialService } from '../src/nf-live-credentials';
import { BASE } from './fixture';

function setupMultiInstance() {
  const db = openDatabase(':memory:');
  const cfg = readConfig({ PUBLIC_URL: 'https://hub.example.invalid' });
  const now = BASE;
  const recorded: Array<{ alias: string; method: string; path: string; body?: unknown }> = [];
  let createdSeq = 0;

  const mockReq: NfRequestFn = async (target, method, path, opts) => {
    recorded.push({ alias: target.alias, method, path, body: opts?.body });
    if (path === '/api/auth/me') return { user: { username: 'ops', role: 'user' }, version: '0.10.1' } as never;
    if (target.alias === 'offline') throw new NfLiveError('UPSTREAM_UNREACHABLE', 502, 'ECONNREFUSED');

    if (method === 'GET' && path === '/api/narrators/human-attention') {
      return { items: [{ id: `permission:req-${target.alias}`, kind: 'permission', title: `Approve on ${target.alias}` }] } as never;
    }
    if (method === 'GET' && path === '/api/narrators/human-attention/permission%3Areq-a') {
      return {
        id: 'permission:req-a',
        input: {
          questions: [{ question: 'Pick mode', options: [{ label: 'Safe' }, { label: 'Fast' }] }],
        },
      } as never;
    }
    if (method === 'GET' && path.startsWith('/api/narrators?limit=')) {
      return {
        items: [
          { id: `main-${target.alias}`, title: 'Main', status: 'working', turn_paused_ms: 180_000 },
          { id: `sub-${target.alias}`, title: 'Child', parentId: `main-${target.alias}`, status: 'idle', model: 'gemini' },
        ],
      } as never;
    }
    if (method === 'GET' && path.startsWith('/api/notifications?limit=')) {
      return { items: [{ id: `n-${target.alias}`, read: false, text: 'alert' }, { id: 'old', read: true }] } as never;
    }
    if (method === 'GET' && path.startsWith('/api/search?')) {
      return { results: [{ sessionId: `main-${target.alias}`, snippet: 'match' }] } as never;
    }
    if (method === 'POST' && path.includes('/permissions/')) {
      return { ok: true, decided: path.endsWith('/deny') ? 'denied' : 'approved' } as never;
    }
    if (method === 'POST' && path === '/api/narrators') {
      createdSeq += 1;
      return { narrator: { id: `batch-s-${createdSeq}`, title: (opts?.body as { title?: string })?.title ?? 'Task' } } as never;
    }
    if (method === 'GET' && path.startsWith('/api/narrators/batch-s-')) {
      if (path.endsWith('/questions?status=pending&limit=10')) return { items: [] } as never;
      if (path.endsWith('/permissions')) return [] as never;
      if (path.includes('/pretext-document')) return { messages: [{ role: 'assistant', contentText: `done from ${target.alias}` }], blocks: [] } as never;
      return { narrator: { id: path.split('/').pop(), status: 'idle' } } as never;
    }
    if (method === 'POST' && path.endsWith('/messages')) return { queued: true } as never;
    if (method === 'POST' && path.endsWith('/interrupt')) return { interrupted: true } as never;
    if (method === 'GET' && path === '/api/narrators/s1') return { narrator: { id: 's1', status: 'idle', model: 'm1' } } as never;
    if (method === 'GET' && path.endsWith('/tasks/current')) return { task: 'testing' } as never;
    if (method === 'GET' && path.endsWith('/panel-state')) return { open: true } as never;
    if (method === 'GET' && path.endsWith('/questions?status=pending&limit=20')) return { items: [] } as never;
    if (method === 'GET' && path.endsWith('/permissions')) return [] as never;
    if (method === 'GET' && path.endsWith('/buffer')) return { items: [{ id: 'm1', mode: 'turn' }] } as never;
    if (method === 'GET' && path.endsWith('/custom-traits')) return { disabledTools: [] } as never;
    if (method === 'GET' && path.endsWith('/access')) return { grants: [] } as never;
    if (['PATCH', 'PUT', 'POST', 'DELETE'].includes(method)) return { ok: true, method, path } as never;
    throw new NfLiveError('NOT_FOUND', 404, `unmocked ${method} ${path}`);
  };

  const instA = createInstance(db, cfg, { alias: 'a', browserBaseUrl: 'https://a.example.invalid' }, now);
  const instB = createInstance(db, cfg, { alias: 'b', browserBaseUrl: 'https://b.example.invalid' }, now);
  const instOff = createInstance(db, cfg, { alias: 'offline', browserBaseUrl: 'https://offline.example.invalid' }, now);
  const instUnbound = createInstance(db, cfg, { alias: 'unbound', browserBaseUrl: 'https://unbound.example.invalid' }, now);

  const live = new NfLiveCredentialService(db, cfg, { clock: () => now, requestFn: mockReq, allowLoopback: true });
  return { db, cfg, live, recorded, instA, instB, instOff, instUnbound };
}

test('Phase 2 四大领域工具注册并覆盖跨实例 inbox、严格选项校验、审批拒绝', async () => {
  const { db, live, recorded, instA, instB, instOff } = setupMultiInstance();
  try {
    await live.bindWithToken(instA.id, { token: 'nfs_tok_a', mcpAccessMode: 'readwrite' });
    await live.bindWithToken(instB.id, { token: 'nfs_tok_b', mcpAccessMode: 'readwrite' });
    await live.bindWithToken(instOff.id, { token: 'nfs_tok_off', mcpAccessMode: 'readwrite' });
    live.updateMcpSettings({ writeEnabled: true });

    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test-actor' };
    const names = listAllMcpTools().map(t => t.name);
    expect(names).toContain('nf_attention');
    expect(names).toContain('nf_session_ops');
    expect(names).toContain('nf_batch');
    expect(names).toContain('nf_control');

    // Cross-instance inbox: 2 healthy + 1 offline + 1 unbound
    const inbox = await dispatchMcpTool('nf_attention', { action: 'inbox', limit: 50 }, ctx);
    expect(inbox.isError).toBeFalsy();
    const inboxData = JSON.parse(inbox.text) as { counts: Record<string, number>; instanceErrors: Array<{ alias: string }> };
    expect(inboxData.counts.attention).toBe(2);
    expect(inboxData.counts.stuckSessions).toBe(2);
    expect(inboxData.counts.unreadNotifications).toBe(2);
    expect(inboxData.counts.instanceErrors).toBe(2); // offline + unbound

    // Answer with mismatched key -> MUST reject before upstream POST!
    const badKey = await dispatchMcpTool('nf_attention', {
      action: 'answer', instance: 'a', attentionId: 'permission:req-a', answers: { wrongKey: 'Safe' },
    }, ctx);
    expect(badKey.isError).toBe(true);
    expect(badKey.errorCode).toBe('VALIDATION_ERROR');

    // Answer with raw numeric index "0" -> MUST reject!
    const badIdx = await dispatchMcpTool('nf_attention', {
      action: 'answer', instance: 'a', attentionId: 'permission:req-a', answers: { 'Pick mode': '0' },
    }, ctx);
    expect(badIdx.isError).toBe(true);
    expect(badIdx.errorCode).toBe('VALIDATION_ERROR');

    // Valid answer succeeds via permissions/:id/approve
    const okAns = await dispatchMcpTool('nf_attention', {
      action: 'answer', instance: 'a', attentionId: 'permission:req-a', answers: { 'Pick mode': 'Fast' },
    }, ctx);
    expect(okAns.isError).toBeFalsy();

    // Native deny endpoint works!
    const denied = await dispatchMcpTool('nf_attention', { action: 'deny', instance: 'a', requestId: 'req-a', reason: 'not needed' }, ctx);
    expect(denied.isError).toBeFalsy();
    expect(recorded.some(r => r.method === 'POST' && r.path === '/api/narrators/permissions/req-a/deny')).toBe(true);
  } finally {
    db.close();
  }
});

test('nf_session_ops、SQLite 持久 nf_batch、nf_control 及真实 v0.9.15 路由校验', async () => {
  const { db, live, recorded, instA, instB, instOff } = setupMultiInstance();
  try {
    await live.bindWithToken(instA.id, { token: 'nfs_tok_a', mcpAccessMode: 'readwrite' });
    await live.bindWithToken(instB.id, { token: 'nfs_tok_b', mcpAccessMode: 'readwrite' });
    await live.bindWithToken(instOff.id, { token: 'nfs_tok_off', mcpAccessMode: 'readwrite' });
    live.updateMcpSettings({ writeEnabled: true });

    const ctx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test-actor' };

    // Cross-instance search_all
    const sAll = await dispatchMcpTool('nf_session_ops', { action: 'search_all', q: 'needle' }, ctx);
    const sAllData = JSON.parse(sAll.text) as { count: number; instanceErrors: unknown[] };
    expect(sAllData.count).toBe(2);
    expect(sAllData.instanceErrors.length).toBe(2);

    // Subagents tree
    const subs = await dispatchMcpTool('nf_session_ops', { action: 'subagents', instance: 'a', sessionId: 'main-a' }, ctx);
    expect((JSON.parse(subs.text) as { count: number }).count).toBe(1);

    // Bounded wait_idle settles immediately on idle
    const waited = await dispatchMcpTool('nf_session_ops', { action: 'wait_idle', instance: 'a', sessionId: 's1', timeoutSec: 2 }, ctx);
    expect((JSON.parse(waited.text) as { settled: boolean }).settled).toBe(true);

    // Unrestricted permissionMode requires explicit confirmation
    const blockedPerm = await dispatchMcpTool('nf_session_ops', { action: 'set_permission', instance: 'a', sessionId: 's1', permissionMode: 'bypassPermissions' }, ctx);
    expect(blockedPerm.isError).toBe(true);
    expect(blockedPerm.errorCode).toBe('POLICY_BLOCKED');

    // Invalid reflection floor rejected
    const badFloor = await dispatchMcpTool('nf_session_ops', { action: 'set_reflection', instance: 'a', sessionId: 's1', floor: 'off' }, ctx);
    expect(badFloor.isError).toBe(true);
    const okFloor = await dispatchMcpTool('nf_session_ops', { action: 'set_reflection', instance: 'a', sessionId: 's1', floor: 'strict' }, ctx);
    expect(okFloor.isError).toBeFalsy();

    // Multi-instance batch dispatch with partial failure isolation (2 ok + 1 offline)
    const dispatched = await dispatchMcpTool('nf_batch', {
      action: 'dispatch',
      tasks: [
        { instance: 'a', title: 'T-A', message: 'do A' },
        { instance: 'b', title: 'T-B', message: 'do B' },
        { instance: 'offline', title: 'T-Off', message: 'do Off' },
      ],
    }, ctx);
    const dispData = JSON.parse(dispatched.text) as { batchId: string; dispatched: number; failed: number };
    expect(dispData.dispatched).toBe(2);
    expect(dispData.failed).toBe(1);

    // Collect with a brand new IdempotencyStore (simulating restart — batch lives in SQLite!)
    const restartedCtx = { db, live, idempotency: new IdempotencyStore(db, live.clock), actor: 'test-actor' };
    const collected = await dispatchMcpTool('nf_batch', { action: 'collect', batchId: dispData.batchId }, restartedCtx);
    const colData = JSON.parse(collected.text) as { summary: { completed: number; failed: number } };
    expect(colData.summary.completed).toBe(2);
    expect(colData.summary.failed).toBe(1);

    // Cancel batch interrupts active tasks
    const cancelled = await dispatchMcpTool('nf_batch', { action: 'cancel', batchId: dispData.batchId }, restartedCtx);
    expect(cancelled.isError).toBeFalsy();

    // Control: revert_plan_apply requires confirmApply; policy_add whitelist requires confirmPolicyChange; policy_delete hits real v0.9.15 route!
    const badRevert = await dispatchMcpTool('nf_control', { action: 'revert_plan_apply', instance: 'a', sessionId: 's1', planId: 'p1' }, ctx);
    expect(badRevert.isError).toBe(true);
    const badPol = await dispatchMcpTool('nf_control', { action: 'policy_add', instance: 'a', sessionId: 's1', policyKind: 'cmd-whitelist', body: { cmd: 'ls' } }, ctx);
    expect(badPol.isError).toBe(true);
    expect(badPol.errorCode).toBe('POLICY_BLOCKED');

    const okDelPol = await dispatchMcpTool('nf_control', { action: 'policy_delete', instance: 'a', sessionId: 's1', policyKind: 'whitelist-dirs', entryId: 'd-123' }, ctx);
    expect(okDelPol.isError).toBeFalsy();
    expect(recorded.some(r => r.method === 'DELETE' && r.path === '/api/narrators/whitelist-dirs/d-123')).toBe(true);

    const acc = await dispatchMcpTool('nf_control', { action: 'access_list', instance: 'a', sessionId: 's1' }, ctx);
    expect(acc.isError).toBeFalsy();
    expect(recorded.some(r => r.method === 'GET' && r.path === '/api/narrators/s1/access')).toBe(true);
  } finally {
    db.close();
  }
});
