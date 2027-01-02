/**
 * Runtime model routing for the chat Lambda.
 *
 * - Reads each route's ordered endpoint list from the settings table
 *   (MODEL_ROUTING_TABLE_NAME), cached for about a minute. An empty,
 *   unreadable or invalid row falls back to the seeded order.
 * - Reads endpoint keys from SSM SecureString parameters itself
 *   (MODEL_ENDPOINT_SECRET_PREFIX), cached for about a minute. It never uses
 *   an Amplify-resolved environment value for them.
 * - Tries enabled endpoints in order. Each endpoint gets a deadline at the
 *   running sum of the timeouts so far, so time an earlier endpoint didn't use
 *   carries forward, and the whole route stays under the sum of its timeouts.
 * - Before calling an endpoint, checks that its settings are set (story A3).
 *   One that isn't ready is skipped as `<id>_not_configured`, with one
 *   names-only CloudWatch warning, and is never called.
 */
import {
  buildSeedRoutes,
  legacyLumoUrl,
  unwrapBoundSecret,
  type ModelEndpoint,
  type RouteConfig,
  type RouteName,
  type SecretKind,
  secretParameterName,
  SHOW_MODEL_LABEL_DEFAULT,
  SHOW_MODEL_LABEL_KEY,
  validateRouteEndpoints,
} from '../shared/modelRouting';
import { EndpointSafetyError, safePostJson, statusClass } from '../shared/endpointSafety';
import { normalizeLumoApiKey, readLumoApiKeyFresh, resolveLumoApiKey } from './lumoApiKey';

declare const process: { env: Record<string, string | undefined> };

const ROUTE_CACHE_TTL_MS = 60_000;
const ROUTE_ERROR_CACHE_TTL_MS = 10_000;
const SECRET_CACHE_TTL_MS = 60_000;
/** A chat completion is small; anything bigger is refused, not buffered. */
export const MAX_ENDPOINT_RESPONSE_BYTES = 2 * 1024 * 1024;
const MIN_ATTEMPT_MS = 250;
/**
 * The whole request (quota check, RAG and every model call) must finish inside
 * AppSync's 30 s. Leave a second for Lambda and AppSync overhead.
 */
export const REQUEST_BUDGET_MS = 29_000;

export type RouteItem = {
  endpoints?: string;
  version?: number;
  updatedAt?: string;
  updatedBy?: string;
};

type RouterDeps = {
  getRouteItem?: (tableName: string, route: RouteName, options?: { consistent?: boolean }) => Promise<RouteItem | null>;
  getSecrets?: (names: string[]) => Promise<Record<string, string>>;
  /** Story A5: the switch item's value, or null when it has never been saved. */
  getShowModelLabel?: (tableName: string) => Promise<boolean | null>;
  now?: () => number;
};

let deps: RouterDeps = {};
const routeCache = new Map<RouteName, { at: number; ttl: number; config: RouteConfig }>();
const secretCache = new Map<string, { at: number; value: string }>();

let showModelLabelCache: { at: number; ttl: number; value: boolean } | null = null;

export function setModelRouterDepsForTests(next: RouterDeps): void {
  deps = next;
  routeCache.clear();
  secretCache.clear();
  showModelLabelCache = null;
}

function now(): number {
  return deps.now ? deps.now() : Date.now();
}

let dynamoClient: unknown = null;
async function defaultGetRouteItem(tableName: string, route: RouteName, options: { consistent?: boolean } = {}): Promise<RouteItem | null> {
  const { DynamoDBClient, GetItemCommand } = await import('@aws-sdk/client-dynamodb');
  if (!dynamoClient) dynamoClient = new DynamoDBClient({});
  const response = await (dynamoClient as InstanceType<typeof DynamoDBClient>).send(new GetItemCommand({
    TableName: tableName,
    Key: { route: { S: route } },
    ConsistentRead: options.consistent === true,
  }));
  if (!response.Item) return null;
  return {
    endpoints: response.Item.endpoints?.S,
    version: Number(response.Item.version?.N || 0),
    updatedAt: response.Item.updatedAt?.S,
    updatedBy: response.Item.updatedBy?.S,
  };
}

