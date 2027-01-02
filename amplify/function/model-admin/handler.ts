/**
 * Admin-only AppSync resolver for AI model endpoint settings (story A1).
 *
 * AppSync applies allow.groups(["admin"]) to every operation here; this
 * handler checks the Cognito group claim again before doing anything.
 *
 * Keys and Cloudflare Access header values go only to SSM SecureString
 * parameters. This Lambda can write and delete them but cannot read their
 * values; it shows "set" and the last four characters from the parameter's
 * description. Nothing here logs, stores in DynamoDB or returns a key.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { checkEndpointUrl, checkHostResolvesPublic, type Resolver } from '../shared/endpointSafety';
import {
  APPSYNC_RESOLVER_TIMEOUT_MS,
  buildSeedRoutes,
  ENDPOINT_ID_PATTERN,
  findCrossRouteConflicts,
  isAdminAppSyncRequest,
  isRouteName,
  isSecretKind,
  MAX_ENDPOINT_TIMEOUT_MS,
  MAX_ENDPOINTS_PER_ROUTE,
  MIN_ENDPOINT_TIMEOUT_MS,
  type ModelEndpoint,
  ROUTE_LABELS,
  type RouteName,
  ROUTES,
  SECRET_KINDS,
  type SecretKind,
  secretParameterName,
  SHOW_MODEL_LABEL_DEFAULT,
  SHOW_MODEL_LABEL_KEY,
  summarizeOrder,
  validateRouteEndpoints,
  wrapBoundSecret,
} from '../shared/modelRouting';

declare const process: { env: Record<string, string | undefined> };

export const AUDIT_SCOPE = 'model-routing';

export type StoredRoute = {
  endpoints: string;
  version: number;
  updatedAt?: string;
  updatedBy?: string;
};

export type AuditEntry = {
  scope: string;
  sk: string;
  changedAt: string;
  actorSub: string;
  actorEmail: string;
  action: 'save_route' | 'set_secret' | 'clear_secret' | 'set_secret_failed' | 'clear_secret_failed' | 'set_show_model_label';
  route?: string;
  oldOrder?: string;
  newOrder?: string;
  endpointId?: string;
  secretKind?: string;
  /** set_show_model_label only: "true" or "false". */
  oldValue?: string;
  newValue?: string;
};

/** Story A5: the stored switch. A missing item is the default, version 0. */
export type StoredShowModelLabel = {
  showModelLabel: boolean;
  version: number;
  updatedAt?: string;
  updatedBy?: string;
  updatedByEmail?: string;
};

export type RouteVersion = { route: RouteName; version: number; exists: boolean };

export type SecretMetadata = { name: string; description?: string; lastModified?: string };

export interface AdminStore {
  getRoutes(): Promise<Partial<Record<RouteName, StoredRoute>>>;
  /**
   * Write the route and its audit entry together, on condition that this
   * route and every other route are still at the versions the save checked
   * (the cross-route id check depends on them). Throws VersionConflictError.
   */
  saveRoute(route: RouteName, item: StoredRoute, expectedVersion: number, audit: AuditEntry, others: RouteVersion[]): Promise<void>;
  /** Story A5: the switch item, or null when it has never been saved. */
  getShowModelLabel(): Promise<StoredShowModelLabel | null>;
  /**
   * Write the switch and its audit entry together, on condition that the
   * switch is still at expectedVersion. Never checks or writes a route.
   * Throws VersionConflictError.
   */
  saveShowModelLabel(item: StoredShowModelLabel, expectedVersion: number, audit: AuditEntry): Promise<void>;
  appendAudit(entry: AuditEntry): Promise<void>;
  listAudit(limit: number, nextToken?: string): Promise<{ items: AuditEntry[]; nextToken?: string }>;
  putSecret(name: string, value: string, description: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  describeSecrets(prefix: string): Promise<SecretMetadata[]>;
}

export class AdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminError';
  }
}

export class VersionConflictError extends Error {
  constructor() {
    super('version_conflict');
    this.name = 'VersionConflictError';
  }
}

