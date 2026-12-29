import { useCallback, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  instanceSchema,
  pairingSchema,
  routes,
  type CreateInstance,
  type GatewayRouteSaveInput,
  type Instance,
  type Pairing,
  type UpdateInstance,
} from '@nf-hub/protocol';
import { ConnectionPathGuide } from '../components/ConnectionPathGuide';
import { ConnectionPill, EmptyState, ErrorBanner, Modal, PageHeading } from '../components/Common';
import { isHttpUrl, isLoopbackHttp } from '../components/httpFrontAddress';
import { Icon } from '../components/Icon';
import { InstanceEditor } from '../components/InstanceEditor';
import { PairingDialog } from '../components/PairingDialog';
import { useAppState } from '../hooks/useAppState';
import { useGateway, useMinuteNow, usePluginPackage } from '../hooks/useData';
import { api } from '../lib/api';
import { ApiError } from '../lib/errors';
import {
  absoluteTime,
  connectorVersionLabel,
  countLabel,
  embedStatusLabel,
  nfVersionLabel,
  relativeTime,
  scopeLabel,
} from '../lib/format';
import { navigate, reloadDocument } from '../lib/navigation';

type PairState = { instanceId: string; alias: string; browserBaseUrl: string; generation: number; pairing: Pairing };
type Confirmation = { kind: 'revoke' | 'delete'; instance: Instance };
export function ConnectionsPage({
  instances,
  loading,
  unavailable = false,
  centerUnknown = false,
  lastConfirmedAt = null,
}: {
  instances: Instance[];
  loading: boolean;
  unavailable?: boolean;
  centerUnknown?: boolean;
  lastConfirmedAt?: number | null;
}) {
  const { revision, removedInstance, resetInstance } = useAppState();
  const client = useQueryClient();
  const gatewayQuery = useGateway();
  const gateway = gatewayQuery.data;
  const pluginPackageQuery = usePluginPackage();
  const now = useMinuteNow();
  const [editor, setEditor] = useState<Instance | 'new' | null>(null);
  const [pair, setPair] = useState<PairState | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [removeGatewayOnDelete, setRemoveGatewayOnDelete] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<unknown>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const closeEditor = useCallback(() => setEditor(null), []);
  const closePair = useCallback(() => setPair(null), []);
  const closeConfirm = useCallback(() => { if (!confirmBusy) setConfirmation(null); }, [confirmBusy]);
  const gatewayRouteFor = (url: string) => gateway?.enabled ? gateway.routes.find(r => r.publicUrl === url) : undefined;
  const refreshGateway = useCallback(async () => {
    await client.invalidateQueries({ queryKey: ['private', revision, 'gateway'] });
  }, [client, revision]);
  useEffect(() => {
    if (!pair) return;
    const item = instances.find(instance => instance.id === pair.instanceId);
    if (item && item.generation >= pair.generation && (item.generation > pair.generation || item.connection === 'connected' || item.connection === 'lost' || item.connection === 'revoked')) setPair(null);
  }, [instances, pair]);
  useEffect(() => { if (removedInstance) setPair(value => value?.instanceId === removedInstance.id ? null : value); }, [removedInstance]);

  const save = async (value: CreateInstance | UpdateInstance, gatewayRoute?: GatewayRouteSaveInput | null) => {
    const original = editor && editor !== 'new' ? editor : null;
    const useCombined = gatewayRoute !== undefined && gatewayRoute !== null;
    const targetPath = original
      ? (useCombined ? routes.instanceWithGateway(original.id) : routes.instance(original.id))
      : (useCombined ? routes.instancesWithGateway : routes.instances);
    const body = useCombined ? { instance: value, gatewayRoute } : value;
    const result = await api.request(targetPath, instanceSchema, { method: original ? 'PATCH' : 'POST', body });
    if (!result.data) throw new ApiError('INVALID_RESPONSE');
    if (!original || original.browserBaseUrl !== result.data.browserBaseUrl) {
      reloadDocument({ view: 'connections', instanceId: result.data.id });
      return;
    }
    await Promise.all([
      client.invalidateQueries({ queryKey: ['private', revision, 'instances'] }),
      client.invalidateQueries({ queryKey: ['private', revision, 'gateway'] }),
    ]);
    setEditor(null);
  };
  const verifyEmbed = async (instance: Instance) => {
    setError(null); setBusyId(instance.id);
    try {
      await api.request(routes.instance(instance.id), instanceSchema, { method: 'PATCH', body: { embedStatus: 'verified' } });
      await client.invalidateQueries({ queryKey: ['private', revision, 'instances'] });
    } catch (reason) {
      setError(reason);
    } finally {
      setBusyId(null);
    }
  };
  const generatePair = async (instance: Instance) => {
    setError(null); setBusyId(instance.id);
    try {
      const result = await api.request(routes.pairing(instance.id), pairingSchema, { method: 'POST' });
      if (!result.data) throw new ApiError('INVALID_RESPONSE');
      setPair({ instanceId: instance.id, alias: instance.alias, browserBaseUrl: instance.browserBaseUrl, generation: instance.generation + 1, pairing: result.data });
      await client.invalidateQueries({ queryKey: ['private', revision] });
    } catch (reason) { setError(reason); } finally { setBusyId(null); }
  };
  const confirm = async () => {
    if (!confirmation) return;
    setConfirmError(null); setConfirmBusy(true);
    const { instance, kind } = confirmation;
    const matchedRoute = kind === 'delete' ? gatewayRouteFor(instance.browserBaseUrl) : undefined;
    try {
      if (kind === 'delete') {
        const query = removeGatewayOnDelete && matchedRoute ? '?removeGatewayRoute=1' : '';
        await api.request(`${routes.instance(instance.id)}${query}`, instanceSchema, { method: 'DELETE' });
        if (removeGatewayOnDelete && matchedRoute) await refreshGateway();
      } else {
        await api.request(routes.revoke(instance.id), instanceSchema, { method: 'POST' });
      }
      await client.invalidateQueries({ queryKey: ['private', revision] });
      setPair(null);
      resetInstance(instance.id);
      setConfirmation(null);
    } catch (reason) {
      // Do not treat failed deletion or route cleanup as succeeded; surface error and allow retry.
      setConfirmError(reason);
    } finally { setConfirmBusy(false); }
  };
  const ask = (kind: Confirmation['kind'], instance: Instance) => { setConfirmError(null); setRemoveGatewayOnDelete(true); setConfirmation({ kind, instance }); };

  return <div className="page connections-page"><PageHeading eyebrow="连接与授权" title="连接管理" description="管理实例入口与只读摘要授权，两项状态独立验证。" action={<button className="button primary" onClick={() => setEditor('new')}><Icon name="plus" />添加实例</button>} />
    <div className="connection-intro"><div className="intro-icon"><Icon name="link" size={22} /></div><div><strong>新接入从空范围开始</strong><p>添加实例 → 在 NF 启用 / 激活插件 → 填入中心地址与一次性码 → 选择发布范围 → 等待摘要 → 配置嵌入信任。</p></div><span className="pill neutral">只读摘要</span></div>
    <ConnectionPathGuide />
    {centerUnknown && (
      <div className="notice" role="status">
        <div>
          <strong>中心状态未知</strong>
          {lastConfirmedAt !== null
            ? ` · 上次确认 ${relativeTime(lastConfirmedAt, now)}（${absoluteTime(lastConfirmedAt)}），网络恢复后将自动刷新中心最新状态。`
            : ' · 正在重新确认中心最新状态。'}
        </div>
      </div>
    )}
    {gateway?.pendingRecoveries && gateway.pendingRecoveries.length > 0 && (
      <div className="notice notice-warning" role="alert">
        <div>
          <strong>存在 {gateway.pendingRecoveries.length} 项同域代理配置待恢复</strong>
          {' · '}子域名：{gateway.pendingRecoveries.map(item => item.subdomain).join('、')}。检测到并发修改而停止自动覆盖，请核对对应实例入口与网关路由。
        </div>
      </div>
    )}
    <ErrorBanner error={error} />
    {loading ? <div className="loading-state" role="status">正在读取连接配置…</div> : unavailable ? <section className="panel"><EmptyState title="无法读取中心状态" detail="请确认中心服务可访问，并通过上方错误提示重试。未读取到数据不代表没有配置实例。" /></section> : !instances.length ? <section className="panel"><EmptyState title="还没有配置实例" detail="先填写你在浏览器使用的 NF 地址，再到 NF 插件中完成配对。中心与 NF 使用不同主机名。" action={<button className="button primary" onClick={() => setEditor('new')}><Icon name="plus" />添加第一台实例</button>} /></section> : <div className="connection-grid">{instances.map(instance => <article className="panel connection-card" key={instance.id}>
      <div className="connection-card-heading"><span className="instance-avatar" style={{ backgroundColor: instance.color }}>{instance.alias.slice(0, 1)}</span><div><h2>{instance.alias}{instance.favorite && <span className="favorite-label">收藏</span>}</h2><span>{instance.group || '未分组'}</span></div><ConnectionPill instance={instance} centerUnknown={centerUnknown} /></div>
      <div className="connection-url" title={instance.browserBaseUrl}>{instance.browserBaseUrl}</div>
      {(() => {
        const route = gatewayRouteFor(instance.browserBaseUrl);
        if (!route) return null;
        const tlsLabel = route.tlsMode === 'pinned' ? '固定 CA' : route.tlsMode === 'system' ? '公信 TLS' : '内网 HTTP';
        return <div className="gateway-route-badge" title={`上游 ${route.upstreamUrl} · ${tlsLabel}`}><span>同域代理</span><code>{route.upstreamUrl}</code><small>{tlsLabel}</small></div>;
      })()}
      <dl className="connection-details">
        <div><dt>已同步会话</dt><dd>{instance.sessionCount === null ? '未知' : countLabel(instance.sessionCount)}</dd></div>
        <div><dt>最近完整同步</dt><dd title={absoluteTime(instance.lastSuccessAt)}><span>{relativeTime(instance.lastSuccessAt, now)}</span>{instance.lastSuccessAt !== null && <small style={{ display: 'block', opacity: 0.72, fontSize: '0.78em' }}>{absoluteTime(instance.lastSuccessAt)}</small>}</dd></div>
        <div><dt>最近认证联络</dt><dd title={absoluteTime(instance.lastContactAt)}><span>{relativeTime(instance.lastContactAt, now)}</span>{instance.lastContactAt !== null && <small style={{ display: 'block', opacity: 0.72, fontSize: '0.78em' }}>{absoluteTime(instance.lastContactAt)}</small>}</dd></div>
        <div><dt>原站嵌入</dt><dd>{embedStatusLabel(instance)}{(instance.embedStatus === 'unverified' || instance.embedVerificationBasis === 'legacy') && <button type="button" className="text-button" style={{ marginLeft: 6 }} disabled={busyId === instance.id} onClick={() => { void verifyEmbed(instance); }}>确认已验证</button>}</dd></div>
      </dl>
      <div className="scope-box"><div><span>发布范围</span><small>只读 · 在 NF 插件中选择</small></div><strong>{scopeLabel(instance.scope)}</strong>{instance.scope.mode === 'projects' && <details><summary>查看已选项目 ID</summary><p>{instance.scope.projectIds.join('、') || '仅独立会话'}</p></details>}{instance.scope.mode === 'sessions' && <details><summary>查看已选会话 ID</summary><p>{instance.scope.sessionIds.join('、')}</p></details>}</div>
      {instance.lastError && <div className="notice notice-warning">摘要同步失败 · {instance.lastError}。旧快照仅供参考，请在 NF 插件中检查并重试。</div>}
      {isHttpUrl(instance.browserBaseUrl) && <div className="notice notice-warning">{isLoopbackHttp(instance.browserBaseUrl) ? '此地址是回环 HTTP，仅本机可访问；其他电脑或手机需改为 HTTPS 入口。' : '此地址是 HTTP，浏览器会按混合内容阻止。请为设备部署独立 HTTPS 前置后改为填写前置的 HTTPS 地址。'}</div>}
      <div className="connection-meta"><span>授权代次 {instance.generation}</span><span>{connectorVersionLabel(instance)} · {nfVersionLabel(instance)}</span></div>
      <div className="connection-card-actions"><button className="button secondary small" onClick={() => navigate({ view: 'workbench', instanceId: instance.id })}><Icon name="screen" size={16} />进入工作台</button><button className="text-button" onClick={() => setEditor(instance)}>编辑</button><span className="action-spacer" /><button className="text-button" disabled={busyId === instance.id || instance.connection === 'connected' || instance.connection === 'lost'} title={instance.connection === 'connected' || instance.connection === 'lost' ? '已配对，须先撤销旧授权' : undefined} onClick={() => { void generatePair(instance); }}>{busyId === instance.id ? '正在生成…' : '生成配对码'}</button><button className="text-button danger-text" onClick={() => ask('revoke', instance)}>撤销</button><button className="text-button danger-text" onClick={() => ask('delete', instance)}>删除</button></div>
    </article>)}</div>}
    <section className="connection-help"><h2>连接状态说明</h2><div><p><strong>上报与嵌入分开验证</strong>插件能上报不代表浏览器可以嵌入。NF 的 allowedOrigins 是 CSP 和部分 CORS 的明确允许列表，不自动授予摘要发布权限；应精确允许正式工作台 origin（嵌入）与设备自身 HTTPS 入口 origin（登录与页面会话），不使用通配符。</p><p><strong>暂停不等于撤销</strong>停用、卸载或暂停 NF 插件只停止发送，不会撤销中心的旧授权。缩小范围、更换配对时，请先在此撤销，再回到插件重新配对。</p><p><strong>撤销不删除原 NF 会话</strong>撤销会废止旧令牌并清除中心摘要；删除还会移除中心的实例配置。两者都不修改原站会话。</p></div></section>
    {editor && <InstanceEditor instance={editor === 'new' ? undefined : editor} instances={instances} gateway={gateway} onClose={closeEditor} onSave={save} onGatewayChange={refreshGateway} />}
    {pair && <PairingDialog alias={pair.alias} pairing={pair.pairing} browserBaseUrl={pair.browserBaseUrl} pluginPackage={pluginPackageQuery.data} onClose={closePair} />}
    {confirmation && <Modal title={confirmation.kind === 'delete' ? '删除实例？' : '撤销中心授权？'} onClose={closeConfirm}><div className="form-stack"><p>实例：<strong>{confirmation.instance.alias}</strong></p><div className="notice notice-warning">{confirmation.kind === 'delete' ? '将删除中心的实例配置、配对授权及会话摘要。' : '将立即废止旧令牌和配对码，移除中心旧摘要；重新接入需要新配对码。'}<strong>不会删除或修改原 NF 会话。</strong></div>{confirmation.kind === 'delete' && gatewayRouteFor(confirmation.instance.browserBaseUrl) && <label className="check-label"><input type="checkbox" checked={removeGatewayOnDelete} onChange={event => setRemoveGatewayOnDelete(event.target.checked)} />同时移除同域代理路由（{gatewayRouteFor(confirmation.instance.browserBaseUrl)!.hostname}）</label>}<p className="muted">已展示、截图或外部备份的内容无法追回。停用插件与中心撤销是不同操作。</p><ErrorBanner error={confirmError} /><div className="modal-actions"><button className="button secondary" disabled={confirmBusy} onClick={closeConfirm}>取消</button><button className="button danger" disabled={confirmBusy} onClick={() => { void confirm(); }}>{confirmBusy ? '正在处理…' : confirmation.kind === 'delete' ? '确认删除实例' : '确认撤销授权'}</button></div></div></Modal>}
  </div>;
}
