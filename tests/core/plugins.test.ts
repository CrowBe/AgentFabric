import { describe, expect, it } from 'vitest';
import {
  materializePluginSources,
  parsePluginManifest,
  pluginInstallId,
  pluginSecretName,
  pluginSourceId,
} from '../../src/plugins/index.js';
import { GatewayError } from '../../src/types/index.js';

const baseManifest = {
  schemaVersion: 1 as const,
  id: 'echo-kit',
  name: 'Echo Kit',
  version: '1.0.0',
  auth: [{ alias: 'bearer', kind: 'bearer_secret' as const }],
  sources: [
    {
      localId: 'mcp',
      name: 'Echo MCP',
      kind: 'mcp_http' as const,
      authAlias: 'bearer',
      config: { kind: 'mcp_http' as const, url: 'http://127.0.0.1:9/mcp' },
    },
    {
      localId: 'guide',
      name: 'Echo Guide',
      kind: 'skill' as const,
      config: {
        kind: 'skill' as const,
        slug: 'echo-guide',
        title: 'Echo Guide',
        description: 'Guide',
        content: '# Guide\n',
      },
    },
  ],
};

describe('plugin manifests', () => {
  it('parses a secret-free multi-source plugin and remaps auth aliases per tenant', () => {
    const manifest = parsePluginManifest(baseManifest);
    const { sources, secretNames } = materializePluginSources(manifest, 'work', { mode: 'local' });
    expect(pluginInstallId('work', 'echo-kit')).toBe('work__echo-kit');
    expect(sources.map(source => source.id)).toEqual([
      pluginSourceId('work', 'echo-kit', 'mcp'),
      pluginSourceId('work', 'echo-kit', 'guide'),
    ]);
    expect(sources[0]?.authConfig).toEqual({
      kind: 'bearer_secret',
      secretName: pluginSecretName('work', 'echo-kit', 'bearer'),
      headerName: undefined,
      envMap: undefined,
      oauth: undefined,
      requiredSecrets: undefined,
      cliLoginCommand: undefined,
      instructions: undefined,
    });
    expect(secretNames).toContain(pluginSecretName('work', 'echo-kit', 'bearer'));
    expect(sources.every(source => source.tenantId === 'work' && source.pluginId === 'echo-kit')).toBe(true);
  });

  it('rejects raw credentials, unknown aliases, and remote stdio plugins', () => {
    expect(() => parsePluginManifest({
      ...baseManifest,
      auth: [{ alias: 'bearer', kind: 'bearer_secret', instructions: 'sk-live-abcdefghijklmnopqrstuvwxyz012345' }],
    })).toThrow(GatewayError);

    expect(() => parsePluginManifest({
      ...baseManifest,
      sources: [{ ...baseManifest.sources[0], authAlias: 'missing' }],
    })).toThrow(/Unknown auth alias/);

    const stdio = parsePluginManifest({
      ...baseManifest,
      auth: undefined,
      sources: [{
        localId: 'local',
        name: 'Local',
        kind: 'mcp_stdio',
        config: { kind: 'mcp_stdio', command: 'node', args: ['server.mjs'] },
      }],
    });
    expect(() => materializePluginSources(stdio, 'work', { mode: 'remote' })).toThrow(GatewayError);
  });

  it('remaps inline authConfig secret refs per tenant without double-prefixing', () => {
    const manifest = parsePluginManifest({
      ...baseManifest,
      auth: undefined,
      sources: [{
        localId: 'mcp',
        name: 'Echo MCP',
        kind: 'mcp_http',
        authConfig: {
          kind: 'bearer_secret',
          secretName: 'bearer',
          requiredSecrets: ['extra'],
          envMap: { TOKEN: 'token' },
        },
        config: { kind: 'mcp_http', url: 'http://127.0.0.1:9/mcp' },
      }],
    });
    const { sources, secretNames } = materializePluginSources(manifest, 'work', { mode: 'local' });
    expect(sources[0]?.authConfig).toMatchObject({
      kind: 'bearer_secret',
      secretName: pluginSecretName('work', 'echo-kit', 'bearer'),
      requiredSecrets: [pluginSecretName('work', 'echo-kit', 'extra')],
      envMap: { TOKEN: pluginSecretName('work', 'echo-kit', 'token') },
    });
    expect(secretNames).toEqual([
      pluginSecretName('work', 'echo-kit', 'bearer'),
      pluginSecretName('work', 'echo-kit', 'extra'),
      pluginSecretName('work', 'echo-kit', 'token'),
    ].sort());

    const alreadyPrefixed = parsePluginManifest({
      ...baseManifest,
      auth: undefined,
      sources: [{
        localId: 'mcp',
        name: 'Echo MCP',
        kind: 'mcp_http',
        authConfig: {
          kind: 'bearer_secret',
          secretName: pluginSecretName('work', 'echo-kit', 'bearer'),
        },
        config: { kind: 'mcp_http', url: 'http://127.0.0.1:9/mcp' },
      }],
    });
    const rematerialized = materializePluginSources(alreadyPrefixed, 'work', { mode: 'local' });
    expect(rematerialized.sources[0]?.authConfig?.secretName).toBe(pluginSecretName('work', 'echo-kit', 'bearer'));
  });
});
