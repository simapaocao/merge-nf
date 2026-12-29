import { randomUUID } from 'node:crypto';
import { NfLiveError, type NfBinaryResponse } from '../nf-live-client';
import {
  fileRecoveryAad,
  sealSecret,
  sha256Hex,
  signConfirmToken,
  unsealSecret,
  verifyConfirmToken,
} from '../seal';
import {
  inspectAncestorsAndEntry,
  isDirectoryEmpty,
  resolveAndContainPath,
  validateReadOnlyPathWithRoot,
  validateSimpleEntryName,
} from './path-guard';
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

const MAX_WRITE_BYTES = 1024 * 1024; // Aligns with NarraFork fs.ts MAX_WRITE_BYTES
const RECOVERY_TTL_MS = 7 * 24 * 3600 * 1000; // 7 days
const RECOVERY_MAX_ITEMS_PER_INSTANCE = 50;
const RECOVERY_MAX_BYTES_PER_INSTANCE = 32 * 1024 * 1024;
const CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

const GIT_READ_ACTIONS = new Map<string, string>([
  ['workspace', 'workspace'],
  ['status', 'status'],
  ['line_stats', 'line-stats'],
  ['modifications', 'modifications'],
  ['diff', 'diff'],
  ['stash_list', 'stash/list'], // Corrected real NarraFork route!
  ['log', 'log'],
  ['branches', 'branches'],
]);
const GIT_WRITE_ACTIONS = new Map<string, string>([
  ['stage', 'stage'],
  ['unstage', 'unstage'],
  ['discard', 'discard'],
  ['commit', 'commit'],
  ['stash', 'stash'],
  ['fetch', 'fetch'],
  ['checkout', 'checkout'],
  ['push', 'push'],
  ['reset', 'reset'],
  ['ai_commit_message', 'ai-commit-message'],
]);
const GIT_DESTRUCTIVE_ACTIONS = new Set(['discard', 'reset', 'push']);

