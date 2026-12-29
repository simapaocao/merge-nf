# Merge NF 原生 NF MCP 集成说明（阶段 1–3 本地完成稿）

> **边界说明**：当前版本已完成 **NF-Only** 本地实现与测试。**9 个 `agy_*` 工具、`agy-runner`、`dot-mcp` 现有 AGY 链路以及 `mcp_hub` 的 1 MiB 请求体上限均未改动**。阶段 4（生产部署、旧凭据迁移、`mcp_hub` `/mcp/nf` 注册与切流）尚未执行。

## 1. 三层鉴权平面（互不混用）

| 平面 | 负责方 | 凭据 | 说明 |
|---|---|---|---|
| **摘要同步** | Merge NF 连接器 | `connector_credentials` | 现有只读配对与心跳，**零改动**。 |
| **NF 实时访问** | Merge NF（Schema v5） | 每实例独立 `nfs_` 会话令牌（独立 `seal.key` AES-256-GCM，AAD=`nf-live-v1:<instanceId>:<browserOrigin>`） | 绝不保存账号密码；支持 MFA 两步验证与粘贴 Token；与摘要同步状态分开展示。 |
| **外层客户端 OAuth 2.1** | `mcp_hub` | OAuth 2.1 / Team 入口 + 内部 `MCP_SERVICE_TOKEN_FILE` | Merge NF 内部 MCP（默认关闭）仅监听私网 `:17901/mcp`，不经 Caddy 公网暴露。 |

## 2. 工具清单（共 15 个工具：7 个原工具兼容 + 8 个领域工具）

### 2.1 向后兼容的原 7 个 `nf_*` 工具
- `nf_list_instances`（保留原参，增强返回 `credentialStatus`、`hoursUntilHardExpiry`、`daysUntilHardExpiry`、`mcpAccessMode`、`permissions`）
- `nf_list_projects`
- `nf_list_sessions`（默认摘要模式未绑定实时凭据也可用；`live=true` 走实时列表）
- `nf_get_session`（`beforeSeq` 翻页、`searchQuery`、`questions`/`permissions`）
- `nf_create_session`（兼容原参，新增可选 `model`/`reasoningEffort`/`permissionMode`/`idempotencyKey`）
- `nf_send_message`（兼容原参，新增可选 `idempotencyKey` + 15s 同内容指纹防重）
- `nf_interrupt_session`

### 2.2 新增 8 个多实例领域工具
1. **`nf_attention`**：跨实例 `inbox`（human-attention + 卡顿会话 + `<=50` 未读通知）、`list`、`get`、`answer`（严格选项校验防止上游静默落回第 0 项）、`approve`、`deny`、`dismiss`、`ignore`。
2. **`nf_session_ops`**：`status`、`state`、`wait_idle`（有界 `<=25s`）、`subagents`、`tool_call`、`search`、`search_all`（跨实例）、`set_model`、`set_reasoning_effort`、`set_permission`（高危模式须确认）、`set_subagent_model`、`set_reflection`（`light|standard|strict`）、`fork`、`fork_messages`、`retry`、`continue`、`archive`、`unarchive`。
3. **`nf_batch`**：跨实例并行 `dispatch`（单批 `<=12`，单条失败不中断整批，持久化于 `mcp_dispatches`）、`collect`、`list`、`cancel`。
4. **`nf_control`**：队列 `queue_*`、后台任务 `bgtask_*`、介入 `plan_*`/`compact_*`/`revert_plan_*`（apply 须 `confirmApply: true`）/`draft_*`、特性与策略 `traits_*`/`policy_*`（白名单新增须 `confirmPolicyChange: true`；已对齐真实 `DELETE /api/narrators/<kind>/:entryId` 路由）/`access_list`/`grant_delete`。
5. **`nf_env`**（全只读）：`whoami`、`models`、`devices`、`context`、`settings`（深度脱敏）、`notifications`（`<=50`）、`prompts`、`usage`（含余额）。
6. **`nf_catalog`**：`schedule_*`、`routine_*`、只读 `knowledge_*`、远端 `skill_*`（`skill_update` 支持 `dryRun: true` 统一 diff，`skill_delete` 须 `confirmDelete: true`；绝不写入宿主机 `~/.claude/skills`）。
7. **`nf_git`**：只读动作（已修正真实路由 `/api/narrators/:id/git/stash/list`）+ 独立 `git_write` 写动作（默认关闭；`discard`/`reset`/`push` 须 `confirmDestructive: true`）。
8. **`nf_files`**：只读（`browse`/`preview`/`edit_source`/`project_dir`/`download_ticket`/`attachment_read` 返回 `ImageContent`/`recovery_list`）+ 独立 `file_write`（`write`/`edit`/`mkdir`/`rename`/`attachment_upload`/`attachment_discard`/`restore_deleted`）+ **完全独立的 `file_delete`**（默认 `dryRun: true` → 5 分钟签名 `confirmToken`、TOCTOU SHA-256 校验、1 MiB 内文本 7 天加密快照恢复、拒绝 `.git`/敏感文件/越界/符号链接/非空目录；`NF < 0.9.16` 报 `UNSUPPORTED_NF_VERSION`，绝不回退 Shell）。

