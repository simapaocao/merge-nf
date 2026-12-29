import { expect,test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { changesSchema, type ChangesWithInstances, type Instance } from '@nf-hub/protocol';
import { ApiClient } from '../src/lib/api';
import { ApiError, type ClientErrorCode } from '../src/lib/errors';
import { privateKey, replacePrivateView, type ReadView } from '../src/hooks/useAppState';
import { ChangesBaseline, ChangesPollTracker, isTransientPollError } from '../src/hooks/useData';
import { authorizedFrames,frameKey,pruneFrames,touchFrame } from '../src/lib/frames';
import { resolveWorkbenchTarget } from '../src/pages/WorkbenchPage';

const host='https://hub.example.invalid', instanceId='6380d660-028d-4444-967b-ec88df692aed';
function instance(overrides:Partial<Instance>={}):Instance {return {id:instanceId,alias:'项',group:'',color:'#123456',order:0,favorite:false,browserBaseUrl:'https://one.example.invalid/nf',embedStatus:'verified',generation:1,scope:{mode:'all',includeArchived:false,acknowledgeHidden:true},connection:'connected',freshness:'fresh',lastContactAt:1,lastSuccessAt:1,lastError:null,sessionCount:1,connectorVersion:'0.1.1',nfVersion:null,capabilities:['summary.v1'],...overrides};}
const response=(version:string,instances:Instance[])=>({data:{version,instances},etag:`"instances:${version}"`});
const queryClient=()=>new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity}}});
test('首次权威版本淘汰提交在先的私有数据；无广播，后续304也不能恢复',async()=>{
  const q=queryClient(), client=new ApiClient(), old=privateKey(0,'sessions',client.readEpoch), baseline=new ChangesBaseline();
  q.setQueryData(old,[{title:'旧授权'}]);
  await expect(client.read('/api/sessions',changesSchema,undefined,0)).rejects.toMatchObject({code:'SESSION_CHANGED'});
  const install=(data:ChangesWithInstances)=>{replacePrivateView(q,client,0,data);return true;};
  const res=response('after-revoke',[instance({connection:'revoked',generation:2,sessionCount:null})]);
  baseline.consume(res,client.readVersion,install);
  expect(q.getQueryData(old)).toBeUndefined();
  const epoch=client.readEpoch;
  expect(q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',epoch))).toEqual({items:res.data.instances});
  baseline.consume({data:null,etag:res.etag},client.readVersion,install);
  expect(client.readEpoch).toBe(epoch);expect(q.getQueryData(old)).toBeUndefined();
  expect(()=>new ChangesBaseline().consume({data:null,etag:res.etag},client.readVersion,install)).toThrow('INVALID_RESPONSE');
  expect(()=>baseline.consume({data:null,etag:'"other-representation"'},client.readVersion,install)).toThrow('INVALID_RESPONSE');
  baseline.clear();replacePrivateView(q,client,0,null);
  expect(q.getQueryCache().findAll({queryKey:['private']})).toHaveLength(0);
});
test('即使传输忽略取消，旧读也不能交付；同时进行的写不受普通版本变更影响',async()=>{
  const pending=new Map<string,{resolve:(r:Response)=>void;signal:AbortSignal}>();
  const client=new ApiClient((path,init)=>new Promise<Response>(resolve=>pending.set(path,{resolve,signal:init.signal!}))), q=queryClient();
  const old=replacePrivateView(q,client,0,{version:'v1',instances:[instance()]});
  const read=client.read('/api/sessions',changesSchema,undefined,old.epoch);
  const write=client.request('/api/instances',changesSchema,{method:'PATCH',body:{favorite:true}});
  replacePrivateView(q,client,0,{version:'v2',instances:[]});
  expect(pending.get('/api/sessions')!.signal.aborted).toBe(true);expect(pending.get('/api/instances')!.signal.aborted).toBe(false);
  pending.get('/api/sessions')!.resolve(Response.json({version:'stale'}));pending.get('/api/instances')!.resolve(Response.json({version:'saved'}));
  await expect(read).rejects.toMatchObject({code:'SESSION_CHANGED'});expect((await write).data).toEqual({version:'saved'});
});
test('连接失联/摘要过期不重挂；撤销/删除不在渲染集合；同 ID 换代或基址生成独立 iframe key',()=>{
  const grants=(...xs:Instance[])=>authorizedFrames(xs,host), a=instance(), grant=grants(a).get(a.id)!;
  const target=grant.browserBaseUrl+'/narrators/old', frames=touchFrame([],grant,target), original=frameKey(frames[0]!);
  for(const meta of [instance({sessionCount:20}),instance({connection:'lost',freshness:'stale'})]) expect(frameKey(pruneFrames(frames,grants(meta))[0]!)).toBe(original);
  expect(touchFrame(frames,grant)[0]!.target).toBe(target);expect(pruneFrames(frames,grants())).toHaveLength(0);
  expect(pruneFrames(frames,grants(instance({connection:'revoked'})))).toHaveLength(0);
  for(const newer of [instance({generation:3}),instance({browserBaseUrl:'https://other.example.invalid/updated'})]) {
    const allowed=grants(newer); expect(pruneFrames(frames,allowed)).toHaveLength(0);
    const next=touchFrame(frames,allowed.get(a.id)!);expect(frameKey(next[0]!)).not.toBe(original);expect(next[0]!.target).toBe(newer.browserBaseUrl);
  }
});
test('已撤销且更换基址时，旧 hash 和保活记忆不会拼入新原站外链',()=>{
  const newer=instance({connection:'revoked',generation:2,browserBaseUrl:'https://new.example.invalid/next'});
  const grant=authorizedFrames([newer],host).get(newer.id);
  expect(grant).toBeUndefined();
  const result=resolveWorkbenchTarget({base:newer.browserBaseUrl,sessionId:'old-private-session',authorized:!!grant,changedIdentity:false,retained:'https://one.example.invalid/nf/narrators/old-private-session',remembered:'https://one.example.invalid/nf/narrators/remembered'});
  expect(result).toEqual({explicit:undefined,target:newer.browserBaseUrl});
  expect(result.target).not.toContain('old-private-session');
  const changed=resolveWorkbenchTarget({base:newer.browserBaseUrl,sessionId:'old-private-session',authorized:true,changedIdentity:true});
  expect(changed).toEqual({explicit:undefined,target:newer.browserBaseUrl});
  const current=resolveWorkbenchTarget({base:newer.browserBaseUrl,sessionId:'current',authorized:true,changedIdentity:false});
  expect(current).toEqual({explicit:newer.browserBaseUrl+'/narrators/current',target:newer.browserBaseUrl+'/narrators/current'});
});

test('ApiClient 将超时信号与网关错误响应归一为 NETWORK，普通取消与鉴权栅栏语义不变',async()=>{
  const abortAwareClient=new ApiClient((_path,init)=>new Promise<Response>((_resolve,reject)=>{
    const signal=init.signal!;
    if(signal.aborted){reject(signal.reason);return;}
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  await expect(abortAwareClient.request('/api/changes',changesSchema,{timeoutMs:5})).rejects.toMatchObject({name:'ApiError',code:'NETWORK'});
  const timeoutController=new AbortController();
  setTimeout(()=>timeoutController.abort(new DOMException('timed out','TimeoutError')),5);
  await expect(abortAwareClient.request('/api/changes',changesSchema,{signal:timeoutController.signal})).rejects.toMatchObject({name:'ApiError',code:'NETWORK'});
  const preTimedOut=new AbortController();
  preTimedOut.abort(new DOMException('timed out','TimeoutError'));
  await expect(abortAwareClient.request('/api/changes',changesSchema,{signal:preTimedOut.signal})).rejects.toMatchObject({name:'ApiError',code:'NETWORK'});

  const slowClient=new ApiClient(()=>new Promise<Response>(resolve=>setTimeout(()=>resolve(Response.json({version:'late'})),25)));
  await expect(slowClient.request('/api/changes',changesSchema,{timeoutMs:5})).rejects.toMatchObject({name:'ApiError',code:'NETWORK'});

  const directTimeout=new ApiClient(async()=>{throw new DOMException('timed out','TimeoutError');});
  await expect(directTimeout.request('/api/changes',changesSchema)).rejects.toMatchObject({name:'ApiError',code:'NETWORK'});
  const objectTimeout=new ApiClient(async()=>{throw {name:'TimeoutError'};});
  await expect(objectTimeout.request('/api/changes',changesSchema)).rejects.toMatchObject({name:'ApiError',code:'NETWORK'});

  const ac=new AbortController();
  const pendingAbort=abortAwareClient.request('/api/changes',changesSchema,{signal:ac.signal});
  ac.abort();
  const abortErr=await pendingAbort.catch(err=>err);
  expect(abortErr).not.toBeInstanceOf(ApiError);
  expect(abortErr).toMatchObject({name:'AbortError'});

  let rejectFenced!:((reason:unknown)=>void);
  const fencedClient=new ApiClient(()=>new Promise<Response>((_resolve,reject)=>{rejectFenced=reject;}));
  const epoch=fencedClient.fenceReads('v1');
  const fencedSignal=new AbortController();
  const fencedRead=fencedClient.read('/api/changes',changesSchema,fencedSignal.signal,epoch);
  fencedClient.fenceReads('v2');
  rejectFenced(new DOMException('timed out','TimeoutError'));
  await expect(fencedRead).rejects.toMatchObject({name:'ApiError',code:'SESSION_CHANGED'});

  for(const status of [502,503,504] as const){
    const gatewayError=new ApiClient(async()=>new Response('<html>502 Bad Gateway</html>',{status,headers:{'content-type':'text/html'}}));
    await expect(gatewayError.request('/api/changes',changesSchema)).rejects.toMatchObject({name:'ApiError',code:'NETWORK',status});
  }
  const gatewayJson=new ApiClient(async()=>Response.json({error:{code:'BUSY'}},{status:502}));
  await expect(gatewayJson.request('/api/changes',changesSchema)).rejects.toMatchObject({name:'ApiError',code:'BUSY',status:502});

  const invalid200=new ApiClient(async()=>new Response('not-json',{status:200}));
  await expect(invalid200.request('/api/changes',changesSchema)).rejects.toMatchObject({name:'ApiError',code:'INVALID_RESPONSE',status:200});
});

test('isTransientPollError 仅识别临时可用性错误',()=>{
  for(const code of ['NETWORK','BUSY','RATE_LIMITED','INTERNAL'] as const){
    expect(isTransientPollError(new ApiError(code))).toBe(true);
  }
  for(const code of ['UNAUTHENTICATED','FORBIDDEN','BAD_ORIGIN','CSRF','INVALID_RESPONSE','SESSION_CHANGED'] as const){
    expect(isTransientPollError(new ApiError(code))).toBe(false);
  }
  expect(isTransientPollError(new Error('raw error'))).toBe(false);
  expect(isTransientPollError(new DOMException('timed out','TimeoutError'))).toBe(false);
  expect(isTransientPollError(null)).toBe(false);
});

test('ChangesPollTracker：首次失败立即清视图并报错；已验证后短暂断连保留保活视图与缓存，连续两次暴露网络错误，非临时错误立即 fail-closed',()=>{
  // 1. 首次未拿到任何快照时即便是 NETWORK 也必须立即清视图并暴露错误
  {
    const q=queryClient(), client=new ApiClient(), tracker=new ChangesPollTracker();
    let view:ReadView={epoch:client.readEpoch,verified:false}, cleared=0;
    const clear=()=>{cleared++;view=replacePrivateView(q,client,0,null);};
    const netErr=new ApiError('NETWORK');
    expect(tracker.onFailure(netErr,clear)).toEqual({retryDelayMs:5_000});
    expect(cleared).toBe(1);
    expect(view.verified).toBe(false);
    expect(tracker.hasSnapshot).toBe(false);
    expect(tracker.visibleError).toBe(netErr);
  }

  // 2 & 3. 已验证快照后遇到 1~2 次临时抖动：清空 ETag baseline，保留 ReadView 与实例缓存；第 1 次静默 2s 重试，第 2 次温和提示，恢复后全量 200（含撤权）更新视图并清除错误
  {
    const q=queryClient(), client=new ApiClient(), tracker=new ChangesPollTracker();
    let view:ReadView={epoch:client.readEpoch,verified:false}, cleared=0;
    const install=(data:ChangesWithInstances)=>{view=replacePrivateView(q,client,0,data);return true;};
    const clear=()=>{cleared++;view=replacePrivateView(q,client,0,null);};

    const res1=response('v1',[instance()]);
    tracker.onSuccess(res1,client.readVersion,install);
    const v1Epoch=view.epoch;
    expect(view.verified).toBe(true);
    expect(tracker.baseline.etag).toBe(res1.etag);
    expect(q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',v1Epoch))).toEqual({items:res1.data.instances});

    const net1=new ApiError('NETWORK');
    expect(tracker.onFailure(net1,clear)).toEqual({retryDelayMs:2_000});
    expect(cleared).toBe(0);
    expect(tracker.baseline.etag).toBeNull();
    expect(tracker.baseline.version).toBeNull();
    expect(view).toEqual({epoch:v1Epoch,verified:true});
    expect(q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',v1Epoch))).toEqual({items:res1.data.instances});
    expect(tracker.visibleError).toBeNull();
    expect(tracker.transientFailures).toBe(1);

    // baseline 已清空时若误收到 304，必须被拒绝而不能绕过完整 200 校验
    expect(()=>tracker.onSuccess({data:null,etag:res1.etag},client.readVersion,install)).toThrow('INVALID_RESPONSE');

    const net2=new ApiError('NETWORK');
    expect(tracker.onFailure(net2,clear)).toEqual({retryDelayMs:5_000});
    expect(cleared).toBe(0);
    expect(view).toEqual({epoch:v1Epoch,verified:true});
    expect(q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',v1Epoch))).toEqual({items:res1.data.instances});
    expect(tracker.visibleError).toBe(net2);
    expect(tracker.transientFailures).toBe(2);

    // 恢复后收到包含撤权变更的完整 200 快照：更新 ReadView、移除旧 epoch 缓存并清除错误
    const res2=response('v2',[instance({connection:'revoked',generation:2,sessionCount:null})]);
    tracker.onSuccess(res2,client.readVersion,install);
    expect(tracker.visibleError).toBeNull();
    expect(tracker.transientFailures).toBe(0);
    expect(tracker.baseline.etag).toBe(res2.etag);
    expect(view.verified).toBe(true);
    expect(view.epoch).not.toBe(v1Epoch);
    expect(q.getQueryData(privateKey(0,'instances',v1Epoch))).toBeUndefined();
    expect(q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',view.epoch))).toEqual({items:res2.data.instances});
  }

  // 4. 已验证后若遇到非临时错误（INVALID_RESPONSE / FORBIDDEN / 未知 Error），必须立即 fail-closed 清空缓存
  for(const fatal of [new ApiError('INVALID_RESPONSE' as ClientErrorCode),new ApiError('FORBIDDEN'),new Error('unexpected')] as const){
    const q=queryClient(), client=new ApiClient(), tracker=new ChangesPollTracker();
    let view:ReadView={epoch:client.readEpoch,verified:false}, cleared=0;
    const install=(data:ChangesWithInstances)=>{view=replacePrivateView(q,client,0,data);return true;};
    const clear=()=>{cleared++;view=replacePrivateView(q,client,0,null);};

    tracker.onSuccess(response('v1',[instance()]),client.readVersion,install);
    expect(view.verified).toBe(true);
    expect(q.getQueryCache().findAll({queryKey:['private']})).toHaveLength(1);

    expect(tracker.onFailure(fatal,clear)).toEqual({retryDelayMs:5_000});
    expect(cleared).toBe(1);
    expect(view.verified).toBe(false);
    expect(tracker.hasSnapshot).toBe(false);
    expect(tracker.transientFailures).toBe(0);
    expect(tracker.visibleError).toBe(fatal);
    expect(q.getQueryCache().findAll({queryKey:['private']})).toHaveLength(0);
  }
});

test('ChangesBaseline 兼容反向代理压缩降级的弱 ETag（W/"instances:..."），同时拒绝错误或伪造 ETag',async()=>{
  const q=queryClient(), client=new ApiClient(), baseline=new ChangesBaseline();
  const install=(data:ChangesWithInstances)=>{replacePrivateView(q,client,0,data);return true;};

  // 经 Cloudflare Brotli 压缩后，200 响应携带弱 ETag W/"instances:v1"
  const weak200={data:{version:'v1',instances:[instance()]},etag:'W/"instances:v1"'};
  baseline.consume(weak200,client.readVersion,install);
  expect(baseline.version).toBe('v1');
  expect(baseline.etag).toBe('"instances:v1"');
  const epoch=client.readEpoch;

  // 后续 304 无论携带强 ETag 还是弱 ETag 均应通过且保持当前 epoch
  baseline.consume({data:null,etag:'"instances:v1"'},client.readVersion,install);
  baseline.consume({data:null,etag:'W/"instances:v1"'},client.readVersion,install);
  expect(client.readEpoch).toBe(epoch);

  // 伪造/错位/不规范 ETag 必须继续拒绝
  for(const badEtag of [null,'','W/"v1"','W/"instances:v2"','w/"instances:v1"','W/W/"instances:v1"','W/"other-representation"']){
    expect(()=>new ChangesBaseline().consume({data:{version:'v1',instances:[instance()]},etag:badEtag},client.readVersion,install)).toThrow('INVALID_RESPONSE');
    expect(()=>baseline.consume({data:null,etag:badEtag},client.readVersion,install)).toThrow('INVALID_RESPONSE');
  }

  // Cloudflare 520-530 边缘/源站错误页（非 JSON）归类为 NETWORK，不误报版本不兼容
  for(const status of [520,522,524,530] as const){
    const cfErr=new ApiClient(async()=>new Response('<html>Cloudflare Error</html>',{status,headers:{'content-type':'text/html'}}));
    await expect(cfErr.request('/api/changes',changesSchema)).rejects.toMatchObject({name:'ApiError',code:'NETWORK',status});
  }
});

test('U2 & U3: HTTP 200 正文断流归为 NETWORK（保留 iframe、超阈值标中心状态未知、304 更新确认时间但不改插件联络时间），完整非法 JSON 与登录失效立即 fail-closed',async()=>{
  // 1. HTTP 200 响应头已到达但正文读取中途断流 -> NETWORK（而非 INVALID_RESPONSE）
  const brokenBodyClient=new ApiClient(async()=>new Response(
    new ReadableStream({
      start(ctrl){
        ctrl.enqueue(new TextEncoder().encode('{"version":'));
        ctrl.error(new TypeError('network stream interrupted'));
      },
    }),
    {status:200,headers:{'content-type':'application/json','etag':'"instances:v1"'}},
  ));
  await expect(brokenBodyClient.request('/api/changes?instances=1',changesSchema)).rejects.toMatchObject({
    name:'ApiError',
    code:'NETWORK',
    status:200,
  });

  // 2. 完整读完但内容不是合法 JSON 或不符合协议 -> INVALID_RESPONSE（U3）
  const truncatedJsonClient=new ApiClient(async()=>new Response('{"version":',{status:200,headers:{'content-type':'application/json'}}));
  await expect(truncatedJsonClient.request('/api/changes?instances=1',changesSchema)).rejects.toMatchObject({
    name:'ApiError',
    code:'INVALID_RESPONSE',
    status:200,
  });

  // 3. U2 完整生命周期：已加载快照 -> 200 正文断流（保留 iframe） -> 连续断连或前台超过 60s 失去确认 -> 显示中心状态未知 -> 恢复及连续 304 更新确认时间（不改插件 lastContactAt）
  const q=queryClient(), client=new ApiClient(), tracker=new ChangesPollTracker();
  let view:ReadView={epoch:client.readEpoch,verified:false}, cleared=0;
  const install=(data:ChangesWithInstances)=>{view=replacePrivateView(q,client,0,data);return true;};
  const clear=()=>{cleared++;view=replacePrivateView(q,client,0,null);};

  const initialInst=instance({lastContactAt:10_000,lastSuccessAt:10_000});
  const framesBefore=touchFrame([],authorizedFrames([initialInst],host).get(initialInst.id)!,initialInst.browserBaseUrl+'/narrators/live');
  const frameKeyBefore=frameKey(framesBefore[0]!);

  tracker.onSuccess(response('v1',[initialInst]),client.readVersion,install,100_000);
  expect(tracker.lastConfirmedAt).toBe(100_000);
  expect(tracker.isCenterUnknown(120_000,false)).toBe(false);

  // 前台超过 60s 未收到新确认（例如挂起或长轮询卡住）即标记中心状态未知，但后台隐藏标签不误报
  expect(tracker.isCenterUnknown(160_000,false)).toBe(false);
  expect(tracker.isCenterUnknown(160_001,true)).toBe(false);
  expect(tracker.isCenterUnknown(160_001,false)).toBe(true);

  // 第 1 次断流：保留 ReadView 和已挂载 iframe，暂不立即标未知
  tracker.onFailure(new ApiError('NETWORK',200),clear);
  expect(cleared).toBe(0);
  expect(view.verified).toBe(true);
  const cachedAfterBlip=q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',view.epoch))!.items;
  expect(frameKey(pruneFrames(framesBefore,authorizedFrames(cachedAfterBlip,host))[0]!)).toBe(frameKeyBefore);
  expect(tracker.isCenterUnknown(110_000,false)).toBe(false);

  // 第 2 次断流：仍保留已打开 iframe，但立即进入 centerUnknown，且保留上次确认时间 100_000
  tracker.onFailure(new ApiError('NETWORK',200),clear);
  expect(cleared).toBe(0);
  expect(tracker.isCenterUnknown(112_000,false)).toBe(true);
  expect(tracker.lastConfirmedAt).toBe(100_000);

  // 恢复后收到 200，再连续收到两次 304：退出 centerUnknown，更新浏览器确认时间，但绝不篡改插件 lastContactAt
  tracker.onSuccess(response('v2',[initialInst]),client.readVersion,install,120_000);
  expect(tracker.isCenterUnknown(120_000,false)).toBe(false);
  expect(tracker.lastConfirmedAt).toBe(120_000);

  tracker.onSuccess({data:null,etag:'"instances:v2"'},client.readVersion,install,125_000);
  tracker.onSuccess({data:null,etag:'W/"instances:v2"'},client.readVersion,install,130_000);
  expect(tracker.lastConfirmedAt).toBe(130_000);
  expect(tracker.isCenterUnknown(185_000,false)).toBe(false);
  const cachedAfter304=q.getQueryData<{items:Instance[]}>(privateKey(0,'instances',view.epoch))!.items;
  expect(cachedAfter304[0]!.lastContactAt).toBe(10_000);

  // 4. U3 登录失效（401 UNAUTHENTICATED）：触发 onUnauthorized 并立即清空已安装快照与确认时间
  let unauthorizedCalls=0;
  const authClient=new ApiClient(async()=>new Response(JSON.stringify({error:{code:'UNAUTHENTICATED'}}),{status:401}));
  authClient.setAuth({username:'owner',csrfToken:'csrf'});
  authClient.onUnauthorized=()=>{unauthorizedCalls++;};
  const authErr=await authClient.request('/api/changes?instances=1',changesSchema).catch(e=>e);
  expect(authErr).toMatchObject({code:'UNAUTHENTICATED',status:401});
  expect(unauthorizedCalls).toBe(1);
  tracker.onFailure(authErr,clear);
  expect(cleared).toBe(1);
  expect(view.verified).toBe(false);
  expect(tracker.lastConfirmedAt).toBeNull();
  expect(tracker.isCenterUnknown(135_000,false)).toBe(false);
});
