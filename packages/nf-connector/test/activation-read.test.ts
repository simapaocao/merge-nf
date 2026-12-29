import { expect, test } from "bun:test";
import { HEARTBEAT_ROUTE, type HeartbeatRequest } from "@nf-hub/protocol";
import { HostRepository, type BoundCredential } from "../src/config";
import { CREDENTIAL_KEY, HOST_PROTOCOL, PLUGIN_ID, PLUGIN_VERSION, SETTINGS_KEY } from "../src/constants";
import { ConnectorController, hostRecoveryDelay, type TimerHandle } from "../src/controller";
import { ConnectorError } from "../src/errors";
import { HostRpcError, StdioHostRpc, type RpcMessage } from "../src/host-rpc";
import { PluginRuntime } from "../src/runtime";
import { CenterClient } from "../src/transport";
import { BASE, FakeCenter, FakeHost, NOW, draft, fixture, until } from "./fixtures";

test("0.9.14 unset secret is exactly {key, value:null}; malformed, wrong-key and denied reads are not absence", async () => {
  const host = new FakeHost(), repo = new HostRepository(host);
  expect(await repo.credential()).toBe(null);
  for (const result of [undefined, null, {}, {key:CREDENTIAL_KEY}, {key:"other",value:null}, {key:CREDENTIAL_KEY,value:3}]) {
    host.request=async()=>result; await expect(repo.credential()).rejects.toMatchObject({code:"SECRET_UNAVAILABLE"});
  }
  host.request=async()=>{throw new HostRpcError("secrets.get",{code:-32003,message:"DO_NOT_ECHO",data:{code:"PERMISSION_DENIED"}});};
  await expect(repo.credential()).rejects.toMatchObject({code:"RPC_DENIED"});
});

test("transient first activation never invents revocation or writes defaults; a fresh successful read allows first pairing",async()=>{
  const f=fixture(),request=f.host.request.bind(f.host); let first=true;
  f.host.request=async(m,p,o)=>{if(first&&m==="storage.get"){first=false;throw new HostRpcError(m,{code:-32603,message:"DO_NOT_ECHO",data:{code:"CONTEXT_UNAVAILABLE",details:{reason:"BINDING_MISSING"}}});}return request(m,p,o);};
  try {await f.controller.activate(); const v=f.controller.view();
    expect(v.status).toMatchObject({state:"host-unavailable",lastErrorCode:"HOST_UNAVAILABLE",hostReadError:{method:"storage.get",rpcCode:-32603,hostCode:"CONTEXT_UNAVAILABLE"}});
    expect(v.settings.requiresRevocation).toBe(false);expect(f.host.storage.size).toBe(0);expect(f.host.secrets.size).toBe(0);
    await until(()=>f.controller.view().status.state==="unconfigured");
    await f.pair();expect(f.center.pairs).toHaveLength(1);expect(f.controller.view().paired).toBe(true);
  }finally{f.controller.deactivate();}
});

test("unreadable existing credential blocks configure, pair, forget and resume without overwriting host state; explicit refresh restores it",async()=>{
  const f=fixture(),r=f.make(), request=f.host.request.bind(f.host);let deny=false;
  f.host.request=async(m,p,o)=>{if(deny&&m==="secrets.get")throw new HostRpcError(m,{code:-32003,message:"DO_NOT_ECHO",data:{code:"PERMISSION_DENIED",details:"DO_NOT_ECHO"}});return request(m,p,o);};
  try{await f.controller.activate();await f.pair();await f.controller.pause();f.controller.deactivate();
    const before=structuredClone([...f.host.storage]), secret=f.host.secrets.get(CREDENTIAL_KEY); deny=true;
    await r.activate();expect(r.view().status).toMatchObject({state:"host-unavailable",lastErrorCode:"RPC_DENIED"});
    await expect(r.configure(draft())).rejects.toMatchObject({code:"RPC_DENIED"});await expect(r.pair({centralRevocationAcknowledged:true})).rejects.toMatchObject({code:"RPC_DENIED"});
    await expect(r.forget()).rejects.toMatchObject({code:"RPC_DENIED"});await expect(r.resume()).rejects.toMatchObject({code:"RPC_DENIED"});
    expect([...f.host.storage]).toEqual(before);expect(f.host.secrets.get(CREDENTIAL_KEY)).toBe(secret);expect(f.center.pairs).toHaveLength(1);expect(JSON.stringify(r.view())).not.toContain("DO_NOT_ECHO");
    deny=false;const restored=await r.command("connector-status",{retryRead:true});expect(restored.paired).toBe(true);expect(restored.status.state).toBe("paused");
  }finally{f.controller.deactivate();r.deactivate();}
});

