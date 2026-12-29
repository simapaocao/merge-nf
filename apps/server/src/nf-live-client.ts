import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { Config } from './config';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type NfPermissionTier =
  | 'auth'
  | 'read'
  | 'session_write'
  | 'git_write'
  | 'file_write'
  | 'file_delete'
  | 'browser_read'
  | 'browser_control';

export type NfLiveErrorCode =
  | 'UNBOUND'
  | 'INSTANCE_MCP_DISABLED'
  | 'WRITE_DISABLED'
  | 'GIT_WRITE_DISABLED'
  | 'FILE_WRITE_DISABLED'
  | 'FILE_DELETE_DISABLED'
  | 'BROWSER_DISABLED'
  | 'AUTH_EXPIRED'
  | 'AUTH_REVOKED'
  | 'AUTH_INVALID'
  | 'FORBIDDEN'
  | 'TLS_ERROR'
  | 'UPSTREAM_UNREACHABLE'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_5XX'
  | 'UNSUPPORTED_NF_VERSION'
  | 'VALIDATION_ERROR'
  | 'POLICY_BLOCKED'
  | 'PATH_REFUSED'
  | 'SYMLINK_REFUSED'
  | 'CONFLICT'
  | 'DUPLICATE_IN_FLIGHT'
  | 'TOCTOU_CONFLICT'
  | 'NOT_FOUND'
  | 'INTERNAL';

export class NfLiveError extends Error {
  constructor(
    public readonly code: NfLiveErrorCode,
    public readonly status: number,
    message: string,
    public readonly upstreamCode?: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'NfLiveError';
  }
}

