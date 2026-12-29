import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SESSION_GROUP_PREVIEW, changesWithInstancesSchema, gatewayStateSchema, instanceActivitySchema, instancesSchema, liveCredentialsListSchema, mcpAuditLogsSchema, mcpSettingsSchema, overviewSchema, pluginPackageInfoSchema, projectsSchema, routes, sessionGroupsSchema, sessionsSchema, type ChangesWithInstances, type SessionGroup, type SessionStatus } from '@nf-hub/protocol';
import { api } from '../lib/api';
import { ApiError, type ClientErrorCode } from '../lib/errors';
import { privateKey, useAppState } from './useAppState';

export type SessionFilters = { q:string; instanceId:string; status:SessionStatus|''; projectId:string; standalone:boolean; includeArchived:boolean; page:number; pageSize:number; group?:SessionGroup|''; focus?:boolean };
export const initialFilters:SessionFilters={q:'',instanceId:'',status:'',projectId:'',standalone:false,includeArchived:false,page:1,pageSize:50,group:'',focus:true};
/** Filters shared by the paged list and the card preview. Paging and the group selector are not included. */
function filterParams(filters:SessionFilters):URLSearchParams {
  const params=new URLSearchParams();
  if(filters.q.trim()) params.set('q',filters.q.trim()); if(filters.instanceId) params.set('instanceId',filters.instanceId);
  if(filters.status) params.set('status',filters.status); if(filters.projectId && filters.instanceId && !filters.standalone) params.set('projectId',filters.projectId);
  if(filters.standalone) params.set('standalone','true'); if(filters.includeArchived) params.set('includeArchived','true');
  if(typeof filters.focus==='boolean') params.set('focus',String(filters.focus));
  return params;
}
export function sessionsPath(filters:SessionFilters):string {
  const params=filterParams(filters);
  params.set('page',String(Math.max(1,filters.page))); params.set('pageSize',String(Math.min(100,Math.max(1,filters.pageSize))));
  if(filters.group) params.set('group',filters.group);
  return `${routes.sessions}?${params}`;
}
/** Card preview path: one bounded page per section, so page/group never leak into it. */
export function sessionGroupsPath(filters:SessionFilters,previewSize=SESSION_GROUP_PREVIEW):string {
  const params=filterParams(filters);
  params.set('previewSize',String(Math.min(100,Math.max(1,previewSize))));
  return `${routes.sessionGroups}?${params}`;
}
type Schema<T>={safeParse:(v:unknown)=>{success:true;data:T}|{success:false}};
function usePrivateQuery<T>(kind:string,path:string,schema:Schema<T>,enabled=true) {
  const {revision,view}=useAppState();
  // Instance list gets seeded at this *exact* key from the same read transaction as /changes.
  const base=privateKey(revision,kind,view.epoch), key=kind==='instances'?base:[...base,path];
  const query=useQuery({queryKey:key,enabled:enabled && view.verified,queryFn:({signal})=>api.read(path,schema,signal,view.epoch)});
  return {...query,data:view.verified && view.epoch===api.readEpoch && query.isSuccess ? query.data : undefined};
}
export function useInstances() {return usePrivateQuery('instances',routes.instances,instancesSchema);}
export function useGateway() {return usePrivateQuery('gateway',routes.gateway,gatewayStateSchema);}
export function usePluginPackage() {return usePrivateQuery('pluginPackage',routes.pluginPackage,pluginPackageInfoSchema);}
export function useLiveCredentials() {return usePrivateQuery('liveCredentials',routes.liveCredentials,liveCredentialsListSchema);}
export function useMcpSettings() {return usePrivateQuery('mcpSettings',routes.mcpSettings,mcpSettingsSchema);}
export function useMcpAuditLogs(limit = 30, enabled = false) {return usePrivateQuery('mcpAuditLogs',`${routes.mcpAuditLogs}?limit=${limit}`,mcpAuditLogsSchema,enabled);}
export function useOverview() {return usePrivateQuery('overview',routes.overview,overviewSchema);}
export function useSessions(filters:SessionFilters) {return usePrivateQuery('sessions',sessionsPath(filters),sessionsSchema);}
/** Tab-bar statistics: per instance, independent of the current list filters. */
export function useInstanceActivity() {return usePrivateQuery('instanceActivity',routes.instanceActivity,instanceActivitySchema);}
/** Card sections. Counts cover the whole filtered set; each section carries at most `previewSize` rows. */
export function useSessionGroups(filters:SessionFilters,previewSize=SESSION_GROUP_PREVIEW) {
  return usePrivateQuery('sessionGroups',sessionGroupsPath(filters,previewSize),sessionGroupsSchema);
}
export function useProjects(instanceId:string,q:string) {
  const params=new URLSearchParams({instanceId,page:'1',pageSize:'100'}); if(q.trim()) params.set('q',q.trim());
  return usePrivateQuery('projects',`${routes.projects}?${params}`,projectsSchema,!!instanceId);
}
export function useDebounce<T>(value:T,delay=300):T {
  const [debounced,setDebounced]=useState(value);
  useEffect(()=>{const timer=window.setTimeout(()=>setDebounced(value),delay);return ()=>window.clearTimeout(timer);},[value,delay]); return debounced;
}
/** Refreshes relative timestamps once per minute and immediately whenever the tab returns to foreground. */
export function useMinuteNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const onVisibility = () => { if (!document.hidden) refresh(); };
    const timer = window.setInterval(refresh, intervalMs);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs]);
  return now;
}
/** Normalizes a single HTTP ETag by stripping an optional RFC 9110 weak prefix (`W/`), which reverse proxies like Cloudflare add when compressing origin responses. */
export function normalizeEtag(etag: string | null): string | null {
  const trimmed = etag?.trim() ?? '';
  if (!trimmed) return null;
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}
/** A 304 is valid only for the installed instance-bearing representation. Errors discard the baseline. */
export class ChangesBaseline {
  etag:string|null=null; version:string|null=null;
  clear(){this.etag=null;this.version=null;}
  consume(result:{data:ChangesWithInstances|null;etag:string|null}, current:string|null, install:(data:ChangesWithInstances)=>boolean) {
    const normalized = normalizeEtag(result.etag);
    if (!result.data) {
      if (!this.etag || !this.version || this.version!==current || normalized!==this.etag) throw new ApiError('INVALID_RESPONSE');
      return;
    }
    const {version}=result.data;
    const expected=`"instances:${version}"`;
    if (normalized!==expected) throw new ApiError('INVALID_RESPONSE');
    if (this.version!==version || current!==version) { if (!install(result.data)) return; }
    this.version=version; this.etag=expected;
  }
}
const TRANSIENT_POLL_ERRORS = new Set<ClientErrorCode>(['NETWORK', 'BUSY', 'RATE_LIMITED', 'INTERNAL']);
export function isTransientPollError(error: unknown): boolean {
  return error instanceof ApiError && TRANSIENT_POLL_ERRORS.has(error.code);
}
export const CENTER_CONFIRM_TIMEOUT_MS = 60_000;