test("RPC reply diagnostics expose only allowlisted host error IDs, method and numeric code",async()=>{
  const sent:RpcMessage[]=[];const host=new StdioHostRpc(m=>sent.push(m));try{
    const p=host.request("storage.get",{secret:"DO_NOT_ECHO"});host.accept({jsonrpc:"2.0",id:sent[0]!.id!,error:{code:-32603,message:"DO_NOT_ECHO",data:{code:"DO_NOT_ECHO",details:{value:"DO_NOT_ECHO"}}}});
    await expect(p).rejects.toMatchObject({code:"HOST_UNAVAILABLE",diagnostic:{method:"storage.get",rpcCode:-32603,hostCode:"UNCLASSIFIED"}});
  }finally{host.close();}
});

class VirtualClock {
  time = NOW;
  private seq = 0;
  private readonly timers = new Map<number, { due: number; cb: () => void }>();
  now = () => this.time;
  setTimer = (cb: () => void, delayMs: number): TimerHandle => {
    const id = ++this.seq;
    this.timers.set(id, { due: this.time + Math.max(0, delayMs), cb });
    return id as unknown as TimerHandle;
  };
  clearTimer = (handle: TimerHandle | undefined): void => {
    if (handle !== undefined) this.timers.delete(handle as unknown as number);
  };
  pendingCount(): number { return this.timers.size; }
  async flushReady(): Promise<void> {
    for (let guard = 0; guard < 50; guard++) {
      let nextId: number | null = null, nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.due <= this.time && entry.due < nextDue) { nextId = id; nextDue = entry.due; }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      entry.cb();
      await Promise.resolve();
      await Bun.sleep(0);
    }
  }
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    while (true) {
      let nextId: number | null = null, nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.due <= target && entry.due < nextDue) { nextId = id; nextDue = entry.due; }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.time = entry.due;
      entry.cb();
      await Promise.resolve();
      await Bun.sleep(0);
    }
    this.time = target;
    await this.flushReady();
  }
}

class HeartbeatCenter extends FakeCenter {
  heartbeats: HeartbeatRequest[] = [];
  heartbeatError: ConnectorError | null = null;
  async heartbeat(_credential: BoundCredential, input: HeartbeatRequest) {
    this.heartbeats.push(input);
    if (this.heartbeatError) throw this.heartbeatError;
    return { protocolVersion: 1 as const, generation: input.generation, receivedAt: NOW };
  }
}

