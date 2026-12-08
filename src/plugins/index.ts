import { z } from 'zod';
import { sourceSecretNames } from '../auth/handoff.js';
import { ensureSecretFree, parseConfig, sourceConfigSchema, validateSourceConfig } from '../storage/portability.js';
import { GatewayError, type CreateSourceInput, type GatewayMode, type InstallPluginInput, type PluginAuthRequirement, type PluginInstallRecord, type PluginManifest, type ProfileRecord, type SecretStore, type SourceAuthConfig, type SourceRecord, type StorageAdapter, type TenantRecord } from '../types/index.js';
import { upstreamOAuthSchema } from '../validation/upstream-oauth.js';

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const localId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const version = z.string().min(1).max(64);
const optionalText = z.string().optional();

const authRequirementSchema = z.strictObject({
  alias: localId,
  kind: z.enum(['bearer_secret', 'header_secret', 'env_secrets', 'oauth2']),
  headerName: optionalText,
  envMap: z.record(z.string(), localId).optional(),
  oauth: upstreamOAuthSchema.optional(),
  requiredSecrets: z.array(z.string()).optional(),
  cliLoginCommand: optionalText,
  instructions: optionalText,
});

const pluginSourceSchema = z.strictObject({
  localId,
  name: z.string().min(1),
  kind: z.enum(['mcp_stdio', 'mcp_http', 'cli_wrapper', 'composite', 'skill', 'skill_repo', 'shared_folder']),
  enabled: z.boolean().optional(),
  config: sourceConfigSchema,
  authAlias: localId.optional(),
  authConfig: z.strictObject({
    kind: z.enum(['none', 'bearer_secret', 'header_secret', 'env_secrets', 'oauth2']),
    oauth: upstreamOAuthSchema.optional(),
    secretName: optionalText,
    headerName: optionalText,
    envMap: z.record(z.string(), z.string()).optional(),
    requiredSecrets: z.array(z.string()).optional(),
    cliLoginCommand: optionalText,
    instructions: optionalText,
  }).optional(),
  refreshPolicy: z.strictObject({
    mode: z.enum(['manual', 'on_connect', 'interval']),
    intervalSeconds: z.number().positive().max(2_147_000).optional(),
  }).optional(),
}).refine(source => source.kind === source.config.kind, { path: ['config', 'kind'], message: 'Source and config kind must agree' });

export const pluginManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: slug,
  name: z.string().min(1).max(128),
  version,
  description: z.string().max(4096).optional(),
  auth: z.array(authRequirementSchema).max(32).optional(),
  sources: z.array(pluginSourceSchema).min(1).max(64),
  profileRules: z.array(z.strictObject({
    id: z.string().optional(),
    sourceLocalId: localId.optional(),
    capabilityId: optionalText,
    capabilityPattern: optionalText,
    group: optionalText,
    kind: z.enum(['tool', 'prompt', 'resource', 'skill']).optional(),
    exposure: z.enum(['direct', 'searchable', 'hidden']).optional(),
    permission: z.enum(['allow', 'require_approval', 'deny']).optional(),
  })).max(256).optional(),
});

export function pluginInstallId(tenantId: string, pluginId: string) {
  return `${tenantId}__${pluginId}`;
}