export interface NfUpstreamTarget {
  instanceId: string;
  alias: string;
  publicUrl: string;
  browserOrigin: string;
  upstreamUrl: string;
  upstreamHostHeader: string | null;
  tlsMode: 'none' | 'system' | 'pinned';
  tlsCaPem: string | null;
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

// Hard-blocked paths & methods — NEVER permitted regardless of caller or permission tier.
const HARD_BLOCKED: ReadonlyArray<{ methods: ReadonlySet<HttpMethod> | 'ALL'; pattern: RegExp }> = [
  { methods: 'ALL', pattern: /^\/api\/admin(?:\/|$)/ },
  { methods: 'ALL', pattern: /^\/api\/users(?:\/|$)/ },
  { methods: 'ALL', pattern: /^\/api\/oauth-apps(?:\/|$)/ },
  { methods: 'ALL', pattern: /^\/api\/oauth(?:\/|$)/ },
  { methods: new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']), pattern: /^\/api\/settings(?:\/|$)/ },
  { methods: new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']), pattern: /^\/api\/auth\/register(?:\/|$)/ },
  // Physical deletion of whole narrators is forbidden via MCP (only archive/unarchive allowed).
  { methods: new Set<HttpMethod>(['DELETE']), pattern: /^\/api\/narrators\/[^/]+$/ },
  { methods: new Set<HttpMethod>(['DELETE']), pattern: /^\/api\/projects(?:\/|$)/ },
  { methods: new Set<HttpMethod>(['POST']), pattern: /^\/api\/devices\/[^/]+\/rotate-token(?:\/|$)/ },
];

type AllowRule = { method: HttpMethod; pattern: RegExp; tier: NfPermissionTier };

// Explicit (method, route, permissionTier) allowlist table matching verified NarraFork APIs.
const ALLOWLIST: ReadonlyArray<AllowRule> = [
  // Auth lifecycle (internal credential manager only — never exposed directly as MCP tools).
  { method: 'GET', pattern: /^\/api\/auth\/status$/, tier: 'auth' },
  { method: 'GET', pattern: /^\/api\/auth\/me$/, tier: 'auth' },
  { method: 'POST', pattern: /^\/api\/auth\/login$/, tier: 'auth' },
  { method: 'POST', pattern: /^\/api\/auth\/mfa\/verify$/, tier: 'auth' },
  { method: 'POST', pattern: /^\/api\/auth\/logout$/, tier: 'auth' },

  // Projects, search, env, model catalog, devices, usage, notifications, prompts, read-only settings.
  { method: 'GET', pattern: /^\/api\/projects$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/search$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/devices$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/model-catalog\/(status|auto|card)$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/anthropic\/models$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/anthropic\/providers\/[^/]+\/models$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/gemini\/models$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/settings$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/settings\/(runtime|context-thresholds|search\/protocols)$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/notifications$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/notifications\/unread-count$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/notifications\/read$/, tier: 'session_write' },
  { method: 'GET', pattern: /^\/api\/prompt-library$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/prompt-library\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/usage-history\/(stats|timeseries|breakdown|providers|user-totals|credential-totals)$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/provider-balances$/, tier: 'read' },

  // Narrators: read & attention inbox.
  { method: 'GET', pattern: /^\/api\/narrators$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/human-attention$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/human-attention\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/workspace-devices$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/workspace-directory-browse$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/pretext-document$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/search$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/tasks\/current$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/panel-state$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/questions$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/questions\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/permissions$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/tool-calls\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/context-composition$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/buffer$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/background-tasks$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/background-tasks\/resolve$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/background-tasks\/[^/]+\/output$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/background-tasks\/[^/]+\/output\/tail$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/compact\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/revert-plans\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/revert-plans\/[^/]+\/files$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/draft$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/custom-traits$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/(whitelist-dirs|blacklist-dirs|cmd-whitelist|cmd-blacklist|access)$/, tier: 'read' },

  // Narrators: session writes & control.
  { method: 'POST', pattern: /^\/api\/narrators$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/messages$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/interrupt$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/retry$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/continue$/, tier: 'session_write' },
  { method: 'PATCH', pattern: /^\/api\/narrators\/[^/]+\/(model|reasoning-effort|permission-mode|reflection-overrides|archive|unarchive)$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/(fork|fork-messages)$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/questions\/[^/]+\/(answer|dismiss|ignore)$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/permissions\/[^/]+\/(approve|deny)$/, tier: 'session_write' },
  { method: 'PATCH', pattern: /^\/api\/narrators\/[^/]+\/buffer\/[^/]+\/mode$/, tier: 'session_write' },
  { method: 'PUT', pattern: /^\/api\/narrators\/[^/]+\/buffer\/reorder$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/[^/]+\/buffer\/[^/]+$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/[^/]+\/buffer$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/background-tasks\/[^/]+\/cancel$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/plan-mode\/(enter|exit)$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/compact$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/compact\/cancel$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/compact\/[^/]+\/retry$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/[^/]+\/compact\/[^/]+$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/segment-compact$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/revert-plans\/[^/]+\/apply$/, tier: 'session_write' },
  { method: 'PUT', pattern: /^\/api\/narrators\/[^/]+\/draft$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/draft\/restore$/, tier: 'session_write' },
  { method: 'PUT', pattern: /^\/api\/narrators\/[^/]+\/custom-traits\/(disabled-tools|blocked-skills|subagent-model-restriction)$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/[^/]+\/custom-traits\/(disabled-tools|blocked-skills|subagent-model-restriction)$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/(whitelist-dirs|blacklist-dirs|cmd-whitelist|cmd-blacklist)$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/(whitelist-dirs|blacklist-dirs|cmd-whitelist|cmd-blacklist)\/[^/]+$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/[^/]+\/grants\/[^/]+$/, tier: 'session_write' },

  // Catalog: scheduled tasks, routines, read-only knowledge, skills.
  { method: 'GET', pattern: /^\/api\/scheduled-tasks$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/scheduled-tasks\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/scheduled-tasks\/[^/]+\/runs$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/scheduled-tasks\/[^/]+\/(toggle|run)$/, tier: 'session_write' },
  { method: 'GET', pattern: /^\/api\/routines$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/routines\/project\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/routines\/global-prompt$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/routines\/[^/]+\/toggle$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/routines\/project\/[^/]+\/[^/]+\/toggle$/, tier: 'session_write' },
  { method: 'PUT', pattern: /^\/api\/routines\/global-prompt$/, tier: 'session_write' },
  { method: 'GET', pattern: /^\/api\/knowledge\/(collections|entries|search|tags|review-inbox\/count)$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/knowledge\/entries\/[^/]+(\/(revisions|graph))?$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/skills$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/skills\/global$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/skills\/global\/[^/]+$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/skills\/[^/]+$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/skills\/global$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/skills\/global\/import$/, tier: 'session_write' },
  { method: 'PUT', pattern: /^\/api\/skills\/global\/[^/]+$/, tier: 'session_write' },
  { method: 'DELETE', pattern: /^\/api\/skills\/global\/[^/]+$/, tier: 'session_write' },
  { method: 'POST', pattern: /^\/api\/skills\/global\/[^/]+\/toggle$/, tier: 'session_write' },

  // Git (read vs independent git_write).
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/git\/(workspace|status|line-stats|modifications|diff|log|branches|stash\/list)$/, tier: 'read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/git\/commits\/[^/]+(\/diff)?$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/git\/(stage|unstage|discard|commit|stash|checkout|push|fetch|reset|ai-commit-message)$/, tier: 'git_write' },

  // Files & attachments (read vs file_write vs independent file_delete).
  { method: 'GET', pattern: /^\/api\/fs\/(browse|project-dir|preview|edit-source)$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/fs\/download-ticket$/, tier: 'read' },
  { method: 'POST', pattern: /^\/api\/fs\/(write|mkdir|rename)$/, tier: 'file_write' },
  { method: 'POST', pattern: /^\/api\/fs\/delete$/, tier: 'file_delete' },
  { method: 'POST', pattern: /^\/api\/narrator-attachments\/[^/]+$/, tier: 'file_write' },
  { method: 'DELETE', pattern: /^\/api\/narrator-attachments\/[^/]+\/[^/]+$/, tier: 'file_write' },
  { method: 'GET', pattern: /^\/api\/uploads\/[^/]+\/[^/]+$/, tier: 'read' },

  // Browser sessions (P2 optional, disabled by default).
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/browser-sessions$/, tier: 'browser_read' },
  { method: 'GET', pattern: /^\/api\/narrators\/[^/]+\/browser-sessions\/[^/]+\/screenshot$/, tier: 'browser_read' },
  { method: 'POST', pattern: /^\/api\/narrators\/[^/]+\/browser-sessions\/[^/]+\/(interact|stop-tracing)$/, tier: 'browser_control' },
  { method: 'PATCH', pattern: /^\/api\/narrators\/[^/]+\/browser-sessions\/[^/]+\/ttl$/, tier: 'browser_control' },
  { method: 'DELETE', pattern: /^\/api\/narrators\/[^/]+\/browser-sessions\/[^/]+$/, tier: 'browser_control' },
];

export function matchAllowedRoute(method: HttpMethod, apiPath: string): NfPermissionTier | null {
  if (!apiPath.startsWith('/api/') || apiPath.includes('\0') || apiPath.includes('\\')) {
    return null;
  }
  const pathOnly = apiPath.split('?')[0] ?? '';
  if (!pathOnly.startsWith('/api/') || pathOnly.includes('..') || /%2f|%5c|%2e%2e/i.test(pathOnly)) return null;
  for (const rule of HARD_BLOCKED) {
    if ((rule.methods === 'ALL' || rule.methods.has(method)) && rule.pattern.test(pathOnly)) {
      return null;
    }
  }
  for (const rule of ALLOWLIST) {
    if (rule.method === method && rule.pattern.test(pathOnly)) {
      return rule.tier;
    }
  }
  return null;
}

const SENSITIVE_KEY_RE = /(api.?key|secret|token|password|credential|private.?key|cookie|authorization|dsn|bearer|webhook.?url|access.?key)/i;

export function sanitizeSettingsResponse(raw: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (raw === null || raw === undefined) return raw;
  if (Array.isArray(raw)) return raw.map(item => sanitizeSettingsResponse(item, depth + 1));
  if (typeof raw !== 'object') return raw;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = v ? '[REDACTED]' : null;
    } else {
      out[k] = sanitizeSettingsResponse(v, depth + 1);
    }
  }
  return out;
}

