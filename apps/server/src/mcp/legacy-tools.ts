import { NfLiveError, nfProbeHealth } from '../nf-live-client';
import {
  authorizedRequest,
  clampInt,
  jsonOutcome,
  optString,
  reqString,
  summarizeMessageList,
  summarizePretextDocument,
  unwrapArray,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolOutcome,
} from './types';

export const LEGACY_NF_TOOLS: McpToolDefinition[] = [
  {
    name: 'nf_list_instances',
    description: '列出所有已接入的 NarraFork（NF）实例、在线状态、Hub 同步会话数、以及是否已绑定实时访问凭据与权限状态。',
    inputSchema: {
      type: 'object',
      properties: {
        probeLive: { type: 'boolean', description: '是否同时实时探测各台 NF 的存活状态（默认 true）' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'nf_list_projects',
    description: '列出指定 NF 实例下的项目（Project）列表，可用于定位项目 ID 与工作目录。',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: 'NF 实例标识：别名、ID 或子域名（如 nf1、smpc、max）' },
        status: { type: 'string', description: '可选过滤状态，如 active 或 archived' },
      },
      required: ['instance'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'nf_list_sessions',
    description: '查询 NF 会话列表。支持跨全部实例按关键词/状态聚合搜索（默认走 Hub 同步摘要，未绑定实时凭据也可用），也可指定某台实例开启 live=true 拉取该 NF 实时列表。',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '可选：限定单台 NF 实例；留空则聚合查询全部实例' },
        status: { type: 'string', description: '可选状态过滤：working / waiting / idle / archived' },
        query: { type: 'string', description: '可选标题关键词搜索' },
        projectId: { type: 'string', description: '可选项目 ID 过滤' },
        includeArchived: { type: 'boolean', description: '是否包含已归档会话（默认 false）' },
        live: { type: 'boolean', description: '指定 instance 时是否直连该 NF 拉取实时列表（默认 false）' },
        sortBy: { type: 'string', description: '可选：live=true 时透传排序字段' },
        sortOrder: { type: 'string', enum: ['asc', 'desc'], description: '可选：live=true 时透传排序方向' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数上限（默认 25，最大 100）' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'nf_get_session',
    description: '查看指定 NF 实例中某个会话的实时状态、工作目录、待回答问题/权限请求，以及真实的对话消息内容与工具执行摘要；支持 beforeSeq 向前翻页或 searchQuery 全文搜索。',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: 'NF 实例标识' },
        sessionId: { type: 'string', description: '会话（narrator）ID' },
        messageLimit: { type: 'integer', minimum: 1, maximum: 50, description: '返回最近多少条消息（默认 20，最大 50）' },
        beforeSeq: { type: 'integer', minimum: 1, description: '可选：向前翻页游标，传入上次返回的 minSeq' },
        searchQuery: { type: 'string', description: '可选：在该会话的全部历史消息中按关键词搜索' },
        includeSystem: { type: 'boolean', description: '是否包含内部系统注入消息（role=sys，默认 false）' },
        includeToolDetails: { type: 'boolean', description: '是否包含工具调用的详细入参与报错信息（默认 false）' },
      },
      required: ['instance', 'sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'nf_create_session',
    description: '在指定 NF 实例下新建一个会话任务，并可选立即发送首条指令；支持可选 reasoningEffort、permissionMode 与 idempotencyKey。',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '目标 NF 实例标识' },
        title: { type: 'string', description: '可选：新建会话的标题' },
        projectId: { type: 'string', description: '可选：所属项目 ID' },
        cwd: { type: 'string', description: '可选：工作目录路径' },
        model: { type: 'string', description: '可选：初始模型 ID' },
        reasoningEffort: { type: 'string', description: '可选：创建后设置思考强度' },
        permissionMode: { type: 'string', description: '可选：权限模式' },
        initialMessage: { type: 'string', description: '可选：创建后立刻下发的首条任务指令' },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, description: '可选：5 分钟幂等键，防止网络重试重复建会话' },
      },
      required: ['instance'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'nf_send_message',
    description: '向指定 NF 实例的已有会话发送消息/新指令；如果传入 questionId 与 answers，则直接回答该会话等待中的提问。支持可选 idempotencyKey。',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '目标 NF 实例标识' },
        sessionId: { type: 'string', description: '目标会话（narrator）ID' },
        message: { type: 'string', description: '要发送的指令或回复正文（普通发消息时必填）' },
        queueMode: { type: 'string', enum: ['turn', 'tool', 'interrupt'], description: '可选排队模式：turn（本轮后）、tool（当前工具后）、interrupt（插队打断）' },
        questionId: { type: 'string', description: '可选：若回复待回答异步提问，填对应 questionId' },
        answers: { type: 'object', description: '可选：配合 questionId 使用的回答键值映射' },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, description: '可选：5 分钟幂等键，防止重试重复发送' },
      },
      required: ['instance', 'sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'nf_interrupt_session',
    description: '中断指定 NF 实例中正在运行的会话任务。',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '目标 NF 实例标识' },
        sessionId: { type: 'string', description: '要中断的会话（narrator）ID' },
        waitForIdle: { type: 'boolean', description: '是否等待会话进入空闲再返回（默认 false）' },
      },
      required: ['instance', 'sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

function instanceKeyOf(origin: string, fallbackId: string): string {
  try {
    return new URL(origin).hostname.toLowerCase().split('.')[0] || fallbackId;
  } catch {
    return fallbackId;
  }
}

export async function handleLegacyTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  const manageUrl = `${ctx.live.config.publicUrl.origin}/#connections`;

  if (toolName === 'nf_list_instances') {
    const probeLive = args.probeLive !== false;
    const settings = ctx.live.getMcpSettings();
    const list = ctx.live.listInstancesWithTargets();
    const now = ctx.live.clock();
    const items = await Promise.all(list.map(async entry => {
      const pub = entry.credential ? ctx.live.getPublicCredential(entry.id, now) : null;
      const reachable = probeLive
        ? await nfProbeHealth(entry.target, { requestFn: ctx.live.requestFn, allowLoopback: ctx.live.allowLoopback })
        : null;
      const hours = pub?.hoursUntilHardExpiry ?? null;
      return {
        key: instanceKeyOf(entry.browserOrigin, entry.id),
        instanceId: entry.id,
        alias: entry.alias,
        group: entry.groupName || null,
        publicUrl: entry.browserBaseUrl,
        summaryAuthState: entry.authState,
        hubSessionCount: entry.sessionCount,
        hubLastSuccessAt: entry.lastSuccessAt,
        credentialBound: Boolean(pub),
        credentialStatus: pub?.status ?? 'unbound',
        boundUser: pub?.username ?? null,
        userRole: pub?.userRole ?? null,
        expiryBasis: pub?.expiryBasis ?? null,
        hoursUntilHardExpiry: hours,
        daysUntilHardExpiry: hours !== null ? Math.round((hours / 24) * 10) / 10 : null,
        lastCredentialCheckAt: pub?.lastCheckAt ?? null,
        lastCredentialErrorCode: pub?.lastErrorCode ?? null,
        mcpAccessMode: pub?.mcpAccessMode ?? 'disabled',
        permissions: pub
          ? {
            sessionWrite: settings.writeEnabled && pub.mcpAccessMode === 'readwrite',
            gitWrite: settings.gitWriteEnabled && pub.mcpAccessMode === 'readwrite' && pub.allowGitWrite,
            fileWrite: settings.fileWriteEnabled && pub.mcpAccessMode === 'readwrite' && pub.allowFileWrite,
            fileDelete: settings.fileDeleteEnabled && pub.mcpAccessMode === 'readwrite' && pub.allowFileDelete,
            browser: settings.browserEnabled && pub.mcpAccessMode === 'readwrite' && pub.allowBrowser,
          }
          : null,
        nfVersion: pub?.nfVersion ?? entry.nfVersion ?? null,
        reachable,
      };
    }));
    return jsonOutcome({
      writeEnabled: settings.writeEnabled,
      gitWriteEnabled: settings.gitWriteEnabled,
      fileWriteEnabled: settings.fileWriteEnabled,
      fileDeleteEnabled: settings.fileDeleteEnabled,
      browserEnabled: settings.browserEnabled,
      manageUrl,
      count: items.length,
      instances: items,
    }, { permissionTier: 'read' });
  }

  if (toolName === 'nf_list_projects') {
    const selector = reqString(args, 'instance');
    const status = optString(args, 'status');
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const res = await authorizedRequest<unknown>(ctx, selector, 'read', 'GET', `/api/projects${qs}`);
    const list = unwrapArray(res.data, ['projects', 'items']);
    const projects = list.slice(0, 100).map(item => {
      const p = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        id: p.id,
        name: p.name,
        status: p.status,
        gitPath: p.gitPath ?? p.git_path ?? null,
        updatedAt: p.updatedAt ?? p.updated_at ?? null,
      };
    });
    return jsonOutcome(
      { instance: res.alias, instanceId: res.instanceId, count: projects.length, projects },
      { instanceId: res.instanceId, permissionTier: 'read' },
    );
  }

  if (toolName === 'nf_list_sessions') {
    const selector = optString(args, 'instance');
    const status = optString(args, 'status');
    const query = optString(args, 'query');
    const projectId = optString(args, 'projectId');
    const includeArchived = args.includeArchived === true;
    const limit = clampInt(args.limit, 25, 1, 100);
    const live = args.live === true;

    if (live && selector) {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (status) qs.set('status', status);
      if (projectId) qs.set('projectId', projectId);
      const sortBy = optString(args, 'sortBy');
      const sortOrder = optString(args, 'sortOrder');
      if (sortBy) qs.set('sortBy', sortBy);
      if (sortOrder === 'asc' || sortOrder === 'desc') qs.set('sortOrder', sortOrder);

      const res = await authorizedRequest<unknown>(ctx, selector, 'read', 'GET', `/api/narrators?${qs.toString()}`);
      const arr = unwrapArray(res.data, ['items', 'narrators']);
      let mapped = arr.map(item => {
        const n = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return {
          instanceId: res.instanceId,
          instanceAlias: res.alias,
          id: String(n.id ?? ''),
          title: String(n.title ?? '(无标题)'),
          status: String(n.status ?? 'unknown'),
          projectId: (n.projectId ?? n.project_id ?? null) as string | null,
          cwd: (n.cwd ?? null) as string | null,
          updatedAt: n.updatedAt ?? n.updated_at ?? null,
        };
      });
      if (query) {
        const q = query.toLowerCase();
        mapped = mapped.filter(m => m.title.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
      }
      return jsonOutcome(
        { source: 'live', instance: res.alias, instanceId: res.instanceId, count: mapped.length, sessions: mapped.slice(0, limit) },
        { instanceId: res.instanceId, permissionTier: 'read' },
      );
    }

    // Default fast summary mode: works even when an instance has NO live credential bound!
    const where: string[] = ["i.authState = 'active'"];
    const params: (string | number)[] = [];
    let resolvedInstanceId: string | null = null;
    if (selector) {
      const target = ctx.live.resolveInstanceSelector(selector);
      if (!target) {
        throw new NfLiveError('NOT_FOUND', 404, `未找到 NF 实例 "${selector}"`);
      }
      resolvedInstanceId = target.id;
      where.push('s.instanceId = ?');
      params.push(target.id);
    }
    if (status) {
      where.push('s.status = ?');
      params.push(status);
    } else if (!includeArchived) {
      where.push("s.status <> 'archived'");
    }
    if (projectId) {
      where.push('s.projectId = ?');
      params.push(projectId);
    }
    if (query) {
      where.push('instr(s.searchTitle, ?) > 0');
      params.push(query.normalize('NFKC').toLowerCase());
    }
    params.push(limit);
    const rows = ctx.db.query<{
      instanceId: string; alias: string; browserOrigin: string;
      id: string; title: string; status: string;
      projectId: string | null; projectName: string | null;
      updatedAt: number; lastMessageAt: number | null; activityAt: number;
    }, (string | number)[]>(`
      SELECT s.instanceId, i.alias, i.browserOrigin, s.id, s.title, s.status, s.projectId, s.projectName, s.updatedAt, s.lastMessageAt, s.activityAt
      FROM session_summaries s
      JOIN instances i ON i.id = s.instanceId AND i.generation = s.generation
      WHERE ${where.join(' AND ')}
      ORDER BY s.activityAt DESC
      LIMIT ?
    `).all(...params);
    const sessions = rows.map(r => ({
      instanceKey: instanceKeyOf(r.browserOrigin, r.instanceId),
      instanceId: r.instanceId,
      instanceAlias: r.alias,
      id: r.id,
      title: r.title,
      status: r.status,
      projectId: r.projectId,
      projectName: r.projectName,
      updatedAt: r.updatedAt,
      lastMessageAt: r.lastMessageAt,
      activityAt: r.activityAt,
    }));
    return jsonOutcome(
      { source: 'hub_summaries', count: sessions.length, sessions },
      { instanceId: resolvedInstanceId, permissionTier: 'read' },
    );
  }

  if (toolName === 'nf_get_session') {
    const selector = reqString(args, 'instance');
    const sessionId = reqString(args, 'sessionId');
    const messageLimit = clampInt(args.messageLimit, 20, 1, 50);
    const beforeSeq = typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq) && args.beforeSeq > 0
      ? Math.floor(args.beforeSeq)
      : undefined;
    const searchQuery = optString(args, 'searchQuery');
    const includeSystem = args.includeSystem === true;
    const includeToolDetails = args.includeToolDetails === true;
    const encId = encodeURIComponent(sessionId);

    const detailRes = await authorizedRequest<Record<string, unknown>>(ctx, selector, 'read', 'GET', `/api/narrators/${encId}`);
    const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
    const [questionsRes, permissionsRes, pretextDoc, searchRes] = await Promise.all([
      ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/questions?status=pending&limit=10`, {
        token: auth.token, timeoutMs: 5000, expectedTier: 'read', allowLoopback: ctx.live.allowLoopback,
      }).catch(() => null),
      ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/permissions`, {
        token: auth.token, timeoutMs: 5000, expectedTier: 'read', allowLoopback: ctx.live.allowLoopback,
      }).catch(() => null),
      (() => {
        const qs = new URLSearchParams();
        const fetchLimit = includeSystem ? messageLimit : Math.min(50, Math.max(messageLimit + 10, messageLimit * 2));
        qs.set('limit', String(fetchLimit));
        if (beforeSeq !== undefined) qs.set('beforeSeq', String(beforeSeq));
        return ctx.live.requestFn<Record<string, unknown>>(auth.target, 'GET', `/api/narrators/${encId}/pretext-document?${qs.toString()}`, {
          token: auth.token, timeoutMs: 12_000, expectedTier: 'read', allowLoopback: ctx.live.allowLoopback,
        }).catch(() => null);
      })(),
      searchQuery
        ? ctx.live.requestFn<unknown>(auth.target, 'GET', `/api/narrators/${encId}/search?q=${encodeURIComponent(searchQuery)}&limit=20`, {
          token: auth.token, timeoutMs: 8000, expectedTier: 'read', allowLoopback: ctx.live.allowLoopback,
        }).catch(() => null)
        : Promise.resolve(null),
    ]);

    const pendingQuestions = unwrapArray(questionsRes, ['items', 'questions']);
    const pendingPermissions = unwrapArray(permissionsRes, ['items', 'permissions']);
    const detail = detailRes.data ?? {};
    const narratorObj = (detail.narrator && typeof detail.narrator === 'object' ? detail.narrator : detail) as Record<string, unknown>;
    let recentMessages: Array<{ seq?: number; id?: string; role: string; createdAt?: string | number; text: string; tools?: string[] }> = [];
    let pagination: { minSeq: number | null; maxSeq: number | null; hasPrev: boolean; hasNext: boolean } | null = null;
    if (pretextDoc && Array.isArray(pretextDoc.messages)) {
      recentMessages = summarizePretextDocument(pretextDoc, { limit: messageLimit, includeSystem, includeToolDetails });
      pagination = {
        minSeq: typeof pretextDoc.minSeq === 'number' ? pretextDoc.minSeq : null,
        maxSeq: typeof pretextDoc.maxSeq === 'number' ? pretextDoc.maxSeq : null,
        hasPrev: Boolean(pretextDoc.hasPrev),
        hasNext: Boolean(pretextDoc.hasNext),
      };
    } else {
      const rawMsgs = Array.isArray(detail.messages) ? detail.messages : (Array.isArray(narratorObj.messages) ? narratorObj.messages : []);
      recentMessages = summarizeMessageList(rawMsgs, messageLimit);
    }

    return jsonOutcome({
      instance: detailRes.alias,
      instanceId: detailRes.instanceId,
      sessionUrl: `${detailRes.target.publicUrl}/narrators/${encId}`,
      id: narratorObj.id ?? sessionId,
      title: narratorObj.title ?? null,
      status: narratorObj.status ?? null,
      substatus: narratorObj.substatus ?? null,
      projectId: narratorObj.contextProjectId ?? narratorObj.projectId ?? narratorObj.project_id ?? null,
      cwd: narratorObj.cwd ?? null,
      model: narratorObj.model ?? null,
      totalMessageCount: typeof narratorObj.messageCount === 'number' ? narratorObj.messageCount : recentMessages.length,
      updatedAt: narratorObj.updatedAt ?? narratorObj.updated_at ?? null,
      pendingQuestions,
      pendingPermissions,
      pagination,
      ...(searchQuery ? { searchQuery, searchResults: searchRes } : {}),
      recentMessages,
    }, { instanceId: detailRes.instanceId, targetId: sessionId, permissionTier: 'read' });
  }

  if (toolName === 'nf_create_session') {
    const selector = reqString(args, 'instance');
    const auth = ctx.live.requireAuthorizedInstance(selector, 'session_write');
    const body: Record<string, unknown> = {};
    const title = optString(args, 'title');
    const projectId = optString(args, 'projectId');
    const cwd = optString(args, 'cwd');
    const model = optString(args, 'model');
    const permissionMode = optString(args, 'permissionMode');
    const reasoningEffort = optString(args, 'reasoningEffort');
    const initialMessage = optString(args, 'initialMessage');
    if (title) body.title = title;
    if (projectId) body.projectId = projectId;
    if (cwd) body.cwd = cwd;
    if (model) body.model = model;
    if (permissionMode) body.permissionMode = permissionMode;

    const { value, deduplicated } = await ctx.idempotency.run(
      {
        tool: 'nf_create_session',
        instanceId: auth.instanceId,
        explicitKey: optString(args, 'idempotencyKey'),
        payload: { ...body, reasoningEffort: reasoningEffort ?? null, initialMessage: initialMessage ?? null },
      },
      async () => {
        const created = await ctx.live.requestFn<Record<string, unknown>>(auth.target, 'POST', '/api/narrators', {
          token: auth.token, body, expectedTier: 'session_write', allowLoopback: ctx.live.allowLoopback,
        }).catch(err => {
          if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
          throw err;
        });
        const narratorObj = (created.narrator && typeof created.narrator === 'object' ? created.narrator : created) as Record<string, unknown>;
        const sessionId = String(narratorObj.id ?? created.id ?? '');
        let reasoningApplied = false;
        if (sessionId && reasoningEffort) {
          await ctx.live.requestFn(auth.target, 'PATCH', `/api/narrators/${encodeURIComponent(sessionId)}/reasoning-effort`, {
            token: auth.token,
            body: { reasoningEffort, effort: reasoningEffort },
            expectedTier: 'session_write',
            allowLoopback: ctx.live.allowLoopback,
          });
          reasoningApplied = true;
        }
        let initialMessageSent = false;
        if (sessionId && initialMessage) {
          await ctx.live.requestFn(auth.target, 'POST', `/api/narrators/${encodeURIComponent(sessionId)}/messages`, {
            token: auth.token,
            body: { message: initialMessage },
            expectedTier: 'session_write',
            allowLoopback: ctx.live.allowLoopback,
          });
          initialMessageSent = true;
        }
        return {
          ok: true,
          instance: auth.alias,
          instanceId: auth.instanceId,
          sessionId,
          sessionUrl: sessionId ? `${auth.target.publicUrl}/narrators/${encodeURIComponent(sessionId)}` : auth.target.publicUrl,
          title: narratorObj.title ?? title ?? null,
          reasoningApplied,
          initialMessageSent,
        };
      },
    );
    return jsonOutcome(
      { ...value, ...(deduplicated ? { deduplicated: true } : {}) },
      { instanceId: auth.instanceId, targetId: String(value.sessionId ?? '') || null, permissionTier: 'session_write' },
    );
  }

  if (toolName === 'nf_send_message') {
    const selector = reqString(args, 'instance');
    const sessionId = reqString(args, 'sessionId');
    const auth = ctx.live.requireAuthorizedInstance(selector, 'session_write');
    const encId = encodeURIComponent(sessionId);
    const questionId = optString(args, 'questionId');

    if (questionId) {
      const answers = args.answers && typeof args.answers === 'object' ? args.answers : {};
      const { value, deduplicated } = await ctx.idempotency.run(
        {
          tool: 'nf_send_message',
          instanceId: auth.instanceId,
          explicitKey: optString(args, 'idempotencyKey'),
          payload: { sessionId, questionId, answers },
        },
        async () => {
          const result = await ctx.live.requestFn<unknown>(auth.target, 'POST', `/api/narrators/${encId}/questions/${encodeURIComponent(questionId)}/answer`, {
            token: auth.token, body: { answers }, expectedTier: 'session_write', allowLoopback: ctx.live.allowLoopback,
          }).catch(err => {
            if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
            throw err;
          });
          return {
            ok: true,
            mode: 'answer_question',
            instance: auth.alias,
            instanceId: auth.instanceId,
            sessionId,
            questionId,
            result,
          };
        },
      );
      return jsonOutcome(
        { ...value, ...(deduplicated ? { deduplicated: true } : {}) },
        { instanceId: auth.instanceId, targetId: sessionId, permissionTier: 'session_write' },
      );
    }

    const message = reqString(args, 'message');
    const queueMode = optString(args, 'queueMode');
    const payload: Record<string, unknown> = { message };
    if (queueMode === 'turn' || queueMode === 'tool' || queueMode === 'interrupt') {
      payload.queueMode = queueMode;
      if (queueMode === 'interrupt') { payload.priority = true; payload.interrupt = true; }
      else if (queueMode === 'tool') { payload.priority = true; }
    }
    const { value, deduplicated } = await ctx.idempotency.run(
      {
        tool: 'nf_send_message',
        instanceId: auth.instanceId,
        explicitKey: optString(args, 'idempotencyKey'),
        payload: { sessionId, ...payload },
      },
      async () => {
        const result = await ctx.live.requestFn<unknown>(auth.target, 'POST', `/api/narrators/${encId}/messages`, {
          token: auth.token, body: payload, expectedTier: 'session_write', allowLoopback: ctx.live.allowLoopback,
        }).catch(err => {
          if (err instanceof NfLiveError) ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
          throw err;
        });
        return {
          ok: true,
          mode: 'send_message',
          instance: auth.alias,
          instanceId: auth.instanceId,
          sessionId,
          sessionUrl: `${auth.target.publicUrl}/narrators/${encId}`,
          result,
        };
      },
    );
    return jsonOutcome(
      { ...value, ...(deduplicated ? { deduplicated: true } : {}) },
      { instanceId: auth.instanceId, targetId: sessionId, permissionTier: 'session_write' },
    );
  }

  if (toolName === 'nf_interrupt_session') {
    const selector = reqString(args, 'instance');
    const sessionId = reqString(args, 'sessionId');
    const waitForIdle = args.waitForIdle === true;
    const encId = encodeURIComponent(sessionId);
    const res = await authorizedRequest<unknown>(
      ctx,
      selector,
      'session_write',
      'POST',
      `/api/narrators/${encId}/interrupt${waitForIdle ? '?waitForIdle=1' : ''}`,
    );
    return jsonOutcome(
      { ok: true, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data },
      { instanceId: res.instanceId, targetId: sessionId, permissionTier: 'session_write' },
    );
  }

  return null;
}
