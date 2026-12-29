import { NfLiveError } from '../nf-live-client';
import {
  authorizedRequest,
  jsonOutcome,
  optString,
  reqString,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolOutcome,
} from './types';

const POLICY_KINDS = new Set(['whitelist-dirs', 'blacklist-dirs', 'cmd-whitelist', 'cmd-blacklist']);
const SENSITIVE_POLICY_KINDS = new Set(['whitelist-dirs', 'cmd-whitelist']);

export const NF_CONTROL_TOOL: McpToolDefinition = {
  name: 'nf_control',
  description: '队列（buffer）、后台任务、会话介入（plan 模式/压缩/回退计划/草稿）与自定义特性/策略管理。白名单修改（whitelist-dirs/cmd-whitelist）须显式 confirmPolicyChange: true；revert_plan_apply 须显式 confirmApply: true。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'queue_list', 'queue_set_mode', 'queue_reorder', 'queue_remove', 'queue_clear',
          'bgtask_list', 'bgtask_output', 'bgtask_tail', 'bgtask_resolve', 'bgtask_cancel',
          'plan_enter', 'plan_exit',
          'compact_start', 'compact_cancel', 'compact_status', 'compact_retry', 'compact_delete', 'segment_compact',
          'revert_plan_get', 'revert_plan_files', 'revert_plan_apply',
          'draft_get', 'draft_save', 'draft_restore',
          'traits_get', 'traits_set_disabled_tools', 'traits_clear_disabled_tools',
          'traits_set_blocked_skills', 'traits_clear_blocked_skills',
          'traits_set_subagent_model', 'traits_clear_subagent_model',
          'policy_list', 'policy_add', 'policy_delete', 'access_list', 'grant_delete',
        ],
      },
      instance: { type: 'string' },
      sessionId: { type: 'string' },
      messageId: { type: 'string' },
      mode: { type: 'string', enum: ['turn', 'tool', 'interrupt'] },
      orderedIds: { type: 'array', items: { type: 'string' } },
      taskId: { type: 'string' },
      planId: { type: 'string' },
      policyKind: { type: 'string', enum: ['whitelist-dirs', 'blacklist-dirs', 'cmd-whitelist', 'cmd-blacklist'] },
      entryId: { type: 'string' },
      grantId: { type: 'string' },
      body: { type: 'object' },
      confirmApply: { type: 'boolean' },
      confirmPolicyChange: { type: 'boolean' },
    },
    required: ['action', 'instance', 'sessionId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

export async function handleControlTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  if (toolName !== 'nf_control') return null;
  const action = reqString(args, 'action');
  const selector = reqString(args, 'instance');
  const sessionId = reqString(args, 'sessionId');
  const encId = encodeURIComponent(sessionId);
  const body = args.body && typeof args.body === 'object' ? args.body : undefined;

  // --- Queue / Buffer ---
  if (action === 'queue_list') {
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/buffer`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, queue: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'queue_set_mode') {
    const mid = reqString(args, 'messageId');
    const mode = reqString(args, 'mode');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'PATCH', `/api/narrators/${encId}/buffer/${encodeURIComponent(mid)}/mode`, { body: { mode, queueMode: mode } });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, messageId: mid, mode, result: res.data }, { action, instanceId: res.instanceId, targetId: mid, permissionTier: 'session_write' });
  }
  if (action === 'queue_reorder') {
    if (!Array.isArray(args.orderedIds)) throw new NfLiveError('VALIDATION_ERROR', 400, 'orderedIds 必须是字符串数组');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'PUT', `/api/narrators/${encId}/buffer/reorder`, { body: { orderedIds: args.orderedIds, messageIds: args.orderedIds } });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'queue_remove') {
    const mid = reqString(args, 'messageId');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'DELETE', `/api/narrators/${encId}/buffer/${encodeURIComponent(mid)}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, messageId: mid, result: res.data }, { action, instanceId: res.instanceId, targetId: mid, permissionTier: 'session_write' });
  }
  if (action === 'queue_clear') {
    const res = await authorizedRequest(ctx, selector, 'session_write', 'DELETE', `/api/narrators/${encId}/buffer`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }

  // --- Background Tasks ---
  if (action === 'bgtask_list') {
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/background-tasks`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, tasks: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'bgtask_resolve') {
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/background-tasks/resolve`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'bgtask_output' || action === 'bgtask_tail') {
    const taskId = reqString(args, 'taskId');
    const suffix = action === 'bgtask_tail' ? '/output/tail' : '/output';
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/background-tasks/${encodeURIComponent(taskId)}${suffix}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, taskId, output: res.data }, { action, instanceId: res.instanceId, targetId: taskId, permissionTier: 'read' });
  }
  if (action === 'bgtask_cancel') {
    const taskId = reqString(args, 'taskId');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/background-tasks/${encodeURIComponent(taskId)}/cancel`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, taskId, result: res.data }, { action, instanceId: res.instanceId, targetId: taskId, permissionTier: 'session_write' });
  }

  // --- Intervention: Plan / Compact / Revert / Draft ---
  if (action === 'plan_enter' || action === 'plan_exit') {
    const sub = action === 'plan_enter' ? 'enter' : 'exit';
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/plan-mode/${sub}`, body ? { body } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'compact_start') {
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/compact`, body ? { body } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'compact_cancel') {
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/compact/cancel`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'compact_status') {
    const mid = reqString(args, 'messageId');
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/compact/${encodeURIComponent(mid)}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, messageId: mid, status: res.data }, { action, instanceId: res.instanceId, targetId: mid, permissionTier: 'read' });
  }
  if (action === 'compact_retry') {
    const mid = reqString(args, 'messageId');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/compact/${encodeURIComponent(mid)}/retry`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, messageId: mid, result: res.data }, { action, instanceId: res.instanceId, targetId: mid, permissionTier: 'session_write' });
  }
  if (action === 'compact_delete') {
    const mid = reqString(args, 'messageId');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'DELETE', `/api/narrators/${encId}/compact/${encodeURIComponent(mid)}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, messageId: mid, result: res.data }, { action, instanceId: res.instanceId, targetId: mid, permissionTier: 'session_write' });
  }
  if (action === 'segment_compact') {
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/segment-compact`, body ? { body } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'revert_plan_get' || action === 'revert_plan_files') {
    const planId = reqString(args, 'planId');
    const suffix = action === 'revert_plan_files' ? '/files' : '';
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/revert-plans/${encodeURIComponent(planId)}${suffix}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, planId, result: res.data }, { action, instanceId: res.instanceId, targetId: planId, permissionTier: 'read' });
  }
  if (action === 'revert_plan_apply') {
    const planId = reqString(args, 'planId');
    if (args.confirmApply !== true) {
      throw new NfLiveError('VALIDATION_ERROR', 400, '执行回退计划会改写文件或历史，请先查看 revert_plan_files 并显式传 confirmApply: true');
    }
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/revert-plans/${encodeURIComponent(planId)}/apply`, body ? { body } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, planId, result: res.data }, { action, instanceId: res.instanceId, targetId: planId, permissionTier: 'session_write' });
  }
  if (action === 'draft_get') {
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/draft`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, draft: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'draft_save') {
    const res = await authorizedRequest(ctx, selector, 'session_write', 'PUT', `/api/narrators/${encId}/draft`, { body: body ?? {} });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'draft_restore') {
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/draft/restore`, body ? { body } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }

  // --- Traits & Policy Lists (aligned with real NarraFork v0.9.15+ routes) ---
  if (action === 'traits_get') {
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/custom-traits`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, traits: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'traits_set_disabled_tools' || action === 'traits_clear_disabled_tools') {
    const method = action === 'traits_set_disabled_tools' ? 'PUT' : 'DELETE';
    const res = await authorizedRequest(ctx, selector, 'session_write', method, `/api/narrators/${encId}/custom-traits/disabled-tools`, method === 'PUT' ? { body: body ?? {} } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'traits_set_blocked_skills' || action === 'traits_clear_blocked_skills') {
    const method = action === 'traits_set_blocked_skills' ? 'PUT' : 'DELETE';
    const res = await authorizedRequest(ctx, selector, 'session_write', method, `/api/narrators/${encId}/custom-traits/blocked-skills`, method === 'PUT' ? { body: body ?? {} } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'traits_set_subagent_model' || action === 'traits_clear_subagent_model') {
    const method = action === 'traits_set_subagent_model' ? 'PUT' : 'DELETE';
    const res = await authorizedRequest(ctx, selector, 'session_write', method, `/api/narrators/${encId}/custom-traits/subagent-model-restriction`, method === 'PUT' ? { body: body ?? {} } : {});
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'policy_list') {
    const kind = reqString(args, 'policyKind');
    if (!POLICY_KINDS.has(kind)) throw new NfLiveError('VALIDATION_ERROR', 400, `未知 policyKind: ${kind}`);
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/${kind}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, policyKind: kind, entries: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'policy_add') {
    const kind = reqString(args, 'policyKind');
    if (!POLICY_KINDS.has(kind)) throw new NfLiveError('VALIDATION_ERROR', 400, `未知 policyKind: ${kind}`);
    if (SENSITIVE_POLICY_KINDS.has(kind) && args.confirmPolicyChange !== true) {
      throw new NfLiveError('POLICY_BLOCKED', 403, `新增 ${kind} 属于权限放宽操作，须显式传 confirmPolicyChange: true`);
    }
    const res = await authorizedRequest(ctx, selector, 'session_write', 'POST', `/api/narrators/${encId}/${kind}`, { body: body ?? {} });
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, policyKind: kind, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' });
  }
  if (action === 'policy_delete') {
    const kind = reqString(args, 'policyKind');
    const entryId = reqString(args, 'entryId');
    if (!POLICY_KINDS.has(kind)) throw new NfLiveError('VALIDATION_ERROR', 400, `未知 policyKind: ${kind}`);
    // Real NarraFork v0.9.15 route: DELETE /api/narrators/<kind>/:entryId (no :narratorId prefix).
    const res = await authorizedRequest(ctx, selector, 'session_write', 'DELETE', `/api/narrators/${kind}/${encodeURIComponent(entryId)}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, policyKind: kind, entryId, result: res.data }, { action, instanceId: res.instanceId, targetId: entryId, permissionTier: 'session_write' });
  }
  if (action === 'access_list') {
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/access`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, access: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }
  if (action === 'grant_delete') {
    const grantId = reqString(args, 'grantId');
    const res = await authorizedRequest(ctx, selector, 'session_write', 'DELETE', `/api/narrators/${encId}/grants/${encodeURIComponent(grantId)}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, grantId, result: res.data }, { action, instanceId: res.instanceId, targetId: grantId, permissionTier: 'session_write' });
  }

  const unused = optString(args, 'grantId');
  void unused;
  throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_control action: ${action}`);
}