export function classifyUpstreamFailure(status: number, body: unknown, fallbackMessage: string): NfLiveError {
  const upstreamCode = body && typeof body === 'object' && 'code' in body && typeof (body as { code?: unknown }).code === 'string'
    ? (body as { code: string }).code
    : undefined;
  const msg = body && typeof body === 'object' && 'error' in body && typeof (body as { error?: unknown }).error === 'string'
    ? String((body as { error: string }).error)
    : body && typeof body === 'object' && 'message' in body && typeof (body as { message?: unknown }).message === 'string'
      ? String((body as { message: string }).message)
      : fallbackMessage;

  if (status === 401) {
    if (upstreamCode === 'TOKEN_EXPIRED') return new NfLiveError('AUTH_EXPIRED', 401, msg || 'NF 会话令牌已过期，请重新登录绑定', upstreamCode, body);
    if (upstreamCode === 'SESSION_REVOKED' || upstreamCode === 'USER_GONE') {
      return new NfLiveError('AUTH_REVOKED', 401, msg || 'NF 会话已被撤销或账号已移除，请重新登录绑定', upstreamCode, body);
    }
    return new NfLiveError('AUTH_INVALID', 401, msg || 'NF 令牌无效，请重新登录绑定', upstreamCode, body);
  }
  if (status === 403) return new NfLiveError('FORBIDDEN', 403, msg || '已绑定 NF 账号无权访问该资源', upstreamCode, body);
  if (status === 404) return new NfLiveError('NOT_FOUND', 404, msg || 'NF 资源不存在', upstreamCode, body);
  if (status === 409) return new NfLiveError('CONFLICT', 409, msg || 'NF 操作冲突', upstreamCode, body);
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return new NfLiveError('VALIDATION_ERROR', status, msg || `NF 参数校验失败 (HTTP ${status})`, upstreamCode, body);
  }
  if (status >= 500) return new NfLiveError('UPSTREAM_5XX', status, msg || `NF 服务错误 (HTTP ${status})`, upstreamCode, body);
  return new NfLiveError('INTERNAL', status, msg || `NF HTTP ${status}`, upstreamCode, body);
}