export const NF_GIT_TOOL: McpToolDefinition = {
  name: 'nf_git',
  description: '会话工作区 Git 操作。只读动作默认可用（已修正 stash/list 真实路由）；写动作受独立 git_write 权限管控（默认关闭）；discard/reset/push 另须 confirmDestructive: true。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'workspace', 'status', 'line_stats', 'modifications', 'diff', 'stash_list', 'log', 'branches', 'commits', 'commits_diff',
          'stage', 'unstage', 'discard', 'commit', 'stash', 'fetch', 'checkout', 'push', 'reset', 'ai_commit_message',
        ],
      },
      instance: { type: 'string' },
      sessionId: { type: 'string' },
      sha: { type: 'string', description: 'commits / commits_diff 用' },
      body: { type: 'object' },
      query: { type: 'object' },
      confirmDestructive: { type: 'boolean', description: 'discard / reset / push 须显式 true' },
    },
    required: ['action', 'instance', 'sessionId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

export const NF_FILES_TOOL: McpToolDefinition = {
  name: 'nf_files',
  description: '远端 NF 工作区文件与附件操作（严禁操作 ECS 本地盘）。读默认可用；write/edit/mkdir/rename/attachment_upload/restore_deleted 受独立 file_write 权限管控；delete 受完全独立的 file_delete 权限管控（默认 dryRun: true 返回 confirmToken，正式删除做 TOCTOU 校验 + 1 MiB 内文本 7 天加密快照恢复，拒绝越界/.git/敏感文件/符号链接/非空目录；NF < 0.9.16 明确报 UNSUPPORTED_NF_VERSION 且绝不回退 Shell）。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'browse', 'preview', 'edit_source', 'project_dir', 'download_ticket', 'attachment_read', 'recovery_list',
          'write', 'edit', 'mkdir', 'rename', 'attachment_upload', 'attachment_discard', 'restore_deleted',
          'delete',
        ],
      },
      instance: { type: 'string' },
      sessionId: { type: 'string', description: 'narratorId；写/删/改名/附件/恢复必填，用于锁定真实 cwd' },
      path: { type: 'string', description: '相对 cwd 或位于 cwd 内的绝对路径' },
      name: { type: 'string', description: 'mkdir 新目录名或 rename 新名称' },
      content: { type: 'string', description: 'write 文件正文，或 attachment_upload 文本内容' },
      base64Content: { type: 'string', description: 'attachment_upload 二进制 base64 内容' },
      filename: { type: 'string', description: 'attachment_upload 文件名' },
      mediaType: { type: 'string', description: 'attachment_upload MIME 类型' },
      uploadId: { type: 'string' },
      imageId: { type: 'string' },
      encoding: { type: 'string', description: '默认 utf-8' },
      overwrite: { type: 'boolean', description: 'write/restore_deleted 允许覆写已存在文件时传 true' },
      oldString: { type: 'string', description: 'edit 精确匹配原文（须唯一出现）' },
      newString: { type: 'string', description: 'edit 替换新文本' },
      showHidden: { type: 'boolean' },
      recursive: { type: 'boolean' },
      dryRun: { type: 'boolean', description: 'delete 默认 true，只返回预览与 confirmToken' },
      confirmToken: { type: 'string', description: 'delete dryRun=false 携带的 5 分钟签名确认令牌' },
      expectedSha256: { type: 'string', description: '可选：与 confirmDelete: true 配合代替 confirmToken' },
      confirmDelete: { type: 'boolean' },
      confirmUnrecoverable: { type: 'boolean', description: '删除 >1 MiB 或二进制不可恢复文件时须显式 true' },
      allowEmptyDir: { type: 'boolean', description: '仅允许删除经确认为空的目录（绝不递归删）' },
      reason: { type: 'string', description: '删除原因（写入审计日志）' },
      recoveryId: { type: 'string', description: 'restore_deleted 必填' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    required: ['action', 'instance'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

async function fetchNarratorCwd(ctx: McpToolContext, selector: string, sessionId: string): Promise<{ cwd: string; instanceId: string; alias: string; allowedRootPrefixes: string[] }> {
  const res = await authorizedRequest<Record<string, unknown>>(ctx, selector, 'read', 'GET', `/api/narrators/${encodeURIComponent(sessionId)}`);
  const n = (res.data?.narrator && typeof res.data.narrator === 'object' ? res.data.narrator : res.data) as Record<string, unknown>;
  const cwd = typeof n?.cwd === 'string' ? n.cwd.trim() : '';
  if (!cwd) throw new NfLiveError('PATH_REFUSED', 403, `会话 ${sessionId} 没有工作区目录 cwd`);
  return { cwd, instanceId: res.instanceId, alias: res.alias, allowedRootPrefixes: res.allowedRootPrefixes };
}

function pruneRecoveryStore(ctx: McpToolContext, instanceId: string, now: number): void {
  ctx.db.query('DELETE FROM mcp_file_recovery WHERE expiresAt <= ?').run(now);
  const rows = ctx.db.query<{ recoveryId: string; sizeBytes: number }, [string]>(
    'SELECT recoveryId, sizeBytes FROM mcp_file_recovery WHERE instanceId=? ORDER BY deletedAt DESC',
  ).all(instanceId);
  let totalBytes = 0;
  const toDelete: string[] = [];
  rows.forEach((r, idx) => {
    totalBytes += r.sizeBytes;
    if (idx >= RECOVERY_MAX_ITEMS_PER_INSTANCE || totalBytes > RECOVERY_MAX_BYTES_PER_INSTANCE) {
      toDelete.push(r.recoveryId);
    }
  });
  const del = ctx.db.query('DELETE FROM mcp_file_recovery WHERE recoveryId=?');
  for (const id of toDelete) del.run(id);
}

function qsOf(obj: unknown): string {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v !== undefined && v !== null && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
      qs.set(k, String(v));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

function parseGitTracking(statusRaw: unknown, relPosix: string): { gitTracked: boolean; gitStatus: string } {
  if (!statusRaw || typeof statusRaw !== 'object') return { gitTracked: false, gitStatus: 'unknown' };
  const s = statusRaw as Record<string, unknown>;
  const arrays = ['files', 'staged', 'unstaged', 'modified', 'untracked', 'entries'];
  for (const k of arrays) {
    const arr = s[k];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const p = typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? String((item as Record<string, unknown>).path ?? (item as Record<string, unknown>).file ?? '')
          : '';
      if (p && p.replace(/\\/g, '/') === relPosix) {
        return { gitTracked: k !== 'untracked', gitStatus: k };
      }
    }
  }
  return { gitTracked: true, gitStatus: 'clean_or_not_listed' };
}

export async function handleGitFilesTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome | null> {
  if (toolName === 'nf_git') {
    const action = reqString(args, 'action');
    const selector = reqString(args, 'instance');
    const sessionId = reqString(args, 'sessionId');
    const encId = encodeURIComponent(sessionId);

    if (action === 'commits' || action === 'commits_diff') {
      const sha = reqString(args, 'sha');
      const suffix = action === 'commits_diff' ? '/diff' : '';
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/git/commits/${encodeURIComponent(sha)}${suffix}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, sha, data: res.data }, { action, instanceId: res.instanceId, targetId: sha, permissionTier: 'read' });
    }
    const readSub = GIT_READ_ACTIONS.get(action);
    if (readSub) {
      const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encId}/git/${readSub}${qsOf(args.query)}`);
      return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, action, data: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
    }
    const writeSub = GIT_WRITE_ACTIONS.get(action);
    if (writeSub) {
      if (GIT_DESTRUCTIVE_ACTIONS.has(action) && args.confirmDestructive !== true) {
        throw new NfLiveError('POLICY_BLOCKED', 403, `高影响 Git 操作 "${action}" 须显式传 confirmDestructive: true`);
      }
      const body = args.body && typeof args.body === 'object' ? args.body : undefined;
      const res = await authorizedRequest(ctx, selector, 'git_write', 'POST', `/api/narrators/${encId}/git/${writeSub}`, body ? { body } : {});
      return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, result: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'git_write' });
    }
    throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_git action: ${action}`);
  }

  if (toolName !== 'nf_files') return null;
  const action = reqString(args, 'action');
  const selector = reqString(args, 'instance');

  // --- Read operations ---
  if (action === 'recovery_list') {
    const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
    pruneRecoveryStore(ctx, auth.instanceId, ctx.live.clock());
    const limit = clampInt(args.limit, 25, 1, 50);
    const rows = ctx.db.query<{
      recoveryId: string; narratorId: string; canonicalPath: string; encoding: string;
      sha256: string; sizeBytes: number; gitTracked: number; gitHeadSha: string | null;
      deletedAt: number; expiresAt: number; restoredAt: number | null; actor: string;
    }, [string, number]>(
      'SELECT recoveryId, narratorId, canonicalPath, encoding, sha256, sizeBytes, gitTracked, gitHeadSha, deletedAt, expiresAt, restoredAt, actor FROM mcp_file_recovery WHERE instanceId=? ORDER BY deletedAt DESC LIMIT ?',
    ).all(auth.instanceId, limit);
    return jsonOutcome({
      instance: auth.alias,
      instanceId: auth.instanceId,
      count: rows.length,
      items: rows.map(r => ({ ...r, gitTracked: r.gitTracked === 1 })),
    }, { action, instanceId: auth.instanceId, permissionTier: 'read' });
  }

  if (action === 'browse') {
    const targetPath = reqString(args, 'path');
    const sessionId = optString(args, 'sessionId');
    let queryPath: string;
    if (sessionId) {
      const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
      const checked = resolveAndContainPath(cwd, targetPath, allowedRootPrefixes, { allowRoot: true });
      await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: false, rejectSymlinkTarget: true });
      queryPath = checked.canonicalPath;
    } else {
      const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
      const { rootPrefix, validated } = validateReadOnlyPathWithRoot(targetPath, auth.allowedRootPrefixes);
      if (validated.relPosix) {
        await inspectAncestorsAndEntry(ctx, selector, rootPrefix, validated, { requireTargetExists: false, rejectSymlinkTarget: true });
      }
      queryPath = validated.canonicalPath;
    }
    const qs = new URLSearchParams({ path: queryPath });
    if (args.showHidden === true) qs.set('showHidden', '1');
    if (args.recursive === true) qs.set('includeFiles', '1');
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/fs/browse?${qs.toString()}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, path: queryPath, data: res.data }, { action, instanceId: res.instanceId, targetId: queryPath, permissionTier: 'read' });
  }

  if (action === 'preview' || action === 'edit_source') {
    const targetPath = reqString(args, 'path');
    const sessionId = optString(args, 'sessionId');
    let queryPath: string;
    if (sessionId) {
      const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
      const checked = resolveAndContainPath(cwd, targetPath, allowedRootPrefixes);
      await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: false, rejectSymlinkTarget: true });
      queryPath = checked.canonicalPath;
    } else {
      const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
      const { rootPrefix, validated } = validateReadOnlyPathWithRoot(targetPath, auth.allowedRootPrefixes);
      await inspectAncestorsAndEntry(ctx, selector, rootPrefix, validated, { requireTargetExists: false, rejectSymlinkTarget: true });
      queryPath = validated.canonicalPath;
    }
    const endpoint = action === 'edit_source' ? '/api/fs/edit-source' : '/api/fs/preview';
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `${endpoint}?path=${encodeURIComponent(queryPath)}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, path: queryPath, data: res.data }, { action, instanceId: res.instanceId, targetId: queryPath, permissionTier: 'read' });
  }

  if (action === 'project_dir') {
    const sessionId = reqString(args, 'sessionId');
    const res = await authorizedRequest(ctx, selector, 'read', 'GET', `/api/fs/project-dir?narratorId=${encodeURIComponent(sessionId)}`);
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, sessionId, data: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'read' });
  }

  if (action === 'download_ticket') {
    const targetPath = reqString(args, 'path');
    const sessionId = optString(args, 'sessionId');
    let queryPath: string;
    if (sessionId) {
      const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
      const checked = resolveAndContainPath(cwd, targetPath, allowedRootPrefixes);
      await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: false, rejectSymlinkTarget: true });
      queryPath = checked.canonicalPath;
    } else {
      const auth = ctx.live.requireAuthorizedInstance(selector, 'read');
      const { rootPrefix, validated } = validateReadOnlyPathWithRoot(targetPath, auth.allowedRootPrefixes);
      await inspectAncestorsAndEntry(ctx, selector, rootPrefix, validated, { requireTargetExists: false, rejectSymlinkTarget: true });
      queryPath = validated.canonicalPath;
    }
    const res = await authorizedRequest(ctx, selector, 'read', 'POST', '/api/fs/download-ticket', { body: { path: queryPath } });
    return jsonOutcome({ instance: res.alias, instanceId: res.instanceId, path: queryPath, ticket: res.data }, { action, instanceId: res.instanceId, targetId: queryPath, permissionTier: 'read' });
  }

  if (action === 'attachment_read') {
    const sessionId = reqString(args, 'sessionId');
    const imageId = reqString(args, 'imageId');
    const res = await authorizedRequest<NfBinaryResponse>(
      ctx, selector, 'read', 'GET',
      `/api/uploads/${encodeURIComponent(sessionId)}/${encodeURIComponent(imageId)}`,
      { responseMode: 'binary' },
    );
    const { contentType, data } = res.data;
    const isImg = /^image\/(png|jpeg|jpg|webp|gif)/i.test(contentType);
    if (isImg) {
      return {
        instanceId: res.instanceId,
        targetId: imageId,
        action,
        permissionTier: 'read',
        text: JSON.stringify({ ok: true, contentType, sizeBytes: data.length }),
        content: [
          { type: 'image', data: data.toString('base64'), mimeType: contentType.split(';')[0]!.trim() },
          { type: 'text', text: `附件 ${imageId} (${contentType}, ${data.length} bytes)` },
        ],
      };
    }
    return jsonOutcome(
      { ok: true, contentType, sizeBytes: data.length, base64Preview: data.subarray(0, 1024).toString('base64') },
      { action, instanceId: res.instanceId, targetId: imageId, permissionTier: 'read' },
    );
  }

  // --- Write operations (independent `file_write` permission, default OFF) ---
  if (action === 'attachment_upload') {
    const sessionId = reqString(args, 'sessionId');
    const filename = optString(args, 'filename') ?? 'upload.bin';
    const mediaType = optString(args, 'mediaType') ?? 'application/octet-stream';
    const b64 = optString(args, 'base64Content');
    const txt = typeof args.content === 'string' ? args.content : undefined;
    if (!b64 && txt === undefined) throw new NfLiveError('VALIDATION_ERROR', 400, '请提供 content 或 base64Content');
    const bytes = b64 ? Buffer.from(b64, 'base64') : Buffer.from(txt!, 'utf8');
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new NfLiveError('VALIDATION_ERROR', 413, '附件超过 4 MiB 上限');
    }
    const res = await authorizedRequest(
      ctx, selector, 'file_write', 'POST',
      `/api/narrator-attachments/${encodeURIComponent(sessionId)}`,
      {
        rawBody: bytes,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Attachment-Filename': encodeURIComponent(filename),
          'X-Attachment-Type': mediaType,
        },
      },
    );
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, attachment: res.data }, { action, instanceId: res.instanceId, targetId: sessionId, permissionTier: 'file_write' });
  }

  if (action === 'attachment_discard') {
    const sessionId = reqString(args, 'sessionId');
    const uploadId = reqString(args, 'uploadId');
    const res = await authorizedRequest(ctx, selector, 'file_write', 'DELETE', `/api/narrator-attachments/${encodeURIComponent(sessionId)}/${encodeURIComponent(uploadId)}`);
    return jsonOutcome({ ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, uploadId, result: res.data }, { action, instanceId: res.instanceId, targetId: uploadId, permissionTier: 'file_write' });
  }

  if (action === 'write') {
    ctx.live.requireAuthorizedInstance(selector, 'file_write');
    const sessionId = reqString(args, 'sessionId');
    const rawPath = reqString(args, 'path');
    const content = typeof args.content === 'string' ? args.content : (() => { throw new NfLiveError('VALIDATION_ERROR', 400, 'content 必须是字符串'); })();
    const encoding = optString(args, 'encoding') ?? 'utf-8';
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
      throw new NfLiveError('VALIDATION_ERROR', 413, '写入内容超过 1 MiB 上限');
    }
    const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
    const checked = resolveAndContainPath(cwd, rawPath, allowedRootPrefixes);
    await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: false });

    // Fetch current state remotely via /api/fs/edit-source (NEVER local readFile!).
    // Only NOT_FOUND proves absence; any 413/415/hash-unavailable error refuses blind overwrite.
    let baseHash: string | undefined;
    try {
      const existing = await authorizedRequest<{ hash?: string }>(ctx, selector, 'read', 'GET', `/api/fs/edit-source?path=${encodeURIComponent(checked.canonicalPath)}`);
      if (args.overwrite !== true) {
        throw new NfLiveError('CONFLICT', 409, `文件已存在: ${checked.canonicalPath}；如需覆写请显式传 overwrite: true`);
      }
      if (!existing.data?.hash) {
        throw new NfLiveError('CONFLICT', 409, `无法获取现有文件哈希，已拒绝盲目覆盖: ${checked.canonicalPath}`);
      }
      baseHash = existing.data.hash;
    } catch (err) {
      if (err instanceof NfLiveError && err.code === 'CONFLICT') throw err;
      if (!(err instanceof NfLiveError && err.code === 'NOT_FOUND')) throw err;
    }

    const res = await authorizedRequest(ctx, selector, 'file_write', 'POST', '/api/fs/write', {
      body: {
        path: checked.canonicalPath,
        narratorId: sessionId,
        content,
        encoding,
        ...(baseHash ? { baseHash } : {}),
        // Security invariant: NEVER pass confirmOutsideRoots: true!
      },
    });
    return jsonOutcome(
      { ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, path: checked.canonicalPath, result: res.data },
      { action, instanceId: res.instanceId, targetId: checked.canonicalPath, permissionTier: 'file_write' },
    );
  }

  if (action === 'edit') {
    ctx.live.requireAuthorizedInstance(selector, 'file_write');
    const sessionId = reqString(args, 'sessionId');
    const rawPath = reqString(args, 'path');
    const oldString = typeof args.oldString === 'string' && args.oldString.length > 0 ? args.oldString : (() => { throw new NfLiveError('VALIDATION_ERROR', 400, 'oldString 不能为空'); })();
    const newString = typeof args.newString === 'string' ? args.newString : (() => { throw new NfLiveError('VALIDATION_ERROR', 400, 'newString 必须是字符串'); })();
    const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
    const checked = resolveAndContainPath(cwd, rawPath, allowedRootPrefixes);
    await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: true });

    const cur = await authorizedRequest<{ content?: string; encoding?: string; hash?: string }>(
      ctx, selector, 'read', 'GET',
      `/api/fs/edit-source?path=${encodeURIComponent(checked.canonicalPath)}`,
    );
    const currentContent = typeof cur.data?.content === 'string' ? cur.data.content : (() => { throw new NfLiveError('INTERNAL', 502, '上游未返回可编辑文本'); })();
    const firstIdx = currentContent.indexOf(oldString);
    if (firstIdx === -1) throw new NfLiveError('VALIDATION_ERROR', 400, 'oldString 在文件中未找到');
    if (currentContent.indexOf(oldString, firstIdx + 1) !== -1) {
      throw new NfLiveError('VALIDATION_ERROR', 400, 'oldString 在文件中出现多次，请补充更多上下文确保唯一匹配');
    }
    const nextContent = currentContent.slice(0, firstIdx) + newString + currentContent.slice(firstIdx + oldString.length);
    if (Buffer.byteLength(nextContent, 'utf8') > MAX_WRITE_BYTES) {
      throw new NfLiveError('VALIDATION_ERROR', 413, '编辑后内容超过 1 MiB 上限');
    }
    const res = await authorizedRequest(ctx, selector, 'file_write', 'POST', '/api/fs/write', {
      body: {
        path: checked.canonicalPath,
        narratorId: sessionId,
        content: nextContent,
        encoding: cur.data.encoding ?? 'utf-8',
        baseHash: cur.data.hash,
      },
    });
    return jsonOutcome(
      { ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, path: checked.canonicalPath, result: res.data },
      { action, instanceId: res.instanceId, targetId: checked.canonicalPath, permissionTier: 'file_write' },
    );
  }

  if (action === 'mkdir') {
    ctx.live.requireAuthorizedInstance(selector, 'file_write');
    const sessionId = reqString(args, 'sessionId');
    const parentRaw = reqString(args, 'path');
    const name = validateSimpleEntryName(reqString(args, 'name'));
    const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
    const parentChecked = resolveAndContainPath(cwd, parentRaw, allowedRootPrefixes, { allowRoot: true });
    await inspectAncestorsAndEntry(ctx, selector, cwd, parentChecked, { requireTargetExists: true });
    // Validate resulting child path stays contained & non-secret.
    const childChecked = resolveAndContainPath(cwd, `${parentChecked.canonicalPath}/${name}`, allowedRootPrefixes);
    const res = await authorizedRequest(ctx, selector, 'file_write', 'POST', '/api/fs/mkdir', {
      body: { parent: parentChecked.canonicalPath, name },
    });
    return jsonOutcome(
      { ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, path: childChecked.canonicalPath, result: res.data },
      { action, instanceId: res.instanceId, targetId: childChecked.canonicalPath, permissionTier: 'file_write' },
    );
  }

  if (action === 'rename') {
    ctx.live.requireAuthorizedInstance(selector, 'file_write');
    const sessionId = reqString(args, 'sessionId');
    const rawPath = reqString(args, 'path');
    const newName = validateSimpleEntryName(reqString(args, 'name'));
    const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
    const checked = resolveAndContainPath(cwd, rawPath, allowedRootPrefixes);
    await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: true });
    resolveAndContainPath(cwd, `${checked.parentDir}/${newName}`, allowedRootPrefixes);
    try {
      const res = await authorizedRequest(ctx, selector, 'file_write', 'POST', '/api/fs/rename', {
        body: { path: checked.canonicalPath, narratorId: sessionId, name: newName },
      });
      ctx.live.updateCapabilities(res.instanceId, 'fs.rename', true);
      return jsonOutcome(
        { ok: true, action, instance: res.alias, instanceId: res.instanceId, sessionId, path: checked.canonicalPath, newName, result: res.data },
        { action, instanceId: res.instanceId, targetId: checked.canonicalPath, permissionTier: 'file_write' },
      );
    } catch (err) {
      if (err instanceof NfLiveError && err.code === 'NOT_FOUND') {
        const auth = ctx.live.requireAuthorizedInstance(selector, 'file_write');
        ctx.live.updateCapabilities(auth.instanceId, 'fs.rename', false);
        throw new NfLiveError('UNSUPPORTED_NF_VERSION', 501, '目标 NF 实例不支持 /api/fs/rename（需 NarraFork >= 0.9.16），已拒绝回退 Shell');
      }
      throw err;
    }
  }

  if (action === 'restore_deleted') {
    const auth = ctx.live.requireAuthorizedInstance(selector, 'file_write');
    const recoveryId = reqString(args, 'recoveryId');
    const now = ctx.live.clock();
    const row = ctx.db.query<{
      recoveryId: string; instanceId: string; narratorId: string; canonicalPath: string;
      encoding: string; sha256: string; sealedContent: string; expiresAt: number; restoredAt: number | null;
    }, [string]>('SELECT * FROM mcp_file_recovery WHERE recoveryId=?').get(recoveryId);
    if (!row || row.instanceId !== auth.instanceId) {
      throw new NfLiveError('NOT_FOUND', 404, `未找到该实例的恢复快照: ${recoveryId}`);
    }
    if (row.expiresAt <= now) {
      throw new NfLiveError('NOT_FOUND', 410, `恢复快照已超过 7 天保留期: ${recoveryId}`);
    }
    const content = unsealSecret(ctx.live.sealKey, fileRecoveryAad(row.recoveryId, row.instanceId, row.canonicalPath), row.sealedContent);
    if (content === null) throw new NfLiveError('INTERNAL', 500, '恢复快照解密失败');

    const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, row.narratorId);
    const checked = resolveAndContainPath(cwd, row.canonicalPath, allowedRootPrefixes);
    await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: false });

    let baseHash: string | undefined;
    try {
      const existing = await authorizedRequest<{ hash?: string }>(ctx, selector, 'read', 'GET', `/api/fs/edit-source?path=${encodeURIComponent(checked.canonicalPath)}`);
      if (args.overwrite !== true) {
        throw new NfLiveError('CONFLICT', 409, `原路径已有新文件，避免覆盖；如需强制恢复请传 overwrite: true`);
      }
      if (!existing.data?.hash) {
        throw new NfLiveError('CONFLICT', 409, `无法获取现有文件哈希，已拒绝盲目覆盖恢复: ${checked.canonicalPath}`);
      }
      baseHash = existing.data.hash;
    } catch (err) {
      if (err instanceof NfLiveError && err.code === 'CONFLICT') throw err;
      if (!(err instanceof NfLiveError && err.code === 'NOT_FOUND')) throw err;
    }

    const res = await authorizedRequest(ctx, selector, 'file_write', 'POST', '/api/fs/write', {
      body: {
        path: checked.canonicalPath,
        narratorId: row.narratorId,
        content,
        encoding: row.encoding,
        ...(baseHash ? { baseHash } : {}),
      },
    });
    ctx.db.query('UPDATE mcp_file_recovery SET restoredAt=? WHERE recoveryId=?').run(now, recoveryId);
    return jsonOutcome(
      { ok: true, action, instance: res.alias, instanceId: res.instanceId, recoveryId, path: checked.canonicalPath, sha256: row.sha256, result: res.data },
      { action, instanceId: res.instanceId, targetId: checked.canonicalPath, permissionTier: 'file_write' },
    );
  }

  // --- Delete operation (INDEPENDENT `file_delete` permission, default OFF, two-phase + recovery!) ---
  if (action === 'delete') {
    const auth = ctx.live.requireAuthorizedInstance(selector, 'file_delete');
    const sessionId = reqString(args, 'sessionId');
    const rawPath = reqString(args, 'path');
    const dryRun = args.dryRun !== false; // Safe default: preview first!
    const { cwd, allowedRootPrefixes } = await fetchNarratorCwd(ctx, selector, sessionId);
    const checked = resolveAndContainPath(cwd, rawPath, allowedRootPrefixes);
    const { entry } = await inspectAncestorsAndEntry(ctx, selector, cwd, checked, { requireTargetExists: true, rejectSymlinkTarget: true });

    const isDir = entry?.isDir === true;
    if (isDir) {
      if (args.allowEmptyDir !== true) {
        throw new NfLiveError('PATH_REFUSED', 403, '默认禁止删除目录（绝不执行递归删除）；仅空目录可显式传 allowEmptyDir: true');
      }
      const empty = await isDirectoryEmpty(ctx, selector, checked.canonicalPath);
      if (!empty) {
        throw new NfLiveError('PATH_REFUSED', 403, '拒绝删除非空目录');
      }
    }

    // Fetch content snapshot for text files <= 1 MiB + compute SHA-256 for TOCTOU defense.
    let recoverable = false;
    let snapshotContent: string | null = null;
    let encoding = 'utf-8';
    let sha256 = isDir ? sha256Hex('EMPTY_DIR') : '';
    let sizeBytes = entry?.size ?? 0;

    if (!isDir) {
      try {
        const src = await authorizedRequest<{ content?: string; encoding?: string; hash?: string; size?: number }>(
          ctx, selector, 'read', 'GET',
          `/api/fs/edit-source?path=${encodeURIComponent(checked.canonicalPath)}`,
        );
        if (typeof src.data?.content === 'string') {
          const byteLen = Buffer.byteLength(src.data.content, 'utf8');
          sizeBytes = typeof src.data.size === 'number' ? src.data.size : byteLen;
          sha256 = typeof src.data.hash === 'string' && src.data.hash
            ? src.data.hash
            : sha256Hex(src.data.content);
          if (byteLen <= MAX_WRITE_BYTES) {
            snapshotContent = src.data.content;
            encoding = typeof src.data.encoding === 'string' ? src.data.encoding : 'utf-8';
            recoverable = true;
          }
        } else {
          recoverable = false;
          sha256 = sha256Hex(`UNRECOVERABLE:${checked.canonicalPath}:${sizeBytes}`);
        }
      } catch {
        // Large or binary file: cannot snapshot text via /api/fs/edit-source.
        recoverable = false;
        sha256 = sha256Hex(`UNRECOVERABLE:${checked.canonicalPath}:${sizeBytes}`);
      }
    }

    // Best-effort git tracking status & HEAD sha for rollback guidance.
    const [gitStatusRes, gitLogRes] = await Promise.all([
      authorizedRequest(ctx, selector, 'read', 'GET', `/api/narrators/${encodeURIComponent(sessionId)}/git/status`).catch(() => null),
      authorizedRequest<Record<string, unknown>>(ctx, selector, 'read', 'GET', `/api/narrators/${encodeURIComponent(sessionId)}/git/log?limit=1`).catch(() => null),
    ]);
    const gitInfo = parseGitTracking(gitStatusRes?.data, checked.relPosix);
    let gitHeadSha: string | null = null;
    if (gitLogRes?.data) {
      const commits = Array.isArray(gitLogRes.data) ? gitLogRes.data : (Array.isArray(gitLogRes.data.commits) ? gitLogRes.data.commits : []);
      const first = commits[0] && typeof commits[0] === 'object' ? (commits[0] as Record<string, unknown>) : null;
      if (typeof first?.sha === 'string') gitHeadSha = first.sha;
      else if (typeof first?.hash === 'string') gitHeadSha = first.hash;
    }

    const now = ctx.live.clock();
    if (dryRun) {
      const confirmToken = signConfirmToken(ctx.live.sealKey, {
        kind: 'file_delete',
        instanceId: auth.instanceId,
        narratorId: sessionId,
        canonicalPath: checked.canonicalPath,
        sha256,
        sizeBytes,
        isDir,
        recoverable,
        exp: now + CONFIRM_TOKEN_TTL_MS,
      });
      return jsonOutcome({
        dryRun: true,
        instance: auth.alias,
        instanceId: auth.instanceId,
        sessionId,
        canonicalPath: checked.canonicalPath,
        isDir,
        sizeBytes,
        sha256,
        recoverable,
        gitTracked: gitInfo.gitTracked,
        gitStatus: gitInfo.gitStatus,
        gitHeadSha,
        confirmToken,
        confirmTokenExpiresAt: now + CONFIRM_TOKEN_TTL_MS,
        note: recoverable
          ? '确认无误后传 dryRun: false 与 confirmToken 执行删除；删除前将加密快照保留 7 天可供 restore_deleted 回退。'
          : '警告：该文件超过 1 MiB 或为二进制，无法自动文本快照恢复；正式删除须额外传 confirmUnrecoverable: true。',
      }, { action: 'delete_preview', instanceId: auth.instanceId, targetId: checked.canonicalPath, permissionTier: 'file_delete' });
    }

    // Two-phase confirmation + TOCTOU validation
    const confirmToken = optString(args, 'confirmToken');
    const expectedSha = optString(args, 'expectedSha256');
    if (confirmToken) {
      const verified = verifyConfirmToken(ctx.live.sealKey, confirmToken, {
        kind: 'file_delete',
        instanceId: auth.instanceId,
        narratorId: sessionId,
        canonicalPath: checked.canonicalPath,
      }, now);
      if (!verified.ok) {
        throw new NfLiveError('VALIDATION_ERROR', 400, `confirmToken 校验失败 (${verified.reason})，请重新执行 dryRun: true 预览`);
      }
      if (verified.payload.sha256 !== sha256) {
        throw new NfLiveError('TOCTOU_CONFLICT', 409, '文件在预览后已发生变化，已中止删除以防误删新内容');
      }
    } else if (args.confirmDelete === true && expectedSha) {
      if (expectedSha !== sha256) {
        throw new NfLiveError('TOCTOU_CONFLICT', 409, '文件当前 sha256 与 expectedSha256 不一致，已中止删除');
      }
    } else {
      throw new NfLiveError('VALIDATION_ERROR', 400, '正式删除 (dryRun: false) 必须提供 confirmToken（或 confirmDelete: true + expectedSha256）');
    }

    if (!isDir && !recoverable && args.confirmUnrecoverable !== true) {
      throw new NfLiveError('VALIDATION_ERROR', 400, '该文件无法自动创建文本恢复快照，须显式传 confirmUnrecoverable: true 才能删除');
    }

    const reason = optString(args, 'reason') ?? 'unspecified';
    let recoveryId: string | null = null;
    if (recoverable && snapshotContent !== null) {
      recoveryId = `rec_${randomUUID().slice(0, 12)}`;
      const sealedContent = sealSecret(ctx.live.sealKey, fileRecoveryAad(recoveryId, auth.instanceId, checked.canonicalPath), snapshotContent);
      ctx.db.query(`
        INSERT INTO mcp_file_recovery(
          recoveryId, instanceId, narratorId, canonicalPath, encoding, sha256, sizeBytes,
          gitTracked, gitHeadSha, sealedContent, deletedAt, expiresAt, restoredAt, actor
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)
      `).run(
        recoveryId, auth.instanceId, sessionId, checked.canonicalPath, encoding, sha256, sizeBytes,
        gitInfo.gitTracked ? 1 : 0, gitHeadSha, sealedContent, now, now + RECOVERY_TTL_MS, ctx.actor,
      );
      pruneRecoveryStore(ctx, auth.instanceId, now);
    }

    try {
      const res = await authorizedRequest(ctx, selector, 'file_delete', 'POST', '/api/fs/delete', {
        body: { path: checked.canonicalPath, narratorId: sessionId },
      });
      ctx.live.updateCapabilities(auth.instanceId, 'fs.delete', true);
      return jsonOutcome({
        ok: true,
        action: 'delete',
        instance: res.alias,
        instanceId: res.instanceId,
        sessionId,
        canonicalPath: checked.canonicalPath,
        sha256,
        recoverable,
        recoveryId,
        expiresAt: recoveryId ? now + RECOVERY_TTL_MS : null,
        gitTracked: gitInfo.gitTracked,
        gitHeadSha,
        reason,
        result: res.data,
      }, { action: 'delete', instanceId: res.instanceId, targetId: checked.canonicalPath, permissionTier: 'file_delete' });
    } catch (err) {
      if (recoveryId) {
        ctx.db.query('DELETE FROM mcp_file_recovery WHERE recoveryId=?').run(recoveryId);
      }
      if (err instanceof NfLiveError && err.code === 'NOT_FOUND') {
        ctx.live.updateCapabilities(auth.instanceId, 'fs.delete', false);
        throw new NfLiveError(
          'UNSUPPORTED_NF_VERSION',
          501,
          `目标 NF 实例${auth.row.nfVersion ? ` (${auth.row.nfVersion})` : ''}不支持 /api/fs/delete（需 NarraFork >= 0.9.16），已拒绝并严禁回退 Shell`,
        );
      }
      throw err;
    }
  }

  throw new NfLiveError('VALIDATION_ERROR', 400, `未知 nf_files action: ${action}`);
}
