import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Sidebar } from '../src/App';
import { ConnectionPill, EmptyState, ErrorBanner, SessionPill } from '../src/components/Common';
import { InstanceEditor, resolveGatewaySubdomainConflict } from '../src/components/InstanceEditor';
import { InstanceTabBar } from '../src/components/InstanceTabs';
import { OverviewCardsView } from '../src/components/OverviewCards';
import { PairingDialog } from '../src/components/PairingDialog';
import { ApiError } from '../src/lib/errors';
import { unknownActivity } from '../src/lib/tabActivity';
import type { GatewayState, Instance, Overview } from '@nf-hub/protocol';

describe('组件文案与转义', () => {
  test('waiting 没有需人工处理的暗示', () => {
    const html = renderToStaticMarkup(<SessionPill status="waiting" />);
    expect(html).toContain('等待中');
    expect(html).not.toContain('需人工');
  });
  test('旧运行快照不使用当前运行强调色', () => {
    const html = renderToStaticMarkup(<SessionPill status="working" old />);
    expect(html).toContain('pill neutral');
    expect(html).not.toContain('pill teal');
  });
  test('旧摘要文字按纯文本输出', () => {
    const html = renderToStaticMarkup(<EmptyState title={'<script>alert(1)</script>'} detail="只读摘要" />);
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });
  test('请求错误给中文提示和可读错误码，未知错误不吞掉', () => {
    const html = renderToStaticMarkup(<ErrorBanner error={new ApiError('REVOKE_FIRST', 409)} />);
    expect(html).toContain('先撤销旧授权');
    expect(html).toContain('REVOKE_FIRST');
    expect(html).toContain('role="alert"');
    expect(renderToStaticMarkup(<ErrorBanner error={new Error('private internal message')} />)).toContain('未预期的错误');
    expect(renderToStaticMarkup(<ErrorBanner error={new Error('private internal message')} />)).not.toContain('private internal');
  });
  test('从未同步不会显示为有效已连接', () => {
    const instance = { connection: 'connected', freshness: 'never', lastError: null } as Instance;
    const html = renderToStaticMarkup(<ConnectionPill instance={instance} />);
    expect(html).toContain('等待首次同步');
    expect(html).toContain('pill neutral');
  });

  test('U1: 首次同步失败与新鲜快照下一轮失败时，卡片、侧栏、标签与概览一致显示同步失败、不亮绿点且不把未知计为 0', () => {
    const base: Instance = {
      id: '6380d660-028d-4444-967b-ec88df692aed',
      alias: '主力 NF',
      group: '',
      color: '#396B78',
      order: 0,
      favorite: false,
      browserBaseUrl: 'https://nf1.example.invalid',
      embedStatus: 'verified',
      generation: 1,
      scope: { mode: 'all', includeArchived: false, acknowledgeHidden: true },
      connection: 'connected',
      freshness: 'never',
      lastContactAt: 1_000,
      lastSuccessAt: null,
      lastError: 'QUERY_FAILED',
      sessionCount: null,
      connectorVersion: '0.1.4',
      connectorVersionSource: 'heartbeat',
      nfVersion: '0.9.15',
      capabilities: ['summary.v1'],
    };
    const freshThenFailed: Instance = { ...base, freshness: 'fresh', lastSuccessAt: 1_000, sessionCount: 3 };

    for (const failed of [base, freshThenFailed]) {
      const pill = renderToStaticMarkup(<ConnectionPill instance={failed} />);
      expect(pill).toContain('同步失败');
      expect(pill).toContain('pill warning');
      expect(pill).not.toContain('pill good');

      const sidebar = renderToStaticMarkup(
        <Sidebar instances={[failed]} view="sessions" open mobile={false} close={() => {}} count="1" />,
      );
      expect(sidebar).toContain('同步失败');
      expect(sidebar).not.toContain('tiny-dot online');

      const tabs = renderToStaticMarkup(
        <InstanceTabBar
          state={{ openIds: [failed.id], activeId: failed.id }}
          instances={[failed]}
          selectedId={failed.id}
          mountedIds={new Set([failed.id])}
          activityFor={() => unknownActivity}
          lastSuccessFor={() => failed.lastSuccessAt}
          onActivate={() => {}}
          onClose={() => {}}
          onCloseAll={() => {}}
          collapsed={false}
          onToggleCollapsed={() => {}}
        />,
      );
      expect(tabs).toContain('同步失败');
      expect(tabs).not.toContain('tiny-dot online');
      expect(tabs).not.toContain('运行 0');
    }

    const overviewData: Overview = {
      configuredInstances: 1,
      connectedInstances: 1,
      freshInstances: 0,
      staleInstances: 0,
      lostInstances: 0,
      staleSessions: 0,
      freshCounts: null,
    };
    const overviewHtml = renderToStaticMarkup(
      <OverviewCardsView overview={overviewData} instances={[freshThenFailed]} now={2_000} />,
    );
    expect(overviewHtml).toContain('同步失败');
    expect(overviewHtml).toContain('>—<');

    const unknownOverviewHtml = renderToStaticMarkup(
      <OverviewCardsView
        overview={{ ...overviewData, freshInstances: 1, freshCounts: { total: 5, working: 2, waiting: 1, idle: 2, archived: 0, unknown: 0 } }}
        instances={[{ ...freshThenFailed, lastError: null }]}
        centerUnknown
        lastConfirmedAt={1_000}
        now={65_000}
      />,
    );
    expect(unknownOverviewHtml).toContain('中心状态未知');
    expect(unknownOverviewHtml).not.toContain('>5<');
    expect(unknownOverviewHtml).toContain('>—<');
  });

  test('V2 & R1: 配对弹窗仅在有可用安装包时展示真实下载链接，无包时隐藏失效按钮；编辑器拦截他人已绑定子域名与未勾选复用的未绑定路由', () => {
    const pairing = { code: 'x'.repeat(22), expiresAt: Date.now() + 300_000 };
    const withPkg = renderToStaticMarkup(
      <PairingDialog
        alias="节点1"
        pairing={pairing}
        pluginPackage={{
          available: true,
          version: '0.1.4',
          filename: 'local.nf-hub.connector-0.1.4.nfplugin',
          downloadPath: '/_nf-workbench-assets/local.nf-hub.connector-0.1.4.nfplugin',
          sha256: 'a'.repeat(64),
          size: 4096,
        }}
        onClose={() => {}}
      />,
    );
    expect(withPkg).toContain('href="/_nf-workbench-assets/local.nf-hub.connector-0.1.4.nfplugin"');
    expect(withPkg).toContain('download="local.nf-hub.connector-0.1.4.nfplugin"');
    expect(withPkg).toContain('下载连接器插件 (0.1.4)');

    const withoutPkg = renderToStaticMarkup(
      <PairingDialog
        alias="节点1"
        pairing={pairing}
        pluginPackage={{ available: false, version: null, filename: null, downloadPath: null, sha256: null, size: null }}
        onClose={() => {}}
      />,
    );
    expect(withoutPkg).not.toContain('/_nf-workbench-assets/');
    expect(withoutPkg).not.toContain('下载连接器插件');
    expect(withoutPkg).toContain('插件安装包未托管在此中心');

    // R1 frontend conflict detection
    const ownerInstance = {
      id: '11111111-1111-4111-8111-111111111111',
      alias: '生产 NF-A',
      browserBaseUrl: 'https://nf1.smpc.asia',
    } as Instance;
    const gateway: GatewayState = {
      enabled: true,
      baseDomain: 'smpc.asia',
      routes: [
        { subdomain: 'nf1', hostname: 'nf1.smpc.asia', publicUrl: 'https://nf1.smpc.asia', upstreamUrl: 'http://10.8.0.10:7778', tlsMode: 'none', tlsFingerprintSha256: null, tlsSubject: null, upstreamHostHeader: null, updatedAt: 100, boundInstanceId: ownerInstance.id },
        { subdomain: 'orphan', hostname: 'orphan.smpc.asia', publicUrl: 'https://orphan.smpc.asia', upstreamUrl: 'http://10.8.0.99:7778', tlsMode: 'none', tlsFingerprintSha256: null, tlsSubject: null, upstreamHostHeader: null, updatedAt: 100, boundInstanceId: null },
      ],
    };
    expect(resolveGatewaySubdomainConflict({ subdomain: 'nf1', baseDomain: 'smpc.asia', routesList: gateway.routes, instances: [ownerInstance] }))
      .toMatchObject({ kind: 'owned-by-other', owner: { alias: '生产 NF-A' } });
    expect(resolveGatewaySubdomainConflict({ subdomain: 'orphan', baseDomain: 'smpc.asia', routesList: gateway.routes, instances: [ownerInstance] }))
      .toMatchObject({ kind: 'unbound-route' });

    const editorHtml = renderToStaticMarkup(
      <InstanceEditor instances={[ownerInstance]} gateway={gateway} onClose={() => {}} onSave={async () => {}} />,
    );
    expect(editorHtml).toContain('https://nf3.smpc.asia');
  });
});