export function pluginSourceId(tenantId: string, pluginId: string, localIdValue: string) {
  return `plg_${tenantId}_${pluginId}_${localIdValue}`.replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function pluginSecretName(tenantId: string, pluginId: string, alias: string) {
  return `tenant.${tenantId}.plugin.${pluginId}.${alias}`;
}

function remapPluginSecretRef(tenantId: string, pluginId: string, alias: string) {
  const prefix = `tenant.${tenantId}.plugin.${pluginId}.`;
  return alias.startsWith(prefix) ? alias : pluginSecretName(tenantId, pluginId, alias);
}

function materializeAuth(
  requirement: PluginAuthRequirement,
  tenantId: string,
  pluginId: string,
): SourceAuthConfig {
  const secretName = pluginSecretName(tenantId, pluginId, requirement.alias);
  const envMap = requirement.envMap
    ? Object.fromEntries(Object.entries(requirement.envMap).map(([env, alias]) => [env, pluginSecretName(tenantId, pluginId, alias)]))
    : undefined;
  const oauth = requirement.oauth
    ? {
      ...requirement.oauth,
      ...(requirement.oauth.clientSecretName
        ? { clientSecretName: pluginSecretName(tenantId, pluginId, requirement.oauth.clientSecretName) }
        : {}),
    }
    : undefined;
  return {
    kind: requirement.kind,
    secretName: requirement.kind === 'env_secrets' ? undefined : secretName,
    headerName: requirement.headerName,
    envMap,
    oauth,
    requiredSecrets: requirement.requiredSecrets?.map(alias => pluginSecretName(tenantId, pluginId, alias)),
    cliLoginCommand: requirement.cliLoginCommand,
    instructions: requirement.instructions,
  };
}

function materializeInlineAuth(
  authConfig: SourceAuthConfig,
  tenantId: string,
  pluginId: string,
): SourceAuthConfig {
  if (authConfig.kind === 'none') return authConfig;
  const remap = (alias: string) => remapPluginSecretRef(tenantId, pluginId, alias);
  return {
    ...authConfig,
    secretName: authConfig.secretName ? remap(authConfig.secretName) : undefined,
    envMap: authConfig.envMap
      ? Object.fromEntries(Object.entries(authConfig.envMap).map(([env, alias]) => [env, remap(alias)]))
      : undefined,
    oauth: authConfig.oauth
      ? {
        ...authConfig.oauth,
        ...(authConfig.oauth.clientSecretName
          ? { clientSecretName: remap(authConfig.oauth.clientSecretName) }
          : {}),
      }
      : undefined,
    requiredSecrets: authConfig.requiredSecrets?.map(remap),
  };
}

export function parsePluginManifest(input: unknown, secrets?: SecretStore): PluginManifest {
  const manifest = parseConfig(pluginManifestSchema, input) as PluginManifest;
  ensureSecretFree(manifest, secrets);
  const aliases = new Set((manifest.auth ?? []).map(item => item.alias));
  if (aliases.size !== (manifest.auth ?? []).length) {
    throw new GatewayError('INVALID_INPUT', 'Plugin auth aliases must be unique');
  }
  const localIds = new Set(manifest.sources.map(source => source.localId));
  if (localIds.size !== manifest.sources.length) {
    throw new GatewayError('INVALID_INPUT', 'Plugin source localIds must be unique');
  }
  for (const source of manifest.sources) {
    if (source.authAlias && !aliases.has(source.authAlias)) {
      throw new GatewayError('INVALID_INPUT', `Unknown auth alias '${source.authAlias}'`);
    }
    if (source.authAlias && source.authConfig) {
      throw new GatewayError('INVALID_INPUT', 'Use either authAlias or authConfig, not both');
    }
  }
  for (const rule of manifest.profileRules ?? []) {
    if (rule.sourceLocalId && !localIds.has(rule.sourceLocalId)) {
      throw new GatewayError('INVALID_INPUT', `Unknown sourceLocalId '${rule.sourceLocalId}' in profileRules`);
    }
  }
  return manifest;
}

export function materializePluginSources(
  manifest: PluginManifest,
  tenantId: string,
  options: { mode: GatewayMode; enableExecutables?: boolean; secrets?: SecretStore },
): { sources: CreateSourceInput[]; secretNames: string[] } {
  const authIndex = new Map((manifest.auth ?? []).map(item => [item.alias, item]));
  const secretNames = new Set<string>();
  for (const requirement of manifest.auth ?? []) {
    secretNames.add(pluginSecretName(tenantId, manifest.id, requirement.alias));
    for (const alias of Object.values(requirement.envMap ?? {})) {
      secretNames.add(pluginSecretName(tenantId, manifest.id, alias));
    }
    if (requirement.oauth?.clientSecretName) {
      secretNames.add(pluginSecretName(tenantId, manifest.id, requirement.oauth.clientSecretName));
    }
    for (const alias of requirement.requiredSecrets ?? []) {
      secretNames.add(pluginSecretName(tenantId, manifest.id, alias));
    }
  }
  const sources: CreateSourceInput[] = [];
  for (const spec of manifest.sources) {
    if (options.mode === 'remote' && (spec.kind === 'cli_wrapper' || spec.kind === 'mcp_stdio')) {
      throw new GatewayError('REMOTE_CLI_FORBIDDEN', 'Local CLI and stdio plugin sources require local mode');
    }
    const authConfig = spec.authAlias
      ? materializeAuth(authIndex.get(spec.authAlias)!, tenantId, manifest.id)
      : materializeInlineAuth(spec.authConfig ?? { kind: 'none' }, tenantId, manifest.id);
    const enabled = spec.enabled ?? true;
    const input: CreateSourceInput = {
      id: pluginSourceId(tenantId, manifest.id, spec.localId),
      name: `${manifest.id}:${spec.name}`,
      kind: spec.kind,
      enabled: enabled && (options.enableExecutables || (spec.kind !== 'cli_wrapper' && spec.kind !== 'mcp_stdio')),
      config: spec.config,
      authConfig,
      refreshPolicy: spec.refreshPolicy ?? { mode: 'on_connect' },
      tenantId,
      pluginId: manifest.id,
      pluginLocalId: spec.localId,
    };
    validateSourceConfig({
      id: input.id!, name: input.name, kind: input.kind, enabled: input.enabled ?? true,
      config: input.config, authConfig: input.authConfig!, refreshPolicy: input.refreshPolicy!,
    }, options.secrets);
    for (const name of sourceSecretNames({ authConfig })) secretNames.add(name);
    sources.push(input);
  }
  return { sources, secretNames: [...secretNames].sort() };
}

export async function ensureTenancy(storage: StorageAdapter) {
  const timestamp = new Date().toISOString();
  if (!await storage.getTenant('default')) {
    await storage.upsertTenant({
      id: 'default', name: 'default', description: 'Default operator workspace',
      createdAt: timestamp, updatedAt: timestamp,
    });
  }
  for (const profile of await storage.listProfiles()) {
    if (!profile.tenantId) {
      await storage.upsertProfile({ ...profile, tenantId: 'default' });
    }
  }
  for (const source of await storage.listSources()) {
    if (!source.tenantId) {
      await storage.upsertSource({ ...source, tenantId: 'default' });
    }
  }
}

export function sourceTenantId(source: Pick<SourceRecord, 'tenantId'> | { tenantId?: string }) {
  return source.tenantId || 'default';
}

export function profileTenantId(profile: Pick<ProfileRecord, 'tenantId'> | { tenantId?: string }) {
  return profile.tenantId || 'default';
}

export async function attachPluginProfileRules(
  storage: StorageAdapter,
  tenantId: string,
  install: PluginInstallRecord,
) {
  const sourceByLocal = new Map(
    install.manifest.sources.map(spec => [spec.localId, pluginSourceId(tenantId, install.pluginId, spec.localId)]),
  );
  const profiles = (await storage.listProfiles()).filter(profile => profileTenantId(profile) === tenantId);
  type PluginRule = NonNullable<PluginManifest['profileRules']>[number];
  const rules: PluginRule[] = install.manifest.profileRules ?? install.manifest.sources.map(spec => ({
    id: `plugin-${install.pluginId}-${spec.localId}`,
    sourceLocalId: spec.localId,
    permission: 'allow',
    exposure: 'direct',
  }));
  for (const profile of profiles) {
    const retained = profile.rules.filter(rule => !install.sourceIds.includes(rule.sourceId ?? ''));
    const added = rules.map((rule, index) => ({
      id: rule.id ?? `plugin-${install.pluginId}-${index}`,
      sourceId: rule.sourceLocalId ? sourceByLocal.get(rule.sourceLocalId) : undefined,
      capabilityId: rule.capabilityId,
      capabilityPattern: rule.capabilityPattern,
      group: rule.group,
      kind: rule.kind,
      exposure: rule.exposure,
      permission: rule.permission,
    }));
    await storage.upsertProfile({
      ...profile,
      rules: [...retained, ...added],
      updatedAt: new Date().toISOString(),
    });
  }
}

export async function detachPluginProfileRules(
  storage: StorageAdapter,
  tenantId: string,
  sourceIds: string[],
) {
  const denied = new Set(sourceIds);
  for (const profile of await storage.listProfiles()) {
    if (profileTenantId(profile) !== tenantId) continue;
    const next = profile.rules.filter(rule => !denied.has(rule.sourceId ?? ''));
    if (next.length === profile.rules.length) continue;
    await storage.upsertProfile({ ...profile, rules: next, updatedAt: new Date().toISOString() });
  }
}

export async function syncPluginInstallAfterSourceDelete(
  storage: StorageAdapter,
  sourceId: string,
) {
  const installs = (await storage.listPluginInstalls()).filter(install => install.sourceIds.includes(sourceId));
  for (const install of installs) {
    await detachPluginProfileRules(storage, install.tenantId, [sourceId]);
    const sourceIds = install.sourceIds.filter(id => id !== sourceId);
    if (sourceIds.length === 0) {
      await storage.deletePluginInstall(install.id);
      continue;
    }
    await storage.upsertPluginInstall({
      ...install,
      sourceIds,
      updatedAt: new Date().toISOString(),
    });
  }
}

export function tenantProfileSeed(tenant: TenantRecord): ProfileRecord {
  const timestamp = new Date().toISOString();
  return {
    id: tenant.id,
    name: tenant.id,
    description: `Default profile for tenant ${tenant.name}`,
    tenantId: tenant.id,
    defaultExposure: 'direct',
    directToolBudget: 24,
    rules: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