function isTlsErrorCode(code: string | undefined, message: string): boolean {
  if (!code && /certificate|tls|ssl/i.test(message)) return true;
  if (!code) return false;
  return (
    code.startsWith('ERR_TLS_') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'HOSTNAME_MISMATCH' ||
    code === 'ERR_SSL_WRONG_VERSION_NUMBER'
  );
}

interface StoredGatewayRoute {
  subdomain: string;
  publicUrl: string;
  upstreamUrl: string;
  upstreamHostHeader?: string | null;
  tlsMode: 'none' | 'system' | 'pinned';
  tlsCaPem?: string | null;
}

export function loadGatewayRoutesMap(config: Config): Map<string, StoredGatewayRoute> {
  const byOrigin = new Map<string, StoredGatewayRoute>();
  if (!config.gateway || !existsSync(config.gateway.configPath)) return byOrigin;
  try {
    const raw = JSON.parse(readFileSync(config.gateway.configPath, 'utf8')) as {
      v?: number;
      routes?: Record<string, StoredGatewayRoute>;
    };
    if (raw?.v === 1 && raw.routes && typeof raw.routes === 'object') {
      for (const r of Object.values(raw.routes)) {
        try {
          byOrigin.set(new URL(r.publicUrl).origin.toLowerCase(), r);
        } catch { /* ignore invalid route entry */ }
      }
    }
  } catch { /* ignore */ }
  return byOrigin;
}