let ssmClient: unknown = null;
async function defaultGetSecrets(names: string[]): Promise<Record<string, string>> {
  const { SSMClient, GetParametersCommand } = await import('@aws-sdk/client-ssm');
  if (!ssmClient) ssmClient = new SSMClient({});
  const response = await (ssmClient as InstanceType<typeof SSMClient>).send(new GetParametersCommand({
    Names: names,
    WithDecryption: true,
  }));
  const values: Record<string, string> = {};
  for (const parameter of response.Parameters || []) {
    if (parameter.Name && typeof parameter.Value === 'string') values[parameter.Name] = parameter.Value;
  }
  return values;
}

async function defaultGetShowModelLabel(tableName: string): Promise<boolean | null> {
  const { DynamoDBClient, GetItemCommand } = await import('@aws-sdk/client-dynamodb');
  if (!dynamoClient) dynamoClient = new DynamoDBClient({});
  const response = await (dynamoClient as InstanceType<typeof DynamoDBClient>).send(new GetItemCommand({
    TableName: tableName,
    Key: { route: { S: SHOW_MODEL_LABEL_KEY } },
  }));
  const value = response.Item?.showModelLabel?.BOOL;
  return typeof value === 'boolean' ? value : null;
}

/**
 * Story A5: whether the apps show which model answered. One GetItem when the
 * cache is refilled (about once a minute, like the routes), never per
 * request. Missing or unreadable means the default (on).
 */