function errorName(error: unknown): string {
  return error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : 'unknown';
}

let storeOverride: AdminStore | null = null;
let nowOverride: (() => Date) | null = null;

let resolverOverride: Resolver | null = null;

export function setModelAdminDepsForTests(deps: { store?: AdminStore | null; now?: (() => Date) | null; resolver?: Resolver | null }): void {
  storeOverride = deps.store ?? null;
  nowOverride = deps.now ?? null;
  resolverOverride = deps.resolver ?? null;
}

function nowIso(): string {
  return (nowOverride ? nowOverride() : new Date()).toISOString();
}

function requiredEnv(name: string): string {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

/* ------------------------------------------------------------------ */
/* AWS-backed store                                                    */
/* ------------------------------------------------------------------ */

/**
 * The items of a route save: the settings Put (conditioned on this route's
 * version), the audit Put, and a ConditionCheck on each *other* route, so a
 * concurrent change anywhere fails the save. Each item is a distinct key,
 * as DynamoDB requires.
 */
export function buildSaveTransactItems(
  configTable: string,
  auditTable: string,
  route: RouteName,
  item: StoredRoute,
  expectedVersion: number,
  audit: AuditEntry,
  others: RouteVersion[],
) {
  const otherChecks = others.filter((other) => other.route !== route);
  return [
    {
      Put: {
        TableName: configTable,
        Item: {
          route: { S: route },
          endpoints: { S: item.endpoints },
          version: { N: String(item.version) },
          updatedAt: { S: item.updatedAt || '' },
          updatedBy: { S: item.updatedBy || '' },
        },
        ConditionExpression: expectedVersion === 0
          ? 'attribute_not_exists(#route) OR #version = :expected'
          : '#version = :expected',
        // DynamoDB rejects names that the expression doesn't use.
        ExpressionAttributeNames: (expectedVersion === 0
          ? { '#route': 'route', '#version': 'version' }
          : { '#version': 'version' }) as Record<string, string>,
        ExpressionAttributeValues: { ':expected': { N: String(expectedVersion) } },
      },
    },
    {
      Put: {
        TableName: auditTable,
        Item: auditToItem(audit),
        ConditionExpression: 'attribute_not_exists(sk)',
      },
    },
    ...otherChecks.map((other) => ({
      ConditionCheck: {
        TableName: configTable,
        Key: { route: { S: other.route } },
        ConditionExpression: other.exists ? '#version = :v' : 'attribute_not_exists(#route)',
        ExpressionAttributeNames: (other.exists ? { '#version': 'version' } : { '#route': 'route' }) as Record<string, string>,
        ...(other.exists ? { ExpressionAttributeValues: { ':v': { N: String(other.version) } } } : {}),
      },
    })),
  ];
}

/**
 * Story A5: the switch Put (same version rule as a route save) and its audit
 * Put. No ConditionCheck on any route, and none on this key itself.
 */
export function buildShowModelLabelTransactItems(
  configTable: string,
  auditTable: string,
  item: StoredShowModelLabel,
  expectedVersion: number,
  audit: AuditEntry,
) {
  return [
    {
      Put: {
        TableName: configTable,
        Item: {
          route: { S: SHOW_MODEL_LABEL_KEY },
          showModelLabel: { BOOL: item.showModelLabel },
          version: { N: String(item.version) },
          updatedAt: { S: item.updatedAt || '' },
          updatedBy: { S: item.updatedBy || '' },
          updatedByEmail: { S: item.updatedByEmail || '' },
        },
        ConditionExpression: expectedVersion === 0
          ? 'attribute_not_exists(#route) OR #version = :expected'
          : '#version = :expected',
        ExpressionAttributeNames: (expectedVersion === 0
          ? { '#route': 'route', '#version': 'version' }
          : { '#version': 'version' }) as Record<string, string>,
        ExpressionAttributeValues: { ':expected': { N: String(expectedVersion) } },
      },
    },
    {
      Put: {
        TableName: auditTable,
        Item: auditToItem(audit),
        ConditionExpression: 'attribute_not_exists(sk)',
      },
    },
  ];
}

function auditToItem(entry: AuditEntry) {
  const item: Record<string, { S: string }> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value !== undefined && value !== null) item[key] = { S: String(value) };
  }
  return item;
}

