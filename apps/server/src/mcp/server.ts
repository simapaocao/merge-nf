import { randomBytes } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { allowedMcpPeer, type Config } from '../config';
import type { NfLiveCredentialService } from '../nf-live-credentials';
import { safeEqualSecret } from '../seal';
import { IdempotencyStore } from './idempotency';
import { dispatchMcpTool, listAllMcpTools } from './registry';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const MAX_MCP_REQUEST_BYTES = 2 * 1024 * 1024; // 2 MiB: accommodates 1 MiB text file writes over JSON-RPC.
const SESSION_IDLE_TTL_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 256;

type JsonRpcReq = {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
};

export interface McpHttpServerOptions {
  db: Database;
  config: Config;
  live: NfLiveCredentialService;
  serviceTokens?: string[];
  checkPeer?: (peerAddress: string | undefined) => boolean;
}

export function createMcpHandler(opts: McpHttpServerOptions) {
  const { db, config, live } = opts;
  const idempotency = new IdempotencyStore(db, live.clock);
  const tokens = opts.serviceTokens ?? config.mcp.serviceTokens;
  const isPeerAllowed = opts.checkPeer ?? ((peer) => allowedMcpPeer(config, peer));
  const sessions = new Map<string, { lastSeenAt: number; protocolVersion: string }>();

  function pruneSessions(now = live.clock()): void {
    for (const [id, s] of sessions) {
      if (now - s.lastSeenAt > SESSION_IDLE_TTL_MS) sessions.delete(id);
    }
    if (sessions.size > MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
      for (let i = 0; i < oldest.length - MAX_SESSIONS; i++) {
        sessions.delete(oldest[i]![0]);
      }
    }
  }

  function verifyBearer(req: Request): string | null {
    const header = req.headers.get('authorization') || '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match || !tokens.length) return null;
    const candidate = match[1]!;
    for (let i = 0; i < tokens.length; i++) {
      if (safeEqualSecret(candidate, tokens[i]!)) return `service-token-${i + 1}`;
    }
    return null;
  }

  async function handleOneRpc(actor: string, msg: JsonRpcReq): Promise<{ response: Record<string, unknown> | null; newSessionId?: string; protocolVersion?: string }> {
    const hasId = msg.id !== undefined && msg.id !== null;
    const id = msg.id ?? null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    if (method === 'initialize') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as { protocolVersion?: unknown };
      const reqVer = typeof params.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_PROTOCOL_VERSIONS[0];
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(reqVer)
        ? reqVer
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      const sessionId = randomBytes(18).toString('base64url');
      pruneSessions();
      sessions.set(sessionId, { lastSeenAt: live.clock(), protocolVersion });
      return {
        newSessionId: sessionId,
        protocolVersion,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'merge-nf-mcp', version: '0.2.0' },
            instructions: 'Merge NF native multi-instance MCP server. All 7 legacy nf_* tools are preserved verbatim; domain tools cover cross-instance inbox/approvals, session ops, parallel dispatch, queues/background tasks/intervention/traits, env/models/usage, schedules/knowledge/skills, git, and strictly permission-gated workspace file read/write/delete with two-phase confirmToken and encrypted recovery.',
          },
        },
      };
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return { response: null };
    }
    if (method === 'ping') {
      return { response: hasId ? { jsonrpc: '2.0', id, result: {} } : null };
    }
    if (method === 'tools/list') {
      return { response: { jsonrpc: '2.0', id, result: { tools: listAllMcpTools() } } };
    }
    if (method === 'resources/list') {
      return { response: { jsonrpc: '2.0', id, result: { resources: [] } } };
    }
    if (method === 'prompts/list') {
      return { response: { jsonrpc: '2.0', id, result: { prompts: [] } } };
    }
    if (method === 'tools/call') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as { name?: unknown; arguments?: unknown };
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments
        : {}) as Record<string, unknown>;
      const outcome = await dispatchMcpTool(toolName, args, { db, live, idempotency, actor });
      const content = outcome.content && outcome.content.length > 0
        ? outcome.content
        : [{ type: 'text' as const, text: outcome.text }];
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            content,
            ...(outcome.isError ? { isError: true } : {}),
          },
        },
      };
    }
    if (!hasId) return { response: null };
    return {
      response: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } },
    };
  }

  return async function handleRequest(req: Request, peerAddress: string | undefined): Promise<Response> {
    if (!isPeerAllowed(peerAddress)) {
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const url = new URL(req.url);
    if (url.pathname === '/healthz' && req.method === 'GET') {
      return Response.json({ ok: true, mode: 'nf-mcp' }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    }
    if (url.pathname !== '/mcp') {
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }

    const actor = verifyBearer(req);
    if (!actor) {
      return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    }

    const sessionIdHeader = req.headers.get('mcp-session-id');
    if (req.method === 'DELETE') {
      if (sessionIdHeader) sessions.delete(sessionIdHeader);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }

    if (req.method === 'GET') {
      const accept = req.headers.get('accept') || '';
      if (!accept.includes('text/event-stream')) {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST, DELETE' } });
      }
      if (sessionIdHeader) {
        const s = sessions.get(sessionIdHeader);
        if (s) s.lastSeenAt = live.clock();
      }
      let timer: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(': merge-nf-mcp stream ready\n\n'));
          timer = setInterval(() => {
            try { controller.enqueue(enc.encode(': keepalive\n\n')); } catch { if (timer) clearInterval(timer); }
          }, 25_000);
        },
        cancel() { if (timer) clearInterval(timer); },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
      });
    }

    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST, GET, DELETE' } });
    }
    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return Response.json({ error: { code: 'UNSUPPORTED_MEDIA' } }, { status: 415, headers: { 'Cache-Control': 'no-store' } });
    }

    // Read bounded request body.
    const rawBuf = await readBoundedBody(req, MAX_MCP_REQUEST_BYTES);
    if (rawBuf === null) {
      return Response.json({ error: { code: 'TOO_LARGE' } }, { status: 413, headers: { 'Cache-Control': 'no-store' } });
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
    }

    const extraHeaders: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (sessionIdHeader) {
      const s = sessions.get(sessionIdHeader);
      if (s) {
        s.lastSeenAt = live.clock();
        extraHeaders['Mcp-Session-Id'] = sessionIdHeader;
      }
    }

    const formatResponse = (payload: unknown) => {
      const accept = (req.headers.get('accept') || '').toLowerCase();
      if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
        return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', ...extraHeaders },
        });
      }
      return Response.json(payload, { status: 200, headers: extraHeaders });
    };

    if (Array.isArray(body)) {
      const out: Record<string, unknown>[] = [];
      for (const item of body) {
        const { response, newSessionId, protocolVersion } = await handleOneRpc(actor, item as JsonRpcReq);
        if (newSessionId) extraHeaders['Mcp-Session-Id'] = newSessionId;
        if (protocolVersion) extraHeaders['Mcp-Protocol-Version'] = protocolVersion;
        if (response) out.push(response);
      }
      if (!out.length) return new Response(null, { status: 202, headers: extraHeaders });
      return formatResponse(out);
    }

    const { response, newSessionId, protocolVersion } = await handleOneRpc(actor, body as JsonRpcReq);
    if (newSessionId) extraHeaders['Mcp-Session-Id'] = newSessionId;
    if (protocolVersion) extraHeaders['Mcp-Protocol-Version'] = protocolVersion;
    if (!response) return new Response(null, { status: 202, headers: extraHeaders });
    return formatResponse(response);
  };
}

async function readBoundedBody(req: Request, limit: number): Promise<Buffer | null> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const n = Number(lenHeader);
    if (Number.isFinite(n) && n > limit) return null;
  }
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

export function startMcpServer(opts: McpHttpServerOptions) {
  const handler = createMcpHandler(opts);
  const server = Bun.serve({
    hostname: opts.config.mcp.bindHost,
    port: opts.config.mcp.port,
    development: false,
    idleTimeout: 60,
    maxRequestBodySize: MAX_MCP_REQUEST_BYTES + 16_384,
    fetch(req, srv) {
      return handler(req, srv.requestIP(req)?.address || '');
    },
    error() {
      return Response.json({ error: { code: 'INTERNAL' } }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
    },
  });
  return server;
}
