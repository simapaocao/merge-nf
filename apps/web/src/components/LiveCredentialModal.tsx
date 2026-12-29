import { useState } from 'react';
import {
  bindLiveCredentialResponseSchema,
  liveCredentialPublicSchema,
  routes,
  type Instance,
  type LiveCredentialPublic,
  type McpAccessMode,
} from '@nf-hub/protocol';
import { ErrorBanner, Modal } from './Common';
import { api } from '../lib/api';

type Tab = 'login' | 'token' | 'permissions';

export function LiveCredentialModal({
  instance,
  credential,
  onClose,
  onChanged,
}: {
  instance: Instance;
  credential: LiveCredentialPublic | null;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>(credential ? 'permissions' : 'login');
  const [username, setUsername] = useState(credential?.username ?? '');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaMethod, setMfaMethod] = useState<'totp' | 'backup' | 'recovery'>('totp');
  const [mode, setMode] = useState<McpAccessMode>(credential?.mcpAccessMode ?? 'readonly');
  const [allowGitWrite, setAllowGitWrite] = useState(credential?.allowGitWrite ?? false);
  const [allowFileWrite, setAllowFileWrite] = useState(credential?.allowFileWrite ?? false);
  const [allowFileDelete, setAllowFileDelete] = useState(credential?.allowFileDelete ?? false);
  const [allowBrowser, setAllowBrowser] = useState(credential?.allowBrowser ?? false);
  const [rootPrefixesText, setRootPrefixesText] = useState((credential?.allowedRootPrefixes ?? []).join('\n'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  const submitLogin = async () => {
    setError(null); setMessage(null); setBusy(true);
    try {
      const res = await api.request(routes.liveCredentialLogin(instance.id), bindLiveCredentialResponseSchema, {
        method: 'POST',
        body: { username: username.trim(), password, mcpAccessMode: mode },
      });
      setPassword(''); // Always drop password from memory immediately.
      const data = res.data;
      if (!data) return;
      if (data.status === 'mfa_required') {
        setMfaToken(data.mfaToken);
        setMessage('目标 NF 账号已开启 MFA，请输入验证码完成第二步绑定。');
      } else if (data.status === 'bound') {
        await onChanged();
        onClose();
      } else {
        setMessage(`绑定失败（${data.errorCode}）：${data.errorDetail}`);
      }
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  const submitMfa = async () => {
    if (!mfaToken) return;
    setError(null); setMessage(null); setBusy(true);
    try {
      const res = await api.request(routes.liveCredentialMfa(instance.id), bindLiveCredentialResponseSchema, {
        method: 'POST',
        body: { mfaToken, code: mfaCode.trim(), method: mfaMethod, mcpAccessMode: mode },
      });
      setMfaCode('');
      const data = res.data;
      if (!data) return;
      if (data.status === 'bound') {
        await onChanged();
        onClose();
      } else if (data.status === 'failed') {
        setMessage(`MFA 验证失败（${data.errorCode}）：${data.errorDetail}`);
      }
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  const submitToken = async () => {
    setError(null); setMessage(null); setBusy(true);
    try {
      const res = await api.request(routes.liveCredentialToken(instance.id), bindLiveCredentialResponseSchema, {
        method: 'POST',
        body: { token: token.trim(), mcpAccessMode: mode },
      });
      setToken('');
      const data = res.data;
      if (!data) return;
      if (data.status === 'bound') {
        await onChanged();
        onClose();
      } else if (data.status === 'failed') {
        setMessage(`令牌校验失败（${data.errorCode}）：${data.errorDetail}`);
      }
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  const savePermissions = async () => {
    setError(null); setMessage(null); setBusy(true);
    try {
      const allowedRootPrefixes = rootPrefixesText
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
      await api.request(routes.liveCredentialPermissions(instance.id), liveCredentialPublicSchema, {
        method: 'PATCH',
        body: {
          mcpAccessMode: mode,
          allowGitWrite,
          allowFileWrite,
          allowFileDelete,
          allowBrowser,
          allowedRootPrefixes,
        },
      });
      await onChanged();
      onClose();
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`实时访问凭据 · ${instance.alias}`} onClose={() => { if (!busy) onClose(); }}>
      <div className="form-stack">
        <p className="muted">
          独立于只读摘要连接。凭据经独立密钥 AES-256-GCM 加密存储，绝不保存账号密码；后台每 12 小时保活至 30 天硬上限，仅在剩余 ≤ 24 小时或实际失效时提醒。
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className={tab === 'login' ? 'button secondary small' : 'text-button'} onClick={() => setTab('login')}>账号登录 / MFA</button>
          <button type="button" className={tab === 'token' ? 'button secondary small' : 'text-button'} onClick={() => setTab('token')}>粘贴 Token</button>
          {credential && (
            <button type="button" className={tab === 'permissions' ? 'button secondary small' : 'text-button'} onClick={() => setTab('permissions')}>分项权限</button>
          )}
        </div>
        {message && <div className="notice notice-warning" role="status">{message}</div>}
        <ErrorBanner error={error} />

        {tab === 'login' && !mfaToken && (
          <div className="form-stack">
            <label>NF 用户名<input type="text" value={username} onChange={e => setUsername(e.target.value)} autoComplete="off" /></label>
            <label>NF 密码（仅内存换取 nfs_ 令牌，不存储）<input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="new-password" /></label>
            <label>初始 MCP 权限级别
              <select value={mode} onChange={e => setMode(e.target.value as McpAccessMode)}>
                <option value="readonly">只读（推荐默认）</option>
                <option value="readwrite">读写会话与控制</option>
                <option value="disabled">禁用 MCP 实时访问</option>
              </select>
            </label>
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
              <button type="button" className="button primary" disabled={busy || !username.trim() || !password} onClick={() => { void submitLogin(); }}>
                {busy ? '正在绑定…' : '登录并绑定'}
              </button>
            </div>
          </div>
        )}

        {tab === 'login' && mfaToken && (
          <div className="form-stack">
            <label>验证方式
              <select value={mfaMethod} onChange={e => setMfaMethod(e.target.value as 'totp' | 'backup' | 'recovery')}>
                <option value="totp">TOTP 动态码</option>
                <option value="backup">备用码</option>
                <option value="recovery">恢复码</option>
              </select>
            </label>
            <label>验证码<input type="text" value={mfaCode} onChange={e => setMfaCode(e.target.value)} autoComplete="one-time-code" /></label>
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => setMfaToken(null)}>返回</button>
              <button type="button" className="button primary" disabled={busy || !mfaCode.trim()} onClick={() => { void submitMfa(); }}>
                {busy ? '正在校验…' : '完成 MFA 绑定'}
              </button>
            </div>
          </div>
        )}

        {tab === 'token' && (
          <div className="form-stack">
            <label>NF Bearer 会话令牌（nfs_...）
              <input type="password" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" placeholder="nfs_..." />
            </label>
            <label>初始 MCP 权限级别
              <select value={mode} onChange={e => setMode(e.target.value as McpAccessMode)}>
                <option value="readonly">只读（推荐默认）</option>
                <option value="readwrite">读写会话与控制</option>
                <option value="disabled">禁用 MCP 实时访问</option>
              </select>
            </label>
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
              <button type="button" className="button primary" disabled={busy || token.trim().length < 8} onClick={() => { void submitToken(); }}>
                {busy ? '正在校验…' : '验证并绑定'}
              </button>
            </div>
          </div>
        )}

        {tab === 'permissions' && credential && (
          <div className="form-stack">
            <label>实例 MCP 权限级别
              <select value={mode} onChange={e => setMode(e.target.value as McpAccessMode)}>
                <option value="disabled">disabled（关闭实时访问）</option>
                <option value="readonly">readonly（仅允许读取）</option>
                <option value="readwrite">readwrite（允许会话写与控制）</option>
              </select>
            </label>
            <label className="check-label"><input type="checkbox" disabled={mode !== 'readwrite'} checked={allowGitWrite} onChange={e => setAllowGitWrite(e.target.checked)} />允许 Git 写操作（commit / stage / stash / push 等）</label>
            <label className="check-label"><input type="checkbox" disabled={mode !== 'readwrite'} checked={allowFileWrite} onChange={e => setAllowFileWrite(e.target.checked)} />允许文件写入（write / edit / mkdir / rename / restore）</label>
            <label className="check-label"><input type="checkbox" disabled={mode !== 'readwrite'} checked={allowFileDelete} onChange={e => setAllowFileDelete(e.target.checked)} />允许文件删除（<strong>独立于文件写入</strong>，强制 dryRun → confirmToken）</label>
            <label className="check-label"><input type="checkbox" disabled={mode !== 'readwrite'} checked={allowBrowser} onChange={e => setAllowBrowser(e.target.checked)} />允许浏览器会话控制（P2 默认关闭）</label>
            {mode !== 'readwrite' && <p className="muted">当前为 {mode} 模式，上述写/删/控制权限均不生效；切换为 readwrite 后生效。</p>}
            <label>可选允许的工作区根路径前缀（每行一个；留空则仍限定在会话 cwd 内）
              <textarea rows={3} value={rootPrefixesText} onChange={e => setRootPrefixesText(e.target.value)} placeholder="/srv/projects" />
            </label>
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
              <button type="button" className="button primary" disabled={busy} onClick={() => { void savePermissions(); }}>
                {busy ? '正在保存…' : '保存权限矩阵'}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