function createAwsStore(): AdminStore {
  const configTable = requiredEnv('MODEL_ROUTING_TABLE_NAME');
  const auditTable = requiredEnv('MODEL_ROUTING_AUDIT_TABLE_NAME');
  let ddb: DynamoDBClient | null = null;
  let ssm: SSMClient | null = null;
  const dynamo = async () => {
    const sdk = await import('@aws-sdk/client-dynamodb');
    if (!ddb) ddb = new sdk.DynamoDBClient({});
    return { client: ddb, sdk };
  };
  const ssmApi = async () => {
    const sdk = await import('@aws-sdk/client-ssm');
    if (!ssm) ssm = new sdk.SSMClient({});
    return { client: ssm, sdk };
  };

  return {
    async getRoutes() {
      const { client, sdk } = await dynamo();
      const response = await client.send(new sdk.BatchGetItemCommand({
        RequestItems: {
          [configTable]: {
            Keys: ROUTES.map((route) => ({ route: { S: route } })),
            ConsistentRead: true,
          },
        },
      }));
      const routes: Partial<Record<RouteName, StoredRoute>> = {};
      for (const item of response.Responses?.[configTable] || []) {
        const route = item.route?.S;
        if (!isRouteName(route) || !item.endpoints?.S) continue;
        routes[route] = {
          endpoints: item.endpoints.S,
          version: Number(item.version?.N || 0),
          updatedAt: item.updatedAt?.S,
          updatedBy: item.updatedBy?.S,
        };
      }
      return routes;
    },

    async saveRoute(route, item, expectedVersion, audit, others) {
      const { client, sdk } = await dynamo();
      try {
        await client.send(new sdk.TransactWriteItemsCommand({
          TransactItems: buildSaveTransactItems(configTable, auditTable, route, item, expectedVersion, audit, others),
        }));
      } catch (error) {
        const name = errorName(error);
        if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
          throw new VersionConflictError();
        }
        throw error;
      }
    },

    async getShowModelLabel() {
      const { client, sdk } = await dynamo();
      const response = await client.send(new sdk.GetItemCommand({
        TableName: configTable,
        Key: { route: { S: SHOW_MODEL_LABEL_KEY } },
        ConsistentRead: true,
      }));
      const item = response.Item;
      if (!item || typeof item.showModelLabel?.BOOL !== 'boolean') return null;
      return {
        showModelLabel: item.showModelLabel.BOOL,
        version: Number(item.version?.N || 0),
        updatedAt: item.updatedAt?.S || undefined,
        updatedBy: item.updatedBy?.S || undefined,
        updatedByEmail: item.updatedByEmail?.S || undefined,
      };
    },

    async saveShowModelLabel(item, expectedVersion, audit) {
      const { client, sdk } = await dynamo();
      try {
        await client.send(new sdk.TransactWriteItemsCommand({
          TransactItems: buildShowModelLabelTransactItems(configTable, auditTable, item, expectedVersion, audit),
        }));
      } catch (error) {
        const name = errorName(error);
        if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
          throw new VersionConflictError();
        }
        throw error;
      }
    },

    async appendAudit(entry) {
      const { client, sdk } = await dynamo();
      await client.send(new sdk.PutItemCommand({
        TableName: auditTable,
        Item: auditToItem(entry),
        ConditionExpression: 'attribute_not_exists(sk)',
      }));
    },

    async listAudit(limit, nextToken) {
      const { client, sdk } = await dynamo();
      let exclusiveStartKey: Record<string, unknown> | undefined;
      if (nextToken) {
        try {
          const decoded = JSON.parse(Buffer.from(nextToken, 'base64url').toString('utf8'));
          if (decoded?.scope?.S !== AUDIT_SCOPE || typeof decoded?.sk?.S !== 'string') throw new Error('bad token');
          exclusiveStartKey = { scope: { S: AUDIT_SCOPE }, sk: { S: decoded.sk.S } };
        } catch {
          throw new AdminError('Invalid page token');
        }
      }
      const response = await client.send(new sdk.QueryCommand({
        TableName: auditTable,
        KeyConditionExpression: '#scope = :scope',
        ExpressionAttributeNames: { '#scope': 'scope' },
        ExpressionAttributeValues: { ':scope': { S: AUDIT_SCOPE } },
        ScanIndexForward: false,
        Limit: limit,
        ExclusiveStartKey: exclusiveStartKey as Record<string, { S: string }> | undefined,
      }));
      const items = (response.Items || []).map((item: Record<string, { S?: string }>) => {
        const entry: Record<string, string> = {};
        for (const [key, value] of Object.entries(item)) {
          if (typeof value?.S === 'string') entry[key] = value.S;
        }
        return entry as unknown as AuditEntry;
      });
      return {
        items,
        nextToken: response.LastEvaluatedKey
          ? Buffer.from(JSON.stringify(response.LastEvaluatedKey), 'utf8').toString('base64url')
          : undefined,
      };
    },

    async putSecret(name, value, description) {
      const { client, sdk } = await ssmApi();
      await client.send(new sdk.PutParameterCommand({
        Name: name,
        Value: value,
        Type: 'SecureString',
        Tier: 'Standard',
        Overwrite: true,
        Description: description,
      }));
    },

    async deleteSecret(name) {
      const { client, sdk } = await ssmApi();
      try {
        await client.send(new sdk.DeleteParameterCommand({ Name: name }));
      } catch (error) {
        if (errorName(error) !== 'ParameterNotFound') throw error;
      }
    },

    async describeSecrets(prefix) {
      const { client, sdk } = await ssmApi();
      const results: SecretMetadata[] = [];
      let nextToken: string | undefined;
      do {
        const response = await client.send(new sdk.DescribeParametersCommand({
          ParameterFilters: [{ Key: 'Path', Option: 'Recursive', Values: [prefix] }],
          MaxResults: 50,
          NextToken: nextToken,
        }));
        for (const parameter of response.Parameters || []) {
          if (parameter.Name) {
            results.push({
              name: parameter.Name,
              description: parameter.Description,
              lastModified: parameter.LastModifiedDate ? new Date(parameter.LastModifiedDate).toISOString() : undefined,
            });
          }
        }
        nextToken = response.NextToken;
      } while (nextToken);
      return results;
    },
  };
}

