export const PROTOCOL_VERSION = 1 as const;
export const LIMITS = Object.freeze({ summaries: 10_000, snapshotBytes: 16 * 1024 * 1024, hostPages: 500, pageSize: 100, collectMs: 90_000, runMs: 120_000, freshMs: 120_000, lostMs: 180_000, pairingMs: 600_000, intervalMs: 30_000, heartbeatIdleMs: 60_000 });
/** Default card preview per group. Configurable per request, never above LIMITS.pageSize. */
export const SESSION_GROUP_PREVIEW = 6;
export const CSRF_HEADER = 'X-CSRF-Token';
export const HEARTBEAT_ROUTE = '/api/connector/heartbeat' as const;
const instance = (id: string) => `/api/instances/${encodeURIComponent(id)}`;
const instanceWithGateway = (id: string) => `/api/instances/${encodeURIComponent(id)}/with-gateway`;
const run = (id: number) => `/api/connector/runs/${id}`;
const gatewayRoute = (subdomain: string) => `/api/gateway/routes/${encodeURIComponent(subdomain)}`;
const liveCredential = (id: string) => `/api/live-credentials/${encodeURIComponent(id)}`;
export const routes = Object.freeze({
  login: '/api/auth/login', me: '/api/auth/me', logout: '/api/auth/logout',
  instances: '/api/instances', instancesWithGateway: '/api/instances/with-gateway', instance, instanceWithGateway, pairing: (id: string) => `${instance(id)}/pairing`, revoke: (id: string) => `${instance(id)}/revoke`,
  overview: '/api/overview', sessions: '/api/sessions', projects: '/api/projects', changes: '/api/changes', changesWithInstances: '/api/changes?instances=1',
  // Additive read-only projections. Kept as separate endpoints so the strict legacy shapes stay unchanged.
  instanceActivity: '/api/instance-activity', sessionGroups: '/api/session-groups', pluginPackage: '/api/plugin-package',
  // Optional same-site subdomain proxy gateway management (disabled unless configured on the server).
  gateway: '/api/gateway', gatewayRoute, gatewayProbeTls: '/api/gateway/probe-tls',
  // Native live-access credential & MCP governance routes (additive; separate from summary sync credentials).
  liveCredentials: '/api/live-credentials', liveCredential,
  liveCredentialLogin: (id: string) => `${liveCredential(id)}/login`,
  liveCredentialMfa: (id: string) => `${liveCredential(id)}/mfa`,
  liveCredentialToken: (id: string) => `${liveCredential(id)}/token`,
  liveCredentialTest: (id: string) => `${liveCredential(id)}/test`,
  liveCredentialPermissions: (id: string) => `${liveCredential(id)}/permissions`,
  mcpSettings: '/api/mcp/settings',
  mcpAuditLogs: '/api/mcp/audit-logs',
  pair: '/api/connector/pair', runs: '/api/connector/runs', heartbeat: HEARTBEAT_ROUTE, snapshot: (id: number) => `${run(id)}/snapshot`, failed: (id: number) => `${run(id)}/failed`,
});
