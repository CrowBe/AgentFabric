import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { pluginInstallId, pluginSecretName, pluginSourceId } from '../../src/plugins/index.js';
import type { PluginManifest } from '../../src/types/index.js';
import { addSource, api, clientToken, httpMcp, mcpClient, startGateway } from './harness.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/plugins/${name}`, import.meta.url));

async function loadManifest(name: string, mcpUrl?: string): Promise<PluginManifest> {
  const raw = JSON.parse(await readFile(fixture(name), 'utf8')) as PluginManifest;
  if (!mcpUrl) return raw;
  return {
    ...raw,
    sources: raw.sources.map(source => source.localId === 'mcp' && source.config.kind === 'mcp_http'
      ? { ...source, config: { ...source.config, url: mcpUrl } }
      : source),
  };
}

it('installs the same plugin into two tenants with isolated auth and MCP catalogs', async () => {
  const workUpstream = await httpMcp({ bearer: 'work-token' });
  const personalUpstream = await httpMcp({ bearer: 'personal-token' });
  const gateway = await startGateway();

  await api(gateway, '/tenants', 'POST', { id: 'work', name: 'work', description: 'Work' }, 201);
  await api(gateway, '/tenants', 'POST', { id: 'personal', name: 'personal', description: 'Personal' }, 201);

  const workSecret = pluginSecretName('work', 'echo-kit', 'bearer');
  const personalSecret = pluginSecretName('personal', 'echo-kit', 'bearer');
  await api(gateway, `/secrets/${encodeURIComponent(workSecret)}`, 'PUT', { value: 'work-token' });
  await api(gateway, `/secrets/${encodeURIComponent(personalSecret)}`, 'PUT', { value: 'personal-token' });

  const workInstall = await api<{ install: { id: string; sourceIds: string[] } }>(
    gateway, '/plugins/install', 'POST', {
      tenantId: 'work',
      manifest: await loadManifest('echo-kit.json', workUpstream.mcpUrl),
    }, 201,
  );
  const personalInstall = await api<{ install: { id: string; sourceIds: string[] } }>(
    gateway, '/plugins/install', 'POST', {
      tenantId: 'personal',
      manifest: await loadManifest('echo-kit.json', personalUpstream.mcpUrl),
    }, 201,
  );

  expect(workInstall.install.id).toBe(pluginInstallId('work', 'echo-kit'));
  expect(personalInstall.install.id).toBe(pluginInstallId('personal', 'echo-kit'));
  expect(workInstall.install.sourceIds).toContain(pluginSourceId('work', 'echo-kit', 'mcp'));
  expect(personalInstall.install.sourceIds).toContain(pluginSourceId('personal', 'echo-kit', 'mcp'));

  await api(gateway, `/sources/${encodeURIComponent(pluginSourceId('work', 'echo-kit', 'mcp'))}/refresh`, 'POST');
  await api(gateway, `/sources/${encodeURIComponent(pluginSourceId('personal', 'echo-kit', 'mcp'))}/refresh`, 'POST');

  const workA = mcpClient(gateway, await clientToken(gateway, 'work'), 'work');
  const workB = mcpClient(gateway, await clientToken(gateway, 'work'), 'work');
  const personal = mcpClient(gateway, await clientToken(gateway, 'personal'), 'personal');

  const workTools = await workA.toolNames();
  const sharedTools = await workB.toolNames();
  const personalTools = await personal.toolNames();
  expect(workTools).toEqual(sharedTools);
  expect(workTools).toContain('http_echo');
  expect(personalTools).toContain('http_echo');

  await workA.tool('http_echo', { value: 'from-work' });
  await personal.tool('http_echo', { value: 'from-personal' });
  expect(workUpstream.calls().at(-1)?.params).toMatchObject({ name: 'http_echo', arguments: { value: 'from-work' } });
  expect(personalUpstream.calls().at(-1)?.params).toMatchObject({ name: 'http_echo', arguments: { value: 'from-personal' } });
  expect(workUpstream.credentials.at(-1)).toBe('Bearer work-token');
  expect(personalUpstream.credentials.at(-1)).toBe('Bearer personal-token');

  const workSkills = await workA.tool<{ capabilities: Array<{ exposedName: string }> }>('fabric_search', { kind: 'skill', query: 'echo' });
  const personalSkills = await personal.tool<{ capabilities: Array<{ exposedName: string }> }>('fabric_search', { kind: 'skill', query: 'echo' });
  expect(workSkills.structuredContent?.capabilities.some(match => match.exposedName.includes('echo-guide'))).toBe(true);
  expect(personalSkills.structuredContent?.capabilities.some(match => match.exposedName.includes('echo-guide'))).toBe(true);

  const defaultCaps = await api<{ capabilities: Array<{ sourceId: string }> }>(
    gateway, '/capabilities?profileId=default',
  );
  expect(defaultCaps.capabilities.every(cap => !cap.sourceId.includes('echo-kit'))).toBe(true);
});

