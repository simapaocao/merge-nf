import type { Database } from 'bun:sqlite';
import { NfLiveError, type HttpMethod, type NfPermissionTier, type NfRequestOptions } from '../nf-live-client';
import type { NfLiveCredentialService } from '../nf-live-credentials';
import type { IdempotencyStore } from './idempotency';

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export type McpContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolOutcome {
  text: string;
  content?: McpContentItem[];
  isError?: boolean;
  action?: string | null;
  instanceId?: string | null;
  targetId?: string | null;
  permissionTier?: NfPermissionTier | 'mixed' | null;
  errorCode?: string | null;
}

export interface McpToolContext {
  db: Database;
  live: NfLiveCredentialService;
  idempotency: IdempotencyStore;
  actor: string;
}

export type McpToolHandler = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
) => Promise<McpToolOutcome>;

export function jsonOutcome(
  payload: unknown,
  meta: Omit<McpToolOutcome, 'text' | 'content'> = {},
): McpToolOutcome {
  return {
    text: JSON.stringify(payload, null, 2),
    ...meta,
  };
}

export function errorOutcome(
  err: unknown,
  meta: Omit<McpToolOutcome, 'text' | 'isError' | 'errorCode'> = {},
): McpToolOutcome {
  if (err instanceof NfLiveError) {
    return {
      isError: true,
      errorCode: err.code,
      text: JSON.stringify({
        ok: false,
        errorCode: err.code,
        status: err.status,
        message: err.message,
        ...(err.upstreamCode ? { upstreamCode: err.upstreamCode } : {}),
      }, null, 2),
      ...meta,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    errorCode: 'INTERNAL',
    text: JSON.stringify({ ok: false, errorCode: 'INTERNAL', message }, null, 2),
    ...meta,
  };
}

export async function authorizedRequest<T = unknown>(
  ctx: McpToolContext,
  selector: string,
  tier: Exclude<NfPermissionTier, 'auth'>,
  method: HttpMethod,
  apiPath: string,
  opts: Omit<NfRequestOptions, 'token' | 'expectedTier' | 'allowLoopback'> = {},
): Promise<{
  instanceId: string;
  alias: string;
  data: T;
  target: ReturnType<NfLiveCredentialService['getTarget']>;
  allowedRootPrefixes: string[];
}> {
  const auth = ctx.live.requireAuthorizedInstance(selector, tier);
  try {
    const data = await ctx.live.requestFn<T>(auth.target, method, apiPath, {
      ...opts,
      token: auth.token,
      expectedTier: tier,
      allowLoopback: ctx.live.allowLoopback,
    });
    return {
      instanceId: auth.instanceId,
      alias: auth.alias,
      data,
      target: auth.target,
      allowedRootPrefixes: auth.allowedRootPrefixes,
    };
  } catch (err) {
    if (err instanceof NfLiveError) {
      ctx.live.recordFailureFromLiveCall(auth.instanceId, err);
    }
    throw err;
  }
}

export function reqString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new NfLiveError('VALIDATION_ERROR', 400, `参数 ${key} 不能为空`);
  }
  return v.trim();
}

export function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

export function unwrapArray(raw: unknown, keys: string[] = ['items', 'narrators', 'projects', 'questions', 'permissions', 'notifications', 'tasks', 'entries', 'collections', 'skills', 'routines', 'results', 'data']): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  return [];
}

export function clipText(raw: unknown, maxLen = 1800): string {
  if (typeof raw === 'string') return raw.length > maxLen ? raw.slice(0, maxLen) + '…(truncated)' : raw;
  if (Array.isArray(raw)) {
    const parts = raw.map(block => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (typeof b.text === 'string') return b.text;
        if (b.type === 'tool_use' || b.type === 'tool-call') return `[tool:${String(b.name ?? b.toolName ?? 'call')}]`;
        if (b.type === 'tool_result') return '[tool_result]';
        if (typeof b.content === 'string') return b.content;
      }
      return '';
    }).filter(Boolean).join('\n');
    return parts.length > maxLen ? parts.slice(0, maxLen) + '…(truncated)' : parts;
  }
  if (raw && typeof raw === 'object') {
    const s = JSON.stringify(raw);
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
  }
  return '';
}