let awsStore: AdminStore | null = null;
function store(): AdminStore {
  if (storeOverride) return storeOverride;
  if (!awsStore) awsStore = createAwsStore();
  return awsStore;
}

/* ------------------------------------------------------------------ */
/* Operations                                                          */
/* ------------------------------------------------------------------ */

type Actor = { sub: string; email: string };

function secretPrefix(): string {
  return requiredEnv('MODEL_ENDPOINT_SECRET_PREFIX').replace(/\/+$/, '');
}

function parseStoredEndpoints(stored: StoredRoute | undefined): ModelEndpoint[] | null {
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored.endpoints);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function allSeedEndpoints(): ModelEndpoint[] {
  return Object.values(buildSeedRoutes(process.env)).flat();
}

async function currentRoutes() {
  const seed = buildSeedRoutes(process.env);
  const saved = await store().getRoutes();
  return ROUTES.map((route) => {
    const stored = saved[route];
    const endpoints = parseStoredEndpoints(stored);
    if (stored && endpoints) {
      return {
        route,
        label: ROUTE_LABELS[route],
        endpoints,
        version: stored.version,
        exists: true,
        source: 'table' as const,
        updatedAt: stored.updatedAt,
        updatedBy: stored.updatedBy,
      };
    }
    return {
      route,
      label: ROUTE_LABELS[route],
      endpoints: seed[route],
      version: stored?.version ?? 0,
      exists: Boolean(stored),
      source: 'seed' as const,
      invalidSavedRow: Boolean(stored && !endpoints),
    };
  });
}

