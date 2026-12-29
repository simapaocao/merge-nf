import { NF_ATTENTION_TOOL, handleAttentionTool } from './attention';
import { NF_BATCH_TOOL, handleBatchTool } from './batch';
import { NF_CONTROL_TOOL, handleControlTool } from './control';
import { NF_CATALOG_TOOL, NF_ENV_TOOL, handleEnvCatalogTool } from './env-catalog';
import { NF_FILES_TOOL, NF_GIT_TOOL, handleGitFilesTool } from './git-files';
import { LEGACY_NF_TOOLS, handleLegacyTool } from './legacy-tools';
import { NF_SESSION_OPS_TOOL, handleSessionOpsTool } from './session-ops';
import { errorOutcome, type McpToolContext, type McpToolDefinition, type McpToolOutcome } from './types';

export function listAllMcpTools(): McpToolDefinition[] {
  return [
    ...LEGACY_NF_TOOLS,
    NF_ATTENTION_TOOL,
    NF_SESSION_OPS_TOOL,
    NF_BATCH_TOOL,
    NF_CONTROL_TOOL,
    NF_ENV_TOOL,
    NF_CATALOG_TOOL,
    NF_GIT_TOOL,
    NF_FILES_TOOL,
  ];
}

export async function dispatchMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
): Promise<McpToolOutcome> {
  const startedAt = Date.now();
  let outcome: McpToolOutcome;
  try {
    const handled =
      await handleLegacyTool(toolName, args, ctx) ??
      await handleAttentionTool(toolName, args, ctx) ??
      await handleSessionOpsTool(toolName, args, ctx) ??
      await handleBatchTool(toolName, args, ctx) ??
      await handleControlTool(toolName, args, ctx) ??
      await handleEnvCatalogTool(toolName, args, ctx) ??
      await handleGitFilesTool(toolName, args, ctx);
    outcome = handled ?? {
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