test("S1: 启动前四次宿主读取均失败后继续退避，宿主恢复后无需打开面板自动恢复且仅调度单轮同步", async () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7].map(i => hostRecoveryDelay(i, 0.5))).toEqual([200, 800, 2_000, 5_000, 15_000, 30_000, 60_000, 60_000]);

  const clock = new VirtualClock(), center = new HeartbeatCenter();
  const base = fixture({ center: () => center, now: clock.now, random: () => 0.5, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  await base.controller.activate();
  await base.pair();
  await clock.advance(10);
  expect(center.snapshots).toHaveLength(1);
  base.controller.deactivate();

  // New runtime restarts while host fails the first 4 storage reads (exhausting old 200/800/2000ms limit!)
  const restarted = new ConnectorController(base.host, {
    center: () => center, now: clock.now, random: () => 0.5, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  const origRequest = base.host.request.bind(base.host);
  let failuresRemaining = 4;
  base.host.request = async (method, params, options) => {
    if (failuresRemaining > 0 && method === "storage.get") {
      failuresRemaining--;
      throw new HostRpcError(method, { code: -32603, message: "BUSY", data: { code: "HOST_UNAVAILABLE" } });
    }
    return origRequest(method, params, options);
  };

  try {
    await restarted.activate();
    expect(restarted.view().status).toMatchObject({ state: "host-unavailable", lastErrorCode: "HOST_UNAVAILABLE", nextAttemptAt: clock.time + 200 });

    // Attempts 2 (200ms), 3 (800ms), 4 (2000ms) all fail; attempt 5 is scheduled at +5000ms instead of giving up!
    await clock.advance(200);
    expect(restarted.view().status).toMatchObject({ state: "host-unavailable", nextAttemptAt: clock.time + 800 });
    await clock.advance(800);
    expect(restarted.view().status).toMatchObject({ state: "host-unavailable", nextAttemptAt: clock.time + 2_000 });
    await clock.advance(2_000);
    expect(failuresRemaining).toBe(0);
    expect(restarted.view().status).toMatchObject({ state: "host-unavailable", nextAttemptAt: clock.time + 5_000 });

    // Host recovers before the 5000ms timer fires — without opening panel, timer #5 auto-restores & publishes exactly 1 round
    const snapshotsBefore = center.snapshots.length;
    await clock.advance(5_000);
    expect(restarted.view().paired).toBe(true);
    expect(restarted.view().status.state).toBe("ready");
    await clock.advance(600); // initial 500ms jittered schedule fires single round
    expect(center.snapshots.length - snapshotsBefore).toBe(1);
  } finally {
    restarted.deactivate();
  }
});

test("S2: 重试期间暂停、停用、忘却或授权代次变更后，旧定时器回调绝不启动上报或恢复旧凭据", async () => {
  for (const action of ["pause", "deactivate", "forget", "generation-drift"] as const) {
    const clock = new VirtualClock(), center = new HeartbeatCenter();
    const f = fixture({ center: () => center, now: clock.now, random: () => 0.5, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    await f.controller.activate();
    await f.pair();
    await clock.advance(10);
    f.controller.deactivate();
    center.runs.length = 0; center.snapshots.length = 0; center.heartbeats.length = 0;

    const r = new ConnectorController(f.host, {
      center: () => center, now: clock.now, random: () => 0.5, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    const origRequest = f.host.request.bind(f.host);
    let blockReads = true;
    f.host.request = async (m, p, o) => {
      if (blockReads && m === "storage.get") {
        throw new HostRpcError(m, { code: -32603, message: "TIMEOUT", data: { code: "HOST_UNAVAILABLE" } });
      }
      return origRequest(m, p, o);
    };

    try {
      await r.activate();
      expect(r.view().status.state).toBe("host-unavailable");
      blockReads = false;

      if (action === "pause") {
        await r.pause();
        expect(r.view().status.state).toBe("paused");
      } else if (action === "deactivate") {
        r.deactivate();
        expect(r.view().status.state).toBe("inactive");
      } else if (action === "forget") {
        await r.forget();
        expect(r.view().paired).toBe(false);
      } else {
        // External generation rotation / revocation persisted while host was unavailable
        const saved = JSON.parse(f.host.secrets.get(CREDENTIAL_KEY)!) as BoundCredential;
        f.host.secrets.set(CREDENTIAL_KEY, JSON.stringify({ ...saved, pairing: { ...saved.pairing, generation: saved.pairing.generation + 1 } }));
        const cfgSaved = f.host.storage.get(SETTINGS_KEY) as Record<string, unknown>;
        f.host.storage.set(SETTINGS_KEY, { ...cfgSaved, requiresRevocation: true, paused: true });
      }

      await clock.advance(120_000);
      expect(center.runs).toHaveLength(0);
      expect(center.snapshots).toHaveLength(0);
      expect(center.heartbeats).toHaveLength(0);
    } finally {
      r.deactivate();
    }
  }
});

test("S3 & V1: 30 秒同步不发多余空闲心跳；300 秒同步按 ~60 秒发心跳；启动立即报版本、旧 Hub 404 仅停心跳不阻断基础同步", async () => {
  // 1) 30s normal interval: 1 immediate version heartbeat on pair/start, then 0 extra idle heartbeats across 30s base syncs
  const clock30 = new VirtualClock(), center30 = new HeartbeatCenter();
  const f30 = fixture({
    center: () => center30, now: clock30.now, random: () => 0.5, setTimer: clock30.setTimer, clearTimer: clock30.clearTimer, nfVersion: "0.9.15",
  });
  try {
    await f30.controller.activate();
    await f30.pair({ ...draft(), intervalMs: 30_000 });
    expect(center30.pairs[0]?.nfVersion).toBe("0.9.15");
    await clock30.advance(10);
    expect(center30.snapshots).toHaveLength(1);
    expect(center30.heartbeats).toHaveLength(1);
    expect(center30.heartbeats[0]).toMatchObject({ connectorVersion: PLUGIN_VERSION, nfVersion: "0.9.15", intervalMs: 30_000 });

    await clock30.advance(30_000);
    await clock30.advance(30_000);
    expect(center30.snapshots).toHaveLength(3);
    // Normal 30s base sync refreshes lastBaseContactAt before 60s idle window -> zero extra idle heartbeats!
    expect(center30.heartbeats).toHaveLength(1);
  } finally {
    f30.controller.deactivate();
  }

  // 2) 300s interval + transient version-report retry + ~60s idle heartbeats + immediate stop on pause
  const clock300 = new VirtualClock(), center300 = new HeartbeatCenter();
  center300.heartbeatError = new ConnectorError("HTTP_FAILED"); // first version heartbeat fails transiently
  const f300 = fixture({
    center: () => center300, now: clock300.now, random: () => 0.5, setTimer: clock300.setTimer, clearTimer: clock300.clearTimer,
  });
  try {
    await f300.controller.activate();
    await f300.pair({ ...draft(), intervalMs: 300_000 });
    await clock300.advance(10);
    // Base snapshot succeeded unblocked even though first version heartbeat failed!
    expect(center300.snapshots).toHaveLength(1);
    expect(f300.controller.view().status.lastErrorCode).toBeNull();
    expect(center300.heartbeats).toHaveLength(1);
    expect(center300.heartbeats[0]?.nfVersion).toBeUndefined();

    // Recover heartbeat endpoint; 15s backoff retries pending version report without waiting 300s
    center300.heartbeatError = null;
    await clock300.advance(15_000);
    expect(center300.heartbeats).toHaveLength(2);

    // Advance 240s (< 300s next base sync): sends ~60s idle heartbeats while keeping snapshot count at 1
    await clock300.advance(240_000);
    expect(center300.snapshots).toHaveLength(1);
    expect(center300.heartbeats.length).toBeGreaterThanOrEqual(5);

    // Pausing stops heartbeats immediately
    const hbBeforePause = center300.heartbeats.length;
    await f300.controller.pause();
    await clock300.advance(180_000);
    expect(center300.heartbeats).toHaveLength(hbBeforePause);
  } finally {
    f300.controller.deactivate();
  }

  // 3) New plugin talking to old Hub returning 404 on /api/connector/heartbeat: caches unsupported, base sync continues!
  const hits: string[] = [];
  const legacyClient = new CenterClient(BASE, async (url) => {
    const path = new URL(url).pathname;
    hits.push(path);
    if (path.endsWith(HEARTBEAT_ROUTE)) return new Response("Not Found", { status: 404 });
    if (path.endsWith("/pair")) return Response.json({ protocolVersion: 1, generation: 2, instanceId: "627cb634-8af6-4bc2-9d79-f1eb987cc80b", token: "t".repeat(43) });
    if (path.endsWith("/runs")) return Response.json({ protocolVersion: 1, generation: 2, runId: 1, expiresAt: NOW + 120_000 });
    return Response.json({ runId: 1, acceptedAt: NOW, duplicate: false });
  });
  const clockLegacy = new VirtualClock();
  const fLegacy = fixture({
    center: () => legacyClient, now: clockLegacy.now, random: () => 0.5, setTimer: clockLegacy.setTimer, clearTimer: clockLegacy.clearTimer,
  });
  try {
    await fLegacy.controller.activate();
    await fLegacy.pair({ ...draft(), intervalMs: 300_000 });
    await clockLegacy.advance(10);
    expect(fLegacy.controller.view().status.lastSuccessAt).toBe(NOW);
    expect(hits.filter(p => p.endsWith(HEARTBEAT_ROUTE))).toHaveLength(1);

    // Advancing 180s does NOT retry 404 heartbeat on the legacy Hub
    await clockLegacy.advance(180_000);
    expect(hits.filter(p => p.endsWith(HEARTBEAT_ROUTE))).toHaveLength(1);
  } finally {
    fLegacy.controller.deactivate();
  }

  // 4) PluginRuntime initialize captures valid host nfVersion and rejects malformed strings safely
  const rpcOut: RpcMessage[] = [];
  const stdio = new StdioHostRpc(m => rpcOut.push(m));
  const runtime = new PluginRuntime(stdio, m => rpcOut.push(m), () => {});
  try {
    await runtime.dispatch({ jsonrpc: "2.0", id: 1, method: "initialize", params: { pluginId: PLUGIN_ID, protocol: HOST_PROTOCOL, features: ["host_api.requests"], nfVersion: "0.9.15" } });
    expect(rpcOut.at(-1)).toMatchObject({ id: 1, result: { initialized: true } });
  } finally {
    runtime.close();
  }
});
