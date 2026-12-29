import { z } from 'zod';
import {
  bindLiveCredentialLoginSchema,
  bindLiveCredentialMfaSchema,
  bindLiveCredentialTokenSchema,
  changesQuerySchema,
  createInstanceSchema,
  createInstanceWithGatewaySchema,
  deleteInstanceQuerySchema,
  livePermissionsInputSchema,
  loginSchema,
  mcpAuditQuerySchema,
  probeTlsRequestSchema,
  projectsQuerySchema,
  routes,
  sessionGroupsQuerySchema,
  sessionsQuerySchema,
  updateInstanceSchema,
  updateInstanceWithGatewaySchema,
  updateMcpSettingsSchema,
  upsertGatewayRouteSchema,
} from '@nf-hub/protocol';
import { login, logout, renewSession, sessionCookie, verifyCsrf, verifyOrigin, webSession } from './auth';
import { changes, instanceActivity, overview, projects, sessionGroups, sessions } from './dashboard';
import { fail, validated } from './errors';
import {
  createInstanceWithGateway,
  createRouteLookup,
  deleteGatewayRoute,
  deleteInstanceWithGateway,
  probeUpstreamTls,
  readGatewayState,
  updateInstanceWithGateway,
  upsertGatewayRoute,
} from './gateway';
import { noBody, queryParams, type Router, type Services } from './http-types';
import { instanceDto, instanceRecord, listInstances } from './instances';
import { readJson } from './limits';
import { issueCode, revoke } from './pairing';
import { publicPluginPackageInfo } from './plugin-package';
import { NfLiveError } from './nf-live-client';