function parseSecretDescription(description: string | undefined): { last4?: string; setAt?: string; url?: string } {
  if (!description) return {};
  try {
    const parsed = JSON.parse(description);
    const last4 = typeof parsed?.last4 === 'string' && /^[\x21-\x7e]{4}$/.test(parsed.last4) ? parsed.last4 : undefined;
    const setAt = typeof parsed?.setAt === 'string' ? parsed.setAt : undefined;
    const url = typeof parsed?.url === 'string' ? parsed.url : undefined;
    return { last4, setAt, url };
  } catch {
    return {};
  }
}

async function getRouting() {
  const routes = await currentRoutes();
  const prefix = secretPrefix();
  const metadata = await store().describeSecrets(prefix);

  const keyEndpoints = new Map<string, ModelEndpoint>();
  for (const route of routes) {
    for (const endpoint of route.endpoints) {
      if (endpoint.type === 'openai-compatible' && !keyEndpoints.has(endpoint.id)) keyEndpoints.set(endpoint.id, endpoint);
    }
  }

  const secrets: Record<string, Record<string, unknown>> = {};
  for (const [endpointId, endpoint] of keyEndpoints) {
    const status: Record<string, unknown> = {};
    for (const kind of SECRET_KINDS) {
      const name = secretParameterName(prefix, endpointId, kind);
      const meta = metadata.find((entry) => entry.name === name);
      if (meta) {
        const parsed = parseSecretDescription(meta.description);
        status[kind] = { set: true, last4: parsed.last4 || null, setAt: parsed.setAt || meta.lastModified || null };
      } else if (kind === 'api-key' && endpoint.legacySecret) {
        status[kind] = { set: false, legacySecret: endpoint.legacySecret };
      } else {
        status[kind] = { set: false };
      }
    }
    secrets[endpointId] = status;
  }

  return {
    routes,
    secrets,
    showModelLabel: await currentShowModelLabel(),
    limits: {
      appSyncTimeoutMs: APPSYNC_RESOLVER_TIMEOUT_MS,
      minTimeoutMs: MIN_ENDPOINT_TIMEOUT_MS,
      maxTimeoutMs: MAX_ENDPOINT_TIMEOUT_MS,
      maxEndpointsPerRoute: MAX_ENDPOINTS_PER_ROUTE,
      customUrlsEnabled: true,
      testButtonEnabled: true,
    },
  };
}

/** Story A5: the switch as the admin page shows it. */
async function currentShowModelLabel() {
  const stored = await store().getShowModelLabel();
  if (!stored) return { value: SHOW_MODEL_LABEL_DEFAULT, version: 0, saved: false };
  return {
    value: stored.showModelLabel,
    version: stored.version,
    saved: true,
    updatedAt: stored.updatedAt ?? null,
    updatedBy: stored.updatedBy ?? null,
    updatedByEmail: stored.updatedByEmail ?? null,
  };
}

async function setShowModelLabel(args: Record<string, unknown>, actor: Actor) {
  if (typeof args.show !== 'boolean') throw new AdminError('show must be true or false');
  const show = args.show;
  const expectedVersion = Number(args.expectedVersion);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw new AdminError('expectedVersion must be a whole number');

  const current = await currentShowModelLabel();
  const conflict = 'Someone else changed this switch. Reload and try again.';
  if (current.version !== expectedVersion) throw new AdminError(conflict);

  const changedAt = nowIso();
  const item: StoredShowModelLabel = {
    showModelLabel: show,
    version: expectedVersion + 1,
    updatedAt: changedAt,
    updatedBy: actor.sub,
    updatedByEmail: actor.email,
  };
  const audit: AuditEntry = {
    scope: AUDIT_SCOPE,
    sk: `${changedAt}#${randomUUID()}`,
    changedAt,
    actorSub: actor.sub,
    actorEmail: actor.email,
    action: 'set_show_model_label',
    oldValue: String(current.value),
    newValue: String(show),
  };
  try {
    await store().saveShowModelLabel(item, expectedVersion, audit);
  } catch (error) {
    if (error instanceof VersionConflictError) throw new AdminError(conflict);
    throw error;
  }
  console.info('Model label switch saved', { show, version: item.version, actorSub: actor.sub });
  return { value: show, version: item.version, saved: true, updatedAt: changedAt, updatedBy: actor.sub, updatedByEmail: actor.email };
}

