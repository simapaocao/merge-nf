import type { Instance, PublishScope, SessionRow, SessionStatus } from '@nf-hub/protocol';

export const statusLabels: Record<SessionStatus, string> = { working: '运行中', waiting: '等待中', idle: '空闲', archived: '已归档', unknown: '未知' };
export const embedLabels = { unverified: '待验证', verified: '已人工验证', blocked: '嵌入受阻' } as const;
export type StatusTone = 'good' | 'warning' | 'neutral';
export type InstanceStatusOptions = { centerUnknown?: boolean };
export type InstanceStatusPresentation = {
  label: string;
  tabUnavailableLabel: string;
  tone: StatusTone;
  online: boolean;
  allowLiveCounts: boolean;
};

export function countLabel(value: number | null | undefined) { return value == null ? '—' : value.toLocaleString('zh-CN'); }
export function absoluteTime(value: number | null | undefined): string {
  return value == null ? '尚无记录' : new Date(value).toLocaleString('zh-CN', { hour12: false });
}
export function relativeTime(value: number | null | undefined, now = Date.now()): string {
  if (value == null) return '—';
  const seconds = Math.max(0, Math.floor((now - value) / 1000));
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)} 天前`;
  return new Date(value).toLocaleDateString('zh-CN');
}

/**
 * Single source of truth for instance status across Connection cards, Workbench tabs, Sidebar, and Overview.
 * Priority (top to bottom):
 * 1. Revoked / Unpaired
 * 2. Center status unknown (when browser lost confirmation of Hub state)
 * 3. Contact lost (>180s without base report or heartbeat — never labelled as "设备离线" / "离线")
 * 4. Sync failed (`lastError` present — never shows green dot even if previous snapshot is <120s fresh or never synced)
 * 5. Waiting for first sync (`freshness === 'never'` and no error)
 * 6. Summary stale (`connection === 'connected'` and `freshness === 'stale'`)
 * 7. Data valid (`connection === 'connected'`, `freshness === 'fresh'`, no error)
 */
export function presentInstanceStatus(
  instance: Pick<Instance, 'connection' | 'freshness' | 'lastError'>,
  options?: InstanceStatusOptions,
): InstanceStatusPresentation {
  if (instance.connection === 'revoked') {
    return { label: '已撤销', tabUnavailableLabel: '已撤销', tone: 'neutral', online: false, allowLiveCounts: false };
  }
  if (instance.connection === 'unpaired') {
    return { label: '未配对', tabUnavailableLabel: '未配对', tone: 'neutral', online: false, allowLiveCounts: false };
  }
  if (options?.centerUnknown) {
    return { label: '中心状态未知', tabUnavailableLabel: '中心状态未知', tone: 'neutral', online: false, allowLiveCounts: false };
  }
  if (instance.connection === 'lost') {
    return { label: '上报失联', tabUnavailableLabel: '上报失联', tone: 'warning', online: false, allowLiveCounts: false };
  }
  if (instance.lastError) {
    return { label: '同步失败', tabUnavailableLabel: '同步失败', tone: 'warning', online: false, allowLiveCounts: false };
  }
  if (instance.freshness === 'never') {
    return { label: '等待首次同步', tabUnavailableLabel: '等待首次同步', tone: 'neutral', online: false, allowLiveCounts: false };
  }
  if (instance.freshness === 'stale') {
    return { label: '摘要已过期', tabUnavailableLabel: '摘要已过期', tone: 'warning', online: false, allowLiveCounts: false };
  }
  return { label: '数据有效', tabUnavailableLabel: '暂无数据', tone: 'good', online: true, allowLiveCounts: true };
}

export function connectionLabel(
  instance: Pick<Instance, 'connection' | 'freshness' | 'lastError'>,
  options?: InstanceStatusOptions,
): string {
  return presentInstanceStatus(instance, options).label;
}

export function embedStatusLabel(instance: Pick<Instance, 'embedStatus' | 'embedVerificationBasis'>): string {
  if (instance.embedStatus === 'verified' && instance.embedVerificationBasis === 'legacy') {
    return '历史验证，待复核';
  }
  return embedLabels[instance.embedStatus];
}

export function connectorVersionLabel(
  instance: Pick<Instance, 'connectorVersion' | 'connectorVersionSource'>,
): string {
  if (!instance.connectorVersion) return '插件 未上报';
  if (instance.connectorVersionSource === 'heartbeat') return `插件 ${instance.connectorVersion}`;
  return `配对时插件版本 ${instance.connectorVersion}`;
}

export function nfVersionLabel(instance: Pick<Instance, 'nfVersion'>): string {
  return instance.nfVersion ? `NF ${instance.nfVersion}` : 'NF 未上报';
}
export function scopeLabel(scope: PublishScope): string {
  if (scope.mode === 'none') return '未发布（范围为空）';
  const archived = scope.includeArchived ? '，含归档' : '，不含归档';
  if (scope.mode === 'all') return `全部已选范围${archived}`;
  if (scope.mode === 'sessions') return `${scope.sessionIds.length} 个指定会话${archived}`;
  return `${scope.projectIds.length} 个项目${scope.includeStandalone ? '及独立会话' : ''}${archived}`;
}
export function sessionKey(row: Pick<SessionRow, 'instanceId' | 'id'>): string { return JSON.stringify([row.instanceId, row.id]); }
export function projectLabel(row: Pick<SessionRow, 'projectId' | 'projectName'>): string {
  return row.projectId === null ? '独立会话' : (row.projectName || row.projectId);
}
export function sortedInstances(items: readonly Instance[]): Instance[] {
  return [...items].sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.order - b.order || a.alias.localeCompare(b.alias, 'zh-CN') || a.id.localeCompare(b.id));
}
export function emptySessionMessage(hasInstances: boolean, filtered: boolean): { title: string; detail: string } {
  if (!hasInstances) return { title: '先接入一台 NF', detail: '添加实例并启用摘要插件后，这里会展示你明确授权发布的会话。' };
  if (filtered) return { title: '没有匹配的会话', detail: '试试调整搜索条件、实例或项目筛选。' };
  return { title: '暂时没有已同步会话', detail: '未首次同步与成功同步的空列表不同；请在连接管理中检查范围和同步状态。' };
}