export async function loadShowModelLabel(): Promise<boolean> {
  const tableName = String(process.env.MODEL_ROUTING_TABLE_NAME || '').trim();
  if (!tableName) return SHOW_MODEL_LABEL_DEFAULT;
  if (showModelLabelCache && now() - showModelLabelCache.at < showModelLabelCache.ttl) return showModelLabelCache.value;

  let value = SHOW_MODEL_LABEL_DEFAULT;
  let ttl = ROUTE_CACHE_TTL_MS;
  try {
    const stored = await (deps.getShowModelLabel || defaultGetShowModelLabel)(tableName);
    if (stored === null) {
      console.info('Model label switch not saved; using the default');
    } else {
      value = stored;
    }
  } catch (error) {
    console.error('Model label switch could not be read; using the default', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    ttl = ROUTE_ERROR_CACHE_TTL_MS;
  }
  showModelLabelCache = { at: now(), ttl, value };
  return value;
}

function seedConfig(route: RouteName): RouteConfig {
  return { route, endpoints: buildSeedRoutes(process.env)[route], version: 0, source: 'seed' };
}

export async function loadRouteConfig(route: RouteName): Promise<RouteConfig> {
  const tableName = String(process.env.MODEL_ROUTING_TABLE_NAME || '').trim();
  if (!tableName) return seedConfig(route);

  const cached = routeCache.get(route);
  if (cached && now() - cached.at < cached.ttl) return cached.config;

  let config: RouteConfig;
  let ttl = ROUTE_CACHE_TTL_MS;
  try {
    const item = await (deps.getRouteItem || defaultGetRouteItem)(tableName, route);
    if (!item || !item.endpoints) {
      config = seedConfig(route);
    } else {
      const seed = buildSeedRoutes(process.env)[route];
      const validation = validateRouteEndpoints(route, JSON.parse(item.endpoints), { seedEndpoints: seed });
      if (validation.ok) {
        logRetiredModelsReplaced(route, validation.replacedRetiredModels);
        config = {
          route,
          endpoints: validation.endpoints,
          version: Number(item.version || 0),
          source: 'table',
          updatedAt: item.updatedAt,
          updatedBy: item.updatedBy,
        };
      } else {
        console.error('Model routing settings are invalid; using the seeded order', { route, errors: validation.errors });
        config = seedConfig(route);
        ttl = ROUTE_ERROR_CACHE_TTL_MS;
      }
    }
  } catch (error) {
    console.error('Model routing settings could not be read; using the seeded order', {
      route,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    config = seedConfig(route);
    ttl = ROUTE_ERROR_CACHE_TTL_MS;
  }

  routeCache.set(route, { at: now(), ttl, config });
  return config;
}

function logRetiredModelsReplaced(route: RouteName, endpointIds: string[]): void {
  if (endpointIds.length === 0) return;
  console.warn('Saved route uses a retired model; using its replacement', { route, endpointIds });
}

export class SettingsReadError extends Error {
  constructor(public readonly errorType: 'settings_read_error' | 'settings_invalid') {
    super(errorType);
    this.name = 'SettingsReadError';
  }
}

/**
 * For the test button: a strongly consistent read of what is saved now, with
 * no cache and no silent fallback. A missing row is the seed (as in chat); an
 * unreadable or invalid row is an error, not the seed.
 */
export async function loadRouteConfigStrict(route: RouteName): Promise<RouteConfig> {
  const tableName = String(process.env.MODEL_ROUTING_TABLE_NAME || '').trim();
  if (!tableName) return seedConfig(route);
  let item: RouteItem | null;
  try {
    item = await (deps.getRouteItem || defaultGetRouteItem)(tableName, route, { consistent: true });
  } catch {
    throw new SettingsReadError('settings_read_error');
  }
  if (!item || !item.endpoints) return seedConfig(route);
  let raw: unknown;
  try {
    raw = JSON.parse(item.endpoints);
  } catch {
    throw new SettingsReadError('settings_invalid');
  }
  const validation = validateRouteEndpoints(route, raw, { seedEndpoints: buildSeedRoutes(process.env)[route] });
  if (!validation.ok) throw new SettingsReadError('settings_invalid');
  logRetiredModelsReplaced(route, validation.replacedRetiredModels);
  return { route, endpoints: validation.endpoints, version: Number(item.version || 0), source: 'table', updatedAt: item.updatedAt, updatedBy: item.updatedBy };
}

export type EndpointSecrets = {
  apiKey: string;
  cfAccessClientId: string;
  cfAccessClientSecret: string;
  /** A stored key exists but was set for another URL (or before A2): it is not used. */
  bindingMismatch: boolean;
};

/**
 * Raw SSM values (the bound envelopes), cached for a minute. `fresh` skips the
 * cache and throws on a read error instead of treating the key as missing.
 */
async function readSecrets(names: string[], fresh = false): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const cached = fresh ? undefined : secretCache.get(name);
    if (cached && now() - cached.at < SECRET_CACHE_TTL_MS) {
      result[name] = cached.value;
    } else {
      missing.push(name);
    }
  }
  if (missing.length === 0) return result;

  try {
    const values = await (deps.getSecrets || defaultGetSecrets)(missing);
    for (const name of missing) {
      const value = values[name] || '';
      secretCache.set(name, { at: now(), value });
      result[name] = value;
    }
  } catch (error) {
    if (fresh) throw error;
    // Treat as missing so the router fails over. Never log values or names' contents.
    console.error('Model endpoint keys could not be read from SSM', {
      errorName: error instanceof Error ? error.name : 'unknown',
      count: missing.length,
    });
  }
  return result;
}

/**
 * The keys for one endpoint, each used only if it was set for this endpoint's
 * exact URL. Checked on every call, so neither cache can move a key to a new URL.
 */
export async function resolveEndpointSecrets(endpoint: ModelEndpoint, options: { fresh?: boolean } = {}): Promise<EndpointSecrets> {
  const prefix = String(process.env.MODEL_ENDPOINT_SECRET_PREFIX || '').trim();
  const kinds: SecretKind[] = ['api-key'];
  if (endpoint.useCloudflareAccess) kinds.push('cf-access-client-id', 'cf-access-client-secret');

  const names = prefix ? kinds.map((kind) => secretParameterName(prefix, endpoint.id, kind)) : [];
  const values = names.length ? await readSecrets(names, options.fresh === true) : {};
  let bindingMismatch = false;
  const valueOf = (kind: SecretKind) => {
    if (!prefix) return '';
    const bound = unwrapBoundSecret(values[secretParameterName(prefix, endpoint.id, kind)], endpoint.baseUrl);
    if (bound.state === 'url_mismatch' || bound.state === 'unbound') bindingMismatch = true;
    return normalizeLumoApiKey(bound.value);
  };

  let apiKey = valueOf('api-key');
  const cfAccessClientId = valueOf('cf-access-client-id');
  const cfAccessClientSecret = valueOf('cf-access-client-secret');
  // The legacy Amplify secret only ever goes to the seeded Lumo URL.
  if (!apiKey && endpoint.legacySecret === 'LUMO_API_KEY' && endpoint.baseUrl === legacyLumoUrl(process.env)) {
    apiKey = normalizeLumoApiKey(options.fresh ? await readLumoApiKeyFresh() : await resolveLumoApiKey());
  }
  return { apiKey, cfAccessClientId, cfAccessClientSecret, bindingMismatch };
}

export class MissingKeyError extends Error {
  constructor(public readonly reason: 'missing_key' | 'key_url_mismatch' = 'missing_key') {
    super(reason);
    this.name = 'MissingKeyError';
  }
}

export class EndpointTimeoutError extends Error {
  constructor(label: string) {
    super(`${label}_timeout`);
    this.name = 'EndpointTimeoutError';
  }
}

export class EndpointHttpError extends Error {
  constructor(public readonly status: number) {
    super(`endpoint returned HTTP ${status}`);
    this.name = 'EndpointHttpError';
  }
}

function sanitizeReasonDetail(value: unknown): string {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9_.:-]+/g, '_').slice(0, 60) || 'unknown';
}