it('installs a live public skill_repo plugin and surfaces skills over MCP', async () => {
  const gateway = await startGateway();
  await api(gateway, '/tenants', 'POST', { id: 'skills', name: 'skills' }, 201);
  const { install } = await api<{ install: { id: string; sourceIds: string[] } }>(
    gateway, '/plugins/install', 'POST', {
      tenantId: 'skills',
      manifest: await loadManifest('github-skills.json'),
    }, 201,
  );
  const refreshed = await api<{ source: { health: string }; capabilities: Array<{ exposedName: string }> }>(
    gateway, `/sources/${encodeURIComponent(install.sourceIds[0]!)}/refresh`, 'POST',
  );
  expect(refreshed.source.health).toBe('healthy');
  expect(refreshed.capabilities.length).toBeGreaterThan(0);

  const client = mcpClient(gateway, await clientToken(gateway, 'skills'), 'skills');
  const search = await client.tool<{ capabilities: Array<{ exposedName: string }> }>('fabric_search', { kind: 'skill', query: 'docx' });
  expect(search.structuredContent?.capabilities.length).toBeGreaterThan(0);
});

it('keeps non-plugin sources tenant-scoped and uninstall removes the group', async () => {
  const gateway = await startGateway();
  await api(gateway, '/tenants', 'POST', { id: 'lab', name: 'lab' }, 201);
  await addSource(gateway, {
    id: 'lab-only',
    name: 'lab-only',
    kind: 'skill',
    tenantId: 'lab',
    config: {
      kind: 'skill',
      slug: 'lab-skill',
      title: 'Lab Skill',
      description: 'Tenant scoped',
      content: '# Lab\n',
    },
  });
  const upstream = await httpMcp({ bearer: 'lab-token' });
  await api(gateway, `/secrets/${encodeURIComponent(pluginSecretName('lab', 'echo-kit', 'bearer'))}`, 'PUT', {
    value: 'lab-token',
  });
  const { install } = await api<{ install: { id: string } }>(gateway, '/plugins/install', 'POST', {
    tenantId: 'lab',
    manifest: await loadManifest('echo-kit.json', upstream.mcpUrl),
  }, 201);
  await api(gateway, `/plugins/${encodeURIComponent(install.id)}`, 'DELETE');
  const sources = await api<{ sources: Array<{ id: string }> }>(gateway, '/sources');
  expect(sources.sources.some(source => source.id.includes('echo-kit'))).toBe(false);
  expect(sources.sources.some(source => source.id === 'lab-only')).toBe(true);
  const installs = await api<{ installs: unknown[] }>(gateway, '/plugins?tenantId=lab');
  expect(installs.installs).toEqual([]);
});

