import { NfLiveError, sanitizeSettingsResponse } from '../nf-live-client';
import { buildCompactDiff } from './path-guard';
import {
  authorizedRequest,
  clampInt,
  jsonOutcome,
  optString,
  reqString,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolOutcome,
} from './types';

export const NF_ENV_TOOL: McpToolDefinition = {
  name: 'nf_env',
  description: '只读环境与观测工具：whoami / models / devices / context / settings（深度脱敏，绝不返回密钥或允许修改）/ notifications（<=50条）/ prompts / usage（含余额）。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['whoami', 'models', 'devices', 'context', 'settings', 'notifications', 'prompts', 'usage'],
      },
      instance: { type: 'string' },
      subAction: { type: 'string', description: '子动作，如 models: status|auto|card|anthropic|gemini|provider-models; settings: summary|runtime|context-thresholds|search-protocols; usage: stats|timeseries|breakdown|providers|user-totals|credential-totals|balances' },
      sessionId: { type: 'string', description: 'context 查会话上下文时传' },
      providerId: { type: 'string' },
      promptId: { type: 'string' },
      path: { type: 'string', description: 'workspace-directory-browse 用' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      query: { type: 'object', description: '透传查询参数（如 usage 时间范围）' },
    },
    required: ['action', 'instance'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
};