export function classifyEndpointFailure(endpointId: string, error: unknown): string {
  const failure = (error && typeof error === 'object' ? error : { message: String(error ?? '') }) as {
    name?: string;
    code?: string;
    message?: string;
    status?: number;
    response?: { status?: number };
  };
  if (failure.name === 'MissingKeyError') {
    return `${endpointId}_${(error as MissingKeyError).reason === 'key_url_mismatch' ? 'key_url_mismatch' : 'missing_key'}`;
  }
  if (error instanceof EndpointSafetyError && error.errorType !== 'timeout') {
    return `${endpointId}_error:${error.errorType}`;
  }
  const message = String(failure.message || '');
  if (
    failure.name === 'EndpointTimeoutError' ||
    failure.name === 'AbortError' ||
    failure.name === 'TimeoutError' ||
    failure.code === 'ABORT_ERR' ||
    failure.code === 'ECONNABORTED' ||
    /timeout|timed out|aborted/i.test(message)
  ) {
    return `${endpointId}_timeout`;
  }
  const status = failure.status || failure.response?.status;
  if (status) return `${endpointId}_error:${sanitizeReasonDetail(status)}`;
  return `${endpointId}_error:${sanitizeReasonDetail(failure.code || failure.name || 'unknown')}`;
}

export function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new EndpointTimeoutError(label)), Math.max(0, timeoutMs));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export type AttemptContext = {
  /** Absolute time (ms) by which this endpoint must finish. */
  deadline: number;
  remainingMs: () => number;
  /** Record a note (for example a compact retry) without counting it as a fallback. */
  note: (text: string) => void;
  /** An openai-compatible endpoint's keys, resolved once by the readiness step. */
  secrets?: EndpointSecrets;
};

/* ------------------------------------------------------------------ */
/* Readiness (story A3)                                                */
/* ------------------------------------------------------------------ */

/**
 * The Google settings the chat Lambda uses, by environment name. Values stay
 * here; only the names of missing ones are ever logged.
 */
export type GoogleSettings = {
  GCP_PROJECT_ID: string;
  GCP_PROJECT_NUMBER: string;
  WORKLOAD_POOL_ID: string;
  WORKLOAD_PROVIDER_ID: string;
  SERVICE_ACCOUNT_EMAIL: string;
  VERTEX_OPENAI_LOCATION: string;
  GEMINI_CHAT_FALLBACK_LOCATIONS: string[];
  GEMINI_VISION_FALLBACK_LOCATIONS: string[];
  RAG_LOCATION: string;
  RAG_CORPUS: string;
};