export function resolveUpstreamTarget(
  config: Config,
  instance: { id: string; alias: string; browserBaseUrl: string; browserOrigin: string },
  routesMap?: Map<string, StoredGatewayRoute>,
): NfUpstreamTarget {
  const map = routesMap ?? loadGatewayRoutesMap(config);
  const route = map.get(instance.browserOrigin.toLowerCase());
  if (route) {
    return {
      instanceId: instance.id,
      alias: instance.alias,
      publicUrl: route.publicUrl,
      browserOrigin: instance.browserOrigin,
      upstreamUrl: route.upstreamUrl,
      upstreamHostHeader: route.upstreamHostHeader ?? null,
      tlsMode: route.tlsMode,
      tlsCaPem: route.tlsCaPem ?? null,
    };
  }
  const u = new URL(instance.browserBaseUrl);
  return {
    instanceId: instance.id,
    alias: instance.alias,
    publicUrl: instance.browserOrigin,
    browserOrigin: instance.browserOrigin,
    upstreamUrl: instance.browserBaseUrl,
    upstreamHostHeader: u.host,
    tlsMode: u.protocol === 'https:' ? 'system' : 'none',
    tlsCaPem: null,
  };
}

function isBlockedDirectHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare === '::1') return true;
  if (isIP(bare) === 4) {
    const parts = bare.split('.').map(Number);
    const [a, b] = parts as [number, number];
    if (a === 0 || a === 127 || (a === 169 && b === 254)) return true;
  }
  if (isIP(bare) === 6 && (bare.startsWith('fe80:') || bare.startsWith('::ffff:127.'))) return true;
  return false;
}

export interface NfRequestOptions {
  token?: string;
  body?: unknown;
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  expectedTier?: NfPermissionTier;
  allowLoopback?: boolean;
  responseMode?: 'json' | 'binary';
}

export type NfRequestFn = <T = unknown>(
  target: NfUpstreamTarget,
  method: HttpMethod,
  apiPath: string,
  opts?: NfRequestOptions,
) => Promise<T>;

export interface NfBinaryResponse {
  contentType: string;
  data: Buffer;
}

