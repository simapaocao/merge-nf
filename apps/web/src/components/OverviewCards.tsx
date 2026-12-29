import type { Instance, Overview } from '@nf-hub/protocol';
import { useMinuteNow, useOverview } from '../hooks/useData';
import { absoluteTime, countLabel, presentInstanceStatus, relativeTime } from '../lib/format';
import { ErrorBanner } from './Common';

export function OverviewCardsView({
  overview: rawOverview,
  instances = [],
  centerUnknown = false,
  lastConfirmedAt = null,
  now = Date.now(),
}: {
  overview?: Overview;
  instances?: readonly Instance[];
  centerUnknown?: boolean;
  lastConfirmedAt?: number | null;
  now?: number;
}) {
  const failedCount = instances.filter(item => presentInstanceStatus(item, { centerUnknown }).label === '同步失败').length;
  const overview: Partial<Overview> | undefined = centerUnknown
    ? (instances.length || rawOverview?.configuredInstances !== undefined
        ? { configuredInstances: instances.length || rawOverview?.configuredInstances }
        : undefined)
    : rawOverview;
  return <>
    {centerUnknown && (
      <div className="notice" role="status">
        <div>
          <strong>中心状态未知</strong>
          {lastConfirmedAt !== null
            ? ` · 上次确认 ${relativeTime(lastConfirmedAt, now)}（${absoluteTime(lastConfirmedAt)}），恢复连接前暂不展示实时计数。`
            : ' · 正在尝试重新确认中心最新状态，暂不展示实时计数。'}
        </div>
      </div>
    )}
    <section className="overview-grid" aria-label="已同步范围统计" title="全部已同步会话">
      <div className="metric-card">
        <span>已配置实例</span>
        <strong>{countLabel(overview?.configuredInstances)}</strong>
        <div>
          已连接 <b>{countLabel(overview?.connectedInstances)}</b><i />有效 <b>{countLabel(overview?.freshInstances)}</b>
          {!centerUnknown && failedCount > 0 && <><i />同步失败 <b>{countLabel(failedCount)}</b></>}
        </div>
      </div>
      <div className="metric-card"><span title="仅含已授权且最近同步成功的新鲜摘要">有效会话</span><strong title="未提供、同步失败或已过期时显示 —">{countLabel(overview?.freshCounts?.total)}</strong></div>
      <div className="metric-card accent"><span title="仅统计基础主状态"><span className="status-dot" />运行中</span><strong>{countLabel(overview?.freshCounts?.working)}</strong><div title="等待中不表示需人工处理">等待中 <b>{countLabel(overview?.freshCounts?.waiting)}</b><i />空闲 <b>{countLabel(overview?.freshCounts?.idle)}</b></div></div>
      <div className="metric-card"><span title="分别统计过期和失联实例">过期 / 失联</span><strong>{countLabel(overview?.staleInstances)}<small> / </small>{countLabel(overview?.lostInstances)}</strong><div title="不计入当前运行">旧快照 <b>{countLabel(overview?.staleSessions)}</b></div></div>
    </section>
  </>;
}

export function OverviewCards({ instances = [], centerUnknown = false, lastConfirmedAt = null }: { instances?: readonly Instance[]; centerUnknown?: boolean; lastConfirmedAt?: number | null } = {}) {
  const query = useOverview();
  const now = useMinuteNow();
  return <>
    <ErrorBanner error={query.error} retry={() => { void query.refetch(); }} />
    <OverviewCardsView overview={query.data} instances={instances} centerUnknown={centerUnknown} lastConfirmedAt={lastConfirmedAt} now={now} />
  </>;
}