const GOOGLE_IDENTITY_SETTINGS = [
  'GCP_PROJECT_ID',
  'GCP_PROJECT_NUMBER',
  'WORKLOAD_POOL_ID',
  'WORKLOAD_PROVIDER_ID',
  'SERVICE_ACCOUNT_EMAIL',
] as const;

/** Unset, blank, or an unresolved `<placeholder>` all count as not set. */
export function isSettingSet(value: string | undefined): boolean {
  const trimmed = String(value ?? '').trim();
  return trimmed.length > 0 && !/^<.*>$/.test(trimmed);
}

export type EndpointReadiness =
  | { ready: true; secrets?: EndpointSecrets }
  | { ready: false; missing: string[]; keyBoundToAnotherUrl?: boolean };

/** Names of the settings a Vertex endpoint on this route needs but doesn't have. */
export function missingVertexSettings(route: RouteName, endpoint: ModelEndpoint, google: GoogleSettings): string[] {
  const missing: string[] = GOOGLE_IDENTITY_SETTINGS.filter((name) => !isSettingSet(google[name]));
  if (!isSettingSet(endpoint.modelId)) missing.push('modelId');
  if (endpoint.type === 'vertex-openai' && !isSettingSet(google.VERTEX_OPENAI_LOCATION)) {
    missing.push('VERTEX_OPENAI_LOCATION');
  }
  if (endpoint.type === 'vertex-gemini') {
    // Extraction uses the chat locations.
    const name = route === 'vision' ? 'GEMINI_VISION_FALLBACK_LOCATIONS' : 'GEMINI_CHAT_FALLBACK_LOCATIONS';
    if (!google[name].some(isSettingSet)) missing.push(name);
  }
  return missing;
}

/** Names of the settings RAG needs but doesn't have, checked before signing in to Google. */
export function missingRagSettings(google: GoogleSettings): string[] {
  const missing: string[] = GOOGLE_IDENTITY_SETTINGS.filter((name) => !isSettingSet(google[name]));
  if (!isSettingSet(google.RAG_CORPUS)) missing.push('RAG_CORPUS');
  if (!isSettingSet(google.RAG_LOCATION)) missing.push('RAG_LOCATION');
  return missing;
}

/**
 * Is this endpoint ready to call? An openai-compatible endpoint needs a model,
 * a URL and its keys (a key bound to another URL, or unbound, counts as
 * absent); the keys it resolves are passed on to the call. A Vertex endpoint
 * needs the Google identity settings, a model and the route's locations.
 */
export async function prepareEndpoint(route: RouteName, endpoint: ModelEndpoint, google: GoogleSettings): Promise<EndpointReadiness> {
  if (endpoint.type !== 'openai-compatible') {
    const missing = missingVertexSettings(route, endpoint, google);
    return missing.length ? { ready: false, missing } : { ready: true };
  }
  const missing: string[] = [];
  if (!isSettingSet(endpoint.modelId)) missing.push('modelId');
  if (!isSettingSet(endpoint.baseUrl)) missing.push('baseUrl');
  if (missing.length) return { ready: false, missing };
  const secrets = await resolveEndpointSecrets(endpoint);
  if (!secrets.apiKey) missing.push('api-key');
  if (endpoint.useCloudflareAccess) {
    if (!secrets.cfAccessClientId) missing.push('cf-access-client-id');
    if (!secrets.cfAccessClientSecret) missing.push('cf-access-client-secret');
  }
  if (missing.length) return { ready: false, missing, ...(secrets.bindingMismatch ? { keyBoundToAnotherUrl: true } : {}) };
  return { ready: true, secrets };
}

export type RouteSuccess<T> = {
  ok: true;
  result: T;
  endpoint: ModelEndpoint;
  requestedProvider: string;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  providerLatencyMs: number;
};

export type RouteFailure = {
  ok: false;
  requestedProvider: string;
  reasons: string[];
};

/**
 * Try a route's enabled endpoints in order. `attempt` returns null for an
 * empty response, which counts as a failure and moves to the next endpoint.
 */