export function nfRequest<T = unknown>(
  target: NfUpstreamTarget,
  method: HttpMethod,
  apiPath: string,
  opts: NfRequestOptions = {},
): Promise<T> {
  const matchedTier = matchAllowedRoute(method, apiPath);
  if (!matchedTier) {
    return Promise.reject(new NfLiveError('POLICY_BLOCKED', 403, `Blocked NF endpoint: ${method} ${apiPath.split('?')[0]}`));
  }
  if (opts.expectedTier && opts.expectedTier !== matchedTier) {
    return Promise.reject(new NfLiveError('POLICY_BLOCKED', 403, `Endpoint tier mismatch: ${method} ${apiPath.split('?')[0]} requires ${matchedTier}`));
  }

  let u: URL;
  try {
    u = new URL(target.upstreamUrl);
  } catch {
    return Promise.reject(new NfLiveError('VALIDATION_ERROR', 400, 'Invalid NF upstream URL'));
  }
  const bareHost = u.hostname.replace(/^\[|\]$/g, '');
  if (!opts.allowLoopback && isBlockedDirectHost(bareHost)) {
    return Promise.reject(new NfLiveError('POLICY_BLOCKED', 403, 'Blocked loopback or link-local NF upstream'));
  }

  const rawPayload = opts.rawBody
    ? Buffer.from(opts.rawBody)
    : opts.body !== undefined
      ? Buffer.from(JSON.stringify(opts.body), 'utf8')
      : null;
  if (rawPayload && rawPayload.length > MAX_UPLOAD_BYTES) {
    return Promise.reject(new NfLiveError('VALIDATION_ERROR', 413, 'NF request payload exceeds 4 MiB limit'));
  }

  return new Promise((resolve, reject) => {
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    const basePath = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    const fullPath = `${basePath}${apiPath}`;
    const hostHeader = target.upstreamHostHeader ?? new URL(target.publicUrl).host;
    const headers: Record<string, string> = {
      Accept: opts.responseMode === 'binary' ? '*/*' : 'application/json',
      Host: hostHeader,
      ...opts.headers,
    };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (rawPayload) {
      if (!headers['Content-Type']) headers['Content-Type'] = opts.rawBody ? 'application/octet-stream' : 'application/json';
      headers['Content-Length'] = String(rawPayload.length);
    }

    const reqOpts: https.RequestOptions = {
      hostname: bareHost,
      port,
      method,
      path: fullPath,
      headers,
      timeout: opts.timeoutMs ?? 15_000,
    };
    if (u.protocol === 'https:') {
      reqOpts.rejectUnauthorized = true;
      // Pass bareHost explicitly for IP upstreams: Bun's node:https falls back to Host header if servername is undefined.
      reqOpts.servername = target.upstreamHostHeader
        ? (target.upstreamHostHeader.split(':')[0] || bareHost).replace(/^\[|\]$/g, '')
        : bareHost;
      if (target.tlsMode === 'pinned' && target.tlsCaPem) {
        reqOpts.ca = target.tlsCaPem;
      }
    }

    const client = u.protocol === 'https:' ? https : http;
    const req = client.request(reqOpts, res => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy(new NfLiveError('VALIDATION_ERROR', 413, 'NF upstream response exceeded 4 MiB limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const status = res.statusCode ?? 502;
        if (opts.responseMode === 'binary' && status >= 200 && status < 300) {
          const contentType = String(res.headers['content-type'] ?? 'application/octet-stream');
          resolve({ contentType, data: buf } as T);
          return;
        }
        const text = buf.toString('utf8');
        let parsed: unknown = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        if (status >= 200 && status < 300) {
          resolve(parsed as T);
        } else {
          reject(classifyUpstreamFailure(status, parsed, `NF upstream HTTP ${status}`));
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new NfLiveError('UPSTREAM_TIMEOUT', 504, 'NF upstream request timed out'));
    });
    req.on('error', err => {
      if (err instanceof NfLiveError) {
        reject(err);
        return;
      }
      const errCode = (err as { code?: string }).code;
      if (isTlsErrorCode(errCode, err.message)) {
        reject(new NfLiveError('TLS_ERROR', 502, `NF TLS error: ${errCode || err.message}`));
        return;
      }
      reject(new NfLiveError('UPSTREAM_UNREACHABLE', 502, `NF upstream network error: ${errCode || err.message}`));
    });
    if (rawPayload) req.write(rawPayload);
    req.end();
  });
}

export async function nfProbeHealth(
  target: NfUpstreamTarget,
  opts: { requestFn?: NfRequestFn; allowLoopback?: boolean } = {},
): Promise<boolean> {
  const send = opts.requestFn ?? nfRequest;
  try {
    await send(target, 'GET', '/api/auth/status', { timeoutMs: 4000, allowLoopback: opts.allowLoopback, expectedTier: 'auth' });
    return true;
  } catch {
    return false;
  }
}

export async function nfAuthLogin(
  target: NfUpstreamTarget,
  username: string,
  password: string,
  opts: { requestFn?: NfRequestFn; allowLoopback?: boolean } = {},
): Promise<
  | { kind: 'token'; token: string; username: string; role: string | null }
  | { kind: 'mfa_required'; mfaToken: string; methods: string[] }
> {
  const send = opts.requestFn ?? nfRequest;
  const res = await send<Record<string, unknown>>(target, 'POST', '/api/auth/login', {
    body: { username, password },
    timeoutMs: 12_000,
    allowLoopback: opts.allowLoopback,
    expectedTier: 'auth',
  });
  if (res?.mfaRequired || res?.requiresMfa) {
    const mfaToken = typeof res.mfaToken === 'string' ? res.mfaToken : '';
    const methods = Array.isArray(res.methods) ? res.methods.filter((m): m is string => typeof m === 'string') : ['totp'];
    if (!mfaToken) throw new NfLiveError('INTERNAL', 502, 'NF 要求 MFA 但未返回 mfaToken');
    return { kind: 'mfa_required', mfaToken, methods };
  }
  const token = typeof res?.token === 'string' ? res.token : '';
  if (!token) throw new NfLiveError('INTERNAL', 502, 'NF 登录响应未返回有效令牌');
  const userObj = res?.user && typeof res.user === 'object' ? (res.user as Record<string, unknown>) : null;
  const resolvedUser = typeof userObj?.username === 'string' ? userObj.username : username;
  const role = typeof userObj?.role === 'string' ? userObj.role : null;
  return { kind: 'token', token, username: resolvedUser, role };
}

export async function nfAuthMfaVerify(
  target: NfUpstreamTarget,
  params: { mfaToken: string; method: string; code: string },
  opts: { requestFn?: NfRequestFn; allowLoopback?: boolean } = {},
): Promise<{ token: string; username: string | null; role: string | null }> {
  const send = opts.requestFn ?? nfRequest;
  const res = await send<Record<string, unknown>>(target, 'POST', '/api/auth/mfa/verify', {
    body: params,
    timeoutMs: 12_000,
    allowLoopback: opts.allowLoopback,
    expectedTier: 'auth',
  });
  const token = typeof res?.token === 'string' ? res.token : '';
  if (!token) throw new NfLiveError('INTERNAL', 502, 'NF MFA 验证未返回有效令牌');
  const userObj = res?.user && typeof res.user === 'object' ? (res.user as Record<string, unknown>) : null;
  return {
    token,
    username: typeof userObj?.username === 'string' ? userObj.username : null,
    role: typeof userObj?.role === 'string' ? userObj.role : null,
  };
}

export async function nfAuthMe(
  target: NfUpstreamTarget,
  token: string,
  opts: { requestFn?: NfRequestFn; allowLoopback?: boolean; timeoutMs?: number } = {},
): Promise<{ username: string; role: string | null; nfVersion: string | null; raw: Record<string, unknown> }> {
  const send = opts.requestFn ?? nfRequest;
  const res = await send<Record<string, unknown>>(target, 'GET', '/api/auth/me', {
    token,
    timeoutMs: opts.timeoutMs ?? 6000,
    allowLoopback: opts.allowLoopback,
    expectedTier: 'auth',
  });
  const userObj = res?.user && typeof res.user === 'object' ? (res.user as Record<string, unknown>) : null;
  const username = (typeof userObj?.username === 'string' && userObj.username)
    || (typeof res?.username === 'string' && res.username)
    || 'unknown';
  const role = (typeof userObj?.role === 'string' && userObj.role)
    || (typeof res?.role === 'string' && res.role)
    || null;
  const nfVersion = typeof res?.version === 'string' ? res.version : null;
  return { username, role, nfVersion, raw: res ?? {} };
}

export async function nfAuthLogout(
  target: NfUpstreamTarget,
  token: string,
  opts: { requestFn?: NfRequestFn; allowLoopback?: boolean } = {},
): Promise<boolean> {
  const send = opts.requestFn ?? nfRequest;
  try {
    await send(target, 'POST', '/api/auth/logout', {
      token,
      timeoutMs: 5000,
      allowLoopback: opts.allowLoopback,
      expectedTier: 'auth',
    });
    return true;
  } catch {
    return false;
  }
}
