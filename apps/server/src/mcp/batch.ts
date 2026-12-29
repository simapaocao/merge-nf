import { randomUUID } from 'node:crypto';
import { NfLiveError } from '../nf-live-client';
import {
  authorizedRequest,
  clampInt,
  jsonOutcome,
  optString,
  reqString,
  summarizePretextDocument,
  unwrapArray,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolOutcome,
} from './types';

const MAX_BATCH_TASKS = 12;
const MAX_STORED_BATCHES = 200;

interface DispatchTaskRecord {
  index: number;
  instanceSelector: string;
  instanceId: string | null;
  instanceAlias: string | null;
  title: string | null;
  sessionId: string | null;
  status: 'dispatched' | 'failed' | 'cancelled';
  errorCode: string | null;
  errorMessage: string | null;
}

export const NF_BATCH_TOOL: McpToolDefinition = {
  name: 'nf_batch',
  description: '跨多实例并行派活与持久收集（持久化于 SQLite mcp_dispatches，容器重启不丢批次）：dispatch（单批 <= 12 任务，单条失败不中断整批）、collect、list、cancel。',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['dispatch', 'collect', 'list', 'cancel'] },
      batchId: { type: 'string', description: 'collect / cancel 必填批次 ID' },
      tasks: {
        type: 'array',
        maxItems: MAX_BATCH_TASKS,
        items: {
          type: 'object',
          properties: {
            instance: { type: 'string' },
            title: { type: 'string' },
            projectId: { type: 'string' },
            cwd: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['instance', 'message'],
          additionalProperties: false,
        },
      },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
      taskIndices: { type: 'array', items: { type: 'integer' }, description: 'cancel 可选：仅中断指定序号任务' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

function pruneBatches(ctx: McpToolContext): void {
  const cutoff = ctx.live.clock() - 7 * 24 * 3600 * 1000;
  ctx.db.query('DELETE FROM mcp_dispatches WHERE createdAt < ?').run(cutoff);
  ctx.db.query(`
    DELETE FROM mcp_dispatches
    WHERE batchId NOT IN (SELECT batchId FROM mcp_dispatches ORDER BY createdAt DESC LIMIT ?)
  `).run(MAX_STORED_BATCHES);
}

export async function handleBatchTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  if (toolName !== 'nf_batch') return null;
  const action = reqString(args, 'action');

  if (action === 'list') {
    const limit = clampInt(args.limit, 20, 1, 50);
    const rows = ctx.db.query<{ batchId: string; createdAt: number; updatedAt: number; actor: string; tasksJson: string }, [number]>(
      'SELECT batchId, createdAt, updatedAt, actor, tasksJson FROM mcp_dispatches ORDER BY createdAt DESC LIMIT ?',
    ).all(limit);
    return jsonOutcome({
      count: rows.length,
      batches: rows.map(r => {
        const tasks = JSON.parse(r.tasksJson) as DispatchTaskRecord[];
        return {
          batchId: r.batchId,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          actor: r.actor,
          total: tasks.length,
          dispatched: tasks.filter(t => t.status === 'dispatched').length,
          failed: tasks.filter(t => t.status === 'failed').length,
          cancelled: tasks.filter(t => t.status === 'cancelled').length,
        };
      }),
    }, { action, permissionTier: 'read' });
  }

  if (action === 'dispatch') {
    const rawTasks = args.tasks;
    if (!Array.isArray(rawTasks) || rawTasks.length < 1 || rawTasks.length > MAX_BATCH_TASKS) {
      throw new NfLiveError('VALIDATION_ERROR', 400, `tasks 必须包含 1..${MAX_BATCH_TASKS} 个任务`);
    }
    const normalized = rawTasks.map((t, index) => {
      if (!t || typeof t !== 'object') throw new NfLiveError('VALIDATION_ERROR', 400, `tasks[${index}] 必须是对象`);
      const obj = t as Record<string, unknown>;
      return {
        index,
        instance: reqString(obj, 'instance'),
        message: reqString(obj, 'message'),
        title: optString(obj, 'title'),
        projectId: optString(obj, 'projectId'),
        cwd: optString(obj, 'cwd'),
        model: optString(obj, 'model'),
        reasoningEffort: optString(obj, 'reasoningEffort'),
      };
    });

    const { value, deduplicated } = await ctx.idempotency.run(
      {
        tool: 'nf_batch',
        instanceId: 'multi',
        explicitKey: optString(args, 'idempotencyKey'),
        payload: normalized,
      },
      async () => {
        const batchId = `batch_${randomUUID().slice(0, 12)}`;
        const now = ctx.live.clock();
        const records: DispatchTaskRecord[] = await Promise.all(normalized.map(async task => {
          try {
            const auth = ctx.live.requireAuthorizedInstance(task.instance, 'session_write');
            const body: Record<string, unknown> = {};
            if (task.title) body.title = task.title;
            if (task.projectId) body.projectId = task.projectId;
            if (task.cwd) body.cwd = task.cwd;
            if (task.model) body.model = task.model;
            const created = await ctx.live.requestFn<Record<string, unknown>>(auth.target, 'POST', '/api/narrators', {
              token: auth.token, body, expectedTier: 'session_write', allowLoopback: ctx.live.allowLoopback,
            }).catch(err => {
              if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
              throw err;
            });
            const nObj = (created.narrator && typeof created.narrator === 'object' ? created.narrator : created) as Record<string, unknown>;
            const sessionId = String(nObj.id ?? created.id ?? '');
            if (!sessionId) throw new NfLiveError('INTERNAL', 502, '创建会话未返回 sessionId');
            if (task.reasoningEffort) {
              await ctx.live.requestFn(auth.target, 'PATCH', `/api/narrators/${encodeURIComponent(sessionId)}/reasoning-effort`, {
                token: auth.token,
                body: { reasoningEffort: task.reasoningEffort, effort: task.reasoningEffort },
                expectedTier: 'session_write',
                allowLoopback: ctx.live.allowLoopback,
              });
            }
            await ctx.live.requestFn(auth.target, 'POST', `/api/narrators/${encodeURIComponent(sessionId)}/messages`, {
              token: auth.token,
              body: { message: task.message },
              expectedTier: 'session_write',
              allowLoopback: ctx.live.allowLoopback,
            });
            return {
              index: task.index,
              instanceSelector: task.instance,
              instanceId: auth.instanceId,
              instanceAlias: auth.alias,
              title: task.title ?? (typeof nObj.title === 'string' ? nObj.title : null),
              sessionId,
              status: 'dispatched',
              errorCode: null,
              errorMessage: null,
            };
          } catch (err) {
            const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
            return {
              index: task.index,
              instanceSelector: task.instance,
              instanceId: null,
              instanceAlias: null,
              title: task.title ?? null,
              sessionId: null,
              status: 'failed',
              errorCode: nfErr.code,
              errorMessage: nfErr.message,
            };
          }
        }));
        ctx.db.query(
          'INSERT INTO mcp_dispatches(batchId, createdAt, updatedAt, actor, tasksJson) VALUES(?, ?, ?, ?, ?)',
        ).run(batchId, now, now, ctx.actor, JSON.stringify(records));
        pruneBatches(ctx);
        return {
          ok: records.some(r => r.status === 'dispatched'),
          batchId,
          total: records.length,
          dispatched: records.filter(r => r.status === 'dispatched').length,
          failed: records.filter(r => r.status === 'failed').length,
          tasks: records,
        };
      },
    );

    return jsonOutcome(
      { ...value, ...(deduplicated ? { deduplicated: true } : {}) },
      { action, targetId: String(value.batchId ?? ''), permissionTier: 'session_write' },
    );
  }

  if (action === 'collect') {
    const batchId = reqString(args, 'batchId');
    const row = ctx.db.query<{ batchId: string; createdAt: number; updatedAt: number; tasksJson: string }, [string]>(
      'SELECT batchId, createdAt, updatedAt, tasksJson FROM mcp_dispatches WHERE batchId=?',
    ).get(batchId);
    if (!row) throw new NfLiveError('NOT_FOUND', 404, `未找到批次 ${batchId}`);
    const tasks = JSON.parse(row.tasksJson) as DispatchTaskRecord[];

    const results = await Promise.all(tasks.map(async t => {
      if (t.status !== 'dispatched' || !t.instanceId || !t.sessionId) {
        return { ...t, state: t.status === 'cancelled' ? 'cancelled' : 'failed', liveStatus: null, pendingQuestions: [], pendingPermissions: [], lastReply: null };
      }
      try {
        const encId = encodeURIComponent(t.sessionId);
        const auth = ctx.live.requireAuthorizedInstance(t.instanceId, 'read');
        const reqOpts = { token: auth.token, timeoutMs: 6000, expectedTier: 'read' as const, allowLoopback: ctx.live.allowLoopback };
        const [detail, questions, permissions, pretext] = await Promise.all([
          ctx.live.requestFn<Record<string, unknown>>(auth.target, 'GET', `/api/narrators/${encId}`, reqOpts).catch(err => {
            if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
            throw err;
          }),
          ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/questions?status=pending&limit=10`, reqOpts).catch(() => null),
          ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/permissions`, reqOpts).catch(() => null),
          ctx.live.requestFn<Record<string, unknown>>(auth.target, 'GET', `/api/narrators/${encId}/pretext-document?limit=8`, reqOpts).catch(() => null),
        ]);
        const n = (detail.narrator && typeof detail.narrator === 'object' ? detail.narrator : detail) as Record<string, unknown>;
        const qList = unwrapArray(questions, ['items', 'questions']);
        const pList = unwrapArray(permissions, ['items', 'permissions']);
        const liveStatus = String(n.status ?? 'unknown');
        const msgs = pretext ? summarizePretextDocument(pretext, { limit: 6, includeSystem: false, includeToolDetails: false }) : [];
        const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
        const state = qList.length > 0 || pList.length > 0
          ? 'needs_attention'
          : (liveStatus === 'working' || liveStatus === 'running')
            ? 'running'
            : (liveStatus === 'error' || liveStatus === 'failed')
              ? 'failed'
              : 'completed';
        return {
          ...t,
          state,
          liveStatus,
          pendingQuestions: qList,
          pendingPermissions: pList,
          lastReply: lastAssistant?.text ?? null,
        };
      } catch (err) {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
        return {
          ...t,
          state: 'failed',
          liveStatus: null,
          errorCode: nfErr.code,
          errorMessage: nfErr.message,
          pendingQuestions: [],
          pendingPermissions: [],
          lastReply: null,
        };
      }
    }));

    return jsonOutcome({
      batchId,
      createdAt: row.createdAt,
      summary: {
        total: results.length,
        completed: results.filter(r => r.state === 'completed').length,
        running: results.filter(r => r.state === 'running').length,
        needsAttention: results.filter(r => r.state === 'needs_attention').length,
        failed: results.filter(r => r.state === 'failed').length,
        cancelled: results.filter(r => r.state === 'cancelled').length,
      },
      tasks: results,
    }, { action, targetId: batchId, permissionTier: 'read' });
  }

  if (action === 'cancel') {
    const batchId = reqString(args, 'batchId');
    const row = ctx.db.query<{ tasksJson: string }, [string]>('SELECT tasksJson FROM mcp_dispatches WHERE batchId=?').get(batchId);
    if (!row) throw new NfLiveError('NOT_FOUND', 404, `未找到批次 ${batchId}`);
    const tasks = JSON.parse(row.tasksJson) as DispatchTaskRecord[];
    const filter = Array.isArray(args.taskIndices)
      ? new Set(args.taskIndices.filter((x): x is number => typeof x === 'number'))
      : null;
    const outcomes: Array<Record<string, unknown>> = [];
    for (const t of tasks) {
      if (filter && !filter.has(t.index)) continue;
      if (t.status !== 'dispatched' || !t.instanceId || !t.sessionId) continue;
      try {
        await authorizedRequest(ctx, t.instanceId, 'session_write', 'POST', `/api/narrators/${encodeURIComponent(t.sessionId)}/interrupt`);
        t.status = 'cancelled';
        outcomes.push({ index: t.index, sessionId: t.sessionId, ok: true });
      } catch (err) {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
        outcomes.push({ index: t.index, sessionId: t.sessionId, ok: false, errorCode: nfErr.code, message: nfErr.message });
      }
    }
    ctx.db.query('UPDATE mcp_dispatches SET updatedAt=?, tasksJson=? WHERE batchId=?')
      .run(ctx.live.clock(), JSON.stringify(tasks), batchId);
    return jsonOutcome({ ok: true, batchId, outcomes }, { action, targetId: batchId, permissionTier: 'session_write' });
  }

  throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_batch action: ${action}`);
}