export function webRoutes(app: Router, {db,config,clock,admission,live}: Services) {
  app.post(routes.login, async c => {
    verifyOrigin(config,c.req.raw);
    if (c.req.raw.headers.has('authorization')) fail(401,'UNAUTHENTICATED');
    admission.rate('logins',30,60_000); admission.rate(`login:${c.env.peerAddress}`,8,60_000);
    return admission.withSlot('login',2,async () => {
      const body = validated(loginSchema,await readJson(c.req.raw,8192));
      const result = await login(db,body.username,body.password,clock);
      c.header('Set-Cookie',sessionCookie(config,result.token,false,result.now)); return c.json(result.auth);
    });
  });
  app.use('/api/*', async (c,next) => {
    const now = clock();
    const s = webSession(db,config,c.req.raw,now);
    if (!['GET','HEAD'].includes(c.req.method)) { verifyOrigin(config,c.req.raw); verifyCsrf(c.req.raw,s); }
    if (c.req.path !== routes.logout && renewSession(db,s,now)) c.header('Set-Cookie',sessionCookie(config,s.token,false,now));
    c.set('session',s); await next();
  });
  app.get(routes.me,c => { const {username,csrfToken} = c.get('session'); return c.json({username,csrfToken}); });
  app.post(routes.logout,c => { noBody(c); logout(db,c.get('session'),clock()); c.header('Set-Cookie',sessionCookie(config,'',true,clock())); return c.body(null,204); });
  app.get(routes.instances,c => c.json(listInstances(db,clock(),createRouteLookup(config))));
  app.get(`${routes.instances}/:id`,c => c.json(instanceDto(instanceRecord(db,validated(z.uuid(),c.req.param('id'))),clock(),createRouteLookup(config))));
  app.post(routes.instances,async c => {
    const data = validated(createInstanceSchema,await readJson(c.req.raw)); webSession(db,config,c.req.raw,clock());
    return c.json(await createInstanceWithGateway(db,config,{instance:data},clock()),201);
  });
  app.post(routes.instancesWithGateway,async c => {
    const data = validated(createInstanceWithGatewaySchema,await readJson(c.req.raw,131_072)); webSession(db,config,c.req.raw,clock());
    return c.json(await createInstanceWithGateway(db,config,data,clock()),201);
  });
  app.patch(`${routes.instances}/:id`,async c => {
    const id = validated(z.uuid(),c.req.param('id')), data = validated(updateInstanceSchema,await readJson(c.req.raw));
    webSession(db,config,c.req.raw,clock()); return c.json(await updateInstanceWithGateway(db,config,id,{instance:data},clock()));
  });
  app.patch(`${routes.instances}/:id/with-gateway`,async c => {
    const id = validated(z.uuid(),c.req.param('id')), data = validated(updateInstanceWithGatewaySchema,await readJson(c.req.raw,131_072));
    webSession(db,config,c.req.raw,clock()); return c.json(await updateInstanceWithGateway(db,config,id,data,clock()));
  });
  app.delete(`${routes.instances}/:id`,async c => {
    noBody(c);
    const id = validated(z.uuid(),c.req.param('id'));
    const { removeGatewayRoute } = validated(deleteInstanceQuerySchema, queryParams(c));
    await live.bestEffortLogoutForInstanceDelete(id);
    await deleteInstanceWithGateway(db,config,id,removeGatewayRoute === '1',clock());
    return c.body(null,204);
  });
  app.post(`${routes.instances}/:id/pairing`,c => { noBody(c); return c.json(issueCode(db,validated(z.uuid(),c.req.param('id')),clock()),201); });
  app.post(`${routes.instances}/:id/revoke`,c => { noBody(c); return c.json(revoke(db,validated(z.uuid(),c.req.param('id')),clock())); });
  app.get(routes.overview,c => c.json(overview(db,clock())));
  app.get(routes.sessions,c => c.json(sessions(db,validated(sessionsQuerySchema,queryParams(c)),clock())));
  app.get(routes.instanceActivity,c => { validated(z.strictObject({}),queryParams(c)); return c.json(instanceActivity(db,clock())); });
  app.get(routes.sessionGroups,c => c.json(sessionGroups(db,validated(sessionGroupsQuerySchema,queryParams(c)),clock())));
  app.get(routes.projects,c => c.json(projects(db,validated(projectsQuerySchema,queryParams(c)))));
  app.get(routes.pluginPackage,c => { validated(z.strictObject({}),queryParams(c)); return c.json(publicPluginPackageInfo(config)); });
  app.get(routes.gateway,c => c.json(readGatewayState(config,db)));
  app.put('/api/gateway/routes/:subdomain',async c => {
    const data = validated(upsertGatewayRouteSchema,await readJson(c.req.raw,131_072));
    webSession(db,config,c.req.raw,clock());
    return c.json(await upsertGatewayRoute(config,c.req.param('subdomain'),data,clock(),db));
  });
  app.delete('/api/gateway/routes/:subdomain',async c => { noBody(c); await deleteGatewayRoute(config,c.req.param('subdomain'),db); return c.body(null,204); });
  app.post(routes.gatewayProbeTls,async c => {
    admission.rate('gateway-probe',20,60_000);
    const data = validated(probeTlsRequestSchema,await readJson(c.req.raw,8192));
    webSession(db,config,c.req.raw,clock());
    return c.json(await probeUpstreamTls(config,data.upstreamUrl));
  });
  // Native live-access credentials & MCP governance (strictly behind webSession + Origin + CSRF).
  app.get(routes.liveCredentials,c => { validated(z.strictObject({}),queryParams(c)); return c.json({items:live.listPublicCredentials()}); });
  app.post('/api/live-credentials/:id/login',async c => {
    admission.rate('live-cred-bind',20,60_000);
    const id = validated(z.uuid(),c.req.param('id'));
    const data = validated(bindLiveCredentialLoginSchema,await readJson(c.req.raw,8192));
    webSession(db,config,c.req.raw,clock());
    return c.json(await live.bindWithLogin(id,data));
  });
  app.post('/api/live-credentials/:id/mfa',async c => {
    admission.rate('live-cred-bind',20,60_000);
    const id = validated(z.uuid(),c.req.param('id'));
    const data = validated(bindLiveCredentialMfaSchema,await readJson(c.req.raw,8192));
    webSession(db,config,c.req.raw,clock());
    return c.json(await live.bindWithMfa(id,data));
  });
  app.post('/api/live-credentials/:id/token',async c => {
    admission.rate('live-cred-bind',20,60_000);
    const id = validated(z.uuid(),c.req.param('id'));
    const data = validated(bindLiveCredentialTokenSchema,await readJson(c.req.raw,16_384));
    webSession(db,config,c.req.raw,clock());
    return c.json(await live.bindWithToken(id,data));
  });
  app.post('/api/live-credentials/:id/test',async c => {
    noBody(c);
    admission.rate('live-cred-test',30,60_000);
    const id = validated(z.uuid(),c.req.param('id'));
    try { return c.json(await live.testCredential(id)); }
    catch (err) { if (err instanceof NfLiveError && err.status === 404) fail(404,'NOT_FOUND'); throw err; }
  });
  app.patch('/api/live-credentials/:id/permissions',async c => {
    const id = validated(z.uuid(),c.req.param('id'));
    const data = validated(livePermissionsInputSchema,await readJson(c.req.raw,16_384));
    webSession(db,config,c.req.raw,clock());
    try { return c.json(live.updatePermissions(id,data)); }
    catch (err) { if (err instanceof NfLiveError && err.status === 404) fail(404,'NOT_FOUND'); throw err; }
  });
  app.delete('/api/live-credentials/:id',async c => {
    noBody(c);
    const id = validated(z.uuid(),c.req.param('id'));
    await live.unbind(id);
    return c.body(null,204);
  });
  app.get(routes.mcpSettings,c => { validated(z.strictObject({}),queryParams(c)); return c.json(live.getMcpSettings()); });
  app.patch(routes.mcpSettings,async c => {
    const data = validated(updateMcpSettingsSchema,await readJson(c.req.raw,4096));
    webSession(db,config,c.req.raw,clock());
    return c.json(live.updateMcpSettings(data));
  });
  app.get(routes.mcpAuditLogs,c => {
    const query = validated(mcpAuditQuerySchema,queryParams(c));
    return c.json({items:live.listMcpAuditLogs(query)});
  });
  app.get(routes.changes,c => {
    const {instances} = validated(changesQuerySchema,queryParams(c));
    const tags = c.req.header('If-None-Match')?.split(',').map(t => t.trim().replace(/^W\//,''));
    const lookup = instances ? createRouteLookup(config) : undefined;
    return db.transaction(() => {
      const now = clock(), result = changes(db,now), etag = `"${instances ? 'instances:' : ''}${result.version}"`;
      c.header('ETag',etag);
      if (tags?.includes(etag) || tags?.includes('*')) return c.body(null,304);
      return c.json(instances ? {...result,instances:listInstances(db,now,lookup).items} : result);
    })();
  });
}