## 3. 独立分项权限与默认安全值

- 全局开关（`mcp_settings`，默认全部为 `0` 关闭）：`write_enabled`、`git_write_enabled`、`file_write_enabled`、`file_delete_enabled`、`browser_enabled`。
- 每实例独立字段（`nf_live_credentials`）：`mcpAccessMode`（默认 `readonly`）、`allowGitWrite`（`0`）、`allowFileWrite`（`0`）、`allowFileDelete`（`0`）、`allowBrowser`（`0`）、可选 `allowedRootPrefixesJson`。
- 无条件硬拦截（任何权限都不可绕过）：写 `/api/settings*`、`/api/admin*`、`/api/users*`、`/api/oauth-apps*`、`/api/oauth/*`、`DELETE /api/narrators/:id`、`DELETE /api/projects*`、`POST /api/devices/*/rotate-token`。

## 4. `nfs_` 12 小时保活与 30 天硬上限规则

- 后台每 `12h`（+ 0–15 分钟随机抖动）对 `valid` / `expiring_imminent` / `unreachable` 实例调用 `GET /api/auth/me`，持续触发 NarraFork 7 天滑动续期窗口至 30 天硬上限。
- **无提前 5 天登录提醒**：剩余 `> 24h` 时保持 `valid`；仅当距已知 `hardExpiresAt` `<= 24h` 时进入 `expiring_imminent` 温和提醒。
- 一旦实测收到 `401`（`TOKEN_EXPIRED` / `SESSION_REVOKED` / `USER_GONE` 等），立即切换为 `expired` / `revoked` 并**熔断停止自动探活**。
- 网络断开 / TLS / 5xx 置为 `unreachable` 并保留密文不清空。

## 5. 一次性离线旧凭据迁移 CLI（仅在阶段 4 执行）

```bash
bun run admin import-dot-bindings \
  --dot-db /path/ro/dot-mcp.sqlite \
  --dot-seal-key /path/ro/seal.key \
  --seal-key /data/seal.key \
  --routes /path/ro/routes.json \
  --access-mode readonly \
  --dry-run --probe
```

- 源库与旧密钥以严格只读模式打开；日志与报告绝不包含任何明文令牌、密文或密钥。
- 迁入记录默认全部关闭 `allowGitWrite`、`allowFileWrite`、`allowFileDelete`、`allowBrowser`。
- 使用 `--probe` 对每条记录即时调用 `GET /api/auth/me`，明确标明 `valid` 与 `expired`/`revoked`/`unreachable`。

## 6. 阶段 4 上线参考：`mcp_hub` 注册片段（本轮未修改生产配置）

```json
{
  "servers": {
    "nf": {
      "label": "Multi-NF（Merge NF 原生）",
      "location": "cloud",
      "transport": "streamable-http",
      "targetUrl": "http://nf-workbench-hub:17901/mcp",
      "mode": "virtual",
      "headers": { "Authorization": "Bearer <from-secret-not-in-git>" },
      "allowedTools": [
        "nf_list_instances", "nf_list_projects", "nf_list_sessions", "nf_get_session",
        "nf_create_session", "nf_send_message", "nf_interrupt_session",
        "nf_attention", "nf_session_ops", "nf_batch", "nf_control",
        "nf_env", "nf_catalog", "nf_git", "nf_files"
      ],
      "writeTools": [
        "nf_create_session", "nf_send_message", "nf_interrupt_session",
        "nf_attention", "nf_session_ops", "nf_batch", "nf_control",
        "nf_catalog", "nf_git", "nf_files"
      ],
      "timeoutMs": 60000
    }
  }
}
```

## 7. 回滚锚点

- 本地 Git 基线提交：`1d9caffedee4e77a3351e50949e7393940f0b7c7`（分支 `main`）。
- 阶段 4 变更前必备份：`/data/hub.sqlite`（v4 在线 `.backup`）、保留旧 `/opt/nf-dot-mcp/data/` 只读原样、备份 `/opt/mcp-hub/config/servers.json`。
- 配置备份 `backup.ts` 已显式兼容 Schema v5，并维持严禁导出 `nf_live_credentials`、`seal.key`、`mcp_file_recovery`、`mcp_audit_logs`、`mcp_idempotency`、`mcp_dispatches` 的安全不变式。