async function saveRoute(args: Record<string, unknown>, actor: Actor) {
  const route = args.route;
  if (!isRouteName(route)) throw new AdminError('Unknown route');
  const expectedVersion = Number(args.expectedVersion);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw new AdminError('expectedVersion must be a whole number');

  let parsed: unknown;
  try {
    parsed = JSON.parse(String(args.endpoints ?? ''));
  } catch {
    throw new AdminError('endpoints must be JSON');
  }

  const validation = validateRouteEndpoints(route, parsed, { seedEndpoints: allSeedEndpoints() });
  if (!validation.ok) throw new AdminError(`Settings not saved: ${validation.errors.join('; ')}`);

  const routes = await currentRoutes();
  const current = routes.find((entry) => entry.route === route)!;
  if (current.version !== expectedVersion) {
    throw new AdminError('Someone else changed this route. Reload and try again.');
  }
  const others: Partial<Record<RouteName, ModelEndpoint[]>> = {};
  for (const entry of routes) others[entry.route] = entry.endpoints;
  const conflicts = findCrossRouteConflicts(route, validation.endpoints, others);
  if (conflicts.length) throw new AdminError(`Settings not saved: ${conflicts.join('; ')}`);

  const urlErrors = await checkNewEndpointUrls(validation.endpoints, routes.flatMap((entry) => entry.endpoints));
  if (urlErrors.length) throw new AdminError(`Settings not saved: ${urlErrors.join('; ')}`);

  const changedAt = nowIso();
  const item: StoredRoute = {
    endpoints: JSON.stringify(validation.endpoints),
    version: expectedVersion + 1,
    updatedAt: changedAt,
    updatedBy: actor.sub,
  };
  const audit: AuditEntry = {
    scope: AUDIT_SCOPE,
    sk: `${changedAt}#${randomUUID()}`,
    changedAt,
    actorSub: actor.sub,
    actorEmail: actor.email,
    action: 'save_route',
    route,
    oldOrder: JSON.stringify(summarizeOrder(current.endpoints)),
    newOrder: JSON.stringify(summarizeOrder(validation.endpoints)),
  };

  try {
    const otherVersions: RouteVersion[] = routes
      .filter((entry) => entry.route !== route)
      .map((entry) => ({ route: entry.route, version: entry.version, exists: entry.exists }));
    await store().saveRoute(route, item, expectedVersion, audit, otherVersions);
  } catch (error) {
    if (error instanceof VersionConflictError) {
      throw new AdminError('Someone else changed this route. Reload and try again.');
    }
    throw error;
  }

  console.info('Model route saved', {
    route,
    version: item.version,
    actorSub: actor.sub,
    order: validation.endpoints.filter((e) => e.enabled).map((e) => e.id),
  });
  return { route, label: ROUTE_LABELS[route], endpoints: validation.endpoints, version: item.version, source: 'table', updatedAt: changedAt, updatedBy: actor.sub };
}

/**
 * Story A2 checks for each OpenAI-compatible endpoint in a save:
 * - Every URL on the route must resolve, on both A and AAAA, to public
 *   addresses only, checked on each save (every request checks again at
 *   connect time).
 * - Keys stay with the URL they were set for. This save-time refusal is for
 *   the admin's benefit; the guarantee is the chat Lambda's check on every
 *   call (keys are stored bound to their URL, see wrapBoundSecret).
 */
