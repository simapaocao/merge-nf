import { useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  createInstanceSchema, gatewaySubdomainSchema, normalizeBrowserBaseUrl,
  probeTlsResponseSchema, routes, updateInstanceSchema,
  type CreateInstance, type GatewayRoute, type GatewayRouteSaveInput, type GatewayState, type Instance, type ProbeTlsResponse, type UpdateInstance,
} from '@nf-hub/protocol';
import { api } from '../lib/api';
import { ErrorBanner, Modal } from './Common';
import { HttpAccessGuide } from './HttpAccessGuide';
import { addressChange, httpsFrontSuggestion, isHttpUrl, isLoopbackHttp, urlHostname } from './httpFrontAddress';

const GENERIC_ADDRESS_ERROR = '访问地址必须是无账号、查询参数或片段的独立 HTTPS 地址；NF 主机名不能与中心相同。回环开发可使用不同主机名的 HTTP 地址。';
const CERT_PEM_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

export function parseCaCertificateBytes(bytes: Uint8Array): { pem: string; count: number } | { error: string } {
  if (!bytes.length || bytes.length > 65536) return { error: '证书文件为空或超过 64KB 上限。' };
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (PRIVATE_KEY_RE.test(text)) return { error: '检测到私钥文件，请勿导入私钥；只需导入 CA 根证书（.crt / .pem / .cer）。' };
  const pemBlocks = text.match(CERT_PEM_RE);
  if (pemBlocks && pemBlocks.length > 0) {
    if (pemBlocks.length > 5) return { error: '单次最多导入 5 张串联证书。' };
    return { pem: `${pemBlocks.map(b => b.trim()).join('\n')}\n`, count: pemBlocks.length };
  }
  // Support binary X.509 DER (.der / .cer / .crt) starting with ASN.1 SEQUENCE tag 0x30
  if (bytes[0] === 0x30 && bytes.length >= 64) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
    const b64 = btoa(bin).match(/.{1,64}/g)?.join('\n') ?? '';
    return { pem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`, count: 1 };
  }
  return { error: '未能识别为有效的 X.509 证书（支持 PEM 文本或 DER 二进制 .crt / .pem / .cer / .der）。' };
}

function suggestNextSubdomain(
  routesList: readonly GatewayRoute[],
  baseDomain?: string | null,
  instances?: readonly Instance[],
): string {
  const used = new Set(routesList.map(r => r.subdomain));
  if (baseDomain && instances) {
    const suffix = `.${baseDomain}`;
    for (const inst of instances) {
      const host = urlHostname(inst.browserBaseUrl);
      if (host.endsWith(suffix)) used.add(host.slice(0, -suffix.length));
    }
  }
  for (let i = 3; i < 99; i++) {
    const cand = `nf${i}`;
    if (!used.has(cand)) return cand;
  }
  return 'nf-new';
}

function formatFingerprint(hex: string): string {
  return hex.toUpperCase().match(/.{1,4}/g)?.join(' ') ?? hex;
}

export function resolveGatewaySubdomainConflict(params: {
  subdomain: string;
  baseDomain: string | null | undefined;
  routesList: readonly GatewayRoute[];
  instances: readonly Instance[];
  editingInstanceId?: string;
}): {
  kind: 'none' | 'owned-by-other' | 'unbound-route';
  route?: GatewayRoute;
  owner?: Pick<Instance, 'id' | 'alias'>;
} {
  const sub = params.subdomain.trim().toLowerCase();
  if (!sub || !params.baseDomain) return { kind: 'none' };
  const publicUrl = `https://${sub}.${params.baseDomain}`;
  const route = params.routesList.find(r => r.subdomain === sub);
  const ownerByUrl = params.instances.find(i => {
    if (i.id === params.editingInstanceId) return false;
    try { return new URL(i.browserBaseUrl).origin === publicUrl; } catch { return i.browserBaseUrl === publicUrl; }
  });
  if (ownerByUrl) return { kind: 'owned-by-other', route, owner: { id: ownerByUrl.id, alias: ownerByUrl.alias } };
  if (route?.boundInstanceId && route.boundInstanceId !== params.editingInstanceId) {
    const ownerById = params.instances.find(i => i.id === route.boundInstanceId);
    return { kind: 'owned-by-other', route, owner: { id: route.boundInstanceId, alias: ownerById?.alias ?? route.boundInstanceId } };
  }
  if (route && (!params.editingInstanceId || route.boundInstanceId !== params.editingInstanceId)) {
    const ownedBySelf = params.editingInstanceId
      ? params.instances.some(i => i.id === params.editingInstanceId && i.browserBaseUrl === publicUrl)
      : false;
    if (!ownedBySelf) return { kind: 'unbound-route', route };
  }
  return { kind: 'none' };
}

export function InstanceEditor({ instance, instances = [], gateway, onClose, onSave, onGatewayChange }: {
  instance?: Instance;
  instances?: readonly Instance[];
  gateway?: GatewayState;
  onClose: () => void;
  onSave: (value: CreateInstance | UpdateInstance, gatewayRoute?: GatewayRouteSaveInput | null) => Promise<void>;
  onGatewayChange?: () => Promise<void> | void;
}) {
  const gatewayEnabled = !!(gateway?.enabled && gateway.baseDomain);
  const existingRoute = useMemo(() => {
    if (!gatewayEnabled || !instance) return null;
    return gateway.routes.find(r => r.publicUrl === instance.browserBaseUrl) ?? null;
  }, [gatewayEnabled, gateway, instance]);

  const [mode, setMode] = useState<'gateway' | 'direct'>(() => (
    gatewayEnabled && (!instance || !!existingRoute) ? 'gateway' : 'direct'
  ));
  const [alias, setAlias] = useState(instance?.alias ?? '');
  const [group, setGroup] = useState(instance?.group ?? '');
  const [browserBaseUrl, setBrowserBaseUrl] = useState(instance?.browserBaseUrl ?? '');
  const [subdomain, setSubdomain] = useState(() => existingRoute?.subdomain ?? (gatewayEnabled ? suggestNextSubdomain(gateway.routes, gateway.baseDomain, instances) : ''));
  const [reuseUnbound, setReuseUnbound] = useState(false);
  const [upstreamUrl, setUpstreamUrl] = useState(() => existingRoute?.upstreamUrl ?? '');
  const [upstreamHostHeader, setUpstreamHostHeader] = useState(() => existingRoute?.upstreamHostHeader ?? '');
  const [tlsCaPem, setTlsCaPem] = useState('');
  const [importedCertName, setImportedCertName] = useState('');
  const [certImportError, setCertImportError] = useState('');
  const [certDragOver, setCertDragOver] = useState(false);
  const [keepExistingCa, setKeepExistingCa] = useState(() => existingRoute?.tlsMode === 'pinned');
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeTlsResponse | null>(null);
  const [probeError, setProbeError] = useState('');
  const [color, setColor] = useState(instance?.color ?? '#396B78');
  const [order, setOrder] = useState(String(instance?.order ?? 0));
  const [favorite, setFavorite] = useState(instance?.favorite ?? false);
  const [error, setError] = useState<unknown>(null);
  const [validation, setValidation] = useState('');
  const [busy, setBusy] = useState(false);
  const certFileInput = useRef<HTMLInputElement>(null);

  const importCaFile = async (file: File | undefined) => {
    if (!file) return;
    setCertImportError('');
    try {
      const parsed = parseCaCertificateBytes(new Uint8Array(await file.arrayBuffer()));
      if ('error' in parsed) {
        setCertImportError(parsed.error);
        return;
      }
      setTlsCaPem(parsed.pem);
      setKeepExistingCa(false);
      setImportedCertName(`${file.name}（${parsed.count} 张证书）`);
    } catch {
      setCertImportError('读取证书文件失败，请重试。');
    }
  };
  const onCertFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    void importCaFile(file);
  };
  const onCertDrop = (event: DragEvent) => {
    event.preventDefault();
    setCertDragOver(false);
    void importCaFile(event.dataTransfer.files?.[0]);
  };

  const normalizedSub = subdomain.trim().toLowerCase();
  const gatewayPublicUrl = gatewayEnabled && normalizedSub ? `https://${normalizedSub}.${gateway.baseDomain}` : '';
  const effectiveBrowserUrl = mode === 'gateway' && gatewayEnabled ? gatewayPublicUrl : browserBaseUrl;

  const change = addressChange(instance?.browserBaseUrl, effectiveBrowserUrl);
  const httpInput = mode === 'direct' && isHttpUrl(browserBaseUrl);
  const loopbackHttp = mode === 'direct' && isLoopbackHttp(browserBaseUrl);
  const needsFront = httpInput && !loopbackHttp;
  const suggestion = needsFront ? httpsFrontSuggestion(browserBaseUrl) : null;
  const originalHost = instance ? urlHostname(instance.browserBaseUrl) : '';
  const urlDirty = !!instance && effectiveBrowserUrl.trim() !== instance.browserBaseUrl;
  const upstreamTrim = upstreamUrl.trim();
  const upstreamIsHttps = /^https:\/\//i.test(upstreamTrim);
  const upstreamIsHttp = /^http:\/\//i.test(upstreamTrim);
  const subdomainConflict = gatewayEnabled && mode === 'gateway' && normalizedSub
    ? resolveGatewaySubdomainConflict({
        subdomain: normalizedSub,
        baseDomain: gateway.baseDomain,
        routesList: gateway.routes,
        instances,
        editingInstanceId: instance?.id,
      })
    : { kind: 'none' as const };

  const probeTls = async () => {
    setProbeError('');
    setProbeResult(null);
    if (!upstreamIsHttps) { setProbeError('请先填写 https:// 开头的上游地址再检测证书。'); return; }
    setProbing(true);
    try {
      const res = await api.request(routes.gatewayProbeTls, probeTlsResponseSchema, {
        method: 'POST',
        body: { upstreamUrl: upstreamTrim },
      });
      if (!res.data) { setProbeError('未能读取上游证书信息。'); return; }
      setProbeResult(res.data);
      if (res.data.trustedBySystem) {
        setTlsCaPem('');
        setKeepExistingCa(false);
      }
    } catch {
      setProbeError('无法连接该 HTTPS 上游或地址被安全策略拦截，请检查 VPN 连通性与端口。');
    } finally {
      setProbing(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError(null); setValidation('');
    let finalUrl = browserBaseUrl.trim();
    let gatewayRoutePayload: GatewayRouteSaveInput | null = null;

    if (mode === 'gateway' && gatewayEnabled) {
      if (!gatewaySubdomainSchema.safeParse(normalizedSub).success || normalizedSub === 'www') {
        setValidation('子域名仅支持小写字母、数字和短横线（1–32 位），且不能使用保留名（如 www）。');
        return;
      }
      if (subdomainConflict.kind === 'owned-by-other') {
        setValidation(`子域名 ${normalizedSub}.${gateway.baseDomain} 已被实例「${subdomainConflict.owner?.alias ?? '其他实例'}」占用，请更换其他子域名。`);
        return;
      }
      if (subdomainConflict.kind === 'unbound-route' && !reuseUnbound) {
        setValidation(`子域名 ${normalizedSub}.${gateway.baseDomain} 已存在未绑定的路由配置，请先显式勾选确认复用后再保存。`);
        return;
      }
      if (!upstreamIsHttps && !upstreamIsHttp) {
        setValidation('请填写 http:// 或 https:// 开头的上游 NF 地址（如 https://10.8.0.20:7778 或 https://nf.example.com）。');
        return;
      }
      finalUrl = `https://${normalizedSub}.${gateway.baseDomain}`;
      const matchedTargetRoute = existingRoute?.subdomain === normalizedSub ? existingRoute : subdomainConflict.route;
      gatewayRoutePayload = {
        subdomain: normalizedSub,
        upstreamUrl: upstreamTrim,
        ...(upstreamHostHeader.trim() ? { upstreamHostHeader: upstreamHostHeader.trim() } : upstreamHostHeader === '' && existingRoute?.upstreamHostHeader ? { upstreamHostHeader: null } : {}),
        ...(tlsCaPem.trim() ? { tlsCaPem: tlsCaPem.trim() } : { keepExistingCa }),
        ...(subdomainConflict.kind === 'unbound-route' ? { reuseUnbound: true } : {}),
        ...(matchedTargetRoute ? { expectedUpdatedAt: matchedTargetRoute.updatedAt } : {}),
      };
    }

    let normalized: string;
    try { normalized = normalizeBrowserBaseUrl(finalUrl, window.location.origin); }
    catch { setValidation(needsFront ? '当前地址是 HTTP，浏览器会按混合内容阻止，也不满足这里的 HTTPS 要求。请按下方路径为设备加独立 HTTPS 前置，再填写前置的 HTTPS 地址。' : GENERIC_ADDRESS_ERROR); return; }
    const value = { alias: alias.trim(), group: group.trim(), color, order: Number(order), favorite, browserBaseUrl: normalized };
    const result = (instance ? updateInstanceSchema : createInstanceSchema).safeParse(value);
    if (!result.success) { setValidation('请检查别名、分组、颜色和排序：别名不能为空，名称最多 80 字，排序须为 -1000000 到 1000000 的整数。'); return; }

    setBusy(true);
    try {
      await onSave(result.data, gatewayRoutePayload);
      if (gatewayRoutePayload) await onGatewayChange?.();
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  const submitBlocked = busy
    || (mode === 'gateway' && gatewayEnabled && subdomainConflict.kind === 'owned-by-other')
    || (mode === 'gateway' && gatewayEnabled && subdomainConflict.kind === 'unbound-route' && !reuseUnbound);

  return <Modal title={instance ? '编辑实例' : '添加实例'} onClose={onClose} wide><form className="form-stack" onSubmit={submit}>
    {change === 'add' && <div className="notice"><div><strong>新增设备</strong>保存后为这台设备生成一次性配对码，在设备插件的网页设置中填写中心地址与该码，完成一次配对。默认不发布任何摘要。</div></div>}
    {change === 'port' && <div className="notice"><div><strong>同一台设备，只修改 IP 或端口</strong>保存后原授权、配对码与发布范围保持不变，不需要重新配对。浏览器会按新地址加载页面，请在原站重新确认嵌入信任。</div></div>}
    {change === 'unchanged' && urlDirty && <div className="notice"><div><strong>同一台设备，只修改基路径</strong>保存后原授权、配对码与发布范围保持不变，不需要重新配对。浏览器会按新地址加载页面，请在原站重新确认嵌入信任。</div></div>}
    {change === 'host' && <div className="notice notice-warning"><div><strong>地址的主机名已改变{originalHost ? `（原为 ${originalHost}）` : ''}</strong>若仍是同一台设备、只换了 IP 或端口：直接保存，原授权与发布范围保持不变，不需要重新配对，保存后在原站重新确认嵌入信任。若换成另一台实际设备：先在连接管理中撤销原授权，再保存并生成新的配对码。调整发布范围或更换中心地址，同样先撤销再重新配对；撤销不会删除原站会话。</div></div>}
    <div className="form-columns"><label>实例别名<input autoComplete="off" placeholder="如：办公电脑" required maxLength={80} value={alias} onChange={event => setAlias(event.target.value)} /></label><label>分组<span className="optional">选填</span><input placeholder="如：开发环境" maxLength={80} value={group} onChange={event => setGroup(event.target.value)} /></label></div>
    {gatewayEnabled && <div className="gateway-mode-switch" role="radiogroup" aria-label="接入方式">
      <button type="button" className={mode === 'gateway' ? 'active' : ''} onClick={() => setMode('gateway')}>同域代理接入（推荐 · 手机 App 免重登）</button>
      <button type="button" className={mode === 'direct' ? 'active' : ''} onClick={() => setMode('direct')}>直接填写独立 HTTPS 地址</button>
    </div>}
    {mode === 'gateway' && gatewayEnabled ? <div className="gateway-box">
      <label>分配子域名
        <div className="gateway-sub-field">
          <input autoComplete="off" spellCheck={false} placeholder="nf4" required maxLength={32} value={subdomain} onChange={event => { setSubdomain(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '')); setReuseUnbound(false); }} />
          <span>.{gateway.baseDomain}</span>
        </div>
        <small>保存后自动分配入口 <code>{gatewayPublicUrl || `https://<子域名>.${gateway.baseDomain}`}</code>，无需改 DNS、Caddy 或重启服务。</small>
      </label>
      {subdomainConflict.kind === 'owned-by-other' && <div className="notice notice-error" role="alert">子域名 <code>{normalizedSub}.{gateway.baseDomain}</code> 已被实例「{subdomainConflict.owner?.alias ?? '其他实例'}」占用，无法覆盖其他实例的入口，请更换子域名。</div>}
      {subdomainConflict.kind === 'unbound-route' && subdomainConflict.route && <div className="notice notice-warning"><div>子域名 <code>{subdomainConflict.route.hostname}</code> 已存在未绑定的路由（当前指向 <code>{subdomainConflict.route.upstreamUrl}</code>），默认不会覆盖。<label className="check-label"><input type="checkbox" checked={reuseUnbound} onChange={event => setReuseUnbound(event.target.checked)} />显式确认复用并覆盖此未绑定路由</label></div></div>}
      <label>上游 NF 地址（支持公信 HTTPS / 自签 HTTPS / 内网 HTTP）
        <div className="gateway-upstream-row">
          <input type="url" spellCheck={false} autoComplete="off" placeholder="https://10.8.0.20:7778 或 https://nf.example.com 或 http://10.8.0.20:7778" required maxLength={2048} value={upstreamUrl} onChange={event => { setUpstreamUrl(event.target.value); setProbeResult(null); setProbeError(''); }} />
          {upstreamIsHttps && <div className="gateway-upstream-actions">
            <button type="button" className="button secondary small" disabled={probing} onClick={() => { void probeTls(); }}>{probing ? '检测中…' : '检测证书'}</button>
            <button type="button" className="button secondary small" onClick={() => certFileInput.current?.click()}>导入 CA 证书</button>
          </div>}
        </div>
        <input ref={certFileInput} type="file" hidden accept=".crt,.pem,.cer,.der,application/x-x509-ca-cert,application/pkix-cert" onChange={onCertFileChange} />
        <small>{upstreamIsHttp ? '内网 HTTP 上游将由本机网关转为同域 HTTPS 入口，原设备无需装证书。' : upstreamIsHttps ? '公信证书可直接保存；自签证书可点「检测证书」自动拉取，或直接「导入 CA 证书」文件（.crt / .pem / .cer / .der）。' : '填写目标 NF 实际监听地址（不要填 *.smpc.asia 自身）。'}</small>
      </label>
      {probeError && <div className="notice notice-error" role="alert">{probeError}</div>}
      {certImportError && <div className="notice notice-error" role="alert">{certImportError}</div>}
      {probeResult && <div className={`gateway-tls-card ${probeResult.trustedBySystem ? 'trusted' : 'untrusted'}`}>
        <div className="gateway-tls-head">
          <strong>{probeResult.trustedBySystem ? '公信 HTTPS 证书（系统已信任，可直接保存）' : '检测到自签 / 私有 CA 证书'}</strong>
          {!probeResult.trustedBySystem && <button type="button" className="button primary small" onClick={() => { setTlsCaPem(probeResult.pem); setKeepExistingCa(false); setImportedCertName(''); }}>{tlsCaPem === probeResult.pem ? '已选定固定' : '信任并固定此证书'}</button>}
        </div>
        <div className="gateway-tls-meta">
          <span>主题：{probeResult.subject || '—'}</span>
          <span>签发者：{probeResult.issuer || '—'}</span>
          <span>到期：{probeResult.validTo}</span>
          <code className="gateway-fingerprint">SHA-256: {formatFingerprint(probeResult.fingerprintSha256)}</code>
        </div>
      </div>}
      {upstreamIsHttps && !tlsCaPem && keepExistingCa && existingRoute?.tlsFingerprintSha256 && <div className="notice"><div><strong>当前已固定上游 CA 证书</strong><code>SHA-256: {formatFingerprint(existingRoute.tlsFingerprintSha256)}</code>（不重新检测或导入将保持现有固定证书）。</div></div>}
      {upstreamIsHttps && tlsCaPem && <div className="notice"><div><strong>已准备固定上游 CA 证书{importedCertName ? ` · ${importedCertName}` : ''}</strong>保存后将严格按该证书校验上游 TLS（不跳过校验）。<button type="button" className="text-button" onClick={() => { setTlsCaPem(''); setImportedCertName(''); setKeepExistingCa(false); }}>清除并改用公信证书</button></div></div>}
      <details className="gateway-advanced">
        <summary>高级选项（CA 证书文件导入 / 手动粘贴 PEM / 自定义上游 Host 头）</summary>
        <div className="gateway-advanced-body">
          <label>上游 Host 请求头<span className="optional">留空自动处理</span>
            <input spellCheck={false} autoComplete="off" placeholder="公网域名反代可填目标域名，内网 IP 留空即可" maxLength={255} value={upstreamHostHeader} onChange={event => setUpstreamHostHeader(event.target.value)} />
          </label>
          {upstreamIsHttps && <div
            className={`gateway-cert-drop${certDragOver ? ' over' : ''}`}
            onDragOver={event => { event.preventDefault(); setCertDragOver(true); }}
            onDragLeave={() => setCertDragOver(false)}
            onDrop={onCertDrop}
          >
            <div className="gateway-cert-drop-head">
              <span>上游 CA 根证书（支持导入文件、拖入文件或手动粘贴 PEM）</span>
              <button type="button" className="button secondary small" onClick={() => certFileInput.current?.click()}>选择证书文件</button>
            </div>
            <textarea rows={4} spellCheck={false} placeholder="点上方「选择证书文件」或直接把 .crt / .pem / .cer / .der 文件拖到这里，也可手动粘贴 -----BEGIN CERTIFICATE-----" value={tlsCaPem} onChange={event => { setTlsCaPem(event.target.value); setImportedCertName(''); setCertImportError(''); if (event.target.value.trim()) setKeepExistingCa(false); }} />
          </div>}
        </div>
      </details>
    </div> : <>
      <label>浏览器访问地址<input type="url" placeholder="https://10.8.0.12:8443" required maxLength={2048} value={browserBaseUrl} onChange={event => setBrowserBaseUrl(event.target.value)} autoComplete="url" spellCheck={false} /><small>每台 NF 使用独立 origin，中心与 NF 必须使用不同 hostname，不可仅换端口。工作台使用正式域名（如 www.smpc.asia），设备使用 IP 加端口。支持已有基路径。</small></label>
      {needsFront && <div className="notice notice-warning" role="alert"><div><strong>HTTP 地址需要独立 HTTPS 前置</strong>原 HTTP 服务保持不变，在设备本机、可信局域网或 VPN 内的网关上另起 HTTPS 前置，然后把前置的 HTTPS 地址填到这里。当前设备 HTTP 为 <code>{browserBaseUrl.trim()}</code>，前置监听 8443 后应填 <code>{suggestion}</code>。不要填原 HTTP 地址，也不要把原端口直接写成 https。<div className="http-suggestion"><button type="button" className="button secondary small" onClick={() => { if (suggestion) setBrowserBaseUrl(suggestion); }}>填入前置 HTTPS 地址</button><span>保存地址不会部署前置，需先按下方步骤运行前置并确认证书可信。</span></div></div></div>}
      {httpInput && loopbackHttp && <div className="notice"><div><strong>回环 HTTP 仅用于本机开发</strong>其他电脑或手机访问时浏览器会阻止该地址。请改为 HTTPS 入口，或使用下方的 HTTPS 前置方案。</div></div>}
      <HttpAccessGuide defaultOpen={needsFront} />
    </>}
    <div className="form-columns"><label>标识颜色<div className="color-field"><input type="color" value={color} onChange={event => setColor(event.target.value)} /><span>{color.toUpperCase()}</span></div></label><label>排序<input type="number" min={-1000000} max={1000000} step={1} required value={order} onChange={event => setOrder(event.target.value)} /><small>数字越小越靠前，收藏优先。</small></label></div>
    <label className="check-label"><input type="checkbox" checked={favorite} onChange={event => setFavorite(event.target.checked)} />收藏此实例</label>
    {validation && <div className="notice notice-error" role="alert">{validation}</div>}<ErrorBanner error={error} />
    <div className="modal-actions"><button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button><button className="button primary" disabled={submitBlocked}>{busy ? '正在保存…' : instance ? '保存更改' : '添加实例'}</button></div>
  </form></Modal>;
}
