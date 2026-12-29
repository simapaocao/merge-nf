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

export const NF_ATTENTION_TOOL: McpToolDefinition = {
  name: 'nf_attention',
  description: '统一待处理事项与人工审批（支持跨全部已绑定实例聚合收件箱）：inbox（聚合 human-attention、卡住会话、<=50条未读通知）、list、get、answer（含严格选项校验防止落回第0项）、approve/deny 权限请求、dismiss/ignore 提问。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['inbox', 'list', 'get', 'answer', 'approve', 'deny', 'dismiss', 'ignore'],
      },
      instance: { type: 'string', description: '目标实例（inbox/list 省略则跨全部已绑定实例聚合）' },
      sessionId: { type: 'string', description: '可选会话 ID' },
      attentionId: { type: 'string', description: 'attention / permission:* / question ID' },
      questionId: { type: 'string', description: '提问 ID（等价 attentionId）' },
      requestId: { type: 'string', description: '权限审批 requestId（approve/deny 用）' },
      answers: { type: 'object', description: 'answer 的键值回答映射' },
      reason: { type: 'string', description: 'deny 时的可选拒绝说明' },
      status: { type: 'string', description: 'list 提问过滤状态，默认 pending' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回上限（通知强制 <= 50）' },
      stuckThresholdSec: { type: 'integer', minimum: 30, maximum: 3600, description: 'inbox 卡顿检测阈值秒数（默认 120）' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

interface QuestionItemSchema {
  question?: string;
  header?: string;
  options?: Array<{ label?: string; value?: string } | string>;
  multiSelect?: boolean;
}

/**
 * Prevents NarraFork's silent fallback to option index 0 when answer keys or option labels
 * do not match the real question schema.
 */
export function validateAnswersAgainstDetail(
  detail: unknown,
  answers: Record<string, unknown>,
): void {
  if (!detail || typeof detail !== 'object') return;
  const obj = detail as Record<string, unknown>;
  const inputObj = obj.input && typeof obj.input === 'object' ? (obj.input as Record<string, unknown>) : obj;
  const rawQuestions = Array.isArray(inputObj.questions)
    ? inputObj.questions
    : Array.isArray(obj.questions)
      ? obj.questions
      : null;
  if (!rawQuestions || rawQuestions.length === 0) return;

  const questions = rawQuestions.filter((q): q is QuestionItemSchema => Boolean(q && typeof q === 'object'));
  if (questions.length === 0) return;

  const providedKeys = Object.keys(answers);
  if (providedKeys.length === 0) {
    throw new NfLiveError('VALIDATION_ERROR', 400, 'answers 不能为空，请按问题字段提供明确回答');
  }

  const validKeys = new Set<string>();
  const questionByKey = new Map<string, QuestionItemSchema>();
  questions.forEach((q, idx) => {
    const keys = [String(idx)];
    if (typeof q.question === 'string' && q.question.trim()) keys.push(q.question.trim());
    if (typeof q.header === 'string' && q.header.trim()) keys.push(q.header.trim());
    for (const k of keys) {
      validKeys.add(k);
      questionByKey.set(k, q);
    }
  });

  for (const key of providedKeys) {
    if (!validKeys.has(key)) {
      throw new NfLiveError(
        'VALIDATION_ERROR',
        400,
        `回答键 "${key}" 不匹配任何题目，已拦截以防上游静默落回选项 0`,
      );
    }
    const q = questionByKey.get(key)!;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    if (rawOpts.length === 0) continue;
    const labels = new Set(
      rawOpts.map(o => (typeof o === 'string' ? o : String(o.label ?? o.value ?? ''))).filter(Boolean),
    );
    const val = answers[key];
    if (typeof val === 'string') {
      if (!val.trim()) {
        throw new NfLiveError('VALIDATION_ERROR', 400, `问题 "${key}" 的回答不能为空字符串`);
      }
      // Allow explicit free-text only if it matches an option OR looks like intentional custom text (>0 options check only when exact match expected).
      // Reject numeric index string confusion like "0" when no option is named "0".
      if (/^\d+$/.test(val.trim()) && !labels.has(val.trim())) {
        throw new NfLiveError(
          'VALIDATION_ERROR',
          400,
          `问题 "${key}" 的回答 "${val}" 疑似数字下标，请传入真实选项文本（可选：${[...labels].join(' / ')}）`,
        );
      }
    } else if (Array.isArray(val)) {
      if (val.length === 0) throw new NfLiveError('VALIDATION_ERROR', 400, `问题 "${key}" 的多选列表不能为空`);
    } else if (val === null || val === undefined) {
      throw new NfLiveError('VALIDATION_ERROR', 400, `问题 "${key}" 的回答不能为空`);
    }
  }
}

function listCandidateInstances(ctx: McpToolContext, selector?: string) {
  if (selector) {
    const entry = ctx.live.resolveInstanceSelector(selector);
    if (!entry) throw new NfLiveError('NOT_FOUND', 404, `未找到 NF 实例 "${selector}"`);
    return [entry];
  }
  return ctx.live.listInstancesWithTargets();
}

export async function handleAttentionTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  if (toolName !== 'nf_attention') return null;
  const action = reqString(args, 'action');
  const selector = optString(args, 'instance');
  const limit = clampInt(args.limit, 25, 1, 50);

  if (action === 'inbox') {
    const stuckMs = clampInt(args.stuckThresholdSec, 120, 30, 3600) * 1000;
    const now = ctx.live.clock();
    const candidates = listCandidateInstances(ctx, selector);
    const instanceErrors: Array<{ instanceId: string; alias: string; errorCode: string; message: string }> = [];
    const attentionItems: Array<Record<string, unknown>> = [];
    const stuckSessions: Array<Record<string, unknown>> = [];
    const notifications: Array<Record<string, unknown>> = [];

    await Promise.all(candidates.map(async entry => {
      let auth;
      try {
        auth = ctx.live.requireAuthorizedInstance(entry.id, 'read');
      } catch (err) {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
        instanceErrors.push({ instanceId: entry.id, alias: entry.alias, errorCode: nfErr.code, message: nfErr.message });
        return;
      }
      const reqOpts = { token: auth.token, timeoutMs: 8000, expectedTier: 'read' as const, allowLoopback: ctx.live.allowLoopback };
      const [attRes, narRes, notifRes] = await Promise.all([
        ctx.live.requestFn<unknown>(auth.target, 'GET', '/api/narrators/human-attention', reqOpts)
          .catch(err => {
            if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
            throw err;
          }),
        ctx.live.requestFn<unknown>(auth.target, 'GET', '/api/narrators?limit=50', reqOpts).catch(() => null),
        ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/notifications?limit=${Math.min(50, limit)}`, reqOpts).catch(() => null),
      ]).catch(err => {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
        instanceErrors.push({ instanceId: entry.id, alias: entry.alias, errorCode: nfErr.code, message: nfErr.message });
        return [null, null, null] as const;
      });

      if (attRes !== null) {
        for (const item of unwrapArray(attRes, ['items', 'attention', 'questions'])) {
          const obj = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          attentionItems.push({ instanceId: entry.id, instanceAlias: entry.alias, ...obj });
        }
      }
      if (narRes !== null) {
        for (const item of unwrapArray(narRes, ['items', 'narrators'])) {
          const n = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          if (isStuckNarrator(n, now, stuckMs)) {
            stuckSessions.push({
              instanceId: entry.id,
              instanceAlias: entry.alias,
              id: n.id,
              title: n.title ?? null,
              status: n.status ?? null,
              turnPausedMs: n.turn_paused_ms ?? n.turnPausedMs ?? null,
              turnPauseStartedMs: n.turn_pause_started_ms ?? n.turnPauseStartedMs ?? null,
            });
          }
        }
      }
      if (notifRes !== null) {
        for (const item of unwrapArray(notifRes, ['items', 'notifications'])) {
          const n = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          if (n.read === true || n.readAt) continue;
          notifications.push({ instanceId: entry.id, instanceAlias: entry.alias, ...n });
        }
      }
    }));

    return jsonOutcome({
      scannedInstances: candidates.length,
      counts: {
        attention: attentionItems.length,
        stuckSessions: stuckSessions.length,
        unreadNotifications: notifications.length,
        instanceErrors: instanceErrors.length,
      },
      attentionItems: attentionItems.slice(0, 100),
      stuckSessions: stuckSessions.slice(0, 50),
      notifications: notifications.slice(0, Math.min(50, limit)),
      instanceErrors,
    }, { action, instanceId: selector ? candidates[0]?.id ?? null : null, permissionTier: 'read' });
  }

  if (action === 'list') {
    const sessionId = optString(args, 'sessionId');
    if (sessionId && selector) {
      const encId = encodeURIComponent(sessionId);
      const status = optString(args, 'status') ?? 'pending';
      const qRes = await authorizedRequest<unknown>(
        ctx, selector, 'read', 'GET',
        `/api/narrators/${encId}/questions?status=${encodeURIComponent(status)}&limit=${limit}`,
      );
      const pRes = await authorizedRequest<unknown>(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/permissions`).catch(() => ({ data: [] }));
      return jsonOutcome({
        instance: qRes.alias,
        instanceId: qRes.instanceId,
        sessionId,
        questions: unwrapArray(qRes.data, ['items', 'questions']),
        permissions: unwrapArray(pRes.data, ['items', 'permissions']),
      }, { action, instanceId: qRes.instanceId, targetId: sessionId, permissionTier: 'read' });
    }
    const candidates = listCandidateInstances(ctx, selector);
    const items: Array<Record<string, unknown>> = [];
    const instanceErrors: Array<{ instanceId: string; alias: string; errorCode: string; message: string }> = [];
    await Promise.all(candidates.map(async entry => {
      try {
        const res = await authorizedRequest<unknown>(ctx, entry.id, 'read', 'GET', '/api/narrators/human-attention');
        for (const item of unwrapArray(res.data, ['items', 'attention', 'questions'])) {
          const obj = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          items.push({ instanceId: entry.id, instanceAlias: entry.alias, ...obj });
        }
      } catch (err) {
        const nfErr = err instanceof NfLiveError ? err : new NfLiveError('INTERNAL', 500, String(err));
        instanceErrors.push({ instanceId: entry.id, alias: entry.alias, errorCode: nfErr.code, message: nfErr.message });
      }
    }));
    return jsonOutcome({
      count: items.length,
      items: items.slice(0, 100),
      instanceErrors,
    }, { action, instanceId: selector ? candidates[0]?.id ?? null : null, permissionTier: 'read' });
  }

  if (action === 'get') {
    const instSel = reqString(args, 'instance');
    const attentionId = optString(args, 'attentionId') ?? optString(args, 'questionId');
    if (!attentionId) throw new NfLiveError('VALIDATION_ERROR', 400, 'attentionId 或 questionId 不能为空');
    const sessionId = optString(args, 'sessionId');
    const path = sessionId && !attentionId.startsWith('permission:')
      ? `/api/narrators/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(attentionId)}`
      : `/api/narrators/human-attention/${encodeURIComponent(attentionId)}`;
    const res = await authorizedRequest<unknown>(ctx, instSel, 'read', 'GET', path);
    return jsonOutcome(
      { instance: res.alias, instanceId: res.instanceId, item: res.data },
      { action, instanceId: res.instanceId, targetId: attentionId, permissionTier: 'read' },
    );
  }

  if (action === 'answer') {
    const instSel = reqString(args, 'instance');
    const attentionId = optString(args, 'attentionId') ?? optString(args, 'questionId');
    if (!attentionId) throw new NfLiveError('VALIDATION_ERROR', 400, 'attentionId 或 questionId 不能为空');
    const answers = args.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      throw new NfLiveError('VALIDATION_ERROR', 400, 'answers 必须是对象映射');
    }
    const answerMap = answers as Record<string, unknown>;
    const sessionId = optString(args, 'sessionId');

    // Fetch real question schema first to prevent silent fallback to option 0.
    const detailPath = sessionId && !attentionId.startsWith('permission:')
      ? `/api/narrators/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(attentionId)}`
      : `/api/narrators/human-attention/${encodeURIComponent(attentionId)}`;
    const detailRes = await authorizedRequest<unknown>(ctx, instSel, 'read', 'GET', detailPath).catch(() => null);
    if (detailRes?.data) {
      validateAnswersAgainstDetail(detailRes.data, answerMap);
    }

    if (attentionId.startsWith('permission:')) {
      const requestId = attentionId.slice('permission:'.length);
      const res = await authorizedRequest<unknown>(
        ctx, instSel, 'session_write', 'POST',
        `/api/narrators/permissions/${encodeURIComponent(requestId)}/approve`,
        { body: { answers: answerMap } },
      );
      return jsonOutcome(
        { ok: true, mode: 'permission_answer', instance: res.alias, instanceId: res.instanceId, requestId, result: res.data },
        { action, instanceId: res.instanceId, targetId: requestId, permissionTier: 'session_write' },
      );
    }

    if (!sessionId) throw new NfLiveError('VALIDATION_ERROR', 400, '回答普通提问时 sessionId 必填');
    const res = await authorizedRequest<unknown>(
      ctx, instSel, 'session_write', 'POST',
      `/api/narrators/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(attentionId)}/answer`,
      { body: { answers: answerMap } },
    );
    return jsonOutcome(
      { ok: true, mode: 'question_answer', instance: res.alias, instanceId: res.instanceId, sessionId, questionId: attentionId, result: res.data },
      { action, instanceId: res.instanceId, targetId: attentionId, permissionTier: 'session_write' },
    );
  }

  if (action === 'approve' || action === 'deny') {
    const instSel = reqString(args, 'instance');
    const rawId = optString(args, 'requestId') ?? optString(args, 'attentionId');
    if (!rawId) throw new NfLiveError('VALIDATION_ERROR', 400, 'requestId 不能为空');
    const requestId = rawId.startsWith('permission:') ? rawId.slice('permission:'.length) : rawId;
    const body: Record<string, unknown> = {};
    if (action === 'approve' && args.answers && typeof args.answers === 'object') body.answers = args.answers;
    const reason = optString(args, 'reason');
    if (action === 'deny' && reason) body.reason = reason;
    const res = await authorizedRequest<unknown>(
      ctx, instSel, 'session_write', 'POST',
      `/api/narrators/permissions/${encodeURIComponent(requestId)}/${action}`,
      Object.keys(body).length ? { body } : {},
    );
    return jsonOutcome(
      { ok: true, action, instance: res.alias, instanceId: res.instanceId, requestId, result: res.data },
      { action, instanceId: res.instanceId, targetId: requestId, permissionTier: 'session_write' },
    );
  }

  if (action === 'dismiss' || action === 'ignore') {
    const instSel = reqString(args, 'instance');
    const sessionId = reqString(args, 'sessionId');
    const questionId = optString(args, 'questionId') ?? optString(args, 'attentionId');
    if (!questionId) throw new NfLiveError('VALIDATION_ERROR', 400, 'questionId 不能为空');
    const res = await authorizedRequest<unknown>(
      ctx, instSel, 'session_write', 'POST',
      `/api/narrators/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}/${action}`,
    );
    return jsonOutcome(
      { ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, questionId, result: res.data },
      { action, instanceId: res.instanceId, targetId: questionId, permissionTier: 'session_write' },
    );
  }

  throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_attention action: ${action}`);
}
