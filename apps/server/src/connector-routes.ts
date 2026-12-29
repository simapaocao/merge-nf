import { ACTIVITY_SNAPSHOT_ROUTE, HEARTBEAT_ROUTE, SESSION_METADATA_ROUTE, LIMITS, failedRequestSchema, heartbeatRequestSchema, routes, runRequestSchema } from '@nf-hub/protocol';
import { receiveActivity } from './activity';
import { fail, validated } from './errors';
import type { Router, Services } from './http-types';
import { readJson } from './limits';
import { bearerHash, claim, credential } from './pairing';
import { acceptSnapshot, failRun, receiveHeartbeat, startRun } from './sync';
import { receiveSessionMetadata } from './session-metadata';

function runNumber(text: string) {
  const n = Number(text); if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(n)) fail(400,'INVALID_INPUT'); return n;
}
export function connectorRoutes(app: Router, {db,clock,admission}: Services) {
  app.post(routes.pair,async c => {
    const req = c.req.raw;
    if (req.headers.has('cookie') || req.headers.has('authorization') || req.headers.has('origin')) fail(403,'FORBIDDEN');
    admission.rate('pairAttempts',60,60_000); admission.rate(`pair:${c.env.peerAddress}`,20,60_000);
    return admission.withSlot('pair',2,async () => c.json(claim(db,await readJson(req,LIMITS.snapshotBytes),clock()),201));
  });
  app.use('/api/connector/*', async (c,next) => {
    admission.rate('connectorRequests',2400,60_000);
    const hash = bearerHash(c.req.raw), actor = credential(db,hash);
    admission.rate(`requests:${actor.id}`,90,60_000);
    c.set('tokenHash',hash); c.set('instanceId',actor.id); await next();
  });
  app.post(routes.runs, async c => {
    admission.rate(`runs:${c.get('instanceId')}`,12,60_000);
    return c.json(startRun(db,c.get('tokenHash'),validated(runRequestSchema,await readJson(c.req.raw,1024)),clock()),201);
  });
  app.post(HEARTBEAT_ROUTE, async c => {
    admission.rate(`heartbeat:${c.get('instanceId')}`,20,60_000);
    const data = validated(heartbeatRequestSchema,await readJson(c.req.raw,2048));
    return c.json(receiveHeartbeat(db,c.get('tokenHash'),data,clock()));
  });
  app.post(`${routes.runs}/:id/snapshot`, async c => {
    const id = runNumber(c.req.param('id'));
    admission.rate(`packets:${c.get('instanceId')}`,16,60_000);
    return admission.withSlot('snapshot',2,async () => c.json(await acceptSnapshot(db,c.get('tokenHash'),id,await readJson(c.req.raw,LIMITS.snapshotBytes),clock)));
  });
  app.post(ACTIVITY_SNAPSHOT_ROUTE, async c => {
    admission.rate(`activity:${c.get('instanceId')}`,16,60_000);
    return admission.withSlot('activity',2,async () => c.json(await receiveActivity(db,c.get('tokenHash'),await readJson(c.req.raw,LIMITS.snapshotBytes),clock)));
  });
  app.post(SESSION_METADATA_ROUTE, async c => {
    admission.rate(`sessionMetadata:${c.get('instanceId')}`,16,60_000);
    return admission.withSlot('sessionMetadata',2,async () => c.json(await receiveSessionMetadata(db,c.get('tokenHash'),await readJson(c.req.raw,LIMITS.snapshotBytes),clock)));
  });
  app.post(`${routes.runs}/:id/failed`, async c => {
    const id = runNumber(c.req.param('id')), data = validated(failedRequestSchema,await readJson(c.req.raw,2048));
    failRun(db,c.get('tokenHash'),id,data,clock()); return c.body(null,204);
  });
  // Never pass a connector route into browser authentication, even for an unknown endpoint.
  app.all('/api/connector/*',() => fail(404,'NOT_FOUND'));
}
