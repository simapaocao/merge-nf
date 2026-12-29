import { NfLiveError } from '../nf-live-client';
import {
  authorizedRequest,
  clampInt,
  isStuckNarrator,
  jsonOutcome,
  optString,
  reqString,
  unwrapArray,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolOutcome,
} from './types';

const REFLECTION_FLOORS = new Set(['light', 'standard', 'strict']);
const UNRESTRICTED_PERMISSION_MODES = new Set(['bypassPermissions', 'dangerouslySkipPermissions', 'unrestricted', 'yolo', 'auto-approve-all']);

export const NF_SESSION_OPS_TOOL: McpToolDefinition = {
  name: 'nf_session_ops',
  description: '会话生命周期、状态、子代理、模型与思考强度控制：status / state / wait_idle（<=25s 有界等待）/ subagents / tool_call / search / search_all（支持跨实例）/ set_model / set_reasoning_effort / set_permission / set_subagent_model / set_reflection（light|standard|strict）/ fork / fork_messages / retry / continue / archive / unarchive。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'status', 'state', 'wait_idle', 'subagents', 'tool_call', 'search', 'search_all',
          'set_model', 'set_reasoning_effort', 'set_permission', 'set_subagent_model',
          'set_reflection', 'fork', 'fork_messages', 'retry', 'continue', 'archive', 'unarchive',
        ],
      },
      instance: { type: 'string', description: '目标实例（search_all 省略则跨全部已绑定实例搜索）' },
      sessionId: { type: 'string', description: '会话（narrator）ID' },
      toolUseId: { type: 'string', description: 'tool_call 用' },
      q: { type: 'string', description: 'search / search_all 搜索词' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      timeoutSec: { type: 'integer', minimum: 1, maximum: 25, description: 'wait_idle 最大等待秒数（上限 25s 适配网关超时）' },
      pollIntervalMs: { type: 'integer', minimum: 250, maximum: 5000, description: 'wait_idle 轮询间隔毫秒（默认 1500）' },
      model: { type: 'string', description: 'set_model / set_subagent_model 用' },
      reasoningEffort: { type: 'string', description: 'set_reasoning_effort 用（low/medium/high/xhigh/none 等）' },
      permissionMode: { type: 'string', description: 'set_permission 用' },
      confirmUnrestrictedPermission: { type: 'boolean', description: '切换到无限制高危权限模式时须显式传 true' },
      overrides: { type: 'object', description: 'set_reflection 参数，如 { floor: "standard" }' },
      floor: { type: 'string', enum: ['light', 'standard', 'strict'], description: 'set_reflection 安全档位' },
      body: { type: 'object', description: 'fork / fork_messages 可选请求体' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isIdleStatus(status: unknown): boolean {
  const s = String(status ?? '').toLowerCase();
  return s === 'idle' || s === 'completed' || s === 'done' || s === 'stopped' || s === 'archived' || s === 'error' || s === 'failed';
}

export async function handleSessionOpsTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  if (toolName !== 'nf_session_ops') return null;
  const action = reqString(args, 'action');

  if (action === 'search_all') {
    const q = reqString(args, 'q');
    const limit = clampInt(args.limit, 25, 1, 100);
    const selector = optString(args, 'instance');
    const candidates = selector
      ? (() => {
        const entry = ctx.live.resolveInstanceSelector(selector);
        if (!entry) throw new NfLiveError('NOT_FOUND', 404, `未找到 NF 实例 "${selector}"`);
        return [entry];
      })()
      : ctx.live.listInstancesWithTargets();

    const hits: Array<Record<string, unknown>> = [];
    const instanceErrors: Array<{ instanceId: string; alias: string; errorCode: string; message: string }> = [];
    await Promise.all(candidates.map(async entry => {
      try {
        const res = await authorizedRequest<unknown>(ctx, entry.id, 'read', 'GET', `/api/search?q=${encodeURIComponent(q)}&limit=${limit}`);
        const rows = unwrapArray(res.data, ['results', 'items', 'hits', 'sessions', 'narrators']);
        for (const r of rows) {
          const obj = r && typeof r === 'object' ? (r as Record<string, unknown>) : {};
          hits.push({ instanceId: entry.id, instanceAlias: entry.alias, ...obj });
        }
      } catch (err) {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
        instanceErrors.push({ instanceId: entry.id, alias: entry.alias, errorCode: nfErr.code, message: nfErr.message });
      }
    }));
    return jsonOutcome(
      { q, count: hits.length, results: hits.slice(0, limit), instanceErrors },
      { action, instanceId: selector ? candidates[0]?.id ?? null : null, permissionTier: 'read' },
    );
  }

  const selector = reqString(args, 'instance');

  if (action === 'status' || action === 'state') {
    const sessionId = reqString(args, 'sessionId');
    const encId = encodeURIComponent(sessionId);
    const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
    const reqOpts = { token: auth.token, timeoutMs: 6000, expectedTier: 'read' as const, allowLoopback: ctx.live.allowLoopback };
    const [detail, currentTask, panelState, questions, permissions] = await Promise.all([
      ctx.live.requestFn<Record<string, unknown>>(auth.target, 'GET', `/api/narrators/${encId}`, reqOpts).catch(err => {
        if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
        throw err;
      }),
      ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/tasks/current`, reqOpts).catch(() => null),
      ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/panel-state`, reqOpts).catch(() => null),
      action === 'state'
        ? ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/questions?status=pending&limit=20`, reqOpts).catch(() => null)
        : Promise.resolve(null),
      action === 'state'
        ? ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/permissions`, reqOpts).catch(() => null)
        : Promise.resolve(null),
    ]);
    const n = (detail.narrator && typeof detail.narrator === 'object' ? detail.narrator : detail) as Record<string, unknown>;
    return jsonOutcome({
      instance: auth.alias,
      instanceId: auth.instanceId,
      id: n.id ?? sessionId,
      title: n.title ?? null,
      status: n.status ?? null,
      substatus: n.substatus ?? null,
      model: n.model ?? null,
      reasoningEffort: n.reasoningEffort ?? n.reasoning_effort ?? null,
      permissionMode: n.permissionMode ?? n.permission_mode ?? null,
      cwd: n.cwd ?? null,
      stuck: isStuckNarrator(n, ctx.live.clock()),
      currentTask,
      panelState,
      ...(action === 'state'
        ? {
          pendingQuestions: unwrapArray(questions, ['items', 'questions']),
          pendingPermissions: unwrapArray(permissions, ['items', 'permissions']),
        }
        : {}),
    }, { action, instanceId: auth.instanceId, targetId: sessionId, permissionTier: 'read' });
  }

  if (action === 'wait_idle') {
    const sessionId = reqString(args, 'sessionId');
    const encId = encodeURIComponent(sessionId);
    const timeoutMs = clampInt(args.timeoutSec, 15, 1, 25) * 1000;
    const pollMs = clampInt(args.pollIntervalMs, 1500, 250, 5000);
    const started = Date.now();
    const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
    const reqOpts = { token: auth.token, timeoutMs: 5000, expectedTier: 'read' as const, allowLoopback: ctx.live.allowLoopback };
    for (;;) {
      const [detail, questions, permissions] = await Promise.all([
        ctx.live.requestFn<Record<string, unknown>>(auth.target, 'GET', `/api/narrators/${encId}`, reqOpts).catch(err => {
          if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
          throw err;
        }),
        ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/questions?status=pending&limit=10`, reqOpts).catch(() => null),
        ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/permissions`, reqOpts).catch(() => null),
      ]);
      const n = (detail.narrator && typeof detail.narrator === 'object' ? detail.narrator : detail) as Record<string, unknown>;
      const qList = unwrapArray(questions, ['items', 'questions']);
      const pList = unwrapArray(permissions, ['items', 'permissions']);
      if (qList.length > 0 || pList.length > 0) {
        return jsonOutcome({
          instance: auth.alias, instanceId: auth.instanceId, sessionId,
          settled: false, reason: 'needs_attention', status: n.status ?? null,
          pendingQuestions: qList, pendingPermissions: pList, waitedMs: Date.now() - started,
        }, { action, instanceId: auth.instanceId, targetId: sessionId, permissionTier: 'read' });
      }
      if (isIdleStatus(n.status)) {
        return jsonOutcome({
          instance: auth.alias, instanceId: auth.instanceId, sessionId,
          settled: true, reason: 'idle', status: n.status ?? null, waitedMs: Date.now() - started,
        }, { action, instanceId: auth.instanceId, targetId: sessionId, permissionTier: 'read' });
      }
      if (Date.now() - started >= timeoutMs) {
        return jsonOutcome({
          instance: auth.alias, instanceId: auth.instanceId, sessionId,
          settled: false, reason: 'timeout', status: n.status ?? null,
          stuck: isStuckNarrator(n, ctx.live.clock()), waitedMs: Date.now() - started,
        }, { action, instanceId: auth.instanceId, targetId: sessionId, permissionTier: 'read' });
      }
      await sleep(Math.min(pollMs, Math.max(50, timeoutMs - (Date.now() - started))));
    }
  }

  if (action === 'subagents') {
    const parentId = optString(args, 'sessionId');
    const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
    const reqOpts = { token: auth.token, timeoutMs: 8000, expectedTier: 'read' as const, allowLoopback: ctx.live.allowLoopback };
    const listRaw = await ctx.live.requestFn<unknown>(auth.target, 'GET', '/api/narrators?limit=100', reqOpts).catch(err => {
      if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
      throw err;
    });
    const all = unwrapArray(listRaw, ['items', 'narrators']).map(x => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {}));
    const subagents = all.filter(n => {
      const pid = n.parentId ?? n.parent_id ?? n.parentNarratorId ?? n.parent_narrator_id ?? null;
      if (parentId) return String(pid ?? '') === parentId;
      return pid !== null && pid !== undefined && String(pid) !== '';
    });
    const modelRestriction = parentId
      ? await ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encodeURIComponent(parentId)}/custom-traits`, reqOpts).catch(() => null)
      : null;
    const now = ctx.live.clock();
    return jsonOutcome({
      instance: auth.alias,
      instanceId: auth.instanceId,
      parentId: parentId ?? null,
      count: subagents.length,
      modelRestriction,
      subagents: subagents.map(s => ({
        id: s.id,
        title: s.title ?? null,
        parentId: s.parentId ?? s.parent_id ?? s.parentNarratorId ?? s.parent_narrator_id ?? null,
        status: s.status ?? null,
        model: s.model ?? null,
        stuck: isStuckNarrator(s, now),
        updatedAt: s.updatedAt ?? s.updated_at ?? null,
      })),
    }, { action, instanceId: auth.instanceId, targetId: parentId ?? null, permissionTier: 'read' });
  }

  if (action === 'tool_call') {
    const sessionId = reqString(args, 'sessionId');
    const toolUseId = reqString(args, 'toolUseId');
    const res = await authorizedRequest<unknown>(
      ctx, selector, 'read', 'GET',
      `/api/narrators/${encodeURIComponent(sessionId)}/tool-calls/${encodeURIComponent(toolUseId)}`,
    );
    return jsonOutcome(
      { instance: res.alias, instanceId: res.instanceId, sessionId, toolUseId, toolCall: res.data },
      { action, instanceId: res.instanceId, targetId: toolUseId, permissionTier: 'read' },
    );
  }

  if (action === 'search') {
    const sessionId = reqString(args, 'sessionId');
    const q = reqString(args, 'q');
    const limit = clampInt(args.limit, 60, 1, 100);
    const res = await authorizedRequest<unknown>(
      ctx, selector, 'read', 'GET',
      `/api/narrators/${encodeURIComponent(sessionId)}/search?q=${encodeURIComponent(q)}&limit=${limit}`,
    );
    return jsonOutcome(
      { instance: res.alias, instanceId: res.instanceId, sessionId, q, results: res.data },
      { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' },
    );
  }

  // --- Write operations (gated by session_write) ---
  const sessionId = reqString(args, 'sessionId');
  const encId = encodeURIComponent(sessionId);

  if (action === 'set_model') {
    const model = reqString(args, 'model');
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'PATCH', `/api/narrators/${encId}/model`, { body: { model } });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, model, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'set_reasoning_effort') {
    const reasoningEffort = reqString(args, 'reasoningEffort');
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'PATCH', `/api/narrators/${encId}/reasoning-effort`, { body: { reasoningEffort, effort: reasoningEffort } });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, reasoningEffort, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'set_permission') {
    const permissionMode = reqString(args, 'permissionMode');
    if (UNRESTRICTED_PERMISSION_MODES.has(permissionMode) && args.confirmUnrestrictedPermission !== true) {
      throw new NfLiveError('POLICY_BLOCKED', 403, `切换到高危权限模式 "${permissionMode}" 需显式传 confirmUnrestrictedPermission: true`);
    }
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'PATCH', `/api/narrators/${encId}/permission-mode`, { body: { permissionMode, mode: permissionMode } });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, permissionMode, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'set_subagent_model') {
    const model = optString(args, 'model');
    const res = model
      ? await authorizedRequest<unknown>(ctx, selector, 'session_write', 'PUT', `/api/narrators/${encId}/custom-traits/subagent-model-restriction`, { body: { model } })
      : await authorizedRequest<unknown>(ctx, selector, 'session_write', 'DELETE', `/api/narrators/${encId}/custom-traits/subagent-model-restriction`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, model: model ?? null, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'set_reflection') {
    const floor = optString(args, 'floor');
    const rawOverrides = args.overrides && typeof args.overrides === 'object' ? (args.overrides as Record<string, unknown>) : {};
    const effectiveFloor = floor ?? (typeof rawOverrides.floor === 'string' ? rawOverrides.floor : undefined);
    if (effectiveFloor && !REFLECTION_FLOORS.has(effectiveFloor)) {
      throw new NfLiveError('VALIDATION_ERROR', 400, `reflection floor 仅允许 light / standard / strict`);
    }
    const body = { ...rawOverrides, ...(effectiveFloor ? { floor: effectiveFloor } : {}) };
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'PATCH', `/api/narrators/${encId}/reflection-overrides`, { body });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'fork' || action === 'fork_messages') {
    const path = action === 'fork' ? `/api/narrators/${encId}/fork` : `/api/narrators/${encId}/fork-messages`;
    const body = args.body && typeof args.body === 'object' ? args.body : {};
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'POST', path, { body });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'retry' || action === 'continue') {
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/${action}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'archive' || action === 'unarchive') {
    const res = await authorizedRequest<unknown>(ctx, selector, 'session_write', 'PATCH', `/api/narrators/${encId}/${action}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }

  throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_session_ops action: ${action}`);
}