async function checkNewEndpointUrls(endpoints: ModelEndpoint[], currentEndpoints: ModelEndpoint[]): Promise<string[]> {
  const errors: string[] = [];
  const currentUrlById = new Map<string, string>();
  for (const endpoint of currentEndpoints) {
    if (endpoint.type === 'openai-compatible' && endpoint.baseUrl) currentUrlById.set(endpoint.id, endpoint.baseUrl);
  }

  const urlEndpoints = endpoints.filter((e) => e.type === 'openai-compatible' && e.baseUrl);
  if (urlEndpoints.length) {
    const prefix = secretPrefix();
    const metadata = await store().describeSecrets(prefix);
    for (const endpoint of urlEndpoints) {
      const moved = SECRET_KINDS.some((kind) => {
        const meta = metadata.find((entry) => entry.name === secretParameterName(prefix, endpoint.id, kind));
        if (!meta) return false;
        // Keys record the URL they were set for; older keys are bound to the id's current URL.
        const boundUrl = parseSecretDescription(meta.description).url ?? currentUrlById.get(endpoint.id);
        return boundUrl !== endpoint.baseUrl;
      });
      if (moved) {
        errors.push(`endpoint "${endpoint.id}" has keys set for a different URL; remove its keys before changing its URL, or add the new URL under a new id`);
      }
    }
  }

  const urls = [...new Set(urlEndpoints.map((e) => e.baseUrl as string))];
  for (const url of urls) {
    const check = checkEndpointUrl(url);
    if (!check.ok) {
      errors.push(check.message);
      continue;
    }
    const resolved = await checkHostResolvesPublic(check.hostname, resolverOverride ?? undefined);
    if (!resolved.ok) errors.push(`${check.hostname}: ${resolved.message}`);
  }
  return errors;
}

/**
 * Key changes are audited before SSM is touched, so no key changes without a
 * record. If the SSM call then fails, a *_failed record follows (best effort).
 */
async function auditedSecretChange(
  actor: Actor,
  endpointId: string,
  kind: SecretKind,
  action: 'set_secret' | 'clear_secret',
  change: () => Promise<void>,
): Promise<string> {
  const changedAt = nowIso();
  const base = { scope: AUDIT_SCOPE, actorSub: actor.sub, actorEmail: actor.email, endpointId, secretKind: kind };
  await store().appendAudit({ ...base, sk: `${changedAt}#${randomUUID()}`, changedAt, action });
  try {
    await change();
  } catch (error) {
    const failedAt = nowIso();
    await store()
      .appendAudit({ ...base, sk: `${failedAt}#${randomUUID()}`, changedAt: failedAt, action: `${action}_failed` })
      .catch((auditError) => console.error('Could not record a failed key change', { endpointId, kind, errorName: errorName(auditError) }));
    throw error;
  }
  return changedAt;
}

async function findKeyEndpoint(endpointId: string): Promise<ModelEndpoint> {
  if (!ENDPOINT_ID_PATTERN.test(endpointId)) throw new AdminError('Unknown endpoint');
  const routes = await currentRoutes();
  for (const route of routes) {
    const endpoint = route.endpoints.find((entry) => entry.id === endpointId);
    if (endpoint && endpoint.type === 'openai-compatible') return endpoint;
  }
  throw new AdminError('Keys can be set only for an OpenAI-compatible endpoint that is on a route');
}

const SECRET_VALUE_PATTERN = /^[\x21-\x7e]+$/;

async function setSecret(args: Record<string, unknown>, actor: Actor) {
  const endpointId = String(args.endpointId ?? '');
  const kind = args.kind;
  if (!isSecretKind(kind)) throw new AdminError('Unknown key type');
  const endpoint = await findKeyEndpoint(endpointId);

  // Never echo the value in an error, log or response.
  const value = typeof args.value === 'string' ? args.value.trim() : '';
  if (value.length < 8 || value.length > 3000 || !SECRET_VALUE_PATTERN.test(value)) {
    throw new AdminError('The value must be 8 to 3000 printable characters with no spaces');
  }
  if (!endpoint.baseUrl) throw new AdminError('Keys can be set only for an OpenAI-compatible endpoint with a URL');

  const last4 = value.length >= 16 ? value.slice(-4) : null;
  const name = secretParameterName(secretPrefix(), endpointId, kind);
  const setAt = await auditedSecretChange(actor, endpointId, kind, 'set_secret', () =>
    // The URL binds the key to this endpoint's URL (see checkNewEndpointUrls).
    // Stored with the URL it is for, in one value: the chat Lambda sends it only there.
    store().putSecret(name, wrapBoundSecret(endpoint.baseUrl!, value), JSON.stringify({ last4, setAt: nowIso(), setBy: actor.sub, url: endpoint.baseUrl })),
  );
  console.info('Model endpoint key set', { endpointId, kind, actorSub: actor.sub });
  return { endpointId, kind, set: true, last4, setAt };
}