export async function runRoute<T>(
  route: RouteName,
  endpoints: ModelEndpoint[],
  attempt: (endpoint: ModelEndpoint, context: AttemptContext) => Promise<T | null>,
  options: {
    elapsedBeforeMs?: number;
    /** The readiness step (story A3): runs before each endpoint, inside its deadline. */
    prepare?: (endpoint: ModelEndpoint) => Promise<EndpointReadiness>;
  } = {},
): Promise<RouteSuccess<T> | RouteFailure> {
  const enabled = endpoints.filter((endpoint) => endpoint.enabled);
  const requestedProvider = enabled[0]?.id || 'none';
  const reasons: string[] = [];
  const start = now();
  // Time already spent on this request (quota check, RAG) comes off the end of
  // the route: the last endpoints lose time, never the AppSync limit.
  const requestLimitMs = REQUEST_BUDGET_MS - Math.max(0, options.elapsedBeforeMs ?? 0);
  let cumulativeMs = 0;

  for (let index = 0; index < enabled.length; index += 1) {
    const endpoint = enabled[index];
    cumulativeMs += endpoint.timeoutMs;
    const deadline = start + Math.min(cumulativeMs, requestLimitMs);
    const remaining = deadline - now();
    if (remaining < MIN_ATTEMPT_MS) {
      reasons.push(`${endpoint.id}_skipped_no_time`);
      continue;
    }

    let secrets: EndpointSecrets | undefined;
    if (options.prepare) {
      let readiness: EndpointReadiness;
      try {
        readiness = await withDeadline(options.prepare(endpoint), remaining, endpoint.id);
      } catch (error) {
        const reason = classifyEndpointFailure(endpoint.id, error);
        reasons.push(reason);
        console.warn('Model endpoint failed; trying the next one', {
          route,
          endpointId: endpoint.id,
          reason,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
        continue;
      }
      if (!readiness.ready) {
        // Skipped, not called: its unused time carries forward.
        reasons.push(`${endpoint.id}_not_configured`);
        console.warn('Model endpoint not configured; skipping', {
          route,
          endpointId: endpoint.id,
          endpointType: endpoint.type,
          missing: readiness.missing,
          ...(readiness.keyBoundToAnotherUrl ? { keyBoundToAnotherUrl: true } : {}),
        });
        continue;
      }
      secrets = readiness.secrets;
    }

    const notes: string[] = [];
    const attemptStart = now();
    const attemptRemaining = deadline - now();
    if (attemptRemaining < MIN_ATTEMPT_MS) {
      reasons.push(`${endpoint.id}_skipped_no_time`);
      continue;
    }
    try {
      const result = await withDeadline(
        attempt(endpoint, {
          deadline,
          remainingMs: () => deadline - now(),
          note: (text) => notes.push(text),
          ...(secrets ? { secrets } : {}),
        }),
        attemptRemaining,
        endpoint.id,
      );
      if (result === null || result === undefined) {
        reasons.push(`${endpoint.id}_empty_response`);
        console.warn('Model endpoint returned an empty response', { route, endpointId: endpoint.id });
        continue;
      }
      const allReasons = [...reasons, ...notes];
      return {
        ok: true,
        result,
        endpoint,
        requestedProvider,
        fallbackUsed: index > 0,
        fallbackReason: allReasons.length ? allReasons.join(';') : null,
        providerLatencyMs: now() - attemptStart,
      };
    } catch (error) {
      const reason = classifyEndpointFailure(endpoint.id, error);
      reasons.push(reason);
      console.warn('Model endpoint failed; trying the next one', {
        route,
        endpointId: endpoint.id,
        reason,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  return { ok: false, requestedProvider, reasons };
}

/**
 * POST an OpenAI-style payload to an openai-compatible endpoint with its key.
 * Redirects are not followed. Errors carry only the HTTP status, never the
 * response body, request headers or the key.
 */
export async function callOpenAICompatibleEndpoint(
  endpoint: ModelEndpoint,
  payload: Record<string, unknown>,
  timeoutMs: number,
  /** The keys the readiness step already resolved (story A3), so they are read only once. */
  resolvedSecrets?: EndpointSecrets,
): Promise<unknown> {
  if (endpoint.type !== 'openai-compatible' || !endpoint.baseUrl) {
    throw new Error('not an openai-compatible endpoint');
  }
  const secrets = resolvedSecrets || await resolveEndpointSecrets(endpoint);
  const missing = !secrets.apiKey || (endpoint.useCloudflareAccess && (!secrets.cfAccessClientId || !secrets.cfAccessClientSecret));
  if (missing) throw new MissingKeyError(secrets.bindingMismatch ? 'key_url_mismatch' : 'missing_key');

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secrets.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (endpoint.useCloudflareAccess) {
    headers['CF-Access-Client-Id'] = secrets.cfAccessClientId;
    headers['CF-Access-Client-Secret'] = secrets.cfAccessClientSecret;
  }

  // Admin-entered URL: checked again here (HTTPS, port 443, public addresses
  // only at connect time), redirects refused, response size capped.
  let response: { status: number; text: string };
  try {
    response = await safePostJson(endpoint.baseUrl, {
      headers,
      body: JSON.stringify(payload),
      timeoutMs,
      maxBytes: MAX_ENDPOINT_RESPONSE_BYTES,
    });
  } catch (error) {
    if (error instanceof EndpointSafetyError) {
      if (error.errorType === 'timeout') throw new EndpointTimeoutError(endpoint.id);
      throw error;
    }
    const safe = new Error('network_error');
    safe.name = 'EndpointNetworkError';
    throw safe;
  }

  const text = response.text;
  if (response.status < 200 || response.status >= 300) throw new EndpointHttpError(response.status);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Test button (story A2)                                              */
/* ------------------------------------------------------------------ */

export const TEST_MAX_RESPONSE_BYTES = 64 * 1024;
export const TEST_MAX_TIMEOUT_MS = 10_000;

/** Only a status class and an error type: never a body, header, URL or key. */
export type EndpointTestResult = {
  /** "2xx", "4xx" ...; null when no HTTP response arrived. */
  statusClass: string | null;
  /** "ok" or one fixed failure type. */
  errorType: string;
};

export async function testModelEndpoint(route: RouteName, endpointId: string): Promise<EndpointTestResult> {
  const result = (statusClassValue: string | null, errorType: string): EndpointTestResult => ({ statusClass: statusClassValue, errorType });

  let config: RouteConfig;
  try {
    config = await loadRouteConfigStrict(route);
  } catch (error) {
    return result(null, error instanceof SettingsReadError ? error.errorType : 'settings_read_error');
  }
  const endpoint = config.endpoints.find((entry) => entry.id === endpointId);
  if (!endpoint) return result(null, 'not_on_route');
  if (endpoint.type !== 'openai-compatible' || !endpoint.baseUrl) return result(null, 'not_applicable');

  let secrets: EndpointSecrets;
  try {
    secrets = await resolveEndpointSecrets(endpoint, { fresh: true });
  } catch {
    return result(null, 'key_read_error');
  }
  if (!secrets.apiKey || (endpoint.useCloudflareAccess && (!secrets.cfAccessClientId || !secrets.cfAccessClientSecret))) {
    return result(null, secrets.bindingMismatch ? 'key_url_mismatch' : 'missing_key');
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secrets.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (endpoint.useCloudflareAccess) {
    headers['CF-Access-Client-Id'] = secrets.cfAccessClientId;
    headers['CF-Access-Client-Secret'] = secrets.cfAccessClientSecret;
  }

  try {
    const response = await safePostJson(endpoint.baseUrl, {
      headers,
      body: JSON.stringify({
        model: endpoint.modelId,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 1,
      }),
      timeoutMs: Math.min(endpoint.timeoutMs, TEST_MAX_TIMEOUT_MS),
      maxBytes: TEST_MAX_RESPONSE_BYTES,
    });
    const cls = statusClass(response.status);
    if (response.status < 200 || response.status >= 300) return result(cls, 'http_error');
    try {
      JSON.parse(response.text);
    } catch {
      return result(cls, 'invalid_json');
    }
    return result(cls, 'ok');
  } catch (error) {
    if (error instanceof EndpointSafetyError) return result(null, error.errorType);
    return result(null, 'connection_error');
  }
}
