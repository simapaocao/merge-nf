import { LEGACY_NF_TOOLS, handleLegacyTool } from './legacy-tools';
import { errorOutcome, type McpToolContext, type McpToolDefinition, type McpToolOutcome } from './types';

export function listAllMcpTools(): McpToolDefinition[] {
  return [...LEGACY_NF_TOOLS];
}

export async function dispatchMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome> {
  const startedAt = Date.now();
  let outcome: McpToolOutcome;
  try {
    const legacy = await handleLegacyTool(toolName, args, ctx);
    outcome = legacy ?? {
      isError: true,
      errorCode: 'NOT_FOUND',
      text: JSON.stringify({ ok: false, errorCode: 'NOT_FOUND', message: `未知工具: ${toolName}` }),
    };
  } catch (err) {
    outcome = errorOutcome(err, {
      action: typeof args.action === 'string' ? args.action : null,
      targetId: typeof args.sessionId === 'string' ? args.sessionId : (typeof args.id === 'string' ? args.id : null),
    });
  }
  const durationMs = Date.now() - startedAt;
  ctx.live.recordMcpAudit({
    actor: ctx.actor,
    tool: toolName || 'unknown',
    action: outcome.action ?? (typeof args.action === 'string' ? args.action : null),
    instanceId: outcome.instanceId ?? null,
    targetId: outcome.targetId ?? null,
    permissionTier: outcome.permissionTier ?? null,
    ok: !outcome.isError,
    errorCode: outcome.isError ? (outcome.errorCode ?? 'ERROR') : null,
    durationMs,
    detail: outcome.isError ? outcome.text.slice(0, 180) : 'ok',
  });
  return outcome;
}