/** Tracks background /changes polling state so transient network blips keep the verified workbench view alive. */
export class ChangesPollTracker {
  readonly baseline = new ChangesBaseline();
  hasSnapshot = false;
  transientFailures = 0;
  visibleError: unknown = null;
  lastConfirmedAt: number | null = null;

  onSuccess(
    result: { data: ChangesWithInstances | null; etag: string | null },
    currentVersion: string | null,
    install: (data: ChangesWithInstances) => boolean,
    now = Date.now(),
  ): void {
    this.baseline.consume(result, currentVersion, install);
    this.hasSnapshot = true;
    this.transientFailures = 0;
    this.visibleError = null;
    this.lastConfirmedAt = now;
  }

  onFailure(reason: unknown, clearInstalledView: () => void): { retryDelayMs: number } {
    this.baseline.clear();
    if (this.hasSnapshot && isTransientPollError(reason)) {
      this.transientFailures += 1;
      if (this.transientFailures === 1) {
        this.visibleError = null;
        return { retryDelayMs: 2_000 };
      }
      this.visibleError = reason;
      return { retryDelayMs: 5_000 };
    }
    this.hasSnapshot = false;
    this.transientFailures = 0;
    this.lastConfirmedAt = null;
    clearInstalledView();
    this.visibleError = reason;
    return { retryDelayMs: 5_000 };
  }

  isCenterUnknown(now = Date.now(), hidden = false): boolean {
    if (!this.hasSnapshot) return false;
    if (this.transientFailures >= 2) return true;
    if (!hidden && this.lastConfirmedAt !== null && now - this.lastConfirmedAt > CENTER_CONFIRM_TIMEOUT_MS) return true;
    return false;
  }
}
export function useChanges() {
  const {revision,installView}=useAppState();
  const [error,setError]=useState<unknown>(null);
  const [lastConfirmedAt, setLastConfirmedAt] = useState<number | null>(null);
  const [hasSnapshot, setHasSnapshot] = useState(false);
  const [transientFailures, setTransientFailures] = useState(0);
  const now = useMinuteNow(15_000);
  const triggerRef = useRef<() => void>(() => {});
  useEffect(()=>{
    const tracker=new ChangesPollTracker(), controller=new AbortController(); let active=true,running=false,timer:number|undefined;
    const syncState = () => {
      setError(tracker.visibleError);
      setLastConfirmedAt(tracker.lastConfirmedAt);
      setHasSnapshot(tracker.hasSnapshot);
      setTransientFailures(tracker.transientFailures);
    };
    const poll=async()=>{
      if(!active || running) return; running=true;
      window.clearTimeout(timer); timer=undefined;
      let nextDelayMs=5_000;
      try {
        const result=await api.request(routes.changesWithInstances,changesWithInstancesSchema,{allow304:true,signal:controller.signal,timeoutMs:12_000,headers:tracker.baseline.etag?{'If-None-Match':tracker.baseline.etag}:undefined});
        if(!active) return;
        tracker.onSuccess(result,api.readVersion,snapshot=>installView(revision,snapshot),Date.now());
        syncState();
      } catch(reason) {
        if(active){
          ({retryDelayMs:nextDelayMs}=tracker.onFailure(reason,()=>{installView(revision,null);}));
          syncState();
        }
      } finally { running=false; if(active) timer=window.setTimeout(poll,document.hidden?30_000:nextDelayMs); }
    };
    const trigger=()=>{if(!active) return; window.clearTimeout(timer); timer=undefined; if(!running) void poll();};
    const onVisibility=()=>{if(!document.hidden) trigger();};
    triggerRef.current=trigger;
    document.addEventListener('visibilitychange',onVisibility); void poll();
    return ()=>{active=false;triggerRef.current=()=>{};controller.abort();window.clearTimeout(timer);document.removeEventListener('visibilitychange',onVisibility);};
  },[revision,installView]);
  const retry=useCallback(()=>{triggerRef.current();},[]);
  const hidden = typeof document !== 'undefined' && document.hidden;
  const centerUnknown = hasSnapshot && (transientFailures >= 2 || (!hidden && lastConfirmedAt !== null && now - lastConfirmedAt > CENTER_CONFIRM_TIMEOUT_MS));
  return {error,retry,lastConfirmedAt,centerUnknown};
}