it('rejects tenant ids that collide with existing profiles and syncs installs on source delete', async () => {
  const gateway = await startGateway();
  await api(gateway, '/profiles', 'POST', {
    id: 'lab',
    name: 'lab',
    description: 'preexisting under default',
  }, 201);
  await api(gateway, '/tenants', 'POST', { id: 'lab', name: 'lab' }, 409);

  await api(gateway, '/tenants', 'POST', { id: 'shop', name: 'shop' }, 201);
  const upstream = await httpMcp({ bearer: 'shop-token' });
  await api(gateway, `/secrets/${encodeURIComponent(pluginSecretName('shop', 'echo-kit', 'bearer'))}`, 'PUT', {
    value: 'shop-token',
  });
  const { install } = await api<{ install: { id: string; sourceIds: string[] } }>(
    gateway, '/plugins/install', 'POST', {
      tenantId: 'shop',
      manifest: await loadManifest('echo-kit.json', upstream.mcpUrl),
    }, 201,
  );
  const guideId = install.sourceIds.find(id => id.endsWith('_guide'))!;
  const mcpId = install.sourceIds.find(id => id.endsWith('_mcp'))!;
  await api(gateway, `/sources/${encodeURIComponent(guideId)}`, 'DELETE');
  const afterGuide = await api<{ install: { sourceIds: string[] } }>(
    gateway, `/plugins/${encodeURIComponent(install.id)}`,
  );
  expect(afterGuide.install.sourceIds).toEqual([mcpId]);
  await api(gateway, `/sources/${encodeURIComponent(mcpId)}`, 'DELETE');
  await api(gateway, `/plugins/${encodeURIComponent(install.id)}`, 'GET', undefined, 404);
  const installs = await api<{ installs: unknown[] }>(gateway, '/plugins?tenantId=shop');
  expect(installs.installs).toEqual([]);
});

it('preserves retained secrets on replace and unschedules interval refreshes on disable/uninstall', async () => {
  const upstream = await httpMcp({ bearer: 'upgrade-token' });
  const gateway = await startGateway();
  await api(gateway, '/tenants', 'POST', { id: 'ops', name: 'ops' }, 201);

  const retainedSecret = pluginSecretName('ops', 'echo-kit', 'bearer');
  const obsoleteSecret = pluginSecretName('ops', 'echo-kit', 'legacy');
  await api(gateway, `/secrets/${encodeURIComponent(retainedSecret)}`, 'PUT', { value: 'upgrade-token' });
  await api(gateway, `/secrets/${encodeURIComponent(obsoleteSecret)}`, 'PUT', { value: 'old-value' });

  const base = await loadManifest('echo-kit.json', upstream.mcpUrl);
  const initialManifest: PluginManifest = {
    ...base,
    auth: [
      ...(base.auth ?? []),
      { alias: 'legacy', kind: 'bearer_secret' },
    ],
    sources: base.sources.map(source => source.localId === 'mcp'
      ? { ...source, refreshPolicy: { mode: 'interval', intervalSeconds: 0.08 } }
      : source),
  };

  const { install } = await api<{ install: { id: string; sourceIds: string[] } }>(
    gateway, '/plugins/install', 'POST', { tenantId: 'ops', manifest: initialManifest }, 201,
  );

  const upgradedManifest: PluginManifest = {
    ...base,
    version: '1.1.0',
    sources: base.sources.map(source => source.localId === 'mcp'
      ? { ...source, refreshPolicy: { mode: 'interval', intervalSeconds: 0.08 } }
      : source),
  };
  await api(gateway, '/plugins/install', 'POST', {
    tenantId: 'ops',
    manifest: upgradedManifest,
    replace: true,
  }, 201);

  const secrets = await api<{ secrets: Array<{ name: string }> }>(gateway, '/secrets');
  const secretNames = secrets.secrets.map(secret => secret.name);
  expect(secretNames).toContain(retainedSecret);
  expect(secretNames).not.toContain(obsoleteSecret);

  const client = mcpClient(gateway, await clientToken(gateway, 'ops'), 'ops');
  await client.tool('http_echo', { value: 'after-replace' });
  expect(upstream.credentials.at(-1)).toBe('Bearer upgrade-token');

  await api(gateway, `/plugins/${encodeURIComponent(install.id)}/enabled`, 'POST', { enabled: false });
  await new Promise(resolve => setTimeout(resolve, 120));
  const countWhileDisabled = upstream.credentials.length;
  await new Promise(resolve => setTimeout(resolve, 220));
  expect(upstream.credentials.length).toBe(countWhileDisabled);

  await api(gateway, `/plugins/${encodeURIComponent(install.id)}/enabled`, 'POST', { enabled: true });
  await new Promise(resolve => setTimeout(resolve, 220));
  expect(upstream.credentials.length).toBeGreaterThan(countWhileDisabled);

  await api(gateway, `/plugins/${encodeURIComponent(install.id)}`, 'DELETE');
  await new Promise(resolve => setTimeout(resolve, 120));
  const countAfterUninstall = upstream.credentials.length;
  await new Promise(resolve => setTimeout(resolve, 220));
  expect(upstream.credentials.length).toBe(countAfterUninstall);
});