async function clearSecret(args: Record<string, unknown>, actor: Actor) {
  const endpointId = String(args.endpointId ?? '');
  const kind = args.kind as SecretKind;
  if (!isSecretKind(kind)) throw new AdminError('Unknown key type');
  if (!ENDPOINT_ID_PATTERN.test(endpointId)) throw new AdminError('Unknown endpoint');

  const name = secretParameterName(secretPrefix(), endpointId, kind);
  await auditedSecretChange(actor, endpointId, kind, 'clear_secret', () => store().deleteSecret(name));
  console.info('Model endpoint key cleared', { endpointId, kind, actorSub: actor.sub });
  return { endpointId, kind, set: false };
}

async function listAudit(args: Record<string, unknown>) {
  const requested = Number(args.limit ?? 25);
  const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 50) : 25;
  const nextToken = typeof args.nextToken === 'string' && args.nextToken ? args.nextToken : undefined;
  const page = await store().listAudit(limit, nextToken);
  return {
    items: page.items.map((entry) => ({
      changedAt: entry.changedAt,
      actorSub: entry.actorSub,
      actorEmail: entry.actorEmail,
      action: entry.action,
      route: entry.route,
      endpointId: entry.endpointId,
      secretKind: entry.secretKind,
      oldOrder: entry.oldOrder ? JSON.parse(entry.oldOrder) : undefined,
      newOrder: entry.newOrder ? JSON.parse(entry.newOrder) : undefined,
      oldValue: entry.oldValue,
      newValue: entry.newValue,
    })),
    nextToken: page.nextToken ?? null,
  };
}

type AppSyncAdminEvent = {
  info?: { fieldName?: string };
  fieldName?: string;
  arguments?: Record<string, unknown>;
  identity?: Record<string, unknown> | null;
};

export async function handler(event: AppSyncAdminEvent) {
  const fieldName = String(event?.info?.fieldName || event?.fieldName || '');
  if (!isAdminAppSyncRequest(event, String(process.env.USER_POOL_ID || '').trim() || undefined)) {
    console.warn('Model admin request refused: caller is not in the admin group', { fieldName });
    throw new Error('Unauthorized');
  }

  const identity = event.identity as Record<string, unknown>;
  const claims = identity.claims as Record<string, unknown>;
  const actor: Actor = {
    sub: String(claims.sub),
    email: String(claims.email || claims['cognito:username'] || identity.username || ''),
  };
  const args: Record<string, unknown> = event.arguments || {};
  console.info('Model admin request', { fieldName, actorSub: actor.sub });

  try {
    switch (fieldName) {
      case 'adminGetModelRouting':
        return JSON.stringify(await getRouting());
      case 'adminSaveModelRoute':
        return JSON.stringify(await saveRoute(args, actor));
      case 'adminSetEndpointSecret':
        return JSON.stringify(await setSecret(args, actor));
      case 'adminClearEndpointSecret':
        return JSON.stringify(await clearSecret(args, actor));
      case 'adminSetShowModelLabel':
        return JSON.stringify(await setShowModelLabel(args, actor));
      case 'adminListModelRoutingAudit':
        return JSON.stringify(await listAudit(args));
      default:
        throw new AdminError('Unknown operation');
    }
  } catch (error) {
    if (error instanceof AdminError) throw new Error(error.message);
    console.error('Model admin operation failed', { fieldName, errorName: errorName(error) });
    throw new Error('The model settings operation failed. Check the Lambda logs for this request.');
  }
}