export const NF_CATALOG_TOOL: McpToolDefinition = {
  name: 'nf_catalog',
  description: '定时任务、例程、只读知识库与远端 Skills 管理（不触碰宿主机 ~/.claude/skills）。skill_update 支持 dryRun: true 预览统一 diff；skill_delete 须显式 confirmDelete: true。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'schedule_list', 'schedule_get', 'schedule_toggle', 'schedule_run',
          'routine_list', 'routine_toggle', 'routine_global_prompt_get', 'routine_global_prompt_set',
          'knowledge_collections', 'knowledge_entries', 'knowledge_get', 'knowledge_search',
          'knowledge_revisions', 'knowledge_graph', 'knowledge_tags', 'knowledge_review_count',
          'skill_list', 'skill_get', 'skill_create', 'skill_update', 'skill_toggle', 'skill_delete', 'skill_import',
        ],
      },
      instance: { type: 'string' },
      id: { type: 'string', description: 'task / routine / entry ID' },
      projectId: { type: 'string' },
      name: { type: 'string', description: 'skill 名称' },
      scope: { type: 'string', enum: ['global', 'project'], description: '默认 global' },
      q: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      body: { type: 'object' },
      dryRun: { type: 'boolean' },
      confirmDelete: { type: 'boolean' },
    },
    required: ['action', 'instance'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

function toQs(obj: unknown, extra: Record<string, string | number | undefined> = {}): string {
  const qs = new URLSearchParams();
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v !== undefined && v !== null && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
        qs.set(k, String(v));
      }
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export async function handleEnvCatalogTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  if (toolName === 'nf_env') {
    const action = reqString(args, 'action');
    const selector = reqString(args, 'instance');
    const sub = optString(args, 'subAction') ?? '';

    if (action === 'whoami') {
      const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
      const data = await ctx.live.requestFn(auth.target, 'GET', '/api/auth/me', {
        token: auth.token, expectedTier: 'auth', allowLoopback: ctx.live.allowLoopback,
      }).catch(err => {
        if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
        throw err;
      });
      return jsonOutcome({ instance: auth.alias, instanceId: auth.instanceId, me: data }, { action, instanceId: auth.instanceId, permissionTier: 'read' });
    }
    if (action === 'models') {
      let path = '/api/model-catalog/status';
      if (sub === 'auto') path = '/api/model-catalog/auto';
      else if (sub === 'card') path = '/api/model-catalog/card';
      else if (sub === 'anthropic') path = `/api/anthropic/models${toQs(args.query)}`;
      else if (sub === 'gemini') path = `/api/gemini/models${toQs(args.query)}`;
      else if (sub === 'provider-models') path = `/api/anthropic/providers/${encodeURIComponent(reqString(args, 'providerId'))}/models`;
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, subAction: sub || 'status', data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'devices') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', '/api/devices');
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, devices: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'context') {
      let path: string;
      if (sub === 'workspace-devices') path = '/api/narrators/workspace-devices';
      else if (sub === 'workspace-directory-browse') path = `/api/narrators/workspace-directory-browse${toQs(args.query, { path: optString(args, 'path') })}`;
      else if (sub === 'whitelist-dirs') path = `/api/narrators/${encodeURIComponent(reqString(args, 'sessionId'))}/whitelist-dirs`;
      else path = `/api/narrators/${encodeURIComponent(reqString(args, 'sessionId'))}/context-composition`;
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'settings') {
      const path = sub === 'runtime'
        ? '/api/settings/runtime'
        : sub === 'context-thresholds'
          ? '/api/settings/context-thresholds'
          : sub === 'search-protocols'
            ? '/api/settings/search/protocols'
            : '/api/settings';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome(
        { instance: res.alias, instanceId: res.instanceId, redacted: true, settings: sanitizeSettingsResponse(res.data) },
        { action, instanceId: res.instanceId, permissionTier: 'read' },
      );
    }
    if (action === 'notifications') {
      const limit = clampInt(args.limit, 25, 1, 50); // clamped <= 50 to avoid NF 400
      const path = sub === 'unread-count' ? '/api/notifications/unread-count' : `/api/notifications?limit=${limit}`;
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'prompts') {
      const promptId = optString(args, 'promptId');
      const path = promptId ? `/api/prompt-library/${encodeURIComponent(promptId)}` : '/api/prompt-library';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'usage') {
      const qs = toQs(args.query);
      let path = `/api/usage-history/stats${qs}`;
      if (sub === 'timeseries' || sub === 'breakdown' || sub === 'providers' || sub === 'user-totals' || sub === 'credential-totals') {
        path = `/api/usage-history/${sub}${qs}`;
      } else if (sub === 'balances') {
        path = '/api/provider-balances';
      }
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, subAction: sub || 'stats', data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_env action: ${action}`);
  }

  if (toolName === 'nf_catalog') {
    const action = reqString(args, 'action');
    const selector = reqString(args, 'instance');
    const body = args.body && typeof args.body === 'object' ? (args.body as Record<string, unknown>) : undefined;
    const limit = clampInt(args.limit, 25, 1, 100);

    // Schedules
    if (action === 'schedule_list') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', '/api/scheduled-tasks');
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, tasks: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'schedule_get') {
      const id = encodeURIComponent(reqString(args, 'id'));
      const task = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/scheduled-tasks/${id}`);
      const runs = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/scheduled-tasks/${id}/runs`).catch(() => ({ data: null }));
      return jsonOutcome({ instance: task.alias, instanceId: task.instanceId, task: task.data, runs: runs.data }, { action, instanceId: task.instanceId, targetId: reqString(args, 'id'), permissionTier: 'read' });
    }
    if (action === 'schedule_toggle' || action === 'schedule_run') {
      const id = reqString(args, 'id');
      const op = action === 'schedule_toggle' ? 'toggle' : 'run';
      const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/scheduled-tasks/${encodeURIComponent(id)}/${op}`, body ? { body } : {});
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, id, result: res.data }, { action, instanceId: res.instanceId, targetId: id, permissionTier: 'session_write' });
    }

    // Routines
    if (action === 'routine_list') {
      const projectId = optString(args, 'projectId');
      const path = projectId ? `/api/routines/project/${encodeURIComponent(projectId)}` : '/api/routines';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, routines: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'routine_toggle') {
      const id = reqString(args, 'id');
      const projectId = optString(args, 'projectId');
      const path = projectId
        ? `/api/routines/project/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}/toggle`
        : `/api/routines/${encodeURIComponent(id)}/toggle`;
      const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', path, body ? { body } : {});
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, id, result: res.data }, { action, instanceId: res.instanceId, targetId: id, permissionTier: 'session_write' });
    }
    if (action === 'routine_global_prompt_get') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', '/api/routines/global-prompt');
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'routine_global_prompt_set') {
      const res = await authorizedRequest(ctx, selector, 'session_write', 'PUT', '/api/routines/global-prompt', { body: body ?? {} });
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, result: res.data }, { action, instanceId: res.instanceId, permissionTier: 'session_write' });
    }

    // Knowledge (strictly read-only)
    if (action === 'knowledge_collections') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/knowledge/collections?limit=${limit}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'knowledge_entries') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/knowledge/entries?limit=${limit}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'knowledge_get') {
      const id = reqString(args, 'id');
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/knowledge/entries/${encodeURIComponent(id)}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, targetId: id, permissionTier: 'read' });
    }
    if (action === 'knowledge_search') {
      const q = reqString(args, 'q');
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/knowledge/search?q=${encodeURIComponent(q)}&limit=${limit}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, q, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'knowledge_revisions' || action === 'knowledge_graph') {
      const id = reqString(args, 'id');
      const sub = action === 'knowledge_revisions' ? 'revisions' : 'graph';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/knowledge/entries/${encodeURIComponent(id)}/${sub}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, id, data: res.data }, { action, instanceId: res.instanceId, targetId: id, permissionTier: 'read' });
    }
    if (action === 'knowledge_tags') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', '/api/knowledge/tags');
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'knowledge_review_count') {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', '/api/knowledge/review-inbox/count');
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, data: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }

    // Remote Skills (global or project read; never local host disk)
    const scope = optString(args, 'scope') ?? 'global';
    if (action === 'skill_list') {
      const path = scope === 'project' ? '/api/skills' : '/api/skills/global';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', path);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, scope, skills: res.data }, { action, instanceId: res.instanceId, permissionTier: 'read' });
    }
    if (action === 'skill_get') {
      const name = reqString(args, 'name');
      const base = scope === 'project' ? '/api/skills' : '/api/skills/global';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `${base}/${encodeURIComponent(name)}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, scope, name, skill: res.data }, { action, instanceId: res.instanceId, targetId: name, permissionTier: 'read' });
    }
    if (action === 'skill_create') {
      const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', '/api/skills/global', { body: body ?? {} });
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, result: res.data }, { action, instanceId: res.instanceId, permissionTier: 'session_write' });
    }
    if (action === 'skill_import') {
      const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', '/api/skills/global/import', { body: body ?? {} });
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, result: res.data }, { action, instanceId: res.instanceId, permissionTier: 'session_write' });
    }
    if (action === 'skill_update') {
      const name = reqString(args, 'name');
      const encName = encodeURIComponent(name);
      if (args.dryRun === true) {
        const cur = await authorizedRequest<Record<string, unknown>>(ctx, selector, 'read', 'GET', `/api/skills/global/${encName}`);
        const oldContent = typeof cur.data?.content === 'string' ? cur.data.content : JSON.stringify(cur.data ?? {}, null, 2);
        const newContent = typeof body?.content === 'string' ? body.content : JSON.stringify(body ?? {}, null, 2);
        return jsonOutcome({
          dryRun: true,
          instance: cur.alias,
          instanceId: cur.instanceId,
          name,
          diff: buildCompactDiff(oldContent, newContent, `skills/${name}`),
        }, { action, instanceId: cur.instanceId, targetId: name, permissionTier: 'read' });
      }
      const res = await authorizedRequest(ctx, selector, 'session_write', 'PUT', `/api/skills/global/${encName}`, { body: body ?? {} });
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, name, result: res.data }, { action, instanceId: res.instanceId, targetId: name, permissionTier: 'session_write' });
    }
    if (action === 'skill_toggle') {
      const name = reqString(args, 'name');
      const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/skills/global/${encodeURIComponent(name)}/toggle`, body ? { body } : {});
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, name, result: res.data }, { action, instanceId: res.instanceId, targetId: name, permissionTier: 'session_write' });
    }
    if (action === 'skill_delete') {
      const name = reqString(args, 'name');
      if (args.confirmDelete !== true) {
        throw new NfLiveError('VALIDATION_ERROR', 400, '删除全局 Skill 须显式传 confirmDelete: true');
      }
      const res = await authorizedRequest(ctx, selector, 'session_write', 'DELETE', `/api/skills/global/${encodeURIComponent(name)}`);
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, name, result: res.data }, { action, instanceId: res.instanceId, targetId: name, permissionTier: 'session_write' });
    }

    throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_catalog action: ${action}`);
  }

  return null;
}