export function summarizePretextDocument(
  doc: Record<string, unknown>,
  opts: { limit: number; includeSystem: boolean; includeToolDetails: boolean },
): Array<{ seq?: number; id?: string; role: string; createdAt?: string | number; text: string; tools?: string[] }> {
  const rawMessages = Array.isArray(doc.messages) ? doc.messages : [];
  const rawBlocks = Array.isArray(doc.blocks) ? doc.blocks : [];
  const blockById = new Map<string, Record<string, unknown>>();
  for (const b of rawBlocks) {
    if (b && typeof b === 'object' && typeof (b as { id?: unknown }).id === 'string') {
      blockById.set((b as { id: string }).id, b as Record<string, unknown>);
    }
  }

  const out: Array<{ seq?: number; id?: string; role: string; createdAt?: string | number; text: string; tools?: string[] }> = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const role = String(m.role ?? m.type ?? 'unknown');
    if (!opts.includeSystem && role === 'sys') continue;

    const textParts: string[] = [];
    const tools: string[] = [];
    const blockIds = Array.isArray(m.blockIds) ? m.blockIds : [];
    for (const bid of blockIds) {
      if (typeof bid !== 'string') continue;
      const b = blockById.get(bid);
      if (!b) continue;
      const kind = String(b.kind ?? '');
      const elements = Array.isArray(b.elements) ? b.elements : [];
      for (const elRaw of elements) {
        if (!elRaw || typeof elRaw !== 'object') continue;
        const el = elRaw as Record<string, unknown>;
        const elType = String(el.type ?? '');
        if ((elType === 'text' || kind === 'output' || kind === 'input') && typeof el.text === 'string' && el.text.trim()) {
          textParts.push(el.text.trim());
        } else if (elType === 'tool_use') {
          const name = String(el.name ?? b.subtype ?? 'tool');
          const status = typeof el.status === 'string' ? el.status : '';
          const path = typeof el.resolvedFilePath === 'string' ? el.resolvedFilePath : '';
          const err = typeof el.errorMessage === 'string' && el.errorMessage ? ` err=${clipText(el.errorMessage, 160)}` : '';
          const detail = opts.includeToolDetails && el.input !== undefined ? ` input=${clipText(el.input, 220)}` : '';
          tools.push(`${name}${status ? `(${status})` : ''}${path ? ` ${path}` : ''}${err}${detail}`);
        } else if (opts.includeSystem && elType === 'system_injection' && typeof el.body === 'string' && el.body.trim()) {
          textParts.push(`[sys:${String(el.source ?? 'inject')}] ${el.body.trim()}`);
        }
      }
    }

    const directText = typeof m.contentText === 'string' && m.contentText.trim()
      ? m.contentText.trim()
      : clipText(m.content ?? m.text ?? m.message ?? m.parts, 2400);
    const text = clipText(directText || textParts.join('\n\n'), 2400);

    out.push({
      ...(typeof m.seq === 'number' ? { seq: m.seq } : {}),
      ...(typeof m.id === 'string' ? { id: m.id } : {}),
      role,
      ...(m.createdAt !== undefined || m.created_at !== undefined ? { createdAt: (m.createdAt ?? m.created_at) as string | number } : {}),
      text,
      ...(tools.length ? { tools } : {}),
    });
  }
  return out.slice(-opts.limit);
}

export function summarizeMessageList(rawMessages: unknown, limit: number): Array<{ id?: string; role: string; createdAt?: string | number; text: string }> {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages.slice(-limit).map(item => {
    const m = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      ...(typeof m.id === 'string' ? { id: m.id } : {}),
      role: String(m.role ?? m.type ?? 'unknown'),
      ...(m.createdAt !== undefined || m.created_at !== undefined ? { createdAt: (m.createdAt ?? m.created_at) as string | number } : {}),
      text: clipText(m.content ?? m.text ?? m.message ?? m.parts, 1800),
    };
  });
}

export function isStuckNarrator(n: Record<string, unknown>, now = Date.now(), thresholdMs = 120_000): boolean {
  const pauseStarted = typeof n.turn_pause_started_ms === 'number'
    ? n.turn_pause_started_ms
    : typeof n.turnPauseStartedMs === 'number'
      ? n.turnPauseStartedMs
      : null;
  const pausedMs = typeof n.turn_paused_ms === 'number'
    ? n.turn_paused_ms
    : typeof n.turnPausedMs === 'number'
      ? n.turnPausedMs
      : null;
  if (pausedMs !== null && pausedMs >= thresholdMs) return true;
  if (pauseStarted !== null && pauseStarted > 0 && now - pauseStarted >= thresholdMs) return true;
  return false;
}
