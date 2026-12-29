import { z } from 'zod';
import { timeSchema } from './summary';

/**
 * Additive contracts for native Merge NF live-access credentials and MCP governance.
 * Kept separate from the strict `/api/instances` schema so existing clients remain 100% compatible.
 */
export const liveCredentialStatusSchema = z.enum([
  'valid',
  'expiring_imminent',
  'expired',
  'revoked',
  'unreachable',
  'forbidden',
  'error',
]);
export type LiveCredentialStatus = z.infer<typeof liveCredentialStatusSchema>;

export const mcpAccessModeSchema = z.enum(['disabled', 'readonly', 'readwrite']);
export type McpAccessMode = z.infer<typeof mcpAccessModeSchema>;

export const expiryBasisSchema = z.enum(['exact', 'estimated']);
export type ExpiryBasis = z.infer<typeof expiryBasisSchema>;

export const allowedRootPrefixesSchema = z.array(z.string().min(1).max(512)).max(16);

export const liveCredentialPublicSchema = z.strictObject({
  instanceId: z.uuid(),
  authKind: z.literal('nf_session'),
  username: z.string().min(1).max(128),
  userRole: z.string().max(64).nullable(),
  boundAt: timeSchema,
  issuedAt: timeSchema.nullable(),
  hardExpiresAt: timeSchema.nullable(),
  expiryBasis: expiryBasisSchema,
  hoursUntilHardExpiry: z.number().nullable(),
  status: liveCredentialStatusSchema,
  lastVerifiedAt: timeSchema.nullable(),
  lastCheckAt: timeSchema.nullable(),
  lastErrorCode: z.string().max(64).nullable(),
  lastErrorDetail: z.string().max(240).nullable(),
  nfVersion: z.string().max(64).nullable(),
  capabilities: z.array(z.string().max(64)).max(32),
  mcpAccessMode: mcpAccessModeSchema,
  allowGitWrite: z.boolean(),
  allowFileWrite: z.boolean(),
  allowFileDelete: z.boolean(),
  allowBrowser: z.boolean(),
  allowedRootPrefixes: allowedRootPrefixesSchema,
});
export type LiveCredentialPublic = z.infer<typeof liveCredentialPublicSchema>;

export const liveCredentialsListSchema = z.strictObject({
  items: z.array(liveCredentialPublicSchema),
});
export type LiveCredentialsList = z.infer<typeof liveCredentialsListSchema>;

export const livePermissionsInputSchema = z.strictObject({
  mcpAccessMode: mcpAccessModeSchema.optional(),
  allowGitWrite: z.boolean().optional(),
  allowFileWrite: z.boolean().optional(),
  allowFileDelete: z.boolean().optional(),
  allowBrowser: z.boolean().optional(),
  allowedRootPrefixes: allowedRootPrefixesSchema.optional(),
}).refine(v => Object.keys(v).length > 0);
export type LivePermissionsInput = z.infer<typeof livePermissionsInputSchema>;

export const bindLiveCredentialLoginSchema = z.strictObject({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(512),
  mcpAccessMode: mcpAccessModeSchema.default('readonly'),
});
export type BindLiveCredentialLogin = z.input<typeof bindLiveCredentialLoginSchema>;

export const bindLiveCredentialMfaSchema = z.strictObject({
  mfaToken: z.string().min(1).max(2048),
  code: z.string().min(1).max(64),
  method: z.enum(['totp', 'backup', 'recovery']).default('totp'),
  mcpAccessMode: mcpAccessModeSchema.default('readonly'),
});
export type BindLiveCredentialMfa = z.input<typeof bindLiveCredentialMfaSchema>;

export const bindLiveCredentialTokenSchema = z.strictObject({
  token: z.string().min(8).max(4096),
  mcpAccessMode: mcpAccessModeSchema.default('readonly'),
});
export type BindLiveCredentialToken = z.input<typeof bindLiveCredentialTokenSchema>;

export const bindLiveCredentialResponseSchema = z.union([
  z.strictObject({
    status: z.literal('bound'),
    credential: liveCredentialPublicSchema,
  }),
  z.strictObject({
    status: z.literal('mfa_required'),
    mfaToken: z.string().min(1).max(2048),
    methods: z.array(z.string().max(32)).max(8),
  }),
  z.strictObject({
    status: z.literal('failed'),
    errorCode: z.string().max(64),
    errorDetail: z.string().max(240),
  }),
]);
export type BindLiveCredentialResponse = z.infer<typeof bindLiveCredentialResponseSchema>;

export const testLiveCredentialResponseSchema = z.strictObject({
  ok: z.boolean(),
  status: liveCredentialStatusSchema,
  errorCode: z.string().max(64).nullable(),
  errorDetail: z.string().max(240).nullable(),
  credential: liveCredentialPublicSchema,
});
export type TestLiveCredentialResponse = z.infer<typeof testLiveCredentialResponseSchema>;

export const mcpSettingsSchema = z.strictObject({
  writeEnabled: z.boolean(),
  gitWriteEnabled: z.boolean(),
  fileWriteEnabled: z.boolean(),
  fileDeleteEnabled: z.boolean(),
  browserEnabled: z.boolean(),
  healthCheckIntervalMs: z.number().int().min(60_000).max(7 * 24 * 3600 * 1000),
});
export type McpSettings = z.infer<typeof mcpSettingsSchema>;

export const updateMcpSettingsSchema = mcpSettingsSchema.partial().refine(v => Object.keys(v).length > 0);
export type UpdateMcpSettings = z.infer<typeof updateMcpSettingsSchema>;

export const mcpAuditLogSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  at: timeSchema,
  actor: z.string().max(128),
  tool: z.string().max(64),
  action: z.string().max(64).nullable(),
  instanceId: z.string().max(64).nullable(),
  targetId: z.string().max(128).nullable(),
  permissionTier: z.string().max(32).nullable(),
  ok: z.boolean(),
  errorCode: z.string().max(64).nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  detail: z.string().max(240).nullable(),
});
export type McpAuditLog = z.infer<typeof mcpAuditLogSchema>;

export const mcpAuditLogsSchema = z.strictObject({
  items: z.array(mcpAuditLogSchema),
});
export type McpAuditLogs = z.infer<typeof mcpAuditLogsSchema>;

export const mcpAuditQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  instanceId: z.uuid().optional(),
});
